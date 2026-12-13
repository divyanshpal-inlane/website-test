import { useLocation } from "react-router-dom";
import { Headphones } from "lucide-react";
import { TALK_TO_EXPERT_ENABLED } from "../../config/journey";
import CallbackRequestButton from "./CallbackRequestButton";

export default function TalkToExpertButton() {
  const { pathname } = useLocation();
  if (!TALK_TO_EXPERT_ENABLED || ["/book/success", "/book/callback-thanks", "/book/down-payment/thank-you"].includes(pathname)) return null;

  return (
    <CallbackRequestButton origin="expert" label="Talk to an expert" testId="talk-to-expert"
      icon={<Headphones className="h-4 w-4" aria-hidden="true" />}
      className="fixed bottom-[5.5rem] right-4 z-[1100] inline-flex h-11 items-center gap-2 rounded-full border-[1.5px] border-lane-ink bg-lane-lime px-4 text-[13px] font-extrabold text-lane-ink shadow-sticker max-sm:[html[data-bottom-bar=hidden]_&]:bottom-4 sm:bottom-6 sm:right-6" />
  );
}
