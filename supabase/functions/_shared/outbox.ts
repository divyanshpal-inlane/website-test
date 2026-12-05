// The funnel's outbox: work that must happen AFTER a successful payment (schedule management hand-off, the Cratio lead,
// the sales-call task), kept apart from the payment so that a CRM or Ops failure can never roll back or block it.
//
//   * Idempotent: an item is identified by `dedupe_key`; enqueueing it twice (duplicate webhook, retried confirm) is a no-op.
//   * Independent: every item runs on its own; one failing does not stop the others.
//   * Retryable: a failure is logged on the row, retried with a growing delay (cron picks it up), and only after
//     MAX_ATTEMPTS is it parked as `dead` for a human. Nothing is ever lost silently.
//   * One runner per item: a row is claimed with a conditional update, so two processors cannot both send the same lead.
//
// Pure of Deno/network: the database client and the handlers are injected.

export type OutboxKind = "cratio_lead" | "sales_task" | "schedule_management" | "dp_cratio_lead";

export interface OutboxRow {
  id: string;
  kind: OutboxKind;
  dedupe_key: string;
  booking_id: string | null;
  shortage_id: string | null;
  status: "pending" | "processing" | "done" | "failed" | "dead";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  result: unknown;
}

export interface HandlerResult {
  ok: boolean;
  /** Anything worth keeping on the row (e.g. the CRM's reply). */
  result?: unknown;
  error?: string;
}
export type OutboxHandlers = Partial<Record<OutboxKind, (row: OutboxRow) => Promise<HandlerResult>>>;

export const MAX_ATTEMPTS = 6;
/** Minutes to wait before attempt n+1 (after n failures). */
export const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 720];
/** A row claimed longer ago than this is treated as abandoned by a crashed runner and may be claimed again. */
export const STALE_PROCESSING_MS = 5 * 60_000;

// deno-lint-ignore no-explicit-any
type Db = any;

export function nextDelayMinutes(attemptsSoFar: number): number {
  return BACKOFF_MINUTES[Math.min(Math.max(attemptsSoFar - 1, 0), BACKOFF_MINUTES.length - 1)];
}

/** Adds an item. Returns whether it was newly created; an existing item (same key) is left exactly as it is. */
export async function enqueue(
  client: Db,
  item: { kind: OutboxKind; dedupeKey: string; bookingId?: string | null; shortageId?: string | null },
): Promise<{ created: boolean; id: string | null }> {
  const { data, error } = await client
    .from("funnel_outbox")
    .upsert(
      { kind: item.kind, dedupe_key: item.dedupeKey, booking_id: item.bookingId ?? null, shortage_id: item.shortageId ?? null },
      { onConflict: "dedupe_key", ignoreDuplicates: true },
    )
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (data?.id) return { created: true, id: String(data.id) };
  const { data: existing, error: readError } = await client.from("funnel_outbox").select("id").eq("dedupe_key", item.dedupeKey).maybeSingle();
  if (readError) throw readError;
  return { created: false, id: existing?.id ? String(existing.id) : null };
}

export interface ProcessSummary {
  claimed: number;
  done: number;
  failed: number;
  dead: number;
}

/**
 * Runs due items (all of them, or only `onlyDedupeKeys`). Never throws: a handler's exception is an item failure.
 */
export async function processOutbox(
  client: Db,
  handlers: OutboxHandlers,
  opts: { now?: Date; limit?: number; onlyDedupeKeys?: string[] } = {},
): Promise<ProcessSummary> {
  const now = opts.now ?? new Date();
  const summary: ProcessSummary = { claimed: 0, done: 0, failed: 0, dead: 0 };
  let q = client.from("funnel_outbox").select("*").in("status", ["pending", "failed", "processing"]).lte("next_attempt_at", now.toISOString());
  if (opts.onlyDedupeKeys && opts.onlyDedupeKeys.length > 0) q = q.in("dedupe_key", opts.onlyDedupeKeys);
  const { data, error } = await q.limit(opts.limit ?? 25);
  if (error) {
    console.error("outbox: read_failed", error.message);
    return summary;
  }
  for (const row of (data ?? []) as OutboxRow[]) {
    if (row.status === "processing") {
      const claimedAt = Date.parse(String((row as unknown as { updated_at?: string }).updated_at ?? ""));
      if (Number.isFinite(claimedAt) && now.getTime() - claimedAt < STALE_PROCESSING_MS) continue; // someone is on it
    }
    // Claim: only one runner may take the item. The status it must still have is part of the condition.
    const { data: claimed, error: claimError } = await client
      .from("funnel_outbox")
      .update({ status: "processing", updated_at: now.toISOString() })
      .eq("id", row.id)
      .eq("status", row.status)
      .select("id");
    if (claimError || !claimed || claimed.length === 0) continue;
    summary.claimed++;

    const handler = handlers[row.kind];
    let outcome: HandlerResult;
    try {
      outcome = handler ? await handler(row) : { ok: false, error: `no handler for ${row.kind}` };
    } catch (e) {
      outcome = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }

    const attempts = row.attempts + 1;
    if (outcome.ok) {
      await client
        .from("funnel_outbox")
        .update({ status: "done", attempts, result: outcome.result ?? null, last_error: null, done_at: now.toISOString(), updated_at: now.toISOString() })
        .eq("id", row.id);
      summary.done++;
    } else if (attempts >= MAX_ATTEMPTS) {
      console.error("outbox: dead", row.kind, row.dedupe_key, outcome.error);
      await client
        .from("funnel_outbox")
        .update({ status: "dead", attempts, last_error: String(outcome.error ?? "failed").slice(0, 500), updated_at: now.toISOString() })
        .eq("id", row.id);
      summary.dead++;
    } else {
      console.error("outbox: will retry", row.kind, row.dedupe_key, `attempt ${attempts}`, outcome.error);
      await client
        .from("funnel_outbox")
        .update({
          status: "failed",
          attempts,
          last_error: String(outcome.error ?? "failed").slice(0, 500),
          next_attempt_at: new Date(now.getTime() + nextDelayMinutes(attempts) * 60_000).toISOString(),
          updated_at: now.toISOString(),
        })
        .eq("id", row.id);
      summary.failed++;
    }
  }
  return summary;
}
