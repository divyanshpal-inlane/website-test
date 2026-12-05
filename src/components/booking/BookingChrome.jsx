import { useEffect } from "react";
import TalkToExpertButton from "./TalkToExpertButton";
import { trackExit } from "../../utils/journeyEvents";

/**
 * What every booking screen shares besides its own content: the floating "Talk to an expert" button, and the report
 * of the customer leaving the journey (`journey_exited`, sent when the tab is closed or navigated away on a booking step).
 * Mounted once, by the /book layout.
 */
export default function BookingChrome() {
  useEffect(() => {
    const onHide = () => {
      void trackExit();
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);
  return <TalkToExpertButton />;
}
