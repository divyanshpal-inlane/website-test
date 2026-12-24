// Exercise the real page handlers with isolated hooks/API doubles. No browser,
// credentials, network, or gateway calls; JSX is represented as element trees.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { beforeEach, test } from "node:test";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const mocks = {
  react: `export const useEffect=(fn,deps)=>globalThis.reviewWorld.effects.push({fn,deps}), useRef=()=>({current:false}), useState=(x)=>[x,v=>globalThis.reviewWorld.messages.push(v)];`,
  "react-router-dom": `export const Navigate='Navigate',useLocation=()=>({state:globalThis.reviewWorld.reviewEntry}),useNavigate=()=> (...args)=>globalThis.reviewWorld.navigation.push(args);`,
  "lucide-react": `export const ArrowLeft='ArrowLeft';`,
  BookingContext: `export const useBooking=()=>({...globalThis.reviewWorld, setForm:patch=>{Object.assign(globalThis.reviewWorld.form,patch);},setCustomer:()=>{},setBookingResult:r=>{const w=globalThis.reviewWorld;w.bookingResult=typeof r==='function'?r(w.bookingResult):r;}});`,
  useBookingConfig: `export const useBookingConfig=()=>({config:globalThis.reviewWorld.config,loading:false});`,
  useCreateBooking: `export const useCreateBooking=()=>({creating:false,resetKey:()=>{},create:async payload=>{globalThis.reviewWorld.creates++;globalThis.reviewWorld.lastCreate=payload;return globalThis.reviewWorld.created;}});`,
  useRazorpayCheckout: `export const useRazorpayCheckout=()=>({openCheckout:async options=>{globalThis.reviewWorld.checkouts.push(options);if(globalThis.reviewWorld.checkoutError)throw globalThis.reviewWorld.checkoutError;return {};}});`,
  useRtoQuote: `export const useRtoQuote=({initialQuote})=>{const w=globalThis.reviewWorld;return {quote:initialQuote?.quote ?? w.quote,loading:!initialQuote && w.quoteLoading,error:null};};`,
  bookingApi: `export const checkFunnelPurchase=async()=>{},extendBookingHold=async()=>({}),getBookingHoldStatus=async (...args)=>{const w=globalThis.reviewWorld;w.holdStatusCalls.push(args);return w.holdStatus;},confirmBooking=async()=>({success:true}),verifyRazorpayPayment=async()=>{},approveBookingPayment=async()=>{globalThis.reviewWorld.approvals++;return {};},sendBookingOnboardingEmail=async()=>{},getSoftHoldStatus=async()=>{},isSlotConflict=()=>false,isHoldExpired=()=>false,isHoldInvalid=()=>false;
    export const createRazorpayOrder=async (payload)=>{const w=globalThis.reviewWorld; w.orders++;w.lastOrder=payload;if(w.orderError)throw w.orderError;return w.order;};
    export const changeHeldBookingPaymentPlan=async (...args)=>{const w=globalThis.reviewWorld;w.planChanges.push(args);if(w.planError)throw w.planError;return w.savedPlan;};`,
  bookingRules: `export const getBookingRules=()=>({installmentModes:['full','first_half'],paymentMode:globalThis.reviewWorld.mode,contactOtpEnabled:globalThis.reviewWorld.contactOtpEnabled,paymentModuleEnabled:globalThis.reviewWorld.mode!=='test'});`,
  bookingSteps: `export const bookingStep2Label=()=>'';`,
  serviceSelection: `export const includesClasses=()=>true,buildQualification=()=>({}),needsLicenceFirst=()=>Boolean(globalThis.reviewWorld.licenceFirst),usesSlots=()=>globalThis.reviewWorld.direct;`,
  licenceJourney: `export const noLicenceReady=()=>Boolean(globalThis.reviewWorld.licenceFirst),twoWheelerAnswerFor=()=>null,heldCarLicenceLabel=()=>globalThis.reviewWorld.heldLicence;`,
  learnerPreferences: `export const toLearnerPayload=x=>x;`,
  journeyEvents: `export const trackBack=()=>{};`,
  locationLabel: `export const displayLocation=()=> 'Pickup';`,
  funnelTracking: `export const trackFunnelEvent=()=>{}; export const getFunnelSessionId=()=>"session";`,
};
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../../../src/pages/booking/ReviewPaymentPage.jsx", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "cjs", jsxFactory: "h",
  banner: { js: "const h=(type,props,...children)=>({type,props:props||{},children});" },
  plugins: [{ name: "isolated-page", setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      const key = args.path.split("/").pop();
      if (mocks[key]) return { path: key, namespace: "mock" };
      if (args.path.includes("components/booking/")) return { path: key, namespace: "component" };
    });
    build.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: mocks[args.path] }));
    build.onLoad({ filter: /.*/, namespace: "component" }, args => ({ contents: `export const LL_CODE='rto_4w_ll'; export default '${args.path}';` }));
  } }],
});
const output = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(output, output.exports);
const Page = output.exports.default;
function section(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "PaymentSection") return node.props;
  for (const child of node.children || []) { const found = section(child); if (found) return found; }
  return null;
}
function saved(total = 10500, mode = "first_half") {
  const first = mode === "full" ? total : Math.round(total * 100 / 2) / 100;
  return { bookingId: "booking", learnerId: "learner", courseId: "course", courseName: "Course",
    amounts: { base: total, addons: 0, discount: 0, total },
    installment: { mode, installment1: first, installment2: Math.round((total - first) * 100) / 100 }, heldSlots: [] };
}
beforeEach(() => {
  globalThis.reviewWorld = {
    form: { service: "CLASSES_ONLY", courseId: "course", installmentMode: "first_half", softHold: { holdGroup: "hold-test" }, customer: { name: "Test Learner", phone: "9999999999", email: "test@example.com", address: "Test pickup address" }, addonIds: [] },
    config: { courses: [{ id: "course", price: 10500 }], addons: [] },
    quote: { summary: { total: 10500 } }, created: saved(), bookingResult: null,
    order: { amount: 525000, orderId: "order_test", keyId: "rzp_test_example", currency: "INR" },
    mode: "gateway_test", direct: false, creates: 0, orders: 0, approvals: 0,
    messages: [], checkouts: [], navigation: [], planChanges: [], effects: [], holdStatusCalls: [],
  };
});

