import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const configModule = pathToFileURL(path.resolve(process.cwd(), "src/config.ts")).href;
const validSecrets = {
  JWT_SECRET: "jwt-secret-that-is-valid-for-production-only",
  API_KEY_PEPPER: "api-key-pepper-that-is-valid-for-production-only",
  AUDIO_SIGNING_SECRET: "audio-signing-secret-that-is-valid-for-production-only",
  WEBHOOK_ENCRYPTION_KEY: "webhook-encryption-key-that-is-valid-for-production-only",
};

function loadProductionConfig(overrides: Record<string, string | undefined>) {
  const env = { ...process.env, NODE_ENV: "production", ...validSecrets, ...overrides };
  try {
    execFileSync(process.execPath, ["--import", "tsx", "-e", `import ${JSON.stringify(configModule)}`], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stderr: "" };
  } catch (error: unknown) {
    const failure = error as { stderr?: string };
    return { ok: false, stderr: failure.stderr ?? "" };
  }
}

describe("production secret validation", () => {
  it.each([
    ["JWT_SECRET", "development-only-change-me-please-32-bytes"],
    ["API_KEY_PEPPER", "development-only-change-me-please"],
    ["AUDIO_SIGNING_SECRET", "replace-with-a-long-random-server-secret"],
    ["WEBHOOK_ENCRYPTION_KEY", "01234567890123456789012345678901"],
  ])("rejects the known placeholder for %s without echoing its value", (name, value) => {
    const result = loadProductionConfig({ [name]: value });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain(name);
    expect(result.stderr).not.toContain(value);
  });

  it("rejects missing production secrets without exposing values", () => {
    const result = loadProductionConfig({ JWT_SECRET: undefined });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("JWT_SECRET");
  });

  it("accepts non-placeholder production secrets", () => {
    expect(loadProductionConfig({}).ok).toBe(true);
  });
});
