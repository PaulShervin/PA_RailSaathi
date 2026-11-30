// Normalized, sanitized errors. Messages are fixed strings: upstream bodies, headers and keys never reach a client.

export type ErrorCode =
  | "not_found"
  | "method_not_allowed"
  | "invalid_request"
  | "invalid_task"
  | "invalid_audio"
  | "unsupported_audio"
  | "audio_too_long"
  | "payload_too_large"
  | "unsupported_language"
  | "unauthorized"
  | "rate_limited"
  | "quota_exceeded"
  | "quota_unavailable"
  | "service_disabled"
  | "capability_disabled"
  | "provider_not_configured"
  | "provider_auth_failed"
  | "provider_rate_limited"
  | "provider_rejected"
  | "provider_unavailable"
  | "provider_timeout"
  | "provider_error"
  | "invalid_provider_response"
  | "internal_error";

const TABLE: Record<ErrorCode, { status: number; message: string; retryable: boolean }> = {
  not_found: { status: 404, message: "Unknown endpoint.", retryable: false },
  method_not_allowed: { status: 405, message: "Use POST.", retryable: false },
  invalid_request: { status: 400, message: "The request is not valid.", retryable: false },
  invalid_task: { status: 400, message: "The task is not allowed.", retryable: false },
  invalid_audio: { status: 400, message: "The audio could not be read.", retryable: false },
  unsupported_audio: { status: 415, message: "The audio format is not supported.", retryable: false },
  audio_too_long: { status: 413, message: "The audio is too long.", retryable: false },
  payload_too_large: { status: 413, message: "The request is too large.", retryable: false },
  unsupported_language: { status: 422, message: "The language or voice is not supported.", retryable: false },
  unauthorized: { status: 401, message: "Missing or invalid gateway credentials.", retryable: false },
  rate_limited: { status: 429, message: "Too many requests. Slow down.", retryable: true },
  quota_exceeded: { status: 429, message: "The usage quota is exhausted.", retryable: false },
  quota_unavailable: { status: 503, message: "Usage limits cannot be checked right now.", retryable: true },
  service_disabled: { status: 503, message: "The AI gateway is disabled.", retryable: false },
  capability_disabled: { status: 503, message: "This capability is disabled.", retryable: false },
  provider_not_configured: { status: 503, message: "The provider is not configured.", retryable: false },
  provider_auth_failed: { status: 502, message: "The provider rejected the gateway credentials.", retryable: false },
  provider_rate_limited: { status: 429, message: "The provider is rate limiting requests.", retryable: true },
  provider_rejected: { status: 502, message: "The provider rejected the request.", retryable: false },
  provider_unavailable: { status: 502, message: "The provider could not be reached.", retryable: true },
  provider_timeout: { status: 504, message: "The provider did not respond in time.", retryable: true },
  provider_error: { status: 502, message: "The provider returned an error.", retryable: true },
  invalid_provider_response: { status: 502, message: "The provider returned an unusable answer.", retryable: false },
  internal_error: { status: 500, message: "The gateway failed.", retryable: true },
};

export class GatewayError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  /** True when the upstream provably did no billable work, so the quota reservation can be refunded. */
  readonly notBilled: boolean;

  constructor(code: ErrorCode, opts: { notBilled?: boolean } = {}) {
    const row = TABLE[code];
    super(row.message);
    this.code = code;
    this.status = row.status;
    this.retryable = row.retryable;
    this.notBilled = opts.notBilled ?? false;
  }
}

export function errorBody(err: GatewayError, requestId: string): string {
  return JSON.stringify({
    success: false,
    error: { code: err.code, message: err.message, retryable: err.retryable },
    request_id: requestId,
  });
}

/** Map an upstream HTTP status to a sanitized error. 4xx other than 408 means the provider refused before working. */
export function upstreamError(status: number): GatewayError {
  if (status === 401 || status === 403) return new GatewayError("provider_auth_failed", { notBilled: true });
  if (status === 402) return new GatewayError("quota_exceeded", { notBilled: true }); // out of credits: never top up
  if (status === 429) return new GatewayError("provider_rate_limited", { notBilled: true });
  if (status === 408 || status === 504) return new GatewayError("provider_timeout");
  if (status >= 400 && status < 500) return new GatewayError("provider_rejected", { notBilled: true });
  return new GatewayError("provider_error");
}
