// How a location is SHOWN to the customer, everywhere in the funnel: always as text, never as coordinates.
//
// Customer-visible pickup comes only from the selected or resolved place.
// Instructor coverage labels, coordinates and generic GPS labels are not pickup addresses.

const COORDINATES = /^\s*-?\d{1,3}(?:\.\d+)?\s*[,;]\s*-?\d{1,3}(?:\.\d+)?\s*$/;
const GENERIC = /^(?:current location(?: \(gps\))?|selected location|\(map pin\)|your selected location)$/i;

const text = (v) => (typeof v === "string" ? v.trim() : "");

/** True for "12.96539, 76.15232" style text. */
export function isCoordinateText(value) {
  return COORDINATES.test(text(value));
}

/** True for a stand-in that names no place ("Current location (GPS)"). */
export function isGenericPlace(value) {
  return GENERIC.test(text(value));
}

/** A real, human name for a place: not empty, not coordinates, not a stand-in. */
export function isPlaceName(value) {
  const t = text(value);
  return t !== "" && !isCoordinateText(t) && !isGenericPlace(t);
}

/**
 * The text to show for the customer's location.
 * @param {{locationName?: string|null, placeName?: string|null}} form
 */
export function displayLocation(form) {
  return readableLocation(form?.locationName, [form?.placeName]);
}

// Autocomplete puts the selected suggestion (including landmark) in the input.
// Keep that exact text and the geometry returned by the same place_changed event.
export function selectedPickup(place, input) {
  const loc = place?.geometry?.location;
  const latitude = loc?.lat?.();
  const longitude = loc?.lng?.();
  const locationName = readableLocation(input?.value, [place?.formatted_address, place?.name]);
  if (!locationName || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { locationName, latitude, longitude };
}

export function crmPickupFields(pickup) {
  const label = text(pickup?.locationName);
  if (!label) return {};
  const { latitude, longitude } = pickup;
  return {
    locality: label, customerLocation: label,
    ...(Number.isFinite(latitude) && Number.isFinite(longitude)
      ? { latitude: String(latitude), longitude: String(longitude) } : {}),
  };
}

/** The same rule for a value being sent to the server or stored (never coordinates; empty when there is nothing readable). */
export const readableLocation = (value, fallbacks = []) => text([value, ...fallbacks].find(isPlaceName));
