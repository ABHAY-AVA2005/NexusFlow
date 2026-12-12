import React, { useState } from 'react';

const DEMO_USERS = [
  {
    label: 'Plant Manager',
    email: 'manager@nexusflow.io',
    role: 'Plant Manager',
  },
  {
    label: 'QA & Simulator Eng.',
    email: 'abhishek@nexusflow.io',
    role: 'Dashboard & QA Engineer',
  },
];

export default function LoginPage({ onLogin }) {
  const [email, setEmail] = useState('abhishek@nexusflow.io');
  const [password, setPassword] = useState('nexusflow2026');
  const [role, setRole] = useState('Dashboard & QA Engineer');
  const [error, setError] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!email.trim() || !email.includes('@')) {
      setError('Please enter a valid work email address.');
      return;
    }
    if (password.trim().length < 4) {
      setError('Password must be at least 4 characters.');
      return;
    }

    setError('');
    onLogin({
      email: email.trim(),
      name: email.split('@')[0].replace(/^\w/, (c) => c.toUpperCase()),
      role,
      loggedInAt: new Date().toISOString(),
    });
  };

  const handleQuickDemo = (demo) => {
    setError('');
    onLogin({
      email: demo.email,
      name: demo.email.split('@')[0].replace(/^\w/, (c) => c.toUpperCase()),
      role: demo.role,
      loggedInAt: new Date().toISOString(),
    });
  };

  return (
    <div
    style={{
      height: '100vh',
      boxSizing: 'border-box',
      overflow: 'hidden',
      background: 'radial-gradient(circle at 20% 20%, #0d1b2a 0%, #07111f 65%)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '16px',
      color: '#e0e1dd',
    }}
  >
      <div
        style={{
          width: '100%',
          maxWidth: '420px',
          background: '#0d1b2a',
          border: '1px solid #1e293b',
          borderRadius: '14px',
          padding: '32px',
          boxShadow: '0 20px 50px rgba(0, 0, 0, 0.5)',
        }}
      >
        {/* Brand Header */}
        <div style={{ textAlign: 'center', marginBottom: '24px' }}>
          <div style={{ fontSize: '2rem', marginBottom: '6px' }}>⚡</div>
          <h1 style={{ margin: 0, fontSize: '1.5rem', color: '#f8fafc', fontWeight: 'bold' }}>
            NexusFlow Control
          </h1>
          <p style={{ margin: '6px 0 0 0', fontSize: '0.82rem', color: '#64748b' }}>
            Visual IoT Telemetry & Reactive Rule Engine
          </p>
        </div>

        {/* Error Banner */}
        {error && (
          <div
            style={{
              background: '#ef444422',
              border: '1px solid #ef444466',
              color: '#fca5a5',
              padding: '8px 12px',
              borderRadius: '8px',
              fontSize: '0.8rem',
              marginBottom: '16px',
            }}
          >
            {error}
          </div>
        )}

        {/* Login Form */}
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', color: '#94a3b8', marginBottom: '6px' }}>
              Work Email
            </label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="operator@nexusflow.io"
              style={{
                width: '100%',
                boxSizing: 'border-box',
                background: '#07111f',
                border: '1px solid #334155',
                borderRadius: '8px',
                padding: '10px 12px',
                color: '#f8fafc',
                fontSize: '0.88rem',
                outline: 'none',
              }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', color: '#94a3b8', marginBottom: '6px' }}>
              Password
            </label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              style={{
                width: '100%',
                boxSizing: 'border-box',
                background: '#07111f',
                border: '1px solid #334155',
                borderRadius: '8px',
                padding: '10px 12px',
                color: '#f8fafc',
                fontSize: '0.88rem',
                outline: 'none',
              }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', color: '#94a3b8', marginBottom: '6px' }}>
              Access Role
            </label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              style={{
                width: '100%',
                boxSizing: 'border-box',
                background: '#07111f',
                border: '1px solid #334155',
                borderRadius: '8px',
                padding: '10px 12px',
                color: '#f8fafc',
                fontSize: '0.85rem',
                outline: 'none',
              }}
            >
              <option value="Dashboard & QA Engineer">Dashboard & QA Engineer</option>
              <option value="Plant Manager">Plant Manager</option>
              <option value="System Lead">System Lead</option>
            </select>
          </div>

          <button
            type="submit"
            style={{
              marginTop: '6px',
              background: '#38bdf8',
              color: '#07111f',
              border: 'none',
              borderRadius: '8px',
              padding: '11px',
              fontSize: '0.9rem',
              fontWeight: 'bold',
              cursor: 'pointer',
            }}
          >
            Sign In to Console →
          </button>
        </form>

        {/* One-Click Demo Access */}
        <div style={{ marginTop: '22px', paddingTop: '18px', borderTop: '1px solid #1e293b' }}>
          <div style={{ fontSize: '0.74rem', color: '#64748b', textAlign: 'center', marginBottom: '10px' }}>
            Quick Demo Access
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
            {DEMO_USERS.map((demo) => (
              <button
                key={demo.email}
                type="button"
                onClick={() => handleQuickDemo(demo)}
                style={{
                  background: '#1e293b',
                  color: '#93c5fd',
                  border: '1px solid #334155',
                  borderRadius: '6px',
                  padding: '8px',
                  fontSize: '0.75rem',
                  cursor: 'pointer',
                  fontWeight: '500',
                }}
              >
                {demo.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
