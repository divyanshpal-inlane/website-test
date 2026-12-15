// The two places a DP shortage is detected, as functions both edge functions call:
//
//   detectLocationShortage    (check-location-serviceability)  Case A  NO_ACTIVE_INSTRUCTOR
//   detectAssignmentShortage  (get-booking-slots)              Case B  COURSE_ASSIGNMENT_FAILED
//
// They only READ signals the system already produces (the serviceability result, the scheduler's reason). They never
// make an availability decision of their own, they never throw, and the shortage is recorded whether or not the DP
// feature is switched on; the customer-facing offer is returned only when it is.

import { classifyAssignmentFailure, classifyLocation, dpPopupMessage, readDpSettings, type ShortageReason } from "./dpFlow.ts";
import { recordShortage } from "./dpStore.ts";
import type { ServiceabilityResult } from "./serviceability.ts";
import { whiteZoneVerdict } from "./whiteZone.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export interface DpOffer {
  reason: ShortageReason;
  shortageId: string;
  amount: number;
  noLicenceAmount: number | null;
  message: string;
}

async function settings(client: Db) {
  try {
    const { data } = await client.from("app_settings").select("value").eq("key", "priority_hold").maybeSingle();
    return readDpSettings(data?.value);
  } catch {
    return readDpSettings(null);
  }
}

const offerFor = (s: ReturnType<typeof readDpSettings>, reason: ShortageReason, id: string): DpOffer | null =>
  s.enabled ? { reason, shortageId: id, amount: s.amount, noLicenceAmount: s.noLicenceAmount, message: dpPopupMessage(reason, s.amount) } : null;

/**
 * Case A. `whiteZone` is `null` when the zone could not be read: that is never a trigger. A point outside the white
 * zone is never a trigger either (it stays "not serviceable").
 */
export async function detectLocationShortage(a: {
  client: Db;
  lat: number;
  lng: number;
  result: Pick<ServiceabilityResult, "serviceable" | "eligibleInstructorCount" | "zoneInstructorIds">;
  sessionId: unknown;
  locationLabel?: string | null;
  userAgent?: string | null;
}): Promise<{ whiteZone: boolean | null; dp: DpOffer | null }> {
  if (a.result.serviceable) return { whiteZone: null, dp: null };
  const whiteZone = await whiteZoneVerdict(a.client, a.lat, a.lng);
  const reason = classifyLocation({ inWhiteZone: whiteZone, serviceable: false });
  if (!reason) return { whiteZone, dp: null };
  const cfg = await settings(a.client);
  const label = (a.locationLabel && a.locationLabel.trim()) || `${a.lat.toFixed(5)}, ${a.lng.toFixed(5)}`;
  const rec = await recordShortage({
    client: a.client,
    sessionId: a.sessionId,
    reason,
    dpAmount: cfg.amount,
    userAgent: a.userAgent,
    location: { label, latitude: a.lat, longitude: a.lng },
    zoneCheck: { inWhiteZone: true, serviceable: false, eligibleInstructorCount: a.result.eligibleInstructorCount },
    algorithmFlag: null,
    algorithmResult: { check: "resolveServiceability", serviceable: false, eligibleInstructorCount: a.result.eligibleInstructorCount },
    eligibleInstructorCount: 0,
    instructors: [],
  });
  return { whiteZone, dp: rec ? offerFor(cfg, reason, rec.id) : null };
}

/**
 * Case B. `failureReason` is the scheduler's reason for `ok: false`. Only INSUFFICIENT_SLOTS and NO_AVAILABILITY are a
 * shortage; CONTENTION, ALREADY_ASSIGNED, INVALID_REQUEST, NO_INSTRUCTOR and any error are not.
 */
export async function detectAssignmentShortage(a: {
  client: Db;
  failureReason: unknown;
  failureDetail?: Record<string, unknown> | null;
  sessionId: unknown;
  userAgent?: string | null;
  location?: { label?: string | null; areaId?: string | null; areaName?: string | null; latitude?: number | null; longitude?: number | null };
  course: { id: string; name: string | null; price: number | null; lessons: number | null };
  availability?: Record<string, unknown> | null;
  licence?: Record<string, unknown> | null;
  instructors?: Array<{ id: string; name: string | null }>;
}): Promise<DpOffer | null> {
  const reason = classifyAssignmentFailure(a.failureReason);
  if (!reason) return null;
  const cfg = await settings(a.client);
  const instructors = a.instructors ?? [];
  const rec = await recordShortage({
    client: a.client,
    sessionId: a.sessionId,
    reason,
    dpAmount: cfg.amount,
    userAgent: a.userAgent,
    location: a.location,
    zoneCheck: { inWhiteZone: true, serviceable: true, eligibleInstructorCount: instructors.length },
    algorithmFlag: `scheduler.ok=false:${String(a.failureReason)}`,
    algorithmResult: { ok: false, reason: String(a.failureReason), detail: a.failureDetail ?? null },
    course: a.course,
    availability: a.availability ?? null,
    licence: a.licence ?? null,
    eligibleInstructorCount: instructors.length,
    instructors,
  });
  return rec ? offerFor(cfg, reason, rec.id) : null;
}
