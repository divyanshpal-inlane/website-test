import { useId } from "react";

export default function CheckoutEmailField({ value, onChange }) {
  const id = useId();

  return (
    <div className="space-y-2">
      <label htmlFor={`${id}-email`} className="block text-[13px] font-bold text-lane-ink">Email</label>
      <input
        id={`${id}-email`}
        type="email"
        autoComplete="email"
        maxLength={200}
        required
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={`${id}-email-note`}
        className="lane-input"
      />
      <p id={`${id}-email-note`} className="lane-meta">
        Please enter the correct email address. We’ll send all your booking communications there.
      </p>
    </div>
  );
}