test("the updated hold opens with Hold my lessons ready without waiting for a second quote", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.quoteLoading = true;
  w.form.softHold.holdGroup = "new-hold";
  w.form.planPreview = { ok: true, lessons: [{ date: "2027-02-24", start_time: "09:00", end_time: "10:00" }] };
  w.reviewEntry = { holdGroup: "new-hold", reviewQuote: { quote: w.quote } };
  const payment = section(Page());
  assert.equal(payment.payLabel, "Hold my lessons");
  assert.equal(payment.disabled, false);
  assert.equal(w.creates, 0, "Review must not hold or charge automatically");
  await payment.onPay();
  assert.equal(w.lastCreate.softHoldGroup, "new-hold");
  assert.equal(w.lastCreate.slots[0].date, "2027-02-24");
  assert.equal(w.orders, 0, "holding lessons must not open checkout");
});

test("a price handed off for the old hold does not enable the new hold", () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.quoteLoading = true;
  w.reviewEntry = { holdGroup: "old-hold", reviewQuote: { quote: w.quote } };
  assert.equal(section(Page()).disabled, true);
});

test("checkout accepts a valid email without OTP when the required phone is verified", async () => {
  const w = globalThis.reviewWorld;
  w.contactOtpEnabled = true;
  w.form.contactVerifiedSession = "session";
  w.form.customer.email = "changed@example.com";
  assert.equal(section(Page()).disabled, false);
  await section(Page()).onPay();
  assert.equal(w.creates, 1);
});

