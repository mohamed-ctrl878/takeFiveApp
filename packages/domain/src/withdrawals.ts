import { DomainError } from './errors.js';

export type WithdrawalStatus = 'pending' | 'approved' | 'paid' | 'rejected' | 'cancelled';
export type WithdrawalAction = 'approve' | 'pay' | 'reject' | 'cancel';

const transitions: Record<WithdrawalStatus, Partial<Record<WithdrawalAction, WithdrawalStatus>>> = {
  pending: { approve: 'approved', reject: 'rejected', cancel: 'cancelled' },
  approved: { pay: 'paid', reject: 'rejected' },
  paid: {},
  rejected: {},
  cancelled: {},
};

/** Doc 04 §6 state machine. */
export function nextWithdrawalStatus(from: WithdrawalStatus, action: WithdrawalAction): WithdrawalStatus {
  const to = transitions[from][action];
  if (!to) throw new DomainError('INVALID_STATE', `Cannot ${action} a ${from} withdrawal`);
  return to;
}

/** True when funds go back to the driver (RELEASE txn). */
export function releasesFunds(to: WithdrawalStatus): boolean {
  return to === 'rejected' || to === 'cancelled';
}

export function assertWithdrawalAmount(amountMinor: number, minMinor: number): void {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'Amount must be a positive integer');
  }
  if (amountMinor < minMinor) {
    throw new DomainError('AMOUNT_BELOW_MINIMUM', 'Amount below minimum', { min_minor: minMinor });
  }
}
