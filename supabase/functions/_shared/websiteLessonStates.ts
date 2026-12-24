// The life of a Website lesson as Ops must see it. Every screen that lists lessons (Sales Dashboard, Instructor Management,
// Schedule Management, Payment Tracker) has to show each state below; if a state is added or renamed here, the Webapp overlay
// function get_active_website_slot_holds and docs/ops-visibility-contract.md must change in the same release.
//
// Website lessons are written to Supabase "Schedule" only. The Supabase -> RDS sync skips hold-like rows ('hold', 'tentative'),
// and Ops screens read RDS when use_go_instructor is on, so Supabase-only states are shown through that overlay function.
export const WEBSITE_LESSON_STATES = {
  // "Hold my lessons" was clicked; the customer is paying (about ten minutes).
  pending_payment: { ops: "Website tentative hold", overlay: "hold", visibleWithoutOverlay: false },
  // Paid; waiting for Ops to approve or reject the booking.
  tentative: { ops: "Tentative", overlay: "booking", visibleWithoutOverlay: false },
  // Approved: a normal class, synced to RDS like any other.
  booked: { ops: "Booked", overlay: null, visibleWithoutOverlay: true },
  // Rejected / released / expired: not shown, never blocks a slot.
  cancelled: { ops: null, overlay: null, visibleWithoutOverlay: true },
  rejected: { ops: null, overlay: null, visibleWithoutOverlay: true },
  // After approval the lesson follows the normal class life.
  completed: { ops: "Done", overlay: null, visibleWithoutOverlay: true },
  paused: { ops: "Paused", overlay: null, visibleWithoutOverlay: true },
  unassigned: { ops: "Unassigned", overlay: null, visibleWithoutOverlay: true },
  missed: { ops: "Missed", overlay: null, visibleWithoutOverlay: true },
} as const;

export type WebsiteLessonStatus = keyof typeof WEBSITE_LESSON_STATES;

/** States that exist only in Supabase and therefore need the Ops overlay. */
export const OVERLAY_STATES = (Object.keys(WEBSITE_LESSON_STATES) as WebsiteLessonStatus[])
  .filter((state) => WEBSITE_LESSON_STATES[state].overlay !== null);

export const isKnownWebsiteLessonStatus = (status: unknown): status is WebsiteLessonStatus =>
  typeof status === "string" && status in WEBSITE_LESSON_STATES;
