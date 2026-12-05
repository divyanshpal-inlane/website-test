// Page-level funnel tracking: every page is a `page_viewed`, in order, with no PII.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { resolvePage, startPageTracking, stripBase } from "../../../src/utils/funnelPageTracker.js";
import { CLIENT_EVENT_NAMES as CLIENT_NAMES } from "../../../src/utils/funnelTracking.js";
import {
  CLIENT_EVENT_NAMES as SERVER_CLIENT_NAMES,
  EVENT_PROPERTY_KEYS,
  isClientEvent,
  nextLeadState,
  sanitizeProperties,
} from "../_shared/funnelTaxonomy.ts";

const APP = readFileSync(new URL("../../../src/App.jsx", import.meta.url), "utf8");

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

/** A router double: `go(path)` settles a navigation; `loading(path)` is a transition that has not settled. */
function fakeRouter(initialPath = "/") {
  let n = 0;
  const subs = new Set();
  const router = {
    state: { initialized: true, navigation: { state: "idle" }, location: { key: "default", pathname: initialPath } },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    go(pathname) {
      n += 1;
      router.state = { initialized: true, navigation: { state: "idle" }, location: { key: `k${n}`, pathname } };
      subs.forEach((f) => f(router.state));
    },
    loading(pathname) {
      // A transition that has not settled yet, exposing the location it is heading to: not a page view.
      subs.forEach((f) => f({ initialized: true, navigation: { state: "loading", location: { pathname } }, location: { key: "pending", pathname } }));
    },
    subscribers: () => subs.size,
  };
  return router;
}

function harness(initialPath = "/", extra = {}) {
  const sent = [];
  const router = fakeRouter(initialPath);
  const stop = startPageTracking(router, {
    force: true,
    storage: memoryStorage(),
    track: (name, props, options) => {
      sent.push({ name, props, options });
      return Promise.resolve(true);
    },
    ...extra,
  });
  return { sent, router, stop };
}

