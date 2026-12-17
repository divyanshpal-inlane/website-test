import { createContext, useContext, useEffect, useMemo, useState } from "react";

const STORAGE_KEY = "lane_booking_v2";

const initialForm = {
  areaId: null,
  areaName: null,
  latitude: null,
  longitude: null,
  locationName: null,
  placeName: null,
  serviceable: false,
  // Inside the activation (white) zone but no instructor covers the point yet, and the server's DP offer for it.
  inActivationZone: false,
  // The funnel session whose visitor gave name + phone at the start (the entry gate is shown until it matches).
  entrySession: null,
  // Service selection (page 1): what the customer needs and the licence they hold, per vehicle.
  service: "CLASSES_ONLY", // always classes now (the service picker was removed); the 4W licence answer drives the flow
  vehicles: ["4W"],
  licences: {}, // { "4W": { status: "none" | "ll" | "dl", state: "KA" }, "2W": {...} }
  rtoSelected: [], // optional RTO service codes the customer ticked (mandatory ones come from the server)
  // The learner's own scheduling preferences (start date, comfortable windows, two-hour days): the plan is built from these.
  learnerPrefs: null,
  dpOffer: null,
  // The down-payment request being paid on the final page (/book/down-payment).
  dpShortageId: null,
  // Sales callback (2W licence from another state): the request has been noted, and when the visitor would like the call.
  callbackNoted: false,
  callbackTime: null,
  callbackNeedsTime: false,
  // No 4W licence + classes: the customer says they will arrange their own Learner's Licence (the other way is an RTO service).
  arrangesOwnLL: false,
  // "Do you have a 2W LL/DL?" / "same state?" (kept apart from the 4W licence answer).
  twoWheeler: { has: null, sameState: null },
  caseType: "course_rto",
  courseId: null,
  course: null,
  courseName: null,
  coursePrice: null,
  addonIds: [],
  femalePreference: false,
  has_a_DL: null,
  twoWheelerLicenseState: null,
  kaLicence: null,
  startDate: null,
  // Ranked daily time preferences, e.g. ["07:00", "18:00", "19:00"]. Tried
  // in order on every course day starting at startDate.
  preferredSlots: [],
  planPreview: null,
  softHold: null,
  selectedSlots: [],
  customer: {
    name: "",
    email: "",
    phone: "",
    city: "",
    address: "",
    lat: null,
    lng: null,
  },
  installmentMode: null,
};

function loadState() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return { form: { ...initialForm, customer: { ...initialForm.customer } }, bookingResult: null };
    const parsed = JSON.parse(raw);
    return {
      form: { ...initialForm, ...parsed.form, customer: { ...initialForm.customer, ...(parsed.form?.customer || {}) } },
      bookingResult: parsed.bookingResult || null,
    };
  } catch (_) {
    return { form: { ...initialForm, customer: { ...initialForm.customer } }, bookingResult: null };
  }
}

const BookingContext = createContext(null);

export function BookingProvider({ children }) {
  const [{ form, bookingResult }, setState] = useState(loadState);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ form, bookingResult }));
    } catch (_) {
      // storage may be unavailable (private mode) — state still works in-memory
    }
  }, [form, bookingResult]);

  const setForm = (patch) => {
    setState((prev) => ({ ...prev, form: { ...prev.form, ...patch } }));
  };

  const setCustomer = (patch) => {
    setState((prev) => ({
      ...prev,
      form: { ...prev.form, customer: { ...prev.form.customer, ...patch } },
    }));
  };

  const reset = () => {
    setState({ form: { ...initialForm, customer: { ...initialForm.customer } }, bookingResult: null });
  };

  const value = useMemo(
    () => ({ form, bookingResult, setForm, setCustomer, setBookingResult: (next) => setState((prev) => ({
      ...prev,
      bookingResult: typeof next === "function" ? next(prev.bookingResult) : next,
    })), reset }),
    [form, bookingResult],
  );

  return <BookingContext.Provider value={value}>{children}</BookingContext.Provider>;
}

export function useBooking() {
  const ctx = useContext(BookingContext);
  if (!ctx) throw new Error("useBooking must be used within a BookingProvider");
  return ctx;
}