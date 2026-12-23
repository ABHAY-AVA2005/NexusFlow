import React from 'react';
import { AlertCircle, Inbox, RefreshCw } from 'lucide-react';

export function LoadingState({ message = 'Loading data from backend...' }) {
  return (
    <div className="state-box" role="status">
      <div className="spinner" aria-hidden="true" />
      <p className="state-text">{message}</p>
    </div>
  );
}

export function EmptyState({ title = 'No records found', description }) {
  return (
    <div className="state-box">
      <Inbox size={28} className="state-icon-muted" aria-hidden="true" />
      <p className="state-title">{title}</p>
      {description && <p className="state-text">{description}</p>}
    </div>
  );
}

export function ErrorBanner({ message, details = [], onRetry }) {
  if (!message) return null;
  return (
    <div className="error-banner" role="alert">
      <div className="error-banner-body">
        <AlertCircle size={18} className="error-banner-icon" aria-hidden="true" />
        <div>
          <div className="error-banner-message">{message}</div>
          {Array.isArray(details) && details.length > 0 && (
            <ul className="error-banner-list">
              {details.map((item, idx) => (
                <li key={idx}>{String(item)}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {onRetry && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
          <RefreshCw size={14} />
          Retry
        </button>
      )}
    </div>
  );
}
