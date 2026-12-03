import type { PoolClient } from "pg";
import { query, transaction } from "../db/pool";
import { apiKeyPrefix, hashApiKey, newApiKey, verifyApiKey } from "../lib/crypto";
import { errors } from "../lib/errors";
import { audit } from "./auth";
import { lockAccountAndPlan } from "./metering";
import type { ApiPrincipal } from "../types";

const VALID_SCOPES = new Set(["generations:read", "generations:write"]);

export interface ApiKeyRow {
  id: string;
  account_id: string;
  name: string;
  mode: "test" | "live";
  key_prefix: string;
  secret_hash?: string;
  scopes: string[];
  rotated_from_id: string | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

export function serializeApiKey(row: ApiKeyRow) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.key_prefix,
    mode: row.mode,
    scopes: row.scopes,
    rotated_from_id: row.rotated_from_id,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

function assertScopes(scopes: string[]): void {
  if (!scopes.length || scopes.some((scope) => !VALID_SCOPES.has(scope))) {
    throw errors.badRequest("invalid_scopes", "Keys require one or more supported generation scopes.");
  }
}

async function insertApiKey(
  client: PoolClient,
  input: { accountId: string; name: string; mode: "test" | "live"; scopes: string[]; rotatedFromId?: string; actorUserId?: string },
): Promise<{ key: ReturnType<typeof serializeApiKey>; secret: string }> {
  assertScopes(input.scopes);
  const account = await lockAccountAndPlan(client, input.accountId);
  if (input.mode === "live" && account.testKeysOnly) {
    throw errors.forbidden("live_keys_not_available", "The Sandbox plan permits test keys only.");
  }
  const generated = newApiKey(input.mode);
  const secretHash = await hashApiKey(generated.secret);
  const inserted = await client.query<ApiKeyRow>(
    `INSERT INTO api_keys (account_id, name, mode, key_prefix, secret_hash, scopes, rotated_from_id)
     VALUES ($1, $2, $3::api_key_mode, $4, $5, $6::text[], $7)
     RETURNING id, account_id, name, mode, key_prefix, scopes, rotated_from_id, revoked_at, last_used_at, created_at`,
    [input.accountId, input.name, input.mode, generated.prefix, secretHash, input.scopes, input.rotatedFromId ?? null],
  );
  const row = inserted.rows[0]!;
  await audit(client, input.accountId, input.actorUserId ?? null, "api_key.created", "api_key", row.id, {
    mode: input.mode,
    prefix: generated.prefix,
    scopes: input.scopes,
    rotated_from_id: input.rotatedFromId ?? null,
  });
  return { key: serializeApiKey(row), secret: generated.secret };
}

export async function createApiKey(input: {
  accountId: string;
  actorUserId: string;
  name: string;
  mode: "test" | "live";
  scopes: string[];
}): Promise<{ key: ReturnType<typeof serializeApiKey>; secret: string }> {
  return transaction((client) => insertApiKey(client, input));
}

export async function listApiKeys(accountId: string): Promise<ReturnType<typeof serializeApiKey>[]> {
  const keys = await query<ApiKeyRow>(
    `SELECT id, account_id, name, mode, key_prefix, scopes, rotated_from_id, revoked_at, last_used_at, created_at
       FROM api_keys WHERE account_id = $1 ORDER BY created_at DESC`,
    [accountId],
  );
  return keys.rows.map(serializeApiKey);
}

export async function revokeApiKey(input: { accountId: string; keyId: string; actorUserId: string }): Promise<void> {
  await transaction(async (client) => {
    const revoked = await client.query<ApiKeyRow>(
      `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = $1 AND account_id = $2
        RETURNING id, account_id, name, mode, key_prefix, scopes, rotated_from_id, revoked_at, last_used_at, created_at`,
      [input.keyId, input.accountId],
    );
    if (!revoked.rowCount) throw errors.notFound("api_key_not_found", "The API key does not exist.");
    await audit(client, input.accountId, input.actorUserId, "api_key.revoked", "api_key", input.keyId, {
      prefix: revoked.rows[0]!.key_prefix,
    });
  });
}

export async function rotateApiKey(input: { accountId: string; keyId: string; actorUserId: string }) {
  return transaction(async (client) => {
    const existing = await client.query<ApiKeyRow>(
      `SELECT id, account_id, name, mode, key_prefix, scopes, rotated_from_id, revoked_at, last_used_at, created_at
       FROM api_keys WHERE id = $1 AND account_id = $2 FOR UPDATE`,
      [input.keyId, input.accountId],
    );
    const oldKey = existing.rows[0];
    if (!oldKey) throw errors.notFound("api_key_not_found", "The API key does not exist.");
    if (oldKey.revoked_at) throw errors.conflict("api_key_revoked", "A revoked key cannot be rotated.");
    const result = await insertApiKey(client, {
      accountId: input.accountId,
      name: `${oldKey.name} (rotated)`.slice(0, 100),
      mode: oldKey.mode,
      scopes: oldKey.scopes,
      rotatedFromId: oldKey.id,
      actorUserId: input.actorUserId,
    });
    await audit(client, input.accountId, input.actorUserId, "api_key.rotated", "api_key", oldKey.id, {
      replacement_id: result.key.id,
      old_key_stays_active: true,
    });
    return result;
  });
}

export async function authenticateApiKey(secret: string): Promise<ApiPrincipal> {
  const prefix = apiKeyPrefix(secret);
  if (!prefix) throw errors.unauthorized("invalid_api_key", "The API key is invalid.");
  const result = await query<ApiKeyRow>(
    `SELECT id, account_id, name, mode, key_prefix, secret_hash, scopes, rotated_from_id, revoked_at, last_used_at, created_at
       FROM api_keys WHERE key_prefix = $1`,
    [prefix],
  );
  const row = result.rows[0];
  if (!row || !row.secret_hash || !(await verifyApiKey(secret, row.secret_hash))) {
    throw errors.unauthorized("invalid_api_key", "The API key is invalid.");
  }
  // Do the revocation check and last-used update in one conditional statement.
  // A revoke that commits between the initial lookup and this point therefore
  // cannot leave this request authenticated with a stale key snapshot.
  const active = await query<ApiKeyRow>(
    `UPDATE api_keys
        SET last_used_at = now()
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING id, account_id, name, mode, key_prefix, scopes, rotated_from_id, revoked_at, last_used_at, created_at`,
    [row.id],
  );
  const key = active.rows[0];
  if (!key) throw errors.unauthorized("api_key_revoked", "This API key has been revoked.");
  return { keyId: key.id, accountId: key.account_id, mode: key.mode, scopes: key.scopes };
}

export function requireScope(principal: ApiPrincipal, scope: string): void {
  if (!principal.scopes.includes(scope)) {
    throw errors.forbidden("insufficient_scope", `The API key requires the ${scope} scope.`);
  }
}
