import { useEffect } from "react";
import { UserRound, MapPin } from "lucide-react";
import { trackFunnelEvent } from "../../utils/funnelTracking";

// UI-only restyle: same effects, values and onChange handlers.
import { isPlaceName } from "../../utils/locationLabel";

export default function CustomerDetails({ areaName, customer, onChange, locationName }) {
  // The customer-details form has been reached. Once per session per form: the
  // deterministic client_event_id absorbs a re-render, a back-navigation or a
  // StrictMode double-invoke.
  useEffect(() => {
    void trackFunnelEvent(
      "lead_capture_started",
      { form: "booking_flow", page_type: "review" },
      { target: "booking_flow" },
    );
  }, []);

  // Auto-fill address from map location when locationName is available
  useEffect(() => {
    if (locationName && !customer.address) {
      onChange({ address: locationName });
    }
  }, [locationName, customer.address, onChange]);

  const phoneInvalid = Boolean(customer.phone) && !/^\d{10}$/.test(customer.phone.replace(/\D/g, ""));

  return (
    <section className="lane-card">
      <div className="flex items-start gap-3">
        <span className="lane-roundel lane-roundel-lime">
          <UserRound className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="lane-eyebrow">Your details</p>
          <h2 className="lane-h2 mt-1">Your details</h2>
          <p className="lane-body mt-1">
            We use your phone number to reach you about lessons and tests.
          </p>
        </div>
      </div>

      <div className="mt-4 flex items-center gap-2 rounded-[14px] border border-lane-hairline bg-lane-inset px-4 py-3 text-[13px] text-lane-slate">
        <MapPin className="h-4 w-4 shrink-0 text-lane-warm" aria-hidden="true" />
        <span>
          <span className="font-bold text-lane-ink">Area:</span> {isPlaceName(areaName) ? areaName : (locationName && isPlaceName(locationName) ? locationName : "—")}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="block text-[13px] font-bold text-lane-ink">Full name *</span>
          <input
            type="text"
            autoComplete="name"
            value={customer.name}
            onChange={(e) => onChange({ name: e.target.value })}
            className="lane-input mt-1"
          />
        </label>

        <label className="block">
          <span className="block text-[13px] font-bold text-lane-ink">Phone number *</span>
          <input
            type="tel"
            inputMode="numeric"
            autoComplete="tel"
            value={customer.phone}
            onChange={(e) => onChange({ phone: e.target.value })}
            className={`lane-input mt-1 ${phoneInvalid ? "lane-input-error" : ""}`}
            aria-invalid={phoneInvalid}
          />
          {phoneInvalid ? (
            <span className="mt-1 block text-[12px] text-red-600">Enter a valid 10-digit number.</span>
          ) : null}
        </label>

        <label className="block">
          <span className="block text-[13px] font-bold text-lane-ink">Email *</span>
          <input
            type="email"
            autoComplete="email"
            value={customer.email}
            onChange={(e) => onChange({ email: e.target.value })}
            className="lane-input mt-1"
          />
        </label>
      </div>

      <label className="mt-4 block">
        <span className="block text-[13px] font-bold text-lane-ink">Pickup address (optional)</span>
        <textarea
          rows={2}
          value={customer.address}
          onChange={(e) => onChange({ address: e.target.value })}
          placeholder="E.g. 12, MG Road, near the park"
          className="mt-1 w-full rounded-[16px] border-[1.5px] border-transparent bg-lane-inset px-4 py-3 text-[15px] text-lane-ink outline-none transition placeholder:text-lane-warm focus:border-lane-green focus:bg-white"
        />
      </label>
    </section>
  );
}