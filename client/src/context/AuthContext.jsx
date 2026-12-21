import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  fetchCurrentUser,
  loginUser,
  logoutUser,
  setAuthHandlers
} from '../services/api';
import { canAccessPage, getPermissionsForRole } from '../utils/permissions';

const DEFAULT_REVOKED_NOTICE = 'Your session has been revoked. Please sign in to continue.';
const MAX_NOTICE_LENGTH = 200;

function formatRevokedNotice(payload) {
  const raw = typeof payload?.message === 'string' ? payload.message.trim() : '';
  if (!raw) {
    return DEFAULT_REVOKED_NOTICE;
  }
  return raw.length > MAX_NOTICE_LENGTH ? `${raw.slice(0, MAX_NOTICE_LENGTH - 3)}...` : raw;
}

const AuthContext = createContext(null);

function createInitialAuthState(initialState = null) {
  return {
    authLoading: initialState ? false : true,
    authenticated: Boolean(initialState?.authenticated),
    authRequired: initialState?.authRequired !== undefined ? Boolean(initialState.authRequired) : true,
    user: initialState?.user || null,
    principalType: initialState?.principalType || (initialState?.authenticated && initialState?.user ? 'user' : null),
    sessionError: initialState?.sessionError || '',
    authNotice: initialState?.authNotice || '',
    forbiddenMessage: initialState?.forbiddenMessage || ''
  };
}

/**
 * Coordinates authentication restoration, login, logout, and global 401/403 updates
 * with AbortController cancellation and monotonic request sequencing to eliminate race conditions.
 */
export function createAuthSessionController({
  applyState,
  fetchCurrentUserFn = fetchCurrentUser,
  loginUserFn = loginUser,
  logoutUserFn = logoutUser
}) {
  let requestSeq = 0;
  let restoreController = null;
  let active = true;

  const abortPending = () => {
    if (restoreController) {
      restoreController.abort();
      restoreController = null;
    }
  };

  const isCurrent = (seq) => active && seq === requestSeq;

  const update = (patchOrUpdater) => {
    if (!active) return;
    applyState(patchOrUpdater);
  };

  const restoreSession = async (options = {}) => {
    const silent = Boolean(options && options.silent === true);
    const revokedNotice =
      typeof options?.revokedNotice === 'string' ? options.revokedNotice.trim() : '';
    abortPending();

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    restoreController = controller;
    const seq = ++requestSeq;

    update((prev) => ({
      ...prev,
      authLoading: silent ? prev.authLoading : true,
      sessionError: ''
    }));

    try {
      const res = await fetchCurrentUserFn(controller ? { signal: controller.signal } : {});
      if (!isCurrent(seq) || controller?.signal?.aborted) {
        return null;
      }

      const data = res?.data || {};
      const nextAuthenticated = Boolean(data.authenticated);
      const nextAuthRequired = data.authRequired !== undefined ? Boolean(data.authRequired) : true;
      const nextUser = nextAuthenticated ? data.user || null : null;

      update((prev) => {
        const expiredDuringSilentCheck =
          silent && prev.authenticated && !nextAuthenticated && nextAuthRequired;
        const nextNotice = revokedNotice
          ? {
              forbiddenMessage: '',
              authNotice: revokedNotice
            }
          : expiredDuringSilentCheck
            ? {
                forbiddenMessage: '',
                authNotice: 'Session expired. Please sign in to continue.'
              }
            : {};

        return {
          ...prev,
          authLoading: false,
          authenticated: nextAuthenticated,
          authRequired: nextAuthRequired,
          user: nextUser,
          principalType: data.principalType || (nextAuthenticated ? 'user' : null),
          sessionError: '',
          ...nextNotice
        };
      });

      return {
        authenticated: nextAuthenticated,
        authRequired: nextAuthRequired,
        user: nextUser
      };
    } catch (err) {
      if (err?.aborted || controller?.signal?.aborted || !isCurrent(seq)) {
        return null;
      }

      update((prev) => ({
        ...prev,
        authLoading: false,
        authenticated: false,
        authRequired: true,
        user: null,
        principalType: null,
        forbiddenMessage: '',
        ...(revokedNotice ? { authNotice: revokedNotice } : {}),
        sessionError: err?.message || 'Unable to verify authentication session.'
      }));

      return {
        authenticated: false,
        authRequired: true,
        user: null,
        error: err
      };
    } finally {
      if (restoreController === controller) {
        restoreController = null;
      }
      if (isCurrent(seq)) {
        update((prev) => (prev.authLoading ? { ...prev, authLoading: false } : prev));
      }
    }
  };

  const login = async ({ identifier, password }) => {
    abortPending();
    const seq = ++requestSeq;

    update((prev) => ({
      ...prev,
      authNotice: '',
      forbiddenMessage: '',
      sessionError: ''
    }));

    const cleanIdentifier = String(identifier || '').trim();
    const payload = cleanIdentifier.includes('@')
      ? { email: cleanIdentifier, password }
      : { username: cleanIdentifier, password };

    try {
      const res = await loginUserFn(payload);
      const nextUser = res?.data?.user || null;

      if (!isCurrent(seq)) {
        return null;
      }

      update((prev) => ({
        ...prev,
        authLoading: false,
        authenticated: Boolean(nextUser),
        user: nextUser,
        principalType: nextUser ? 'user' : null,
        sessionError: '',
        authNotice: '',
        forbiddenMessage: ''
      }));

      return nextUser;
    } catch (err) {
      if (isCurrent(seq)) {
        update((prev) => (prev.authLoading ? { ...prev, authLoading: false } : prev));
      }
      throw err;
    }
  };

  const logout = async () => {
    abortPending();
    const seq = ++requestSeq;

    // Immediately clear client auth state so a slower restoreSession cannot re-authenticate.
    update((prev) => ({
      ...prev,
      authLoading: false,
      authenticated: false,
      user: null,
      principalType: null,
      forbiddenMessage: '',
      sessionError: '',
      authNotice: 'You have been signed out.'
    }));

    try {
      await logoutUserFn();
    } catch (_) {
      // Clear local session state regardless of network result
    }

    if (isCurrent(seq)) {
      update((prev) => ({
        ...prev,
        authLoading: false,
        authenticated: false,
        user: null,
        principalType: null,
        forbiddenMessage: '',
        authNotice: 'You have been signed out.'
      }));
    }
  };

  const handleUnauthorized = (err) => {
    abortPending();
    requestSeq += 1;
    update((prev) => ({
      ...prev,
      authLoading: false,
      authenticated: false,
      user: null,
      principalType: null,
      authRequired: true,
      forbiddenMessage: '',
      authNotice: err?.message || 'Session expired. Please sign in to continue.'
    }));
  };

  const handleForbidden = (err) => {
    update((prev) => ({
      ...prev,
      forbiddenMessage:
        err?.message || 'Access denied: you do not have permission for this operation.'
    }));
  };

  const handleRevoked = (payload) => {
    const revokedNotice = formatRevokedNotice(payload);
    return restoreSession({ silent: true, revokedNotice });
  };

  const activate = () => {
    active = true;
  };

  const cleanup = () => {
    active = false;
    abortPending();
  };

  return {
    restoreSession,
    login,
    logout,
    handleUnauthorized,
    handleForbidden,
    handleRevoked,
    activate,
    cleanup
  };
}

