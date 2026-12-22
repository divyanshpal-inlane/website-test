// The class scheduler wired to the funnel's real availability engine and hold RPC (fake database client).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  planWithClassScheduler,
  readClassSchedulerEnabled,
  scheduleRowToBlock,
} from "../_shared/classSchedulerFunnel.ts";
import { describeStageNotice } from "../_shared/classSchedulerAdapter.ts";
import { findAssignedInstructor, notAnAssignmentFilter } from "../_shared/assignedInstructor.ts";
import { AREA, INDIANAPORE, NOW, days, instructor, makeInput } from "./scheduler-fixtures.mjs";

const SESSION = "11111111-1111-4111-8111-111111111111";
const LEAD = "99999999-9999-4999-8999-999999999999";
const COURSE = "f60e5fdb-787a-4b40-844d-4e66416a6c8f";
const I_A = "aaaaaaaa-0000-4000-8000-000000000001";
const I_B = "bbbbbbbb-0000-4000-8000-000000000002";

function fakeClient({ tables = {}, rpc }) {
  tables = { Instructor: [I_A, I_B].map((id_instructor) => ({ id_instructor })), ...tables };
  const calls = [];
  const from = (table) => {
    const state = { table, op: "select", filters: [] };
    const chain = {};
    for (const m of ["select", "eq", "neq", "gt", "gte", "lte", "not", "in", "order", "range", "limit", "update", "maybeSingle"]) {
      chain[m] = (...args) => {
        if (m === "update") state.op = "update";
        if (m === "maybeSingle") chain._single = true;
        state.filters.push([m, ...args]);
        calls.push({ table, m, args });
        return chain;
      };
    }
    chain.then = (resolve, reject) => {
      const data = typeof tables[table] === "function" ? tables[table]() : tables[table] ?? [];
      const result = {
        data: state.op === "update" ? data.map(() => ({ id: 1 })) : chain._single ? data[0] ?? null : data,
        error: null,
      };
      return Promise.resolve(result).then(resolve, reject);
    };
    return chain;
  };
  return { calls, from, rpc: async (name, args) => rpc(name, args) };
}

const baseInput = (over = {}) =>
  makeInput({
    instructors: [instructor(I_A), instructor(I_B)],
    learner: INDIANAPORE,
    dates: days(40, "2026-10-05"),
    now: NOW,
    ...over,
  });

const args = (client, over = {}) => ({
  client,
  engineInput: baseInput(),
  sessionId: SESSION,
  leadId: LEAD,
  courseId: COURSE,
  totalLessons: 10,
  startDate: "2026-10-05",
  preferredMinutes: [600], // 10:00
  dateFrom: "2026-10-05",
  dateTo: days(40, "2026-10-05").at(-1),
  holdMinutes: 15,
  ...over,
});

const okRpc = (calls) => async (name, a) => {
  calls.push({ name, a });
  return { data: { ok: true, reused: false, hold_group: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", expires_at: "2026-10-01T00:15:00Z", hold_minutes: 15 }, error: null };
};

test("a free instructor gets a full 10-class plan, held through the soft-hold RPC", async () => {
  const rpcCalls = [];
  const client = fakeClient({ tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [] }, rpc: okRpc(rpcCalls) });
  const out = await planWithClassScheduler(args(client));
  assert.equal(out.ok, true);
  assert.equal(out.plan.lessons.length, 10);
  assert.equal(out.plan.stage, "cur-strict");
  assert.equal(out.hold.holdGroup, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].name, "create_booking_slot_hold");
  assert.equal(rpcCalls[0].a.p_session, SESSION);
  assert.equal(rpcCalls[0].a.p_lead, LEAD);
  assert.equal(rpcCalls[0].a.p_course, COURSE);
  assert.equal(rpcCalls[0].a.p_lessons.length, 10);
  const instr = new Set(rpcCalls[0].a.p_lessons.map((l) => l.instructor_id));
  assert.equal(instr.size, 1, "one instructor for the whole course");
  assert.ok(rpcCalls[0].a.p_lessons.every((l) => l.start_time === "10:00" && l.end_time === "11:00"));
  const dates = rpcCalls[0].a.p_lessons.map((l) => l.date);
  assert.equal(new Set(dates).size, 10, "one class per day");
});

