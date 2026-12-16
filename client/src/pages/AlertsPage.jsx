import React, { useCallback, useEffect, useState } from 'react';
import { Check, CheckCircle2, Eye, Filter, RotateCcw, X } from 'lucide-react';
import {
  acknowledgeAlert,
  fetchAlertById,
  fetchAlerts,
  resolveAlert
} from '../services/api';
import { Pagination } from '../components/Pagination';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { useAuth } from '../context/AuthContext';
import { formatDateTime, formatMetric } from '../utils/formatters';

const INITIAL_FILTERS = {
  graphId: '',
  deviceId: '',
  severity: '',
  status: '',
  sort: 'newest',
  limit: '20'
};

export function AlertsPage({
  liveAlertEvent,
  refreshSignal,
  onAlertsMutated,
  permissions: propPermissions,
  initialAlerts = null
}) {
  const { permissions: ctxPermissions } = useAuth();
  const permissions = propPermissions || ctxPermissions;
  const canManageAlerts = Boolean(permissions?.canManageAlerts);

  const [draftFilters, setDraftFilters] = useState(INITIAL_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState(INITIAL_FILTERS);
  const [page, setPage] = useState(1);

  const [alerts, setAlerts] = useState(() => (Array.isArray(initialAlerts) ? initialAlerts : []));
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(() => !Array.isArray(initialAlerts));
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pendingActionId, setPendingActionId] = useState(null);

  const [selectedAlert, setSelectedAlert] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const loadAlerts = useCallback(async (targetPage, filters, { silent = false } = {}) => {
    if (!silent) setLoading(true);
    setError('');

    try {
      const res = await fetchAlerts({
        page: targetPage,
        limit: filters.limit,
        sort: filters.sort,
        graphId: filters.graphId,
        deviceId: filters.deviceId,
        severity: filters.severity,
        status: filters.status
      });
      setAlerts(Array.isArray(res.data) ? res.data : []);
      setPagination(res.pagination || null);
    } catch (err) {
      setError(err.message || 'Failed to load alert history.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAlerts(page, appliedFilters);
  }, [loadAlerts, page, appliedFilters, refreshSignal]);

  // Listen for live Socket.IO `alert:new` events and refresh/prepend without page reload
  useEffect(() => {
    if (!liveAlertEvent) return;

    const matchesFilters =
      (!appliedFilters.graphId || liveAlertEvent.graphId === appliedFilters.graphId) &&
      (!appliedFilters.deviceId || liveAlertEvent.deviceId === appliedFilters.deviceId) &&
      (!appliedFilters.severity || liveAlertEvent.severity === appliedFilters.severity) &&
      (!appliedFilters.status || liveAlertEvent.status === appliedFilters.status);

    if (matchesFilters && page === 1 && appliedFilters.sort === 'newest') {
      loadAlerts(1, appliedFilters, { silent: true });
    }
  }, [liveAlertEvent, page, appliedFilters, loadAlerts]);

  const openDetails = async (id) => {
    setDetailLoading(true);
    setDetailError('');
    setSelectedAlert({ _id: id });

    try {
      const res = await fetchAlertById(id);
      setSelectedAlert(res.data || null);
    } catch (err) {
      setDetailError(err.message || 'Failed to load alert details.');
    } finally {
      setDetailLoading(false);
    }
  };

  const handleAcknowledge = async (id) => {
    setActionError('');
    setPendingActionId(id);
    try {
      await acknowledgeAlert(id);
      await loadAlerts(page, appliedFilters);
      if (selectedAlert && (selectedAlert._id || selectedAlert.id) === id) {
        await openDetails(id);
      }
      if (typeof onAlertsMutated === 'function') {
        onAlertsMutated();
      }
    } catch (err) {
      setActionError(err.message || 'Failed to acknowledge alert.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleResolve = async (id) => {
    setActionError('');
    setPendingActionId(id);
    try {
      await resolveAlert(id);
      await loadAlerts(page, appliedFilters);
      if (selectedAlert && (selectedAlert._id || selectedAlert.id) === id) {
        await openDetails(id);
      }
      if (typeof onAlertsMutated === 'function') {
        onAlertsMutated();
      }
    } catch (err) {
      setActionError(err.message || 'Failed to resolve alert.');
    } finally {
      setPendingActionId(null);
    }
  };

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setDraftFilters((prev) => ({ ...prev, [name]: value }));
  };

  const handleApply = (e) => {
    e.preventDefault();
    setPage(1);
    setAppliedFilters({ ...draftFilters });
  };

  const handleReset = () => {
    setDraftFilters(INITIAL_FILTERS);
    setAppliedFilters(INITIAL_FILTERS);
    setPage(1);
  };

  return (
    <div className="stack-lg">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Alert Filters</h2>
            <p className="panel-subtitle">Filter alert history via GET /api/alerts</p>
          </div>
        </div>

        <form className="filter-grid" onSubmit={handleApply}>
          <label className="field">
            <span>Graph ID</span>
            <input
              type="text"
              name="graphId"
              value={draftFilters.graphId}
              onChange={handleInputChange}
              placeholder="e.g. furnace-overheat"
            />
          </label>

          <label className="field">
            <span>Device ID</span>
            <input
              type="text"
              name="deviceId"
              value={draftFilters.deviceId}
              onChange={handleInputChange}
              placeholder="e.g. furnace-01"
            />
          </label>

          <label className="field">
            <span>Severity</span>
            <select name="severity" value={draftFilters.severity} onChange={handleInputChange}>
              <option value="">All Severities</option>
              <option value="critical">Critical</option>
              <option value="warning">Warning</option>
              <option value="info">Info</option>
            </select>
          </label>

          <label className="field">
            <span>Status</span>
            <select name="status" value={draftFilters.status} onChange={handleInputChange}>
              <option value="">All Statuses</option>
              <option value="open">Open</option>
              <option value="acknowledged">Acknowledged</option>
              <option value="resolved">Resolved</option>
            </select>
          </label>

          <label className="field">
            <span>Sort</span>
            <select name="sort" value={draftFilters.sort} onChange={handleInputChange}>
              <option value="newest">Newest First</option>
              <option value="oldest">Oldest First</option>
            </select>
          </label>

          <label className="field">
            <span>Page Size</span>
            <select name="limit" value={draftFilters.limit} onChange={handleInputChange}>
              <option value="10">10</option>
              <option value="20">20</option>
              <option value="50">50</option>
            </select>
          </label>

          <div className="filter-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={loading}>
              <Filter size={14} />
              Apply Filters
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleReset} disabled={loading}>
              <RotateCcw size={14} />
              Reset
            </button>
          </div>
        </form>
      </section>

      <ErrorBanner message={error} onRetry={() => loadAlerts(page, appliedFilters)} />
      <ErrorBanner message={actionError} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Alert History</h2>
            <p className="panel-subtitle">
              {pagination ? `${pagination.total} alert(s) found` : 'Manage rule-triggered alerts'}
            </p>
          </div>
        </div>

        {loading ? (
          <LoadingState message="Loading alerts..." />
        ) : alerts.length === 0 ? (
          <EmptyState
            title="No alerts match the selected filters"
            description="Alerts are generated automatically when active visual rules cross configured thresholds."
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Severity</th>
                    <th>Status</th>
                    <th>Rule / Message</th>
                    <th>Device</th>
                    <th className="num">Triggered</th>
                    <th>Created</th>
                    <th className="actions-col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {alerts.map((alert) => {
                    const id = alert._id || alert.id;
                    const busy = pendingActionId === id;
                    return (
                      <tr key={id}>
                        <td><StatusBadge value={alert.severity} /></td>
                        <td><StatusBadge value={alert.status} /></td>
                        <td>
                          <div className="cell-strong">{alert.ruleName || alert.graphId}</div>
                          <div className="cell-muted">{alert.message}</div>
                        </td>
                        <td>
                          <div className="cell-strong">{alert.deviceId}</div>
                          <div className="cell-muted">{alert.location}</div>
                        </td>
                        <td className="num">
                          <span>{formatMetric(alert.triggeredValue, 2)}</span>
                          {alert.threshold !== null && alert.threshold !== undefined && (
                            <div className="cell-muted">thresh {alert.threshold}</div>
                          )}
                        </td>
                        <td className="cell-muted">{formatDateTime(alert.createdAt)}</td>
                        <td>
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => openDetails(id)}
                              title="View alert details & delivery logs"
                            >
                              <Eye size={13} />
                              Details
                            </button>
                            {canManageAlerts && alert.status === 'open' && (
                              <button
                                type="button"
                                className="btn btn-warning btn-xs"
                                onClick={() => handleAcknowledge(id)}
                                disabled={busy}
                              >
                                <Check size={13} />
                                {busy ? '...' : 'Acknowledge'}
                              </button>
                            )}
                            {canManageAlerts && alert.status !== 'resolved' && (
                              <button
                                type="button"
                                className="btn btn-success btn-xs"
                                onClick={() => handleResolve(id)}
                                disabled={busy}
                              >
                                <CheckCircle2 size={13} />
                                {busy ? '...' : 'Resolve'}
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

            <Pagination
              pagination={pagination}
              onPageChange={(nextPage) => setPage(nextPage)}
              disabled={loading}
            />
          </>
        )}
      </section>

      {selectedAlert && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Alert Details">
          <div className="modal-card">
            <div className="modal-header">
              <div>
                <h3 className="panel-title">Alert Details</h3>
                <p className="cell-muted">ID: {selectedAlert._id || selectedAlert.id}</p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setSelectedAlert(null)}
                aria-label="Close alert details"
              >
                <X size={18} />
              </button>
            </div>

            {detailLoading ? (
              <LoadingState message="Loading alert details..." />
            ) : detailError ? (
              <ErrorBanner message={detailError} onRetry={() => openDetails(selectedAlert._id || selectedAlert.id)} />
            ) : (
              <div className="stack-md">
                <div className="detail-grid">
                  <div>
                    <span className="detail-label">Rule</span>
                    <div className="detail-val">{selectedAlert.ruleName} ({selectedAlert.graphId})</div>
                  </div>
                  <div>
                    <span className="detail-label">Status / Severity</span>
                    <div className="badge-group" style={{ marginTop: 4 }}>
                      <StatusBadge value={selectedAlert.status} />
                      <StatusBadge value={selectedAlert.severity} />
                      <StatusBadge value={selectedAlert.notificationStatus} />
                    </div>
                  </div>
                  <div>
                    <span className="detail-label">Device</span>
                    <div className="detail-val">
                      {selectedAlert.deviceId} ({selectedAlert.deviceType}) — {selectedAlert.location}
                    </div>
                  </div>
                  <div>
                    <span className="detail-label">Measurement</span>
                    <div className="detail-val">
                      {selectedAlert.triggeredField || 'value'}: {formatMetric(selectedAlert.triggeredValue, 2)}
                      {selectedAlert.threshold !== null && selectedAlert.threshold !== undefined
                        ? ` (Threshold: ${selectedAlert.threshold})`
                        : ''}
                    </div>
                  </div>
                  <div>
                    <span className="detail-label">Created At</span>
                    <div className="detail-val">{formatDateTime(selectedAlert.createdAt)}</div>
                  </div>
                  <div>
                    <span className="detail-label">Acknowledged / Resolved</span>
                    <div className="detail-val">
                      Ack: {formatDateTime(selectedAlert.acknowledgedAt)} · Res: {formatDateTime(selectedAlert.resolvedAt)}
                    </div>
                  </div>
                </div>

                <div>
                  <h4 className="detail-section-title">Notification Delivery Logs</h4>
                  {!selectedAlert.deliveryLogs || selectedAlert.deliveryLogs.length === 0 ? (
                    <p className="cell-muted">No notification delivery attempts recorded for this alert.</p>
                  ) : (
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Channel</th>
                            <th>Attempt</th>
                            <th>Status</th>
                            <th>HTTP</th>
                            <th>Destination</th>
                            <th>Time</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedAlert.deliveryLogs.map((log) => (
                            <tr key={log._id || `${log.channel}-${log.attempt}-${log.timestamp}`}>
                              <td>{log.channel}</td>
                              <td>#{log.attempt}</td>
                              <td><StatusBadge value={log.status} /></td>
                              <td>{log.httpStatus ?? '—'}</td>
                              <td className="cell-muted">{log.destination || '—'}</td>
                              <td className="cell-muted">{formatDateTime(log.timestamp)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div className="modal-footer">
                  {canManageAlerts && selectedAlert.status === 'open' && (
                    <button
                      type="button"
                      className="btn btn-warning btn-sm"
                      onClick={() => handleAcknowledge(selectedAlert._id)}
                      disabled={pendingActionId === selectedAlert._id}
                    >
                      <Check size={14} />
                      Acknowledge Alert
                    </button>
                  )}
                  {canManageAlerts && selectedAlert.status !== 'resolved' && (
                    <button
                      type="button"
                      className="btn btn-success btn-sm"
                      onClick={() => handleResolve(selectedAlert._id)}
                      disabled={pendingActionId === selectedAlert._id}
                    >
                      <CheckCircle2 size={14} />
                      Resolve Alert
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setSelectedAlert(null)}
                  >
                    Close
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
