import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, transaction } from "../db/pool";
import { canonicalJson, sha256 } from "../lib/canonical";
import { newGenerationPublicId } from "../lib/crypto";
import { errors } from "../lib/errors";
import type { ApiPrincipal, GenerationInput, GenerationStatus } from "../types";
import { audit } from "./auth";
import {
  consumeRateLimit,
  creditCost,
  lockAccountAndPlan,
  lockUsagePeriod,
  releaseCapacity,
  reserveCredits,
  settleOrReleaseReservation,
} from "./metering";
import { enqueueTerminalWebhooks } from "./webhooks";

export interface GenerationRow {
  id: string;
  public_id: string;
  account_id: string;
  api_key_id: string;
  plan_id_at_creation: string;
  status: GenerationStatus;
  prompt: string;
  requested_duration_sec: number;
  license: string;
  instrumental: boolean;
  metadata: Record<string, unknown>;
  requested_credits: number;
  is_test_job: boolean;
  provider_name: string | null;
  provider_job_id: string | null;
  provider_attempts: number;
  worker_lease_token: string | null;
  worker_lease_expires_at: Date | null;
  cancel_requested_at: Date | null;
  capacity_released_at: Date | null;
  output_object_key: string | null;
  output_duration_sec: string | number | null;
  output_format: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const generationColumns = `
  id, public_id, account_id, api_key_id, plan_id_at_creation, status, prompt,
  requested_duration_sec, license, instrumental, metadata, requested_credits,
  is_test_job, provider_name, provider_job_id, provider_attempts,
  worker_lease_token, worker_lease_expires_at, cancel_requested_at,
  capacity_released_at, output_object_key, output_duration_sec, output_format,
  error_code, error_message, started_at, completed_at, created_at, updated_at`;

export function serializeGeneration(row: GenerationRow, audioUrl?: string) {
  return {
    id: row.public_id,
    status: row.status,
    prompt: row.prompt,
    license: row.license,
    credits_charged: row.status === "succeeded" && !row.is_test_job ? row.requested_credits : 0,
    output: row.output_object_key
      ? {
          audio_url: audioUrl,
          duration_sec: row.output_duration_sec === null ? null : Number(row.output_duration_sec),
          format: row.output_format,
        }
      : null,
    model: row.provider_name,
    created_at: row.created_at,
    completed_at: row.completed_at,
    ...(row.error_code ? { failure: { code: row.error_code, message: row.error_message } } : {}),
  };
}

export interface CreateGenerationResult {
  generation: GenerationRow;
  reused: boolean;
  rateHeaders: Record<string, string>;
}

/**
 * Authentication happens before the request enters this service. Re-lock the
 * key at the state-changing boundary so an overlapping revoke is serialized
 * with job acceptance rather than allowing a stale authenticated principal to
 * create a billable job after revocation.
 */
async function lockActiveWriteKey(client: PoolClient, principal: ApiPrincipal): Promise<void> {
  const result = await client.query<{ revoked_at: Date | null; scopes: string[] }>(
    `SELECT revoked_at, scopes
       FROM api_keys
      WHERE id = $1 AND account_id = $2
      FOR UPDATE`,
    [principal.keyId, principal.accountId],
  );
  const key = result.rows[0];
  if (!key || key.revoked_at) {
    throw errors.unauthorized("api_key_revoked", "This API key has been revoked.");
  }
  if (!key.scopes.includes("generations:write")) {
    throw errors.forbidden("insufficient_scope", "The API key requires the generations:write scope.");
  }
}

export async function createGeneration(
  principal: ApiPrincipal,
  input: GenerationInput,
  idempotencyKey: string,
): Promise<CreateGenerationResult> {
  const requestHash = sha256(canonicalJson(input));
  const idemHash = sha256(idempotencyKey);
  return transaction(async (client) => {
    // Keep this lock order aligned with key rotation (key, then account) to
    // avoid a lock-order cycle under concurrent dashboard changes.
    await lockActiveWriteKey(client, principal);
    const account = await lockAccountAndPlan(client, principal.accountId);
    const existing = await client.query<{ request_hash: string; expires_at: Date } & GenerationRow>(
      `SELECT r.request_hash, r.expires_at, g.*
       FROM idempotency_records r
       JOIN generations g ON g.id = r.generation_id
       WHERE r.account_id = $1 AND r.key_hash = $2
       FOR UPDATE OF r`,
      [principal.accountId, idemHash],
    );
    const prior = existing.rows[0];
    if (prior) {
      if (prior.expires_at > new Date()) {
        if (prior.request_hash !== requestHash) {
          throw errors.conflict("idempotency_key_reused", "This Idempotency-Key was already used with a different request body.");
        }
        return { generation: prior, reused: true, rateHeaders: {} };
      }
      await client.query("DELETE FROM idempotency_records WHERE account_id = $1 AND key_hash = $2", [principal.accountId, idemHash]);
    }

    if (!account.plan.licenses.includes(input.license)) {
      throw errors.forbidden("license_not_in_plan", "The requested license is not available on this plan.");
    }
    if (account.testKeysOnly && principal.mode !== "test") {
      throw errors.forbidden("live_keys_not_available", "The Sandbox plan permits test keys only.");
    }
    const rateState = await consumeRateLimit(client, principal.accountId, account.plan);
    if (account.active_generation_count >= account.plan.parallel_generations) {
      throw errors.rateLimited("parallel_limit_reached", "A generation limit has been reached.", rateState.headers);
    }

    const isTestJob = principal.mode === "test";
    const credits = isTestJob ? 0 : creditCost(input.license, input.duration_sec);
    const generationId = randomUUID();
    const publicId = newGenerationPublicId();
    const inserted = await client.query<GenerationRow>(
      `INSERT INTO generations
       (id, public_id, account_id, api_key_id, plan_id_at_creation, prompt,
        requested_duration_sec, license, instrumental, metadata, requested_credits, is_test_job)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
       RETURNING ${generationColumns}`,
      [
        generationId,
        publicId,
        principal.accountId,
        principal.keyId,
        account.plan.id,
        input.prompt,
        input.duration_sec,
        input.license,
        input.instrumental ?? false,
        JSON.stringify(input.metadata ?? {}),
        credits,
        isTestJob,
      ],
    );
    if (!isTestJob) {
      const period = await lockUsagePeriod(client, principal.accountId, account.plan);
      await reserveCredits(client, {
        accountId: principal.accountId,
        apiKeyId: principal.keyId,
        generationId,
        plan: account.plan,
        period,
        credits,
        isTestJob,
      });
    }
    await client.query(
      "UPDATE accounts SET active_generation_count = active_generation_count + 1 WHERE id = $1",
      [principal.accountId],
    );
    await client.query(
      `INSERT INTO idempotency_records (account_id, key_hash, request_hash, generation_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '24 hours')`,
      [principal.accountId, idemHash, requestHash, generationId],
    );
    await audit(client, principal.accountId, null, "generation.created", "generation", publicId, {
      api_key_id: principal.keyId,
      test_mode: isTestJob,
      credits_reserved: credits,
    });
    return { generation: inserted.rows[0]!, reused: false, rateHeaders: rateState.headers };
  });
}

export async function findGeneration(accountId: string, publicId: string, client?: PoolClient): Promise<GenerationRow> {
  const sql = `SELECT ${generationColumns} FROM generations WHERE account_id = $1 AND public_id = $2`;
  const result = client
    ? await client.query<GenerationRow>(sql, [accountId, publicId])
    : await query<GenerationRow>(sql, [accountId, publicId]);
  const row = result.rows[0];
  if (!row) throw errors.notFound("generation_not_found", "The generation does not exist.");
  return row;
}

/** Signed audio URLs are bearer capabilities, so only succeeded rows expose objects here. */
export async function findGenerationAudio(publicId: string): Promise<GenerationRow> {
  const result = await query<GenerationRow>(
    `SELECT ${generationColumns} FROM generations
      WHERE public_id = $1 AND status = 'succeeded' AND output_object_key IS NOT NULL`,
    [publicId],
  );
  const row = result.rows[0];
  if (!row) throw errors.notFound("audio_not_found", "The audio result does not exist or is no longer available.");
  return row;
}

export async function listGenerations(input: {
  accountId: string;
  status?: GenerationStatus;
  limit?: number;
  cursor?: string;
  client?: PoolClient;
}): Promise<GenerationRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const values: unknown[] = [input.accountId];
  const conditions = ["account_id = $1"];
  if (input.status) {
    values.push(input.status);
    conditions.push(`status = $${values.length}::generation_status`);
  }
  if (input.cursor) {
    values.push(input.cursor);
    // A cursor is account-scoped just like the result set. An identifier from a
    // different tenant must never influence this account's pagination window.
    conditions.push(`created_at < (SELECT created_at FROM generations WHERE account_id = $1 AND public_id = $${values.length})`);
  }
  values.push(limit + 1);
  const sql = `SELECT ${generationColumns} FROM generations WHERE ${conditions.join(" AND ")}
    ORDER BY created_at DESC LIMIT $${values.length}`;
  const result = input.client
    ? await input.client.query<GenerationRow>(sql, values)
    : await query<GenerationRow>(sql, values);
  return result.rows;
}