test("a calendar edit between planning and holding is refreshed and the whole plan is retried", async () => {
  const rpcCalls = [];
  const start = "2026-10-05";
  const client = fakeClient({
    tables: { Instructor: [{ id_instructor: I_A, unavailability: [{ booked_date: start, booked_start_time: "06:30", booked_end_time: "08:00" }] }] },
    rpc: okRpc(rpcCalls),
  });
  const out = await planWithClassScheduler(args(client, {
    engineInput: baseInput({ instructors: [instructor(I_A)] }),
    learner: { startDate: start, flexible: true, cells: [], twoHourDays: [] },
    totalLessons: 2,
  }));
  assert.equal(out.ok, true);
  assert.ok(client.calls.filter((call) => call.table === "Instructor" && call.m === "select").length > 1);
  assert.equal(rpcCalls.length, 1, "the conflicting attempt never reaches the hold RPC");
  assert.ok(rpcCalls[0].a.p_lessons.every((lesson) => lesson.date !== start || lesson.start_time >= "08:00"));
});

test("existing bookings are respected: the instructor with a clear diary wins", async () => {
  const busy = days(40, "2026-10-05").map((d) => ({ instructorId: I_A, date: d, startMinute: 600, endMinute: 660, status: "booked" }));
  const rpcCalls = [];
  const client = fakeClient({ tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [] }, rpc: okRpc(rpcCalls) });
  const out = await planWithClassScheduler(args(client, { engineInput: baseInput({ blocks: busy }) }));
  assert.equal(out.ok, true);
  assert.equal(out.plan.instructorId, I_B);
  assert.ok(rpcCalls[0].a.p_lessons.every((l) => l.instructor_id === I_B));
});

test("a hold refused because someone booked meanwhile: re-planned around it, still one instructor", async () => {
  const rpcCalls = [];
  let scheduleRows = [];
  let attempt = 0;
  const client = fakeClient({
    tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [], Schedule: () => scheduleRows },
    rpc: async (name, a) => {
      rpcCalls.push({ name, a });
      attempt += 1;
      if (attempt === 1) {
        // Someone else books the planner's 3rd lesson slot with that instructor right now.
        const third = a.p_lessons[2];
        scheduleRows = [{ id: 1, instructor_id: third.instructor_id, date: third.date, start_time: "10:00:00", end_time: "11:00:00", status: "booked", booking_id: null, booking: null }];
        return { data: { ok: false, error: "slot_conflict", message: "taken" }, error: null };
      }
      return { data: { ok: true, reused: false, hold_group: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", expires_at: "2026-10-01T00:15:00Z", hold_minutes: 15 }, error: null };
    },
  });
  const out = await planWithClassScheduler(args(client));
  assert.equal(out.ok, true);
  assert.equal(rpcCalls.length, 2);
  const lostDate = rpcCalls[0].a.p_lessons[2].date;
  const lostInstr = rpcCalls[0].a.p_lessons[2].instructor_id;
  // The second plan never uses that instructor on that day (it may switch instructor entirely).
  const second = rpcCalls[1].a.p_lessons;
  assert.ok(!second.some((l) => l.instructor_id === lostInstr && l.date === lostDate));
});

test("already assigned: refused, no hold attempted", async () => {
  const rpcCalls = [];
  const client = fakeClient({
    tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [{ id: "L1" }], Schedule: [{ instructor_id: I_B }] },
    rpc: okRpc(rpcCalls),
  });
  const out = await planWithClassScheduler(args(client));
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "ALREADY_ASSIGNED");
  assert.equal(out.failure.detail.instructorId, I_B);
  assert.equal(rpcCalls.length, 0);
});

test("not enough preferred days anywhere: INSUFFICIENT_SLOTS (a supply gap)", async () => {
  const rpcCalls = [];
  const client = fakeClient({ tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [] }, rpc: okRpc(rpcCalls) });
  const out = await planWithClassScheduler(args(client, { engineInput: baseInput({ dates: days(5, "2026-10-05") }), dateTo: days(5, "2026-10-05").at(-1) }));
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "INSUFFICIENT_SLOTS");
  assert.equal(rpcCalls.length, 0);
});

test("findAssignedInstructor ignores unpaid holds and removed lessons", async () => {
  const client = fakeClient({
    tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [{ id: "L1" }], Schedule: [] },
    rpc: async () => ({}),
  });
  assert.equal(await findAssignedInstructor(client, LEAD, COURSE), null);
  const notCall = client.calls.find((c) => c.table === "Schedule" && c.m === "not");
  assert.deepEqual(notCall.args, ["status", "in", "(cancelled,rejected,missed,completed,pending_payment)"]);
  assert.equal(notAnAssignmentFilter(), "(cancelled,rejected,missed,completed,pending_payment)");
  const none = fakeClient({ tables: { funnel_leads: [] }, rpc: async () => ({}) });
  assert.equal(await findAssignedInstructor(none, LEAD, COURSE), null);
});

