import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, RequestError } from '../api';
import type { User } from '../types';

type Mode = 'login' | 'register';

type AuthScreenProps = {
  onAuthenticated: (user: User) => void;
};

function errorMessage(error: unknown): string {
  return error instanceof RequestError ? error.message : 'Unable to reach the Soundverse API. Please try again.';
}

export function AuthScreen({ onAuthenticated }: AuthScreenProps) {
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [accountName, setAccountName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(undefined);
    setNotice(undefined);
    setLoading(true);
    try {
      if (mode === 'register') {
        const result = await api.register({ email, password, account_name: accountName || undefined });
        const verificationHint = result.verification_url
          ? ` Development verification link: ${result.verification_url}`
          : ' Check the server log for the verification link.';
        setNotice(`Account created. Verify your email before continuing.${verificationHint}`);
        setMode('login');
      } else {
        const result = await api.login({ email, password });
        if (!result.user) throw new Error('The API did not return a user session.');
        onAuthenticated(result.user);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  };

  const isRegistration = mode === 'register';

  return (
    <main className="auth-shell">
      <section className="brand-panel" aria-label="Soundverse Developer Platform">
        <p className="eyebrow">Soundverse AI</p>
        <h1>Music generation your product can trust.</h1>
        <p className="lede">
          Create test keys, manage live access, and monitor asynchronous music jobs from one developer console.
        </p>
        <ul className="feature-list">
          <li>Account-level limits and usage ledger</li>
          <li>One-time API secrets and immediate revocation</li>
          <li>Signed delivery for audio and webhooks</li>
        </ul>
      </section>
      <section className="auth-card" aria-labelledby="auth-title">
        <p className="eyebrow">Developer console</p>
        <h2 id="auth-title">{isRegistration ? 'Create your account' : 'Welcome back'}</h2>
        <p className="muted">
          {isRegistration
            ? 'Start in the Sandbox plan with a safe test key.'
            : 'Sign in to manage your Soundverse developer account.'}
        </p>
        {error ? <p className="alert error" role="alert">{error}</p> : null}
        {notice ? <p className="alert success" role="status">{notice}</p> : null}
        <form className="stack" onSubmit={submit}>
          {isRegistration ? (
            <label>
              Account name <span className="optional">optional</span>
              <input
                autoComplete="organization"
                maxLength={120}
                onChange={(event) => setAccountName(event.target.value)}
                placeholder="Acme Audio"
                value={accountName}
              />
            </label>
          ) : null}
          <label>
            Email address
            <input
              autoComplete="email"
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              required
              type="email"
              value={email}
            />
          </label>
          <label>
            Password
            <input
              autoComplete={isRegistration ? 'new-password' : 'current-password'}
              minLength={12}
              onChange={(event) => setPassword(event.target.value)}
              required
              type="password"
              value={password}
            />
          </label>
          <button className="primary" disabled={loading} type="submit">
            {loading ? 'Working…' : isRegistration ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <p className="switch-auth">
          {isRegistration ? 'Already have an account?' : 'New to Soundverse?'}{' '}
          <button
            className="text-button"
            onClick={() => {
              setMode(isRegistration ? 'login' : 'register');
              setError(undefined);
              setNotice(undefined);
            }}
            type="button"
          >
            {isRegistration ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </section>
    </main>
  );
}
