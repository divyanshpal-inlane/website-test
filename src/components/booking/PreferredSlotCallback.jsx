import { PhoneCall } from "lucide-react";
import CallbackRequestButton from "./CallbackRequestButton";

export default function PreferredSlotCallback() {
  return (
    <div data-testid="slot-callback">
      <CallbackRequestButton origin="schedule" label="Times don't work? We'll call you" testId="slot-callback-button"
        icon={<PhoneCall className="h-4 w-4 shrink-0" aria-hidden="true" />}
        className="inline-flex items-center gap-2 rounded-full px-1 py-1 text-left text-[14px] font-bold text-lane-ink underline underline-offset-4 transition hover:text-lane-green" />
    </div>
  );
}