test("checkout still requires a valid email address", async () => {
  const w = globalThis.reviewWorld;
  w.contactOtpEnabled = true;
  w.form.contactVerifiedSession = "session";
  for (const email of ["", "not-an-email"]) {
    w.form.customer.email = email;
    await section(Page()).onPay();
    assert.equal(w.creates, 0);
  }
});

test("a changed price pauses checkout, then a second click charges the saved amount", async () => {
  const w = globalThis.reviewWorld;
  w.created = saved(11000);
  w.order.amount = 550000;
  await section(Page()).onPay();
  assert.equal(w.orders, 0);
  assert.equal(w.checkouts.length, 0);
  assert.equal(w.creates, 1);
  assert.ok(w.messages.some(m => typeof m === "string" && m.includes("price or payment plan has changed")));
  const next = section(Page());
  assert.equal(next.totalAmount, 11000);
  assert.equal(next.amounts.payNow, 5500);
  assert.equal(next.summary.props.quote.summary.total, 11000);
  await next.onPay();
  assert.equal(w.creates, 1);
  assert.equal(w.checkouts[0].amount, 5500);
  assert.equal(w.navigation[0][1].state.summary.paidToday, 5500);
});

test("reload/retry ignores a newer quote and uses the original booking installments", async () => {
  const w = globalThis.reviewWorld;
  w.bookingResult = { booking: saved(10501), customer: w.form.customer };
  w.quote.summary.total = 12000;
  w.order.amount = 525050;
  const current = section(Page());
  assert.equal(current.totalAmount, 10501);
  assert.equal(current.amounts.payNow, 5250.5);
  await current.onPay();
  assert.equal(w.creates, 0);
  assert.equal(w.checkouts[0].amount, 5250.5);
});

test("mismatched gateway amount never opens checkout", async () => {
  const w = globalThis.reviewWorld;
  w.order.amount = 600000;
  await section(Page()).onPay();
  assert.equal(w.checkouts.length, 0);
  assert.ok(w.messages.some(m => m?.message?.includes("checkout amount doesn't match")));
});

test("no payment can start before the service quote is ready", async () => {
  const w = globalThis.reviewWorld;
  w.quote = null;
  w.quoteLoading = true;
  const current = section(Page());
  assert.equal(current.disabled, true);
  await current.onPay();
  assert.equal(w.creates, 0);
  assert.equal(w.orders, 0);
});

test("direct reservation refreshes the price before the separate payment step", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.created = saved(9000);
  await section(Page()).onPay();
  assert.equal(w.orders, 0);
  assert.equal(section(Page()).totalAmount, 9000);
  assert.equal(section(Page()).summary.props.quote.summary.total, 9000);
});

test("a changed price also pauses simulated test payments", async () => {
  const w = globalThis.reviewWorld;
  w.mode = "test";
  w.created = saved(9000);
  await section(Page()).onPay();
  assert.equal(w.approvals, 0);
  await section(Page()).onPay();
  assert.equal(w.approvals, 1);
  assert.equal(w.navigation[0][1].state.summary.paidToday, 4500);
});

test("licence-first course offers 50/50 and opens Razorpay for exactly half the course and licence quote", async () => {
  const w = globalThis.reviewWorld;
  w.licenceFirst = true;
  Object.assign(w.form, { service: "CLASSES_AND_RTO", serviceable: true, licences: { "4W": { status: "none" } } });
  w.quote.summary.total = 14000;
  w.created = { ...saved(14000), amounts: { base: 10000, addons: 4000, discount: 0, total: 14000 } };
  w.order.amount = 700000;
  const payment = section(Page());
  assert.deepEqual(payment.modes, ["full", "first_half"]);
  await payment.onPay();
  assert.equal(w.lastCreate.installmentMode, "first_half");
  assert.equal(w.checkouts[0].amount, 7000);
  assert.equal(w.navigation[0][1].state.summary.paidToday, 7000);
  assert.equal(w.navigation[0][1].state.summary.dueLater, 7000);
});