export async function cancelGeneration(accountId: string, publicId: string): Promise<GenerationRow> {
  return transaction(async (client) => {
    const result = await client.query<GenerationRow>(
      `SELECT ${generationColumns} FROM generations WHERE account_id = $1 AND public_id = $2 FOR UPDATE`,
      [accountId, publicId],
    );
    const job = result.rows[0];
    if (!job) throw errors.notFound("generation_not_found", "The generation does not exist.");
    if (["succeeded", "failed", "canceled"].includes(job.status)) return job;
    if (job.status === "queued") {
      const canceled = await client.query<GenerationRow>(
        `UPDATE generations
         SET status = 'canceled', completed_at = now(), error_code = 'canceled', error_message = 'Canceled before processing.'
         WHERE id = $1 RETURNING ${generationColumns}`,
        [job.id],
      );
      await settleOrReleaseReservation(client, { generationId: job.id, outcome: "canceled" });
      await releaseCapacity(client, job.id, accountId);
      await audit(client, accountId, null, "generation.canceled", "generation", publicId);
      return canceled.rows[0]!;
    }
    const canceling = await client.query<GenerationRow>(
      "UPDATE generations SET cancel_requested_at = COALESCE(cancel_requested_at, now()) WHERE id = $1 RETURNING " + generationColumns,
      [job.id],
    );
    await audit(client, accountId, null, "generation.cancel_requested", "generation", publicId);
    return canceling.rows[0]!;
  });
}

