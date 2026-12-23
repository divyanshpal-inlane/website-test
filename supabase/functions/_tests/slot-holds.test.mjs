// Phase 3 soft holds: pure rules, availability effect, and the database helpers
// (driven through a small fake client). Run with the rest of the funnel suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readSoftHoldMinutes } from "../_shared/config.ts";
import {
  computeFeasibleFirstSlots,
  computeCoursePlanPreferred,
  candidateStartMinutes,
} from "../_shared/availability.ts";
import {
  HOLD_CONVERT_MARGIN_MS,
  assertHoldMatchesPlan,
  checkHoldForConversion,
  createSoftHold,
  fetchLiveSoftHolds,
  filterLiveSoftHolds,
  fingerprintLessons,
  isUuid,
  releaseSoftHolds,
  resolveSessionLead,
  softHoldsToBlocks,
} from "../_shared/slotHolds.ts";
import { addDaysISO } from "../_shared/validation.ts";

const SLOT_CONFIG = { slotStart: "06:00", slotEnd: "20:00", gridMinutes: 30, slotDurationMinutes: 60 };
const NOW = new Date("2026-09-09T06:00:00Z");
const FUTURE = new Date(NOW.getTime() + 10 * 60_000).toISOString(); // 10 min left
const PAST = new Date(NOW.getTime() - 60_000).toISOString();
const SESSION_A = "11111111-1111-4111-8111-111111111111";
const SESSION_B = "22222222-2222-4222-8222-222222222222";
const GROUP_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GROUP_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const COURSE = "f60e5fdb-787a-4b40-844d-4e66416a6c8f";
const INSTR = "34239456-159b-42a0-8184-a0e11954cfd0";
const D0 = "2026-09-10";
const DATES = Array.from({ length: 14 }, (_, i) => addDaysISO(D0, i));

const row = (over = {}) => ({
  hold_group: GROUP_1,
  client_session_id: SESSION_A,
  lead_id: "99999999-9999-4999-8999-999999999999",
  course_id: COURSE,
  instructor_id: INSTR,
  lesson: 1,
  date: D0,
  start_time: "10:00:00",
  end_time: "11:00:00",
  status: "active",
  expires_at: FUTURE,
  ...over,
});

// ---------------------------------------------------------------------------
// Pure: which holds are live
// ---------------------------------------------------------------------------

test("filterLiveSoftHolds keeps only active, unexpired, in-window, other-session holds", () => {
  const rows = [
    row({ lesson: 1 }), // live, session A
    row({ hold_group: GROUP_2, client_session_id: SESSION_B, start_time: "12:00:00", end_time: "13:00:00" }), // live, session B
    row({ hold_group: GROUP_2, client_session_id: SESSION_B, start_time: "14:00:00", end_time: "15:00:00", status: "released" }),
    row({ hold_group: GROUP_2, client_session_id: SESSION_B, start_time: "15:00:00", end_time: "16:00:00", expires_at: PAST }),
    row({ hold_group: GROUP_2, client_session_id: SESSION_B, start_time: "16:00:00", end_time: "17:00:00", date: addDaysISO(D0, 30) }),
    row({ hold_group: GROUP_2, client_session_id: SESSION_B, start_time: "17:00:00", end_time: "18:00:00", status: "converted" }),
  ];
  const all = filterLiveSoftHolds(rows, { now: NOW, dateFrom: D0, dateTo: DATES[13] });
  assert.equal(all.length, 2, "two live holds in the window");

  const others = filterLiveSoftHolds(rows, { now: NOW, dateFrom: D0, dateTo: DATES[13], excludeSessionId: SESSION_A });
  assert.deepEqual(others.map((r) => r.client_session_id), [SESSION_B], "own session excluded");
});