test("kill switch: absent or enabled = on; only an explicit false turns it off", () => {
  assert.equal(readClassSchedulerEnabled(undefined), true);
  assert.equal(readClassSchedulerEnabled(null), true);
  assert.equal(readClassSchedulerEnabled({}), true);
  assert.equal(readClassSchedulerEnabled({ enabled: true }), true);
  assert.equal(readClassSchedulerEnabled({ enabled: false }), false);
});

test("scheduleRowToBlock keeps the fields the engine reads", () => {
  const b = scheduleRowToBlock({ instructor_id: I_A, date: "2026-10-06", start_time: "10:00:00", end_time: "11:00:00", status: "booked", booking_id: "b1", booking: { created_at: "2026-10-01T00:00:00Z" } });
  assert.deepEqual(b, { instructorId: I_A, date: "2026-10-06", startMinute: 600, endMinute: 660, status: "booked", bookingCreatedAt: "2026-10-01T00:00:00Z", ownerBookingId: "b1" });
});

test("customer notice per stage; none for the normal case", () => {
  assert.equal(describeStageNotice("cur-strict", 0, 0, 10), null);
  assert.match(describeStageNotice("cur-breach", 2, 0, 10), /2 classes are outside/);
  assert.match(describeStageNotice("cur-breach", 1, 0, 10), /1 class is outside/);
  assert.match(describeStageNotice("ext-strict", 0, 2, 10), /2 classes fall in the following month/);
  assert.match(describeStageNotice("ext-breach", 2, 1, 10), /1 class falls in the following month and 2 classes are outside/);
  assert.ok(AREA);
});

// ───────────── look-ahead beyond the customer's date picker ─────────────

import { readClassSchedulerSettings, windowDaysForHeldPlan } from "../_shared/classSchedulerFunnel.ts";
import { addDaysISO } from "../_shared/validation.ts";

const START = "2026-10-05";
const day = (n) => addDaysISO(START, n);
const dayRows = (instructorId, from, to) => {
  const rows = [];
  for (let n = from; n <= to; n++) {
    rows.push({ id: n, instructor_id: instructorId, date: day(n), start_time: "06:00:00", end_time: "20:00:00", status: "booked", booking_id: null, booking: null });
  }
  return rows;
};
const blockedBlocks = (instructorId, from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ instructorId, date: day(from + i), startMinute: 360, endMinute: 1200, status: "booked" }));
const scheduleRanges = (client) => client.calls.filter((c) => c.table === "Schedule" && c.m === "gte").map((c) => c.args[1]);

// One instructor: free for days 0-5, busy days 6-39 (inside the picker via blocks, beyond it via the Schedule table), free again from day 40.
const scarceWorld = () => {
  const client = fakeClient({
    tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [], Schedule: dayRows(I_A, 14, 39), booking_slot_holds: [] },
    rpc: okRpc([]),
  });
  const engineInput = baseInput({ instructors: [instructor(I_A)], dates: days(14, START), blocks: blockedBlocks(I_A, 6, 13) });
  return { client, engineInput };
};
const planArgs = (client, engineInput, over = {}) => ({
  ...args(client),
  engineInput,
  startDate: START,
  dateFrom: START,
  dateTo: day(13),
  horizonTo: day(74),
  ...over,
});

test("the next month is used when the picker window cannot hold the course (and only then is it read)", async () => {
  const { client, engineInput } = scarceWorld();
  const out = await planWithClassScheduler(planArgs(client, engineInput));
  assert.equal(out.ok, true);
  assert.equal(out.plan.stage, "ext-strict", "6 preferred days this month, the rest next month, preferences kept");
  assert.equal(out.plan.nextMonthCount, 4);
  assert.equal(out.plan.breachCount, 0);
  const dates = out.plan.lessons.map((l) => l.date);
  assert.ok(dates.slice(0, 6).every((d) => d <= day(5)), "the first six lessons are in the first days");
  assert.ok(dates.slice(6).every((d) => d >= day(40)), "the rest are after the busy stretch");
  assert.equal(new Set(out.plan.lessons.map((l) => l.date)).size, 10, "one lesson per day");
  const ranges = scheduleRanges(client);
  assert.ok(ranges.length >= 2, `extension was read in two steps (first month, then next month): ${JSON.stringify(ranges)}`);
  assert.equal(ranges[0], day(14), "the first extension starts right after the picker window");
});

