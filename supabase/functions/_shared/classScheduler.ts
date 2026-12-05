// Instructor selection + class slot scheduling — TypeScript port of the v2 specification
// ("Instructor Selection & Class Slot Scheduling — Complete Specification (v2)").
//
// Pure: no Deno or database imports, so the Node test harness can run it. Storage is injected
// through `ClassSchedulerRepo`, the only thing a caller must implement. The scheduler is async
// because real repositories are.
//
// NOT wired into any live booking path. `get-booking-slots`, `create-booking` and the existing
// beam-search `scheduler.ts` are unchanged. Switching the live path needs a separate, owner-approved step.
//
// Guarantees: a proposal always holds exactly `classCount` classes, at most one per day, all from one
// instructor; a failure never leaves anything held.

// ───────────────────────── configuration ─────────────────────────

export interface ClassSchedulerConfig {
  /** Classes required (T). Exactly this many, or a failure. */
  classCount: number;
  /** Empty days required between two classes. Business rule: 0 (none). */
  minGapDays: number;
  /** Stage 4 (next month AND non-preferred slots) is allowed as the last resort. */
  allowExtBreach: boolean;
  /** How long a proposed plan stays reserved. */
  holdTtlSeconds: number;
  /** Re-solves per instructor when holds are lost to contention. */
  maxHoldRetries: number;
  /** Fresh availability re-reads per stage after contention, before degrading. */
  maxRefreshes: number;
  /** Hard cap on hold attempts per request (prevents livelock). */
  maxTotalHoldAttempts: number;
}

export const DEFAULT_CLASS_SCHEDULER_CONFIG: ClassSchedulerConfig = {
  classCount: 10,
  minGapDays: 0,
  allowExtBreach: true,
  holdTtlSeconds: 600,
  maxHoldRetries: 3,
  maxRefreshes: 1,
  maxTotalHoldAttempts: 25,
};

export function validateClassSchedulerConfig(cfg: ClassSchedulerConfig): ClassSchedulerConfig {
  const intIn = (v: unknown, lo: number, hi: number) =>
    typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
  if (!intIn(cfg.classCount, 1, 500)) throw new Error("invalid scheduler config: classCount");
  if (!intIn(cfg.minGapDays, 0, 60)) throw new Error("invalid scheduler config: minGapDays");
  if (typeof cfg.allowExtBreach !== "boolean") throw new Error("invalid scheduler config: allowExtBreach");
  if (!intIn(cfg.holdTtlSeconds, 1, 86_400)) throw new Error("invalid scheduler config: holdTtlSeconds");
  if (!intIn(cfg.maxHoldRetries, 1, 20)) throw new Error("invalid scheduler config: maxHoldRetries");
  if (!intIn(cfg.maxRefreshes, 0, 5)) throw new Error("invalid scheduler config: maxRefreshes");
  if (!intIn(cfg.maxTotalHoldAttempts, 1, 200)) throw new Error("invalid scheduler config: maxTotalHoldAttempts");
  return cfg;
}

// ───────────────────────── domain types ─────────────────────────

/** One bookable instructor window. `day` is an ISO date (YYYY-MM-DD). Minutes since midnight. */
export interface ClassSlot {
  slotId: string;
  instructorId: string;
  day: string;
  startMin: number;
  endMin: number;
}

/** A customer preference band. A slot matches only if it is FULLY CONTAINED in the band. */
export interface TimeBand {
  startMin: number;
  endMin: number;
}

export interface ClassRequest {
  customerId: string;
  courseId: string;
  geo: unknown;
  /** 1 to 3 bands (P1[, P2[, P3]]), highest priority first. */
  prefs: readonly TimeBand[];
  /** First date the customer can start (ISO). */
  start: string;
  /** Idempotency key. A retried request re-uses the same hold. */
  requestId?: string;
}

export interface HoldRequest {
  slotIds: string[];
  customerId: string;
  courseId: string;
  ttlSeconds: number;
  idempotencyKey: string;
}

export interface HoldResult {
  ok: boolean;
  holdId?: string;
  expiresAt?: string;
  /** When !ok: the slots taken by someone else. */
  lostSlotIds?: readonly string[];
}

