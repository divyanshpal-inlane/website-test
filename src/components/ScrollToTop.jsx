import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';

// How long after a navigation we keep the page pinned to the top. Covers late layout shifts, the browser restoring an
// old position on Back/Forward, and a field grabbing focus (and scrolling itself into view) after the new page mounts.
const SETTLE_MS = 700;
const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

const toTop = () => window.scrollTo({ top: 0, left: 0, behavior: 'instant' });

/**
 * Every new page opens at its top. The booking funnel (/book/...) also scrolls on a same-path navigation
 * (for example a redirect back to /book with a notice); elsewhere only a path change scrolls, so filters that
 * live in the query string keep their place. A #hash link still jumps to its anchor.
 */
const ScrollToTop = () => {
  const { pathname, hash, key } = useLocation();
  const trigger = pathname.startsWith('/book') ? `${pathname}|${key}` : pathname;

  // We position the page ourselves; the browser's own restore on Back/Forward lands mid-page and then flickers.
  useLayoutEffect(() => {
    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
  }, []);

  useLayoutEffect(() => {
    if (hash) {
      const anchor = document.getElementById(decodeURIComponent(hash.slice(1)));
      if (anchor) {
        anchor.scrollIntoView();
        return undefined;
      }
    }

    toTop();
    let stopped = false;
    let frame = 0;
    const started = performance.now();
    const stop = () => {
      stopped = true;
      cancelAnimationFrame(frame);
      USER_INPUT_EVENTS.forEach((name) => window.removeEventListener(name, stop));
    };
    // The visitor taking over (scrolling, tapping, typing) always wins.
    USER_INPUT_EVENTS.forEach((name) => window.addEventListener(name, stop, { passive: true, once: true }));
    const settle = () => {
      if (stopped) return;
      if (window.scrollY !== 0) toTop();
      if (performance.now() - started < SETTLE_MS) frame = requestAnimationFrame(settle);
      else stop();
    };
    frame = requestAnimationFrame(settle);
    return stop;
  }, [trigger, hash]);

  return null;
};

export default ScrollToTop;
