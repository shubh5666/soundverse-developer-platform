import type { RequestHandler } from "express";
import { errors } from "../lib/errors";
import { asyncRoute } from "../lib/http";
import { principalFromSession } from "../services/auth";

function sessionCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  return header
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("sv_session="))
    ?.slice("sv_session=".length);
}

export const requireDashboardAuth: RequestHandler = asyncRoute(async (req, _res, next) => {
  const token = sessionCookie(req.headers.cookie);
  if (!token) throw errors.unauthorized();
  req.dashboardPrincipal = await principalFromSession(token);
  next();
});
