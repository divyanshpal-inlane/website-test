// A pickup is a single selection. Never assemble a pin from two different records.
export type Pickup = { label: string; latitude: number; longitude: number };
type Point = { latitude?: unknown; longitude?: unknown };

export function pin(row?: Point | null) {
  const parse = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN;
  const lat = parse(row?.latitude);
  const lng = parse(row?.longitude);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    ? { lat, lng } : { lat: null, lng: null };
}

// Shortage rows round to six decimals. Restore the original precision only
// when the label and both stored coordinates identify this exact selection.
export function depositPoint<T extends Point & { location_label?: string | null }>(row: T, pickup?: Pickup | null) {
  const { lat, lng } = pin(row);
  const rounded = (x: number) => Math.round(x * 1e6) / 1e6;
  if (pickup && pickupLabel(row.location_label) === pickup.label && lat != null && lng != null &&
    rounded(lat) === rounded(pickup.latitude) && rounded(lng) === rounded(pickup.longitude)) return pickup;
  return row;
}

export function pinFields(row?: Point | null): Record<string, string> {
  const { lat, lng } = pin(row);
  return lat == null || lng == null ? {} : { latitude: String(lat), longitude: String(lng) };
}

export function pickupLabel(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 500) : "";
}

// Kept separate from analytics events, which must not store precise coordinates.
// deno-lint-ignore no-explicit-any
export async function savePickup(db: any, session: unknown, label: unknown, row: Point, selectedAt: unknown) {
  const { lat, lng } = pin(row);
  const text = pickupLabel(label);
  if (!session || !text || lat == null || lng == null) return;
  try {
    const { error } = await db.rpc("save_funnel_crm_pickup", {
      p_session: session, p_label: text, p_lat: lat, p_lng: lng,
      p_selected_ms: typeof selectedAt === "number" && Number.isSafeInteger(selectedAt) ? selectedAt : Date.now(),
    });
    if (error) console.warn("CRM pickup could not be saved", error.code);
  } catch {
    console.warn("CRM pickup storage unavailable");
  }
}

// deno-lint-ignore no-explicit-any
export async function loadPickup(db: any, leadId: string): Promise<Pickup | null> {
  try {
    const { data, error } = await db.from("funnel_crm_pickups").select("label,latitude,longitude").eq("lead_id", leadId).maybeSingle();
    if (error) console.warn("CRM pickup could not be loaded", error.code);
    return !error && data && pin(data).lat != null ? data : null;
  } catch {
    return null; // Legacy deployments without the optional lead snapshot.
  }
}
