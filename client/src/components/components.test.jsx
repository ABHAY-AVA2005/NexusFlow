import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatCard } from './StatCard';
import { StatusBadge } from './StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from './StateNotice';
import { Pagination } from './Pagination';
import { ErrorBoundary } from './ErrorBoundary';
import { Layout } from './Layout';
import { NodePalette } from './rules/NodePalette';
import { NodeConfigPanel } from './rules/NodeConfigPanel';
import { DashboardPage } from '../pages/DashboardPage';
import { LoginPage } from '../pages/LoginPage';
import { UsersPage } from '../pages/UsersPage';
import { DeviceKeysPage } from '../pages/DeviceKeysPage';
import { AlertsPage } from '../pages/AlertsPage';
import { RulesPage } from '../pages/RulesPage';
import { AppShell } from '../App';
import { AuthProvider } from '../context/AuthContext';
import { getPermissionsForRole } from '../utils/permissions';

describe('NexusFlow React components, Auth & RBAC rendering', () => {
  it('renders StatCard and StatusBadge with expected tones and role badges', () => {
    const statHtml = renderToStaticMarkup(
      <StatCard title="Active Rules" value={3} subtitle="5 total" tone="success" />
    );
    expect(statHtml).toContain('Active Rules');
    expect(statHtml).toContain('>3<');
    expect(statHtml).toContain('stat-card-success');

    const badgeHtml = renderToStaticMarkup(<StatusBadge value="critical" />);
    expect(badgeHtml).toContain('badge-critical');
    expect(badgeHtml).toContain('critical');

    expect(renderToStaticMarkup(<StatusBadge value="admin" />)).toContain('badge-critical');
    expect(renderToStaticMarkup(<StatusBadge value="operator" />)).toContain('badge-info');
    expect(renderToStaticMarkup(<StatusBadge value="viewer" />)).toContain('badge-neutral');
    expect(renderToStaticMarkup(<StatusBadge value="revoked" />)).toContain('badge-critical');
  });

  it('renders LoadingState, EmptyState, ErrorBanner, and Pagination cleanly', () => {
    expect(renderToStaticMarkup(<LoadingState message="Loading metrics..." />)).toContain('Loading metrics...');
    expect(renderToStaticMarkup(<EmptyState title="Nothing here" description="Try again" />)).toContain('Nothing here');

    expect(renderToStaticMarkup(<ErrorBanner message="" />)).toBe('');
    const errHtml = renderToStaticMarkup(
      <ErrorBanner message="Request failed" details={['Missing field']} onRetry={() => {}} />
    );
    expect(errHtml).toContain('Request failed');
    expect(errHtml).toContain('Missing field');
    expect(errHtml).toContain('Retry');

    const pageHtml = renderToStaticMarkup(
      <Pagination
        pagination={{ page: 2, totalPages: 4, total: 35, limit: 10, hasPrevPage: true, hasNextPage: true }}
        onPageChange={() => {}}
      />
    );
    expect(pageHtml).toContain('Page 2 of 4');
    expect(pageHtml).toContain('35');
  });

  it('renders Layout navigation with RBAC filtering and authenticated user controls', () => {
    const adminPerms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
    const adminHtml = renderToStaticMarkup(
      <Layout
        activePage="rules"
        onNavigate={() => {}}
        health={{ reachable: true, httpStatus: 200, database: { status: 'connected' } }}
        socketStatus="connected"
        openAlertCount={4}
        onRefresh={() => {}}
        authenticated
        user={{ id: 'u1', username: 'alice', email: 'alice@nexusflow.local', role: 'admin' }}
        permissions={adminPerms}
        onLogout={() => {}}
      >
        <div>Workspace Body</div>
      </Layout>
    );

    expect(adminHtml).toContain('NexusFlow');
    expect(adminHtml).toContain('API: OK');
    expect(adminHtml).toContain('WS: connected');
    expect(adminHtml).toContain('Workspace Body');
    expect(adminHtml).toContain('4');
    expect(adminHtml).toContain('Users');
    expect(adminHtml).toContain('Device Keys');
    expect(adminHtml).toContain('alice');
    expect(adminHtml).toContain('Logout');

    const viewerPerms = getPermissionsForRole('viewer', { authenticated: true, authRequired: true });
    const viewerHtml = renderToStaticMarkup(
      <Layout
        activePage="dashboard"
        onNavigate={() => {}}
        health={{ reachable: true, httpStatus: 200, database: { status: 'connected' } }}
        socketStatus="connected"
        openAlertCount={0}
        onRefresh={() => {}}
        authenticated
        user={{ id: 'u2', username: 'bob', email: 'bob@nexusflow.local', role: 'viewer' }}
        permissions={viewerPerms}
        onLogout={() => {}}
      >
        <div>Viewer Body</div>
      </Layout>
    );

    expect(viewerHtml).toContain('Overview');
    expect(viewerHtml).toContain('bob');
    expect(viewerHtml).not.toContain('>Users<');
    expect(viewerHtml).not.toContain('>Device Keys<');
  });

  it('renders ErrorBoundary children normally when no error occurred', () => {
    const html = renderToStaticMarkup(
      <ErrorBoundary>
        <span>Healthy View</span>
      </ErrorBoundary>
    );
    expect(html).toContain('Healthy View');
  });

  it('renders NodePalette and NodeConfigPanel for rule editing and locked states', () => {
    const paletteHtml = renderToStaticMarkup(<NodePalette disabled={false} onAddNode={() => {}} />);
    expect(paletteHtml).toContain('Source');
    expect(paletteHtml).toContain('Math');
    expect(paletteHtml).toContain('Filter');
    expect(paletteHtml).toContain('Action');

    const emptyCfgHtml = renderToStaticMarkup(
      <NodeConfigPanel node={null} disabled={false} onSave={() => {}} />
    );
    expect(emptyCfgHtml).toContain('Select any node on the canvas');

    const actionCfgHtml = renderToStaticMarkup(
      <NodeConfigPanel
        node={{
          id: 'act-1',
          type: 'action',
          data: {
            label: 'Overheat',
            config: { field: 'temperature', threshold: 90, severity: 'critical', message: 'Hot' }
          }
        }}
        disabled
        onSave={() => {}}
      />
    );
    expect(actionCfgHtml).toContain('Active rules are read-only');
    expect(actionCfgHtml).toContain('Overheat');
  });

  it('renders DashboardPage KPIs, live telemetry rows, alerts, and rules table', () => {
    const html = renderToStaticMarkup(
      <DashboardPage
        health={{ reachable: true, httpStatus: 200, database: { status: 'connected' } }}
        socketStatus="connected"
        loading={false}
        error=""
        rules={[
          {
            graphId: 'overheat-1',
            name: 'Overheat Rule',
            active: true,
            isLive: true,
            scope: { deviceId: 'furnace-1', location: 'bay-a' },
            runtime: { executionCount: 12, alertCount: 2 }
          }
        ]}
        telemetryRecords={[
          {
            _id: 't1',
            timestamp: '2026-12-10T10:00:00.000Z',
            metadata: { deviceId: 'furnace-1', deviceType: 'thermal', location: 'bay-a' },
            temperature: 94.2,
            pressure: 101.4,
            vibration: 0.021
          }
        ]}
        totalDevices={1}
        alerts={[
          {
            _id: 'a1',
            severity: 'critical',
            status: 'open',
            message: 'Temp too high',
            ruleName: 'Overheat Rule',
            deviceId: 'furnace-1',
            triggeredValue: 94.2,
            threshold: 85,
            createdAt: '2026-12-10T10:00:01.000Z'
          }
        ]}
        totalAlerts={1}
        openAlertsCount={1}
        onNavigate={() => {}}
      />
    );

    expect(html).toContain('furnace-1');
    expect(html).toContain('Overheat Rule');
    expect(html).toContain('Temp too high');
    expect(html).toContain('94.20');
  });

  it('renders LoginPage, UsersPage, and DeviceKeysPage interfaces cleanly', () => {
    const loginHtml = renderToStaticMarkup(
      <LoginPage
        onLogin={async () => {}}
        notice="Session expired. Please sign in to continue."
      />
    );
    expect(loginHtml).toContain('Sign In');
    expect(loginHtml).toContain('Email or Username');
    expect(loginHtml).toContain('Session expired');

    const usersHtml = renderToStaticMarkup(
      <UsersPage
        currentUser={{ id: 'u1', username: 'admin', role: 'admin' }}
        initialUsers={[
          { _id: 'u1', username: 'admin', email: 'admin@nexusflow.local', role: 'admin', active: true },
          { _id: 'u2', username: 'op1', email: 'op1@nexusflow.local', role: 'operator', active: true }
        ]}
      />
    );
    expect(usersHtml).toContain('Create User Account');
    expect(usersHtml).toContain('User Accounts');
    expect(usersHtml).toContain('Admin Only');
    expect(usersHtml).toContain('Protected');
    expect(usersHtml).toContain('Disable');

    const keysHtml = renderToStaticMarkup(
      <DeviceKeysPage
        initialSecret={{ name: 'edge-01', apiKey: 'nf_dev_example_once_only' }}
        initialKeys={[
          {
            keyId: 'dk_abc123',
            name: 'edge-01',
            keyPrefix: 'nf_dev_example_',
            scope: { deviceId: 'furnace-01', deviceType: 'furnace', location: 'zone-a' },
            active: true
          }
        ]}
      />
    );
    expect(keysHtml).toContain('Provision Device-Scoped API Key');
    expect(keysHtml).toContain('Device API Keys');
    expect(keysHtml).toContain('Generate Key');
    expect(keysHtml).toContain('One-Time Device API Key (edge-01)');
    expect(keysHtml).toContain('nf_dev_example_once_only');
    expect(keysHtml).toContain('furnace-01 / furnace / zone-a');
    expect(keysHtml).toContain('Revoke');
  });

  it('protects routes in AppShell based on authentication state and RBAC roles', () => {
    // 1. Unauthenticated + authRequired=true -> renders LoginPage
    const unauthHtml = renderToStaticMarkup(
      <AuthProvider initialState={{ authenticated: false, authRequired: true, user: null }}>
        <AppShell />
      </AuthProvider>
    );
    expect(unauthHtml).toContain('Sign In');
    expect(unauthHtml).not.toContain('Configured Visual Rules');

    // 2. Device role -> blocked from dashboard routes (403)
    const deviceHtml = renderToStaticMarkup(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'd1', username: 'edge-01', role: 'device' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );
    expect(deviceHtml).toContain('Dashboard Access Denied (403)');
    expect(deviceHtml).toContain('Sign Out');

    // 3. Operator accessing admin-only Users route -> 403 Access Forbidden
    const operatorUsersHtml = renderToStaticMarkup(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u2', username: 'op', email: 'op@nexusflow.local', role: 'operator' }
        }}
      >
        <AppShell initialPage="users" />
      </AuthProvider>
    );
    expect(operatorUsersHtml).toContain('Access Forbidden (403)');
    expect(operatorUsersHtml).not.toContain('Create User Account');

    // 4. Admin accessing Device Keys route -> renders DeviceKeysPage
    const adminKeysHtml = renderToStaticMarkup(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u1', username: 'admin', email: 'admin@nexusflow.local', role: 'admin' }
        }}
      >
        <AppShell initialPage="device-keys" />
      </AuthProvider>
    );
    expect(adminKeysHtml).toContain('Provision Device-Scoped API Key');
  });

  it('enforces role-based UI controls on RulesPage and AlertsPage', () => {
    const viewerPerms = getPermissionsForRole('viewer', { authenticated: true, authRequired: true });
    const operatorPerms = getPermissionsForRole('operator', { authenticated: true, authRequired: true });

    const viewerRulesHtml = renderToStaticMarkup(
      <RulesPage permissions={viewerPerms} />
    );
    expect(viewerRulesHtml).toContain('Read-only access (Viewer role)');
    expect(viewerRulesHtml).not.toContain('Create Rule');

    const opRulesHtml = renderToStaticMarkup(
      <RulesPage permissions={operatorPerms} />
    );
    expect(opRulesHtml).toContain('Create Rule');
    expect(opRulesHtml).not.toContain('Read-only access (Viewer role)');

    const sampleAlerts = [
      {
        _id: 'a-open-1',
        graphId: 'overheat-1',
        ruleName: 'Overheat Rule',
        deviceId: 'furnace-01',
        location: 'bay-a',
        severity: 'critical',
        status: 'open',
        message: 'Temp exceeded',
        triggeredValue: 95.5,
        threshold: 85,
        createdAt: '2026-12-10T10:00:00.000Z'
      }
    ];

    const viewerAlertsHtml = renderToStaticMarkup(
      <AlertsPage permissions={viewerPerms} initialAlerts={sampleAlerts} />
    );
    expect(viewerAlertsHtml).toContain('Alert History');
    expect(viewerAlertsHtml).toContain('Details');
    expect(viewerAlertsHtml).not.toContain('Acknowledge</button>');
    expect(viewerAlertsHtml).not.toContain('Resolve</button>');

    const operatorAlertsHtml = renderToStaticMarkup(
      <AlertsPage permissions={operatorPerms} initialAlerts={sampleAlerts} />
    );
    expect(operatorAlertsHtml).toContain('Acknowledge</button>');
    expect(operatorAlertsHtml).toContain('Resolve</button>');
  });
});
