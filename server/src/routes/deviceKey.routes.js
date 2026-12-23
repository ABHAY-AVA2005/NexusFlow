/**
 * Device-Scoped API Key Routes
 *
 * - GET    /api/device-keys
 * - POST   /api/device-keys
 * - PATCH  /api/device-keys/:keyId/revoke
 * - DELETE /api/device-keys/:keyId
 *
 * @module routes/deviceKey.routes
 */

const express = require('express');
const router = express.Router();
const {
  listDeviceKeys,
  createDeviceKey,
  revokeDeviceKey,
  deleteDeviceKey
} = require('../controllers/deviceKey.controller');
const { authenticateRequest, requireRoles } = require('../middleware/security');

router.use(authenticateRequest({ required: true }), requireRoles('admin'));

router.get('/', listDeviceKeys);
router.post('/', createDeviceKey);
router.patch('/:keyId/revoke', revokeDeviceKey);
router.delete('/:keyId', deleteDeviceKey);

module.exports = router;