test("the pre-checkout hold has a separate seven-minute setting and releases at the deadline", () => {
  const migration = readFileSync(new URL("../../migrations/20261223120000_funnel_soft_hold_seven_minutes.sql", import.meta.url), "utf8");
  assert.match(migration, /jsonb_build_object\('soft_hold_minutes', 7\)/);
  assert.match(migration, /v_expires := now\(\) \+ make_interval\(mins => v_minutes\)/);
  assert.match(migration, /status = 'active' and expires_at <= now\(\)/);
  const config = { soft_hold_minutes: 7, hold_minutes: 10 };
  const expiry = NOW.getTime() + readSoftHoldMinutes(config, config.hold_minutes) * 60_000;
  const held = [row({ expires_at: new Date(expiry).toISOString() })];
  const at = now => ({ now: new Date(now), dateFrom: D0, dateTo: D0, excludeSessionId: SESSION_B });
  assert.equal(softHoldsToBlocks(filterLiveSoftHolds(held, at(expiry - 1))).length, 1);
  assert.equal(softHoldsToBlocks(filterLiveSoftHolds(held, at(expiry))).length, 0, "another learner can take the slot at expiry");
  assert.equal(checkHoldForConversion(held, { now: new Date(expiry), sessionId: SESSION_A, holdGroup: GROUP_1, marginMs: 0 }).code, "hold_expired");
  assert.equal(readSoftHoldMinutes({ soft_hold_minutes: 'invalid' }, 10), 10);
  assert.equal(readSoftHoldMinutes({}, 10), 10);
});

test("softHoldsToBlocks turns holds into busy engine blocks with no booking timestamp", () => {
  const [b] = softHoldsToBlocks([row({ start_time: "10:30:00", end_time: "11:30:00" })]);
  assert.equal(b.instructorId, INSTR);
  assert.equal(b.date, D0);
  assert.equal(b.startMinute, 630);
  assert.equal(b.endMinute, 690);
  assert.equal(b.status, "soft_hold");
  assert.equal(b.bookingCreatedAt, null, "never subject to booking-hold expiry");
});

// ---------------------------------------------------------------------------
// Availability: a live hold removes that time from the grid for everyone else
// ---------------------------------------------------------------------------

const baseInput = (blocks) => ({
  instructors: [{ id: INSTR, areas: ["area-a"], gender: null, status: "active", enabled: true }],
  learnerArea: "area-a",
  learner: null,
  slotConfig: SLOT_CONFIG,
  dates: DATES,
  blocks,
  holdMinutes: 15,
  gapMinutes: 15,
});

test("a live soft hold removes its time from another customer's grid", () => {
  const free = computeFeasibleFirstSlots(baseInput([]), 4);
  const held = computeFeasibleFirstSlots(baseInput(softHoldsToBlocks([row()])), 4);
  const startsOn = (res, date) =>
    (res.dates.find((d) => d.date === date)?.slots ?? []).map((s) => s.start);
  assert.ok(startsOn(free, D0).includes("10:00"), "10:00 is offered when nothing is held");
  assert.ok(!startsOn(held, D0).includes("10:00"), "10:00 disappears while held");
});

test("the holder's own session does not see its own hold as busy", () => {
  // get-booking-slots drops the caller's own holds before building blocks.
  const rows = [row()];
  const forOwner = filterLiveSoftHolds(rows, { now: NOW, dateFrom: D0, dateTo: DATES[13], excludeSessionId: SESSION_A });
  assert.equal(forOwner.length, 0);
  const res = computeFeasibleFirstSlots(baseInput(softHoldsToBlocks(forOwner)), 4);
  const starts = (res.dates.find((d) => d.date === D0)?.slots ?? []).map((s) => s.start);
  assert.ok(starts.includes("10:00"), "owner still sees the time it holds");
});

