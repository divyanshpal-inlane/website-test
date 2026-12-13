// Razorpay checkout prefill shared by the DP handlers (dpHandler for the live
// `priority-hold` function and the older priorityHoldHandler).
//
// Two things go wrong without it:
//   * a shortage/hold record saved before the contact columns existed has no
//     name or phone, so the checkout opens with an empty mobile field;
//   * Razorpay silently drops a number it cannot parse (a stored space, a
//     country code without "+") and then asks for the mobile again.
// The captured lead is the fallback, and the number is sent as +91XXXXXXXXXX.

// deno-lint-ignore no-explicit-any
type Db = any;

export interface PrefillContact {
  contact_name?: string | null;
  contact_email?: string | null;
  phone_normalized?: string | null;
  lead_id?: string | null;
}

export async function checkoutPrefill(
  client: Db,
  contact: PrefillContact,
): Promise<{ name: string; email: string; phone: string }> {
  let name = contact.contact_name ?? null;
  let email = contact.contact_email ?? null;
  let phone = contact.phone_normalized ?? null;

  if ((!name || !phone) && contact.lead_id) {
    try {
      const { data } = await client
        .from("funnel_leads")
        .select("name, email, phone_normalized")
        .eq("id", contact.lead_id)
        .maybeSingle();
      name = name || data?.name || null;
      email = email || data?.email || null;
      phone = phone || data?.phone_normalized || null;
    } catch {
      // Prefill is best-effort; the payment itself never depends on it.
    }
  }

  const digits = String(phone ?? "").replace(/\D/g, "");
  return {
    name: name ?? "",
    email: email ?? "",
    phone:
      digits.length >= 10 ? `+91${digits.slice(-10)}` : String(phone ?? "").trim(),
  };
}
