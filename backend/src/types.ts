export type ApiKeyMode = "test" | "live";
export type GenerationStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";
export type License = "royalty_free" | "sync" | "full_ownership";
export type AudioFormat = "mp3" | "wav";

export interface ApiPrincipal {
  keyId: string;
  accountId: string;
  mode: ApiKeyMode;
  scopes: string[];
}

export interface DashboardPrincipal {
  userId: string;
  accountId: string;
  sessionId: string;
  email: string;
  role: "owner" | "developer";
}

export interface GenerationInput {
  prompt: string;
  duration_sec: number;
  license: License;
  instrumental?: boolean;
  metadata?: Record<string, unknown>;
}

export interface Plan {
  id: string;
  name: string;
  monthly_credits: number;
  parallel_generations: number;
  requests_per_hour: number;
  requests_per_day: number;
  licenses: License[];
  overage_allowed: boolean;
}
