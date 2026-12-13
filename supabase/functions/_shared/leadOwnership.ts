// ONE LEAD SYSTEM for the funnel's first two cases (4W DL / 4W LL holders): who owns the Cratio lead of a customer.
//
// The lead is built from the customer's JSON draft (leadDraft.ts) and posted by the draft sender (cratioSender.ts). While the
// sender is in scope for a customer, the funnel's OTHER Cratio lead paths (the "Closed Won" outbox lead after a paid booking, the
// down-payment lead, the older priority-hold lead) stand down for that customer, so exactly one lead is made.
//
// Scope = app_settings.cratio_lead_sync.send: enabled, the licence is one of `cases`, and the phone starts with a listed prefix
// (test phase) or `all_phones` is true (go-live). `dry_run` posts nothing, so while it is on the older paths keep working: a
// customer is never left without a lead. A settings read that fails also leaves the older paths working.
//
// Pure of Deno/network: the database client is injected.

import { loadSettings } from "./leadDraftStore.ts";
import type { SendSettings, Segment } from "./leadDraft.ts";

// deno-lint-ignore no-explicit-any
type Db = any;
export type Licence4W = Segment | null | undefined;

/** Is this customer inside the sender's scope? (Says nothing about dry run: see draftOwnsLead.) */
export function inSendScope(send: SendSettings, licence: Licence4W, phone10: string): boolean {
  if (!send.enabled) return false;
  // no licence answer yet means the "unknown" kind of customer
  if (!send.cases.includes(licence ?? "unknown")) return false;
  if (send.allPhones) return true;
  return send.phonePrefixes.length > 0 && send.phonePrefixes.some((p) => phone10.startsWith(p));
}

/** The draft sender really posts this customer's lead (in scope, and not a dry run): the older lead paths stand down. */
export function draftOwnsLead(send: SendSettings, licence: Licence4W, phone10: string): boolean {
  return !send.dryRun && inSendScope(send, licence, phone10);
}

const last10 = (phone: unknown) => String(phone ?? "").replace(/\D/g, "").slice(-10);

/** Reads the settings and decides. Never throws; any problem means "not owned" (the older path keeps working). */
export async function draftOwnsLeadFor(client: Db, licence: Licence4W, phone: unknown): Promise<boolean> {
  try {
    const settings = await loadSettings(client);
    return draftOwnsLead(settings.send, licence, last10(phone));
  } catch (_e) {
    return false;
  }
}
