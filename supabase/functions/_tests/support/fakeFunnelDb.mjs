// In-memory double of the subset of supabase-js + Postgres the Phase 2 code
// uses. It ENFORCES the real constraints the migrations create, so a test that
// passes here cannot be passing merely because the mock was permissive:
//
//   * lead_sessions.client_session_id            UNIQUE
//   * funnel_leads.phone_normalized              UNIQUE  (the lead dedupe key)
//   * lead_events (session_id, client_event_id)  UNIQUE  (retry idempotency)
//   * lead_events.lead_id WHERE event_name='lead_captured'  UNIQUE (one capture/lead)
//   * lead_sessions.experiment_variant IN ('control','gated') OR NULL  (CHECK)
//   * funnel_rate_limits.bucket_key              PRIMARY KEY
//   * funnel_priority_holds: one OPEN row per (session, course); gateway_order_id UNIQUE; status/amount CHECKs
//   * funnel_priority_hold_preferences: UNIQUE (hold, day, slot); day 0-6; slot in the 7 learner-app bands
//
// Violations surface as `{ code: '23505' }` (or `23514` for CHECK), exactly
// like PostgREST, so the production error branches are exercised.
//
// Every write is recorded in `db.writes` so tests can assert what happened AND
// what did NOT happen (e.g. "no lead row was created").

