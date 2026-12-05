// The white (serviceable) zone: where Inlane offers service at all, independent of which instructors exist today.
// Source of truth: `service_area_zones` (edited on the Instructor Zone Map). A point is in the white zone when it is
// inside a `serviceable` ring and inside no `excluded` pocket. Reuses the polygon helpers the serviceability check
// already uses; instructor polygons play no part here.

import { normalizeZoneRings, pointInPolygon, type ZoneRings } from "./serviceability.ts";

export interface WhiteZonePiece {
  kind: "serviceable" | "excluded";
  rings: ZoneRings;
}

/** Parses raw `service_area_zones` rows. Rows with unusable geometry are dropped, never guessed. */
export function parseWhiteZone(rows: Array<{ kind?: unknown; coordinates?: unknown }> | null | undefined): WhiteZonePiece[] {
  const out: WhiteZonePiece[] = [];
  for (const r of rows ?? []) {
    if (!r || typeof r !== "object") continue;
    if (r.kind !== "serviceable" && r.kind !== "excluded") continue;
    const rings = normalizeZoneRings(r.coordinates);
    if (rings.length > 0) out.push({ kind: r.kind, rings });
  }
  return out;
}

/**
 * Is the point inside the white zone? Returns `null` when the zone cannot be evaluated (no serviceable piece was
 * loaded): an unknown answer must never be treated as "inside" (that would cause a false DP trigger).
 */
export function isInWhiteZone(lat: number, lng: number, pieces: WhiteZonePiece[]): boolean | null {
  const serviceable = pieces.filter((p) => p.kind === "serviceable");
  if (serviceable.length === 0) return null;
  const inside = serviceable.some((p) => pointInPolygon(lat, lng, p.rings));
  if (!inside) return false;
  return !pieces.some((p) => p.kind === "excluded" && pointInPolygon(lat, lng, p.rings));
}

/** Reads the zone. A failed read throws: callers treat that as "unknown", not as outside. */
// deno-lint-ignore no-explicit-any
export async function fetchWhiteZone(client: any): Promise<WhiteZonePiece[]> {
  const { data, error } = await client.from("service_area_zones").select("kind, coordinates");
  if (error) throw error;
  return parseWhiteZone(data as Array<{ kind?: unknown; coordinates?: unknown }>);
}

/** Convenience: the verdict for a point, `null` on any failure to read or evaluate the zone. */
// deno-lint-ignore no-explicit-any
export async function whiteZoneVerdict(client: any, lat: number, lng: number): Promise<boolean | null> {
  try {
    return isInWhiteZone(lat, lng, await fetchWhiteZone(client));
  } catch (e) {
    console.error("whiteZone: lookup_failed", e instanceof Error ? e.message : e);
    return null;
  }
}
