import React, { useState } from 'react';
import {
  Activity,
  Bell,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  LogIn,
  LogOut,
  Menu,
  RefreshCw,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react';
import { StatusBadge } from './StatusBadge';

const NAV_ITEMS = [
  { id: 'dashboard', label: 'Overview', icon: LayoutDashboard, perm: 'canViewDashboard' },
  { id: 'telemetry', label: 'Telemetry', icon: Activity, perm: 'canReadTelemetry' },
  { id: 'rules', label: 'Rules', icon: GitBranch, perm: 'canReadRules' },
  { id: 'alerts', label: 'Alerts', icon: Bell, perm: 'canReadAlerts' },
  { id: 'users', label: 'Users', icon: Users, perm: 'canManageUsers' },
  { id: 'device-keys', label: 'Device Keys', icon: KeyRound, perm: 'canManageDeviceKeys' }
];

export function Layout({
  activePage,
  onNavigate,
  health,
  socketStatus,
  socketError = null,
  openAlertCount,
  onRefresh,
  isRefreshing,
  user = null,
  authenticated = false,
  permissions = null,
  onLogout,
  onShowLogin,
  children
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const visibleNavItems = NAV_ITEMS.filter((item) => {
    if (!permissions) {
      return !['users', 'device-keys'].includes(item.id);
    }
    return Boolean(permissions[item.perm]);
  });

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

  const currentNav = visibleNavItems.find((item) => item.id === activePage) ||
    NAV_ITEMS.find((item) => item.id === activePage) ||
    NAV_ITEMS[0];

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
          {visibleNavItems.map((item) => {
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
          {authenticated && user ? (
            <div className="sidebar-user-box">
              <div className="sidebar-status-row">
                <span className="sidebar-user-name">{user.username}</span>
                <StatusBadge value={user.role} />
              </div>
              <div className="sidebar-user-email">{user.email}</div>
            </div>
          ) : null}

          <div className="sidebar-status-row">
            <span>API Server</span>
            <StatusBadge value={backendStatus} />
          </div>
          <div className="sidebar-status-row">
            <span>MongoDB</span>
            <StatusBadge value={health?.database?.status || 'disconnected'} />
          </div>
          <div
            className="sidebar-status-row"
            title={socketError ? `Socket.IO error: ${socketError}` : undefined}
          >
            <span>WebSocket</span>
            <StatusBadge value={socketStatus} />
          </div>
          {socketStatus === 'error' && socketError ? (
            <div className="sidebar-socket-error" role="alert">
              {socketError}
            </div>
          ) : null}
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

            <div
              className="connection-pill"
              title={
                socketError
                  ? `Socket.IO error: ${socketError}`
                  : 'Socket.IO real-time stream'
              }
            >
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

            {authenticated && user ? (
              <div className="user-pill">
                <span>{user.username}</span>
                <StatusBadge value={user.role} />
                {typeof onLogout === 'function' && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={onLogout}
                    title="Sign out"
                    aria-label="Sign out"
                  >
                    <LogOut size={14} />
                    Logout
                  </button>
                )}
              </div>
            ) : typeof onShowLogin === 'function' ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onShowLogin}
              >
                <LogIn size={14} />
                Sign In
              </button>
            ) : null}
          </div>
        </header>

        <main className="page-content">{children}</main>
      </div>
    </div>
  );
}