test("zero availability: every instructor held out gives an honest empty result", () => {
  // A hold on every grid start across the window leaves nothing to offer.
  const starts = candidateStartMinutes(SLOT_CONFIG);
  const toHM = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
  const rows = [];
  for (const d of DATES) {
    for (const m of starts) {
      rows.push(row({ hold_group: GROUP_2, client_session_id: SESSION_B, date: d, start_time: toHM(m), end_time: toHM(m + 60) }));
    }
  }
  // Same instructor, back-to-back 60-minute holds across the day leave no room.
  const res = computeFeasibleFirstSlots(baseInput(softHoldsToBlocks(filterLiveSoftHolds(rows, { now: NOW, dateFrom: D0, dateTo: DATES[13] }))), 4);
  const total = res.dates.reduce((acc, d) => acc + d.slots.length, 0);
  assert.equal(total, 0, "zero slots returned");
});

test("preferred-times planning also respects a live hold from another customer", () => {
  const free = computeCoursePlanPreferred(baseInput([]), D0, [600], 4);
  assert.equal(free.ok, true, "plan is possible with no holds");
  const held = computeCoursePlanPreferred(baseInput(softHoldsToBlocks([row()])), D0, [600], 4);
  assert.equal(held.ok, true, "a full plan is still possible around the hold");
  const clash = held.lessons.some((l) => l.date === D0 && String(l.start_time).slice(0, 5) === "10:00");
  assert.equal(clash, false, "no lesson is placed on the held 10:00 slot");
  assert.equal(held.lessons[0].date !== D0 || String(held.lessons[0].start_time).slice(0, 5) !== "10:00", true);
});

// ---------------------------------------------------------------------------
// Conversion check (create-booking)
// ---------------------------------------------------------------------------

test("checkHoldForConversion accepts a live hold for its own session", () => {
  const out = checkHoldForConversion([row({ lesson: 2 }), row({ lesson: 1 })], {
    holdGroup: GROUP_1,
    sessionId: SESSION_A,
    now: NOW,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.lessons.map((l) => l.lesson), [1, 2], "lessons come back in order");
});

test("checkHoldForConversion refuses another session's hold, an unknown group and a wrong session", () => {
  const rows = [row()];
  assert.equal(checkHoldForConversion(rows, { holdGroup: GROUP_1, sessionId: SESSION_B, now: NOW }).code, "hold_invalid");
  assert.equal(checkHoldForConversion(rows, { holdGroup: GROUP_2, sessionId: SESSION_A, now: NOW }).code, "hold_invalid");
  assert.equal(checkHoldForConversion([], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW }).code, "hold_invalid");
});

test("checkHoldForConversion refuses an expired, released or nearly-expired hold as hold_expired", () => {
  assert.equal(
    checkHoldForConversion([row({ expires_at: PAST })], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW }).code,
    "hold_expired",
  );
  assert.equal(
    checkHoldForConversion([row({ status: "released" })], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW }).code,
    "hold_expired",
  );
  assert.equal(
    checkHoldForConversion([row({ status: "expired" })], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW }).code,
    "hold_expired",
  );
  // Inside the safety margin: too little time left to convert safely.
  const nearly = new Date(NOW.getTime() + HOLD_CONVERT_MARGIN_MS - 1000).toISOString();
  assert.equal(
    checkHoldForConversion([row({ expires_at: nearly })], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW }).code,
    "hold_expired",
  );
});

test("checkHoldForConversion refuses a hold that was already converted into a booking", () => {
  const out = checkHoldForConversion([row({ status: "converted" })], { holdGroup: GROUP_1, sessionId: SESSION_A, now: NOW });
  assert.equal(out.code, "hold_invalid");
});

// ---------------------------------------------------------------------------
// The paid plan must equal the held plan
// ---------------------------------------------------------------------------

test("fingerprintLessons ignores lesson-array order and HH:MM vs HH:MM:SS", () => {
  const a = fingerprintLessons([
    { lesson: 2, date: D0, start_time: "11:00:00", end_time: "12:00:00", instructor_id: INSTR },
    { lesson: 1, date: D0, start_time: "10:00", end_time: "11:00", instructor_id: INSTR },
  ]);
  const b = fingerprintLessons([
    { lesson: 1, date: D0, start_time: "10:00:00", end_time: "11:00:00", instructor_id: INSTR },
    { lesson: 2, date: D0, start_time: "11:00", end_time: "12:00", instructor_id: INSTR },
  ]);
  assert.equal(a, b);
});

