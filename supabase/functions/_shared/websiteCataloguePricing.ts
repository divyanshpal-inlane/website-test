// Website funnel only. Shared Courses and booking_addons rows are never edited.
import { originInPilot } from "./funnelContactOtp.ts";

export const WEBSITE_PRICING_PILOT_ENV = "FUNNEL_WEBSITE_PRICING_PILOT_ORIGINS";
export type WebsiteCataloguePricing = {
  courses: Map<string, number>;
  addons: Map<string, number>;
  enabledAddons: Set<string>;
};

export function readWebsiteCataloguePricing(raw: unknown): WebsiteCataloguePricing {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  function prices(value: unknown) {
    return new Map<string, number>(Object.entries(
      value && typeof value === "object" && !Array.isArray(value) ? value : {},
    ).filter((entry): entry is [string, number] => {
      const amount = entry[1];
      return typeof amount === "number" && Number.isFinite(amount) && amount > 0 && amount < 1_000_000 &&
        Math.abs(Math.round(amount * 100) - amount * 100) < 0.00001;
    }));
  }
  const addons = prices(input.addons);
  const enabledAddons = new Set((Array.isArray(input.enabled_addons) ? input.enabled_addons : []).filter(
    (code): code is string => typeof code === "string" && addons.has(code),
  ));
  return { courses: prices(input.courses), addons, enabledAddons };
}

export async function loadWebsiteCataloguePricing(client: {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
}, scope?: { origin?: string | null; pilotOrigins?: string }): Promise<WebsiteCataloguePricing> {
  if (!originInPilot(scope?.origin, scope?.pilotOrigins)) return readWebsiteCataloguePricing(null);
  const { data, error } = await client.from("app_settings").select("value")
    .eq("key", "website_catalogue_pricing").maybeSingle();
  if (error) throw error;
  return readWebsiteCataloguePricing(data?.value);
}

export function websiteCoursePrice(pricing: WebsiteCataloguePricing, course: { id: unknown; price: unknown }): number {
  return pricing.courses.get(String(course.id)) ?? Number(course.price);
}

export function websiteAddonEnabled(pricing: WebsiteCataloguePricing, addon: { code: unknown; active: unknown }): boolean {
  return addon.active === true || pricing.enabledAddons.has(String(addon.code));
}

export function websiteAddonPrice(pricing: WebsiteCataloguePricing, addon: { code: unknown; price: unknown }): number {
  return pricing.addons.get(String(addon.code)) ?? Number(addon.price);
}
