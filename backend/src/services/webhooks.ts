import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { config } from "../config";
import { query, transaction } from "../db/pool";
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from "../lib/crypto";
import { errors } from "../lib/errors";
import type { GenerationRow } from "./generations";
import { audit } from "./auth";
import { deliverWebhook } from "../webhooks/delivery";
import { formatSignatureHeader, signWebhookPayload } from "../webhooks/signature";
import { resolveWebhookTarget, UnsafeWebhookUrlError } from "../webhooks/ssrf";

const EVENTS = ["generation.succeeded", "generation.failed"] as const;
type EventType = (typeof EVENTS)[number];

interface EndpointRow {
  id: string;
  account_id: string;
  url: string;
  events: EventType[];
  signing_secret_encrypted?: string;
  validated_ips: string[];
  disabled_at: Date | null;
  last_success_at: Date | null;
  created_at: Date;
}

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  generation_id: string;
  event_type: EventType;
  status: string;
  attempt_count: number;
  next_attempt_at: Date;
  lease_token: string | null;
  delivery_id: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  url?: string;
  signing_secret_encrypted?: string;
}

function serializeEndpoint(row: EndpointRow) {
  return {
    id: row.id,
    url: row.url,
    events: row.events,
    disabled_at: row.disabled_at,
    last_success_at: row.last_success_at,
    created_at: row.created_at,
  };
}

function assertEvents(events: string[]): asserts events is EventType[] {
  if (!events.length || events.some((event) => !EVENTS.includes(event as EventType))) {
    throw errors.badRequest("invalid_webhook_events", "Webhook events must include supported generation events.");
  }
}

export async function createWebhookEndpoint(input: {
  accountId: string;
  actorUserId?: string;
  url: string;
  events?: string[];
}): Promise<{ endpoint: ReturnType<typeof serializeEndpoint>; secret: string }> {
  const events = input.events?.length ? input.events : [...EVENTS];
  assertEvents(events);
  let target;
  try {
    target = await resolveWebhookTarget(input.url);
  } catch (error) {
    if (error instanceof UnsafeWebhookUrlError) throw errors.badRequest(error.code, error.message);
    throw error;
  }
  const secret = `whsec_${randomToken(32)}`;
  return transaction(async (client) => {
    let inserted: EndpointRow;
    try {
      const result = await client.query<EndpointRow>(
        `INSERT INTO webhook_endpoints (account_id, url, events, signing_secret_encrypted, validated_ips)
         VALUES ($1, $2, $3::text[], $4, $5::inet[])
         RETURNING id, account_id, url, events, validated_ips, disabled_at, last_success_at, created_at`,
        [input.accountId, target.url.toString(), events, encryptSecret(secret), target.addresses],
      );
      inserted = result.rows[0]!;
    } catch (error: unknown) {
      if ((error as { code?: string }).code === "23505") {
        throw errors.conflict("webhook_endpoint_exists", "This webhook URL is already registered for the account.");
      }
      throw error;
    }
    await audit(client, input.accountId, input.actorUserId ?? null, "webhook_endpoint.created", "webhook_endpoint", inserted.id, {
      url: inserted.url,
      events,
    });
    return { endpoint: serializeEndpoint(inserted), secret };
  });
}

export async function listWebhookEndpoints(accountId: string) {
  const result = await query<EndpointRow>(
    `SELECT id, account_id, url, events, validated_ips, disabled_at, last_success_at, created_at
     FROM webhook_endpoints WHERE account_id = $1 ORDER BY created_at DESC`,
    [accountId],
  );
  return result.rows.map(serializeEndpoint);
}

export async function deleteWebhookEndpoint(input: { accountId: string; endpointId: string; actorUserId?: string }): Promise<void> {
  await transaction(async (client) => {
    const removed = await client.query<EndpointRow>(
      `DELETE FROM webhook_endpoints WHERE id = $1 AND account_id = $2
       RETURNING id, account_id, url, events, validated_ips, disabled_at, last_success_at, created_at`,
      [input.endpointId, input.accountId],
    );
    if (!removed.rowCount) throw errors.notFound("webhook_endpoint_not_found", "The webhook endpoint does not exist.");
    await audit(client, input.accountId, input.actorUserId ?? null, "webhook_endpoint.deleted", "webhook_endpoint", input.endpointId, {
      url: removed.rows[0]!.url,
    });
  });
}

function eventPayload(job: GenerationRow): Record<string, unknown> {
  return {
    id: `evt_${randomUUID()}`,
    type: job.status === "succeeded" ? "generation.succeeded" : "generation.failed",
    created_at: new Date().toISOString(),
    data: {
      generation: {
        id: job.public_id,
        status: job.status,
        license: job.license,
        credits_charged: job.status === "succeeded" && !job.is_test_job ? job.requested_credits : 0,
        failure: job.error_code ? { code: job.error_code, message: job.error_message } : undefined,
      },
    },
  };
}