test("when the first 14 days are enough, the far future is never read", async () => {
  const client = fakeClient({ tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [], Schedule: [], booking_slot_holds: [] }, rpc: okRpc([]) });
  const out = await planWithClassScheduler(planArgs(client, baseInput({ instructors: [instructor(I_A)], dates: days(14, START) })));
  assert.equal(out.ok, true);
  assert.equal(out.plan.stage, "cur-strict");
  const reads = client.calls.filter((c) => c.table === "Schedule" && c.m === "lte").map((c) => c.args[1]);
  assert.ok(reads.every((d) => d <= day(30)), `nothing past the first month was read: ${JSON.stringify(reads)}`);
});

test("the scheduler never plans past its horizon", async () => {
  const { client, engineInput } = scarceWorld();
  const out = await planWithClassScheduler(planArgs(client, engineInput, { horizonTo: day(25) }));
  assert.equal(out.ok, false);
  assert.equal(out.failure.reason, "INSUFFICIENT_SLOTS");
});

test("a hold refused beyond the picker window re-plans around exactly the slot that went", async () => {
  const rpcCalls = [];
  let attempt = 0;
  const schedule = dayRows(I_A, 14, 39);
  const client = fakeClient({
    tables: { funnel_leads: [{ phone_normalized: "9000000123" }], Learner: [], Schedule: () => schedule, booking_slot_holds: [] },
    rpc: async (name, a) => {
      rpcCalls.push(a);
      attempt += 1;
      if (attempt === 1) {
        // somebody books the 8th planned lesson (next month) right now
        const taken = a.p_lessons[7];
        schedule.push({ id: 9999, instructor_id: taken.instructor_id, date: taken.date, start_time: "10:00:00", end_time: "11:00:00", status: "booked", booking_id: null, booking: null });
        return { data: { ok: false, error: "slot_conflict", message: "taken" }, error: null };
      }
      return { data: { ok: true, reused: false, hold_group: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", expires_at: "2026-10-01T00:15:00Z", hold_minutes: 15 }, error: null };
    },
  });
  const engineInput = baseInput({ instructors: [instructor(I_A)], dates: days(14, START), blocks: blockedBlocks(I_A, 6, 13) });
  const out = await planWithClassScheduler(planArgs(client, engineInput));
  assert.equal(out.ok, true);
  assert.equal(rpcCalls.length, 2);
  const lost = rpcCalls[0].p_lessons[7].date;
  assert.ok(lost > day(13), "the lost slot is beyond the picker window");
  assert.ok(!rpcCalls[1].p_lessons.some((l) => l.date === lost), "the retry avoids it");
  assert.ok(rpcCalls[1].p_lessons.slice(0, 7).every((l, i) => l.date === rpcCalls[0].p_lessons[i].date), "the other slots were NOT thrown away (only the lost one was dropped)");
});

test("settings: absent = on with a 75-day horizon; never below the picker window; bounded", () => {
  assert.deepEqual(readClassSchedulerSettings(undefined, 14), { enabled: true, horizonDays: 75 });
  assert.deepEqual(readClassSchedulerSettings({ enabled: false }, 14), { enabled: false, horizonDays: 75 });
  assert.equal(readClassSchedulerSettings({ horizon_days: 40 }, 14).horizonDays, 40);
  assert.equal(readClassSchedulerSettings({ horizon_days: 5 }, 14).horizonDays, 14);
  assert.equal(readClassSchedulerSettings({ horizon_days: 500 }, 14).horizonDays, 75);
  assert.equal(readClassSchedulerSettings({ horizon_days: "x" }, 14).horizonDays, 75);
  assert.equal(readClassSchedulerSettings({ horizon_days: 3.5 }, 14).horizonDays, 75);
});

test("booking window for a held plan: picker window normally; stretched to the last lesson; refused past the horizon", () => {
  const base = { dateFrom: day(0), dateTo: day(13), bookingDaysAhead: 14, horizonDays: 75 };
  assert.deepEqual(windowDaysForHeldPlan({ ...base, heldDates: [day(0), day(13)] }), { ok: true, days: 14 });
  assert.deepEqual(windowDaysForHeldPlan({ ...base, heldDates: [] }), { ok: true, days: 14 });
  assert.deepEqual(windowDaysForHeldPlan({ ...base, heldDates: [day(2), day(40)] }), { ok: true, days: 41 });
  assert.deepEqual(windowDaysForHeldPlan({ ...base, heldDates: [day(74)] }), { ok: true, days: 75 });
  assert.deepEqual(windowDaysForHeldPlan({ ...base, heldDates: [day(75)] }), { ok: false });
  assert.deepEqual(windowDaysForHeldPlan({ ...base, horizonDays: 30, heldDates: [day(40)] }), { ok: false });
});
