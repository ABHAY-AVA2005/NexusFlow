/**
 * Admin User Management Controller
 *
 * Allows admin users to list, create, update roles, and enable/disable accounts.
 *
 * @module controllers/user.controller
 */

const mongoose = require('mongoose');
const User = require('../models/user.model');
const { ALLOWED_ROLES } = require('../models/user.model');
const { hashPassword } = require('../services/auth.service');
const { disconnectUserSockets } = require('../services/socketManager');

/**
 * Lists all users (admin only).
 *
 * @route GET /api/users
 */
const listUsers = async (req, res, next) => {
  try {
    const users = await User.find({}).sort({ createdAt: -1 }).lean();
    return res.status(200).json({
      status: 'success',
      count: users.length,
      data: users
    });
  } catch (error) {
    console.error('[UserController] listUsers error:', error.message);
    next(error);
  }
};

/**
 * Creates a new user account with a hashed password and role (admin only).
 *
 * @route POST /api/users
 */
const createUser = async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        status: 'error',
        message: 'Request body must be a valid JSON object.'
      });
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const role = body.role !== undefined ? String(body.role).trim().toLowerCase() : 'viewer';

    if (!username || !email || !password) {
      return res.status(400).json({
        status: 'error',
        message: 'username, email, and password are required.'
      });
    }

    if (!ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({
        status: 'error',
        message: `Invalid role "${role}". Allowed: ${ALLOWED_ROLES.join(', ')}.`
      });
    }

    let passwordHash;
    try {
      passwordHash = await hashPassword(password);
    } catch (pwErr) {
      return res.status(400).json({
        status: 'error',
        message: pwErr.message
      });
    }

    const user = await User.create({
      username,
      email,
      passwordHash,
      role,
      active: body.active !== undefined ? Boolean(body.active) : true
    });

    return res.status(201).json({
      status: 'success',
      message: 'User created successfully.',
      data: user.toJSON()
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        status: 'error',
        message: 'A user with that email or username already exists.'
      });
    }
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors || {}).map((e) => e.message);
      return res.status(400).json({
        status: 'error',
        message: messages[0] || error.message,
        errors: messages
      });
    }
    console.error('[UserController] createUser error:', error.message);
    next(error);
  }
};

/**
 * Updates a user's role, active status, or password (admin only).
 *
 * @route PATCH /api/users/:id
 */
const updateUser = async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid user ID format.'
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        status: 'error',
        message: 'Request body must be a valid JSON object.'
      });
    }

    const user = await User.findById(id).select('+passwordHash');
    if (!user) {
      return res.status(404).json({
        status: 'error',
        message: `User with id "${id}" not found.`
      });
    }

    const actingUserId = req.auth?.userId ? String(req.auth.userId) : '';
    if (actingUserId && actingUserId === id) {
      if (body.active === false) {
        return res.status(400).json({
          status: 'error',
          message: 'Admins cannot deactivate their own account.'
        });
      }
      if (body.role !== undefined && String(body.role).trim().toLowerCase() !== 'admin') {
        return res.status(400).json({
          status: 'error',
          message: 'Admins cannot demote their own role.'
        });
      }
    }

    const previousRole = user.role;
    const previousActive = user.active;
    let shouldRevokeSockets = false;
    let revocationReason = 'Unauthorized: user session revoked.';

    if (body.role !== undefined) {
      const nextRole = String(body.role).trim().toLowerCase();
      if (!ALLOWED_ROLES.includes(nextRole)) {
        return res.status(400).json({
          status: 'error',
          message: `Invalid role "${nextRole}". Allowed: ${ALLOWED_ROLES.join(', ')}.`
        });
      }
      if (nextRole !== previousRole) {
        shouldRevokeSockets = true;
        revocationReason = 'Unauthorized: user role changed; please reconnect.';
      }
      user.role = nextRole;
    }

    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') {
        return res.status(400).json({
          status: 'error',
          message: 'active must be a boolean.'
        });
      }
      if (body.active === false && previousActive !== false) {
        shouldRevokeSockets = true;
        revocationReason = 'Unauthorized: user account has been disabled.';
      }
      user.active = body.active;
    }

    if (body.password !== undefined) {
      try {
        user.passwordHash = await hashPassword(body.password);
        user.tokenVersion = (Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0) + 1;
        shouldRevokeSockets = true;
        revocationReason = 'Unauthorized: password was reset; please sign in again.';
      } catch (pwErr) {
        return res.status(400).json({
          status: 'error',
          message: pwErr.message
        });
      }
    }

    const saved = await user.save();

    if (shouldRevokeSockets) {
      disconnectUserSockets(String(saved._id), revocationReason);
    }

    return res.status(200).json({
      status: 'success',
      message: 'User updated successfully.',
      data: saved.toJSON()
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors || {}).map((e) => e.message);
      return res.status(400).json({
        status: 'error',
        message: messages[0] || error.message,
        errors: messages
      });
    }
    console.error('[UserController] updateUser error:', error.message);
    next(error);
  }
};

module.exports = {
  listUsers,
  createUser,
  updateUser
};
