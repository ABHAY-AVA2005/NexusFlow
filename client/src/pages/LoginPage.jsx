import React, { useState } from 'react';
import { Lock, LogIn, Shield } from 'lucide-react';
import { ErrorBanner } from '../components/StateNotice';

export function LoginPage({
  onLogin,
  notice = '',
  sessionError = '',
  onRetrySession,
  onCancel
}) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    const cleanId = identifier.trim();
    if (!cleanId || !password) {
      setError('Email or username and password are required.');
      return;
    }

    setSubmitting(true);
    try {
      await onLogin({ identifier: cleanId, password });
      setPassword('');
    } catch (err) {
      setError(err?.message || 'Sign in failed. Verify your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <div className="login-card panel">
        <div className="login-brand">
          <div className="brand-mark">NF</div>
          <div>
            <h1 className="login-title">NexusFlow</h1>
            <p className="login-subtitle">IoT Telemetry &amp; Visual Rule Engine</p>
          </div>
        </div>

        <div className="login-security-note">
          <Shield size={15} />
          <span>Sign in with your NexusFlow account. Sessions use HttpOnly cookies.</span>
        </div>

        {notice && !error && (
          <div className="info-banner" role="status">
            <span>{notice}</span>
          </div>
        )}

        <ErrorBanner message={sessionError} onRetry={onRetrySession} />
        <ErrorBanner message={error} />

        <form className="stack-md" onSubmit={handleSubmit} noValidate>
          <label className="field">
            <span>Email or Username</span>
            <input
              type="text"
              name="identifier"
              autoComplete="username"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="admin@nexusflow.local"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Password</span>
            <input
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              disabled={submitting}
            />
          </label>

          <div className="login-actions">
            <button type="submit" className="btn btn-primary btn-sm login-submit-btn" disabled={submitting}>
              <LogIn size={15} />
              {submitting ? 'Signing in...' : 'Sign In'}
            </button>

            {typeof onCancel === 'function' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onCancel}
                disabled={submitting}
              >
                <Lock size={14} />
                Back to Dashboard
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
