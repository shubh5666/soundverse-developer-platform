import path from "node:path";

function integer(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

const production = process.env.NODE_ENV === "production";
const defaultSecret = "development-only-change-before-production";
const productionPlaceholderSecrets = new Set([
  defaultSecret,
  "development-only-change-me-please",
  "development-only-change-me-please-32-bytes",
  "01234567890123456789012345678901",
  "replace-with-at-least-32-random-bytes",
  "replace-with-a-long-random-server-secret",
]);

if (production) {
  const requiredSecrets = [
    "JWT_SECRET",
    "API_KEY_PEPPER",
    "AUDIO_SIGNING_SECRET",
    "WEBHOOK_ENCRYPTION_KEY",
  ];
  const invalidSecrets = requiredSecrets.filter((name) => {
    const value = process.env[name]?.trim();
    return !value || productionPlaceholderSecrets.has(value);
  });
  if (invalidSecrets.length) {
    throw new Error(`${invalidSecrets.join(", ")} must be configured with non-placeholder values in production`);
  }
}

export const config = {
  env: process.env.NODE_ENV ?? "development",
  isProduction: production,
  port: integer(process.env.PORT, 3000),
  databaseUrl:
    process.env.DATABASE_URL ?? "postgresql://soundverse:soundverse@localhost:5432/soundverse",
  jwtSecret: process.env.JWT_SECRET ?? defaultSecret,
  apiKeyPepper: process.env.API_KEY_PEPPER ?? defaultSecret,
  appBaseUrl: (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  dashboardOrigin: process.env.DASHBOARD_ORIGIN ?? "http://localhost:5173",
  audioSigningSecret: process.env.AUDIO_SIGNING_SECRET ?? defaultSecret,
  webhookEncryptionKey: process.env.WEBHOOK_ENCRYPTION_KEY ?? defaultSecret,
  allowHttpWebhooks: bool(process.env.ALLOW_HTTP_WEBHOOKS, false),
  allowPrivateWebhookTargets: bool(process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS, false),
  mockLatencyMs: integer(process.env.MOCK_PROVIDER_LATENCY_MS, 350),
  mockFailureRate: Number.parseFloat(process.env.MOCK_PROVIDER_FAILURE_RATE ?? "0"),
  // Test-suite only: proves live-key accounting without making a paid request.
  mockAllProviders: bool(process.env.MOCK_ALL_PROVIDERS, false),
  workerPollMs: integer(process.env.WORKER_POLL_MS, 800),
  workerLeaseSeconds: integer(process.env.WORKER_LEASE_SECONDS, 60),
  providerTimeoutMs: integer(process.env.PROVIDER_TIMEOUT_MS, 45_000),
  webhookTimeoutMs: integer(process.env.WEBHOOK_TIMEOUT_MS, 5_000),
  webhookMaxAttempts: integer(process.env.WEBHOOK_MAX_ATTEMPTS, 6),
  elevenLabsApiKey: process.env.ELEVENLABS_API_KEY,
  elevenLabsModel: process.env.ELEVENLABS_MODEL ?? "music_v2",
  storageBackend: process.env.STORAGE_BACKEND ?? "local",
  localStorageDir: process.env.LOCAL_STORAGE_DIR ?? path.resolve(process.cwd(), "data", "audio"),
  s3Endpoint: process.env.S3_ENDPOINT,
  s3Region: process.env.S3_REGION ?? "us-east-1",
  s3Bucket: process.env.S3_BUCKET ?? "soundverse-audio",
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID,
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
};

export type AppConfig = typeof config;
