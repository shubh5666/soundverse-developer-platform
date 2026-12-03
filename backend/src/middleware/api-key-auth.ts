import type { RequestHandler } from "express";
import { errors } from "../lib/errors";
import { asyncRoute } from "../lib/http";
import { authenticateApiKey, requireScope } from "../services/api-keys";

export function requireApiKey(scope?: string): RequestHandler {
  return asyncRoute(async (req, _res, next) => {
    const authorization = req.headers.authorization;
    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) throw errors.unauthorized("bearer_token_required", "Use Authorization: Bearer <secret key>.");
    const principal = await authenticateApiKey(match[1]);
    if (scope) requireScope(principal, scope);
    req.apiPrincipal = principal;
    next();
  });
}
