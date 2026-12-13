// "Our Sales team will call you back": the end of ONE branch of the funnel, for a visitor with no 4W licence:
//   - 2w_other_state  a 2W LL/DL, but not from the home state
//   - no_preferred_slot  on the schedule page: "I'm not getting my preferred slot", call me back (no answers needed)
//   - no_4w_no_2w  neither a 4W nor a 2W licence
// No booking is made. The request is stored (one row per session and reason; asking again is harmless) so Sales has
// something to work from, and the Cratio anchor is called (a labelled placeholder today: see cratioAnchors.ts).
//
// The visitor must already have signed up (a captured lead is required: the sign-up gate runs before the funnel).

import { hasCallbackLock } from "./callbackLock.ts";
import { BookingError } from "./errors.ts";
import { cratioSalesCallbackLead, runAnchor } from "./cratioAnchors.ts";
import { assertLeadHasNoFunnelPurchase } from "./funnelPurchase.ts";
import { isUuid, resolveSessionLead } from "./slotHolds.ts";
import { isCallbackTime } from "./callbackTimes.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export const CALLBACK_REASONS = ["2w_other_state", "no_4w_no_2w", "no_preferred_slot"] as const;
export type CallbackReason = (typeof CALLBACK_REASONS)[number];

export interface CallbackBody {
  client_session_id?: unknown;
  reason?: unknown;
  /** What the visitor answered, kept for Sales. Only these three keys are stored; anything else is dropped. */
  answers?: unknown;
  origin?: unknown;
}

/** The answers that lead to each reason: a mismatch is refused (the browser cannot ask for a callback it was not owed). */
export function answersFor(reason: CallbackReason, raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (reason === "no_preferred_slot") return { ok: true, value: {} };
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (a.licence4W !== "none") return { ok: false };
  if (reason === "no_4w_no_2w") {
    if (a.has2W !== false || a.sameState != null) return { ok: false };
    return { ok: true, value: { licence4W: "none", has2W: false, sameState: null } };
  }
  if (a.has2W !== true || a.sameState !== false) return { ok: false };
  return { ok: true, value: { licence4W: "none", has2W: true, sameState: false } };
}

import { syncDraftForLeadId } from "./leadDraftStore.ts";

/**
 * The visitor picked when they would like the call. Updates their request (one row per session and reason); changing the
 * choice is fine. Refused when there is no such request (the browser cannot invent one) or the window is not on the list.
 */
export async function handleCallbackTime(
  body: Record<string, unknown>,
  deps: { client: Db; now?: () => Date },
): Promise<Record<string, unknown>> {
  const client = deps.client;
  const sessionId = body.client_session_id;
  if (!isUuid(sessionId)) throw new BookingError(422, "validation_error", "We couldn't identify your session. Please refresh the page and try again.");
  if (!(CALLBACK_REASONS as readonly string[]).includes(String(body.reason))) throw new BookingError(422, "validation_error", "We couldn't understand that request.");
  if (!isCallbackTime(body.preferredTime)) throw new BookingError(422, "validation_error", "Please choose one of the times offered.");
  const request = await client.from("funnel_callback_requests").select("lead_id").eq("client_session_id", sessionId).eq("reason", String(body.reason)).maybeSingle();
  if (request.error) throw request.error;
  if (!request.data) throw new BookingError(404, "callback_not_found", "We could not find your request. Please try again.");
  await assertLeadHasNoFunnelPurchase(client, request.data.lead_id);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const { data, error } = await client
    .from("funnel_callback_requests")
    .update({ preferred_time: body.preferredTime, preferred_time_at: now, updated_at: now })
    .eq("client_session_id", sessionId)
    .eq("reason", String(body.reason))
    .select("id, lead_id");
  if (error) throw error;
  if (!data || data.length === 0) throw new BookingError(404, "callback_not_found", "We couldn't find your request. Please try again.");
  // CRATIO-ANCHOR SALES_CALLBACK: both No Licence exits reach this TODO after the call time is saved.
  // Use the stored request ID as the future delivery dedupe key when a customer changes their time.
  if (body.reason !== "no_preferred_slot") {
    await runAnchor(() => cratioSalesCallbackLead({
      requestId: data[0].id, leadId: data[0].lead_id, sessionId, reason: body.reason as CallbackReason, preferredTime: body.preferredTime,
    }));
  }
  // Cratio lead draft (shadow mode): the note carries the preferred time. Best-effort.
  if (data[0].lead_id) await syncDraftForLeadId(client, String(data[0].lead_id), deps.now);
  return { ok: true, preferredTime: body.preferredTime };
}

export async function handleCallbackRequest(body: CallbackBody, deps: { client: Db; now?: () => Date }): Promise<Record<string, unknown>> {
  const client = deps.client;
  const sessionId = body.client_session_id;
  if (!isUuid(sessionId)) {
    throw new BookingError(422, "validation_error", "We couldn't identify your session. Please refresh the page and try again.");
  }
  const reason = String(body.reason);
  if (!(CALLBACK_REASONS as readonly string[]).includes(reason)) {
    throw new BookingError(422, "validation_error", "We couldn't understand that request.");
  }
  const answers = answersFor(reason as CallbackReason, body.answers);
  if (!answers.ok) throw new BookingError(422, "validation_error", "Those answers don't lead to a callback.");

  // sign-up first: throws 422 lead_required when the session has no lead
  const leadId = await resolveSessionLead(client, sessionId);

  const terminal = reason === "no_preferred_slot";
  if (terminal) {
    await assertLeadHasNoFunnelPurchase(client, leadId);
    if (await hasCallbackLock(client, leadId)) return { ok: true, requested: true, alreadyRequested: true };
  }
  const storedAnswers = terminal ? { ...answers.value, booking_locked: true, origin: body.origin === "expert" ? "expert" : "schedule" } : answers.value;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const { data: created, error } = await client
    .from("funnel_callback_requests")
    .upsert({ client_session_id: sessionId, lead_id: leadId, reason, answers: storedAnswers, updated_at: now }, { onConflict: "client_session_id,reason", ignoreDuplicates: !terminal })
    .select("id")
    .maybeSingle();
  if (error) throw error;
  const isNew = Boolean(created?.id);

  // CRATIO-ANCHOR SALES_CALLBACK: preserve the existing preferred-slot callback hook, where call time is optional.
  if (isNew && reason === "no_preferred_slot") {
    await runAnchor(() => cratioSalesCallbackLead({ leadId, sessionId, reason, answers: answers.value }));
  }

  // Cratio lead draft (shadow mode): a callback request ends the journey. Best-effort.
  if (isNew) await syncDraftForLeadId(client, leadId, deps.now);

  return { ok: true, requested: true, alreadyRequested: !isNew };
}
