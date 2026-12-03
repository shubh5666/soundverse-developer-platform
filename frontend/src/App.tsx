import { useEffect, useState } from 'react';
import { api } from './api';
import { AuthScreen } from './components/AuthScreen';
import { Dashboard } from './components/Dashboard';
import type { User } from './types';

export default function App() {
  const [user, setUser] = useState<User>();
  const [checkingSession, setCheckingSession] = useState(true);

  useEffect(() => {
    let current = true;
    void api.me()
      .then((result) => {
        if (current && result.user) setUser(result.user);
      })
      .catch(() => undefined)
      .finally(() => {
        if (current) setCheckingSession(false);
      });
    return () => { current = false; };
  }, []);

  if (checkingSession) return <main className="splash" role="status">Loading Soundverse…</main>;
  if (!user) return <AuthScreen onAuthenticated={setUser} />;
  return <Dashboard onLoggedOut={() => setUser(undefined)} user={user} />;
}
