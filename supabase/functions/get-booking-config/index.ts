// Direct booking configuration for the website.
// Publishes the serviceable areas, enabled courses, the add-on catalogue and
// the flow rules — all read from the DB, never hardcoded. When the flow is
// disabled (app_settings.booking_flow.enabled = false) only { enabled: false }
// is returned so the site can render a "coming soon" state.
//
// Phase 2 (gated pricing): when app_settings.pricing_experiment.enabled is true,
// each session is assigned to control (open pricing) or gated (prices withheld
// until lead capture). Prices are removed SERVER-SIDE from the payload for a
// locked gated session. The response is then never cacheable, because it varies
// by session. When the experiment is disabled the response is identical to the
// pre-Phase-2 behaviour, including its public cache header.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { WEBSITE_PRICING_PILOT_ENV, loadWebsiteCataloguePricing, websiteCoursePrice, websiteAddonEnabled, websiteAddonPrice } from "../_shared/websiteCataloguePricing.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse } from "../_shared/errors.ts";
import { serviceClient } from "../_shared/client.ts";
import { bookingCheckoutMode, readBookingFlowConfig, readSoftHoldMinutes } from "../_shared/config.ts";
import { contactOtpEnabled } from "../_shared/funnelContactOtp.ts";
import {
  PRICING_EXPERIMENT_SETTING_KEY,
  buildPriceGatedCatalogue,
  catalogueCachePolicy,
  catalogueGateApplies,
  readPricingExperimentConfig,
  resolvePricingAccess,
} from "../_shared/priceGate.ts";

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  try {
    const client = serviceClient();

    // The body is optional. The website sends the funnel session id and any
    // unlock proof it holds. Anything malformed is treated as anonymous, which
    // while the gate applies means locked.
    let body: Record<string, unknown> = {};
    try {
      const raw = await req.text();
      const parsed = raw && raw.trim() ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }

    const { data: settingRow } = await client
      .from("app_settings")
      .select("value")
      .eq("key", "booking_flow")
      .maybeSingle();

    const config = readBookingFlowConfig(settingRow?.value);
    const otpPilotOrigins = Deno.env.get("FUNNEL_CONTACT_OTP_PILOT_ORIGINS");
    const rules = {
      contactOtpEnabled: contactOtpEnabled(settingRow?.value, req.headers.get("origin"), otpPilotOrigins),
      holdMinutes: config.hold_minutes,
      softHoldMinutes: readSoftHoldMinutes(settingRow?.value, config.hold_minutes),
      bookingDaysAhead: config.booking_days_ahead,
      slotGridMinutes: config.gridMinutes,
      slotDurationMinutes: config.slotDurationMinutes,
      slotStart: config.slotStart,
      slotEnd: config.slotEnd,
      maxSlotsPerBooking: config.max_slots_per_booking,
      instructorGapMinutes: config.instructor_gap_minutes,
      femaleInstructorMode: config.female_instructor_mode,
      installmentModes: config.installment_modes,
      paymentMode: bookingCheckoutMode(config, settingRow?.value),
    };

    if (!config.enabled) {
      console.log("get-booking-config: flow disabled");
      return jsonResponse({ enabled: false, rules, gateway: config.gateway });
    }

    const { data: experimentRow } = await client
      .from("app_settings")
      .select("value")
      .eq("key", PRICING_EXPERIMENT_SETTING_KEY)
      .maybeSingle();
    const experiment = readPricingExperimentConfig(experimentRow?.value);

    const [areas, courses, addons, courseAddons, websitePricing] = await Promise.all([
      client
        .from("Serviceable_Areas")
        .select("id, name")
        .eq("active", true)
        .order("name"),
      client
        .from("Courses")
        .select("id, name, code, description, is_recommended, duration, total_lessons, price")
        .or("enabled.is.null,enabled.eq.true")
        .order("created_at"),
      client
        .from("booking_addons")
        .select("id, code, name, description, price, active")
        .order("sort_order"),
      client.from("course_addons").select("course_id, addon_id, included"),
      loadWebsiteCataloguePricing(client, { origin: req.headers.get("origin"), pilotOrigins: Deno.env.get(WEBSITE_PRICING_PILOT_ENV) }),
    ]);

    const courseRows = (courses.data || []).map((c) => ({
      id: c.id,
      name: c.name,
      code: c.code,
      description: c.description || null,
      isRecommended: Boolean(c.is_recommended),
      duration: Number(c.duration) || 0,
      totalLessons: Number(c.total_lessons) || 0,
      price: websiteCoursePrice(websitePricing, c) || 0,
    }));
    const addonRows = (addons.data || []).filter((a) => websiteAddonEnabled(websitePricing, a)).map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      description: a.description,
      price: websiteAddonPrice(websitePricing, a) || 0,
    }));

    // Phase 2: decide per session, server-side, before any price leaves here.
    // With the experiment off this is a no-op and the response is the
    // pre-Phase-2 payload, byte-for-byte, including its public cache header.
    const access = experiment.enabled
      ? await resolvePricingAccess(client, {
        config: experiment,
        clientSessionId: body.client_session_id,
        unlockProof: body.price_unlock_proof,
        secret: Deno.env.get("PRICE_UNLOCK_SECRET") ?? null,
        clientSupportsGate: body.supports_price_gate,
      })
      : { gateActive: false, locked: false, reason: "experiment_disabled" as const, sessionId: null };

    // A legacy client (TEMPORARY transition) gets the pre-Phase-2 response,
    // headers included, exactly as if the experiment were off.
    const gateApplies = catalogueGateApplies(access);
    const catalogue = buildPriceGatedCatalogue(courseRows, addonRows, access);

    return jsonResponse({
      enabled: true,
      gateway: config.gateway,
      rules,
      areas: (areas.data || []).map((a) => ({
        id: a.id,
        name: a.name,
      })),
      courses: catalogue.courses,
      addons: catalogue.addons,
      courseAddons: (courseAddons.data || []).map((row) => ({
        courseId: row.course_id,
        addonId: row.addon_id,
        included: Boolean(row.included),
      })),
      pricing: catalogue.pricing,
    }, 200, catalogueCachePolicy(gateApplies || Boolean(otpPilotOrigins) || Boolean(Deno.env.get(WEBSITE_PRICING_PILOT_ENV))));
  } catch (error) {
    return errorResponse(error);
  }
});
