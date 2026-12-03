import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, RequestError } from '../api';
import type { ApiKey } from '../types';

type KeyPanelProps = {
  keys: ApiKey[];
  onChanged: () => Promise<void>;
  onSecret: (secret: string, title: string) => void;
};

function formatDate(value?: string | null): string {
  return value ? new Date(value).toLocaleString() : 'Never';
}

function friendlyError(error: unknown): string {
  return error instanceof RequestError ? error.message : 'The key operation failed. Please try again.';
}

export function KeyPanel({ keys, onChanged, onSecret }: KeyPanelProps) {
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'test' | 'live'>('test');
  const [writeScope, setWriteScope] = useState(true);
  const [readScope, setReadScope] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const scopes = [writeScope ? 'generations:write' : null, readScope ? 'generations:read' : null].filter(
      (scope): scope is string => Boolean(scope),
    );
    if (!scopes.length) {
      setError('Select at least one API scope.');
      return;
    }
    setError(undefined);
    setWorking(true);
    try {
      const result = await api.createKey({ name: name || `${mode} key`, mode, scopes });
      if (!result.secret) throw new Error('The API did not return the new secret.');
      onSecret(result.secret, 'Your new API key');
      setName('');
      await onChanged();
    } catch (caught) {
      setError(friendlyError(caught));
    } finally {
      setWorking(false);
    }
  };

  const rotate = async (key: ApiKey) => {
    setError(undefined);
    setWorking(true);
    try {
      const result = await api.rotateKey(key.id);
      if (!result.secret) throw new Error('The API did not return the replacement secret.');
      onSecret(result.secret, `Replacement for ${key.prefix}`);
      await onChanged();
    } catch (caught) {
      setError(friendlyError(caught));
    } finally {
      setWorking(false);
    }
  };

  const revoke = async (key: ApiKey) => {
    if (!window.confirm(`Revoke ${key.prefix}? It will fail on its next request.`)) return;
    setError(undefined);
    setWorking(true);
    try {
      await api.revokeKey(key.id);
      await onChanged();
    } catch (caught) {
      setError(friendlyError(caught));
    } finally {
      setWorking(false);
    }
  };

  return (
    <section className="panel split-panel" aria-labelledby="keys-title">
      <div>
        <p className="eyebrow">Authentication</p>
        <h2 id="keys-title">API keys</h2>
        <p className="muted">Secrets appear once. Rotation leaves the current key active until you revoke it.</p>
        {error ? <p className="alert error" role="alert">{error}</p> : null}
        <form className="key-form" onSubmit={create}>
          <label>
            Key name
            <input maxLength={120} onChange={(event) => setName(event.target.value)} placeholder="Local development" value={name} />
          </label>
          <label>
            Mode
            <select onChange={(event) => setMode(event.target.value as 'test' | 'live')} value={mode}>
              <option value="test">Test — mock provider, no credit usage</option>
              <option value="live">Live — provider and plan metering</option>
            </select>
          </label>
          <fieldset>
            <legend>Scopes</legend>
            <label className="checkbox"><input checked={writeScope} onChange={(event) => setWriteScope(event.target.checked)} type="checkbox" /> Generate music</label>
            <label className="checkbox"><input checked={readScope} onChange={(event) => setReadScope(event.target.checked)} type="checkbox" /> Read jobs and usage</label>
          </fieldset>
          <button className="primary" disabled={working} type="submit">Create key</button>
        </form>
      </div>
      <div className="table-wrap">
        <table>
          <caption className="sr-only">API keys</caption>
          <thead><tr><th>Key</th><th>Scopes</th><th>Last used</th><th>State</th><th>Actions</th></tr></thead>
          <tbody>
            {keys.map((key) => (
              <tr key={key.id}>
                <td><code>{key.prefix}</code><small>{key.name ?? key.mode}</small></td>
                <td>{key.scopes.join(', ')}</td>
                <td>{formatDate(key.last_used_at)}</td>
                <td><span className={`badge ${key.revoked_at ? 'muted-badge' : 'good-badge'}`}>{key.revoked_at ? 'Revoked' : 'Active'}</span></td>
                <td className="inline-actions">
                  {!key.revoked_at ? <button className="text-button" disabled={working} onClick={() => void rotate(key)} type="button">Rotate</button> : null}
                  {!key.revoked_at ? <button className="danger-button" disabled={working} onClick={() => void revoke(key)} type="button">Revoke</button> : null}
                </td>
              </tr>
            ))}
            {!keys.length ? <tr><td colSpan={5} className="empty">No API keys yet. Create a test key to follow the quickstart.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
