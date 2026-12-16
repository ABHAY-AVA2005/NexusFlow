import { describe, expect, it } from 'vitest';
import { canAccessPage, getPermissionsForRole } from './permissions';

describe('RBAC permissions helper', () => {
  it('grants full permissions to authenticated admin role', () => {
    const perms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
    expect(perms).toMatchObject({
      role: 'admin',
      canViewDashboard: true,
      canReadTelemetry: true,
      canReadRules: true,
      canCreateEditRules: true,
      canToggleRules: true,
      canDeleteRules: true,
      canReadAlerts: true,
      canManageAlerts: true,
      canManageUsers: true,
      canManageDeviceKeys: true,
      canIngestTelemetry: true
    });
    expect(canAccessPage('users', perms)).toBe(true);
    expect(canAccessPage('device-keys', perms)).toBe(true);
    expect(canAccessPage('rules', perms)).toBe(true);
  });

  it('grants operator rule/alert operational permissions without delete or admin pages', () => {
    const perms = getPermissionsForRole('operator', { authenticated: true, authRequired: true });
    expect(perms.canCreateEditRules).toBe(true);
    expect(perms.canToggleRules).toBe(true);
    expect(perms.canManageAlerts).toBe(true);
    expect(perms.canDeleteRules).toBe(false);
    expect(perms.canManageUsers).toBe(false);
    expect(perms.canManageDeviceKeys).toBe(false);
    expect(canAccessPage('rules', perms)).toBe(true);
    expect(canAccessPage('users', perms)).toBe(false);
    expect(canAccessPage('device-keys', perms)).toBe(false);
  });

  it('restricts viewer to read-only dashboard access', () => {
    const perms = getPermissionsForRole('viewer', { authenticated: true, authRequired: true });
    expect(perms.canViewDashboard).toBe(true);
    expect(perms.canReadTelemetry).toBe(true);
    expect(perms.canReadRules).toBe(true);
    expect(perms.canReadAlerts).toBe(true);
    expect(perms.canCreateEditRules).toBe(false);
    expect(perms.canToggleRules).toBe(false);
    expect(perms.canDeleteRules).toBe(false);
    expect(perms.canManageAlerts).toBe(false);
    expect(perms.canManageUsers).toBe(false);
    expect(perms.canManageDeviceKeys).toBe(false);
    expect(perms.canIngestTelemetry).toBe(false);
    expect(canAccessPage('dashboard', perms)).toBe(true);
    expect(canAccessPage('users', perms)).toBe(false);
  });

  it('blocks device role from all dashboard pages', () => {
    const perms = getPermissionsForRole('device', { authenticated: true, authRequired: true });
    expect(perms.canViewDashboard).toBe(false);
    expect(perms.canIngestTelemetry).toBe(true);
    expect(canAccessPage('dashboard', perms)).toBe(false);
    expect(canAccessPage('telemetry', perms)).toBe(false);
    expect(canAccessPage('rules', perms)).toBe(false);
    expect(canAccessPage('alerts', perms)).toBe(false);
    expect(canAccessPage('users', perms)).toBe(false);
    expect(canAccessPage('device-keys', perms)).toBe(false);
  });

  it('denies all access when unauthenticated and authRequired=true, and preserves open dev mode when authRequired=false', () => {
    const locked = getPermissionsForRole(null, { authenticated: false, authRequired: true });
    expect(locked.canViewDashboard).toBe(false);
    expect(canAccessPage('dashboard', locked)).toBe(false);

    const openDev = getPermissionsForRole(null, { authenticated: false, authRequired: false });
    expect(openDev.canViewDashboard).toBe(true);
    expect(openDev.canCreateEditRules).toBe(true);
    expect(openDev.canManageUsers).toBe(false);
    expect(openDev.canManageDeviceKeys).toBe(false);
  });
});
