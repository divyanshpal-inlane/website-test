// "One instructor per customer per course": has this customer already got a real instructor
// assignment for the course?
//
// The customer is identified the way the booking itself identifies them: the funnel lead's phone
// (last 10 digits) against `Learner.phone` (all stored variants). An assignment is any lesson of the
// course that is not removed, not finished and not an unpaid hold:
//   cancelled / rejected / missed -> not an assignment
//   completed                     -> finished; buying the course again is allowed with any instructor
//   pending_payment               -> an unpaid hold; the customer is simply trying again
// Everything else (tentative = paid and awaiting Ops, booked, started, paused ...) is.
//
// This is the SAME rule as the database guard in `reserve_booking_slots` (migration 20261129150000), which is
// what actually guarantees one instructor under concurrency (it also serialises per learner and course).
// This read-only check only gives the customer an early, clear answer while they are still choosing times.
// There is no separate assignments table: the booking flow's own rows are the source of truth.

import { phoneVariants } from "./webRecords.ts";

export const NOT_AN_ASSIGNMENT_STATUSES = ["cancelled", "rejected", "missed", "completed", "pending_payment"] as const;

export function notAnAssignmentFilter(): string {
  return `(${NOT_AN_ASSIGNMENT_STATUSES.join(",")})`;
}

/** The assigned instructor for (lead, course), or null. Fails OPEN (null) only when the lead is unknown. */
export async function findAssignedInstructor(
  // deno-lint-ignore no-explicit-any
  client: any,
  leadId: string,
  courseId: string,
): Promise<string | null> {
  const { data: lead, error: leadError } = await client
    .from("funnel_leads")
    .select("phone_normalized")
    .eq("id", leadId)
    .maybeSingle();
  if (leadError) throw leadError;
  const phone10 = (lead as { phone_normalized?: string | null } | null)?.phone_normalized;
  if (!phone10 || !/^\d{10}$/.test(phone10)) return null;

  const { data: learners, error: learnerError } = await client
    .from("Learner")
    .select("id")
    .in("phone", phoneVariants(phone10))
    .limit(20);
  if (learnerError) throw learnerError;
  const learnerIds = ((learners ?? []) as Array<{ id: string }>).map((l) => String(l.id));
  if (learnerIds.length === 0) return null;

  const { data: rows, error } = await client
    .from("Schedule")
    .select("instructor_id")
    .in("learner_id", learnerIds)
    .eq("course_id", courseId)
    .not("status", "in", notAnAssignmentFilter())
    .limit(1);
  if (error) throw error;
  const first = ((rows ?? []) as Array<{ instructor_id?: string | null }>)[0];
  return first?.instructor_id ? String(first.instructor_id) : null;
}
