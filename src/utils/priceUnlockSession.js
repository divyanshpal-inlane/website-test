// The browser's copy of the price-unlock proof.
//
// The proof is minted by `price-unlock-capture` after a successful capture. It
// is an HMAC bound to ONE funnel session and ONE lead, so holding it is only
// useful together with that session id. It is not a credential for anything
// else, and it contains no personal data.
//
// Stored in sessionStorage, next to the funnel session id, so it dies with the
// tab (the same lifetime as the session). A proof from another session is
// simply rejected by the server, so a stale or foreign value is harmless.
//
// Every access is guarded. Storage can be blocked (private mode, strict
// settings). In that case the customer simply has to unlock again.

const PROOF_KEY = "lane_price_unlock_proof";
const PROOF_SESSION_KEY = "lane_price_unlock_session";

// In-memory fallback when sessionStorage is unavailable.
let memoryProof = null;
let memorySession = null;

function storage() {
  try {
    return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * The proof for this session, or null. The session id is stored alongside it,
 * so a proof is never sent for a session it was not minted for.
 */
export function getPriceUnlockProof(sessionId) {
  if (!sessionId) return null;
  const s = storage();
  try {
    if (s) {
      const storedSession = s.getItem(PROOF_SESSION_KEY);
      const proof = s.getItem(PROOF_KEY);
      return storedSession === sessionId && proof ? proof : null;
    }
  } catch {
    // Fall through to memory.
  }
  return memorySession === sessionId ? memoryProof : null;
}

/** Remember the proof for this session. Ignores empty values. */
export function setPriceUnlockProof(sessionId, proof) {
  if (!sessionId || typeof proof !== "string" || proof.length === 0) return;
  memoryProof = proof;
  memorySession = sessionId;
  const s = storage();
  try {
    if (s) {
      s.setItem(PROOF_SESSION_KEY, sessionId);
      s.setItem(PROOF_KEY, proof);
    }
  } catch {
    // Memory copy still applies for this page view.
  }
}

/** Forget the proof (used by tests and if the server ever rejects it). */
export function clearPriceUnlockProof() {
  memoryProof = null;
  memorySession = null;
  const s = storage();
  try {
    if (s) {
      s.removeItem(PROOF_KEY);
      s.removeItem(PROOF_SESSION_KEY);
    }
  } catch {
    // Ignore.
  }
}
