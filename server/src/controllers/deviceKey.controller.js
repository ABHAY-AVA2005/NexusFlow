/**
 * Device-Scoped API Key Management Controller
 *
 * Allows admins to mint, list, revoke, and delete device-scoped
 * telemetry ingestion keys without exposing raw secrets after creation.
 *
 * @module controllers/deviceKey.controller
 */

const DeviceKey = require('../models/deviceKey.model');
const { generateDeviceApiKey } = require('../services/auth.service');
const { disconnectDeviceKeySockets } = require('../services/socketManager');

/**
 * Lists all device API keys (metadata and scope only, never hashes).
 *
 * @route GET /api/device-keys
 */
const listDeviceKeys = async (req, res, next) => {
  try {
    const keys = await DeviceKey.find({}).sort({ createdAt: -1 }).lean();
    return res.status(200).json({
      status: 'success',
      count: keys.length,
      data: keys
    });
  } catch (error) {
    console.error('[DeviceKeyController] listDeviceKeys error:', error.message);
    next(error);
  }
};

/**
 * Creates a new device-scoped API key. The plaintext apiKey is returned ONCE.
 *
 * @route POST /api/device-keys
 */
const createDeviceKey = async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        status: 'error',
        message: 'Request body must be a valid JSON object.'
      });
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return res.status(400).json({
        status: 'error',
        message: 'Device key name is required.'
      });
    }

    if (
      body.scope !== undefined &&
      (!body.scope || typeof body.scope !== 'object' || Array.isArray(body.scope))
    ) {
      return res.status(400).json({
        status: 'error',
        message: 'scope must be a JSON object.'
      });
    }

    const scope = {
      deviceId: typeof body.scope?.deviceId === 'string' && body.scope.deviceId.trim()
        ? body.scope.deviceId.trim()
        : 'all',
      deviceType: typeof body.scope?.deviceType === 'string' && body.scope.deviceType.trim()
        ? body.scope.deviceType.trim()
        : 'all',
      location: typeof body.scope?.location === 'string' && body.scope.location.trim()
        ? body.scope.location.trim()
        : 'all'
    };

    let expiresAt = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
      const parsed = new Date(body.expiresAt);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        return res.status(400).json({
          status: 'error',
          message: 'expiresAt must be a valid future ISO 8601 date.'
        });
      }
      expiresAt = parsed;
    }

    const generated = generateDeviceApiKey();
    const doc = await DeviceKey.create({
      keyId: generated.keyId,
      name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      scope,
      permissions: ['telemetry:ingest'],
      active: true,
      expiresAt,
      createdBy: req.auth?.userId || null
    });

    return res.status(201).json({
      status: 'success',
      message: 'Device API key created. Store the apiKey securely; it will not be shown again.',
      data: {
        ...doc.toJSON(),
        apiKey: generated.rawKey
      }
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
    console.error('[DeviceKeyController] createDeviceKey error:', error.message);
    next(error);
  }
};

/**
 * Revokes an active device API key.
 *
 * @route PATCH /api/device-keys/:keyId/revoke
 */
const revokeDeviceKey = async (req, res, next) => {
  try {
    const keyId = String(req.params.keyId || '').trim();
    if (!keyId) {
      return res.status(400).json({
        status: 'error',
        message: 'A valid keyId parameter is required.'
      });
    }

    const doc = await DeviceKey.findOne({ keyId });
    if (!doc) {
      return res.status(404).json({
        status: 'error',
        message: `Device key "${keyId}" not found.`
      });
    }

    doc.active = false;
    await doc.save();

    disconnectDeviceKeySockets(keyId, `Unauthorized: device key "${keyId}" has been revoked.`);

    return res.status(200).json({
      status: 'success',
      message: `Device key "${keyId}" revoked successfully.`,
      data: doc.toJSON()
    });
  } catch (error) {
    console.error('[DeviceKeyController] revokeDeviceKey error:', error.message);
    next(error);
  }
};

/**
 * Deletes a device API key record.
 *
 * @route DELETE /api/device-keys/:keyId
 */
const deleteDeviceKey = async (req, res, next) => {
  try {
    const keyId = String(req.params.keyId || '').trim();
    if (!keyId) {
      return res.status(400).json({
        status: 'error',
        message: 'A valid keyId parameter is required.'
      });
    }

    const doc = await DeviceKey.findOneAndDelete({ keyId });
    if (!doc) {
      return res.status(404).json({
        status: 'error',
        message: `Device key "${keyId}" not found.`
      });
    }

    disconnectDeviceKeySockets(keyId, `Unauthorized: device key "${keyId}" has been deleted.`);

    return res.status(200).json({
      status: 'success',
      message: `Device key "${keyId}" deleted successfully.`,
      data: { keyId }
    });
  } catch (error) {
    console.error('[DeviceKeyController] deleteDeviceKey error:', error.message);
    next(error);
  }
};

module.exports = {
  listDeviceKeys,
  createDeviceKey,
  revokeDeviceKey,
  deleteDeviceKey
};
