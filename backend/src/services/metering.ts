import type { PoolClient } from "pg";
import { errors } from "../lib/errors";
import type { Plan } from "../types";

export interface LockedAccount {
  id: string;
  name: string;
  active_generation_count: number;
  plan: Plan;
  testKeysOnly: boolean;
}

export interface UsagePeriod {
  id: string;
  account_id: string;
  period_start: string;
  included_credits: number;
  reserved_credits: number;
  settled_credits: number;
  overage_credits: number;
}

interface RawPlanRow {
  account_id: string;
  account_name: string;
  active_generation_count: number;
  id: string;
  display_name: string;
  monthly_credits: number;
  parallel_generations: number;
  requests_per_hour: number;
  requests_per_day: number;
  allowed_licenses: string[];
  allow_overage: boolean;
  test_keys_only: boolean;
}

export function monthStart(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

function hourStart(now = new Date()): Date {
  const start = new Date(now);
  start.setUTCMinutes(0, 0, 0);
  return start;
}

function dayStart(now = new Date()): Date {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

export function creditCost(license: string, durationSeconds: number): number {
  const perMinute: Record<string, number> = { royalty_free: 1, sync: 6, full_ownership: 14 };
  const unit = perMinute[license];
  if (!unit) throw errors.badRequest("invalid_license", "The requested license is not recognized.");
  return unit * Math.ceil(durationSeconds / 60);
}

export async function lockAccountAndPlan(client: PoolClient, accountId: string): Promise<LockedAccount> {
  const result = await client.query<RawPlanRow>(
    `SELECT a.id AS account_id, a.name AS account_name, a.active_generation_count,
            p.id, p.display_name, p.monthly_credits, p.parallel_generations,
            p.requests_per_hour, p.requests_per_day, p.allowed_licenses,
            p.allow_overage, p.test_keys_only
       FROM accounts a
       JOIN plans p ON p.id = a.plan_id AND p.active = true
      WHERE a.id = $1
      FOR UPDATE OF a`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) throw errors.unauthorized("account_inactive", "The account is unavailable.");
  return {
    id: row.account_id,
    name: row.account_name,
    active_generation_count: row.active_generation_count,
    testKeysOnly: row.test_keys_only,
    plan: {
      id: row.id,
      name: row.display_name,
      monthly_credits: row.monthly_credits,
      parallel_generations: row.parallel_generations,
      requests_per_hour: row.requests_per_hour,
      requests_per_day: row.requests_per_day,
      licenses: row.allowed_licenses as Plan["licenses"],
      overage_allowed: row.allow_overage,
    },
  };
}

export async function lockUsagePeriod(client: PoolClient, accountId: string, plan: Plan): Promise<UsagePeriod> {
  const start = monthStart();
  await client.query(
    `INSERT INTO usage_periods (account_id, period_start, included_credits)
     VALUES ($1, $2::date, $3)
     ON CONFLICT (account_id, period_start) DO NOTHING`,
    [accountId, start, plan.monthly_credits],
  );
  const result = await client.query<UsagePeriod>(
    `SELECT id, account_id, period_start::text, included_credits, reserved_credits,
            settled_credits, overage_credits
       FROM usage_periods
      WHERE account_id = $1 AND period_start = $2::date
      FOR UPDATE`,
    [accountId, start],
  );
  return result.rows[0]!;
}

export interface RateLimitState {
  hourly: { used: number; limit: number; reset: Date };
  daily: { used: number; limit: number; reset: Date };
  headers: Record<string, string>;
}

async function incrementWindow(
  client: PoolClient,
  accountId: string,
  type: "hour" | "day",
  start: Date,
  limit: number,
): Promise<number> {
  const result = await client.query<{ request_count: number }>(
    `INSERT INTO rate_limit_counters (account_id, window_type, window_start, request_count)
     VALUES ($1, $2::rate_window_type, $3, 1)
     ON CONFLICT (account_id, window_type, window_start) DO UPDATE
       SET request_count = rate_limit_counters.request_count + 1, updated_at = now()
       WHERE rate_limit_counters.request_count < $4
     RETURNING request_count`,
    [accountId, type, start, limit],
  );
  if (!result.rowCount) {
    const reset = new Date(start.getTime() + (type === "hour" ? 3_600_000 : 86_400_000));
    const retryAfter = Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000));
    throw errors.rateLimited(
      `${type}_rate_limit_reached`,
      `The account has reached its requests-per-${type} limit.`,
      { "Retry-After": String(retryAfter), "RateLimit-Reset": String(Math.floor(reset.getTime() / 1000)) },
    );
  }
  return result.rows[0]!.request_count;
}

/** Increments both account-wide windows in the caller's transaction. */
export async function consumeRateLimit(client: PoolClient, accountId: string, plan: Plan): Promise<RateLimitState> {
  const hourlyStart = hourStart();
  const dailyStart = dayStart();
  const hourlyUsed = await incrementWindow(client, accountId, "hour", hourlyStart, plan.requests_per_hour);
  const dailyUsed = await incrementWindow(client, accountId, "day", dailyStart, plan.requests_per_day);
  const hourlyReset = new Date(hourlyStart.getTime() + 3_600_000);
  const dailyReset = new Date(dailyStart.getTime() + 86_400_000);
  const remaining = Math.min(plan.requests_per_hour - hourlyUsed, plan.requests_per_day - dailyUsed);
  return {
    hourly: { used: hourlyUsed, limit: plan.requests_per_hour, reset: hourlyReset },
    daily: { used: dailyUsed, limit: plan.requests_per_day, reset: dailyReset },
    headers: {
      "RateLimit-Limit": String(plan.requests_per_hour),
      "RateLimit-Remaining": String(Math.max(0, remaining)),
      "RateLimit-Reset": String(Math.floor(hourlyReset.getTime() / 1000)),
    },
  };
}

