export type ApiError = {
  error?: {
    code?: string;
    message?: string;
    type?: string;
    request_id?: string;
  };
  message?: string;
};

export type User = {
  id: string;
  email: string;
  email_verified_at?: string | null;
  created_at?: string;
  role?: 'owner' | 'developer';
};

export type TeamMember = {
  id: string;
  email: string;
  display_name: string;
  role: 'owner' | 'developer';
  created_at: string;
};

export type Account = {
  id: string;
  name?: string;
  plan?: string;
  plan_id?: string;
  active_generation_count?: number;
  plan_limits?: {
    monthly_credits?: number;
    parallel_generations?: number;
    requests_per_hour?: number;
    requests_per_day?: number;
    licenses?: string[];
  };
};

export type ApiKey = {
  id: string;
  name?: string;
  prefix: string;
  mode: 'test' | 'live';
  scopes: string[];
  created_at: string;
  last_used_at?: string | null;
  revoked_at?: string | null;
};

export type Generation = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | string;
  prompt: string;
  duration_sec?: number;
  license?: string;
  credits_charged?: number;
  created_at: string;
  completed_at?: string | null;
  output?: {
    audio_url?: string;
    duration_sec?: number;
    format?: string;
  } | null;
  failure?: {
    code?: string | null;
    message?: string | null;
  } | null;
};

export type Usage = {
  period_start?: string;
  period_end?: string;
  credits_used?: number;
  credits_reserved?: number;
  credits_remaining?: number | null;
  credits_overage?: number;
  allowance?: number;
  active_generations?: number;
  daily_usage?: {
    credits_used: number;
  };
  per_key?: Array<{
    key_id: string;
    prefix: string;
    credits_used: number;
  }>;
  rate_limits?: {
    hourly?: { used: number; limit: number; remaining: number };
    daily?: { used: number; limit: number; remaining: number };
  };
};

export type WebhookEndpoint = {
  id: string;
  url: string;
  events: string[];
  created_at: string;
  disabled_at?: string | null;
};

export type DashboardData = {
  account: Account;
  usage: Usage;
  keys: ApiKey[];
  generations: Generation[];
  webhooks: WebhookEndpoint[];
  team: TeamMember[];
};