const UNIQUE = "23505";
const CHECK = "23514";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function createFakeFunnelDb(seed = {}) {
  const tables = {
    lead_sessions: [],
    funnel_leads: [],
    funnel_lead_drafts: [],
    lead_events: [],
    funnel_rate_limits: [],
    app_settings: [],
    funnel_priority_holds: [],
    funnel_priority_hold_preferences: [],
    Courses: [],
    service_area_zones: [],
    funnel_instructor_shortages: [],
    funnel_dp_payments: [],
    funnel_dp_payment_events: [],
    funnel_outbox: [],
    funnel_sales_tasks: [],
    funnel_callback_requests: [],
    booking: [],
    booking_addons: [],
    booking_gateway_orders: [],
    booking_gateway_order_archive: [],
    enrollment: [],
    payment: [],
    Schedule: [],
    ll_applications: [],
    ll_pipeline_events: [],
    Learner: [],
    ...clone(seed),
  };
  const writes = [];
  let counter = 0;

  const fresh = () => {
    counter += 1;
    return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  };

  function violatesUnique(table, candidate, ignoreId = null) {
    const rows = tables[table];
    const others = rows.filter((r) => r !== ignoreId && r.__ref !== ignoreId);
    if (table === "funnel_outbox" || table === "funnel_sales_tasks") {
      return others.some((r) => r.dedupe_key === candidate.dedupe_key);
    }
    if (table === "lead_sessions") {
      return others.some((r) => r.client_session_id === candidate.client_session_id);
    }
    if (table === "funnel_leads") {
      return others.some((r) => r.phone_normalized === candidate.phone_normalized);
    }
    if (table === "lead_events") {
      if (
        others.some(
          (r) =>
            r.session_id === candidate.session_id &&
            r.client_event_id === candidate.client_event_id,
        )
      ) {
        return true;
      }
      if (
        candidate.event_name === "lead_captured" &&
        candidate.lead_id &&
        others.some((r) => r.event_name === "lead_captured" && r.lead_id === candidate.lead_id)
      ) {
        return true;
      }
      return false;
    }
    if (table === "funnel_rate_limits") {
      return others.some((r) => r.bucket_key === candidate.bucket_key);
    }
    if (table === "funnel_priority_holds") {
      const open = ["preferences_saved", "payment_pending"];
      if (open.includes(candidate.status) && others.some((r) => open.includes(r.status) && r.client_session_id === candidate.client_session_id && r.course_id === candidate.course_id)) return true;
      if (candidate.gateway_order_id != null && others.some((r) => r.gateway_order_id === candidate.gateway_order_id)) return true;
      return false;
    }
    if (table === "funnel_instructor_shortages") {
      return candidate.status === "open" && others.some((r) => r.status === "open" && r.client_session_id === candidate.client_session_id && r.shortage_reason === candidate.shortage_reason && r.request_fingerprint === candidate.request_fingerprint);
    }
    if (table === "funnel_dp_payments") {
      if (candidate.order_id != null && others.some((r) => r.order_id === candidate.order_id)) return true;
      if (candidate.status === "captured" && others.some((r) => r.shortage_id === candidate.shortage_id && r.status === "captured")) return true;
      const openDp = ["creating", "created", "failed", "cancelled", "authorized"];
      if (openDp.includes(candidate.status) && others.some((r) => r.shortage_id === candidate.shortage_id && openDp.includes(r.status))) return true;
      if (candidate.payment_id != null && others.some((r) => r.payment_id === candidate.payment_id)) return true;
      return false;
    }
    if (table === "booking_gateway_orders") {
      if (others.some((r) => r.booking_id === candidate.booking_id)) return true;
      if (candidate.order_id != null && others.some((r) => r.order_id === candidate.order_id)) return true;
      if (candidate.gateway_payment_id != null && others.some((r) => r.gateway_payment_id === candidate.gateway_payment_id)) return true;
      return false;
    }
    if (table === "funnel_priority_hold_preferences") {
      return others.some((r) => r.priority_hold_id === candidate.priority_hold_id && r.day_of_week === candidate.day_of_week && r.time_slot === candidate.time_slot);
    }
    return false;
  }

  function checkConstraints(table, row) {
    if (table === "lead_sessions" && row.experiment_variant != null) {
      if (!["control", "gated"].includes(row.experiment_variant)) {
        return { code: CHECK, message: "lead_sessions_experiment_variant_check" };
      }
    }
    if (table === "funnel_priority_holds") {
      const ok = ["preferences_saved", "payment_pending", "paid", "declined", "booked", "refund_pending", "refunded", "expired"];
      if (!ok.includes(row.status)) return { code: CHECK, message: "funnel_priority_holds_status_check" };
      if (!(Number(row.amount) > 0)) return { code: CHECK, message: "funnel_priority_holds_amount_check" };
      if (row.payment_mode != null && !["test", "live"].includes(row.payment_mode)) return { code: CHECK, message: "funnel_priority_holds_payment_mode_check" };
    }
    if (table === "funnel_instructor_shortages") {
      if (!["NO_ACTIVE_INSTRUCTOR", "COURSE_ASSIGNMENT_FAILED"].includes(row.shortage_reason)) return { code: CHECK, message: "shortage_reason_check" };
      if (!["not_started", "pending", "paid", "failed", "cancelled", "refunded"].includes(row.payment_status)) return { code: CHECK, message: "payment_status_check" };
      if (!["not_attempted", "pending", "sent", "failed", "disabled", "not_configured"].includes(row.cratio_status)) return { code: CHECK, message: "cratio_status_check" };
      if (!["open", "paid", "declined", "expired"].includes(row.status)) return { code: CHECK, message: "status_check" };
      if (!(Number(row.dp_amount) > 0)) return { code: CHECK, message: "dp_amount_check" };
    }
    if (table === "funnel_dp_payments") {
      if (!["creating", "created", "authorized", "captured", "failed", "cancelled", "superseded", "refunded"].includes(row.status)) return { code: CHECK, message: "dp_payment_status_check" };
      if (!["test", "gateway_test", "live"].includes(row.mode)) return { code: CHECK, message: "dp_payment_mode_check" };
      if (!(Number(row.amount) > 0)) return { code: CHECK, message: "dp_payment_amount_check" };
    }
    if (table === "booking_gateway_orders") {
      if (!["creating", "ready", "captured"].includes(row.status)) return { code: CHECK, message: "booking_gateway_orders_status_check" };
      if (!["gateway_test", "live"].includes(row.mode)) return { code: CHECK, message: "booking_gateway_orders_mode_check" };
      if (!(Number(row.amount) > 0)) return { code: CHECK, message: "booking_gateway_orders_amount_check" };
    }
    if (table === "funnel_priority_hold_preferences") {
      if (!(Number.isInteger(row.day_of_week) && row.day_of_week >= 0 && row.day_of_week <= 6)) return { code: CHECK, message: "day_of_week_check" };
      if (!["5-6", "6-9", "9-12", "12-15", "15-18", "18-21", "21-23"].includes(row.time_slot)) return { code: CHECK, message: "time_slot_check" };
    }
    return null;
  }

  function materialise(table, value) {
    const row = clone(value);
    if (table === "funnel_outbox") {
      row.id ??= fresh();
      row.status ??= "pending";
      row.attempts ??= 0;
      row.next_attempt_at ??= new Date().toISOString();
      row.updated_at ??= new Date().toISOString();
      row.last_error ??= null;
    }
    if (table === "funnel_sales_tasks" || table === "funnel_callback_requests") row.id ??= fresh();
    if (table === "lead_sessions") {
      row.id ??= fresh();
      row.lead_id ??= null;
      row.experiment_variant ??= null;
      row.experiment_key ??= null;
      row.experiment_assigned_at ??= null;
      row.first_utm_source ??= null;
      row.first_utm_medium ??= null;
      row.first_utm_campaign ??= null;
      row.first_referrer_host ??= null;
      row.first_page_path ??= null;
      row.created_at ??= new Date().toISOString();
      row.last_seen_at ??= row.created_at;
    } else if (table === "funnel_leads") {
      row.id ??= fresh();
      row.name ??= null;
      row.email ??= null;
      row.phone ??= null;
      row.session_id ??= null;
      row.lead_state ??= "new";
      row.lead_source ??= null;
      row.priority_tier ??= null;
      row.cratio_sync_status ??= null;
      row.last_activity_at ??= row.created_at ?? new Date().toISOString();
      row.abandoned_cratio_status ??= null;
      row.abandoned_cratio_attempts ??= 0;
      row.abandoned_cratio_at ??= null;
      row.abandoned_cratio_response ??= null;
      row.phone_verified_at ??= null;
      row.created_at ??= new Date().toISOString();
    } else if (table === "funnel_priority_holds") {
      row.id ??= fresh();
      row.status ??= "preferences_saved";
      row.flexible ??= false;
      row.has_four_wheeler_dl ??= null;
      row.gateway_order_id ??= null;
      row.gateway_payment_id ??= null;
      row.payment_mode ??= null;
      row.cratio_sync_status ??= null;
      row.refund_status ??= "none";
      row.created_at ??= new Date().toISOString();
    } else if (table === "funnel_instructor_shortages") {
      row.id ??= fresh();
      row.status ??= "open";
      row.payment_status ??= "not_started";
      row.cratio_status ??= "not_attempted";
      row.cratio_attempts ??= 0;
      row.occurrences ??= 1;
      row.dp_currency ??= "INR";
      for (const k of ["lead_id", "contact_name", "contact_email", "phone_normalized", "algorithm_flag", "algorithm_result", "location_label", "area_id", "area_name", "latitude", "longitude", "zone_check", "course_id", "course_name", "course_price", "course_lessons", "availability_requirements", "licence", "eligible_instructor_count", "instructors", "preferences", "preferences_submitted_at", "follow_up_note", "additional_note", "payment_id", "payment_order_id", "paid_at", "cratio_lead_id", "cratio_response", "cratio_sent_at"]) row[k] ??= null;
      row.created_at ??= new Date().toISOString();
    } else if (table === "funnel_dp_payments") {
      row.id ??= fresh();
      row.status ??= "created";
      row.attempts ??= 0;
      row.currency ??= "INR";
      row.gateway ??= "razorpay";
      for (const k of ["lead_id", "order_id", "payment_id", "method", "failure_code", "failure_description", "failure_reason", "raw_order", "raw_payment", "paid_at"]) row[k] ??= null;
      row.created_at ??= new Date().toISOString();
      row.attempt_expires_at ??= new Date(Date.now() + 30000).toISOString();
    } else if (table === "booking_gateway_orders") {
      row.id ??= fresh();
      row.status ??= "creating";
      row.order_id ??= null;
      row.gateway_payment_id ??= null;
      row.captured_at ??= null;
      row.created_at ??= new Date().toISOString();
      row.attempt_expires_at ??= new Date(Date.now() + 30000).toISOString();
    } else if (table === "funnel_dp_payment_events") {
      counter += 1;
      row.id ??= counter;
      row.created_at ??= new Date().toISOString();
    } else if (table === "funnel_priority_hold_preferences") {
      counter += 1;
      row.id ??= counter;
    } else if (table === "lead_events") {
      row.id ??= fresh();
      row.lead_id ??= null;
      row.occurred_at ??= new Date().toISOString();
      row.properties ??= {};
    }
    return row;
  }

  function insertRow(table, value) {
    const row = materialise(table, value);
    const fail = checkConstraints(table, row) ?? (violatesUnique(table, row) ? { code: UNIQUE, message: `${table}_unique` } : null);
    if (fail) return { error: fail };
    tables[table].push(row);
    writes.push({ op: "insert", table, row: clone(row) });
    return { row };
  }

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.kind === "eq") {
        const [col, key] = f.column.split("->>");
        return (key === undefined ? row[col] : row[col]?.[key]) === f.value;
      }
      if (f.kind === "is") return f.value === null ? row[f.column] == null : row[f.column] === f.value;
      if (f.kind === "neq") return row[f.column] !== f.value;
      if (f.kind === "gte") return String(row[f.column] ?? "") >= String(f.value);
      if (f.kind === "lte") return row[f.column] != null && String(row[f.column]) <= String(f.value);
      if (f.kind === "in") return f.value.includes(row[f.column]);
      if (f.kind === "lt") return row[f.column] != null && String(row[f.column]) < String(f.value);
      if (f.kind === "like") {
        const pattern = [...String(f.value)].map((c) => c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
        return new RegExp(`^${pattern}$`).test(String(row[f.column] ?? ""));
      }
      if (f.kind === "ilike") return String(row[f.column] ?? "").toLowerCase() === String(f.value).toLowerCase();
      if (f.kind === "or") {
        // PostgREST-style: "col.is.null,col.eq.value" (OR across the parts).
        return f.expr.split(",").some((part) => {
          const [col, op, ...rest] = part.split(".");
          const value = rest.join(".");
          if (op === "is" && value === "null") return row[col] == null;
          if (op === "eq") return String(row[col]) === value;
          if (op === "like") return String(row[col] ?? "").startsWith(value.replace(/\*$/, ""));
          throw new Error(`fake db: unsupported or() part ${part}`);
        });
      }
      return true;
    });
  }

  function builder(table) {
    const state = { op: "select", payload: null, options: null, filters: [], returning: false, onConflict: null, ignoreDuplicates: false, select: "*" };

    const run = () => {
      if (!(table in tables)) return { data: null, error: { code: "42P01", message: `no table ${table}` } };

      if (state.op === "select") {
        const rows = tables[table].filter((r) => matches(r, state.filters));
        if (state.options?.head) return { data: null, count: rows.length, error: null };
        return { data: rows.map(clone), count: rows.length, error: null };
      }

      if (state.op === "insert") {
        const payloads = Array.isArray(state.payload) ? state.payload : [state.payload];
        const out = [];
        for (const p of payloads) {
          const r = insertRow(table, p);
          if (r.error) return { data: null, error: r.error };
          out.push(r.row);
        }
        return { data: state.returning ? out.map(clone) : null, error: null };
      }

      if (state.op === "upsert") {
        const key = state.onConflict;
        const keys = key ? key.split(",") : null; // a composite conflict target: "a,b"
        const existing = keys
          ? tables[table].find((r) => keys.every((k) => r[k] === state.payload[k]))
          : null;
        if (existing && state.ignoreDuplicates) {
          return { data: null, error: null };
        }
        if (existing) {
          Object.assign(existing, clone(state.payload));
          writes.push({ op: "update", table, row: clone(existing) });
          return { data: state.returning ? [clone(existing)] : null, error: null };
        }
        const r = insertRow(table, state.payload);
        if (r.error) return { data: null, error: r.error };
        return { data: state.returning ? [clone(r.row)] : null, error: null };
      }

      if (state.op === "delete") {
        const gone = tables[table].filter((r) => matches(r, state.filters));
        tables[table] = tables[table].filter((r) => !gone.includes(r));
        for (const r of gone) writes.push({ op: "delete", table, row: clone(r) });
        return { data: state.returning ? gone.map(clone) : null, error: null };
      }

      if (state.op === "update") {
        // Production (PostgREST) rejects an `or` filter on an UPDATE with this
        // error even though the column exists. Mirror it so that code relying on
        // it fails in tests, not on the first real request.
        if (state.filters.some((f) => f.kind === "or")) {
          return { data: null, error: { code: "42703", message: "column does not exist (PostgREST: or filter on UPDATE)" } };
        }
        const targets = tables[table].filter((r) => matches(r, state.filters));
        const patched = [];
        for (const row of targets) {
          const next = { ...row, ...clone(state.payload) };
          const fail = checkConstraints(table, next) ?? (violatesUnique(table, next, row) ? { code: UNIQUE, message: `${table}_unique` } : null);
          if (fail) return { data: null, error: fail };
          Object.assign(row, clone(state.payload));
          writes.push({ op: "update", table, row: clone(row) });
          patched.push(clone(row));
        }
        return { data: state.returning ? patched : null, error: null };
      }

      return { data: null, error: { code: "0A000", message: `unsupported op ${state.op}` } };
    };

    const q = {
      select(columns, options) {
        if (state.op === "select") {
          state.select = columns;
          state.options = options ?? null;
        } else {
          state.returning = true;
        }
        return q;
      },
      insert(payload) {
        state.op = "insert";
        state.payload = payload;
        return q;
      },
      upsert(payload, options = {}) {
        state.op = "upsert";
        state.payload = payload;
        state.onConflict = options.onConflict ?? null;
        state.ignoreDuplicates = Boolean(options.ignoreDuplicates);
        return q;
      },
      update(payload) {
        state.op = "update";
        state.payload = payload;
        return q;
      },
      delete() {
        state.op = "delete";
        return q;
      },
      eq(column, value) {
        state.filters.push({ kind: "eq", column, value });
        return q;
      },
      is(column, value) {
        state.filters.push({ kind: "is", column, value });
        return q;
      },
      neq(column, value) {
        state.filters.push({ kind: "neq", column, value });
        return q;
      },
      gte(column, value) {
        state.filters.push({ kind: "gte", column, value });
        return q;
      },
      lte(column, value) {
        state.filters.push({ kind: "lte", column, value });
        return q;
      },
      lt(column, value) {
        state.filters.push({ kind: "lt", column, value });
        return q;
      },
      like(column, value) {
        state.filters.push({ kind: "like", column, value });
        return q;
      },
      ilike(column, value) {
        state.filters.push({ kind: "ilike", column, value });
        return q;
      },
      in(column, value) {
        state.filters.push({ kind: "in", column, value });
        return q;
      },
      or(expr) {
        state.filters.push({ kind: "or", expr });
        return q;
      },
      order() {
        return q;
      },
      limit() {
        return q;
      },
      maybeSingle() {
        const res = run();
        if (res.error) return Promise.resolve({ data: null, error: res.error });
        const data = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
        return Promise.resolve({ data, count: res.count, error: null });
      },
      single() {
        const res = run();
        if (res.error) return Promise.resolve({ data: null, error: res.error });
        const data = Array.isArray(res.data) ? res.data[0] : res.data;
        return Promise.resolve({ data, error: data ? null : { code: "PGRST116", message: "no rows" } });
      },
      then(resolve, reject) {
        return Promise.resolve(run()).then(resolve, reject);
      },
    };
    return q;
  }

  const functionCalls = [];
  let functionsHandler = async (name, opts) => {
    functionCalls.push({ name, body: clone(opts?.body) });
    return { data: { success: true }, error: null };
  };

  async function runRpc(name, args) {
    if (name === "complete_dp_gateway_payment") {
      const s = tables.funnel_instructor_shortages.find((r) => r.id === args.p_shortage_id);
      if (!s) return { data: null, error: { message: "shortage_not_found" } };
      if (s.payment_status === "paid") {
        if (s.payment_id != null && s.payment_id !== args.p_gateway_payment_id) {
          return { data: null, error: { message: "payment_mismatch" } };
        }
        return { data: { paid: true, alreadyPaid: true }, error: null };
      }
      const p = tables.funnel_dp_payments.find((r) => r.id === args.p_dp_payment_id);
      if (!p || p.shortage_id !== args.p_shortage_id || p.order_id !== args.p_order_id) {
        return { data: null, error: { message: "dp_order_mismatch" } };
      }
      Object.assign(s, {
        payment_status: "paid",
        status: "paid",
        payment_id: args.p_gateway_payment_id,
        payment_order_id: args.p_order_id,
        dp_amount: p.amount,
        paid_at: args.p_paid_at,
        updated_at: args.p_paid_at,
      });
      Object.assign(p, {
        status: "captured",
        payment_id: args.p_gateway_payment_id,
        method: args.p_method ?? null,
        raw_payment: clone(args.p_raw_payment ?? null),
        attempts: (p.attempts ?? 0) + 1,
        paid_at: args.p_paid_at,
        failure_code: null,
        failure_description: null,
        failure_reason: null,
        updated_at: args.p_paid_at,
      });
      insertRow("funnel_dp_payment_events", {
        shortage_id: s.id,
        payment_id: p.id,
        event_type: "payment_captured",
        detail: { paymentId: args.p_gateway_payment_id, gatewayStatus: "captured", mode: args.p_mode },
      });
      return { data: { paid: true, alreadyPaid: false }, error: null };
    }

    if (name === "complete_booking_gateway_payment") {
      const c = tables.booking_gateway_orders.find((r) => r.id === args.p_checkout_id);
      if (!c || c.order_id !== args.p_order_id) return { data: null, error: { message: "checkout_mismatch" } };
      if (c.status === "captured") {
        if (c.gateway_payment_id !== args.p_gateway_payment_id) return { data: null, error: { message: "payment_mismatch" } };
        return { data: { success: true, alreadyCompleted: true, paymentId: c.id, bookingId: c.booking_id }, error: null };
      }
      if (c.status !== "ready") return { data: null, error: { message: "checkout_not_ready" } };
      const b = tables.booking.find((r) => r.id === c.booking_id);
      if (!b || !["created", "abandoned"].includes(b.status)) return { data: null, error: { message: "booking_not_payable" } };
      const e = tables.enrollment.find((r) => r.id === c.enrollment_id);
      if (!e || b.learner_id !== c.learner_id || e.learner_id !== c.learner_id || b.payment_enrollment_id !== e.id) {
        return { data: null, error: { message: "booking_mismatch" } };
      }
      if (e.payment_id != null) return { data: null, error: { message: "enrollment_already_has_payment" } };
      const half = b.installment_mode === "first_half";
      const expectedAmt = half ? Number(b.installment1_amount) : Number(b.total_amount);
      if (Number(c.amount) !== expectedAmt) return { data: null, error: { message: "quote_changed" } };
      const l = tables.Learner.find((r) => r.id === c.learner_id) ?? {};
      insertRow("payment", {
        id: c.id,
        learner_id: c.learner_id,
        amount: c.amount,
        email: l.email ?? null,
        phone: l.phone ?? null,
        name: l.name ?? null,
        payment_type: "course",
        status: "completed",
        installment_type: b.installment_mode,
        installment1_amount: b.installment1_amount,
        installment2_amount: b.installment2_amount,
        gateway: "razorpay",
        gateway_reference: args.p_gateway_payment_id,
      });
      let unlock = [];
      if (b.case_type !== "rto_only") {
        const course = tables.Courses.find((r) => r.id === b.course_id);
        if (!course) return { data: null, error: { message: "course_not_found" } };
        const lessons = Math.max(1, Number(course.total_lessons) || Number(course.duration) || 10);
        unlock = Array.from({ length: half ? 1 : lessons }, (_, i) => i + 1);
      }
      const pending = b.case_type !== "rto_only" && tables.Schedule.some((s) => s.booking_id === b.id && s.status === "pending_payment");
      Object.assign(e, {
        payment_id: c.id,
        payment_status: half ? "half_paid" : "full_paid",
        status: pending ? "pending" : "active",
        unlocked_lessons: unlock,
        progress: b.case_type === "rto_only" ? e.progress : { ...(e.progress ?? {}), completed_lessons: e.progress?.completed_lessons ?? [], current_lesson: e.progress?.current_lesson ?? 1 },
      });
      const svcs = Array.isArray(args.p_services) ? args.p_services : [];
      if (svcs.length > 0) {
        const app = tables.ll_applications.find((a) => a.learner_id === c.learner_id && !["dl_delivered", "closed"].includes(a.status));
        if (!app) {
          const { row: newApp } = insertRow("ll_applications", {
            id: fresh(),
            learner_id: c.learner_id,
            services: [...svcs],
            status: "payment_received",
            acquired_via_funnel: true,
          });
          insertRow("ll_pipeline_events", {
            id: fresh(),
            application_id: newApp.id,
            learner_id: c.learner_id,
            event_type: "status_change",
            to_status: "payment_received",
            actor_name: "System",
            note: args.p_pipeline_note,
          });
        } else {
          const cur = Array.isArray(app.services) ? app.services : [];
          const added = svcs.filter((s) => !cur.includes(s));
          if (added.length > 0) {
            app.services = [...cur, ...added];
            insertRow("ll_pipeline_events", {
              id: fresh(),
              application_id: app.id,
              learner_id: c.learner_id,
              event_type: "note",
              actor_name: "System",
              note: `New service added by a website purchase: ${added.join(", ")}`,
            });
          }
        }
      }
      Object.assign(b, { status: "payment_completed", gateway_reference: args.p_gateway_payment_id });
      Object.assign(c, { status: "captured", gateway_payment_id: args.p_gateway_payment_id, captured_at: new Date().toISOString() });
      return { data: { success: true, alreadyCompleted: false, paymentId: c.id, bookingId: b.id }, error: null };
    }

    return { data: null, error: { message: `unknown rpc ${name}` } };
  }

  return {
    client: {
      from: (table) => builder(table),
      rpc: (name, args) => runRpc(name, args),
      functions: { invoke: (name, opts) => functionsHandler(name, opts) },
    },
    setFunctionsHandler(fn) {
      functionsHandler = fn;
    },
    functionCalls,
    tables,
    writes,
    /** Count rows in a table matching a predicate (test helper). */
    count(table, predicate = () => true) {
      return tables[table].filter(predicate).length;
    },
    /** Every write that touched `table` (test helper). */
    writesTo(table) {
      return writes.filter((w) => w.table === table);
    },
  };
}

/** A fetch spy: records every outbound call and fails the test if one happens. */
export function installNoNetworkGuard() {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    calls.push(String(args[0]));
    throw new Error(`unexpected outbound network call: ${String(args[0])}`);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}
