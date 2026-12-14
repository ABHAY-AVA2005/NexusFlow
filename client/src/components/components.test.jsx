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

describe('NexusFlow React components rendering', () => {
  it('renders StatCard and StatusBadge with expected tones and labels', () => {
    const statHtml = renderToStaticMarkup(
      <StatCard title="Active Rules" value={3} subtitle="5 total" tone="success" />
    );
    expect(statHtml).toContain('Active Rules');
    expect(statHtml).toContain('>3<');
    expect(statHtml).toContain('stat-card-success');

    const badgeHtml = renderToStaticMarkup(<StatusBadge value="critical" />);
    expect(badgeHtml).toContain('badge-critical');
    expect(badgeHtml).toContain('critical');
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

  it('renders Layout navigation, status pills, and open alert badge', () => {
    const html = renderToStaticMarkup(
      <Layout
        activePage="rules"
        onNavigate={() => {}}
        health={{ reachable: true, httpStatus: 200, database: { status: 'connected' } }}
        socketStatus="connected"
        openAlertCount={4}
        onRefresh={() => {}}
      >
        <div>Workspace Body</div>
      </Layout>
    );

    expect(html).toContain('NexusFlow');
    expect(html).toContain('API: OK');
    expect(html).toContain('WS: connected');
    expect(html).toContain('Workspace Body');
    expect(html).toContain('4');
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
});
