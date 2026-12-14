import { useEffect, useRef, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { CheckCircle2, ChevronDown, Loader2, MapPin, XCircle, Navigation, Search } from "lucide-react";
import { checkLocationServiceability } from "../../services/bookingApi";
import { displayLocation, isPlaceName, readableLocation, selectedPickup } from "../../utils/locationLabel";

// A name from the server counts only if it is words (never "12.96, 76.15").
const textOnly = (v) => (isPlaceName(v) ? String(v).trim() : "");
import { loadMapsApi, geocodeText, geocodeLatLng } from "../../lib/googleMapsLoader";

const DEFAULT_CENTER = { lat: 12.9716, lng: 77.5946 };
const DEFAULT_ZOOM = 11;
const PICK_ZOOM = 15;

// Brand-green draggable pin (Swiggy/Zomato/Porter style). Anchored at the tip.
const PIN_ICON_URI = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="46" viewBox="0 0 36 46">
     <path d="M18 0C8.06 0 0 8.06 0 18c0 13.5 18 28 18 28s18-14.5 18-28C36 8.06 27.94 0 18 0z" fill="#00ce84"/>
     <circle cx="18" cy="18" r="7" fill="#ffffff"/>
   </svg>`,
)}`;

export default function BookingLocationSelector({
  form,
  onChange,
  hideHeading = false,
}) {
  const navigate = useNavigate();
  const inputRef = useRef(null);
  const mapElRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const clickListenerRef = useRef(null);
  const autoRef = useRef(null);
  const selection = useRef(0);
  const picked = useRef(null);
  useEffect(() => () => { selection.current++; }, []);
  // The name of the place the visitor clicked in the suggestions (kept so a location is always shown as text).
  const placeNameRef = useRef("");

  // undefined = loading, null = failed / no key, object = ready
  const [maps, setMaps] = useState(undefined);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState(null);
  const [geoError, setGeoError] = useState(null);
  const [selected, setSelected] = useState(
    form.latitude != null && form.longitude != null
      ? { lat: form.latitude, lng: form.longitude, label: form.locationName || "" }
      : null,
  );

  // The full search UI (search box, search button, location button, map) is tucked behind a "Change location" bar once a
  // location is known; with no location yet it is open.
  const [expanded, setExpanded] = useState(() => !form.locationName);

  // A point with no zone result yet (it came from the homepage hero): checked automatically once the map is ready.
  const autoCheckedRef = useRef(false);
  const [autoPending, setAutoPending] = useState(
    form.latitude != null && form.longitude != null && form.serviceable !== true && form.inActivationZone !== true,
  );

  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  // Load the Maps JS API once for the whole app
  useEffect(() => {
    let cancelled = false;
    loadMapsApi().then((gm) => {
      if (!cancelled) setMaps(gm);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const checkAndUpdate = useCallback(async (latitude, longitude, rawName, inputSource = "unknown") => {
    // Always text: a coordinates label becomes the clicked place's name, or nothing (the area name fills in below).
    const version = ++selection.current;
    const locationName = readableLocation(rawName);
    onChangeRef.current({ serviceable: false, inActivationZone: false, dpOffer: null, dpShortageId: null,
      areaId: null, areaName: null, latitude, longitude, locationName, placeName: locationName, softHold: null });
    setChecking(true);
    setError(null);
    const fail = () => {
      onChangeRef.current({
        areaId: null,
        areaName: null,
        latitude: null,
        longitude: null,
        locationName,
        serviceable: false,
        inActivationZone: false,
        dpOffer: null,
        startDate: null,
        preferredSlots: [],
        planPreview: null,
      });
    };
    try {
      const result = await checkLocationServiceability({ latitude, longitude, input_source: inputSource, location_label: locationName });
      if (version !== selection.current) return;

      const areaLabel = result.areaName || "Not serviceable";
      console.log(
        `%c[location] ${locationName || "(map pin)"} - ${areaLabel}`,
        "color:#00ce84;font-weight:bold",
      );

      if (result.serviceable) {
        // Serviceability = a non-rough instructor polygon covers the point. The
        // area name is only a display label (areaId may legitimately be null).
        onChangeRef.current({
          areaId: result.areaId || null,
          areaName: textOnly(result.areaName) || textOnly(result.areaLabel) || locationName || null,
          placeName: placeNameRef.current || null,
          latitude,
          longitude,
          locationName: locationName || textOnly(result.areaName) || textOnly(result.areaLabel) || null,
          serviceable: true,
          inActivationZone: false,
          dpOffer: null,
          startDate: null,
          preferredSlots: [],
          planPreview: null,
        });
      } else if (result.whiteZone === true) {
        // Inside the activation zone but no instructor yet. The location step only checks the zone; what happens
        // next depends on the licence answer (DP for "Yes, I have one", the LL/DL pipeline for "No, not yet").
        onChangeRef.current({
          areaId: null,
          areaName: locationName || null,
          placeName: placeNameRef.current || null,
          latitude,
          longitude,
          locationName: locationName || null,
          serviceable: false,
          inActivationZone: true,
          dpOffer: result.dp || null,
          startDate: null,
          preferredSlots: [],
          planPreview: null,
        });
      } else {
        // Not in our activation zone: nothing can be booked, so show the courses and say we will be there later.
        fail();
        navigate("/book/not-in-area");
      }
    } catch (e) {
      if (version !== selection.current) return;
      console.error("[location] serviceability check failed:", e);
      setError(
        e?.code === "validation_error" && typeof e?.message === "string"
          ? e.message
          : "We couldn't verify your location right now. Please check your connection and try again.",
      );
      fail();
    } finally {
      if (version === selection.current) setChecking(false);
    }
  }, []);

// Reverse-geocode a coordinate into a human label (falls back to the text in
  // the search box, then the clicked place's name; never coordinates).
  const labelFor = useCallback(async (lat, lng) => {
    const gm = window.google?.maps;
    const guess = gm ? await geocodeLatLng(gm, lat, lng) : null;
    return guess || "Selected location";
  }, []);

  // Single entry point for any picked location: move pin, zoom map, check serviceability
  const applyLocation = useCallback(
    (lat, lng, label, inputSource = "search") => {
      const map = mapRef.current;
      const gm = window.google?.maps;
      if (!gm) return;

      // Tear down the old pin
      if (markerRef.current) {
        markerRef.current.setMap(null);
        markerRef.current = null;
      }

      const position = { lat, lng };
      markerRef.current = new gm.Marker({
        map,
        position,
        title: label || "Selected location",
        draggable: true,
        icon: { url: PIN_ICON_URI, anchor: new gm.Point(18, 46) },
        animation: gm.Animation?.DROP,
      });

      // Pin drag = fine-tune. Reverse-geocode the NEW position so the label
      // follows the actual pin ("search first, drag to refine").
      if (markerRef.current) {
        markerRef.current.addListener("dragend", (ev) => {
          const p = ev.latLng;
          const dLat = p.lat();
          const dLng = p.lng();
          void (async () => {
            const version = ++selection.current;
            const dLabel = await labelFor(dLat, dLng);
            if (version !== selection.current) return;
            placeNameRef.current = dLabel;
            picked.current = { lat: dLat, lng: dLng, label: dLabel };
            if (inputRef.current) inputRef.current.value = dLabel;
            setSelected({ lat: dLat, lng: dLng, label: dLabel });
            checkAndUpdate(dLat, dLng, dLabel, "map_pin");
          })();
        });
      }

      if (map) {
        map.setCenter(position);
        map.setZoom(PICK_ZOOM);
      }

      picked.current = { lat, lng, label };
      placeNameRef.current = label;
      if (inputRef.current) inputRef.current.value = label;
      setSelected({ lat, lng, label });
      checkAndUpdate(lat, lng, label, inputSource);
    },
    [checkAndUpdate, labelFor],
  );

  // Create the map once the API is ready and the container exists
  useEffect(() => {
    if (!maps || !mapElRef.current || mapRef.current) return;

    const map = new maps.Map(mapElRef.current, {
      center: selected ? { lat: selected.lat, lng: selected.lng } : DEFAULT_CENTER,
      zoom: selected ? PICK_ZOOM : DEFAULT_ZOOM,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
    });
    mapRef.current = map;

// Click anywhere on the map to drop/move the pin
    clickListenerRef.current = map.addListener("click", (e) => {
      const lat = e.latLng.lat();
      const lng = e.latLng.lng();
      void (async () => {
        const version = ++selection.current;
        const label = await labelFor(lat, lng);
        if (version !== selection.current) return;
        applyLocation(lat, lng, label, "map_click");
      })();
    });
  }, [maps, selected, applyLocation, labelFor]);

  // The map was created while its box could be hidden: when the box opens, repaint it and centre it on the pin.
  useEffect(() => {
    if (!expanded || !mapRef.current || !window.google?.maps) return;
    const gm = window.google.maps;
    const t = setTimeout(() => {
      gm.event.trigger(mapRef.current, "resize");
      if (selected) mapRef.current.setCenter({ lat: selected.lat, lng: selected.lng });
    }, 60);
    return () => clearTimeout(t);
  }, [expanded, selected]);

  // The homepage hero hands over a resolved point that has not been checked yet (sign-up comes first, so the zone
  // check runs here). Check it once, with the pin placed on the map; a visitor who already has a result is untouched.
  useEffect(() => {
    if (!maps || !autoPending || autoCheckedRef.current || !selected) return;
    autoCheckedRef.current = true;
    setAutoPending(false);
    const label = selected.label || form.locationName || "";
    if (inputRef.current && label) inputRef.current.value = label;
    applyLocation(selected.lat, selected.lng, label, "search");
  }, [maps, autoPending, selected, applyLocation, form.locationName]);

  // Attach the Places Autocomplete widget to the input
  useEffect(() => {
    if (!maps || !inputRef.current || autoRef.current) return;
    try {
      const ac = new maps.places.Autocomplete(inputRef.current, {
        componentRestrictions: { country: "IN" },
        fields: ["name", "formatted_address", "geometry"],
      });
      ac.addListener("place_changed", () => {
        const place = ac.getPlace();
        const pickup = selectedPickup(place, inputRef.current);
        if (pickup) applyLocation(pickup.latitude, pickup.longitude, pickup.locationName);
      });
      autoRef.current = ac;
    } catch (err) {
      console.error("Failed to initialize Google Maps Autocomplete:", err);
    }
    return () => {
      autoRef.current?.unbindAll();
      autoRef.current = null;
    };
  }, [maps, applyLocation]);

  // Text search fallback (Enter / Search button) when no suggestion was picked
  const runSearch = useCallback(async () => {
    const text = inputRef.current?.value?.trim();
    if (!text) return;
    setGeoError(null);

    if (!maps) {
      setGeoError(
        maps === null
          ? "Google Maps isn't configured — please search using the map."
          : "Still loading the map — try again in a moment.",
      );
      return;
    }
    if (picked.current?.label === text) {
      applyLocation(picked.current.lat, picked.current.lng, text);
      return;
    }
    const version = ++selection.current;
    const pt = await geocodeText(maps, text);
    if (version !== selection.current || text !== inputRef.current?.value?.trim()) return;
    if (pt) {
      applyLocation(pt.lat, pt.lng, text);
    } else {
      setGeoError(`Couldn't find "${text}". Try a different area or click a suggestion.`);
    }
  }, [maps, applyLocation]);

  const handleUseCurrentLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setError("Geolocation is not supported by your browser. Please search for your location instead.");
      return;
    }
    setChecking(true);
    setError(null);
    const version = ++selection.current;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (version !== selection.current) return;
        const { latitude, longitude } = position.coords;
        applyLocation(latitude, longitude, "Current location (GPS)", "gps");
      },
      (err) => {
        if (version !== selection.current) return;
        let msg = "We couldn't get your location. ";
        switch (err.code) {
          case err.PERMISSION_DENIED:
            msg += "Location access is off. Please turn it on, or search for your location instead.";
            break;
          case err.POSITION_UNAVAILABLE:
            msg += "Location unavailable. Please try again or search for your location.";
            break;
          case err.TIMEOUT:
            msg += "That took too long. Please try again, or search for your location.";
            break;
          default:
            msg += "Please search for your location instead.";
        }
        setError(msg);
        setChecking(false);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  }, [applyLocation]);

  return (
    <section>
      {/* Heading is suppressed when the caller already renders this copy itself
          (e.g. the pre-funnel location entry page). */}
      {!hideHeading && (
        <div className="mb-4 flex items-start gap-3">
          <span className="lane-roundel lane-roundel-cyan">
            <MapPin className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="lane-eyebrow">Step 01 · Where</p>
            <h2 className="lane-h2 mt-1">Where do you want your driving lessons?</h2>
            <p className="lane-body mt-1">
              Search for your area or tap the map, then drag the pin to your exact pickup point.
            </p>
          </div>
        </div>
      )}

      {/* Status messages */}
      {form.serviceable && displayLocation(form) && (
        <div className="mt-3 flex items-start gap-3 rounded-[16px] border-[1.5px] border-lane-ink bg-lane-palelime p-4">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-lane-green text-white">
            <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-[15px] font-bold text-lane-ink">Good news! Lane drives in {isPlaceName(form.areaName) ? form.areaName : displayLocation(form)}.</p>
            <p className="lane-meta mt-0.5 break-words">Pickup: {displayLocation(form)}</p>
          </div>
        </div>
      )}

      {form.inActivationZone && !form.serviceable && !checking && !error && (
        <div className="mt-3 flex items-start gap-3 rounded-[16px] border-[1.5px] border-[#F2C14E] bg-[#FFF8E6] p-4">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-lane-yellow text-lane-ink">
            <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-[15px] font-bold text-lane-ink">Lane is starting in {isPlaceName(form.areaName) ? form.areaName : displayLocation(form)} soon.</p>
            <p className="lane-meta mt-0.5 break-words">Instructors are joining now. Reserve your place today and be first in line.</p>
          </div>
        </div>
      )}

      {form.locationName && !form.serviceable && !form.inActivationZone && !checking && !error && !autoPending && (
        <div className="mt-3 flex items-start gap-3 rounded-[16px] border border-[#F2C14E] bg-[#FFF8E6] p-4">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-lane-yellow text-lane-ink">
            <XCircle className="h-5 w-5" aria-hidden="true" />
          </span>
          <p className="text-[13px] leading-[1.35] text-[#6B5320]">
            We don't teach at this exact spot yet. Try a nearby place where you can meet your instructor.
          </p>
        </div>
      )}

      {/* Change-location bar: the whole search UI sits behind it. */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-controls="location-panel"
        data-testid="change-location"
        className="mt-3 flex min-h-[44px] w-full items-center justify-between gap-3 rounded-full border-[1.5px] border-lane-ink bg-white px-4 py-2 text-left text-[14px] font-bold text-lane-ink shadow-sticker-sm transition hover:bg-lane-lime/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lane-ink"
      >
        <span className="flex min-w-0 items-center gap-2">
          <MapPin className="h-4 w-4 shrink-0 text-lane-green" aria-hidden="true" />
          <span className="truncate">{expanded ? (form.locationName ? "Hide map" : "Where should we pick you up?") : "Change pickup location"}</span>
        </span>
        <ChevronDown className={"h-4 w-4 shrink-0 transition-transform duration-200 " + (expanded ? "rotate-180" : "")} aria-hidden="true" />
      </button>

      <div id="location-panel" className={expanded ? "mt-3" : "hidden"} data-testid="location-panel">
        {/* Search input */}
        <div className="mb-3 flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <MapPin className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-lane-warm" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              autoComplete="off"
              placeholder="Search your apartment or landmark"
              defaultValue={form.locationName || ""}
              onChange={() => {
                selection.current++;
                picked.current = null;
                setChecking(false);
                setAutoPending(false);
                if (form.locationName || form.latitude != null) {
                  onChangeRef.current({
                    areaId: null, areaName: null, latitude: null, longitude: null,
                    locationName: "", placeName: null, serviceable: false, inActivationZone: false,
                    dpOffer: null, dpShortageId: null, softHold: null, planPreview: null,
                    startDate: null, preferredSlots: [],
                  });
                }
              }}
              className="lane-input pl-11"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void runSearch();
                }
              }}
            />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!maps}
              onClick={() => void runSearch()}
              className="h-[52px] flex-1 rounded-full border-[1.5px] border-lane-ink bg-lane-ink px-5 text-[14px] font-bold text-white shadow-sticker-sm transition hover:bg-lane-ink/90 active:translate-y-[1px] active:shadow-none disabled:opacity-50 sm:flex-none"
            >
              Search
            </button>
            <button
              type="button"
              onClick={handleUseCurrentLocation}
              disabled={checking}
              className="grid h-[52px] w-[52px] shrink-0 place-items-center rounded-full border-[1.5px] border-lane-ink bg-white text-lane-ink shadow-sticker-sm transition hover:bg-lane-lime/40 active:translate-y-[1px] active:shadow-none disabled:opacity-50"
              title="Use my current location"
              aria-label="Use my current location"
            >
              <Navigation className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {geoError && (
          <div className="lane-note-warn mb-3" role="status">
            {geoError}
          </div>
        )}
  {/* Map */}
        <div className="relative overflow-hidden rounded-[22px] border-[1.5px] border-lane-ink shadow-sticker">
          {maps ? (
            <div ref={mapElRef} style={{ width: "100%", height: "350px" }} aria-label="Pickup location map" />
          ) : (
            <div style={{ width: "100%", height: "350px" }} className="flex items-center justify-center bg-lane-inset">
              {maps === null ? (
                <p className="lane-meta">Map unavailable. Please search by typing a location.</p>
              ) : (
                <div className="flex flex-col items-center gap-2 text-lane-grey">
                  <Loader2 className="h-8 w-8 animate-spin text-lane-green" aria-hidden="true" />
                  <p className="text-[14px]">Loading map…</p>
                </div>
              )}
            </div>
          )}
  
          {/* Search-first, drag-to-refine hints */}
          {maps && !selected && (
            <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center px-2">
              <div className="rounded-full border-[1.2px] border-lane-ink bg-white/95 px-4 py-1.5 text-[12px] font-semibold text-lane-ink shadow-md">
                <MapPin className="mr-1 inline h-3.5 w-3.5 text-lane-green" aria-hidden="true" />
                Drag the pin to your exact pickup point
              </div>
            </div>
          )}
          {maps && selected && (
            <div className="pointer-events-none absolute left-2 top-2 max-w-[70%]">
              <div className="rounded-full border border-lane-ink/10 bg-black/70 px-3 py-1.5 text-[12px] font-semibold text-white shadow-md">
                <MapPin className="mr-1 inline h-3.5 w-3.5 text-lane-green" aria-hidden="true" />
                {selected.label || "Selected location"}
                <span className="ml-1 text-white/70">· drag to adjust</span>
              </div>
            </div>
          )}
        </div>
  
      </div>

      {checking && (
        <div className="mt-3 flex items-center gap-2">
          <span className="lane-chip lane-chip-quiet">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-lane-green" aria-hidden="true" /> Checking availability at this location…
          </span>
        </div>
      )}

      {error && (
        <div className="lane-note-warn mt-3" role="status">
          {error}
        </div>
      )}
    </section>
  );
}























