import http from "node:http";
import path from "node:path";
import { jest } from "@jest/globals";
import request from "supertest";
import { createApp } from "../app";
import { config } from "../config";
import { migrate } from "../db/migrate";
import { closeDatabase, query } from "../db/pool";
import { claimNextGeneration } from "../services/generations";
import { processNextGeneration } from "../worker";
import { processNextWebhookDelivery } from "../services/webhooks";

const app = createApp();
const password = "a-very-strong-password";
let serial = 0;

// Real bcrypt verification and 20 genuinely concurrent HTTP requests are intentionally
// exercised here; they can exceed Jest's default five-second unit-test budget.
jest.setTimeout(30_000);

type DashboardFixture = {
  email: string;
  accountId: string;
  cookie: string;
};

type KeyFixture = { id: string; secret: string; prefix: string; mode: "test" | "live" };

async function resetState(): Promise<void> {
  await query("TRUNCATE TABLE accounts CASCADE");
}

async function signup(): Promise<DashboardFixture> {
  const email = `developer-${++serial}@example.test`;
  const registration = await request(app)
    .post("/api/auth/register")
    .send({ email, password, account_name: `Account ${serial}` })
    .expect(201);
  const verificationUrl = registration.body.verification_url as string;
  expect(verificationUrl).toBeTruthy();
  const parsed = new URL(verificationUrl);
  await request(app).get(`${parsed.pathname}${parsed.search}`).expect(200);
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  const cookie = login.headers["set-cookie"]?.[0]?.split(";")[0];
  if (!cookie) throw new Error("Expected dashboard session cookie");
  const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
  return { email, accountId: me.body.account.id, cookie };
}

async function createKey(fixture: DashboardFixture, mode: "test" | "live" = "test"): Promise<KeyFixture> {
  const response = await request(app)
    .post("/api/keys")
    .set("Cookie", fixture.cookie)
    .send({ name: `${mode} key`, mode, scopes: ["generations:read", "generations:write"] })
    .expect(201);
  return { ...response.body.api_key, secret: response.body.secret };
}

async function setPlan(accountId: string, plan: "sandbox" | "starter" | "growth"): Promise<void> {
  await query("UPDATE accounts SET plan_id = $2 WHERE id = $1", [accountId, plan]);
}

function generationBody(overrides: Record<string, unknown> = {}) {
  return { prompt: "uplifting acoustic pop for a travel vlog", duration_sec: 30, license: "royalty_free", instrumental: true, ...overrides };
}

function createJob(key: KeyFixture, idempotencyKey: string, overrides: Record<string, unknown> = {}) {
  return request(app)
    .post("/v1/generations")
    .set("Authorization", `Bearer ${key.secret}`)
    .set("Idempotency-Key", idempotencyKey)
    .send(generationBody(overrides));
}

beforeAll(async () => {
  await migrate();
});

beforeEach(async () => {
  await resetState();
  config.mockFailureRate = 0;
  config.mockLatencyMs = 5;
  config.mockAllProviders = false;
  config.providerTimeoutMs = 45_000;
  config.allowHttpWebhooks = true;
  config.allowPrivateWebhookTargets = true;
  config.localStorageDir = path.resolve(process.cwd(), ".test-audio");
});

afterAll(async () => {
  await closeDatabase();
});