test("neither licence-first option can open regular checkout for an uncovered pickup", () => {
  const w = globalThis.reviewWorld;
  w.licenceFirst = true;
  Object.assign(w.form, { service: "CLASSES_AND_RTO", serviceable: false, inActivationZone: true, licences: { "4W": { status: "none" } } });
  for (const code of ["rto_4w_ll_dl", "rto_4w_ll"]) {
    w.form.rtoSelected = [code];
    const page = Page();
    assert.equal(page.type, "Navigate");
    assert.equal(page.props.to, "/book/schedule");
    assert.equal(section(page), null);
  }
  w.form.serviceable = true;
  assert.ok(section(Page()), "a covered LL-only pickup still uses normal checkout");
  assert.equal(w.creates, 0);
  assert.equal(w.orders, 0);
});

test("RTO-only full payment uses the saved total and has no remaining balance", async () => {
  const w = globalThis.reviewWorld;
  w.form.installmentMode = "full";
  w.form.service = "RTO_ONLY";
  w.quote.summary.total = 1500;
  w.created = { ...saved(1500, "full"), courseId: null,
    amounts: { base: 0, addons: 1500, discount: 0, total: 1500 } };
  w.order.amount = 150000;
  const payment = section(Page());
  assert.deepEqual(payment.modes, ["full"]);
  await payment.onPay();
  assert.equal(w.checkouts[0].amount, 1500);
  assert.equal(w.navigation[0][1].state.summary.paidToday, 1500);
  assert.equal(w.navigation[0][1].state.summary.dueLater, 0);
});

test("paid confirmation retries use the saved price without creating an order", async () => {
  const w = globalThis.reviewWorld;
  w.bookingResult = { booking: saved(), customer: w.form.customer, status: "paid" };
  w.quote.summary.total = 15000;
  await section(Page()).onPay();
  assert.equal(w.orders, 0);
  assert.equal(w.checkouts.length, 0);
  assert.equal(w.navigation[0][1].state.summary.paidToday, 5250);
});

test("a held booking can switch both ways after returning to review, without releasing slots or creating another booking", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.form.installmentMode = "full";
  const heldSlots = [{ lesson: 1, date: "2027-01-01", start_time: "17:00", end_time: "18:00" }];
  w.created = { ...saved(7000, "full"), heldSlots };
  await section(Page()).onPay();
  assert.equal(w.form.softHold, null);
  assert.equal(section(Page()).installmentLocked, false);

  w.savedPlan = { installment: saved(7000).installment, locked: false };
  await section(Page()).onInstallmentChange("first_half");
  assert.equal(section(Page()).amounts.payNow, 3500);
  assert.equal(section(Page()).amounts.dueLater, 3500);
  w.savedPlan = { installment: saved(7000, "full").installment, locked: false };
  await section(Page()).onInstallmentChange("full");
  assert.equal(section(Page()).amounts.payNow, 7000);
  assert.deepEqual(w.planChanges, [["booking", "first_half"], ["booking", "full"]]);
  assert.equal(w.bookingResult.booking.heldSlots, heldSlots);
  assert.equal(w.creates, 1);
  w.order.amount = 700000;
  await section(Page()).onPay();
  assert.equal(w.lastOrder.installmentMode, "full");
  assert.equal(w.checkouts[0].amount, 7000);
});

test("a legacy hold response or invalid split cannot overwrite the last confirmed price", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.form.installmentMode = "full";
  w.bookingResult = { booking: saved(7000, "full"), customer: w.form.customer, status: "awaiting_payment" };
  const original = w.bookingResult;
  for (const response of [
    { held: true, expiresAt: "2027-01-01T00:00:00Z", extended: true },
    { installment: { mode: "first_half", installment1: 0, installment2: 7000 }, locked: false },
  ]) {
    w.savedPlan = response;
    assert.equal(await section(Page()).onInstallmentChange("first_half"), false);
    assert.equal(w.bookingResult, original);
    assert.equal(w.form.installmentMode, "full");
    assert.equal(section(Page()).amounts.payNow, 7000);
    assert.ok(w.messages.some(m => m?.message?.includes("couldn't confirm the new payment option")));
  }
  assert.equal(w.orders, 0);
});

