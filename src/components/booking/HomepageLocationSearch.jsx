import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Headset, Loader2, MapPin, Rocket } from "lucide-react";
import { loadMapsApi, geocodeText } from "../../lib/googleMapsLoader";
import { trackFunnelEvent } from "../../utils/funnelTracking";
import { useBooking } from "../../context/BookingContext";

import { selectedPickup } from "../../utils/locationLabel";

// Roughly the Bengaluru urban area. It only BIASES the suggestions (Bengaluru places first); it must not restrict them,
// or outskirts such as Hoskote, Harohalli or Dobbaspet disappear, which page 1's search (no bounds) still offers.
const BENGALURU_BOUNDS = { south: 12.72, west: 77.38, north: 13.25, east: 77.85 };

/**
 * The homepage hero's location check (Figma "01 Home"): a Google Places autocomplete that favours Bengaluru that also
 * accepts a free-typed apartment name, a green "Check available slots" button that submits it, and "Talk to an expert".
 *
 * Layout (one component, two looks):
 *   - desktop (lg and up): one row. A white pill holds the input with the green button inside its right end, and
 *     "Talk to an expert" is a separate white pill to its right.
 *   - smaller screens: one white rounded card holding a full-width input and a full-width button stacked, with the
 *     "Not sure yet? Talk to an expert" link underneath.
 *
 * The visitor's location is resolved to a point here and handed to the booking funnel (`/book`). The activation-zone
 * check itself runs there, once the visitor's name and phone are in (sign-up comes first), so nothing is checked or
 * tracked before that. No raw text or coordinates are tracked.
 */
