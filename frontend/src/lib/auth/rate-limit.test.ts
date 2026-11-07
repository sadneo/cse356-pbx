import { describe, expect, it } from 'vitest';
import { createRateLimiter } from './rate-limit';

describe('createRateLimiter', () => {
  it('blocks attempts above the limit and reports when to retry', () => {
    let time = 1_000_000;
    const limiter = createRateLimiter({ max: 3, windowMs: 60_000, now: () => time });

    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(true);

    time += 10_000;
    const blocked = limiter.hit('a');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(50);
  });

  it('lets attempts through again once the window has passed', () => {
    let time = 0;
    const limiter = createRateLimiter({ max: 1, windowMs: 1000, now: () => time });
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
    time += 1000;
    expect(limiter.hit('a').allowed).toBe(true);
  });

  it('tracks keys independently and can forget one', () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: () => 0 });
    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('b').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
    limiter.reset('a');
    expect(limiter.hit('a').allowed).toBe(true);
  });
});
