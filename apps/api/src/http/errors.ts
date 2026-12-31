import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { DomainError, type ErrorCode } from '@tf/domain';
import { logger } from '../lib/logger.js';

const STATUS: Partial<Record<ErrorCode, number>> = {
  FILE_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA: 415,
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  BRANCH_INACTIVE: 403,
  OTHER_BRANCH: 403,
  NOT_FOUND: 404,
  QR_MALFORMED: 422,
  QR_WRONG_ISSUER: 422,
  QR_EXPIRED: 422,
  QR_SIGNATURE_INVALID: 422,
  QR_REPLAYED: 422,
  QR_PROOF_INVALID: 422,
  DRIVER_NOT_ACTIVE: 403,
  DEVICE_REVOKED: 403,
  COOLDOWN_ACTIVE: 409,
  COOLDOWN_CONFLICT: 409,
  LIMIT_EXCEEDED: 429,
  FEATURE_OFF: 404,
  READ_FAILED: 502,
  CAP_EXCEEDED: 429,
  INSUFFICIENT_FUNDS: 409,
  ORDER_EXPIRED: 410,
  ORDER_NOT_PENDING: 409,
  ITEM_NOT_PRICED_IN_ASSET: 422,
  ITEM_UNAVAILABLE: 422,
  RATE_NOT_SET: 422,
  PRICE_CHANGED: 409,
  OVERRIDE_OUT_OF_BOUNDS: 422,
  REASON_NOT_ALLOWED: 422,
  PIN_WRONG: 422,
  PIN_LOCKED: 423,
  PIN_NOT_SET: 409,
  MANUAL_ID_OFF: 403,
  MANUAL_ID_LIMIT: 409,
  MANUAL_ID_PENDING: 409,
  MANUAL_ID_EXPIRED: 409,
  MANUAL_ID_NOT_ALLOWED: 403,
  AMOUNT_BELOW_MINIMUM: 422,
  INVALID_STATE: 409,
  CLOCK_SUSPECT: 422,
  OTP_INVALID: 401,
  RATE_LIMITED: 429,
  DUPLICATE: 409,
  CONFLICT: 409,
  CARD_UNKNOWN: 422,
  CARD_NOT_LINKED: 422,
  CARD_CANCELLED: 422,
  CARD_TAKEN: 409,
  CARD_EXISTS: 409,
  DELIVERY_FAILED: 503,
  PUSH_NOT_CONFIGURED: 503,
  PUSH_NOT_SUBSCRIBED: 409,
  FOOD_INSUFFICIENT: 409,
  FOOD_NO_VISIT: 409,
  FOOD_EXTRA_LIMIT: 409,
  POINTS_SPENDING_OFF: 409,
  WITHDRAWAL_METHOD_OFF: 409,
  WORKER_NO_REWARD: 409,
  WORKER_DAILY_DONE: 409,
};

export const notFound = (what = 'Resource') => new DomainError('NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'Forbidden') => new DomainError('FORBIDDEN', msg);

/**
 * The database cannot store the character U+0000 in text: a request carrying one (in the body or the address)
 * is refused as bad input here, before it can reach a query and fail there as a server error.
 */
export const refuseNullCharacters: RequestHandler = (req, _res, next) => {
  const has = (v: unknown, depth = 0): boolean => {
    if (typeof v === 'string') return v.includes('\u0000');
    if (depth > 20 || v === null || typeof v !== 'object') return false;
    return Object.entries(v).some(([k, x]) => k.includes('\u0000') || has(x, depth + 1));
  };
  next(has(req.body) || has(req.query) ? new DomainError('VALIDATION_FAILED', 'Text may not contain a null character') : undefined);
};

/** RFC 7807 problem+json with a stable `code`. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let status = 500;
  let body: Record<string, unknown>;
  if (err instanceof DomainError) {
    status = STATUS[err.code] ?? 400;
    body = { type: 'about:blank', title: err.code, status, code: err.code, detail: err.message, ...(err.details ?? {}) };
  } else if (err instanceof ZodError) {
    status = 400;
    body = { type: 'about:blank', title: 'VALIDATION_FAILED', status, code: 'VALIDATION_FAILED', errors: err.issues };
  } else if (err?.type === 'entity.parse.failed') {
    status = 400;
    body = { type: 'about:blank', title: 'VALIDATION_FAILED', status, code: 'VALIDATION_FAILED', detail: 'Invalid JSON' };
  } else if (err?.type === 'entity.too.large') {
    // A photo or a request body over the limit: the client's fault, never a server error.
    status = 413;
    body = { type: 'about:blank', title: 'FILE_TOO_LARGE', status, code: 'FILE_TOO_LARGE', detail: 'Request body too large', limit: err.limit };
  } else if (err?.type === 'encoding.unsupported' || err?.type === 'charset.unsupported') {
    status = 415;
    body = { type: 'about:blank', title: 'UNSUPPORTED_MEDIA', status, code: 'UNSUPPORTED_MEDIA', detail: 'Unsupported content encoding' };
  } else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 && err.expose) {
    // Any other request the body reader refused (cut off half-way, wrong length): a bad request, not a crash.
    status = err.status;
    body = { type: 'about:blank', title: 'VALIDATION_FAILED', status, code: 'VALIDATION_FAILED', detail: 'Invalid request body' };
  } else if (err?.code === '22P05' || err?.code === '22021') {
    // A character the database cannot store, wherever it came from: bad input, not a crash.
    status = 400;
    body = { type: 'about:blank', title: 'VALIDATION_FAILED', status, code: 'VALIDATION_FAILED', detail: 'Text contains a character that cannot be stored' };
  } else if (err?.code === '23505') {
    status = 409;
    body = { type: 'about:blank', title: 'DUPLICATE', status, code: 'DUPLICATE', detail: 'Already exists', constraint: err.constraint };
  } else {
    logger.error({ err, reqId: (req as any).id }, 'unhandled error');
    body = { type: 'about:blank', title: 'INTERNAL', status, code: 'INTERNAL', detail: 'Internal server error' };
  }
  res.status(status).type('application/problem+json').json(body);
};
