import { useCallback, useEffect, useRef, useState } from "react";
import { getBookingConfig } from "../services/bookingApi";
import { decorateCourses } from "../utils/courseDisplay";

// The course names and one-line descriptions as Marketing wrote them (see utils/courseDisplay.js).
const decorate = (data) => (data && Array.isArray(data.courses) ? { ...data, courses: decorateCourses(data.courses) } : data);

// v2: a catalogue cached under the old key was fetched before the pricing
// experiment existed, so it still carries prices. Bumping the key discards every
// such stale copy once, instead of letting it hide the gate for up to 10 minutes.
const CACHE_KEY = "lane_booking_config_v2";
const CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * A gated catalogue is specific to one session (its prices are locked or
 * unlocked for that session only). It must never be served from the
 * sessionStorage cache, and it must never be written to it. An ungated
 * catalogue keeps the original caching behaviour. The server marks a gated
 * response with a boolean `pricing.priceLocked`.
 */
function isSessionScoped(data) {
  return Boolean(data && data.pricing && typeof data.pricing.priceLocked === "boolean");
}

function readCache() {
  try {
    const cached = sessionStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    const parsed = JSON.parse(cached);
    const age = Date.now() - (parsed.fetchedAt || 0);
    if (age < CACHE_TTL_MS && !isSessionScoped(parsed.data)) return parsed.data;
  } catch (_) {
    // Corrupt or blocked storage: ignore and fetch.
  }
  return null;
}

function writeCache(data) {
  if (isSessionScoped(data)) return;
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ fetchedAt: Date.now(), data }));
  } catch (_) {
    // ignore storage errors
  }
}

export function useBookingConfig() {
  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;

    (async () => {
      setLoading(true);
      setError(null);
      try {
        let data = null;
        if (attempt === 0) data = readCache();

        if (!data) {
          data = await getBookingConfig();
          writeCache(data);
        }

        if (!cancelled && mounted.current) {
          setConfig(decorate(data));
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled && mounted.current) {
          setError(e);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, [attempt]);

  const refetch = useCallback(() => setAttempt((n) => n + 1), []);

  /**
   * Re-fetch the catalogue WITHOUT the loading state. Used after a successful
   * price unlock: the list stays on screen, so scroll position and focus are
   * preserved, and the prices simply appear in place.
   *
   * Resolves to the new config, or throws so the caller can keep its state.
   */
  const refresh = useCallback(async () => {
    const data = await getBookingConfig();
    writeCache(data);
    if (mounted.current) setConfig(decorate(data));
    return decorate(data);
  }, []);

  return { config, loading, error, refetch, refresh };
}