test("assertHoldMatchesPlan passes for the same plan and throws 409 hold_invalid for any change", () => {
  const held = [row({ lesson: 1 }), row({ lesson: 2, start_time: "11:00:00", end_time: "12:00:00" })];
  const same = [
    { lesson: 1, date: D0, start_time: "10:00", end_time: "11:00" },
    { lesson: 2, date: D0, start_time: "11:00", end_time: "12:00" },
  ];
  assert.doesNotThrow(() => assertHoldMatchesPlan(held, same, INSTR));

  const moved = [same[0], { ...same[1], start_time: "12:00" , end_time: "13:00" }];
  assert.throws(() => assertHoldMatchesPlan(held, moved, INSTR), (e) => e.code === "hold_invalid" && e.status === 409);

  assert.throws(
    () => assertHoldMatchesPlan(held, same, "00000000-0000-4000-8000-000000000000"),
    (e) => e.code === "hold_invalid",
    "a different instructor is a different plan",
  );
});

// ---------------------------------------------------------------------------
// Database helpers via a fake client
// ---------------------------------------------------------------------------

function fakeClient({ tables = {}, rpc = null } = {}) {
  tables = { Instructor: [{ id_instructor: INSTR }], ...tables };
  const calls = [];
  const from = (table) => {
    const state = { table, filters: [], op: "select", payload: null };
    const chain = {};
    for (const m of ["select", "eq", "neq", "gt", "gte", "lte", "order", "range", "maybeSingle", "update", "in"]) {
      chain[m] = (...args) => {
        if (m === "update") { state.op = "update"; state.payload = args[0]; }
        if (["eq", "neq", "gt", "gte", "lte"].includes(m)) state.filters.push([m, ...args]);
        calls.push({ table, m, args });
        return chain;
      };
    }
    chain.then = (resolve, reject) => {
      const data = tables[table] ?? [];
      const result = { data: state.op === "update" ? data.map(() => ({ id: 1 })) : data, error: tables[`${table}__error`] ?? null };
      if (state.op === "select" && chain._single) result.data = data[0] ?? null;
      return Promise.resolve(result).then(resolve, reject);
    };
    chain.maybeSingle = () => {
      chain._single = true;
      return chain;
    };
    return chain;
  };
  return {
    calls,
    from,
    rpc: async (name, args) => (rpc ? rpc(name, args) : { data: null, error: { message: "no rpc" } }),
  };
}

test("fetchLiveSoftHolds asks for live rows, excludes the caller's session and re-checks expiry", async () => {
  const client = fakeClient({
    tables: { booking_slot_holds: [row(), row({ hold_group: GROUP_2, client_session_id: SESSION_B, expires_at: PAST })] },
  });
  const out = await fetchLiveSoftHolds(client, D0, DATES[13], SESSION_A, NOW);
  assert.equal(out.length, 0, "own session removed; expired row removed even though the DB returned it");
  const neq = client.calls.find((c) => c.m === "neq");
  assert.deepEqual(neq.args, ["client_session_id", SESSION_A]);
  assert.ok(client.calls.some((c) => c.m === "gt" && c.args[0] === "expires_at"), "expiry filtered in SQL too");
});

test("fetchLiveSoftHolds does not send a session filter when there is none", async () => {
  const client = fakeClient({ tables: { booking_slot_holds: [] } });
  await fetchLiveSoftHolds(client, D0, DATES[13], null, NOW);
  assert.equal(client.calls.some((c) => c.m === "neq"), false);
});