export interface ReservationResult {
  reservationId?: string;
  credits: number;
  overageCredits: number;
}

export async function reserveCredits(
  client: PoolClient,
  input: {
    accountId: string;
    apiKeyId: string;
    generationId: string;
    plan: Plan;
    period: UsagePeriod;
    credits: number;
    isTestJob: boolean;
  },
): Promise<ReservationResult> {
  if (input.isTestJob) return { credits: 0, overageCredits: 0 };
  const alreadyCommittedOrReserved = input.period.settled_credits + input.period.reserved_credits;
  const projected = alreadyCommittedOrReserved + input.credits;
  if (!input.plan.overage_allowed && projected > input.plan.monthly_credits) {
    throw errors.rateLimited("monthly_allowance_exhausted", "The account has insufficient monthly credits for this generation.");
  }
  // A reservation can cross the included-credit boundary, but only the portion
  // introduced by *this* reservation is billable overage. Recording the entire
  // projected excess here would charge it again on every later Growth request.
  const overageCredits = Math.max(0, projected - input.plan.monthly_credits)
    - Math.max(0, alreadyCommittedOrReserved - input.plan.monthly_credits);
  const reservation = await client.query<{ id: string }>(
    `INSERT INTO usage_reservations (account_id, usage_period_id, generation_id, credits, is_overage)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [input.accountId, input.period.id, input.generationId, input.credits, overageCredits > 0],
  );
  const reservationId = reservation.rows[0]!.id;
  await client.query("UPDATE usage_periods SET reserved_credits = reserved_credits + $1 WHERE id = $2", [input.credits, input.period.id]);
  await client.query(
    `INSERT INTO usage_ledger (account_id, usage_period_id, reservation_id, generation_id, api_key_id, entry_type, credits_delta, note)
     VALUES ($1, $2, $3, $4, $5, 'reservation', $6, 'Credit reservation at job acceptance')`,
    [input.accountId, input.period.id, reservationId, input.generationId, input.apiKeyId, -input.credits],
  );
  if (overageCredits > 0) {
    await client.query(
      `INSERT INTO usage_ledger (account_id, usage_period_id, reservation_id, generation_id, api_key_id, entry_type, credits_delta, note)
       VALUES ($1, $2, $3, $4, $5, 'overage', $6, 'Growth overage reserved')`,
      [input.accountId, input.period.id, reservationId, input.generationId, input.apiKeyId, -overageCredits],
    );
  }
  return { reservationId, credits: input.credits, overageCredits };
}

/** Exactly-once terminal accounting. The generation row must already be locked. */
export async function settleOrReleaseReservation(
  client: PoolClient,
  input: { generationId: string; outcome: "succeeded" | "failed" | "canceled" },
): Promise<void> {
  const reservation = await client.query<{
    id: string; account_id: string; usage_period_id: string; credits: number;
    status: "reserved" | "settled" | "released"; overage_credits: number;
  }>(
    `SELECT r.id, r.account_id, r.usage_period_id, r.credits, r.status,
            COALESCE((SELECT -l.credits_delta FROM usage_ledger l
                      WHERE l.reservation_id = r.id AND l.entry_type = 'overage'), 0) AS overage_credits
       FROM usage_reservations r WHERE r.generation_id = $1 FOR UPDATE`,
    [input.generationId],
  );
  const row = reservation.rows[0];
  if (!row || row.status !== "reserved") return;
  if (input.outcome === "succeeded") {
    await client.query("UPDATE usage_reservations SET status = 'settled', settled_at = now() WHERE id = $1 AND status = 'reserved'", [row.id]);
    await client.query(
      `UPDATE usage_periods SET reserved_credits = reserved_credits - $1, settled_credits = settled_credits + $1,
       overage_credits = overage_credits + $2 WHERE id = $3`,
      [row.credits, row.overage_credits, row.usage_period_id],
    );
    await client.query(
      `INSERT INTO usage_ledger (account_id, usage_period_id, reservation_id, generation_id, entry_type, credits_delta, note)
       VALUES ($1, $2, $3, $4, 'settlement', 0, 'Generation succeeded; reservation settled')`,
      [row.account_id, row.usage_period_id, row.id, input.generationId],
    );
  } else {
    await client.query("UPDATE usage_reservations SET status = 'released', released_at = now() WHERE id = $1 AND status = 'reserved'", [row.id]);
    await client.query("UPDATE usage_periods SET reserved_credits = reserved_credits - $1 WHERE id = $2", [row.credits, row.usage_period_id]);
    await client.query(
      `INSERT INTO usage_ledger (account_id, usage_period_id, reservation_id, generation_id, entry_type, credits_delta, note)
       VALUES ($1, $2, $3, $4, 'release', $5, 'Generation did not succeed; reservation released')`,
      [row.account_id, row.usage_period_id, row.id, input.generationId, row.credits],
    );
  }
}

export async function releaseCapacity(client: PoolClient, generationId: string, accountId: string): Promise<void> {
  const changed = await client.query(
    "UPDATE generations SET capacity_released_at = now() WHERE id = $1 AND capacity_released_at IS NULL RETURNING id",
    [generationId],
  );
  if (changed.rowCount) {
    await client.query("UPDATE accounts SET active_generation_count = GREATEST(0, active_generation_count - 1) WHERE id = $1", [accountId]);
  }
}