test("reopening review recovers a missing installment from the live hold without rebuilding the booking", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  const booking = saved(7000);
  const { installment, ...missingInstallment } = booking;
  w.bookingResult = { booking: missingInstallment, customer: w.form.customer, status: "awaiting_payment" };
  w.holdStatus = { held: true, paymentPlan: { installment, locked: false } };
  const beforeRecovery = section(Page());
  assert.equal(beforeRecovery.disabled, true);
  assert.equal(beforeRecovery.amounts, null);
  const holdEffect = w.effects.find(({deps}) => deps?.[0] === booking.bookingId && deps[1] === true);
  assert.ok(holdEffect);
  const stop = holdEffect.fn();
  await Promise.resolve();
  stop();
  assert.deepEqual(w.holdStatusCalls, [[booking.bookingId, { includePaymentPlan: true }]]);
  assert.equal(section(Page()).amounts.payNow, 3500);
  assert.equal(w.bookingResult.booking.heldSlots, booking.heldSlots);
  assert.equal(w.creates, 0);
  assert.equal(w.orders, 0);
});

test("a temporary server lock preserves the saved amount without disabling later switch attempts", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.bookingResult = { booking: saved(7000, "full"), customer: w.form.customer, status: "awaiting_payment" };
  w.savedPlan = { installment: saved(7000, "full").installment, locked: true };
  assert.equal(await section(Page()).onInstallmentChange("first_half"), false);
  assert.equal(section(Page()).installmentLocked, false);
  assert.equal(section(Page()).amounts.payNow, 7000);
  w.savedPlan = { installment: saved(7000, "first_half").installment, locked: false };
  assert.equal(await section(Page()).onInstallmentChange("first_half"), true);
  assert.equal(section(Page()).amounts.payNow, 3500);
  assert.equal(w.creates, 0);
});

test("another tab changing the amount requires a fresh pay click", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.bookingResult = { booking: saved(7000, "full"), customer: w.form.customer, status: "awaiting_payment" };
  w.orderError = Object.assign(new Error("Review the updated amount"), {
    code: "payment_plan_changed", details: { installment: saved(7000).installment, locked: false },
  });
  await section(Page()).onPay();
  assert.equal(w.checkouts.length, 0);
  assert.equal(section(Page()).amounts.payNow, 3500);
  w.orderError = null;
  w.order.amount = 350000;
  await section(Page()).onPay();
  assert.equal(w.lastOrder.installmentMode, "first_half");
  assert.equal(w.checkouts[0].amount, 3500);
});

test("closing checkout keeps the booking and lets the customer switch to 50%, then pay the new amount", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.created = saved(10500, "full");
  w.form.installmentMode = "full";
  w.order.amount = 1050000;
  await section(Page()).onPay(); // reserve the existing held plan
  assert.equal(w.creates, 1);
  assert.equal(w.form.softHold, null);
  w.checkoutError = Object.assign(new Error("Payment window was closed."), { code: "payment_cancelled" });
  await section(Page()).onPay();
  const retry = section(Page());
  assert.equal(retry.installmentLocked, false, "an opened but unpaid checkout must not lock the plan");
  // the server replaced the unpaid order and saved the 50% split
  w.savedPlan = { installment: saved(10500, "first_half").installment, locked: false };
  await retry.onInstallmentChange("first_half");
  assert.equal(w.bookingResult.status, "awaiting_payment");
  assert.equal(w.form.installmentMode, "first_half");
  assert.equal(section(Page()).amounts.payNow, 5250);
  assert.equal(w.creates, 1, "same booking, no second booking/enrollment");
  w.checkoutError = null;
  w.order.amount = 525000;
  await section(Page()).onPay();
  assert.equal(w.lastOrder.installmentMode, "first_half");
  assert.equal(w.checkouts.at(-1).amount, 5250);
  assert.equal(w.navigation.at(-1)[0], "/book/success");
});