export interface ClassSchedulerRepo {
  /** Instructor ids serving the geo (spatial lookup). */
  instructorsFor(geo: unknown): Promise<string[]>;
  /** ONE batched read: free slots per instructor within [startIso, endIso]. */
  /** `fresh: true` = read the live calendar again (a repository that caches availability must refresh it first). */
  freeSlots(instructorIds: string[], startIso: string, endIso: string, opts?: { fresh?: boolean }): Promise<Record<string, ClassSlot[]>>;
  /** Assigned instructor for this customer and course, or null. */
  activeAssignment(customerId: string, courseId: string): Promise<string | null>;
  /** Free this customer's unconfirmed holds for the course. */
  releaseCustomerHolds(customerId: string, courseId: string): Promise<void>;
  /** All-or-nothing reservation. Same idempotency key returns the same hold. */
  placeHolds(req: HoldRequest): Promise<HoldResult>;
  /** held -> booked, only if not expired. Also writes the assignment. */
  confirmHold(holdId: string): Promise<boolean>;
  releaseHold(holdId: string): Promise<void>;
}

export interface ClassAssignment {
  classNo: number;
  slot: ClassSlot;
  /** 1, 2, 3 = preference met; 0 = breached (non-preferred slot). */
  rank: number;
  breached: boolean;
  /** 0 = first month of the window, 1 = next month. */
  monthOffset: number;
}

export interface ClassProposal {
  ok: true;
  instructorId: string;
  holdId: string;
  expiresAt: string | null;
  stage: string;
  score: number;
  classes: ClassAssignment[];
  confirmed: boolean;
  breachCount: number;
  nextMonthCount: number;
}

export type FailureReason =
  | "INVALID_REQUEST"
  | "ALREADY_ASSIGNED"
  | "NO_INSTRUCTOR"
  | "NO_AVAILABILITY"
  | "INSUFFICIENT_SLOTS"
  | "CONTENTION"
  | "CONFIRM_FAILED";

export interface ClassFailure {
  ok: false;
  reason: FailureReason;
  detail: Record<string, string | number>;
  /** True = an immediate retry can succeed. */
  retryable: boolean;
  /** Ready-made customer message. Nothing was held. */
  userMessage: string;
}

export type ClassSchedulingResult = ClassProposal | ClassFailure;

export const USER_MESSAGES: Record<FailureReason, string> = {
  INVALID_REQUEST: "Please check the details you entered and try again.",
  ALREADY_ASSIGNED: "You already have an instructor for this course.",
  NO_INSTRUCTOR: "We don't have an instructor in your area yet.",
  NO_AVAILABILITY: "No slots are available right now. Please try again later.",
  INSUFFICIENT_SLOTS:
    "We couldn't fit all your classes with any instructor. Try different time slots, or check back later.",
  CONTENTION: "Those slots were just taken by other customers. Please try again.",
  CONFIRM_FAILED: "We couldn't confirm your slots in time. Please try again.",
};

function failure(reason: FailureReason, detail: Record<string, string | number> = {}): ClassFailure {
  return {
    ok: false,
    reason,
    detail,
    retryable: reason === "CONTENTION" || reason === "CONFIRM_FAILED",
    userMessage: USER_MESSAGES[reason],
  };
}

// ───────────────────────── date helpers (UTC, ISO strings) ─────────────────────────

const DAY_MS = 86_400_000;

// A request converts the same few hundred dates thousands of times (every slot carries an ISO date), so both
// conversions are memoised. Only valid answers are stored; the tables are bounded.
const ISO_TO_ORD = new Map<string, number>();
const ORD_TO_ISO = new Map<number, string>();
const MEMO_LIMIT = 4096;

/** Days since 1970-01-01 for an ISO date. Throws on malformed or impossible dates. */
export function isoToOrd(iso: string): number {
  const hit = ISO_TO_ORD.get(iso);
  if (hit !== undefined) return hit;
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`invalid date: ${iso}`);
  const [y, m, d] = iso.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  if (new Date(t).getUTCDate() !== d) throw new Error(`invalid date: ${iso}`);
  const ord = Math.round(t / DAY_MS);
  if (ISO_TO_ORD.size >= MEMO_LIMIT) ISO_TO_ORD.clear();
  ISO_TO_ORD.set(iso, ord);
  return ord;
}

export function ordToIso(ord: number): string {
  const hit = ORD_TO_ISO.get(ord);
  if (hit !== undefined) return hit;
  const iso = new Date(ord * DAY_MS).toISOString().slice(0, 10);
  if (ORD_TO_ISO.size >= MEMO_LIMIT) ORD_TO_ISO.clear();
  ORD_TO_ISO.set(ord, iso);
  return iso;
}