describe("mandatory acceptance scenarios", () => {
  it("recovers a job with an expired worker lease without duplicating its reservation", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture, "live");
    const created = await createJob(key, "worker-recovery").expect(202);
    const firstClaim = await claimNextGeneration(1);
    expect(firstClaim?.public_id).toBe(created.body.id);
    await query("UPDATE generations SET worker_lease_expires_at = now() - interval '1 second' WHERE id = $1", [firstClaim!.id]);
    const recovered = await claimNextGeneration(60);
    expect(recovered?.public_id).toBe(created.body.id);
    expect(recovered?.worker_lease_token).not.toBe(firstClaim?.worker_lease_token);
    expect(recovered?.provider_attempts).toBe(2);
    const reservations = await query<{ count: string }>("SELECT count(*)::text AS count FROM usage_reservations");
    expect(Number(reservations.rows[0]?.count ?? 0)).toBe(1);
  });

  it("1: never returns or stores an API key secret after creation", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    const listed = await request(app).get("/api/keys").set("Cookie", fixture.cookie).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(key.secret);
    const stored = await query<{ secret_hash: string }>("SELECT secret_hash FROM api_keys WHERE id = $1", [key.id]);
    expect(stored.rows[0]?.secret_hash).not.toBe(key.secret);
    expect(stored.rows[0]?.secret_hash).toMatch(/^\$2/);
  });

  it("2 and 3: revocation is immediate and rotation leaves the old integration active", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    const rotated = await request(app).post(`/api/keys/${key.id}/rotate`).set("Cookie", fixture.cookie).expect(201);
    await request(app).get("/v1/usage").set("Authorization", `Bearer ${key.secret}`).expect(200);
    await request(app).get("/v1/usage").set("Authorization", `Bearer ${rotated.body.secret}`).expect(200);
    await request(app).delete(`/api/keys/${key.id}`).set("Cookie", fixture.cookie).expect(204);
    await request(app).get("/v1/usage").set("Authorization", `Bearer ${key.secret}`).expect(401);
    const auditEvents = await query<{ event_type: string; actor_user_id: string | null }>(
      "SELECT event_type, actor_user_id FROM audit_events WHERE account_id = $1 ORDER BY created_at ASC",
      [fixture.accountId],
    );
    expect(auditEvents.rows.map((event) => event.event_type)).toEqual(expect.arrayContaining([
      "api_key.created", "api_key.rotated", "api_key.revoked",
    ]));
    expect(auditEvents.rows.every((event) => event.actor_user_id)).toBe(true);
  });

  it("4: allows only the account's Starter parallel capacity under 20 simultaneous creates", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture);
    const responses = await Promise.all(Array.from({ length: 20 }, (_, index) => createJob(key, `parallel-${index}`)));
    expect(responses.filter((response) => response.status === 202)).toHaveLength(3);
    expect(responses.filter((response) => response.status === 429 && response.body.error.code === "parallel_limit_reached")).toHaveLength(17);
    const account = await request(app).get("/api/account").set("Cookie", fixture.cookie).expect(200);
    expect(account.body.account.active_generation_count).toBe(3);
  });

  it("5: serializes concurrent remaining-credit decisions without over-reservation", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture, "live");
    await query(
      `INSERT INTO usage_periods (account_id, period_start, included_credits, settled_credits)
       VALUES ($1, date_trunc('month', now())::date, 200, 195)`,
      [fixture.accountId],
    );
    // The published Starter parallel cap of 3 is intentionally also enforced;
    // this validates that concurrent requests cannot reserve more than the five remaining credits.
    const responses = await Promise.all(Array.from({ length: 10 }, (_, index) => createJob(key, `credits-${index}`)));
    const accepted = responses.filter((response) => response.status === 202);
    expect(accepted.length).toBeLessThanOrEqual(3);
    const period = await query<{ reserved_credits: number; settled_credits: number }>(
      "SELECT reserved_credits, settled_credits FROM usage_periods WHERE account_id = $1",
      [fixture.accountId],
    );
    expect((period.rows[0]?.reserved_credits ?? 0) + (period.rows[0]?.settled_credits ?? 0)).toBeLessThanOrEqual(200);
  });

  it("records only incremental Growth overage when multiple reservations exceed the allowance", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "growth");
    const key = await createKey(fixture, "live");
    await query(
      `INSERT INTO usage_periods (account_id, period_start, included_credits, settled_credits)
       VALUES ($1, date_trunc('month', now())::date, 2000, 1999)`,
      [fixture.accountId],
    );
    // A six-credit sync job crosses the boundary by five credits. The next
    // one-credit job must add exactly one more overage credit, not charge the
    // entire accumulated excess again.
    await createJob(key, "growth-crosses-boundary", { license: "sync" }).expect(202);
    await createJob(key, "growth-after-boundary").expect(202);
    const overage = await query<{ credits: string }>(
      `SELECT COALESCE(SUM(-credits_delta), 0)::text AS credits
         FROM usage_ledger
        WHERE account_id = $1 AND entry_type = 'overage'`,
      [fixture.accountId],
    );
    expect(Number(overage.rows[0]?.credits ?? 0)).toBe(6);
    config.mockAllProviders = true;
    await processNextGeneration();
    await processNextGeneration();
    const usage = await request(app).get("/api/usage").set("Cookie", fixture.cookie).expect(200);
    expect(usage.body.usage.credits_overage).toBe(6);
  });

  it("6: returns one job for concurrent idempotent retries and rejects a changed body", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    const repeated = await Promise.all(Array.from({ length: 3 }, () => createJob(key, "same-idempotency-key")));
    expect(repeated.map((response) => response.status)).toEqual([202, 202, 202]);
    expect(new Set(repeated.map((response) => response.body.id)).size).toBe(1);
    const conflict = await createJob(key, "same-idempotency-key", { prompt: "different request body" }).expect(409);
    expect(conflict.body.error.code).toBe("idempotency_key_reused");
  });

  it("cancels a queued job, releases capacity, and does not expose an audio result", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    const created = await createJob(key, "cancel-queued").expect(202);
    const canceled = await request(app)
      .post(`/v1/generations/${created.body.id}/cancel`)
      .set("Authorization", `Bearer ${key.secret}`)
      .expect(200);
    expect(canceled.body.status).toBe("canceled");
    expect(canceled.body.output).toBeNull();
    const account = await request(app).get("/api/account").set("Cookie", fixture.cookie).expect(200);
    expect(account.body.account.active_generation_count).toBe(0);
  });

  it("7: a timed-out mock provider is retried safely and releases the terminal job", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture, "live");
    const created = await createJob(key, "provider-failure").expect(202);
    config.mockAllProviders = true;
    config.mockLatencyMs = 50;
    config.providerTimeoutMs = 5;
    await processNextGeneration();
    await processNextGeneration();
    await processNextGeneration();
    const job = await request(app).get(`/v1/generations/${created.body.id}`).set("Authorization", `Bearer ${key.secret}`).expect(200);
    expect(job.body.status).toBe("failed");
    expect(job.body.failure.code).toBe("provider_timeout");
    const usage = await request(app).get("/v1/usage").set("Authorization", `Bearer ${key.secret}`).expect(200);
    expect(usage.body.credits_reserved).toBe(0);
    expect(usage.body.credits_used).toBe(0);
  });

  it("8: keeps Account B from reading Account A's generation", async () => {
    const a = await signup();
    const keyA = await createKey(a);
    const created = await createJob(keyA, "account-a-job").expect(202);
    const b = await signup();
    const keyB = await createKey(b);
    await request(app).get(`/v1/generations/${created.body.id}`).set("Authorization", `Bearer ${keyB.secret}`).expect(404);
  });

  it("9: completes the test-key quickstart using the mock provider and signed audio", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    const created = await createJob(key, "quickstart").expect(202);
    await processNextGeneration();
    const completed = await request(app).get(`/v1/generations/${created.body.id}`).set("Authorization", `Bearer ${key.secret}`).expect(200);
    expect(completed.body.status).toBe("succeeded");
    expect(completed.body.output.audio_url).toContain("/v1/audio/");
    const audio = await request(app).get(new URL(completed.body.output.audio_url).pathname + new URL(completed.body.output.audio_url).search).expect(200);
    expect(audio.headers["content-type"]).toContain("audio/wav");
    expect(audio.body.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(audio.body.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(audio.body.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(audio.body.readUInt16LE(20)).toBe(1);
    expect(audio.body.readUInt16LE(22)).toBe(1);
    expect(audio.body.readUInt16LE(34)).toBe(16);
    expect(audio.body.length).toBeGreaterThan(44);
  });

  it("derives dashboard per-key and daily credit usage from settled ledger entries", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture, "live");
    config.mockAllProviders = true;
    const created = await createJob(key, "ledger-dashboard").expect(202);
    await processNextGeneration();
    const usage = await request(app).get("/api/usage").set("Cookie", fixture.cookie).expect(200);
    expect(usage.body.usage.credits_used).toBe(1);
    expect(usage.body.usage.daily_usage.credits_used).toBe(1);
    expect(usage.body.usage.per_key).toEqual(expect.arrayContaining([
      expect.objectContaining({ key_id: key.id, credits_used: 1 }),
    ]));
    await query(
      "UPDATE usage_periods SET period_start = (date_trunc('month', now()) - interval '1 month')::date WHERE account_id = $1",
      [fixture.accountId],
    );
    const priorPeriodUsage = await request(app).get("/api/usage").set("Cookie", fixture.cookie).expect(200);
    expect(priorPeriodUsage.body.usage.per_key).toEqual(expect.arrayContaining([
      expect.objectContaining({ key_id: key.id, credits_used: 0 }),
    ]));
    const ledger = await query<{ entry_type: string }>(
      "SELECT entry_type FROM usage_ledger WHERE generation_id = (SELECT id FROM generations WHERE public_id = $1)",
      [created.body.id],
    );
    expect(ledger.rows.map((row) => row.entry_type)).toEqual(expect.arrayContaining(["reservation", "settlement"]));
  });

  it("supports an account owner inviting a developer with restricted management access", async () => {
    const owner = await signup();
    const invitation = await request(app)
      .post("/api/team/invitations")
      .set("Cookie", owner.cookie)
      .send({ email: "developer-member@example.test", role: "developer" })
      .expect(201);
    const token = new URL(invitation.body.acceptance_url).searchParams.get("token");
    expect(token).toBeTruthy();
    await request(app)
      .post("/api/auth/team/accept")
      .send({ token, password, display_name: "Developer member" })
      .expect(201);
    const memberLogin = await request(app)
      .post("/api/auth/login")
      .send({ email: "developer-member@example.test", password })
      .expect(200);
    const memberCookie = memberLogin.headers["set-cookie"]?.[0]?.split(";")[0];
    expect(memberCookie).toBeTruthy();
    if (!memberCookie) throw new Error("Expected team member session cookie");
    const members = await request(app).get("/api/team").set("Cookie", memberCookie).expect(200);
    expect(members.body.members.map((member: { role: string }) => member.role)).toEqual(expect.arrayContaining(["owner", "developer"]));
    await request(app)
      .post("/api/keys")
      .set("Cookie", memberCookie)
      .send({ name: "not allowed", mode: "test", scopes: ["generations:read"] })
      .expect(403);
  });

  it("10 and 11: rejects metadata SSRF and retries a failed webhook before a signed recovery", async () => {
    const fixture = await signup();
    const key = await createKey(fixture);
    await request(app)
      .post("/v1/webhook_endpoints")
      .set("Authorization", `Bearer ${key.secret}`)
      .send({ url: "http://169.254.169.254/latest/meta-data/" })
      .expect(400);

    let attempts = 0;
    const receiver = http.createServer((req, res) => {
      attempts += 1;
      expect(req.headers["x-soundverse-signature"]).toBeTruthy();
      res.statusCode = attempts === 1 ? 503 : 204;
      res.end();
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("No local webhook port");
    try {
      await request(app)
        .post("/v1/webhook_endpoints")
        .set("Authorization", `Bearer ${key.secret}`)
        .send({ url: `http://127.0.0.1:${address.port}/events` })
        .expect(201);
      const created = await createJob(key, "webhook-retry").expect(202);
      await processNextGeneration();
      expect(created.body.id).toBeTruthy();
      await processNextWebhookDelivery();
      await query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'retrying'");
      await processNextWebhookDelivery();
      const delivery = await query<{ status: string }>("SELECT status FROM webhook_deliveries");
      expect(delivery.rows[0]?.status).toBe("succeeded");
      expect(attempts).toBe(2);
    } finally {
      await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("12 and 13: applies downgrade and license entitlement to future work", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "growth");
    const key = await createKey(fixture, "live");
    await query(
      `INSERT INTO usage_periods (account_id, period_start, included_credits, settled_credits)
       VALUES ($1, date_trunc('month', now())::date, 2000, 1500)`,
      [fixture.accountId],
    );
    await setPlan(fixture.accountId, "starter");
    const blocked = await createJob(key, "downgraded").expect(429);
    expect(blocked.body.error.code).toBe("monthly_allowance_exhausted");
    const ownership = await createJob(key, "no-full-ownership", { license: "full_ownership" }).expect(403);
    expect(ownership.body.error.code).toBe("license_not_in_plan");
  });

  it("14: permits polling a running job while account parallel capacity is full", async () => {
    const fixture = await signup();
    await setPlan(fixture.accountId, "starter");
    const key = await createKey(fixture);
    config.mockLatencyMs = 100;
    const jobs = await Promise.all([0, 1, 2].map((index) => createJob(key, `poll-${index}`)));
    expect(jobs.every((response) => response.status === 202)).toBe(true);
    const worker = processNextGeneration();
    let runningPoll: request.Response | undefined;
    for (let attempt = 0; attempt < 200 && !runningPoll; attempt += 1) {
      const response = await request(app)
        .get(`/v1/generations/${jobs[0]!.body.id}`)
        .set("Authorization", `Bearer ${key.secret}`);
      expect(response.status).toBe(200);
      if (response.body.status === "running") runningPoll = response;
      else await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const polls = await Promise.all(Array.from({ length: 3 }, () =>
      request(app).get(`/v1/generations/${jobs[0]!.body.id}`).set("Authorization", `Bearer ${key.secret}`),
    ));
    expect(polls.every((response) => response.status === 200)).toBe(true);
    expect(runningPoll?.body.status).toBe("running");
    await worker;
  });
});
