import React from 'react';
import { Activity, AlertTriangle, Cpu, GitBranch, Server, ArrowRight } from 'lucide-react';
import { StatCard } from '../components/StatCard';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { formatDateTime, formatMetric, formatRelativeTime } from '../utils/formatters';

export function DashboardPage({
  health,
  socketStatus,
  loading,
  error,
  rules,
  telemetryRecords,
  totalDevices,
  alerts,
  totalAlerts,
  openAlertsCount,
  onRetry,
  onNavigate
}) {
  const activeRulesCount = rules.filter((r) => r.isLive || r.active).length;
  const backendLabel = !health
    ? 'Checking...'
    : health.reachable && health.httpStatus === 200
      ? 'Online'
      : health.reachable
        ? 'Degraded'
        : 'Offline';

  const recentTelemetry = telemetryRecords.slice(0, 8);
  const recentAlerts = alerts.slice(0, 6);

  return (
    <div className="stack-lg">
      <ErrorBanner message={error} onRetry={onRetry} />

      <section className="kpi-grid" aria-label="Overview Metrics">
        <StatCard
          title="Observed Devices"
          value={error && telemetryRecords.length === 0 ? '—' : totalDevices}
          subtitle="Unique device IDs in recent telemetry"
          icon={Cpu}
          tone="info"
        />
        <StatCard
          title="Active Rules"
          value={error && rules.length === 0 ? '—' : activeRulesCount}
          subtitle={`${rules.length} total configured rule(s)`}
          icon={GitBranch}
          tone="success"
        />
        <StatCard
          title="Total Alerts"
          value={error && alerts.length === 0 ? '—' : totalAlerts}
          subtitle={`${openAlertsCount} currently open`}
          icon={AlertTriangle}
          tone={openAlertsCount > 0 ? 'warning' : 'default'}
        />
        <StatCard
          title="Backend Status"
          value={backendLabel}
          subtitle={`DB: ${health?.database?.status || 'unknown'} · WS: ${socketStatus}`}
          icon={Server}
          tone={backendLabel === 'Online' ? 'success' : 'danger'}
        />
      </section>

      {loading && telemetryRecords.length === 0 && alerts.length === 0 ? (
        <LoadingState message="Loading dashboard metrics from NexusFlow backend..." />
      ) : (
        <div className="dashboard-grid">
          {/* Recent Telemetry Activity */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Recent Telemetry Activity</h2>
                <p className="panel-subtitle">Latest readings from MongoDB Time-Series &amp; live Socket.IO</p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onNavigate('telemetry')}
              >
                View all
                <ArrowRight size={14} />
              </button>
            </div>

            {recentTelemetry.length === 0 ? (
              <EmptyState
                title="No telemetry readings yet"
                description="Send telemetry to POST /api/telemetry or via Socket.IO telemetry:send to see live readings."
              />
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Device</th>
                      <th>Location</th>
                      <th className="num">Temp (°C)</th>
                      <th className="num">Pressure</th>
                      <th className="num">Vibration</th>
                      <th>Timestamp</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentTelemetry.map((row, idx) => (
                      <tr key={row._id || row.id || `${row.metadata?.deviceId}-${row.timestamp}-${idx}`}>
                        <td>
                          <div className="cell-strong">{row.metadata?.deviceId || '—'}</div>
                          <div className="cell-muted">{row.metadata?.deviceType || '—'}</div>
                        </td>
                        <td>{row.metadata?.location || '—'}</td>
                        <td className="num">{formatMetric(row.temperature, 2)}</td>
                        <td className="num">{formatMetric(row.pressure, 2)}</td>
                        <td className="num">{formatMetric(row.vibration, 3)}</td>
                        <td className="cell-muted">{formatRelativeTime(row.timestamp)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Recent & Live Alerts */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Recent Alerts</h2>
                <p className="panel-subtitle">Updates automatically on Socket.IO alert:new</p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onNavigate('alerts')}
              >
                Manage
                <ArrowRight size={14} />
              </button>
            </div>

            {recentAlerts.length === 0 ? (
              <EmptyState
                title="No alerts recorded"
                description="Alerts appear here automatically when an active rule action threshold triggers."
              />
            ) : (
              <div className="alert-feed">
                {recentAlerts.map((alert) => {
                  const alertId = alert._id || alert.id;
                  return (
                    <div key={alertId} className="alert-feed-item">
                      <div className="alert-feed-top">
                        <div className="badge-group">
                          <StatusBadge value={alert.severity} />
                          <StatusBadge value={alert.status} />
                        </div>
                        <span className="cell-muted">{formatRelativeTime(alert.createdAt || alert.timestamp)}</span>
                      </div>
                      <div className="alert-feed-msg">{alert.message}</div>
                      <div className="alert-feed-meta">
                        <span>Rule: <strong>{alert.ruleName || alert.graphId}</strong></span>
                        <span>Device: <strong>{alert.deviceId}</strong></span>
                        <span>
                          Value: <strong>{formatMetric(alert.triggeredValue, 2)}</strong>
                          {alert.threshold !== null && alert.threshold !== undefined ? ` (≥ ${alert.threshold})` : ''}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Rule Engine Summary */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Configured Visual Rules</h2>
            <p className="panel-subtitle">Live runtime status from GET /api/rules</p>
          </div>
          <div className="cell-muted">
            <Activity size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            {activeRulesCount} active in engine
          </div>
        </div>

        {rules.length === 0 ? (
          <EmptyState
            title="No rules configured"
            description="Create and activate visual rules via POST /api/rules and PATCH /api/rules/:graphId/activate."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Rule Name</th>
                  <th>Graph ID</th>
                  <th>Scope</th>
                  <th>Status</th>
                  <th className="num">Executions</th>
                  <th className="num">Alerts</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule._id || rule.graphId}>
                    <td className="cell-strong">{rule.name}</td>
                    <td><code className="code-tag">{rule.graphId}</code></td>
                    <td className="cell-muted">
                      {rule.scope?.deviceId || 'all'} / {rule.scope?.location || 'all'}
                    </td>
                    <td>
                      <StatusBadge value={rule.isLive ? 'live' : rule.active ? 'active' : 'inactive'} />
                    </td>
                    <td className="num">{rule.runtime?.executionCount ?? 0}</td>
                    <td className="num">{rule.runtime?.alertCount ?? 0}</td>
                    <td className="cell-muted">{formatDateTime(rule.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