test("closing a ₹3500 checkout allows a retry and then a switch to ₹7000 for the same held booking", async () => {
  const w = globalThis.reviewWorld;
  const booking = saved(7000, "first_half");
  booking.heldSlots = [{ lesson: 1, date: "2027-01-04", start_time: "09:00", end_time: "10:00" }];
  // The original schedule is on the saved booking, even if the returning form is on a licence-first branch.
  w.direct = false;
  w.bookingResult = { booking, customer: w.form.customer, status: "awaiting_payment", paymentPlanLocked: true };
  w.checkoutError = Object.assign(new Error("Closed"), { code: "payment_cancelled" });
  w.order.amount = 350000;

  await section(Page()).onPay();
  assert.equal(section(Page()).installmentLocked, false);
  await section(Page()).onPay();
  assert.deepEqual(w.checkouts.map(({ amount }) => amount), [3500, 3500]);

  // An older tab may have saved this flag after a temporary server-side lock.
  w.bookingResult.paymentPlanLocked = true;
  w.savedPlan = { installment: saved(7000, "full").installment, locked: false };
  assert.equal(await section(Page()).onInstallmentChange("full"), true);
  assert.deepEqual(w.planChanges, [[booking.bookingId, "full"]]);
  assert.equal(w.bookingResult.booking.heldSlots, booking.heldSlots);
  w.order.amount = 700000;
  await section(Page()).onPay();
  assert.equal(w.checkouts.at(-1).amount, 7000);
  assert.equal(w.lastOrder.bookingId, booking.bookingId);
  assert.equal(w.creates, 0);
});

test("closing checkout and retrying the same plan keeps the booking", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.created = saved(10500, "full");
  w.form.installmentMode = "full";
  w.order.amount = 1050000;
  await section(Page()).onPay();
  w.checkoutError = Object.assign(new Error("Payment window was closed."), { code: "payment_cancelled" });
  await section(Page()).onPay();
  w.checkoutError = null;
  await section(Page()).onPay();
  assert.equal(w.creates, 1, "retry must not create a second booking/enrollment");
  assert.equal(w.checkouts.at(-1).amount, 10500);
  assert.equal(w.navigation.at(-1)[0], "/book/success");
});

test("50% remains selectable before reservation and becomes the saved payable amount", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.form.installmentMode = "full";
  assert.equal(section(Page()).installmentLocked, false);
  section(Page()).onInstallmentChange("first_half");
  assert.equal(w.form.installmentMode, "first_half");
  await section(Page()).onPay();
  assert.equal(w.lastCreate.installmentMode, "first_half");
  assert.equal(w.lastCreate.softHoldGroup, "hold-test");
  assert.equal(section(Page()).amounts.payNow, 5250);
});

test("stale plan without booking or soft hold returns to scheduling without an API write", async () => {
  const w = globalThis.reviewWorld;
  w.direct = true;
  w.form.softHold = null;
  w.form.planPreview = { ok: true, lessons: [{ date: "2027-01-01", start_time: "17:00", end_time: "18:00" }] };
  await section(Page()).onPay();
  assert.equal(w.creates, 0);
  assert.equal(w.orders, 0);
  assert.equal(w.form.planPreview, null);
  assert.equal(w.navigation[0][0], "/book/schedule");
});

test("non-scheduled saved bookings also survive installment-change attempts", () => {
  const w = globalThis.reviewWorld;
  w.bookingResult = { booking: saved(1500, "full"), customer: w.form.customer, status: "order_created" };
  const original = w.bookingResult;
  section(Page()).onInstallmentChange("first_half");
  assert.equal(w.bookingResult, original);
  assert.equal(section(Page()).amounts.payNow, 1500);
});

