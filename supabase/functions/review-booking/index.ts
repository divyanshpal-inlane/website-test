// review-booking — Ops approval of paid funnel bookings whose lessons are still
// in the 'tentative' state (they were released at confirm as "held, pending
// approval"; nothing is on the live roster yet). Used by the hosted app's
// "Learner Requests from Funnel" view.
//
//   action = list    -> every booking with at least one tentative Schedule row,
//                       joined with the learner + course + instructor + amounts.
//       Bookings whose learner has an OPEN licence-resubmission
//                       request (see `reject`) are hidden — the card must vanish
//                       until the learner re-uploads, then it returns.
//                       Down-payment (DP) customers have NO booking and no
//                       lessons (the website takes the part payment when no
//                       instructor can be assigned), so their enrollment is
//                       listed here as a card with `slots: []` and
//                       `enrollmentId` set: same document check, same Approve
//                       step as a paid booking. approve/reject then act on the
//                       enrollment instead of a booking.
//   action = approve {bookingId} -> review_booking_slots('approve')   tentative->booked
//                       Also clears any open licence-resubmission request.
//   action = approve {enrollmentId} -> DP card: records Ops approval
//                       (enrollment.funnel_review_approved_at). The learner's
//                       pending 'new' scheduling request stays, so Ops then
//                       schedules them in New Schedules.
//   action = reject  {bookingId, reason} -> NO cancellation. The lessons stay
//                       'tentative' (a booking-level reject cannot approve a
//                       request, so it simply remains in the review queue) and the
//                       learner is emailed to RESUBMIT their LL/DL documents.
//                       Any already-'booked' lesson of the booking is pushed back
//                       to 'tentative' so the invariant "approved ⇒ booked,
//                       otherwise tentative" holds. Nothing is cancelled and the
//                       payment is untouched; releasing a slot is a separate
//                       module, out of scope here. The (required) ops reason is
//                       included in the email.
//                       An open licence-resubmission request is recorded on the
//                       booking's `enrollment` (licence_resubmission_requested_at
//                       / _reason): it HIDES this card from `list` and makes the
//                       learner webapp show its document-upload window. The
//                       learner app clears it on re-upload, bringing the card
//                       back.
//   action = history -> latest decision per request, with an optional filter
//                       and cursor. Pass bookingId or enrollmentId for that
//                       request's full decision timeline instead.
//   action = revert  {bookingId | learnerId} -> any 'booked' lessons of that
//                       booking (or of every funnel booking of the learner) are
//                       pushed back to 'tentative' (isTentative=true,
//                       enabled=false) so they re-enter the review queue. Used
//                       when a learner's document is rejected: the lessons must
//                       not stay live on the roster while their documents are
//                       unresolved. Booking stays 'confirmed', so nothing is
//                       cancelled and the payment is untouched.
//   action = release {bookingId} -> the website customer's proposed plan is dropped so
//                       Ops can schedule the learner from scratch in New Schedules
//                       ("Edit schedule"). Only that booking's 'tentative'
//                       lessons are cancelled (status 'cancelled', enabled=false,
//                       isTentative=false); 'booked' lessons are never touched.
//                       The learner's pending 'new' scheduling request is left
//                       in place so the normal Create Schedule flow can resolve it.
//
// Approving a booking also completes the learner's pending 'new' scheduling
// request (reschedule_requests) - exactly what Create Schedule does for a
// Sales-sold customer - so the learner leaves the New Schedules queue.
//
// No docs are returned here: the hosted app looks up the learner's uploaded
// documents directly (ll_applications / ll_documents / LL bucket by phone).
//
// Admin-only: the caller's JWT signature is validated, then access is granted
// when the email is on the admin allowlist OR the user's phone resolves to a
// row in the `Admin` table (see _shared/admin.ts — admins log in by phone).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { errorResponse, BookingError } from "../_shared/errors.ts";
import { assertInstructorLessonsAvailable } from "../_shared/instructorUnavailabilityGuard.ts";
import { serviceClient } from "../_shared/client.ts";
import { verifyAdmin } from "../_shared/admin.ts";
import { toOneRow } from "../_shared/embed.ts";
import { sendFunnelWhatsApp } from "../_shared/messagingFlags.ts";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PORTAL_URL = "https://inlane-web-app.vercel.app/home";
const SUPPORT = {
  email: "support@inlane.in",
  phone: "080 40266972",
  whatsapp: "6360739863",
  hours: "6:30 AM to 8:00 PM (IST), Monday - Sunday",
};

// Type definitions for the list query result
/** A down-payment customer's card: an enrollment with no booking or lessons. */
interface DownPaymentRequest {
  bookingId: string;
  enrollmentId: string;
  kind: "down_payment";
  caseType: string;
  totalAmount: number | null;
  installment1Amount: number | null;
  createdAt: string;
  learner: {
    id: string;
    name: string | null;
    phone: string | null;
    email: string | null;
    hasADL: boolean | null;
    licenceType: string | null;
  } | null;
  course: { id: string; name: string | null } | null;
  slots: never[];
}

interface ListBookingRow {
  id: string;
  payment_enrollment_id: string | null;
  case_type: string;
  learner_id: string | null;
  course_id: string | null;
  total_amount: number | null;
  installment1_amount: number | null;
  created_at: string;
  Learner:
    | { id: string; name: string | null; phone: string | null; email: string | null; has_a_DL: boolean | null }
    | { id: string; name: string | null; phone: string | null; email: string | null; has_a_DL: boolean | null }[]
    | null;
  /** 'LL' | 'DL' when the learner chose "LL for 4W" / "Yes, I have DL for 4W" on the website; null otherwise. */
  licence_type?: string | null;
  Courses: { id: string; name: string | null } | null;
  Schedule: Array<{
    id: number | string;
    date: string;
    start_time: string;
    end_time: string;
    Instructor: { id_instructor: string; name: string | null } | null;
  }>;
}

