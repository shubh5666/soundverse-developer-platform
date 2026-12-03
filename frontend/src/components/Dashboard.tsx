import { useCallback, useEffect, useState } from 'react';
import { api, RequestError } from '../api';
import type { DashboardData, User } from '../types';
import { GenerationPanel } from './GenerationPanel';
import { KeyPanel } from './KeyPanel';
import { OneTimeSecret } from './OneTimeSecret';
import { WebhookPanel } from './WebhookPanel';
import { TeamPanel } from './TeamPanel';

type Tab = 'overview' | 'keys' | 'generations' | 'webhooks' | 'team';

type DashboardProps = {
  user: User;
  onLoggedOut: () => void;
};

type SecretState = { secret: string; title: string } | undefined;

function formatNumber(value?: number | null): string {
  return value === null || value === undefined ? 'Unlimited' : new Intl.NumberFormat().format(value);
}

function errorMessage(error: unknown): string {
  return error instanceof RequestError ? error.message : 'Could not load the dashboard. Check that the API is running.';
}

function Overview({ data }: { data: DashboardData }) {
  const { account, usage } = data;
  const limits = account.plan_limits;
  const cards = [
    ['Credits used', formatNumber(usage.credits_used)],
    ['Credits used today', formatNumber(usage.daily_usage?.credits_used)],
    ['Credits reserved', formatNumber(usage.credits_reserved)],
    ['Credits remaining', formatNumber(usage.credits_remaining)],
    ['Active generations', formatNumber(usage.active_generations ?? account.active_generation_count)],
  ];

  return (
    <section className="overview">
      <div className="panel plan-card">
        <div>
          <p className="eyebrow">Current plan</p>
          <h2>{account.plan ?? account.plan_id ?? 'Sandbox'}</h2>
          <p className="muted">Account-wide limits apply across all of your API keys.</p>
        </div>
        <dl className="limits-grid">
          <div><dt>Monthly credits</dt><dd>{formatNumber(limits?.monthly_credits ?? usage.allowance)}</dd></div>
          <div><dt>Parallel jobs</dt><dd>{formatNumber(limits?.parallel_generations)}</dd></div>
          <div><dt>Requests / hour</dt><dd>{formatNumber(limits?.requests_per_hour ?? usage.rate_limits?.hourly?.limit)}</dd></div>
          <div><dt>Requests / day</dt><dd>{formatNumber(limits?.requests_per_day ?? usage.rate_limits?.daily?.limit)}</dd></div>
        </dl>
      </div>
      <div className="metric-grid">
        {cards.map(([label, value]) => <article className="metric-card" key={label}><span>{label}</span><strong>{value}</strong></article>)}
      </div>
      <div className="panel usage-breakdown">
        <div>
          <p className="eyebrow">Ledger usage</p>
          <h2>Usage by API key</h2>
          <p className="muted">Settled credits in the current monthly period. Test-key jobs remain at zero credits.</p>
        </div>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Credits used by API key</caption>
            <thead><tr><th>API key</th><th>Credits used</th></tr></thead>
            <tbody>
              {(usage.per_key ?? []).map((key) => <tr key={key.key_id}><td><code>{key.prefix}</code></td><td>{formatNumber(key.credits_used)}</td></tr>)}
              {!(usage.per_key ?? []).length ? <tr><td className="empty" colSpan={2}>No API keys yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </div>
      <div className="panel quickstart-panel">
        <div>
          <p className="eyebrow">Next step</p>
          <h2>Create a test key, then make your first job.</h2>
          <p className="muted">Test keys use the mock provider and do not consume your plan allowance.</p>
        </div>
        <a className="secondary button-link" href="/docs">Open API quickstart</a>
      </div>
    </section>
  );
}

export function Dashboard({ user, onLoggedOut }: DashboardProps) {
  const [data, setData] = useState<DashboardData>();
  const [tab, setTab] = useState<Tab>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [secret, setSecret] = useState<SecretState>();
  const [loggingOut, setLoggingOut] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setData(await api.dashboard());
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const logout = async () => {
    setLoggingOut(true);
    try {
      await api.logout();
    } finally {
      onLoggedOut();
    }
  };

  const revealSecret = (value: string, title: string) => setSecret({ secret: value, title });

  return (
    <main className="dashboard-shell">
      <header className="app-header">
        <a className="wordmark" href="/">sound<span>verse</span></a>
        <nav aria-label="Developer console">
          {(['overview', 'keys', 'generations', 'webhooks', 'team'] as Tab[]).map((item) => (
            <button className={tab === item ? 'nav-active' : ''} key={item} onClick={() => setTab(item)} type="button">
              {item}
            </button>
          ))}
        </nav>
        <div className="user-menu">
          <span title={user.email}>{user.email}</span>
          <button className="text-button" disabled={loggingOut} onClick={() => void logout()} type="button">Sign out</button>
        </div>
      </header>
      <section className="dashboard-content">
        <div className="page-title">
          <div><p className="eyebrow">Developer platform</p><h1>{tab === 'overview' ? 'Your account' : tab[0].toUpperCase() + tab.slice(1)}</h1></div>
          <button className="secondary" disabled={loading} onClick={() => void reload()} type="button">{loading ? 'Loading…' : 'Refresh data'}</button>
        </div>
        {error ? <div className="panel error-state" role="alert"><h2>Unable to load the dashboard</h2><p>{error}</p><button className="primary" onClick={() => void reload()} type="button">Try again</button></div> : null}
        {!error && loading && !data ? <div className="panel loading-state" role="status">Loading your developer account…</div> : null}
        {!error && data ? (
          <>
            {tab === 'overview' ? <Overview data={data} /> : null}
            {tab === 'keys' ? <KeyPanel keys={data.keys} onChanged={reload} onSecret={revealSecret} /> : null}
            {tab === 'generations' ? <GenerationPanel generations={data.generations} onRefresh={reload} refreshing={loading} /> : null}
            {tab === 'webhooks' ? <WebhookPanel onChanged={reload} onSecret={revealSecret} webhooks={data.webhooks} /> : null}
            {tab === 'team' ? <TeamPanel members={data.team} user={user} onChanged={reload} /> : null}
          </>
        ) : null}
      </section>
      {secret ? <OneTimeSecret onClose={() => setSecret(undefined)} secret={secret.secret} title={secret.title} /> : null}
    </main>
  );
}