export interface ClaimedJob extends GenerationRow {
  worker_lease_token: string;
}

export async function claimNextGeneration(leaseSeconds: number): Promise<ClaimedJob | null> {
  return transaction(async (client) => {
    const candidate = await client.query<GenerationRow>(
      `SELECT ${generationColumns}
       FROM generations
       WHERE status = 'queued' OR (status = 'running' AND worker_lease_expires_at < now())
       ORDER BY created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
    );
    const job = candidate.rows[0];
    if (!job) return null;
    const leaseToken = randomUUID();
    const claimed = await client.query<GenerationRow>(
      `UPDATE generations
          SET status = 'running', started_at = COALESCE(started_at, now()),
              provider_attempts = provider_attempts + 1, worker_lease_token = $2,
              worker_lease_expires_at = now() + ($3 * interval '1 second')
        WHERE id = $1
        RETURNING ${generationColumns}`,
      [job.id, leaseToken, leaseSeconds],
    );
    return claimed.rows[0]! as ClaimedJob;
  });
}

export async function heartbeatGeneration(jobId: string, leaseToken: string, leaseSeconds: number): Promise<boolean> {
  const result = await transaction(async (client) => client.query(
    `UPDATE generations SET worker_lease_expires_at = now() + ($3 * interval '1 second')
      WHERE id = $1 AND worker_lease_token = $2 AND status = 'running'`,
    [jobId, leaseToken, leaseSeconds],
  ));
  return Boolean(result.rowCount);
}

export async function completeGeneration(input: {
  jobId: string;
  leaseToken: string;
  status: "succeeded" | "failed" | "canceled";
  providerName?: string;
  providerJobId?: string;
  outputObjectKey?: string;
  outputDurationSec?: number;
  outputFormat?: string;
  errorCode?: string;
  errorMessage?: string;
}): Promise<GenerationRow | null> {
  return transaction(async (client) => {
    const lock = await client.query<GenerationRow>(
      `SELECT ${generationColumns} FROM generations WHERE id = $1 FOR UPDATE`,
      [input.jobId],
    );
    const job = lock.rows[0];
    if (!job || job.status !== "running" || job.worker_lease_token !== input.leaseToken) return null;
    const outcome = job.cancel_requested_at ? "canceled" : input.status;
    const update = await client.query<GenerationRow>(
      `UPDATE generations SET status = $2::generation_status, completed_at = now(), worker_lease_expires_at = NULL,
       provider_name = COALESCE($3, provider_name), provider_job_id = COALESCE($4, provider_job_id),
       output_object_key = $5, output_duration_sec = $6, output_format = $7,
       error_code = $8, error_message = $9
       WHERE id = $1 RETURNING ${generationColumns}`,
      [
        job.id, outcome, input.providerName ?? null, input.providerJobId ?? null,
        outcome === "succeeded" ? input.outputObjectKey ?? null : null,
        outcome === "succeeded" ? input.outputDurationSec ?? null : null,
        outcome === "succeeded" ? input.outputFormat ?? null : null,
        outcome === "failed" ? input.errorCode ?? "provider_error" : outcome === "canceled" ? "canceled" : null,
        outcome === "failed" ? input.errorMessage ?? "The provider failed to generate audio." : outcome === "canceled" ? "Canceled during processing." : null,
      ],
    );
    const completed = update.rows[0]!;
    await settleOrReleaseReservation(client, { generationId: job.id, outcome });
    await releaseCapacity(client, job.id, job.account_id);
    await audit(client, job.account_id, null, `generation.${outcome}`, "generation", job.public_id, {
      provider: input.providerName ?? job.provider_name,
    });
    await enqueueTerminalWebhooks(client, completed);
    return completed;
  });
}

export async function requeueGeneration(input: { jobId: string; leaseToken: string; errorCode: string; errorMessage: string }): Promise<boolean> {
  const result = await transaction(async (client) => client.query(
    `UPDATE generations SET status = 'queued', worker_lease_token = NULL, worker_lease_expires_at = NULL,
     error_code = $3, error_message = $4
     WHERE id = $1 AND status = 'running' AND worker_lease_token = $2 AND cancel_requested_at IS NULL`,
    [input.jobId, input.leaseToken, input.errorCode, input.errorMessage],
  ));
  return Boolean(result.rowCount);
}
