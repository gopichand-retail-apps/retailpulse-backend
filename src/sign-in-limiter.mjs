const DEFAULTS = Object.freeze({ limit: 5, overallLimit: 30, windowMs: 60_000, maximumNames: 1000 });

/**
 * Process-local sign-in limiter: a fixed window per profile name plus one overall window, so rotating through
 * invented names cannot dodge the limit. An attempt is counted when it is admitted, before the slow passphrase
 * check, so a burst of parallel guesses cannot all slip in; a success releases its own attempt. A window ends
 * on its own (no permanent lock), so an attacker cannot lock one profile out indefinitely. Names are bounded,
 * and the oldest is dropped past the bound. This is a loopback control, not distributed protection.
 */
export function createSignInLimiter(options = {}) {
  const { limit, overallLimit, windowMs, maximumNames } = { ...DEFAULTS, ...options };
  const names = new Map();
  let overall = { count: 0, windowEnds: 0 };

  function prune(nowMs) {
    for (const [name, entry] of names) {
      if (entry.windowEnds <= nowMs) names.delete(name);
    }
    if (overall.windowEnds <= nowMs) overall = { count: 0, windowEnds: 0 };
  }

  function remainingSeconds(windowEnds, nowMs) {
    return Math.max(1, Math.ceil((windowEnds - nowMs) / 1000));
  }

  function countAttempt(name, nowMs) {
    const named = names.get(name);
    if (named) {
      named.count += 1;
    } else {
      names.set(name, { count: 1, windowEnds: nowMs + windowMs });
      if (names.size > maximumNames) names.delete(names.keys().next().value);
    }
    overall =
      overall.count === 0 ? { count: 1, windowEnds: nowMs + windowMs } : { ...overall, count: overall.count + 1 };
  }

  return {
    admit(name, nowMs) {
      prune(nowMs);
      const named = names.get(name);
      const waits = [];
      if ((named?.count ?? 0) >= limit) waits.push(remainingSeconds(named.windowEnds, nowMs));
      if (overall.count >= overallLimit) waits.push(remainingSeconds(overall.windowEnds, nowMs));
      if (waits.length > 0) return { admitted: false, retryAfterSeconds: Math.max(...waits) };
      countAttempt(name, nowMs);
      return { admitted: true, retryAfterSeconds: 0 };
    },
    release(name) {
      names.delete(name);
      overall = { ...overall, count: Math.max(0, overall.count - 1) };
    },
    size: () => names.size,
  };
}
