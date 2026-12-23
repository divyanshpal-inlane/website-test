// Phase 3 soft-hold lifecycle for the booking site.
//   action "status"  -> the caller's live hold (used after a page reload), or null
//   action "release" -> release the caller's active hold(s)
// Holds are created by get-booking-slots (softHold: true) and converted by
// create-booking (softHoldGroup). The table is server-only, so the browser can
// only reach it through these functions.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError, isBookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { isUuid, releaseSoftHolds } from "../_shared/slotHolds.ts";

interface SlotHoldRequest {
  action?: string;
  client_session_id?: string | null;
  hold_group?: string | null;
}

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  try {
    let body: SlotHoldRequest;
    try {
      body = (await req.json()) as SlotHoldRequest;
    } catch {
      throw new BookingError(422, "validation_error", "Invalid JSON body.");
    }

    const sessionId = body.client_session_id;
    if (!isUuid(sessionId)) {
      throw new BookingError(
        422,
        "validation_error",
        "We couldn't identify your session. Please refresh the page and try again.",
      );
    }

    const client = serviceClient();

    if (body.action === "status") {
      const nowIso = new Date().toISOString();
      const { data, error } = await client
        .from("booking_slot_holds")
        .select("hold_group, lesson, date, start_time, end_time, created_at, expires_at")
        .eq("client_session_id", sessionId)
        .eq("status", "active")
        .gt("expires_at", nowIso)
        .order("lesson", { ascending: true });
      if (error) throw error;
      const rows = (data ?? []) as Array<Record<string, unknown>>;
      if (rows.length === 0) {
        return jsonResponse({ softHold: null });
      }
      const expiresAt = rows
        .map((r) => String(r.expires_at))
        .sort()[0];
      // Resume the original hold; changing a setting must not change its duration or expiry.
      const createdAt = Math.min(...rows.map((r) => Date.parse(String(r.created_at))));
      const holdMinutes = Math.max(1, Math.round((Date.parse(expiresAt) - createdAt) / 60_000));
      return jsonResponse({
        softHold: {
          holdGroup: String(rows[0].hold_group),
          expiresAt,
          holdMinutes,
          lessons: rows.map((r) => ({
            lesson: Number(r.lesson),
            date: String(r.date),
            start_time: String(r.start_time).slice(0, 5),
            end_time: String(r.end_time).slice(0, 5),
          })),
        },
      });
    }

    if (body.action === "release") {
      const holdGroup = isUuid(body.hold_group) ? body.hold_group : null;
      const released = await releaseSoftHolds(client, sessionId, holdGroup);
      return jsonResponse({ released });
    }

    throw new BookingError(422, "validation_error", "Unknown hold action.");
  } catch (error) {
    if (isBookingError(error)) {
      return errorResponse(error);
    }
    console.error("slot-hold unexpected error:", error);
    return jsonResponse(
      { error: { code: "internal", message: "We couldn't update your hold right now. Please try again." } },
      500,
    );
  }
});