export default function HomepageLocationSearch() {
  const navigate = useNavigate();
  const { form, setForm } = useBooking();
  const routeLocation = useLocation();
  const inputRef = useRef(null);
  const autoRef = useRef(null);
  const pickedRef = useRef(null); // { lat, lng, label, text } from a suggestion or the GPS button
  const searchVersion = useRef(0);

  // undefined = loading, null = failed / no key, object = ready
  const [maps, setMaps] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // The stacked (smaller-screen) look uses the shorter placeholder from the mobile reference.
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    const onChange = () => setCompact(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadMapsApi().then((gm) => {
      if (!cancelled) setMaps(gm);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Back from the sign-up window (its close button): the place they typed is still in the box, and "Start learning" opens the window again.
  useEffect(() => {
    if (!routeLocation.state?.keepLocation || !inputRef.current || inputRef.current.value) return;
    const text = form.placeName || form.locationName || "";
    if (!text) return;
    inputRef.current.value = text;
    if (typeof form.latitude === "number" && typeof form.longitude === "number") {
      pickedRef.current = { lat: form.latitude, lng: form.longitude, label: form.locationName || text, text };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hand the point to the funnel. Everything about the zone check is cleared so /book runs it fresh after sign-up.
  const goToFunnel = useCallback(
    (point) => {
      if (point) {
        setForm({
          areaId: null,
          areaName: null,
          latitude: point.lat,
          longitude: point.lng,
          locationName: point.label,
          placeName: null,
          serviceable: false,
          inActivationZone: false,
          dpOffer: null,
          dpShortageId: null,
          startDate: null,
          preferredSlots: [],
          planPreview: null,
        });
      }
      navigate("/book");
    },
    [navigate, setForm],
  );

  // Places autocomplete, biased to Bengaluru (not restricted to it).
  useEffect(() => {
    if (!maps || !inputRef.current || autoRef.current) return undefined;
    try {
      const ac = new maps.places.Autocomplete(inputRef.current, {
        componentRestrictions: { country: "IN" },
        bounds: BENGALURU_BOUNDS,
        strictBounds: false,
        fields: ["name", "formatted_address", "geometry"],
      });
      ac.addListener("place_changed", () => {
        const place = ac.getPlace();
        const picked = selectedPickup(place, inputRef.current);
        pickedRef.current = null;
        if (!picked) return;
        searchVersion.current++;
        setBusy(false);
        const { latitude: lat, longitude: lng, locationName: label } = picked;
        if (inputRef.current) inputRef.current.value = label;
        pickedRef.current = { lat, lng, label, text: label };
        setError(null);
      });
      autoRef.current = ac;
    } catch (err) {
      console.error("Failed to initialize Google Maps Autocomplete:", err);
    }
    return () => {
      autoRef.current?.unbindAll();
      autoRef.current = null;
    };
  }, [maps]);

  const submit = useCallback(
    async (e) => {
      e?.preventDefault();
      if (busy) return;
      const text = inputRef.current?.value?.trim() || "";
      if (!text) {
        setError("Type your area or apartment to start.");
        return;
      }
      setError(null);

      // A suggestion that is still what's in the box.
      if (pickedRef.current && pickedRef.current.text === text) {
        goToFunnel(pickedRef.current);
        return;
      }
      // Maps is not available: don't block the visitor, the booking page has the map and its own search.
      if (!maps) {
        goToFunnel(null);
        return;
      }
      // Free text (e.g. an apartment name): resolve it to a point.
      setBusy(true);
      try {
        const version = ++searchVersion.current;
        const pt = await geocodeText(maps, text);
        if (version !== searchVersion.current || inputRef.current?.value?.trim() !== text) return;
        if (pt) {
          goToFunnel({ lat: pt.lat, lng: pt.lng, label: text });
        } else {
          setError(`We couldn't find "${text}". Try the area name, or pick a suggestion.`);
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, maps, goToFunnel],
  );

  const useCurrentLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setError("Your browser can't share its location. Please type your area instead.");
      return;
    }
    setBusy(true);
    setError(null);
    const version = ++searchVersion.current;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (version !== searchVersion.current) return;
        const { latitude, longitude } = position.coords;
        if (inputRef.current) inputRef.current.value = "Current location";
        pickedRef.current = { lat: latitude, lng: longitude, label: "Current location (GPS)", text: "Current location" };
        setBusy(false);
      },
      (err) => {
        if (version !== searchVersion.current) return;
        setError(
          err.code === err.PERMISSION_DENIED
            ? "Location access is off. Turn it on, or type your area instead."
            : "We couldn't get your location. Please type your area instead.",
        );
        setBusy(false);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  }, []);

  const placeholder = "Your apartment or nearest landmark";

  return (
    <form onSubmit={submit} className="w-full" data-testid="hero-location-form" noValidate>
      <div className="mx-auto flex w-full max-w-[460px] flex-col items-center gap-[18px] lg:max-w-none lg:flex-row lg:justify-center lg:gap-[17px]">
        {/* Location input + "Check available slots": one white card (stacked) / one white pill (desktop) */}
        <div className="relative z-10 w-full lg:w-[648px] lg:max-w-full lg:shrink">
          <div
            className="flex flex-col gap-[11px] rounded-[26px] border border-[#E7E4CF] bg-white p-[10px]
                       shadow-[0_12px_30px_rgba(60,72,86,0.12)]
                       lg:h-[68px] lg:flex-row lg:items-center lg:gap-0 lg:rounded-full lg:py-0 lg:pl-[27px] lg:pr-[9px]
                       lg:focus-within:border-[#00CE84]"
          >
            <div className="relative min-w-0 flex-1">
              {/* The green pin is also the "use my current location" button (no extra icon, as in the reference). */}
              <button
                type="button"
                onClick={useCurrentLocation}
                disabled={busy}
                className="absolute left-[8px] top-1/2 z-10 grid h-11 w-11 lg:h-9 lg:w-9 -translate-y-1/2 place-items-center rounded-full text-[#00CE84] transition hover:bg-[#00CE84]/10 disabled:opacity-50 lg:-left-[9px]"
                aria-label="Use my location"
                title="Use my location"
              >
                <MapPin className="h-5 w-5 lg:h-[18px] lg:w-[18px]" aria-hidden="true" />
              </button>
              <input
                ref={inputRef}
                type="text"
                autoComplete="off"
                enterKeyHint="search"
                aria-label="Your apartment or nearest landmark in Bengaluru"
                placeholder={placeholder}
                onChange={() => {
                  searchVersion.current++;
                  pickedRef.current = null;
                  setBusy(false);
                  setError(null);
                }}
                data-testid="hero-location-input"
                className="h-[55px] w-full min-w-0 rounded-full border-[1.5px] border-transparent bg-[#F4F2E8] pl-[52px] pr-5
                           font-['Bricolage_Grotesque'] text-[17px] text-[#141414] outline-none transition
                           placeholder:text-[#8E8B78] focus:border-[#00CE84]
                           lg:h-[50px] lg:border-0 lg:bg-transparent lg:pl-[31px] lg:pr-2"
              />
            </div>

            <div className="relative lg:shrink-0">
              <button
                type="submit"
                disabled={busy}
                data-testid="hero-check-slots"
                className="flex h-[56px] w-full items-center justify-center gap-2.5 overflow-hidden whitespace-nowrap rounded-full
                           bg-gradient-to-b from-[#00D68A] to-[#00C37C] px-6 transition-all duration-300
                           hover:brightness-95 active:translate-y-[1px] disabled:opacity-70
                           lg:h-[50px] lg:w-[264px] lg:border-2 lg:border-white lg:px-0
                           lg:shadow-[0_6px_14px_rgba(0,206,132,0.28)]"
              >
                {busy ? (
                  <Loader2 className="h-[18px] w-[18px] animate-spin text-white" aria-hidden="true" />
                ) : (
                  <Rocket className="h-[18px] w-[18px] text-white" strokeWidth={2.4} aria-hidden="true" />
                )}
                <span className="font-['Bricolage_Grotesque'] text-[17px] font-bold text-white">Start learning</span>
              </button>
            </div>
          </div>

        </div>

        {/* Talk to an expert: a white pill beside the input on desktop, an underlined link below the card otherwise */}
        <div className="relative z-10">
          <Link
            to="/signup"
            onClick={() =>
              void trackFunnelEvent("expert_contact_requested", {
                cta_location: "hero",
                page_type: "home",
              })
            }
            className="inline-flex items-center justify-center gap-2 whitespace-nowrap font-['Bricolage_Grotesque'] text-[16px] text-[#4B5563]
                       lg:h-[56px] lg:gap-3 lg:rounded-full lg:bg-white lg:px-7 lg:text-[17px]
                       lg:border lg:border-[#E7E4CF] lg:shadow-[0_12px_30px_rgba(60,72,86,0.12)] lg:transition-all lg:duration-300 lg:hover:scale-[1.02]"
          >
            <Headset className="h-5 w-5 shrink-0 text-black lg:h-[18px] lg:w-[18px]" strokeWidth={2.2} aria-hidden="true" />
            <span className="lg:hidden">Not sure yet?</span>
            <span className="font-bold text-black underline underline-offset-[3px] lg:no-underline">Talk to an expert</span>
          </Link>
        </div>
      </div>

      {error ? (
        <p role="alert" className="mt-3 text-center font-['Bricolage_Grotesque'] text-[13px] font-semibold text-[#B42318]" data-testid="hero-location-error">
          {error}
        </p>
      ) : null}
    </form>
  );
}
