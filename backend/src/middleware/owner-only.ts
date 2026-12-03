import type { RequestHandler } from "express";
import { errors } from "../lib/errors";

export const requireOwner: RequestHandler = (req, _res, next) => {
  if (req.dashboardPrincipal?.role !== "owner") {
    next(errors.forbidden("owner_role_required", "Only account owners can manage this resource."));
    return;
  }
  next();
};
