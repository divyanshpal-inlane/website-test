// fetchAllScheduleWindow: the optional instructor filter used by get-booking-slots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchAllScheduleWindow } from "../_shared/queries.ts";

function recordingClient(pages, errorOn = null) {
  const calls = [];
  let page = 0;
  const client = {
    calls,
    from(table) {
      const rec = { table, ops: [] };
      calls.push(rec);
      const chain = {};
      for (const m of ["select", "not", "gte", "lte", "in", "order", "range"]) {
        chain[m] = (...args) => { rec.ops.push([m, ...args]); return chain; };
      }
      chain.then = (resolve, reject) => {
        const idx = page++;
        if (errorOn === idx) return Promise.resolve({ data: null, error: { message: "boom" } }).then(resolve, reject);
        return Promise.resolve({ data: pages[idx] ?? [], error: null }).then(resolve, reject);
      };
      return chain;
    },
  };
  return client;
}
const row = (id) => ({ id, instructor_id: "i1", date: "2026-12-01", start_time: "10:00:00", end_time: "11:00:00", status: "booked", booking_id: null, booking: null });
const hasIn = (call) => call.ops.some((o) => o[0] === "in");

test("without instructor ids the query is exactly as before (no filter)", async () => {
  const c = recordingClient([[row(1), row(2)]]);
  const out = await fetchAllScheduleWindow(c, "2026-12-01", "2026-12-14");
  assert.equal(out.length, 2);
  assert.equal(hasIn(c.calls[0]), false);
});

test("empty or null instructor list also means no filter (never an empty IN)", async () => {
  for (const ids of [[], null, undefined]) {
    const c = recordingClient([[row(1)]]);
    await fetchAllScheduleWindow(c, "2026-12-01", "2026-12-14", ids);
    assert.equal(hasIn(c.calls[0]), false, `ids=${JSON.stringify(ids)}`);
  }
});

test("with instructor ids every page is filtered to those instructors", async () => {
  const full = Array.from({ length: 1000 }, (_, i) => row(i + 1));
  const c = recordingClient([full, [row(1001)]]);
  const out = await fetchAllScheduleWindow(c, "2026-12-01", "2026-12-14", ["i1", "i2"]);
  assert.equal(out.length, 1001, "paging still joins all pages");
  assert.equal(c.calls.length, 2);
  for (const call of c.calls) {
    const inOp = call.ops.find((o) => o[0] === "in");
    assert.deepEqual(inOp, ["in", "instructor_id", ["i1", "i2"]]);
  }
  assert.deepEqual(c.calls[1].ops.find((o) => o[0] === "range"), ["range", 1000, 1999], "second page offset kept");
});

test("a database error is still thrown, not swallowed", async () => {
  const c = recordingClient([[row(1)]], 0);
  await assert.rejects(() => fetchAllScheduleWindow(c, "2026-12-01", "2026-12-14", ["i1"]), (e) => e.message === "boom");
});
