export interface RateLimiterOptions {
  /** Attempts allowed inside one window. */
  max: number;
  windowMs: number;
  /** Injected so tests do not have to wait. */
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Seconds until the oldest attempt leaves the window (0 when allowed). */
  retryAfterSec: number;
}

export interface RateLimiter {
  /** Records an attempt for `key` and tells whether it may proceed. */
  hit: (key: string) => RateLimitResult;
  /** Forgets a key, for example after a successful login. */
  reset: (key: string) => void;
}

const MAX_TRACKED_KEYS = 10_000;

/**
 * Sliding-window limiter kept in memory. It slows down password guessing on a single node; a
 * multi-node deployment should move the counters to Redis or Postgres.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const now = options.now ?? Date.now;
  const attempts = new Map<string, number[]>();

  const prune = (current: number): void => {
    for (const [key, times] of attempts) {
      if (times.every((time) => current - time >= options.windowMs)) attempts.delete(key);
    }
  };

  return {
    hit(key) {
      const current = now();
      // Bound memory: sweep expired keys once the table gets large.
      if (attempts.size >= MAX_TRACKED_KEYS) prune(current);

      const recent = (attempts.get(key) ?? []).filter((time) => current - time < options.windowMs);
      if (recent.length >= options.max) {
        attempts.set(key, recent);
        const oldest = recent[0] ?? current;
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((oldest + options.windowMs - current) / 1000)),
        };
      }
      recent.push(current);
      attempts.set(key, recent);
      return { allowed: true, retryAfterSec: 0 };
    },
    reset(key) {
      attempts.delete(key);
    },
  };
}
