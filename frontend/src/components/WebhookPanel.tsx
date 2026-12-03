import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, RequestError } from '../api';
import type { WebhookEndpoint } from '../types';

type WebhookPanelProps = {
  webhooks: WebhookEndpoint[];
  onChanged: () => Promise<void>;
  onSecret: (secret: string, title: string) => void;
};

function errorMessage(error: unknown): string {
  return error instanceof RequestError ? error.message : 'The webhook request failed. Please try again.';
}

export function WebhookPanel({ webhooks, onChanged, onSecret }: WebhookPanelProps) {
  const [url, setUrl] = useState('');
  const [succeeded, setSucceeded] = useState(true);
  const [failed, setFailed] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const events = [succeeded ? 'generation.succeeded' : null, failed ? 'generation.failed' : null].filter(
      (item): item is string => Boolean(item),
    );
    if (!events.length) {
      setError('Choose at least one event.');
      return;
    }
    setWorking(true);
    setError(undefined);
    try {
      const result = await api.createWebhook({ url, events });
      if (result.secret) onSecret(result.secret, 'Your webhook signing secret');
      setUrl('');
      await onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setWorking(false);
    }
  };

  const remove = async (webhook: WebhookEndpoint) => {
    if (!window.confirm(`Delete ${webhook.url}? Pending deliveries will stop.`)) return;
    setWorking(true);
    setError(undefined);
    try {
      await api.deleteWebhook(webhook.id);
      await onChanged();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className="panel split-panel" aria-labelledby="webhooks-title">
      <div>
        <p className="eyebrow">Events</p>
        <h2 id="webhooks-title">Webhook endpoints</h2>
        <p className="muted">Endpoints are validated against SSRF rules and deliveries are signed and retried.</p>
        {error ? <p className="alert error" role="alert">{error}</p> : null}
        <form className="key-form" onSubmit={create}>
          <label>
            HTTPS endpoint
            <input onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/soundverse" required type="url" value={url} />
          </label>
          <fieldset>
            <legend>Events</legend>
            <label className="checkbox"><input checked={succeeded} onChange={(event) => setSucceeded(event.target.checked)} type="checkbox" /> Generation succeeded</label>
            <label className="checkbox"><input checked={failed} onChange={(event) => setFailed(event.target.checked)} type="checkbox" /> Generation failed</label>
          </fieldset>
          <button className="primary" disabled={working} type="submit">Register endpoint</button>
        </form>
      </div>
      <div className="webhook-list">
        {webhooks.map((webhook) => (
          <article className="webhook-item" key={webhook.id}>
            <div>
              <a href={webhook.url} rel="noreferrer" target="_blank">{webhook.url}</a>
              <p>{webhook.events.join(' · ')}</p>
            </div>
            <button className="danger-button" disabled={working} onClick={() => void remove(webhook)} type="button">Delete</button>
          </article>
        ))}
        {!webhooks.length ? <p className="empty">No endpoints registered. Add one to receive job completion events.</p> : null}
      </div>
    </section>
  );
}
