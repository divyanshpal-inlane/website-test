import { useEffect, useRef, useState } from "react";
import { getRtoQuote } from "../services/bookingApi";
import { qualificationKey } from "../utils/serviceSelection";
import { decorateQuote } from "../utils/courseDisplay";

/**
 * The server's answer for the current answers and ticks: which RTO services apply, which are mandatory, the line items
 * and the total. Re-asked (after a short pause) whenever the answers, the ticks or the course change; the previous quote
 * stays on screen while the next one loads so the page does not flicker. Nothing is asked until the answers are complete.
 */
export function useRtoQuote({ qualification, selected, courseId, initialQuote }) {
  const key = `${qualificationKey(qualification)}|${[...(selected || [])].sort().join(",")}|${courseId || ""}`;
  // Schedule already fetched this price. Reuse it for this visit only, if its inputs still match.
  const [seed] = useState(() => {
    const age = Date.now() - initialQuote?.at;
    return qualification && initialQuote?.key === key && initialQuote.quote && age >= 0 && age < 120_000
      ? initialQuote : null;
  });
  const [snapshot, setSnapshot] = useState(seed);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  const inherited = useRef(seed);
  const requestQuote = async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const q = await getRtoQuote({ qualification, selected, courseId });
      if (seq.current === mine) setSnapshot({ key, quote: decorateQuote(q), at: Date.now() });
    } catch (e) {
      if (seq.current === mine) setError(e);
    } finally {
      if (seq.current === mine) setLoading(false);
    }
  };

  useEffect(() => {
    if (!qualification) {
      inherited.current = null;
      setSnapshot(null);
      setError(null);
      setLoading(false);
      return undefined;
    }
    if (inherited.current?.key === key) return undefined;
    inherited.current = null;
    setError(null);
    setLoading(true);
    const t = setTimeout(requestQuote, 200);
    return () => {
      clearTimeout(t);
      seq.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const readyQuote = qualification && snapshot?.key === key ? snapshot : null;
  return {
    quote: qualification ? snapshot?.quote ?? null : null,
    loading: Boolean(qualification) && (loading || (!readyQuote && !error)),
    error,
    retry: () => qualification && requestQuote(),
    readyQuote: loading || error ? null : readyQuote,
  };
}
