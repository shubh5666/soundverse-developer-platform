export interface ErrorDetails {
  [key: string]: unknown;
}

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly code: string,
    message: string,
    public readonly details?: ErrorDetails,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const errors = {
  badRequest: (code: string, message: string, details?: ErrorDetails) =>
    new AppError(400, "invalid_request_error", code, message, details),
  unauthorized: (code = "authentication_required", message = "Authentication is required.") =>
    new AppError(401, "authentication_error", code, message),
  forbidden: (code: string, message: string) => new AppError(403, "permission_error", code, message),
  notFound: (code: string, message: string) => new AppError(404, "invalid_request_error", code, message),
  conflict: (code: string, message: string) => new AppError(409, "idempotency_error", code, message),
  rateLimited: (code: string, message: string, headers?: Record<string, string>) =>
    new AppError(429, "rate_limit_error", code, message, undefined, headers),
  unavailable: (code: string, message: string) => new AppError(503, "api_error", code, message),
};
