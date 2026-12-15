// Live quote for the service-selection page: which RTO services apply, which are mandatory, and the total.
// Read-only. The same engine runs again inside create-booking before any order exists, so this is advice for the
// page, never the authority on price.
//
// Body: { qualification: { service, vehicles, licences }, selected?: string[], courseId?: string }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { BookingError, errorResponse, isBookingError } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { loadRtoCatalogue } from "../_shared/rtoCatalogue.ts";
import { WEBSITE_PRICING_PILOT_ENV, loadWebsiteCataloguePricing, websiteCoursePrice } from "../_shared/websiteCataloguePricing.ts";
import { caseTypeFor, includesClasses, legacyLicenceFields, normalizeQualification, resolveRto } from "../_shared/rtoEngine.ts";

serve(async (req: Request) => {
  const options = handleOptions(req);
  if (options) return options;
  if (req.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST." } }, 405);

  try {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      throw new BookingError(422, "validation_error", "Invalid JSON body.");
    }
    const q = normalizeQualification(body.qualification);
    if (!q.ok) throw new BookingError(422, q.code, q.message);
    const selected = Array.isArray(body.selected) ? body.selected.filter((s): s is string => typeof s === "string").slice(0, 20) : [];

    const client = serviceClient();
    const websitePricing = await loadWebsiteCataloguePricing(client, { origin: req.headers.get("origin"), pilotOrigins: Deno.env.get(WEBSITE_PRICING_PILOT_ENV) });
    const { rows, rules } = await loadRtoCatalogue(client, websitePricing);
    const res = resolveRto(q.value, selected, rows, rules);

    // Price comes from server catalogue settings, never from the request.
    let course: { id: string; name: string; price: number; totalLessons: number } | null = null;
    if (includesClasses(q.value) && typeof body.courseId === "string" && body.courseId) {
      const { data } = await client.from("Courses").select("id, name, price, total_lessons").eq("id", body.courseId).maybeSingle();
      if (data) course = { id: String(data.id), name: String(data.name), price: websiteCoursePrice(websitePricing, data) || 0, totalLessons: Number(data.total_lessons) || 0 };
    }
    const courseFee = course?.price ?? 0;
    return jsonResponse({
      service: res.service,
      caseType: caseTypeFor(q.value, res),
      includesClasses: includesClasses(q.value),
      qualification: q.value,
      legacy: legacyLicenceFields(q.value),
      offers: res.offers,
      lines: res.lines,
      dropped: res.dropped,
      notes: res.notes,
      needsSelection: res.needsSelection,
      addonIds: res.lines.map((l) => l.addonId),
      course,
      summary: {
        courseFee,
        mandatory: res.lines.filter((l) => l.mandatory).reduce((s, l) => s + l.price, 0),
        optional: res.lines.filter((l) => !l.mandatory).reduce((s, l) => s + l.price, 0),
        rtoTotal: res.rtoTotal,
        discount: 0,
        total: courseFee + res.rtoTotal,
        currency: "INR",
      },
    });
  } catch (error) {
    if (isBookingError(error)) return errorResponse(error);
    console.error("rto-quote: failed", error instanceof Error ? error.message : error);
    return jsonResponse({ error: { code: "internal", message: "Something went wrong. Please try again." } }, 500);
  }
});
