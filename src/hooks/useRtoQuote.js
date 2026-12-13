import { useEffect, useRef, useState } from "react";
import { getRtoQuote } from "../services/bookingApi";
import { qualificationKey } from "../utils/serviceSelection";
import { decorateQuote } from "../utils/courseDisplay";

/**
 * The server's answer for the current answers and ticks: which RTO services apply, which are mandatory, the line items
 * and the total. Re-asked (after a short pause) whenever the answers, the ticks or the course change; the previous quote
 * stays on screen while the next one loads so the page does not flicker. Nothing is asked until the answers are complete.
 */
export function useRtoQuote({ qualification, selected, courseId }) {
  const [quote, setQuote] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  const key = `${qualificationKey(qualification)}|${[...(selected || [])].sort().join(",")}|${courseId || ""}`;

  useEffect(() => {
    if (!qualification) {
      setQuote(null);
      setError(null);
      setLoading(false);
      return undefined;
    }
    const mine = ++seq.current;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const q = await getRtoQuote({ qualification, selected, courseId });
        if (seq.current === mine) {
          setQuote(decorateQuote(q));
          setError(null);
        }
      } catch (e) {
        if (seq.current === mine) setError(e);
      } finally {
        if (seq.current === mine) setLoading(false);
      }
    }, 200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const retry = () => {
    seq.current += 0;
    setError(null);
    if (qualification) {
      setLoading(true);
      getRtoQuote({ qualification, selected, courseId })
        .then((q) => setQuote(decorateQuote(q)))
        .catch((e) => setError(e))
        .finally(() => setLoading(false));
    }
  };

  return { quote, loading, error, retry };
}
