/**
 * Page-level funnel tracking: one `page_viewed` event for every page the visitor lands on, so the
 * whole journey (home -> plan -> schedule -> review -> success, and every side trip) can be rebuilt
 * from the funnel event log.
 *
 * It subscribes to the router once, so every route is covered, including routes added later. The key
 * of a page is a stable NAME (`booking_schedule`), never the raw path, and the raw path never carries
 * ids or query strings into the event.
 *
 * Idempotency: the event id is `page_key | nav_index`. `nav_index` counts page views in this browser
 * session (kept in sessionStorage so a reload continues the count), so React StrictMode's double
 * render collapses into one event while a genuine revisit (A -> B -> A) is recorded as three views.
 *
 * Fire-and-forget: tracking never blocks or breaks navigation.
 */

import { trackFunnelEvent } from "./funnelTracking.js";

const NAV_KEY = "lane_funnel_nav_index";
const LAST_KEY = "lane_funnel_last_page_key";

// [pattern, page_key, page_type]. First match wins. Staff pages are not part of the customer journey.
const PAGE_ROUTES = [
  [/^\/$/, "home", "home"],
  [/^\/book$/, "booking_plan", "booking"],
  [/^\/book\/schedule$/, "booking_schedule", "booking"],
  [/^\/book\/review$/, "booking_review", "booking"],
  [/^\/book\/success$/, "booking_success", "booking"],
  [/^\/book\/slot-conflict$/, "booking_error", "booking"],
  [/^\/book\/not-in-area$/, "booking_not_in_zone", "booking"],
  [/^\/book\/callback-thanks$/, "booking_callback_thanks", "booking"],
  [/^\/book\/down-payment(?:\/thank-you)?$/, "booking_down_payment", "booking"],
  [/^\/courses$/, "courses", "content"],
  [/^\/faqs$/, "faqs", "content"],
  [/^\/buyer\/faqs$/, "buyer_faqs", "content"],
  [/^\/thank-you$/, "thank_you", "booking"],
  [/^\/driving-school-in\/[^/]+$/, "location", "content"],
  [/^\/blog$/, "blog", "content"],
  [/^\/blog\/[^/]+$/, "blog_post", "content"],
  [/^\/reviews$/, "reviews", "content"],
  [/^\/about-us$/, "about", "content"],
  [/^\/terms-and-conditions$/, "policy_terms", "policy"],
  [/^\/privacy-policy$/, "policy_privacy", "policy"],
  [/^\/disclaimer$/, "policy_disclaimer", "policy"],
  [/^\/payment-policy$/, "policy_payment", "policy"],
  [/^\/rescheduling-policy$/, "policy_reschedule", "policy"],
  [/^\/refund-policy$/, "policy_refund", "policy"],
  [/^\/login$/, "login", "account"],
  [/^\/signup$/, "signup", "account"],
  [/^\/signup-form$/, "signup_form", "account"],
  [/^\/sell-used-car$/, "sell_car", "content"],
  [/^\/buyer$/, "buyer", "content"],
  [/^\/rto-services$/, "rto", "rto"],
  [/^\/rto-services\/[^/]+$/, "rto_service", "rto"],
];

const UNTRACKED = [/^\/admin(\/|$)/];

/** The stable page name for a path, or null for pages that are not part of the customer journey. */
export function resolvePage(pathname) {
  let path = typeof pathname === "string" && pathname ? pathname : "/";
  path = path.split("?")[0].split("#")[0].toLowerCase();
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (UNTRACKED.some((re) => re.test(path))) return null;
  for (const [re, pageKey, pageType] of PAGE_ROUTES) {
    if (re.test(path)) return { pageKey, pageType };
  }
  return { pageKey: "other", pageType: "other" };
}

function safeStorage() {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function makeCounter(storage) {
  let memoryIndex = 0;
  let memoryLast = "";
  return {
    next() {
      try {
        if (storage) {
          const n = (parseInt(storage.getItem(NAV_KEY) || "0", 10) || 0) + 1;
          storage.setItem(NAV_KEY, String(n));
          return n;
        }
      } catch {
        // fall through to memory
      }
      memoryIndex += 1;
      return memoryIndex;
    },
    last() {
      try {
        if (storage) return storage.getItem(LAST_KEY) || "";
      } catch {
        // fall through to memory
      }
      return memoryLast;
    },
    setLast(key) {
      memoryLast = key;
      try {
        if (storage) storage.setItem(LAST_KEY, key);
      } catch {
        // memory copy is enough
      }
    },
  };
}

/** Removes a deployment base path (e.g. /website-test on GitHub Pages) from a location path. */
export function stripBase(pathname, basename) {
  if (!basename || typeof pathname !== "string") return pathname;
  if (pathname === basename) return "/";
  return pathname.startsWith(`${basename}/`) ? pathname.slice(basename.length) : pathname;
}

let started = false;

/**
 * Starts page tracking on a react-router data router (call once, after createBrowserRouter).
 * Returns an unsubscribe function. A second call is ignored (hot reload, StrictMode).
 *
 * @param {object} router  A router with `state` and `subscribe`.
 * @param {object} [deps]  Injected for tests.
 */
export function startPageTracking(router, deps = {}) {
  if (started && !deps.force) return () => {};
  started = true;
  const track = deps.track || trackFunnelEvent;
  const counter = makeCounter(deps.storage === undefined ? safeStorage() : deps.storage);
  let lastLocationId = null;

  const handle = (state) => {
    try {
      if (!state || !state.location) return;
      // Wait for a navigation to settle: a loading transition is not a page view yet.
      if (state.navigation && state.navigation.state && state.navigation.state !== "idle") return;
      if (state.initialized === false) return;
      const locationId = `${state.location.key}|${state.location.pathname}`;
      if (locationId === lastLocationId) return;
      lastLocationId = locationId;

      const page = resolvePage(stripBase(state.location.pathname, deps.basename));
      if (!page) return;
      const navIndex = counter.next();
      const previous = counter.last();
      counter.setLast(page.pageKey);
      void track(
        "page_viewed",
        {
          page_key: page.pageKey,
          page_type: page.pageType,
          nav_index: navIndex,
          ...(previous ? { previous_page_key: previous } : {}),
        },
        { target: `${page.pageKey}|${navIndex}` },
      );
    } catch {
      // never break navigation
    }
  };

  handle(router.state);
  const unsubscribe = typeof router.subscribe === "function" ? router.subscribe(handle) : () => {};
  return () => {
    unsubscribe();
    if (deps.force) started = false;
  };
}