export function AuthProvider({ children, initialState = null }) {
  const [authState, setAuthState] = useState(() => createInitialAuthState(initialState));

  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createAuthSessionController({
      applyState: setAuthState
    });
  }

  useEffect(() => {
    const controller = controllerRef.current;
    controller.activate();
    return () => {
      controller.cleanup();
    };
  }, []);

  const restoreSession = useCallback(
    (options) => controllerRef.current.restoreSession(options),
    []
  );
  const login = useCallback(
    (credentials) => controllerRef.current.login(credentials),
    []
  );
  const logout = useCallback(() => controllerRef.current.logout(), []);
  const handleRevoked = useCallback(
    (payload) => controllerRef.current.handleRevoked(payload),
    []
  );

  useEffect(() => {
    if (!initialState) {
      restoreSession();
    }
  }, [initialState, restoreSession]);

  useEffect(() => {
    setAuthHandlers({
      onUnauthorized: (err) => controllerRef.current.handleUnauthorized(err),
      onForbidden: (err) => controllerRef.current.handleForbidden(err)
    });

    return () => {
      setAuthHandlers({});
    };
  }, []);

  const clearForbidden = useCallback(() => {
    setAuthState((prev) => (prev.forbiddenMessage ? { ...prev, forbiddenMessage: '' } : prev));
  }, []);

  const clearAuthNotice = useCallback(() => {
    setAuthState((prev) => (prev.authNotice ? { ...prev, authNotice: '' } : prev));
  }, []);

  const permissions = useMemo(
    () =>
      getPermissionsForRole(authState.user?.role, {
        authenticated: authState.authenticated,
        authRequired: authState.authRequired
      }),
    [authState.user?.role, authState.authenticated, authState.authRequired]
  );

  const canAccess = useCallback(
    (pageId) => canAccessPage(pageId, permissions),
    [permissions]
  );

  const value = useMemo(
    () => ({
      authLoading: authState.authLoading,
      authenticated: authState.authenticated,
      authRequired: authState.authRequired,
      user: authState.user,
      principalType: authState.principalType,
      sessionError: authState.sessionError,
      authNotice: authState.authNotice,
      forbiddenMessage: authState.forbiddenMessage,
      permissions,
      canAccess,
      restoreSession,
      login,
      logout,
      handleRevoked,
      clearForbidden,
      clearAuthNotice
    }),
    [
      authState,
      permissions,
      canAccess,
      restoreSession,
      login,
      logout,
      handleRevoked,
      clearForbidden,
      clearAuthNotice
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

const FAIL_CLOSED_PERMISSIONS = getPermissionsForRole(null, {
  authenticated: false,
  authRequired: true
});

export const DEFAULT_FALLBACK_AUTH = {
  authLoading: false,
  authenticated: false,
  authRequired: true,
  user: null,
  principalType: null,
  sessionError: '',
  authNotice: '',
  forbiddenMessage: '',
  permissions: FAIL_CLOSED_PERMISSIONS,
  canAccess: (pageId) => canAccessPage(pageId, FAIL_CLOSED_PERMISSIONS),
  restoreSession: async () => null,
  login: async () => null,
  logout: async () => {},
  handleRevoked: async () => null,
  clearForbidden: () => {},
  clearAuthNotice: () => {}
};

export function useAuth() {
  const ctx = useContext(AuthContext);
  return ctx || DEFAULT_FALLBACK_AUTH;
}
