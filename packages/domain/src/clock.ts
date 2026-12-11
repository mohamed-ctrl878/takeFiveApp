import { DomainError } from './errors.js';

/**
 * Doc 06 §9: occurred_at must not be in the future (beyond skew) and must be
 * within the maximum offline window of recorded_at.
 */
export function assertPlausibleOccurredAt(
  occurredAt: Date,
  recordedAt: Date,
  opts: { maxOfflineHours: number; maxClockSkewSec: number },
): void {
  const diff = recordedAt.getTime() - occurredAt.getTime();
  if (Number.isNaN(diff)) throw new DomainError('VALIDATION_FAILED', 'Invalid occurred_at');
  if (diff < -opts.maxClockSkewSec * 1000) throw new DomainError('CLOCK_SUSPECT', 'occurred_at is in the future');
  if (diff > opts.maxOfflineHours * 3600_000 + opts.maxClockSkewSec * 1000) {
    throw new DomainError('CLOCK_SUSPECT', 'occurred_at is older than the offline window');
  }
}