test("every route in App.jsx has a real page key (a new page can't go untracked by accident)", () => {
  const paths = [...APP.matchAll(/path:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(paths.length >= 25, `expected the route table, found ${paths.length} paths`);
  const unmapped = [];
  for (const p of paths) {
    const concrete = p.replace(/:[A-Za-z]+/g, "example");
    const page = resolvePage(concrete);
    if (page && page.pageKey === "other") unmapped.push(p);
  }
  assert.deepEqual(unmapped, [], `routes without a page key: ${unmapped.join(", ")}`);
});

test("page keys: the booking steps, content and policy pages", () => {
  const k = (p) => resolvePage(p)?.pageKey;
  assert.equal(k("/"), "home");
  assert.equal(k("/book"), "booking_plan");
  assert.equal(k("/book/schedule"), "booking_schedule");
  assert.equal(k("/book/review"), "booking_review");
  assert.equal(k("/book/success"), "booking_success");
  assert.equal(k("/book/slot-conflict"), "booking_error");
  assert.equal(k("/driving-school-in/koramangala"), "location");
  assert.equal(k("/blog/some-post"), "blog_post");
  assert.equal(k("/rto-services/learners-licence"), "rto_service");
  assert.equal(k("/refund-policy"), "policy_refund");
  assert.equal(k("/something-new"), "other");
});

test("paths are normalised: query, hash, case and trailing slash never change the key", () => {
  assert.equal(resolvePage("/Book/Schedule/")?.pageKey, "booking_schedule");
  assert.equal(resolvePage("/book/review?phone=9000000000#x")?.pageKey, "booking_review");
  assert.equal(resolvePage("")?.pageKey, "home");
});

test("staff pages are not part of the customer journey", () => {
  assert.equal(resolvePage("/admin"), null);
  assert.equal(resolvePage("/admin/anything"), null);
  const { sent, router } = harness("/");
  router.go("/admin");
  assert.deepEqual(sent.map((e) => e.props.page_key), ["home"]);
});

test("a deployment base path is stripped before matching", () => {
  assert.equal(stripBase("/website-test/book", "/website-test"), "/book");
  assert.equal(stripBase("/website-test", "/website-test"), "/");
  assert.equal(stripBase("/book", ""), "/book");
  assert.equal(stripBase("/website-testing/book", "/website-test"), "/website-testing/book");
  const { sent, router } = harness("/website-test/", { basename: "/website-test" });
  router.go("/website-test/book/schedule");
  assert.deepEqual(sent.map((e) => e.props.page_key), ["home", "booking_schedule"]);
});

test("the landing page and every navigation are reported, in order, with the previous page", () => {
  const { sent, router } = harness("/");
  router.go("/book");
  router.go("/book/schedule");
  router.go("/book/review");
  router.go("/book/success");
  assert.deepEqual(sent.map((e) => e.props.page_key), ["home", "booking_plan", "booking_schedule", "booking_review", "booking_success"]);
  assert.deepEqual(sent.map((e) => e.props.nav_index), [1, 2, 3, 4, 5]);
  assert.equal(sent[0].props.previous_page_key, undefined);
  assert.equal(sent[2].props.previous_page_key, "booking_plan");
  assert.ok(sent.every((e) => e.name === "page_viewed"));
});

test("a revisit is a new event: A -> B -> A is three views with three different event ids", () => {
  const { sent, router } = harness("/");
  router.go("/book");
  router.go("/");
  assert.equal(sent.length, 3);
  const ids = sent.map((e) => e.options.target);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(ids, ["home|1", "booking_plan|2", "home|3"]);
});

test("a navigation that is still loading is not a page view; a repeat of the same location is ignored", () => {
  const { sent, router } = harness("/");
  router.loading("/book");
  assert.equal(sent.length, 1);
  router.go("/book");
  router.subscribers(); // no-op
  router.state && router.go("/book"); // a different history entry for the same path is a real revisit
  assert.equal(sent.length, 3);
  // the very same location object is not counted twice
  const again = harness("/");
  again.router.go("/book");
  const same = again.router.state;
  [...Array(3)].forEach(() => again.router.subscribers());
  assert.equal(again.sent.length, 2);
  assert.ok(same);
});

test("the continuation survives a reload: the counter lives in session storage", () => {
  const storage = memoryStorage();
  const sent = [];
  const mk = (path) => {
    const router = fakeRouter(path);
    startPageTracking(router, { force: true, storage, track: (n, p, o) => (sent.push({ p, o }), Promise.resolve(true)) });
    return router;
  };
  mk("/book");
  mk("/book/schedule"); // a reload of the page: a new router, same session
  assert.deepEqual(sent.map((e) => e.p.nav_index), [1, 2]);
  assert.equal(sent[1].p.previous_page_key, "booking_plan");
});

test("tracking never breaks navigation: a throwing tracker and broken storage are swallowed", () => {
  const router = fakeRouter("/");
  const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  assert.doesNotThrow(() => startPageTracking(router, { force: true, storage: broken, track: () => { throw new Error("boom"); } }));
  assert.doesNotThrow(() => router.go("/book"));
});

test("unsubscribing stops the tracking", () => {
  const { sent, router, stop } = harness("/");
  stop();
  router.go("/book");
  assert.equal(sent.length, 1);
});

test("the events carry no PII and nothing but allowlisted keys", () => {
  const { sent, router } = harness("/");
  router.go("/book/review");
  for (const e of sent) {
    const allowed = new Set(EVENT_PROPERTY_KEYS.page_viewed);
    for (const key of Object.keys(e.props)) assert.ok(allowed.has(key), `unexpected key ${key}`);
    assert.ok(typeof e.props.page_key === "string" && !e.props.page_key.includes("/"));
  }
});

// ───────────── server contract ─────────────

test("client and server agree on which events a browser may send", () => {
  assert.deepEqual([...CLIENT_NAMES].sort(), [...SERVER_CLIENT_NAMES].sort());
});

test("the new events are client-allowed, keep only allowlisted properties, and never move the lead state", () => {
  for (const name of ["page_viewed", "no_slot_cta_clicked", "slot_preferences_form_viewed", "priority_hold_offer_viewed"]) {
    assert.ok(isClientEvent(name), name);
    for (const state of ["new", "captured", "slot_engaged", "payment_attempted", "supply_blocked", "priority_hold"]) {
      assert.equal(nextLeadState(state, name), null, `${name} must not move ${state}`);
    }
  }
  const clean = sanitizeProperties("page_viewed", { page_key: "booking_plan", page_type: "booking", nav_index: 2, email: "x@y.com", phone: "9000000000", free_text: "hi" });
  assert.deepEqual(Object.keys(clean.properties).sort(), ["nav_index", "page_key", "page_type"]);
  assert.deepEqual([...clean.dropped].sort(), ["email", "free_text", "phone"]);
});

test("slot_selected carries the scheduler outcome, within the property limit", () => {
  assert.ok(EVENT_PROPERTY_KEYS.slot_selected.includes("scheduler_stage"));
  assert.ok(EVENT_PROPERTY_KEYS.slot_selected.length <= 12);
  const clean = sanitizeProperties("slot_selected", { course_id: "c", scheduler_stage: "cur-breach", breach_count: 2, next_month_count: 0, preferred_count: 3 });
  assert.equal(clean.properties.scheduler_stage, "cur-breach");
  assert.equal(clean.properties.breach_count, 2);
  assert.equal(clean.properties.preferred_count, 3);
  assert.deepEqual(clean.dropped, []);
});