/**
 * The `enrollment` row the funnel created for a booking — matched on learner +
 * course (course is null for rto_only, which creates no enrollment and has no
 * lessons, so it never reaches the review queue). Writing the licence-
 * resubmission marker here is what hides the card from `list` and makes the
 * learner webapp show its upload nudge; the learner app clears it on re-upload.
 */
/**
 * Close the learner's pending 'new' scheduling request after Ops approved the
 * proposed plan (the same end state Create Schedule leaves for a Sales-sold
 * customer). Best-effort: it must never fail an approval.
 */
async function completePendingNewRequests(
  client: ReturnType<typeof serviceClient>,
  learnerId: string | null | undefined,
): Promise<void> {
  if (!learnerId) return;
  try {
    const { error } = await client
      .from("reschedule_requests")
      .update({ status: "completed" })
      .eq("learner_id", learnerId)
      .eq("type", "new")
      .eq("status", "pending");
    if (error) throw error;
  } catch (e) {
    console.error("review-booking: complete pending new request failed", {
      learnerId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * The same "your schedule is confirmed" WhatsApp the hosted app sends when Ops
 * presses Create Schedule for a type='new' request (message_type
 * SCHEDULE_PREPARED, start_date dd/MM/yyyy + start_time of the FIRST lesson).
 * Approving a website purchase's proposed plan reaches the same end state
 * (the request completes, the lessons go live), so the customer gets the same
 * message - otherwise they are silently scheduled with no confirmation.
 * Fail-soft: never throws, and never sent on a replayed/no-op approve.
 */
/**
 * Ops decision (2026-11-13): approving the booking's held plan is what makes
 * this a real, active request - the learner must now look exactly like a
 * normal (Sales-origin) active learner everywhere else in the webapp
 * (Active Learners, reschedules, manual payments, ...), with no further code
 * changes needed anywhere. approve-booking-payment deliberately left this
 * enrollment at status='pending' (not 'active') while the plan awaited this
 * approval; this is the one place that flips it. Idempotent (plain SET, safe
 * to call again on a replayed approve); never throws.
 */
async function activateFunnelEnrollment(
  client: ReturnType<typeof serviceClient>,
  learnerId: string | null | undefined,
  courseId: string | null | undefined,
): Promise<void> {
  if (!learnerId || !courseId) return;
  try {
    const { error } = await client
      .from("enrollment")
      .update({ status: "active" })
      .eq("learner_id", learnerId)
      .eq("course_id", courseId)
      .eq("acquired_via_funnel", true)
      .eq("status", "pending");
    if (error) throw error;
  } catch (e) {
    console.error("review-booking: activate funnel enrollment failed", {
      learnerId,
      courseId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

async function notifyScheduleConfirmed(
  client: ReturnType<typeof serviceClient>,
  bookingId: string,
  learnerId: string | null | undefined,
): Promise<void> {
  if (!learnerId) return;
  try {
    const { data: firstLesson, error } = await client
      .from("Schedule")
      .select("date, start_time")
      .eq("booking_id", bookingId)
      .eq("status", "booked")
      .order("date", { ascending: true })
      .order("start_time", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!firstLesson?.date) return;

    const [y, m, d] = String(firstLesson.date).split("-");
    const startDate = d && m && y ? `${d}/${m}/${y}` : String(firstLesson.date);

    // Behind the funnel WhatsApp switch (app_settings.messaging_flags); the message itself is unchanged.
    await sendFunnelWhatsApp(client, {
      messageType: "SCHEDULE_PREPARED",
      body: { learner_id: learnerId, start_date: startDate, start_time: firstLesson.start_time },
    });
  } catch (e) {
    console.error("review-booking: schedule-confirmed message failed", {
      bookingId,
      learnerId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

async function setFunnelEnrollmentResubmission(
  client: ReturnType<typeof serviceClient>,
  booking: { learner_id?: string | null; course_id?: string | null },
  patch: {
    licence_resubmission_requested_at: string | null;
    licence_resubmission_reason: string | null;
  },
): Promise<void> {
  const learnerId = booking.learner_id ?? null;
  if (!learnerId) return;
  let query = client
    .from("enrollment")
    .update(patch)
    .eq("learner_id", learnerId);
  // Prefer the exact course enrollment; fall back to the funnel marker when the
  // course is unknown (rto_only bookings carry no course).
  query = booking.course_id
    ? query.eq("course_id", booking.course_id)
    : query.eq("acquired_via_funnel", true);
  const { error } = await query;
  if (error) throw error;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildRejectContent(
  name: string,
  reason?: string,
): { html: string; text: string } {
  const safeName = escapeHtml(name);
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const safeReason = escapeHtml(cleanReason);
  const reasonHtml = cleanReason
    ? `<p><strong>Reason:</strong> ${safeReason}</p>`
    : "";
  const reasonText = cleanReason ? `\n\nReason: ${cleanReason}` : "";
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f5f7f6;font-family:Arial,Helvetica,sans-serif;color:#222;">
<div style="max-width:640px;margin:0 auto;padding:32px 20px;">
<div style="background:#ffffff;border-radius:12px;overflow:hidden;">
<div style="background:#00ce84;padding:20px 28px;">
<h1 style="margin:0;color:#ffffff;font-size:22px;">lane — Please resubmit your documents</h1>
</div>
<div style="padding:28px;">
<p>Dear ${safeName},</p>
<p>Thank you for booking with <strong>Lane Driving School!</strong></p>
<p>Your reserved slot is still held for you and <strong>your payment is safe</strong>. Before we can confirm your lessons, we need you to <strong>resubmit your LL/DL documents</strong> — some of the details we received need another look.</p>
${reasonHtml}
<p>Please resubmit your documents on the portal so our team can confirm your schedule:</p>
<p style="text-align:center;margin:24px 0;">
<a href="${PORTAL_URL}" style="background:#00ce84;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Open the portal</a>
</p>
<h2 style="font-size:16px;color:#111;border-bottom:2px solid #00ce84;padding-bottom:8px;">Need help?</h2>
<p>Our <strong>Support &amp; Operations team</strong> is happy to assist:</p>
<ul>
<li><strong>Email:</strong> <a href="mailto:${SUPPORT.email}" style="color:#00a86b;">${SUPPORT.email}</a></li>
<li><strong>Phone:</strong> ${SUPPORT.phone}</li>
<li><strong>WhatsApp:</strong> ${SUPPORT.whatsapp}</li>
<li><strong>Support Hours:</strong> ${SUPPORT.hours}</li>
</ul>
<p>Warm regards,<br/><strong>Team lane</strong></p>
</div>
</div>
</div>
</body>
</html>`;
  const text = `Dear ${name},

Thank you for booking with **Lane Driving School!**

Your reserved slot is still held for you and **your payment is safe**. Before we can confirm your lessons, we need you to **resubmit your LL/DL documents** — some of the details we received need another look.${reasonText}

Please resubmit your documents on the portal so our team can confirm your schedule:

${PORTAL_URL}

Need help?
Our Support & Operations team is happy to assist:
Email: ${SUPPORT.email}
Phone: ${SUPPORT.phone}
WhatsApp: ${SUPPORT.whatsapp}
Support Hours: ${SUPPORT.hours}

Warm regards,
Team lane`;
  return { html, text };
}

async function sendRejectEmail(
  email: string,
  learnerName: string,
  reason?: string,
): Promise<boolean> {
  const username = Deno.env.get("SMTP_USERNAME");
  const password = Deno.env.get("SMTP_PASSWORD");
  const from = Deno.env.get("SMTP_FROM") ?? username;
  if (!username || !password || !from) {
    throw new BookingError(
      500,
      "email_not_configured",
      "SMTP credentials are not configured.",
    );
  }

  const { html, text } = buildRejectContent(learnerName, reason);

  let sent = false;
  let smtpClient: SMTPClient | null = null;
  try {
    smtpClient = new SMTPClient({
      connection: {
        hostname: Deno.env.get("SMTP_HOST") ?? "smtp.gmail.com",
        port: Number(Deno.env.get("SMTP_PORT") ?? "465"),
        tls: (Deno.env.get("SMTP_TLS") ?? "true") === "true",
        auth: { username, password },
      },
    });
    await smtpClient.send({
      from,
      to: email,
      subject: "lane — Please resubmit your LL/DL documents",
      text,
      html,
    });
    sent = true;
  } finally {
    if (smtpClient) {
      try {
        await smtpClient.close();
      } catch {
        // Ignore close errors — the send result already decided the outcome.
      }
    }
  }
  return sent;
}

/** Remember an Ops decision for the history list. Best-effort: it must never undo or fail the decision itself. */
async function logDecision(
  client: ReturnType<typeof serviceClient>,
  row: ({ booking_id: string } | { enrollment_id: string }) & { learner_id: string | null; course_id: string | null; decision: "approved" | "rejected"; reason?: string | null; decided_by: string | null },
): Promise<boolean> {
  try {
    const { error } = await client.from("funnel_review_decisions").insert({ ...row, reason: row.reason ?? null });
    if (error) throw error;
    return true;
  } catch (e) {
    console.error("review-booking: decision log failed", { error: e instanceof Error ? e.message : e });
    return false;
  }
}

serve(async (req) => {
  const options = handleOptions(req);
  if (options) return options;

  try {
    const client = serviceClient();

    // Admin-only access: validate the JWT, then allow the email allowlist or a
    // phone that resolves to an `Admin` row (admins log in by phone).
    const admin = await verifyAdmin(req, client);
    if (!admin.ok) {
      console.warn("review-booking: admin check failed", {
        reason: admin.reason,
        email: admin.email,
        phone: admin.phone,
      });
      return jsonResponse(
        { error: { code: "forbidden", message: "Admin access required." } },
        403,
      );
    }

    // The hosted app only ever POSTs; anything else (e.g. a GET) is a client
    // mistake, not a server failure — answer 405 instead of crashing in
    // `req.json()` below.
    if (req.method !== "POST") {
      return jsonResponse(
        { error: { code: "method_not_allowed", message: "Use POST." } },
        405,
      );
    }

    // Parse defensively: a malformed/absent JSON body is a 422 client error,
    // never a 500.
    let body: {
      action?: string;
      bookingId?: string;
      enrollmentId?: string;
      learnerId?: string;
      reason?: string;
      decision?: string;
      cursor?: { id: string; at: string };
    };
    try {
      const raw = await req.text();
      body = raw ? (JSON.parse(raw) as typeof body) : {};
    } catch {
      throw new BookingError(
        422,
        "validation_error",
        "Request body must be valid JSON.",
      );
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new BookingError(
        422,
        "validation_error",
        "Request body must be a JSON object.",
      );
    }

    const action = String(body.action ?? "").trim();
    if (!["list", "history", "approve", "reject", "revert", "release"].includes(action)) {
      throw new BookingError(
        422,
        "validation_error",
        'action must be one of "list", "history", "approve", "reject", "revert", "release".',
      );
    }

    // list — every booking with at least one tentative lesson, newest first.
    if (action === "list") {
      const { data: rows, error } = await client
        .from("booking")
        .select(
          `id, case_type, learner_id, course_id, payment_enrollment_id, total_amount, installment1_amount, created_at, licence_type,
           Learner!inner(id, name, phone, email, has_a_DL),
           Courses(id, name),
           Schedule!booking_id!inner(id, date, start_time, end_time, Instructor(id_instructor, name))`,
        )
        .eq("Schedule.status", "tentative")
        // Only reviewable bookings: the RPC refuses anything whose status is
        // not confirmed/payment_completed (409 invalid_state), so the list must
        // not surface rows approve/reject could never act on (e.g. an
        // abandoned 'created' booking with stray tentative rows).
        .in("status", ["confirmed", "payment_completed"])
        .order("created_at", { ascending: false });
      if (error) throw error;

      // Hide bookings whose learner has an OPEN licence-resubmission request:
      // Ops already asked them to re-upload, so the card must not look like a
      // fresh request. The learner app clears the marker on re-upload and the
      // card returns (see `reject`). Matched on the funnel enrollment the
      // booking created — learner + course.
      const allRows = (rows as ListBookingRow[] | null) ?? [];
      const requestKey = (learnerId: string | null, courseId: string | null) =>
        `${learnerId ?? ""}:${courseId ?? ""}`;
      const awaitingResubmission = new Set<string>();
      const learnerIds = [
        ...new Set(
          allRows
            .map((b) => b.learner_id)
            .filter((v): v is string => typeof v === "string" && v.length > 0),
        ),
      ];
      if (learnerIds.length > 0) {
        try {
          const { data: flagged, error: flaggedError } = await client
            .from("enrollment")
            .select("learner_id, course_id, licence_resubmission_requested_at")
            .in("learner_id", learnerIds)
            .not("licence_resubmission_requested_at", "is", null);
          if (flaggedError) throw flaggedError;
          for (const e of flagged ?? []) {
            awaitingResubmission.add(requestKey(e.learner_id, e.course_id));
          }
        } catch (flagError) {
          // The column is additive DDL that may not be applied yet. Degrade to
          // the pre-feature behaviour (show every tentative booking) rather than
          // failing the whole review queue — same "deploy ahead of the manual
          // DDL" tolerance used elsewhere.
          console.error(
            "review-booking: resubmission filter unavailable (list unfiltered)",
            {
              error:
                flagError instanceof Error ? flagError.message : flagError,
            },
          );
        }
      }

      const bookingRequests = allRows
        .filter((b) => !awaitingResubmission.has(requestKey(b.learner_id, b.course_id)))
        .map((b) => {
        // `Learner` is embedded as a to-one object (PostgREST many-to-one);
        // `toOneRow` also tolerates an array if the relationship ever flips.
        const learner = toOneRow(b.Learner);
        const course = b.Courses;
        const slots = (b.Schedule || [])
          .map((s) => ({
            scheduleId: s.id,
            date: String(s.date),
            start_time: String(s.start_time),
            end_time: String(s.end_time),
            instructorId: s.Instructor?.id_instructor ?? null,
            instructorName: s.Instructor?.name ?? null,
          }))
          // Deterministic, chronological slot order for the UI (PostgREST
          // embeds carry no ORDER BY, so without this the order follows the
          // embedding row order).
          .sort((x, y) =>
            x.date.localeCompare(y.date) ||
            x.start_time.localeCompare(y.start_time)
          );
        return {
          bookingId: b.id,
          bookingEnrollmentId: b.payment_enrollment_id,
          caseType: b.case_type,
          totalAmount: b.total_amount,
          installment1Amount: b.installment1_amount,
          createdAt: b.created_at,
          learner: learner
            ? {
                id: learner.id,
                name: learner.name ?? null,
                phone: learner.phone ?? null,
                email: learner.email ?? null,
                hasADL: learner.has_a_DL ?? null,
                // 'LL' = holds a learner's licence: their evidence is the uploaded file, not an LL application.
                licenceType: b.licence_type ?? null,
              }
            : null,
          course: course
            ? { id: course.id, name: course.name ?? null }
            : null,
          slots,
        };
      });

      // Down-payment customers: no booking, no tentative lesson, so nothing in
      // the list above can ever show them and their documents went unchecked.
      // List their enrollment instead (payment_plan='staged' = the part-payment
      // plan), with `slots: []`. Hidden once Ops approved, or while the learner
      // owes a resubmission.
      let dpRequests: DownPaymentRequest[] = [];
      try {
        // The part-payment receipts are the source of truth: they cover both a
        // new learner and one adopted onto an existing unpaid enrollment.
        const { data: receipts, error: receiptError } = await client
          .from("funnel_dp_payments")
          .select("enrollment_id")
          .eq("status", "captured")
          .not("enrollment_id", "is", null)
          .order("created_at", { ascending: false })
          .limit(200);
        if (receiptError) throw receiptError;
        const enrollmentIds = [
          ...new Set(
            (receipts ?? [])
              .map((r) => (r as { enrollment_id: string | null }).enrollment_id)
              .filter((v): v is string => typeof v === "string" && v.length > 0),
          ),
        ];
        const { data: dpRows, error: dpError } = enrollmentIds.length === 0
          ? { data: [], error: null }
          : await client
            .from("enrollment")
            .select(
              "id, learner_id, course_id, amount, amount_paid, progress, created_at, Learner!inner(id, name, phone, email, has_a_DL)",
            )
            .in("id", enrollmentIds)
            .in("status", ["active", "pending"])
            .is("funnel_review_approved_at", null)
            .is("licence_resubmission_requested_at", null)
            .order("created_at", { ascending: false });
        if (dpError) throw dpError;

        const rows = (dpRows ?? []) as Array<{
          id: string;
          learner_id: string;
          course_id: string | null;
          amount: number | null;
          amount_paid: number | null;
          progress: Record<string, unknown> | null;
          created_at: string;
          Learner: Parameters<typeof toOneRow>[0];
        }>;
        const courseIds = [
          ...new Set(
            rows
              .map((r) => r.course_id)
              .filter((v): v is string => typeof v === "string" && v.length > 0),
          ),
        ];
        const courses = new Map<string, { id: string; name: string | null }>();
        if (courseIds.length > 0) {
          const { data: courseRows, error: courseError } = await client
            .from("Courses")
            .select("id, name")
            .in("id", courseIds);
          if (courseError) throw courseError;
          for (const c of courseRows ?? []) courses.set(c.id, c);
        }

        dpRequests = rows
          .map((r) => {
            const learner = toOneRow(r.Learner) as
              | {
                id: string;
                name: string | null;
                phone: string | null;
                email: string | null;
                has_a_DL: boolean | null;
              }
              | null;
            const licenceType =
              typeof r.progress?.licence_type === "string"
                ? (r.progress.licence_type as string)
                : null;
            return {
              bookingId: "",
              enrollmentId: r.id,
              kind: "down_payment" as const,
              caseType: "down_payment",
              totalAmount: r.amount,
              installment1Amount: r.amount_paid,
              createdAt: r.created_at,
              learner: learner
                ? {
                  id: learner.id,
                  name: learner.name ?? null,
                  phone: learner.phone ?? null,
                  email: learner.email ?? null,
                  hasADL: learner.has_a_DL ?? null,
                  licenceType,
                }
                : null,
              course: r.course_id && courses.has(r.course_id)
                ? courses.get(r.course_id) ?? null
                : null,
              slots: [],
            };
          })
          .filter((r) => r.learner !== null);
      } catch (dpError) {
        // `funnel_review_approved_at` is additive DDL that may not be applied
        // yet. Degrade to the old behaviour (bookings only) instead of failing
        // the whole review queue.
        console.error(
          "review-booking: down-payment cards unavailable (list of bookings only)",
          { error: dpError instanceof Error ? dpError.message : dpError },
        );
      }

      const requests = [...dpRequests, ...bookingRequests].sort((x, y) =>
        String(y.createdAt).localeCompare(String(x.createdAt))
      );

      console.log("review-booking: list", {
        count: requests.length,
        downPayment: dpRequests.length,
      });
      return jsonResponse({ ok: true, requests });
    }

    // The index shows one row per request; expanding it reads the event log.
    if (action === "history") {
      const pageSize = 25;
      const { cursor, decision, bookingId, enrollmentId } = body;
      const timeline = bookingId !== undefined || enrollmentId !== undefined;
      if ((bookingId !== undefined && (typeof bookingId !== "string" || !UUID_RE.test(bookingId))) ||
          (enrollmentId !== undefined && (typeof enrollmentId !== "string" || !UUID_RE.test(enrollmentId))) ||
          (bookingId !== undefined && enrollmentId !== undefined)) {
        throw new BookingError(422, "validation_error", "Choose one valid request for the decision timeline.");
      }
      if (decision !== undefined && decision !== "approved" && decision !== "rejected") {
        throw new BookingError(422, "validation_error", "Invalid decision filter.");
      }
      // Restrict the cursor fields before embedding them in the PostgREST filter.
      if (cursor !== undefined && (!cursor || typeof cursor.id !== "string" ||
          !UUID_RE.test(cursor.id) || typeof cursor.at !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(cursor.at) ||
          !Number.isFinite(Date.parse(cursor.at)))) {
        throw new BookingError(422, "validation_error", "Invalid history cursor.");
      }
      let query = client
        .from(timeline ? "funnel_review_decisions" : "funnel_review_latest_decisions")
        .select(
          "id, booking_id, enrollment_id, learner_id, course_id, decision, reason, decided_by, source, decided_at",
        )
        .order("decided_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(pageSize + 1);
      if (bookingId) query = query.eq("booking_id", bookingId);
      if (enrollmentId) query = query.eq("enrollment_id", enrollmentId);
      if (!timeline && decision) query = query.eq("decision", decision);
      if (cursor) {
        query = query.or(`decided_at.lt.${cursor.at},and(decided_at.eq.${cursor.at},id.lt.${cursor.id})`);
      }
      const { data: page, error: historyError } = await query;
      if (historyError) throw historyError;
      const decisions = (page ?? []).slice(0, pageSize);
      const last = decisions.at(-1);
      const nextCursor = last && (page?.length ?? 0) > pageSize
        ? { id: last.id, at: last.decided_at }
        : null;
      const decisionDetails = (d: (typeof decisions)[number]) => ({
        id: d.id,
        decision: d.decision,
        reason: d.reason ?? null,
        decidedBy: d.decided_by ?? null,
        decidedAt: d.decided_at,
        backfilled: d.source === "backfill",
      });
      if (timeline) {
        return jsonResponse({ ok: true, timeline: decisions.map(decisionDetails), nextCursor });
      }
      // No foreign keys to Learner / Courses on purpose (history must outlive them), so look them up separately.
      const ids = (key: string) => [...new Set((decisions ?? []).map((d) => (d as Record<string, unknown>)[key]).filter((v): v is string => typeof v === "string"))];
      const learnerIds = ids("learner_id");
      const courseIds = ids("course_id");
      const learners = new Map<string, { id: string; name: string | null; phone: string | null; email: string | null }>();
      const courses = new Map<string, { id: string; name: string | null }>();
      if (learnerIds.length > 0) {
        const { data: ls, error: le } = await client.from("Learner").select("id, name, phone, email").in("id", learnerIds);
        if (le) throw le;
        for (const l of ls ?? []) learners.set(l.id, l);
      }
      if (courseIds.length > 0) {
        const { data: cs, error: ce } = await client.from("Courses").select("id, name").in("id", courseIds);
        if (ce) throw ce;
        for (const c of cs ?? []) courses.set(c.id, c);
      }
      // The booking's own details: what it is, what it cost, and who teaches it (its lessons that are not cancelled).
      const bookingIds = ids("booking_id");
      const bookings = new Map<string, { case_type: string | null; total_amount: number | null }>();
      const lessonsByBooking = new Map<string, { count: number; instructors: Set<string>; first: string | null; last: string | null }>();
      if (bookingIds.length > 0) {
        const { data: bs, error: be } = await client.from("booking").select("id, case_type, total_amount").in("id", bookingIds);
        if (be) throw be;
        for (const b of bs ?? []) bookings.set(b.id, b);
        const { data: ss, error: se } = await client
          .from("Schedule")
          .select("booking_id, date, status, Instructor(name)")
          .in("booking_id", bookingIds)
          .neq("status", "cancelled");
        if (se) throw se;
        for (const r of (ss ?? []) as Array<Record<string, unknown>>) {
          const key = String(r.booking_id);
          const acc = lessonsByBooking.get(key) ?? { count: 0, instructors: new Set<string>(), first: null, last: null };
          acc.count += 1;
          const inst = toOneRow(r.Instructor as Parameters<typeof toOneRow>[0]) as { name?: string | null } | null;
          if (inst?.name) acc.instructors.add(inst.name);
          const date = String(r.date);
          if (!acc.first || date < acc.first) acc.first = date;
          if (!acc.last || date > acc.last) acc.last = date;
          lessonsByBooking.set(key, acc);
        }
      }
      const enrollmentIds = ids("enrollment_id");
      const amounts = new Map<string, number | null>();
      if (enrollmentIds.length) {
        const { data: enrollments, error } = await client.from("enrollment")
          .select("id, amount").in("id", enrollmentIds);
        if (error) throw error;
        for (const row of enrollments ?? []) amounts.set(row.id, row.amount);
      }
      const history = [];
      for (const d of decisions) {
        const bookingId = d.booking_id ?? "";
        const enrollmentId = d.enrollment_id ?? null;
        const learner = learners.get(String(d.learner_id)) ?? null;
        const course = courses.get(String(d.course_id)) ?? null;
        history.push({
          ...decisionDetails(d),
          bookingId,
          enrollmentId,
          caseType: enrollmentId ? "down_payment" : bookings.get(bookingId)?.case_type ?? null,
          totalAmount: enrollmentId ? amounts.get(enrollmentId) ?? null : bookings.get(bookingId)?.total_amount ?? null,
          lessonCount: lessonsByBooking.get(bookingId)?.count ?? 0,
          firstLessonDate: lessonsByBooking.get(bookingId)?.first ?? null,
          lastLessonDate: lessonsByBooking.get(bookingId)?.last ?? null,
          instructors: [...(lessonsByBooking.get(bookingId)?.instructors ?? [])],
          learner: learner ? { id: learner.id ?? null, name: learner.name ?? null, phone: learner.phone ?? null, email: learner.email ?? null } : null,
          course: course ? { id: course.id ?? null, name: course.name ?? null } : null,
        });
      }
      return jsonResponse({ ok: true, history, nextCursor });
    }

    // revert — push live ('booked') lessons back to 'tentative' so they leave
    // the roster and re-enter the review queue. Triggered when a learner's
    // document is rejected; nothing is cancelled and the booking/payment are
    // untouched. Scope by bookingId, or by learnerId (every funnel booking of
    // that learner — the RTO pipeline knows the learner, not the booking).
    if (action === "revert") {
      if (body.bookingId && !UUID_RE.test(body.bookingId)) {
        throw new BookingError(422, "validation_error", "Invalid booking id.");
      }
      if (body.learnerId && !UUID_RE.test(body.learnerId)) {
        throw new BookingError(422, "validation_error", "Invalid learner id.");
      }
      if (!body.bookingId && !body.learnerId) {
        throw new BookingError(
          422,
          "validation_error",
          "A booking id or a learner id is required.",
        );
      }

      let query = client
        .from("Schedule")
        .update({ status: "tentative", isTentative: true, enabled: false })
        .eq("status", "booked")
        .not("booking_id", "is", null);
      query = body.bookingId
        ? query.eq("booking_id", body.bookingId)
        : query.eq("learner_id", body.learnerId);

      const { data: reverted, error: revertError } = await query.select("id");
      if (revertError) throw revertError;

      const flipped = (reverted ?? []).length;
      console.log("review-booking: revert", {
        bookingId: body.bookingId ?? null,
        learnerId: body.learnerId ?? null,
        flipped,
      });
      return jsonResponse({ ok: true, action: "revert", flipped });
    }

    // release — drop the proposed plan so Ops can schedule from scratch.
    if (action === "release") {
      if (!body.bookingId || !UUID_RE.test(body.bookingId)) {
        throw new BookingError(422, "validation_error", "A valid booking id is required.");
      }
      const { data: released, error: releaseError } = await client
        .from("Schedule")
        .update({ status: "cancelled", isTentative: false, enabled: false })
        .eq("booking_id", body.bookingId)
        .eq("status", "tentative")
        .select("id");
      if (releaseError) throw releaseError;
      const cancelled = (released ?? []).length;
      console.log("review-booking: release", { bookingId: body.bookingId, cancelled });
      return jsonResponse({ ok: true, action: "release", released: cancelled });
    }

    // Reject requires an ops reason — it is emailed to the learner so they know
    // what to resubmit. Validate it before touching any state.
    const rejectReason =
      typeof body.reason === "string" ? body.reason.trim() : "";
    if (action === "reject" && !rejectReason) {
      throw new BookingError(
        422,
        "validation_error",
        "A rejection reason is required.",
      );
    }

    // Down-payment card: no booking and no lessons exist, so the decision is
    // recorded on the enrollment. Approve = documents verified (the learner's
    // pending 'new' request stays for Ops to schedule); reject = ask for a
    // resubmission, which hides the card and opens the learner's upload window.
    if (body.enrollmentId) {
      if (!UUID_RE.test(body.enrollmentId)) {
        throw new BookingError(422, "validation_error", "Invalid enrollment id.");
      }
      if (action !== "approve" && action !== "reject") {
        throw new BookingError(
          422,
          "validation_error",
          "Only approve or reject act on an enrollment.",
        );
      }
      const { data: receipt, error: receiptError } = await client
        .from("funnel_dp_payments")
        .select("enrollment_id")
        .eq("enrollment_id", body.enrollmentId)
        .eq("status", "captured")
        .limit(1)
        .maybeSingle();
      if (receiptError) throw receiptError;
      if (!receipt) throw new BookingError(404, "request_not_found", "No captured down-payment request was found.");

      const { data: enrollmentRow, error: enrollmentError } = await client
        .from("enrollment")
        .select("id, learner_id, course_id, Learner!inner(id, name, email)")
        .eq("id", body.enrollmentId)
        .maybeSingle();
      if (enrollmentError) throw enrollmentError;
      if (!enrollmentRow) {
        throw new BookingError(404, "enrollment_not_found", "Enrollment not found.");
      }
      const dpLearner = toOneRow(
        (enrollmentRow as { Learner?: Parameters<typeof toOneRow>[0] }).Learner,
      ) as { id?: string; name?: string | null; email?: string | null } | null;

      const logEnrollmentDecision = (decision: "approved" | "rejected", reason?: string) =>
        logDecision(client, {
          enrollment_id: enrollmentRow.id,
          learner_id: enrollmentRow.learner_id,
          course_id: enrollmentRow.course_id,
          decision,
          reason,
          decided_by: admin.email || admin.phone || null,
        });

      if (action === "approve") {
        const { data: updated, error: approveError } = await client
          .from("enrollment")
          .update({ funnel_review_approved_at: new Date().toISOString() })
          .eq("id", body.enrollmentId)
          .is("funnel_review_approved_at", null)
          .is("licence_resubmission_requested_at", null)
          .select("id");
        if (approveError) throw approveError;
        if (!updated?.length) throw new BookingError(409, "invalid_state", "This request is no longer awaiting review.");
        const historyRecorded = await logEnrollmentDecision("approved");
        console.log("review-booking: down-payment approved", {
          enrollmentId: body.enrollmentId,
        });
        return jsonResponse({
          ok: true,
          action: "approve",
          historyRecorded,
          flipped: 0,
          enrollment: { id: body.enrollmentId },
        });
      }

      const now = new Date().toISOString();
      const { data: updated, error: resubmitError } = await client
        .from("enrollment")
        .update({
          licence_resubmission_requested_at: now,
          licence_resubmission_reason: rejectReason,
        })
        .eq("id", body.enrollmentId)
        .is("funnel_review_approved_at", null)
        .is("licence_resubmission_requested_at", null)
        .select("id");
      if (resubmitError) throw resubmitError;
      if (!updated?.length) throw new BookingError(409, "invalid_state", "This request is no longer awaiting review.");
      const historyRecorded = await logEnrollmentDecision("rejected", rejectReason);

      let sent = false;
      const dpEmail = dpLearner?.email;
      if (typeof dpEmail === "string" && dpEmail.trim()) {
        try {
          sent = await sendRejectEmail(
            dpEmail.trim(),
            typeof dpLearner?.name === "string" ? dpLearner.name : "",
            rejectReason,
          );
        } catch (emailError) {
          console.error("review-booking: down-payment reject email failed", {
            enrollmentId: body.enrollmentId,
            error: emailError instanceof Error ? emailError.message : emailError,
          });
        }
      }
      console.log("review-booking: down-payment resubmission requested", {
        enrollmentId: body.enrollmentId,
        sent,
      });
      return jsonResponse({
        ok: true,
        action: "reject",
        historyRecorded,
        flipped: 0,
        emailSent: sent,
        resubmissionRequested: true,
        enrollment: { id: body.enrollmentId },
      });
    }

    // approve / reject — a valid booking id is required.
    if (!body.bookingId || !UUID_RE.test(body.bookingId)) {
      throw new BookingError(422, "validation_error", "A valid booking id is required.");
    }

    // Both actions need the booking + learner (reject for the email; approve to
    // fail loudly on an unknown id rather than silently no-op'ing).
    const { data: bookingRow, error: bookingError } = await client
      .from("booking")
      .select("id, learner_id, course_id, Learner!inner(id, name, email)")
      .eq("id", body.bookingId)
      .maybeSingle();
    if (bookingError) throw bookingError;
    if (!bookingRow) {
      throw new BookingError(404, "booking_not_found", "Booking not found.");
    }
    // `Learner` embeds as a to-one object — never index `[0]` on it (that
    // silently skipped every rejection email). `toOneRow` handles both shapes.
    const embed = bookingRow as {
      Learner?: Parameters<typeof toOneRow>[0];
    };
    const learnerRow = toOneRow(embed?.Learner) as
      | { id?: string; name?: string | null; email?: string | null }
      | null;

    // reject — a booking-level reject does NOT cancel anything. The lessons are
    // already 'tentative' (paid, awaiting ops) and simply STAY tentative, so the
    // request remains in the review queue and the slot stays held; the learner is
    // emailed to resubmit their LL/DL documents. If a lesson had already been
    // approved ('booked') it is pushed back to 'tentative' so the invariant
    // "approved ⇒ booked, otherwise tentative" holds. Nothing is cancelled and
    // the payment is untouched — releasing a slot is a separate module, out of
    // scope here.
    if (action === "reject") {
      // Record the resubmission request first. It is the part BOTH UIs key off
      // (the queue hides the card; the learner app shows the upload window), and
      // doing it before the idempotent lesson flip means a failure here leaves
      // nothing half-changed.
      const bookingEnrollmentRef = bookingRow as {
        learner_id?: string | null;
        course_id?: string | null;
      };
      try {
        await setFunnelEnrollmentResubmission(client, bookingEnrollmentRef, {
          licence_resubmission_requested_at: new Date().toISOString(),
          licence_resubmission_reason: rejectReason,
        });
      } catch (markerError) {
        // Additive DDL may not be applied yet. The email + the lesson state are
        // still correct, so degrade to the pre-feature behaviour (card stays
        // visible) instead of failing the reject outright.
        console.error(
          "review-booking: reject resubmission marker write failed",
          {
            bookingId: body.bookingId,
            error:
              markerError instanceof Error ? markerError.message : markerError,
          },
        );
      }

      const { data: reverted, error: revertError } = await client
        .from("Schedule")
        .update({ status: "tentative", isTentative: true, enabled: false })
        .eq("status", "booked")
        .not("booking_id", "is", null)
        .eq("booking_id", body.bookingId)
        .select("id");
      if (revertError) throw revertError;
      const flipped = (reverted ?? []).length;

      // Best-effort email: the lesson state is already correct at this point, so
      // an SMTP failure must never turn a resubmission request into a 500 (the
      // admin retry would then confusingly re-send the email).
      let sent = false;
      const learnerEmail = learnerRow?.email;
      const learnerName = learnerRow?.name;
      if (typeof learnerEmail === "string" && learnerEmail.trim()) {
        try {
          sent = await sendRejectEmail(
            learnerEmail.trim(),
            typeof learnerName === "string" ? learnerName : "",
            rejectReason,
          );
        } catch (emailError) {
          // Lesson state + ok response still stand; surface only in logs.
          console.error("review-booking: reject email failed", {
            bookingId: body.bookingId,
            error: emailError instanceof Error ? emailError.message : emailError,
          });
        }
      }

      const historyRecorded = await logDecision(client, {
        booking_id: body.bookingId,
        learner_id: (bookingRow.learner_id as string | null) ?? null,
        course_id: (bookingRow.course_id as string | null) ?? null,
        decision: "rejected",
        reason: rejectReason,
        decided_by: admin.email || admin.phone || null,
      });
      console.log("review-booking: reject (lessons kept tentative)", {
        bookingId: body.bookingId,
        flipped,
        sent,
      });

      return jsonResponse({
        ok: true,
        action: "reject",
        historyRecorded,
        flipped,
        booking: { id: body.bookingId },
        emailSent: sent,
        resubmissionRequested: true,
      });
    }

    const { data: tentativeLessons, error: tentativeError } = await client
      .from("Schedule").select("instructor_id, date, start_time, end_time")
      .eq("booking_id", body.bookingId).eq("status", "tentative");
    if (tentativeError) throw tentativeError;
    await assertInstructorLessonsAvailable(client, tentativeLessons ?? [],
      "One or more tentative lessons overlap instructor unavailability. Please arrange new times before approving. The payment is unchanged.");

    // Activate the enrollment BEFORE flipping any lesson to booked: a DB
    // safety trigger (phase0_schedule_guard -> phase0_require_payment) requires
    // the linked enrollment to already be active + full_paid/half_paid at the
    // exact moment a tentative lesson is approved, or the update is rejected.
    await activateFunnelEnrollment(
      client,
      bookingRow.learner_id as string | null,
      bookingRow.course_id as string | null,
    );

    // approve — tentative -> booked, atomically (the RPC also clears isTentative
    // and sets enabled=true).
    const { data: rpcResult, error: rpcError } = await client.rpc(
      "review_booking_slots",
      { p_booking_id: body.bookingId, p_action: "approve" },
    );
    if (rpcError) throw rpcError;

    const rpcOut = (rpcResult ?? {}) as {
      ok?: boolean;
      error?: string;
      message?: string;
      action?: string;
      flipped?: number;
      already_applied?: boolean;
    };

    if (!rpcOut.ok) {
      if (rpcOut.error === "not_found") {
        throw new BookingError(404, "booking_not_found", rpcOut.message ?? "Booking not found.");
      }
      if (rpcOut.error === "invalid_state") {
        throw new BookingError(409, "invalid_state", rpcOut.message ?? "This booking has no lessons awaiting review.");
      }
      throw new BookingError(409, "review_failed", rpcOut.message ?? "We couldn't update this booking right now.");
    }

    if (rpcOut.already_applied) {
      // Defensive: clearing is normally done by the learner's re-upload, but an
      // approved booking must never stay hidden by a stale marker. Best-effort.
      try {
        await setFunnelEnrollmentResubmission(client, bookingRow as {
          learner_id?: string | null;
          course_id?: string | null;
        }, {
          licence_resubmission_requested_at: null,
          licence_resubmission_reason: null,
        });
      } catch (clearError) {
        console.error("review-booking: approve clear resubmission failed", {
          bookingId: body.bookingId,
          error: clearError instanceof Error ? clearError.message : clearError,
        });
      }
      await completePendingNewRequests(client, bookingRow.learner_id as string | null);
      return jsonResponse({
        ok: true,
        alreadyApplied: true,
        action: rpcOut.action,
        flipped: 0,
        booking: { id: body.bookingId },
      });
    }

    // Defensive clear — same reasoning as the already_applied branch above.
    try {
      await setFunnelEnrollmentResubmission(client, bookingRow as {
        learner_id?: string | null;
        course_id?: string | null;
      }, {
        licence_resubmission_requested_at: null,
        licence_resubmission_reason: null,
      });
    } catch (clearError) {
      console.error("review-booking: approve clear resubmission failed", {
        bookingId: body.bookingId,
        error: clearError instanceof Error ? clearError.message : clearError,
      });
    }

    const historyRecorded = await logDecision(client, {
      booking_id: body.bookingId,
      learner_id: (bookingRow.learner_id as string | null) ?? null,
      course_id: (bookingRow.course_id as string | null) ?? null,
      decision: "approved",
      decided_by: admin.email || admin.phone || null,
    });
    await completePendingNewRequests(client, bookingRow.learner_id as string | null);
    await notifyScheduleConfirmed(client, body.bookingId, bookingRow.learner_id as string | null);

    console.log("review-booking:", {
      action,
      bookingId: body.bookingId,
      flipped: rpcOut.flipped,
    });

    return jsonResponse({
      ok: true,
      action: rpcOut.action,
      historyRecorded,
      flipped: rpcOut.flipped,
      booking: { id: body.bookingId },
      emailSent: false,
    });
  } catch (error) {
    return errorResponse(error);
  }
});