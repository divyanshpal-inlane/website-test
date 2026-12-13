type Env = (name: string) => string;

/** Funnel test checkout must not replace or use the hosted app's live credentials. */
export function funnelRazorpayEnv(env: Env, mode: string): Env {
  if (mode !== "gateway_test") return env;
  const scopedKey = env("FUNNEL_RAZORPAY_TEST_KEY_ID");
  const scopedSecret = env("FUNNEL_RAZORPAY_TEST_KEY_SECRET");
  const useScoped = Boolean(scopedKey || scopedSecret);
  // Compatible with environments that already provide a shared test pair, never a live pair.
  const sharedKey = !useScoped ? env("RAZORPAY_KEY_ID") : "";
  const key = useScoped ? scopedKey : sharedKey.startsWith("rzp_test_") ? sharedKey : "";
  const secret = useScoped ? scopedSecret : key ? env("RAZORPAY_KEY_SECRET") : "";
  return (name) => name === "RAZORPAY_KEY_ID" ? key : name === "RAZORPAY_KEY_SECRET" ? secret : env(name);
}
