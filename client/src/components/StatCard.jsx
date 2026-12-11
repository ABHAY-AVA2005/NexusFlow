import React from 'react';

export function StatCard({ title, value, subtitle, icon: Icon, tone = 'default' }) {
  return (
    <div className={`stat-card stat-card-${tone}`}>
      <div className="stat-card-header">
        <span className="stat-card-title">{title}</span>
        {Icon && (
          <span className="stat-card-icon" aria-hidden="true">
            <Icon size={18} />
          </span>
        )}
      </div>
      <div className="stat-card-value">{value}</div>
      {subtitle && <div className="stat-card-subtitle">{subtitle}</div>}
    </div>
  );
}
