/**
 * Device-Scoped API Key Mongoose Model
 *
 * Stores SHA-256 hashes of edge/device ingestion API keys with
 * device/type/location scoping so compromised keys cannot access
 * admin/rule APIs or spoof unrelated devices.
 *
 * @module models/deviceKey.model
 */

const mongoose = require('mongoose');

const deviceKeyScopeSchema = new mongoose.Schema(
  {
    deviceId: {
      type: String,
      default: 'all',
      trim: true
    },
    deviceType: {
      type: String,
      default: 'all',
      trim: true
    },
    location: {
      type: String,
      default: 'all',
      trim: true
    }
  },
  {
    _id: false,
    minimize: false
  }
);

const deviceKeySchema = new mongoose.Schema(
  {
    keyId: {
      type: String,
      required: [true, 'keyId is required'],
      unique: true,
      trim: true
    },
    name: {
      type: String,
      required: [true, 'Device key name is required'],
      trim: true,
      maxlength: [100, 'Device key name cannot exceed 100 characters']
    },
    keyPrefix: {
      type: String,
      required: [true, 'keyPrefix is required'],
      trim: true
    },
    keyHash: {
      type: String,
      required: [true, 'keyHash is required'],
      unique: true,
      select: false
    },
    scope: {
      type: deviceKeyScopeSchema,
      default: () => ({
        deviceId: 'all',
        deviceType: 'all',
        location: 'all'
      })
    },
    permissions: {
      type: [String],
      default: () => ['telemetry:ingest']
    },
    active: {
      type: Boolean,
      default: true,
      index: true
    },
    expiresAt: {
      type: Date,
      default: null
    },
    lastUsedAt: {
      type: Date,
      default: null
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  {
    collection: 'device_keys',
    timestamps: true,
    versionKey: false,
    minimize: false
  }
);

const stripKeyHash = (_, ret) => {
  if (ret && typeof ret === 'object') {
    delete ret.keyHash;
  }
  return ret;
};

deviceKeySchema.set('toJSON', { transform: stripKeyHash });
deviceKeySchema.set('toObject', { transform: stripKeyHash });

const DeviceKey = mongoose.models.DeviceKey || mongoose.model('DeviceKey', deviceKeySchema);

module.exports = DeviceKey;
