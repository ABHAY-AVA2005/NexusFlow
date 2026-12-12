import React, { useState } from 'react';
import {
  Activity,
  Bell,
  GitBranch,
  LayoutDashboard,
  Menu,
  RefreshCw,
  Wifi,
  WifiOff,
  X
} from 'lucide-react';
import { StatusBadge } from './StatusBadge';

const NAV_ITEMS = [
  { id: 'dashboard', label: 'Overview', icon: LayoutDashboard },
  { id: 'telemetry', label: 'Telemetry', icon: Activity },
  { id: 'rules', label: 'Rules', icon: GitBranch },
  { id: 'alerts', label: 'Alerts', icon: Bell }
];

export function Layout({
  activePage,
  onNavigate,
  health,
  socketStatus,
  openAlertCount,
  onRefresh,
  isRefreshing,
  children
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const handleNavClick = (pageId) => {
    onNavigate(pageId);
    setSidebarOpen(false);
  };

  const backendStatus = !health
    ? 'connecting'
    : health.reachable && health.httpStatus === 200
      ? 'OK'
      : health.reachable
        ? 'ERROR'
        : 'OFFLINE';

  const currentNav = NAV_ITEMS.find((item) => item.id === activePage) || NAV_ITEMS[0];

  return (
    <div className="app-shell">
      {sidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="sidebar-brand">
          <div className="brand-mark">NF</div>
          <div>
            <div className="brand-name">NexusFlow</div>
            <div className="brand-sub">IoT Telemetry &amp; Rules</div>
          </div>
          <button
            type="button"
            className="sidebar-close-btn"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation menu"
          >
            <X size={18} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Primary Navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activePage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${isActive ? 'nav-item-active' : ''}`}
                onClick={() => handleNavClick(item.id)}
              >
                <Icon size={18} />
                <span>{item.label}</span>
                {item.id === 'alerts' && openAlertCount > 0 && (
                  <span className="nav-count">{openAlertCount}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-status-row">
            <span>API Server</span>
            <StatusBadge value={backendStatus} />
          </div>
          <div className="sidebar-status-row">
            <span>MongoDB</span>
            <StatusBadge value={health?.database?.status || 'disconnected'} />
          </div>
          <div className="sidebar-status-row">
            <span>WebSocket</span>
            <StatusBadge value={socketStatus} />
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="menu-toggle-btn"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu size={20} />
            </button>
            <div>
              <h1 className="topbar-title">{currentNav.label}</h1>
              <p className="topbar-subtitle">Real-time industrial telemetry monitoring &amp; rule alerts</p>
            </div>
          </div>

          <div className="topbar-right">
            <div className="connection-pill" title="Backend API status">
              <span className={`dot dot-${backendStatus === 'OK' ? 'green' : backendStatus === 'connecting' ? 'amber' : 'red'}`} />
              <span>API: {backendStatus}</span>
            </div>

            <div className="connection-pill" title="Socket.IO real-time stream">
              {socketStatus === 'connected' ? <Wifi size={14} className="text-success" /> : <WifiOff size={14} className="text-muted" />}
              <span>WS: {socketStatus}</span>
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onRefresh}
              disabled={isRefreshing}
            >
              <RefreshCw size={14} />
              {isRefreshing ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </header>

        <main className="page-content">{children}</main>
      </div>
    </div>
  );
}
