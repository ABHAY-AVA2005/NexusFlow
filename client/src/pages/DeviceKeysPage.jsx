import React, { useCallback, useEffect, useState } from 'react';
import { Check, CheckCircle2, Copy, KeyRound, Plus, RefreshCw, ShieldOff, Trash2, X } from 'lucide-react';
import {
  createDeviceKey,
  deleteDeviceKey,
  fetchDeviceKeys,
  revokeDeviceKey
} from '../services/api';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { formatDateTime } from '../utils/formatters';

const INITIAL_FORM = {
  name: '',
  deviceId: 'all',
  deviceType: 'all',
  location: 'all',
  expiresAt: ''
};

export function DeviceKeysPage({ refreshSignal = 0, initialKeys = null, initialSecret = null }) {
  const [keys, setKeys] = useState(() => (Array.isArray(initialKeys) ? initialKeys : []));
  const [loading, setLoading] = useState(() => !Array.isArray(initialKeys));
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  const [form, setForm] = useState(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [busyKeyId, setBusyKeyId] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  // Held in memory only for one-time display immediately after key creation
  const [createdSecret, setCreatedSecret] = useState(initialSecret);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    return () => {
      setCreatedSecret(null);
    };
  }, []);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchDeviceKeys();
      setKeys(Array.isArray(res?.data) ? res.data : []);
    } catch (err) {
      setError(err?.message || 'Failed to load device API keys.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadKeys();
  }, [loadKeys, refreshSignal]);

  const handleCreateKey = async (e) => {
    e.preventDefault();
    setActionError('');
    setNotice('');
    setCopied(false);

    const name = form.name.trim();
    if (!name) {
      setActionError('Device key name is required.');
      return;
    }

    let expiresAtIso;
    if (form.expiresAt) {
      const parsed = new Date(form.expiresAt);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        setActionError('Expiration must be a valid future date and time.');
        return;
      }
      expiresAtIso = parsed.toISOString();
    }

    setSubmitting(true);
    try {
      const res = await createDeviceKey({
        name,
        scope: {
          deviceId: form.deviceId.trim() || 'all',
          deviceType: form.deviceType.trim() || 'all',
          location: form.location.trim() || 'all'
        },
        ...(expiresAtIso ? { expiresAt: expiresAtIso } : {})
      });
      setCreatedSecret(res?.data || null);
      setForm(INITIAL_FORM);
      setNotice(`Created device API key "${name}".`);
      await loadKeys();
    } catch (err) {
      setActionError(err?.message || 'Failed to create device API key.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopySecret = async () => {
    if (!createdSecret?.apiKey || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(createdSecret.apiKey);
      setCopied(true);
    } catch (_) {
      setCopied(false);
    }
  };

  const handleRevoke = async (keyId) => {
    setActionError('');
    setNotice('');
    setBusyKeyId(keyId);
    try {
      await revokeDeviceKey(keyId);
      setNotice(`Revoked device key "${keyId}".`);
      await loadKeys();
    } catch (err) {
      setActionError(err?.message || 'Failed to revoke device API key.');
    } finally {
      setBusyKeyId('');
    }
  };

  const handleDelete = async (keyId) => {
    setActionError('');
    setNotice('');
    setBusyKeyId(keyId);
    try {
      await deleteDeviceKey(keyId);
      setConfirmDeleteId('');
      setNotice(`Deleted device key "${keyId}".`);
      await loadKeys();
    } catch (err) {
      setActionError(err?.message || 'Failed to delete device API key.');
    } finally {
      setBusyKeyId('');
    }
  };

  return (
    <div className="stack-lg">
      {notice && (
        <div className="success-banner" role="status">
          <div className="success-banner-body">
            <CheckCircle2 size={18} />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setNotice('')}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {createdSecret?.apiKey && (
        <div className="secret-reveal-box" role="alert">
          <div className="secret-reveal-header">
            <div>
              <strong>One-Time Device API Key ({createdSecret.name})</strong>
              <p className="cell-muted" style={{ margin: '2px 0 0' }}>
                Copy this key now. For security, only its SHA-256 hash is stored and the raw key cannot be retrieved again.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => {
                setCreatedSecret(null);
                setCopied(false);
              }}
              aria-label="Dismiss secret key"
            >
              <X size={14} />
            </button>
          </div>
          <div className="secret-reveal-value-row">
            <code className="secret-reveal-code">{createdSecret.apiKey}</code>
            <button type="button" className="btn btn-secondary btn-xs" onClick={handleCopySecret}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy Key'}
            </button>
          </div>
        </div>
      )}

      <ErrorBanner message={actionError} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Provision Device-Scoped API Key</h2>
            <p className="panel-subtitle">
              Keys are scoped to specific devices/locations and restricted strictly to telemetry ingestion
            </p>
          </div>
          <span className="badge badge-info">Admin Only</span>
        </div>

        <form className="admin-form-grid" onSubmit={handleCreateKey} noValidate>
          <label className="field">
            <span>Key Name *</span>
            <input
              type="text"
              name="name"
              value={form.name}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="e.g. edge-furnace-01"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Scope: Device ID</span>
            <input
              type="text"
              name="deviceId"
              value={form.deviceId}
              onChange={(e) => setForm((prev) => ({ ...prev, deviceId: e.target.value }))}
              placeholder="all"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Scope: Device Type</span>
            <input
              type="text"
              name="deviceType"
              value={form.deviceType}
              onChange={(e) => setForm((prev) => ({ ...prev, deviceType: e.target.value }))}
              placeholder="all"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Scope: Location</span>
            <input
              type="text"
              name="location"
              value={form.location}
              onChange={(e) => setForm((prev) => ({ ...prev, location: e.target.value }))}
              placeholder="all"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Expires At (Optional)</span>
            <input
              type="datetime-local"
              name="expiresAt"
              value={form.expiresAt}
              onChange={(e) => setForm((prev) => ({ ...prev, expiresAt: e.target.value }))}
              disabled={submitting}
            />
          </label>

          <div className="filter-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
              <Plus size={14} />
              {submitting ? 'Generating...' : 'Generate Key'}
            </button>
          </div>
        </form>
      </section>

      <ErrorBanner message={error} onRetry={loadKeys} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Device API Keys</h2>
            <p className="panel-subtitle">{keys.length} provisioned key(s) (hashed at rest)</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={loadKeys}
            disabled={loading}
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>

        {loading ? (
          <LoadingState message="Loading device API keys..." />
        ) : keys.length === 0 ? (
          <EmptyState
            title="No device API keys provisioned"
            description="Generate a scoped key above for edge gateways or IoT sensors."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name / Key ID</th>
                  <th>Prefix</th>
                  <th>Scope (Device / Type / Location)</th>
                  <th>Status</th>
                  <th>Last Used</th>
                  <th>Expires</th>
                  <th className="actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => {
                  const isExpired = Boolean(k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now());
                  const statusValue = !k.active ? 'revoked' : isExpired ? 'expired' : 'active';
                  const busy = busyKeyId === k.keyId;
                  const confirming = confirmDeleteId === k.keyId;

                  return (
                    <tr key={k.keyId}>
                      <td>
                        <div className="cell-strong">
                          <KeyRound size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                          {k.name}
                        </div>
                        <div className="cell-muted">
                          <code className="code-tag">{k.keyId}</code>
                        </div>
                      </td>
                      <td>
                        <code className="code-tag">{k.keyPrefix}...</code>
                      </td>
                      <td className="cell-muted">
                        {k.scope?.deviceId || 'all'} / {k.scope?.deviceType || 'all'} /{' '}
                        {k.scope?.location || 'all'}
                      </td>
                      <td>
                        <StatusBadge value={statusValue} />
                      </td>
                      <td className="cell-muted">{formatDateTime(k.lastUsedAt)}</td>
                      <td className="cell-muted">{k.expiresAt ? formatDateTime(k.expiresAt) : 'Never'}</td>
                      <td>
                        <div className="row-actions row-actions-wrap">
                          {k.active && !isExpired && (
                            <button
                              type="button"
                              className="btn btn-warning btn-xs"
                              disabled={busy}
                              onClick={() => handleRevoke(k.keyId)}
                            >
                              <ShieldOff size={13} />
                              {busy ? '...' : 'Revoke'}
                            </button>
                          )}

                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={busy}
                                onClick={() => handleDelete(k.keyId)}
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId('')}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-xs"
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(k.keyId)}
                              title={`Delete ${k.keyId}`}
                              aria-label={`Delete ${k.name}`}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
