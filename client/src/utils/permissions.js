export const ROLES = ['admin', 'operator', 'viewer', 'device'];

export function getPermissionsForRole(role, { authenticated = false, authRequired = true } = {}) {
  // Open local dev mode (backend AUTH_REQUIRED=false and user not signed in)
  if (!authenticated && !authRequired) {
    return {
      role: 'anonymous',
      canViewDashboard: true,
      canReadTelemetry: true,
      canReadRules: true,
      canCreateEditRules: true,
      canToggleRules: true,
      canDeleteRules: true,
      canReadAlerts: true,
      canManageAlerts: true,
      canManageUsers: false,
      canManageDeviceKeys: false,
      canIngestTelemetry: true
    };
  }

  if (!authenticated) {
    return {
      role: 'anonymous',
      canViewDashboard: false,
      canReadTelemetry: false,
      canReadRules: false,
      canCreateEditRules: false,
      canToggleRules: false,
      canDeleteRules: false,
      canReadAlerts: false,
      canManageAlerts: false,
      canManageUsers: false,
      canManageDeviceKeys: false,
      canIngestTelemetry: false
    };
  }

  if (role === 'admin') {
    return {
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
    };
  }

  if (role === 'operator') {
    return {
      role: 'operator',
      canViewDashboard: true,
      canReadTelemetry: true,
      canReadRules: true,
      canCreateEditRules: true,
      canToggleRules: true,
      canDeleteRules: false,
      canReadAlerts: true,
      canManageAlerts: true,
      canManageUsers: false,
      canManageDeviceKeys: false,
      canIngestTelemetry: true
    };
  }

  if (role === 'viewer') {
    return {
      role: 'viewer',
      canViewDashboard: true,
      canReadTelemetry: true,
      canReadRules: true,
      canCreateEditRules: false,
      canToggleRules: false,
      canDeleteRules: false,
      canReadAlerts: true,
      canManageAlerts: false,
      canManageUsers: false,
      canManageDeviceKeys: false,
      canIngestTelemetry: false
    };
  }

  if (role === 'device') {
    return {
      role: 'device',
      canViewDashboard: false,
      canReadTelemetry: false,
      canReadRules: false,
      canCreateEditRules: false,
      canToggleRules: false,
      canDeleteRules: false,
      canReadAlerts: false,
      canManageAlerts: false,
      canManageUsers: false,
      canManageDeviceKeys: false,
      canIngestTelemetry: true
    };
  }

  return {
    role: String(role || 'unknown'),
    canViewDashboard: false,
    canReadTelemetry: false,
    canReadRules: false,
    canCreateEditRules: false,
    canToggleRules: false,
    canDeleteRules: false,
    canReadAlerts: false,
    canManageAlerts: false,
    canManageUsers: false,
    canManageDeviceKeys: false,
    canIngestTelemetry: false
  };
}

export function canAccessPage(pageId, permissions) {
  if (!permissions) return false;
  if (pageId === 'users') return Boolean(permissions.canManageUsers);
  if (pageId === 'device-keys') return Boolean(permissions.canManageDeviceKeys);
  if (['dashboard', 'telemetry', 'rules', 'alerts'].includes(pageId)) {
    return Boolean(permissions.canViewDashboard);
  }
  return false;
}
