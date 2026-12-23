/**
 * Admin User Management Routes
 *
 * - GET   /api/users
 * - POST  /api/users
 * - PATCH /api/users/:id
 *
 * @module routes/user.routes
 */

const express = require('express');
const router = express.Router();
const { listUsers, createUser, updateUser } = require('../controllers/user.controller');
const { authenticateRequest, requireRoles } = require('../middleware/security');

router.use(authenticateRequest({ required: true }), requireRoles('admin'));

router.get('/', listUsers);
router.post('/', createUser);
router.patch('/:id', updateUser);

module.exports = router;
