import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, RefreshCw, ShieldAlert, UserPlus, Users, X } from 'lucide-react';
import { createUser, fetchUsers, updateUser } from '../services/api';
import { StatusBadge } from '../components/StatusBadge';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { useAuth } from '../context/AuthContext';
import { formatDateTime } from '../utils/formatters';

const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;

const INITIAL_FORM = {
  username: '',
  email: '',
  password: '',
  role: 'viewer',
  active: true
};

const INITIAL_RESET_FORM = {
  newPassword: '',
  confirmPassword: ''
};

export function UsersPage({
  currentUser,
  refreshSignal = 0,
  initialUsers = null,
  permissions: propPermissions
}) {
  const { permissions: ctxPermissions, authenticated } = useAuth();
  const canManageUsers =
    propPermissions !== undefined
      ? Boolean(propPermissions?.canManageUsers)
      : authenticated
        ? Boolean(ctxPermissions?.canManageUsers)
        : Boolean(currentUser?.role === 'admin');

  const [users, setUsers] = useState(() => (Array.isArray(initialUsers) ? initialUsers : []));
  const [loading, setLoading] = useState(() => (canManageUsers ? !Array.isArray(initialUsers) : false));
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [busyUserId, setBusyUserId] = useState('');
  const [resetTarget, setResetTarget] = useState(null);
  const [resetForm, setResetForm] = useState(INITIAL_RESET_FORM);
  const [resetError, setResetError] = useState('');
  const [resetting, setResetting] = useState(false);
  const [pendingRoles, setPendingRoles] = useState(() => {
    const map = {};
    if (Array.isArray(initialUsers)) {
      for (const u of initialUsers) {
        map[u._id || u.id] = u.role;
      }
    }
    return map;
  });

  useEffect(() => {
    return () => {
      setResetForm(INITIAL_RESET_FORM);
      setResetError('');
      setResetTarget(null);
    };
  }, []);

  const loadUsers = useCallback(async () => {
    if (!canManageUsers) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetchUsers();
      const list = Array.isArray(res?.data) ? res.data : [];
      setUsers(list);
      const roleMap = {};
      for (const u of list) {
        roleMap[u._id || u.id] = u.role;
      }
      setPendingRoles(roleMap);
    } catch (err) {
      setError(err?.message || 'Failed to load user accounts.');
    } finally {
      setLoading(false);
    }
  }, [canManageUsers]);

  useEffect(() => {
    if (canManageUsers) {
      loadUsers();
    }
  }, [canManageUsers, loadUsers, refreshSignal]);

  const handleCreateUser = async (e) => {
    e.preventDefault();
    if (!canManageUsers) return;
    setActionError('');
    setNotice('');

    const username = form.username.trim();
    const email = form.email.trim().toLowerCase();
    const password = form.password;

    if (!username || !email || !password) {
      setActionError('Username, email, and password are required.');
      return;
    }
    if (password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
      setActionError(`Password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`);
      return;
    }

    setSubmitting(true);
    try {
      await createUser({
        username,
        email,
        password,
        role: form.role,
        active: form.active
      });
      setForm(INITIAL_FORM);
      setNotice(`Created ${form.role} account for "${username}".`);
      await loadUsers();
    } catch (err) {
      setActionError(err?.message || 'Failed to create user.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateRole = async (userId) => {
    const nextRole = pendingRoles[userId];
    if (!nextRole) return;
    setActionError('');
    setNotice('');
    setBusyUserId(userId);
    try {
      await updateUser(userId, { role: nextRole });
      setNotice(`Updated user role to "${nextRole}".`);
      await loadUsers();
    } catch (err) {
      setActionError(err?.message || 'Failed to update user role.');
    } finally {
      setBusyUserId('');
    }
  };

  const handleToggleActive = async (user) => {
    const id = user._id || user.id;
    setActionError('');
    setNotice('');
    setBusyUserId(id);
    try {
      await updateUser(id, { active: !user.active });
      setNotice(`User "${user.username}" ${!user.active ? 'enabled' : 'disabled'}.`);
      await loadUsers();
    } catch (err) {
      setActionError(err?.message || 'Failed to update user status.');
    } finally {
      setBusyUserId('');
    }
  };

  const openResetModal = (targetUser) => {
    if (!canManageUsers) return;
    const id = String(targetUser._id || targetUser.id);
    setActionError('');
    setNotice('');
    setResetError('');
    setResetForm(INITIAL_RESET_FORM);
    setResetTarget({
      id,
      username: targetUser.username,
      email: targetUser.email,
      role: targetUser.role
    });
  };

  const closeResetModal = () => {
    setResetTarget(null);
    setResetForm(INITIAL_RESET_FORM);
    setResetError('');
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    if (!canManageUsers || !resetTarget?.id) return;

    setResetError('');
    setNotice('');

    const { newPassword, confirmPassword } = resetForm;
    if (!newPassword || !confirmPassword) {
      setResetError('New password and password confirmation are required.');
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LEN || newPassword.length > MAX_PASSWORD_LEN) {
      setResetError(`Password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setResetError('New password and confirmation do not match.');
      return;
    }

    setResetting(true);
    try {
      await updateUser(resetTarget.id, { password: newPassword });
      const targetName = resetTarget.username;
      setResetForm(INITIAL_RESET_FORM);
      setResetError('');
      setResetTarget(null);
      setNotice(`Password reset successfully for "${targetName}".`);
    } catch (err) {
      setResetError(err?.message || 'Failed to reset user password.');
    } finally {
      setResetting(false);
    }
  };

  if (!canManageUsers) {
    return (
      <section className="panel" role="alert">
        <div className="state-box">
          <ShieldAlert size={32} style={{ color: 'var(--danger)' }} aria-hidden="true" />
          <h2 className="state-title">Access Forbidden (403)</h2>
          <p className="state-text">
            Admin privileges are required to manage user accounts or reset user passwords.
          </p>
        </div>
      </section>
    );
  }

  return (
    <div className="stack-lg">
      {notice && (
        <div className="success-banner" role="status">
          <div className="success-banner-body">
            <CheckCircle2 size={18} />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setNotice('')}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <ErrorBanner message={actionError} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Create User Account</h2>
            <p className="panel-subtitle">Provision admin, operator, or viewer accounts via POST /api/users</p>
          </div>
          <span className="badge badge-info">Admin Only</span>
        </div>

        <form className="admin-form-grid" onSubmit={handleCreateUser} noValidate>
          <label className="field">
            <span>Username *</span>
            <input
              type="text"
              name="username"
              value={form.username}
              onChange={(e) => setForm((prev) => ({ ...prev, username: e.target.value }))}
              placeholder="e.g. operator-jane"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Email *</span>
            <input
              type="email"
              name="email"
              value={form.email}
              onChange={(e) => setForm((prev) => ({ ...prev, email: e.target.value }))}
              placeholder="jane@nexusflow.local"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Initial Password (min 8 chars) *</span>
            <input
              type="password"
              name="password"
              value={form.password}
              onChange={(e) => setForm((prev) => ({ ...prev, password: e.target.value }))}
              placeholder="••••••••"
              disabled={submitting}
            />
          </label>

          <label className="field">
            <span>Role</span>
            <select
              name="role"
              value={form.role}
              onChange={(e) => setForm((prev) => ({ ...prev, role: e.target.value }))}
              disabled={submitting}
            >
              <option value="viewer">Viewer (Read-only)</option>
              <option value="operator">Operator (Rules &amp; Alerts)</option>
              <option value="admin">Admin (Full Control)</option>
            </select>
          </label>

          <div className="filter-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
              <UserPlus size={14} />
              {submitting ? 'Creating...' : 'Create User'}
            </button>
          </div>
        </form>
      </section>

      <ErrorBanner message={error} onRetry={loadUsers} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">User Accounts</h2>
            <p className="panel-subtitle">{users.length} account(s) registered in MongoDB</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={loadUsers}
            disabled={loading}
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>

        {loading ? (
          <LoadingState message="Loading user accounts..." />
        ) : users.length === 0 ? (
          <EmptyState
            title="No users found"
            description="Create an account above to grant access to NexusFlow."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Last Login</th>
                  <th>Created</th>
                  <th className="actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const id = String(u._id || u.id);
                  const isSelf = currentUser?.id && String(currentUser.id) === id;
                  const busy = busyUserId === id;
                  const selectedRole = pendingRoles[id] || u.role;
                  const roleChanged = selectedRole !== u.role;

                  const openResetModal = (targetUser) => {
    if (!canManageUsers) return;
    const id = String(targetUser._id || targetUser.id);
    setActionError('');
    setNotice('');
    setResetError('');
    setResetForm(INITIAL_RESET_FORM);
    setResetTarget({
      id,
      username: targetUser.username,
      email: targetUser.email,
      role: targetUser.role
    });
  };

  const closeResetModal = () => {
    setResetTarget(null);
    setResetForm(INITIAL_RESET_FORM);
    setResetError('');
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    if (!canManageUsers || !resetTarget?.id) return;

    setResetError('');
    setNotice('');

    const { newPassword, confirmPassword } = resetForm;
    if (!newPassword || !confirmPassword) {
      setResetError('New password and password confirmation are required.');
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LEN || newPassword.length > MAX_PASSWORD_LEN) {
      setResetError(`Password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setResetError('New password and confirmation do not match.');
      return;
    }

    setResetting(true);
    try {
      await updateUser(resetTarget.id, { password: newPassword });
      const targetName = resetTarget.username;
      setResetForm(INITIAL_RESET_FORM);
      setResetError('');
      setResetTarget(null);
      setNotice(`Password reset successfully for "${targetName}".`);
    } catch (err) {
      setResetError(err?.message || 'Failed to reset user password.');
    } finally {
      setResetting(false);
    }
  };

  if (!canManageUsers) {
    return (
      <section className="panel" role="alert">
        <div className="state-box">
          <ShieldAlert size={32} style={{ color: 'var(--danger)' }} aria-hidden="true" />
          <h2 className="state-title">Access Forbidden (403)</h2>
          <p className="state-text">
            Admin privileges are required to manage user accounts or reset user passwords.
          </p>
        </div>
      </section>
    );
  }

  return (
                    <tr key={id}>
                      <td>
                        <div className="cell-strong">
                          <Users size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                          {u.username}{' '}
                          {isSelf && <span className="badge badge-info">You</span>}
                        </div>
                        <div className="cell-muted">{u.email}</div>
                      </td>
                      <td>
                        <div className="row-actions">
                          <StatusBadge value={u.role} />
                          <select
                            aria-label={`Role for ${u.username}`}
                            className="inline-select"
                            value={selectedRole}
                            disabled={isSelf || busy}
                            onChange={(e) =>
                              setPendingRoles((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                          >
                            <option value="viewer">viewer</option>
                            <option value="operator">operator</option>
                            <option value="admin">admin</option>
                          </select>
                          {roleChanged && !isSelf && (
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={busy}
                              onClick={() => handleUpdateRole(id)}
                            >
                              Save
                            </button>
                          )}
                        </div>
                      </td>
                      <td>
                        <StatusBadge
                          value={u.active ? 'active' : 'inactive'}
                          label={u.active ? 'Active' : 'Disabled'}
                        />
                      </td>
                      <td className="cell-muted">{formatDateTime(u.lastLoginAt)}</td>
                      <td className="cell-muted">{formatDateTime(u.createdAt)}</td>
                      <td>
                        <div className="row-actions row-actions-wrap">
                          {isSelf ? (
                            <span className="cell-muted" title="You cannot disable or demote your own admin session">
                              <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                              Protected
                            </span>
                          ) : (
                            <button
                              type="button"
                              className={`btn btn-xs ${u.active ? 'btn-warning' : 'btn-success'}`}
                              disabled={busy || resetting}
                              onClick={() => handleToggleActive(u)}
                            >
                              {busy ? '...' : u.active ? 'Disable' : 'Enable'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy || resetting}
                            onClick={() => openResetModal(u)}
                            aria-label={`Reset password for ${u.username}`}
                          >
                            <KeyRound size={13} />
                            Reset Password
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {resetTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Reset User Password">
          <div className="modal-card">
            <div className="modal-header">
              <div>
                <h3 className="panel-title">Reset User Password</h3>
                <p className="cell-muted">
                  Set a new password for <strong>{resetTarget.username}</strong> ({resetTarget.email}){' '}
                  <StatusBadge value={resetTarget.role} />
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={closeResetModal}
                disabled={resetting}
                aria-label="Close password reset dialog"
              >
                <X size={18} />
              </button>
            </div>

            <form className="stack-md" onSubmit={handleResetPassword} noValidate>
              <ErrorBanner message={resetError} />

              <label className="field">
                <span>New Password (8–128 chars) *</span>
                <input
                  type="password"
                  name="newPassword"
                  autoComplete="new-password"
                  value={resetForm.newPassword}
                  onChange={(e) =>
                    setResetForm((prev) => ({ ...prev, newPassword: e.target.value }))
                  }
                  placeholder="Enter new password"
                  disabled={resetting}
                />
              </label>

              <label className="field">
                <span>Confirm New Password *</span>
                <input
                  type="password"
                  name="confirmPassword"
                  autoComplete="new-password"
                  value={resetForm.confirmPassword}
                  onChange={(e) =>
                    setResetForm((prev) => ({ ...prev, confirmPassword: e.target.value }))
                  }
                  placeholder="Re-enter new password"
                  disabled={resetting}
                />
              </label>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={closeResetModal}
                  disabled={resetting}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={resetting}>
                  <KeyRound size={14} />
                  {resetting ? 'Updating Password...' : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
