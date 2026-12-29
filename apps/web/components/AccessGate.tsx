'use client';

import { useState } from 'react';
import { LockIcon, LogoIcon } from './Icons';

export default function AccessGate({ onSuccess }: { onSuccess: () => void }) {
  const [passcode, setPasscode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcode.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode }),
      });
      if (!res.ok) {
        setError('Incorrect passcode. Check COLABGO_WEB_PASSCODE on the server.');
      } else {
        onSuccess();
      }
    } catch {
      setError('Could not reach the server.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate-screen">
      <div className="gate-card">
        <div className="brand-mark" style={{ margin: '0 auto' }}>
          <LogoIcon size={24} />
        </div>
        <h2>Unlock ColabGo</h2>
        <p>
          <LockIcon size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
          This webapp runs models using the owner’s Colab compute credits. Enter the access passcode to continue.
        </p>
        <form onSubmit={submit}>
          <input
            type="password"
            className="text-input"
            placeholder="Access passcode"
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            autoFocus
            autoComplete="current-password"
          />
          {error && <div className="alert alert-error" style={{ marginBottom: 0, textAlign: 'left' }}>{error}</div>}
          <button type="submit" className="btn btn-primary" disabled={busy || !passcode.trim()}>
            {busy ? 'Unlocking…' : 'Continue'}
          </button>
        </form>
      </div>
    </div>
  );
}
