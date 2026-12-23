import React from 'react';

const TONE_MAP = {
  // Alert severities
  critical: 'badge badge-critical',
  warning: 'badge badge-warning',
  info: 'badge badge-info',
  // Alert statuses
  open: 'badge badge-critical',
  acknowledged: 'badge badge-warning',
  resolved: 'badge badge-success',
  // Connection / health statuses
  OK: 'badge badge-success',
  connected: 'badge badge-success',
  live: 'badge badge-success',
  active: 'badge badge-success',
  connecting: 'badge badge-warning',
  ERROR: 'badge badge-critical',
  OFFLINE: 'badge badge-critical',
  disconnected: 'badge badge-neutral',
  inactive: 'badge badge-neutral',
  error: 'badge badge-critical',
  // Notification delivery statuses
  sent: 'badge badge-success',
  success: 'badge badge-success',
  partial: 'badge badge-warning',
  retrying: 'badge badge-warning',
  failed: 'badge badge-critical',
  skipped: 'badge badge-neutral',
  pending: 'badge badge-info',
  // User roles & device keys
  admin: 'badge badge-critical',
  operator: 'badge badge-info',
  viewer: 'badge badge-neutral',
  device: 'badge badge-warning',
  revoked: 'badge badge-critical',
  expired: 'badge badge-warning'
};

export function StatusBadge({ value, label }) {
  const key = value || 'unknown';
  const className = TONE_MAP[key] || 'badge badge-neutral';
  return <span className={className}>{label || String(key)}</span>;
}