test("fetchLiveSoftHolds throws on a database error (fail closed)", async () => {
  const client = fakeClient({ tables: { booking_slot_holds__error: { message: "boom" } } });
  await assert.rejects(() => fetchLiveSoftHolds(client, D0, DATES[13], null, NOW));
});

test("createSoftHold maps the RPC result and sends HH:MM times with the instructor", async () => {
  let seen;
  const client = fakeClient({
    rpc: async (name, args) => {
      seen = { name, args };
      return { data: { ok: true, reused: false, hold_group: GROUP_1, expires_at: FUTURE, hold_minutes: 15 }, error: null };
    },
  });
  const out = await createSoftHold(client, {
    holdGroup: GROUP_1,
    sessionId: SESSION_A,
    leadId: "99999999-9999-4999-8999-999999999999",
    courseId: COURSE,
    instructorId: INSTR,
    lessons: [{ lesson: 1, date: D0, start_time: "10:00:00", end_time: "11:00:00" }],
  });
  assert.equal(seen.name, "create_booking_slot_hold");
  assert.deepEqual(seen.args.p_lessons, [{ lesson: 1, date: D0, start_time: "10:00", end_time: "11:00", instructor_id: INSTR }]);
  assert.equal(out.ok, true);
  assert.equal(out.holdMinutes, 15);
  assert.equal(out.expiresAt, FUTURE);
});

test("createSoftHold does not write a hold after an instructor becomes unavailable", async () => {
  const client = fakeClient({
    tables: { Instructor: [{ id_instructor: INSTR, unavailability: [{ booked_date: D0, booked_start_time: "10:30", booked_end_time: "12:00" }] }] },
    rpc: async () => assert.fail("must not reserve an unavailable lesson"),
  });
  const out = await createSoftHold(client, {
    holdGroup: GROUP_1, sessionId: SESSION_A, leadId: null, courseId: COURSE, instructorId: INSTR,
    lessons: [{ lesson: 1, date: D0, start_time: "10:00", end_time: "11:00" }],
  });
  assert.equal(out.code, "slot_conflict");
});

test("createSoftHold reports a conflict without throwing", async () => {
  const client = fakeClient({
    rpc: async () => ({ data: { ok: false, error: "slot_conflict", message: "taken" }, error: null }),
  });
  const out = await createSoftHold(client, {
    holdGroup: GROUP_1, sessionId: SESSION_A, leadId: null, courseId: COURSE, instructorId: INSTR,
    lessons: [{ lesson: 1, date: D0, start_time: "10:00", end_time: "11:00" }],
  });
  assert.deepEqual(out, { ok: false, code: "slot_conflict", message: "taken" });
});

test("createSoftHold surfaces a database failure as an error (never a silent hold)", async () => {
  const client = fakeClient({ rpc: async () => ({ data: null, error: { message: "db down" } }) });
  await assert.rejects(() =>
    createSoftHold(client, {
      holdGroup: GROUP_1, sessionId: SESSION_A, leadId: null, courseId: COURSE, instructorId: INSTR,
      lessons: [{ lesson: 1, date: D0, start_time: "10:00", end_time: "11:00" }],
    }),
  );
});

test("resolveSessionLead rejects a malformed session and a session with no captured lead", async () => {
  await assert.rejects(() => resolveSessionLead(fakeClient(), "not-a-uuid"), (e) => e.code === "validation_error");
  await assert.rejects(() => resolveSessionLead(fakeClient(), null), (e) => e.code === "validation_error");
  await assert.rejects(
    () => resolveSessionLead(fakeClient({ tables: { lead_sessions: [] } }), SESSION_A),
    (e) => e.code === "lead_required" && e.status === 422,
  );
  await assert.rejects(
    () => resolveSessionLead(fakeClient({ tables: { lead_sessions: [{ lead_id: null }] } }), SESSION_A),
    (e) => e.code === "lead_required",
  );
  const leadId = await resolveSessionLead(
    fakeClient({ tables: { lead_sessions: [{ lead_id: "99999999-9999-4999-8999-999999999999" }], funnel_leads: [{ id: "99999999-9999-4999-8999-999999999999" }] } }),
    SESSION_A,
  );
  assert.equal(leadId, "99999999-9999-4999-8999-999999999999");
});

