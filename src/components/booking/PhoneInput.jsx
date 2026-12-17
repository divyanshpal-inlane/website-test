import { forwardRef } from "react";
import { sanitizePhoneInput } from "../../utils/entryValidation";

/**
 * Indian mobile-number box: "+91" is fixed beside it, only the 10 digits are typed, and the box never holds more than 10.
 * `onChange` receives the clean digits (not an event). All other props go to the <input>.
 */
export default forwardRef(function PhoneInput({ value, onChange, className = "", readOnly = false, ...rest }, ref) {
  return (
    <div className="relative mt-1">
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-[15px] font-semibold text-lane-ink">+91</span>
      <input
        {...rest}
        ref={ref}
        type="tel"
        inputMode="numeric"
        autoComplete="tel-national"
        pattern="[0-9]{10}"
        placeholder="10-digit mobile number"
        readOnly={readOnly}
        value={sanitizePhoneInput(value)}
        onChange={(e) => onChange(sanitizePhoneInput(e.target.value))}
        className={`${className} !mt-0 !pl-12`}
      />
    </div>
  );
});
