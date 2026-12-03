import { query } from "../db/pool";
import { errors } from "../lib/errors";
import { monthStart } from "./metering";

interface AccountPlanRow {
  id: string;
  name: string;
  plan_id: string;
  active_generation_count: number;
  display_name: string;
  monthly_credits: number;
  parallel_generations: number;
  requests_per_hour: number;
  requests_per_day: number;
  allowed_licenses: string[];
  allow_overage: boolean;
}

async function accountPlan(accountId: string): Promise<AccountPlanRow> {
  const result = await query<AccountPlanRow>(
    `SELECT a.id, a.name, a.plan_id, a.active_generation_count,
            p.display_name, p.monthly_credits, p.parallel_generations,
            p.requests_per_hour, p.requests_per_day, p.allowed_licenses, p.allow_overage
       FROM accounts a JOIN plans p ON p.id = a.plan_id
      WHERE a.id = $1`,
    [accountId],
  );
  const row = result.rows[0];
  if (!row) throw errors.notFound("account_not_found", "The account does not exist.");
  return row;
}

function nextMonthStart(start: string): string {
  const date = new Date(`${start}T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return date.toISOString().slice(0, 10);
}

export async function getAccount(accountId: string) {
  const row = await accountPlan(accountId);
  return {
    id: row.id,
    name: row.name,
    plan: row.display_name,
    plan_id: row.plan_id,
    active_generation_count: row.active_generation_count,
    plan_limits: {
      monthly_credits: row.monthly_credits,
      parallel_generations: row.parallel_generations,
      requests_per_hour: row.requests_per_hour,
      requests_per_day: row.requests_per_day,
      licenses: row.allowed_licenses,
      overage_allowed: row.allow_overage,
    },
  };
}

export async function getUsage(accountId: string) {
  const [account, ledgerResult, dailyLedgerResult, counterResult, perKeyResult] = await Promise.all([
    accountPlan(accountId),
    query<{
      credits_reserved: number; credits_used: number; credits_overage: number;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN l.entry_type = 'reservation' AND r.status = 'reserved' THEN r.credits ELSE 0 END), 0)::integer AS credits_reserved,
         COALESCE(SUM(CASE WHEN l.entry_type = 'reservation' AND r.status = 'settled' THEN r.credits ELSE 0 END), 0)::integer AS credits_used,
         COALESCE(SUM(CASE WHEN l.entry_type = 'overage' AND r.status = 'settled' THEN -l.credits_delta ELSE 0 END), 0)::integer AS credits_overage
       FROM usage_ledger l
       JOIN usage_reservations r ON r.id = l.reservation_id
       JOIN usage_periods p ON p.id = l.usage_period_id
       WHERE l.account_id = $1
         AND p.period_start = $2::date`,
      [accountId, monthStart()],
    ),
    query<{ credits_used: number }>(
      `SELECT COALESCE(SUM(r.credits), 0)::integer AS credits_used
         FROM usage_ledger l
         JOIN usage_reservations r ON r.id = l.reservation_id
        WHERE l.account_id = $1
          AND l.entry_type = 'settlement'
          AND l.created_at >= date_trunc('day', now())
          AND l.created_at < date_trunc('day', now()) + interval '1 day'`,
      [accountId],
    ),
    query<{ window_type: "hour" | "day"; request_count: number }>(
      `SELECT window_type, request_count FROM rate_limit_counters
       WHERE account_id = $1
         AND ((window_type = 'hour' AND window_start = date_trunc('hour', now()))
           OR (window_type = 'day' AND window_start = date_trunc('day', now())))`,
      [accountId],
    ),
    query<{ key_id: string; prefix: string; credits_used: number }>(
      `SELECT k.id AS key_id, k.key_prefix AS prefix,
              COALESCE(SUM(CASE WHEN l.id IS NOT NULL AND p.id IS NOT NULL AND r.status = 'settled' THEN r.credits ELSE 0 END), 0)::integer AS credits_used
         FROM api_keys k
         LEFT JOIN generations g ON g.api_key_id = k.id
         LEFT JOIN usage_reservations r ON r.generation_id = g.id
         LEFT JOIN usage_periods p ON p.id = r.usage_period_id AND p.period_start = $2::date
       LEFT JOIN usage_ledger l ON l.reservation_id = r.id AND l.entry_type = 'reservation'
        WHERE k.account_id = $1 GROUP BY k.id, k.key_prefix ORDER BY credits_used DESC`,
      [accountId, monthStart()],
    ),
  ]);
  const ledger = ledgerResult.rows[0];
  const reserved = ledger?.credits_reserved ?? 0;
  const settled = ledger?.credits_used ?? 0;
  const overage = ledger?.credits_overage ?? 0;
  const current = new Map(counterResult.rows.map((row) => [row.window_type, row.request_count]));
  return {
    period_start: monthStart(),
    period_end: nextMonthStart(monthStart()),
    allowance: account.monthly_credits,
    credits_used: settled,
    credits_reserved: reserved,
    credits_remaining: Math.max(0, account.monthly_credits - settled - reserved),
    credits_overage: overage,
    daily_usage: {
      credits_used: dailyLedgerResult.rows[0]?.credits_used ?? 0,
    },
    active_generations: account.active_generation_count,
    rate_limits: {
      hourly: {
        used: current.get("hour") ?? 0,
        limit: account.requests_per_hour,
        remaining: Math.max(0, account.requests_per_hour - (current.get("hour") ?? 0)),
      },
      daily: {
        used: current.get("day") ?? 0,
        limit: account.requests_per_day,
        remaining: Math.max(0, account.requests_per_day - (current.get("day") ?? 0)),
      },
    },
    per_key: perKeyResult.rows,
  };
}