test("releaseSoftHolds scopes to the session and optional group", async () => {
  const client = fakeClient({ tables: { booking_slot_holds: [row()] } });
  const n = await releaseSoftHolds(client, SESSION_A, GROUP_1, NOW);
  assert.equal(n, 1);
  assert.ok(client.calls.some((c) => c.m === "eq" && c.args[0] === "hold_group" && c.args[1] === GROUP_1));
});

test("isUuid accepts only canonical UUIDs", () => {
  assert.equal(isUuid(SESSION_A), true);
  assert.equal(isUuid("abc"), false);
  assert.equal(isUuid(""), false);
  assert.equal(isUuid(undefined), false);
  assert.equal(isUuid(12345), false);
});

// ---------------------------------------------------------------------------
// Lead rules (Phase 3 hardening)
// ---------------------------------------------------------------------------
import { holdBelongsToLead } from "../_shared/slotHolds.ts";
const LEAD_A = "99999999-9999-4999-8999-999999999999";
const LEAD_B = "88888888-8888-4888-8888-888888888888";

test("holdBelongsToLead: only when every row carries the session's current lead", () => {
  const rows = [row({ lead_id: LEAD_A, lesson: 1 }), row({ lead_id: LEAD_A, lesson: 2 })];
  assert.equal(holdBelongsToLead(rows, LEAD_A), true);
  assert.equal(holdBelongsToLead(rows, LEAD_B), false, "a different lead is refused");
  assert.equal(holdBelongsToLead(rows, null), false, "no current lead is refused");
  assert.equal(holdBelongsToLead([row({ lead_id: null })], LEAD_A), false, "a hold with no lead is refused");
  assert.equal(holdBelongsToLead([row({ lead_id: LEAD_A }), row({ lead_id: null, lesson: 2 })], LEAD_A), false, "mixed rows are refused");
  assert.equal(holdBelongsToLead([], LEAD_A), false, "empty hold is refused");
});

test("resolveSessionLead refuses a session whose lead row no longer exists", async () => {
  const client = fakeClient({ tables: { lead_sessions: [{ lead_id: LEAD_A }], funnel_leads: [] } });
  await assert.rejects(() => resolveSessionLead(client, SESSION_A), (e) => e.code === "lead_required");
});

test("resolveSessionLead accepts a session linked to an existing lead", async () => {
  const client = fakeClient({ tables: { lead_sessions: [{ lead_id: LEAD_A }], funnel_leads: [{ id: LEAD_A }] } });
  assert.equal(await resolveSessionLead(client, SESSION_A), LEAD_A);
});

// ---------------------------------------------------------------------------
// Reschedule candidates (change-booking-slot): mirrors how the edge function builds them
// ---------------------------------------------------------------------------
import { buildInstructorFreeGrid } from "../_shared/availability.ts";
const OTHER_INSTR = "11111111-2222-4333-8444-555555555555";

function rescheduleCandidates(holds, instructorId) {
  // Same steps as change-booking-slot: only holds on THIS instructor become blocks.
  const blocks = softHoldsToBlocks(holds.filter((h) => String(h.instructor_id) === String(instructorId)));
  const instructor = { id: instructorId, areas: ["area-a"], gender: null, status: "active", enabled: true };
  const grid = buildInstructorFreeGrid({ ...baseInput(blocks), instructors: [instructor], excludeBookingId: "own-booking" }, [instructor]);
  return grid.get(instructorId)?.get(D0) ?? [];
}

test("reschedule candidates: a live hold on the same instructor removes that time", () => {
  const free = rescheduleCandidates([], INSTR);
  const held = rescheduleCandidates([row({ start_time: "10:00:00", end_time: "11:00:00" })], INSTR);
  assert.ok(free.includes(600), "10:00 is offered with no hold");
  assert.ok(!held.includes(600), "10:00 is not offered while held");
  assert.ok(held.length < free.length);
});

