// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UsersPage } from './UsersPage';
import { DeviceKeysPage } from './DeviceKeysPage';
import { AuthProvider } from '../context/AuthContext';
import { getPermissionsForRole } from '../utils/permissions';

function mockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  };
}

describe('Admin Users Password Reset & Device Keys Clipboard UI (RTL + jsdom)', () => {
  const originalFetch = globalThis.fetch;
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete navigator.clipboard;
    }
    vi.restoreAllMocks();
  });

  describe('UsersPage — Admin Password Reset & RBAC', () => {
    const sampleUsers = [
      {
        _id: 'u-admin',
        username: 'admin',
        email: 'admin@nexusflow.local',
        role: 'admin',
        active: true,
        createdAt: '2026-12-10T10:00:00.000Z'
      },
      {
        _id: 'u-op',
        username: 'operator-1',
        email: 'op1@nexusflow.local',
        role: 'operator',
        active: true,
        createdAt: '2026-12-11T10:00:00.000Z'
      }
    ];

    it('blocks unauthorized non-admin users from accessing user management or password reset', () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy;
      const operatorPerms = getPermissionsForRole('operator', { authenticated: true, authRequired: true });

      render(
        <AuthProvider
          initialState={{
            authenticated: true,
            authRequired: true,
            user: { id: 'u-op', username: 'operator-1', role: 'operator' }
          }}
        >
          <UsersPage currentUser={{ id: 'u-op', role: 'operator' }} permissions={operatorPerms} />
        </AuthProvider>
      );

      expect(screen.getByText('Access Forbidden (403)')).toBeInTheDocument();
      expect(screen.queryByText('Create User Account')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Reset Password/i })).not.toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('validates empty, short, and mismatched passwords before submitting', async () => {
      const user = userEvent.setup();
      const patchCalls = [];
      globalThis.fetch = vi.fn(async (url, init) => {
        if (String(url).includes('/api/users') && (!init?.method || init.method === 'GET')) {
          return mockJsonResponse(200, { status: 'success', data: sampleUsers });
        }
        patchCalls.push({ url, init });
        return mockJsonResponse(200, { status: 'success', data: {} });
      });

      const adminPerms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
      render(
        <UsersPage
          currentUser={{ id: 'u-admin', username: 'admin', role: 'admin' }}
          permissions={adminPerms}
        />
      );

      await screen.findByText('operator-1');

      await user.click(screen.getByRole('button', { name: 'Reset password for operator-1' }));
      const dialog = screen.getByRole('dialog', { name: 'Reset User Password' });
      expect(within(dialog).getByText('operator-1')).toBeInTheDocument();

      // 1. Empty fields
      await user.click(within(dialog).getByRole('button', { name: /Update Password/i }));
      expect(
        within(dialog).getByText('New password and password confirmation are required.')
      ).toBeInTheDocument();
      expect(patchCalls).toHaveLength(0);

      // 2. Too short (< 8 chars)
      await user.type(within(dialog).getByLabelText(/New Password \(8/i), 'short1');
      await user.type(within(dialog).getByLabelText(/Confirm New Password/i), 'short1');
      await user.click(within(dialog).getByRole('button', { name: /Update Password/i }));
      expect(
        within(dialog).getByText('Password must be between 8 and 128 characters.')
      ).toBeInTheDocument();
      expect(patchCalls).toHaveLength(0);

      // 3. Mismatched confirmation
      await user.clear(within(dialog).getByLabelText(/New Password \(8/i));
      await user.clear(within(dialog).getByLabelText(/Confirm New Password/i));
      await user.type(within(dialog).getByLabelText(/New Password \(8/i), 'StrongPass123!');
      await user.type(within(dialog).getByLabelText(/Confirm New Password/i), 'DifferentPass123!');
      await user.click(within(dialog).getByRole('button', { name: /Update Password/i }));
      expect(
        within(dialog).getByText('New password and confirmation do not match.')
      ).toBeInTheDocument();
      expect(patchCalls).toHaveLength(0);
    });

    it('submits valid password reset, closes dialog, never persists passwords, and handles API failure cleanly', async () => {
      const user = userEvent.setup();
      let shouldFailPatch = false;
      const patchPayloads = [];

      globalThis.fetch = vi.fn(async (url, init) => {
        if (String(url).includes('/api/users/u-op') && init?.method === 'PATCH') {
          patchPayloads.push(JSON.parse(init.body));
          if (shouldFailPatch) {
            return mockJsonResponse(400, { status: 'error', message: 'Policy rejected password update.' });
          }
          return mockJsonResponse(200, {
            status: 'success',
            data: { _id: 'u-op', username: 'operator-1', email: 'op1@nexusflow.local', role: 'operator' }
          });
        }
        return mockJsonResponse(200, { status: 'success', data: sampleUsers });
      });

      const adminPerms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
      render(
        <UsersPage
          currentUser={{ id: 'u-admin', username: 'admin', role: 'admin' }}
          permissions={adminPerms}
        />
      );

      await screen.findByText('operator-1');

      // Failed password update keeps dialog open with error banner
      shouldFailPatch = true;
      await user.click(screen.getByRole('button', { name: 'Reset password for operator-1' }));
      let dialog = screen.getByRole('dialog', { name: 'Reset User Password' });
      await user.type(within(dialog).getByLabelText(/New Password \(8/i), 'ValidReset123!');
      await user.type(within(dialog).getByLabelText(/Confirm New Password/i), 'ValidReset123!');
      await user.click(within(dialog).getByRole('button', { name: /Update Password/i }));

      expect(await within(dialog).findByText('Policy rejected password update.')).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Reset User Password' })).toBeInTheDocument();

      // Successful password update closes dialog and shows confirmation notice
      shouldFailPatch = false;
      await user.click(within(dialog).getByRole('button', { name: /Update Password/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Reset User Password' })).not.toBeInTheDocument();
      });
      expect(screen.getByText('Password reset successfully for "operator-1".')).toBeInTheDocument();
      expect(patchPayloads).toEqual([
        { password: 'ValidReset123!' },
        { password: 'ValidReset123!' }
      ]);
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);
    });
  });

  describe('DeviceKeysPage — Key Creation, Clipboard Success/Failures & RBAC', () => {
    it('blocks unauthorized users from accessing device key controls', () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy;
      const viewerPerms = getPermissionsForRole('viewer', { authenticated: true, authRequired: true });

      render(<DeviceKeysPage permissions={viewerPerms} />);

      expect(screen.getByText('Access Forbidden (403)')).toBeInTheDocument();
      expect(screen.queryByText('Provision Device-Scoped API Key')).not.toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('creates key, displays one-time secret cleanly without storage persistence, and clears on dismiss', async () => {
      const user = userEvent.setup();
      let keysList = [];

      globalThis.fetch = vi.fn(async (url, init) => {
        if (String(url).endsWith('/api/device-keys') && init?.method === 'POST') {
          const created = {
            keyId: 'dk_001',
            name: 'edge-furnace-01',
            keyPrefix: 'nf_dev_secret01_',
            scope: { deviceId: 'furnace-01', deviceType: 'thermal', location: 'bay-1' },
            active: true,
            apiKey: 'nf_dev_secret01_plain_once_only'
          };
          keysList = [
            {
              keyId: created.keyId,
              name: created.name,
              keyPrefix: created.keyPrefix,
              scope: created.scope,
              active: true
            }
          ];
          return mockJsonResponse(201, { status: 'success', data: created });
        }
        return mockJsonResponse(200, { status: 'success', data: keysList });
      });

      const adminPerms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
      render(<DeviceKeysPage permissions={adminPerms} />);

      await screen.findByText('No device API keys provisioned');

      await user.type(screen.getByPlaceholderText('e.g. edge-furnace-01'), 'edge-furnace-01');
      await user.click(screen.getByRole('button', { name: /Generate Key/i }));

      const secretInput = await screen.findByLabelText('Generated Device API Key');
      expect(secretInput).toHaveValue('nf_dev_secret01_plain_once_only');
      expect(await screen.findByText('edge-furnace-01')).toBeInTheDocument();
      expect(screen.getByText('nf_dev_secret01_...')).toBeInTheDocument();
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);

      // Dismiss hides raw secret immediately
      await user.click(screen.getByRole('button', { name: 'Dismiss secret key' }));
      expect(screen.queryByLabelText('Generated Device API Key')).not.toBeInTheDocument();
    });

    it('handles clipboard success, permission denial, and unavailable clipboard API with manual fallback', async () => {
      const user = userEvent.setup();
      globalThis.fetch = vi.fn(async () => mockJsonResponse(200, { status: 'success', data: [] }));
      const adminPerms = getPermissionsForRole('admin', { authenticated: true, authRequired: true });
      const selectSpy = vi.spyOn(HTMLInputElement.prototype, 'select');

      // 1. Successful copy
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText }
      });

      render(
        <DeviceKeysPage
          permissions={adminPerms}
          initialKeys={[]}
          initialSecret={{ name: 'sensor-a', apiKey: 'nf_dev_copy_test_token' }}
        />
      );

      await user.click(screen.getByRole('button', { name: /Copy Key/i }));
      expect(writeText).toHaveBeenCalledWith('nf_dev_copy_test_token');
      expect(await screen.findByRole('status')).toHaveTextContent(
        /Device API key copied to clipboard/i
      );
      expect(screen.getByRole('button', { name: /Copied/i })).toBeInTheDocument();

      // 2. Clipboard permission denied (NotAllowedError)
      const deniedErr = new Error('Write permission denied');
      deniedErr.name = 'NotAllowedError';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn(async () => { throw deniedErr; }) }
      });

      await user.click(screen.getByRole('button', { name: /Copied|Copy Key/i }));
      expect(
        await screen.findByText(/Clipboard permission was denied/i)
      ).toBeInTheDocument();
      expect(selectSpy).toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Select Key' })).toBeInTheDocument();

      // 3. Unavailable clipboard API
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined
      });

      await user.click(screen.getByRole('button', { name: /Copy Key/i }));
      expect(
        await screen.findByText(/Clipboard API is unavailable/i)
      ).toBeInTheDocument();
      expect(selectSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });
});
