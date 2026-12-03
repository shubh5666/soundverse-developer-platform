import type {
  Account,
  ApiError,
  ApiKey,
  DashboardData,
  Generation,
  Usage,
  User,
  WebhookEndpoint,
  TeamMember,
} from './types';

export class RequestError extends Error {
  readonly status: number;
  readonly requestId?: string;

  constructor(status: number, message: string, requestId?: string) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.requestId = requestId;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  const raw = await response.text();
  let payload: T | ApiError | undefined;
  if (raw) {
    try {
      payload = JSON.parse(raw) as T | ApiError;
    } catch {
      payload = { message: raw };
    }
  }
  if (!response.ok) {
    const error = payload as ApiError | undefined;
    throw new RequestError(
      response.status,
      error?.error?.message ?? error?.message ?? `Request failed (${response.status})`,
      error?.error?.request_id,
    );
  }
  return payload as T;
}

function collection<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(record[key])) return record[key] as T[];
    }
    if (Array.isArray(record.data)) return record.data as T[];
  }
  return [];
}

function entity<T>(payload: unknown, keys: string[]): T {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of keys) {
      if (record[key] && typeof record[key] === 'object') return record[key] as T;
    }
  }
  return payload as T;
}

export const api = {
  register: (body: { email: string; password: string; account_name?: string }) =>
    request<{ user?: User; verification_url?: string; message?: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  login: (body: { email: string; password: string }) =>
    request<{ user?: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify(body) }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  me: () => request<{ user?: User; account?: Account }>('/api/auth/me'),
  account: async () => entity<Account>(await request<unknown>('/api/account'), ['account']),
  usage: async () => entity<Usage>(await request<unknown>('/api/usage'), ['usage']),
  keys: async () => collection<ApiKey>(await request<unknown>('/api/keys'), ['keys']),
  createKey: (body: { name: string; mode: 'test' | 'live'; scopes: string[] }) =>
    request<{ key?: ApiKey; secret?: string; api_key?: ApiKey }>('/api/keys', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  rotateKey: (id: string) =>
    request<{ key?: ApiKey; secret?: string; api_key?: ApiKey }>(`/api/keys/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
    }),
  revokeKey: (id: string) => request<void>(`/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  generations: async () =>
    collection<Generation>(await request<unknown>('/api/generations?limit=25'), ['generations', 'jobs']),
  webhooks: async () => collection<WebhookEndpoint>(await request<unknown>('/api/webhooks'), ['webhooks', 'endpoints']),
  createWebhook: (body: { url: string; events: string[] }) =>
    request<{ webhook?: WebhookEndpoint; endpoint?: WebhookEndpoint; secret?: string }>('/api/webhooks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteWebhook: (id: string) => request<void>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  team: async () => collection<TeamMember>(await request<unknown>('/api/team'), ['members']),
  inviteTeamMember: (body: { email: string; role: 'owner' | 'developer' }) => request('/api/team/invitations', {
    method: 'POST', body: JSON.stringify(body),
  }),
  async dashboard(): Promise<DashboardData> {
    const [account, usage, keys, generations, webhooks, team] = await Promise.all([
      this.account(),
      this.usage(),
      this.keys(),
      this.generations(),
      this.webhooks(),
      this.team(),
    ]);
    return { account, usage, keys, generations, webhooks, team };
  },
};