test("reschedule candidates: a hold on a different instructor changes nothing", () => {
  const free = rescheduleCandidates([], INSTR);
  const other = rescheduleCandidates([row({ instructor_id: OTHER_INSTR })], INSTR);
  assert.deepEqual(other, free);
});

test("reschedule candidates: an expired hold does not remove anything", () => {
  const free = rescheduleCandidates([], INSTR);
  const live = filterLiveSoftHolds([row({ expires_at: PAST })], { now: NOW, dateFrom: D0, dateTo: DATES[13] });
  assert.equal(live.length, 0, "expired rows are dropped before they become blocks");
  assert.deepEqual(rescheduleCandidates(live, INSTR), free);
});

// ---------------------------------------------------------------------------
// Hold vs booking race guard: holds that overlap lessons a booking just reserved
// ---------------------------------------------------------------------------
import { findHoldConflicts } from "../_shared/slotHolds.ts";
const slot = (date, start, end, instructor_id = INSTR) => ({ date, start_time: start, end_time: end, instructor_id });

test("findHoldConflicts: an overlapping hold on the same instructor and day is a conflict", () => {
  const holds = [row({ start_time: "10:00:00", end_time: "11:00:00" })];
  assert.equal(findHoldConflicts([slot(D0, "10:00", "11:00")], holds, 15).length, 1, "same time");
  assert.equal(findHoldConflicts([slot(D0, "10:30", "11:30")], holds, 15).length, 1, "partial overlap");
});

test("findHoldConflicts: the travel gap counts, exactly like the hold RPC", () => {
  const holds = [row({ start_time: "10:00:00", end_time: "11:00:00" })];
  assert.equal(findHoldConflicts([slot(D0, "11:10", "12:10")], holds, 15).length, 1, "10 min after the hold is inside a 15 min gap");
  assert.equal(findHoldConflicts([slot(D0, "11:15", "12:15")], holds, 15).length, 0, "exactly 15 min after is clear");
  assert.equal(findHoldConflicts([slot(D0, "08:45", "09:45")], holds, 15).length, 0, "exactly 15 min before is clear");
  assert.equal(findHoldConflicts([slot(D0, "11:00", "12:00")], holds, 0).length, 0, "no gap configured: back-to-back is clear");
});

test("findHoldConflicts: other instructors and other days never conflict", () => {
  const holds = [row({ start_time: "10:00:00", end_time: "11:00:00" })];
  assert.equal(findHoldConflicts([slot(D0, "10:00", "11:00", "11111111-2222-4333-8444-555555555555")], holds, 15).length, 0);
  assert.equal(findHoldConflicts([slot(addDaysISO(D0, 1), "10:00", "11:00")], holds, 15).length, 0);
});

test("findHoldConflicts: any one lesson of the plan clashing is enough; none clashing is clean", () => {
  const holds = [row({ date: addDaysISO(D0, 2), start_time: "10:00:00", end_time: "11:00:00" })];
  const plan = [slot(D0, "10:00", "11:00"), slot(addDaysISO(D0, 1), "10:00", "11:00"), slot(addDaysISO(D0, 2), "10:00", "11:00")];
  assert.equal(findHoldConflicts(plan, holds, 15).length, 1);
  assert.equal(findHoldConflicts(plan.slice(0, 2), holds, 15).length, 0);
  assert.equal(findHoldConflicts(plan, [], 15).length, 0, "no holds, no conflict");
});

test("findHoldConflicts: an unreadable hold time is treated as busy (fails safe)", () => {
  const holds = [row({ start_time: "garbage", end_time: "garbage" })];
  assert.equal(findHoldConflicts([slot(D0, "10:00", "11:00")], holds, 15).length, 1);
});
