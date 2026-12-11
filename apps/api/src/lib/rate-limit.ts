import type { RequestHandler } from 'express';
import { DomainError } from '@tf/domain';

/**
 * Fixed-window in-memory limiter. Enough for a single-rest, single-instance deployment;
 * swap the store for Redis if the API is ever run on several instances.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}
  hit(key: string, now = Date.now()): boolean {
    const e = this.hits.get(key);
    if (!e || e.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 50_000) this.sweep(now);
      return true;
    }
    e.count++;
    return e.count <= this.limit;
  }
  private sweep(now: number) { for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k); }
  reset() { this.hits.clear(); }
}

export function limitBy(limiter: RateLimiter, keyFn: (req: Parameters<RequestHandler>[0]) => string): RequestHandler {
  return (req, _res, next) => {
    if (!limiter.hit(keyFn(req))) return next(new DomainError('RATE_LIMITED', 'Too many requests'));
    next();
  };
}
