// Loads the RTO catalogue (booking_addons) and the rules (app_settings.rto_rules) for the engine.
import { readRtoRules, type CatalogueRow, type RtoRules } from "./rtoEngine.ts";
import { loadWebsiteCataloguePricing, websiteAddonEnabled, websiteAddonPrice, type WebsiteCataloguePricing } from "./websiteCataloguePricing.ts";

export const CATALOGUE_COLUMNS =
  "id, code, name, description, price, active, sort_order, vehicle_type, service_category, requires_ll, required_ll_vehicle_type, requires_same_state_ll, requires_migration, bundles_ll, price_is_placeholder";

// deno-lint-ignore no-explicit-any
export async function loadRtoCatalogue(client: any, pricing?: WebsiteCataloguePricing): Promise<{ rows: CatalogueRow[]; rules: RtoRules }> {
  const [{ data: rows, error }, { data: setting, error: settingError }, websitePricing] = await Promise.all([
    client.from("booking_addons").select(CATALOGUE_COLUMNS).like("code", "rto_%"),
    client.from("app_settings").select("value").eq("key", "rto_rules").maybeSingle(),
    pricing ?? loadWebsiteCataloguePricing(client),
  ]);
  if (error) throw error;
  if (settingError) throw settingError;
  const catalogue = ((rows ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    code: String(r.code),
    name: String(r.name),
    description: (r.description as string | null) ?? null,
    price: websiteAddonPrice(websitePricing, { code: r.code, price: r.price }) || 0,
    active: websiteAddonEnabled(websitePricing, { code: r.code, active: r.active }),
    sort_order: Number(r.sort_order) || 0,
    vehicle_type: (r.vehicle_type as CatalogueRow["vehicle_type"]) ?? null,
    service_category: (r.service_category as CatalogueRow["service_category"]) ?? null,
    requires_ll: r.requires_ll === true,
    required_ll_vehicle_type: (r.required_ll_vehicle_type as CatalogueRow["required_ll_vehicle_type"]) ?? null,
    requires_same_state_ll: r.requires_same_state_ll === true,
    requires_migration: r.requires_migration === true,
    bundles_ll: r.bundles_ll === true,
    price_is_placeholder: r.price_is_placeholder === true && !websitePricing.addons.has(String(r.code)),
  })) as CatalogueRow[];
  return { rows: catalogue, rules: readRtoRules(setting?.value) };
}
