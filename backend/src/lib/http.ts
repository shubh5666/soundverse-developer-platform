import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { AppError } from "./errors";

export const requestContext: RequestHandler = (req, res, next) => {
  req.requestId = typeof req.headers["x-request-id"] === "string" ? req.headers["x-request-id"] : `req_${randomUUID()}`;
  res.setHeader("X-Request-Id", req.requestId);
  next();
};

export const asyncRoute = <T extends RequestHandler>(handler: T): T => {
  return ((req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  }) as T;
};

export const notFound: RequestHandler = (req, _res, next) => {
  next(new AppError(404, "invalid_request_error", "not_found", `No route matches ${req.method} ${req.path}.`));
};

export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const normalized = error instanceof AppError
    ? error
    : new AppError(500, "api_error", "internal_error", "An unexpected server error occurred.");
  if (!(error instanceof AppError)) console.error(`[${req.requestId}]`, error);
  for (const [name, value] of Object.entries(normalized.headers ?? {})) res.setHeader(name, value);
  res.status(normalized.status).json({
    error: {
      type: normalized.type,
      code: normalized.code,
      message: normalized.message,
      request_id: req.requestId,
      ...(normalized.details ? { details: normalized.details } : {}),
    },
  });
};
