/**
 * Authentication Routes
 *
 * - POST /api/auth/login
 * - POST /api/auth/logout
 * - GET  /api/auth/me
 *
 * @module routes/auth.routes
 */

const express = require('express');
const router = express.Router();
const config = require('../config/env');
const { login, logout, getMe } = require('../controllers/auth.controller');
const { authenticateRequest, createRateLimiter } = require('../middleware/security');

const authRateLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxRequests: config.rateLimitAuthMax,
  keyPrefix: 'http:auth:',
  skip: () => !config.rateLimitEnabled
});

router.post('/login', authRateLimiter, login);
router.post('/logout', logout);
router.get('/me', authenticateRequest({ required: false, allowInvalidAsAnonymous: true }), getMe);

router.stopRateLimiter = () => authRateLimiter.stop();

module.exports = router;
