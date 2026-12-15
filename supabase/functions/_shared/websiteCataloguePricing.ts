// Website funnel only. Shared Courses and booking_addons rows are never edited.
export type WebsiteCataloguePricing = {
  courses: Map<string, number>;
  addons: Map<string, number>;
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
  return { courses: prices(input.courses), addons: prices(input.addons) };
}

export async function loadWebsiteCataloguePricing(client: {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
}): Promise<WebsiteCataloguePricing> {
  const { data, error } = await client.from("app_settings").select("value")
    .eq("key", "website_catalogue_pricing").maybeSingle();
  if (error) throw error;
  return readWebsiteCataloguePricing(data?.value);
}

export function websiteCoursePrice(pricing: WebsiteCataloguePricing, course: { id: unknown; price: unknown }): number {
  return pricing.courses.get(String(course.id)) ?? Number(course.price);
}

export function websiteAddonPrice(pricing: WebsiteCataloguePricing, addon: { code: unknown; price: unknown }): number {
  return pricing.addons.get(String(addon.code)) ?? Number(addon.price);
}