/** Calendar month arithmetic; clamps the day to the last day of the target month. */
export function addMonthsIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const m0 = m - 1 + n;
  const y2 = y + Math.floor(m0 / 12);
  const m2 = (((m0 % 12) + 12) % 12) + 1;
  const lastDay = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
  return `${String(y2).padStart(4, "0")}-${String(m2).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

// ───────────────────────── helpers ─────────────────────────

/** 1/2/3 for the first band that FULLY CONTAINS the slot, else 0. */
export function rankOf(slot: Pick<ClassSlot, "startMin" | "endMin">, prefs: readonly TimeBand[]): number {
  for (let i = 0; i < prefs.length; i++) {
    if (prefs[i].startMin <= slot.startMin && slot.endMin <= prefs[i].endMin) return i + 1;
  }
  return 0;
}

/** Lower is better. Non-preferred (rank 0) is the worst. */
function quality(rank: number): number {
  return rank ? rank : 4;
}

/** Most classes placeable on sorted day ordinals under the gap rule (earliest-first greedy is optimal). */
export function maxClasses(sortedOrds: readonly number[], gap: number): number {
  let count = 0;
  let last: number | null = null;
  for (const o of sortedOrds) {
    if (last === null || o - last >= gap + 1) {
      count++;
      last = o;
    }
  }
  return count;
}

/** Number of elements <= x in a sorted array. */
function countAtMost(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lexLess(a: readonly (number | string)[], b: readonly (number | string)[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    return a[i] < b[i];
  }
  return false;
}

// ───────────────────────── best slot per day (built once) ─────────────────────────

export interface DayCell {
  ord: number;
  rank: number;
  slot: ClassSlot;
}

/**
 * Per day keep ONLY the best slot (P1 > P2 > P3 > non-preferred), ties to the earlier start, then slot id.
 * One class per day is a business rule, so a worse slot on the same day can never win. Non-preferred
 * slots are kept (rank 0), so one structure serves strict mode, breach mode and both windows.
 */
export class DayBest {
  private readonly prefs: readonly TimeBand[];
  private readonly byDay = new Map<number, DayCell>();

  constructor(prefs: readonly TimeBand[]) {
    this.prefs = prefs;
  }

  add(slot: ClassSlot, ord: number): void {
    const rank = rankOf(slot, this.prefs);
    const cur = this.byDay.get(ord);
    if (!cur) {
      this.byDay.set(ord, { ord, rank, slot });
      return;
    }
    const cand = [quality(rank), slot.startMin, slot.slotId] as const;
    const have = [quality(cur.rank), cur.slot.startMin, cur.slot.slotId] as const;
    if (lexLess(cand, have)) this.byDay.set(ord, { ord, rank, slot });
  }

  /** Cells with ord <= endOrd, ascending by day. `strict` drops non-preferred cells. */
  view(endOrd: number, strict: boolean): DayCell[] {
    const out: DayCell[] = [];
    for (const cell of this.byDay.values()) {
      if (cell.ord <= endOrd && (cell.rank > 0 || !strict)) out.push(cell);
    }
    return out.sort((a, b) => a.ord - b.ord);
  }
}

// ───────────────────────── exact solver ─────────────────────────

export interface SolvedPlan {
  /** Base-(classCount+1) encoded score; compare directly. */
  score: number;
  endOrd: number;
  items: DayCell[];
}

interface DpEntry {
  s: number;
  e: number; // -(last chosen day ordinal): larger = earlier finish
}

/**
 * Pick exactly `classCount` days (one cell each, `minGapDays` apart), maximising in strict lexicographic order:
 *   (classes in the first month, preferred classes, #P1, #P2, #P3), then the earliest finish.
 * Exact DP, O(days * classCount). Returns null when no valid plan exists.
 */
export function solve(view: readonly DayCell[], cfg: ClassSchedulerConfig, curEndOrd: number): SolvedPlan | null {
  const T = cfg.classCount;
  const n = view.length;
  if (n < T) return null;

  // Base B = T+1: every count is <= T < B, so no digit overflows into the next.
  const B = T + 1;
  const CUR = B ** 4;
  const K = B ** 3;
  const W: Record<number, number> = { 0: 0, 1: K + B * B, 2: K + B, 3: K + 1 };

  const ords = view.map((c) => c.ord);
  const prev = view.map((c) => countAtMost(ords, c.ord - (cfg.minGapDays + 1)));

  const dp: (DpEntry | null)[][] = Array.from({ length: n + 1 }, () => new Array<DpEntry | null>(T + 1).fill(null));
  const take: boolean[][] = Array.from({ length: n + 1 }, () => new Array<boolean>(T + 1).fill(false));
  for (let i = 0; i <= n; i++) dp[i][0] = { s: 0, e: 0 };

  for (let i = 1; i <= n; i++) {
    const cell = view[i - 1];
    const weight = (W[cell.rank] ?? 0) + (cell.ord <= curEndOrd ? CUR : 0);
    const p = prev[i - 1];
    for (let k = 1; k <= T; k++) {
      const skip = dp[i - 1][k];
      const pv = dp[p][k - 1];
      const use: DpEntry | null = pv ? { s: pv.s + weight, e: -cell.ord } : null;
      if (use && (!skip || use.s > skip.s || (use.s === skip.s && use.e > skip.e))) {
        dp[i][k] = use;
        take[i][k] = true;
      } else {
        dp[i][k] = skip;
      }
    }
  }

  const best = dp[n][T];
  if (!best) return null;

  const items: DayCell[] = [];
  let i = n;
  let k = T;
  while (k > 0) {
    if (take[i][k]) {
      items.push(view[i - 1]);
      i = prev[i - 1];
      k--;
    } else {
      i--;
    }
  }
  items.reverse();
  return { score: best.s, endOrd: items[items.length - 1].ord, items };
}

// ───────────────────────── per-request state ─────────────────────────

interface InstState {
  iid: string;
  raw: { slot: ClassSlot; ord: number }[];
  seen: Set<string>;
  best: DayBest;
}

function newState(iid: string, prefs: readonly TimeBand[]): InstState {
  return { iid, raw: [], seen: new Set(), best: new DayBest(prefs) };
}

interface RequestContext {
  prefs: readonly TimeBand[];
  state: Map<string, InstState>;
  dead: Set<string>;
  curEndOrd: number;
  extEndOrd: number;
  windows: [string, string][];
  extLoaded: boolean;
  contention: boolean;
  stageContention: boolean;
  holdAttempts: number;
}

const STAGES: [("cur" | "ext"), boolean][] = [
  ["cur", false], // 1 cur-strict
  ["cur", true], // 2 cur-breach
  ["ext", false], // 3 ext-strict
  ["ext", true], // 4 ext-breach (last resort)
];

// ───────────────────────── validation ─────────────────────────

function validateRequest(req: ClassRequest): ClassFailure | null {
  if (!req.customerId || !req.courseId) {
    return failure("INVALID_REQUEST", { why: "customerId and courseId are required" });
  }
  const prefs = req.prefs;
  const bandsOk =
    Array.isArray(prefs) &&
    prefs.length >= 1 &&
    prefs.length <= 3 &&
    prefs.every(
      (b) =>
        b && Number.isInteger(b.startMin) && Number.isInteger(b.endMin) &&
        0 <= b.startMin && b.startMin < b.endMin && b.endMin <= 1440,
    );
  if (!bandsOk) return failure("INVALID_REQUEST", { why: "prefs must be 1 to 3 valid bands" });
  try {
    isoToOrd(req.start);
  } catch {
    return failure("INVALID_REQUEST", { why: "start must be a valid ISO date" });
  }
  return null;
}

// ───────────────────────── scheduler ─────────────────────────

export class ClassScheduler {
  private readonly repo: ClassSchedulerRepo;
  private readonly cfg: ClassSchedulerConfig;

  constructor(repo: ClassSchedulerRepo, cfg: ClassSchedulerConfig = DEFAULT_CLASS_SCHEDULER_CONFIG) {
    this.repo = repo;
    this.cfg = validateClassSchedulerConfig({ ...cfg });
  }

  /**
   * Best instructor + full T-class plan, HELD. Fallbacks apply automatically (no consent step).
   * Returns a proposal or a reason-coded failure. A failure never leaves anything held.
   */
  async propose(req: ClassRequest): Promise<ClassSchedulingResult> {
    const cfg = this.cfg;
    const bad = validateRequest(req);
    if (bad) return bad;

    const existing = await this.repo.activeAssignment(req.customerId, req.courseId);
    if (existing) return failure("ALREADY_ASSIGNED", { instructorId: existing });
    await this.repo.releaseCustomerHolds(req.customerId, req.courseId); // re-proposals never fight themselves

    const cands = [...new Set(await this.repo.instructorsFor(req.geo))].sort();
    if (cands.length === 0) return failure("NO_INSTRUCTOR");

    const curEndIso = ordToIso(isoToOrd(addMonthsIso(req.start, 1)) - 1);
    const extEndIso = ordToIso(isoToOrd(addMonthsIso(req.start, 2)) - 1);
    const ctx: RequestContext = {
      prefs: req.prefs,
      state: new Map(cands.map((id) => [id, newState(id, req.prefs)])),
      dead: new Set(),
      curEndOrd: isoToOrd(curEndIso),
      extEndOrd: isoToOrd(extEndIso),
      windows: [],
      extLoaded: false,
      contention: false,
      stageContention: false,
      holdAttempts: 0,
    };

    await this.load(ctx, cands, req.start, curEndIso); // first month only

    const stages = cfg.allowExtBreach ? STAGES : STAGES.slice(0, 3);
    for (const [window, breach] of stages) {
      if (window === "ext" && !ctx.extLoaded) {
        // lazy: the next month is read only when stage 3 is reached
        await this.load(ctx, cands, ordToIso(ctx.curEndOrd + 1), extEndIso);
        ctx.extLoaded = true;
      }
      const endOrd = window === "ext" ? ctx.extEndOrd : ctx.curEndOrd;
      const label = `${window}-${breach ? "breach" : "strict"}`;
      let refreshes = 0;
      for (;;) {
        ctx.stageContention = false;
        const result = await this.tryStage(ctx, req, cands, endOrd, breach, label);
        if (result) return result;
        if (ctx.stageContention && refreshes < cfg.maxRefreshes && ctx.holdAttempts < cfg.maxTotalHoldAttempts) {
          refreshes++; // the data may be stale (e.g. a hold since released): re-read, retry this stage
          await this.refresh(ctx, cands);
          continue;
        }
        break;
      }
    }
    return this.failureFor(ctx, cands);
  }

  /** propose + confirm in one call. Fallback plans need no extra customer consent. */
  async book(req: ClassRequest, confirmAttempts = 2): Promise<ClassSchedulingResult> {
    for (let i = 0; i < confirmAttempts; i++) {
      const out = await this.propose(req);
      if (!out.ok) return out;
      if (await this.repo.confirmHold(out.holdId)) return { ...out, confirmed: true };
      await this.repo.releaseHold(out.holdId); // expired or lost: try again
    }
    return failure("CONFIRM_FAILED");
  }

  async confirm(holdId: string): Promise<boolean> {
    return this.repo.confirmHold(holdId);
  }

  async release(holdId: string): Promise<void> {
    await this.repo.releaseHold(holdId);
  }

  // ---- internals ----

  private async fetchInto(ctx: RequestContext, ids: string[], startIso: string, endIso: string): Promise<void> {
    const fetched = await this.repo.freeSlots(ids, startIso, endIso); // ONE batched read
    const lo = isoToOrd(startIso);
    const hi = isoToOrd(endIso);
    for (const id of ids) this.addSlots(ctx, id, fetched[id] ?? [], lo, hi);
  }

  private async load(ctx: RequestContext, ids: string[], startIso: string, endIso: string): Promise<void> {
    ctx.windows.push([startIso, endIso]);
    await this.fetchInto(ctx, ids, startIso, endIso);
  }

  private async refresh(ctx: RequestContext, ids: string[]): Promise<void> {
    for (const id of ids) ctx.state.set(id, newState(id, ctx.prefs));
    ctx.dead.clear();
    for (const [s, e] of ctx.windows) await this.fetchInto(ctx, ids, s, e);
  }

  /** Defensive: the repo is not trusted blindly. Wrong instructor, duplicate, out of window or bad times are ignored. */
  private addSlots(ctx: RequestContext, iid: string, slots: ClassSlot[], lo: number, hi: number): void {
    const st = ctx.state.get(iid);
    if (!st) return;
    for (const slot of slots) {
      if (slot.instructorId !== iid || st.seen.has(slot.slotId) || ctx.dead.has(slot.slotId)) continue;
      if (!(Number.isInteger(slot.startMin) && Number.isInteger(slot.endMin) &&
            0 <= slot.startMin && slot.startMin < slot.endMin && slot.endMin <= 1440)) continue;
      let ord: number;
      try {
        ord = isoToOrd(slot.day);
      } catch {
        continue;
      }
      if (ord < lo || ord > hi) continue;
      st.seen.add(slot.slotId);
      st.raw.push({ slot, ord });
      st.best.add(slot, ord);
    }
  }

  private markDead(ctx: RequestContext, slotIds: readonly string[]): string[] {
    for (const id of slotIds) ctx.dead.add(id);
    const affected: string[] = [];
    for (const [id, st] of ctx.state) {
      if (!st.raw.some((r) => ctx.dead.has(r.slot.slotId))) continue;
      st.raw = st.raw.filter((r) => !ctx.dead.has(r.slot.slotId));
      st.best = new DayBest(ctx.prefs);
      for (const r of st.raw) st.best.add(r.slot, r.ord);
      affected.push(id);
    }
    return affected;
  }

  /** Prune (cheap necessary conditions), then the exact DP for one instructor. */
  private plan(ctx: RequestContext, iid: string, endOrd: number, strict: boolean): SolvedPlan | null {
    const view = ctx.state.get(iid)!.best.view(endOrd, strict);
    if (view.length < this.cfg.classCount) return null;
    if (maxClasses(view.map((c) => c.ord), this.cfg.minGapDays) < this.cfg.classCount) return null;
    return solve(view, this.cfg, ctx.curEndOrd);
  }

  private async tryStage(
    ctx: RequestContext,
    req: ClassRequest,
    cands: string[],
    endOrd: number,
    breach: boolean,
    label: string,
  ): Promise<ClassProposal | null> {
    const cfg = this.cfg;
    const plans = new Map<string, SolvedPlan>();
    for (const id of cands) {
      const p = this.plan(ctx, id, endOrd, !breach);
      if (p) plans.set(id, p);
    }
    const attempts = new Map<string, number>();

    while (plans.size > 0 && ctx.holdAttempts < cfg.maxTotalHoldAttempts) {
      // Best plan: higher score, then earlier finish, then lower instructor id. Deterministic.
      let iid = "";
      let chosen: SolvedPlan | null = null;
      for (const [id, p] of plans) {
        if (
          chosen === null ||
          p.score > chosen.score ||
          (p.score === chosen.score && (p.endOrd < chosen.endOrd || (p.endOrd === chosen.endOrd && id < iid)))
        ) {
          iid = id;
          chosen = p;
        }
      }
      const plan = chosen!;
      const ids = plan.items.map((c) => c.slot.slotId);
      ctx.holdAttempts++;
      const res = await this.repo.placeHolds({
        slotIds: ids,
        customerId: req.customerId,
        courseId: req.courseId,
        ttlSeconds: cfg.holdTtlSeconds,
        idempotencyKey: `${req.requestId ?? ""}|${ids.join(",")}`,
      });
      if (res.ok && res.holdId) {
        const classes: ClassAssignment[] = plan.items.map((cell, idx) => ({
          classNo: idx + 1,
          slot: cell.slot,
          rank: cell.rank,
          breached: cell.rank === 0,
          monthOffset: cell.ord <= ctx.curEndOrd ? 0 : 1,
        }));
        return {
          ok: true,
          instructorId: iid,
          holdId: res.holdId,
          expiresAt: res.expiresAt ?? null,
          stage: label,
          score: plan.score,
          classes,
          confirmed: false,
          breachCount: classes.filter((c) => c.breached).length,
          nextMonthCount: classes.filter((c) => c.monthOffset === 1).length,
        };
      }

      // Lost holds: drop those slots, re-solve only the affected instructors, bounded retries.
      ctx.contention = true;
      ctx.stageContention = true;
      const affected = this.markDead(ctx, res.lostSlotIds ?? []);
      attempts.set(iid, (attempts.get(iid) ?? 0) + 1);
      if (!affected.includes(iid)) plans.delete(iid); // safety: never loop on an unexplained failure
      for (const a of affected) {
        const p = (attempts.get(a) ?? 0) >= cfg.maxHoldRetries ? null : this.plan(ctx, a, endOrd, !breach);
        if (p) plans.set(a, p);
        else plans.delete(a);
      }
    }
    return null;
  }

  private failureFor(ctx: RequestContext, cands: string[]): ClassFailure {
    if (ctx.contention) return failure("CONTENTION"); // safe to retry
    if (![...ctx.state.values()].some((st) => st.raw.length > 0)) return failure("NO_AVAILABILITY");
    const bestPreferred = Math.max(...cands.map((i) => ctx.state.get(i)!.best.view(ctx.curEndOrd, true).length));
    const bestUsable = Math.max(...cands.map((i) => ctx.state.get(i)!.best.view(ctx.extEndOrd, false).length));
    return failure("INSUFFICIENT_SLOTS", {
      required: this.cfg.classCount,
      bestPreferredDaysFirstMonth: bestPreferred,
      bestUsableDaysTwoMonths: bestUsable,
    });
  }
}
