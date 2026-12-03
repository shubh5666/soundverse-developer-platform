import "dotenv/config";
import { existsSync } from "node:fs";
import path from "node:path";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { config } from "./config";
import { errorHandler, notFound, requestContext } from "./lib/http";
import { authRouter } from "./routes/auth";
import { dashboardRouter } from "./routes/dashboard";
import { v1Router } from "./routes/v1";

function locateOpenApi(): string | undefined {
  const candidates = [
    path.resolve(process.cwd(), "openapi.yaml"),
    path.resolve(process.cwd(), "..", "openapi.yaml"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestContext);
  app.use(helmet({ crossOriginResourcePolicy: false }));
  app.use(cors({ origin: config.dashboardOrigin, credentials: true, maxAge: 600 }));
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  const specification = locateOpenApi();
  if (specification) {
    app.get("/openapi.yaml", (_req, res) => res.type("application/yaml").sendFile(specification));
    app.use("/docs", swaggerUi.serve, swaggerUi.setup(undefined, { swaggerOptions: { url: "/openapi.yaml" } }));
  }

  app.use("/api/auth", authRouter);
  app.use("/api", dashboardRouter);
  app.use("/v1", v1Router);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
