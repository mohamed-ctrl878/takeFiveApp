/** Stable machine-readable error codes shared by server and clients (doc 04 §2.2, doc 06 §7). */
export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'REASON_NOT_ALLOWED'
  | 'PIN_WRONG'
  | 'PIN_LOCKED'
  | 'PIN_NOT_SET'
  | 'MANUAL_ID_OFF'
  | 'MANUAL_ID_LIMIT'
  | 'MANUAL_ID_PENDING'
  | 'MANUAL_ID_EXPIRED'
  | 'MANUAL_ID_NOT_ALLOWED'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'BRANCH_INACTIVE'
  | 'OTHER_BRANCH'
  | 'NOT_FOUND'
  | 'QR_MALFORMED'
  | 'QR_WRONG_ISSUER'
  | 'QR_EXPIRED'
  | 'QR_SIGNATURE_INVALID'
  | 'QR_REPLAYED'
  | 'QR_PROOF_INVALID'
  | 'DRIVER_NOT_ACTIVE'
  | 'DEVICE_REVOKED'
  | 'COOLDOWN_ACTIVE'
  | 'COOLDOWN_CONFLICT'
  | 'LIMIT_EXCEEDED'
  | 'CAP_EXCEEDED'
  | 'INSUFFICIENT_FUNDS'
  | 'ORDER_EXPIRED'
  | 'ORDER_NOT_PENDING'
  | 'ITEM_NOT_PRICED_IN_ASSET'
  | 'ITEM_UNAVAILABLE'
  | 'RATE_NOT_SET'
  | 'PRICE_CHANGED'
  | 'OVERRIDE_OUT_OF_BOUNDS'
  | 'AMOUNT_BELOW_MINIMUM'
  | 'INVALID_STATE'
  | 'CLOCK_SUSPECT'
  | 'OTP_INVALID'
  | 'RATE_LIMITED'
  | 'DUPLICATE'
  | 'CONFLICT'
  | 'CARD_UNKNOWN'
  | 'CARD_NOT_LINKED'
  | 'CARD_CANCELLED'
  | 'CARD_TAKEN'
  | 'CARD_EXISTS'
  | 'DELIVERY_FAILED'
  | 'PUSH_NOT_CONFIGURED'
  | 'PUSH_NOT_SUBSCRIBED'
  | 'FOOD_INSUFFICIENT'
  | 'FOOD_NO_VISIT'
  | 'FOOD_EXTRA_LIMIT'
  | 'POINTS_SPENDING_OFF'
  | 'WITHDRAWAL_METHOD_OFF'
  | 'WORKER_NO_REWARD'
  | 'WORKER_DAILY_DONE'
  | 'FEATURE_OFF'
  | 'READ_FAILED';

export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = 'DomainError';
  }
}
