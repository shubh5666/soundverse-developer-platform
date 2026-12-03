import type { ApiPrincipal, DashboardPrincipal } from "../types";

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      apiPrincipal?: ApiPrincipal;
      dashboardPrincipal?: DashboardPrincipal;
    }
  }
}

export {};