/** Call inside the terminal-job transaction so completion and durable delivery records are atomic. */
export async function enqueueTerminalWebhooks(client: PoolClient, job: GenerationRow): Promise<void> {
  if (job.status !== "succeeded" && job.status !== "failed") return;
  const eventType: EventType = job.status === "succeeded" ? "generation.succeeded" : "generation.failed";
  const endpoints = await client.query<EndpointRow>(
    `SELECT id, account_id, url, events, validated_ips, disabled_at, last_success_at, created_at
     FROM webhook_endpoints
     WHERE account_id = $1 AND disabled_at IS NULL AND $2 = ANY(events)`,
    [job.account_id, eventType],
  );
  const payload = eventPayload(job);
  const rawPayload = JSON.stringify(payload);
  for (const endpoint of endpoints.rows) {
    await client.query(
      `INSERT INTO webhook_deliveries (endpoint_id, generation_id, event_type, payload, payload_hash)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (endpoint_id, generation_id, event_type) DO NOTHING`,
      [endpoint.id, job.id, eventType, rawPayload, sha256Hex(rawPayload)],
    );
  }
}

export async function claimNextWebhookDelivery(leaseSeconds = 30): Promise<DeliveryRow | null> {
  return transaction(async (client) => {
    const picked = await client.query<DeliveryRow>(
      `SELECT d.id, d.endpoint_id, d.generation_id, d.event_type, d.status, d.attempt_count,
              d.next_attempt_at, d.lease_token, d.delivery_id, d.payload, d.payload_hash,
              e.url, e.signing_secret_encrypted
       FROM webhook_deliveries d
       JOIN webhook_endpoints e ON e.id = d.endpoint_id
       WHERE e.disabled_at IS NULL
         AND ((d.status IN ('queued', 'retrying') AND d.next_attempt_at <= now())
           OR (d.status = 'delivering' AND d.lease_expires_at < now()))
       ORDER BY d.next_attempt_at ASC
       FOR UPDATE OF d SKIP LOCKED LIMIT 1`,
    );
    const row = picked.rows[0];
    if (!row) return null;
    const leaseToken = randomUUID();
    const updated = await client.query<DeliveryRow>(
      `UPDATE webhook_deliveries
          SET status = 'delivering', attempt_count = attempt_count + 1, lease_token = $2,
              lease_expires_at = now() + ($3 * interval '1 second')
        WHERE id = $1
        RETURNING id, endpoint_id, generation_id, event_type, status, attempt_count,
                  next_attempt_at, lease_token, delivery_id, payload, payload_hash`,
      [row.id, leaseToken, leaseSeconds],
    );
    return { ...updated.rows[0]!, url: row.url, signing_secret_encrypted: row.signing_secret_encrypted };
  });
}

function retryDelaySeconds(attempt: number): number {
  return Math.min(900, [60, 120, 300, 600, 900][Math.max(0, attempt - 1)] ?? 900);
}

export async function processNextWebhookDelivery(): Promise<boolean> {
  const delivery = await claimNextWebhookDelivery();
  if (!delivery || !delivery.url || !delivery.signing_secret_encrypted || !delivery.lease_token) return false;
  const rawPayload = JSON.stringify(delivery.payload);
  let statusCode: number | undefined;
  let failure: string | undefined;
  try {
    const secret = decryptSecret(delivery.signing_secret_encrypted);
    const signature = signWebhookPayload(secret, rawPayload, delivery.delivery_id);
    const response = await deliverWebhook({
      url: delivery.url,
      rawBody: rawPayload,
      timeoutMs: config.webhookTimeoutMs,
      headers: {
        "X-Soundverse-Delivery": delivery.delivery_id,
        "X-Soundverse-Signature": formatSignatureHeader(signature),
        "X-Soundverse-Event": delivery.event_type,
      },
    });
    statusCode = response.statusCode;
    if (response.statusCode < 200 || response.statusCode >= 300) failure = `Endpoint returned HTTP ${response.statusCode}.`;
  } catch (error) {
    failure = error instanceof Error ? error.message.slice(0, 1000) : "Webhook delivery failed.";
  }
  await transaction(async (client) => {
    if (!failure) {
      const succeeded = await client.query<DeliveryRow>(
        `UPDATE webhook_deliveries SET status = 'succeeded', delivered_at = now(), lease_expires_at = NULL,
         last_response_status = $3, last_error = NULL
         WHERE id = $1 AND lease_token = $2 AND status = 'delivering' RETURNING endpoint_id`,
        [delivery.id, delivery.lease_token, statusCode ?? 200],
      );
      if (succeeded.rowCount) {
        await client.query("UPDATE webhook_endpoints SET last_success_at = now() WHERE id = $1", [succeeded.rows[0]!.endpoint_id]);
      }
      return;
    }
    const terminal = delivery.attempt_count >= config.webhookMaxAttempts;
    await client.query(
      `UPDATE webhook_deliveries
          SET status = $3::webhook_delivery_status, lease_expires_at = NULL,
              last_response_status = $4, last_error = $5,
              next_attempt_at = now() + ($6 * interval '1 second')
        WHERE id = $1 AND lease_token = $2 AND status = 'delivering'`,
      [delivery.id, delivery.lease_token, terminal ? "failed" : "retrying", statusCode ?? null, failure, retryDelaySeconds(delivery.attempt_count)],
    );
  });
  return true;
}