test("payment options are disabled for a saved booking while payment retry stays enabled", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../../../src/components/booking/PaymentSection.jsx", import.meta.url))],
    bundle: true, write: false, platform: "node", format: "cjs", jsxFactory: "h", jsxFragment: "Fragment",
    banner: { js: "const Fragment='Fragment'; const h=(type,props,...children)=>({type,props:props||{},children});" },
    plugins: [{ name: "isolated-payment-section", setup(build) {
      const stubs = {
        react: "export const useId=()=> 'consent'; export const useState=(initial)=>initial === null ? [globalThis.testConfirmedLicence ?? null, value => { globalThis.testConfirmedLicence = value; }] : typeof initial === 'object' ? [globalThis.testLegalConsent ?? { terms: true, privacy: true },()=>{}] : [true,()=>{}];",
        "lucide-react": "export const Check='Check',Loader2='Loader2',Lock='Lock';",
        "react-router-dom": "export const Link='Link';",
        bookingApi: "export const formatINR=x=>'₹'+x;",
        funnelTracking: "export const trackFunnelEvent=()=>{};",
        BookingErrorNotice: "export default 'ErrorNotice';",
      };
      build.onResolve({ filter: /.*/ }, args => {
        const key = args.path.split('/').pop();
        if (stubs[key]) return { path: key, namespace: 'stub' };
      });
      build.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path] }));
    } }],
  });
  const module = { exports: {} };
  new Function('module', 'exports', result.outputFiles[0].text)(module, module.exports);
  const findButtons = node => Array.isArray(node) ? node.flatMap(findButtons)
    : node && typeof node === 'object' ? [...(node.type === 'button' ? [node.props] : []), ...findButtons(node.children || [])] : [];
  const props = { totalAmount: 10000, installmentMode: 'full', modes: ['full','first_half'], onInstallmentChange:()=>{}, onPay:()=>{} };
  const buttons = findButtons(module.exports.default({ ...props, installmentLocked: true }));
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, true);
  assert.equal(Boolean(buttons[2].disabled), false, 'saved plan remains payable');
  const unlocked = findButtons(module.exports.default({ ...props, installmentLocked: false }));
  assert.equal(Boolean(unlocked[0].disabled), false);
  assert.equal(Boolean(unlocked[1].disabled), false);
  const unavailable = module.exports.default({ ...props, totalAmount: 0, amounts: null });
  const text = (node) => Array.isArray(node) ? node.map(text).join("")
    : typeof node === "string" ? node : node && typeof node === "object" ? text(node.children || []) : "";
  assert.doesNotMatch(text(unavailable), /₹0/);
  assert.equal(findButtons(unavailable)[2].disabled, true);

  try {
    for (const consent of [{ terms: true, privacy: false }, { terms: false, privacy: true }]) {
      globalThis.testLegalConsent = consent;
      assert.equal(findButtons(module.exports.default(props))[2].disabled, true);
    }
  } finally {
    delete globalThis.testLegalConsent;
  }

  const findConfirmation = node => Array.isArray(node) ? node.map(findConfirmation).find(Boolean)
    : node && typeof node === 'object' ? (node.props?.['data-testid'] === 'licence-validity-confirmation' ? node.props : findConfirmation(node.children || [])) : null;
  try {
    for (const heldLicence of ['learner’s licence', 'driving licence']) {
      globalThis.testConfirmedLicence = null;
      const render = () => module.exports.default({ ...props, heldLicence });
      const unchecked = render();
      assert.match(text(unchecked), /will stay valid from my first lesson through my last/);
      assert.equal(findButtons(unchecked)[2].disabled, true);
      assert.equal(findConfirmation(unchecked).checked, false);
      findConfirmation(unchecked).onChange({ target: { checked: true } });
      assert.equal(findButtons(render())[2].disabled, false);
      findConfirmation(render()).onChange({ target: { checked: false } });
      assert.equal(findButtons(render())[2].disabled, true);
    }
    assert.equal(findConfirmation(module.exports.default(props)), undefined);
  } finally {
    delete globalThis.testConfirmedLicence;
  }
});
