/**
 * Authentication Controller
 *
 * Handles user login, logout, and current session inspection using
 * HttpOnly JWT cookies (with optional Bearer support for API clients).
 *
 * @module controllers/auth.controller
 */

const config = require('../config/env');
const User = require('../models/user.model');
const { verifyPassword, signJwt } = require('../services/auth.service');

const buildCookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: Boolean(config.cookieSecure),
  path: '/',
  maxAge: config.jwtExpiresInSeconds * 1000
});

const sanitizeUserResponse = (user) => ({
  id: String(user._id || user.id),
  username: user.username,
  email: user.email,
  role: user.role,
  active: Boolean(user.active),
  lastLoginAt: user.lastLoginAt || null
});

/**
 * Authenticates a user with email or username + password and sets an HttpOnly JWT cookie.
 *
 * @route POST /api/auth/login
 */
const login = async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        status: 'error',
        message: 'Request body must be a valid JSON object.'
      });
    }

    const identifierRaw = body.email !== undefined ? body.email : body.username;
    const identifier = typeof identifierRaw === 'string' ? identifierRaw.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!identifier || !password) {
      return res.status(400).json({
        status: 'error',
        message: 'Email/username and password are required.'
      });
    }

    const lowered = identifier.toLowerCase();
    const user = await User.findOne({
      $or: [{ email: lowered }, { username: identifier }]
    }).select('+passwordHash');

    if (!user || !user.active) {
      return res.status(401).json({
        status: 'error',
        message: 'Invalid credentials.'
      });
    }

    const validPassword = await verifyPassword(password, user.passwordHash);
    if (!validPassword) {
      return res.status(401).json({
        status: 'error',
        message: 'Invalid credentials.'
      });
    }

    user.lastLoginAt = new Date();
    await user.save();

    const token = signJwt({
      sub: String(user._id),
      username: user.username,
      email: user.email,
      role: user.role,
      tv: Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0
    });

    res.cookie(config.authCookieName, token, buildCookieOptions());

    return res.status(200).json({
      status: 'success',
      message: 'Authenticated successfully.',
      data: {
        user: sanitizeUserResponse(user),
        token
      }
    });
  } catch (error) {
    console.error('[AuthController] login error:', error.message);
    next(error);
  }
};

/**
 * Clears the authentication cookie.
 *
 * @route POST /api/auth/logout
 */
const logout = (req, res) => {
  res.clearCookie(config.authCookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(config.cookieSecure),
    path: '/'
  });

  return res.status(200).json({
    status: 'success',
    message: 'Logged out successfully.'
  });
};

/**
 * Returns current authentication status and user principal.
 *
 * @route GET /api/auth/me
 */
const getMe = (req, res) => {
  if (!req.auth || !req.auth.authenticated) {
    return res.status(200).json({
      status: 'success',
      data: {
        authenticated: false,
        authRequired: Boolean(config.authRequired),
        user: null
      }
    });
  }

  return res.status(200).json({
    status: 'success',
    data: {
      authenticated: true,
      authRequired: Boolean(config.authRequired),
      principalType: req.auth.type,
      user: req.auth.user || {
        id: req.auth.userId || null,
        username: req.auth.username || req.auth.name || null,
        email: req.auth.email || null,
        role: req.auth.role
      }
    }
  });
};

module.exports = {
  login,
  logout,
  getMe
};
