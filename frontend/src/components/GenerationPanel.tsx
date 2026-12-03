import type { Generation } from '../types';

type GenerationPanelProps = {
  generations: Generation[];
  onRefresh: () => Promise<void>;
  refreshing: boolean;
};

function formatDate(value?: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

function statusClass(status: string): string {
  if (status === 'succeeded') return 'good-badge';
  if (status === 'failed' || status === 'canceled') return 'bad-badge';
  return 'pending-badge';
}

export function GenerationPanel({ generations, onRefresh, refreshing }: GenerationPanelProps) {
  return (
    <section className="panel" aria-labelledby="generations-title">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">Asynchronous work</p>
          <h2 id="generations-title">Generation history</h2>
          <p className="muted">Jobs use your API key and are processed by a durable worker.</p>
        </div>
        <button className="secondary" disabled={refreshing} onClick={() => void onRefresh()} type="button">
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <caption className="sr-only">Generation history</caption>
          <thead><tr><th>Job</th><th>Prompt</th><th>License</th><th>Status</th><th>Created</th><th>Result</th></tr></thead>
          <tbody>
            {generations.map((job) => (
              <tr key={job.id}>
                <td><code>{job.id}</code><small>{job.output?.duration_sec ? `${job.output.duration_sec}s` : ''}</small></td>
                <td className="prompt-cell">{job.prompt}</td>
                <td>{job.license ?? '—'}</td>
                <td><span className={`badge ${statusClass(job.status)}`}>{job.status}</span></td>
                <td>{formatDate(job.created_at)}</td>
                <td>
                  {job.output?.audio_url ? <a href={job.output.audio_url} rel="noreferrer" target="_blank">Open audio</a> : null}
                  {!job.output?.audio_url && job.failure?.message ? <span className="failure" title={job.failure.code ?? undefined}>{job.failure.message}</span> : null}
                  {!job.output?.audio_url && !job.failure?.message ? '—' : null}
                </td>
              </tr>
            ))}
            {!generations.length ? <tr><td className="empty" colSpan={6}>No generations yet. Use a test key and the quickstart to create one.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
