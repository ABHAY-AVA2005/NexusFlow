/**
 * Alert Mongoose Model
 *
 * Persists rule-triggered IoT alerts with lifecycle state tracking
 * (open -> acknowledged -> resolved), duplicate-prevention keying,
 * and query indexes for alert history APIs.
 *
 * @module models/alert.model
 */

const mongoose = require('mongoose');

const ALLOWED_SEVERITIES = ['info', 'warning', 'critical'];
const ALLOWED_STATUSES = ['open', 'acknowledged', 'resolved'];
const ALLOWED_NOTIFICATION_STATUSES = ['pending', 'sent', 'partial', 'failed', 'skipped'];

const alertSchema = new mongoose.Schema(
  {
    graphId: {
      type: String,
      required: [true, 'graphId is required'],
      trim: true
    },
    ruleName: {
      type: String,
      required: [true, 'ruleName is required'],
      trim: true
    },
    deviceId: {
      type: String,
      required: [true, 'deviceId is required'],
      trim: true
    },
    deviceType: {
      type: String,
      required: [true, 'deviceType is required'],
      trim: true
    },
    location: {
      type: String,
      required: [true, 'location is required'],
      trim: true
    },
    severity: {
      type: String,
      enum: {
        values: ALLOWED_SEVERITIES,
        message: 'Severity "{VALUE}" is not supported. Allowed: info, warning, critical'
      },
      default: 'warning'
    },
    message: {
      type: String,
      required: [true, 'Alert message is required'],
      trim: true
    },
    triggeredField: {
      type: String,
      default: '',
      trim: true
    },
    triggeredValue: {
      type: Number,
      required: [true, 'triggeredValue is required'],
      validate: {
        validator: Number.isFinite,
        message: 'triggeredValue must be a finite number'
      }
    },
    threshold: {
      type: Number,
      default: null,
      validate: {
        validator: (val) => val === null || val === undefined || Number.isFinite(val),
        message: 'threshold must be null or a finite number'
      }
    },
    telemetryId: {
      type: String,
      required: [true, 'telemetryId is required'],
      trim: true
    },
    dedupeKey: {
      type: String,
      required: [true, 'dedupeKey is required'],
      unique: true,
      trim: true
    },
    status: {
      type: String,
      enum: {
        values: ALLOWED_STATUSES,
        message: 'Status "{VALUE}" is not supported. Allowed: open, acknowledged, resolved'
      },
      default: 'open'
    },
    notificationStatus: {
      type: String,
      enum: {
        values: ALLOWED_NOTIFICATION_STATUSES,
        message: 'notificationStatus "{VALUE}" is not supported'
      },
      default: 'pending'
    },
    acknowledgedAt: {
      type: Date,
      default: null
    },
    resolvedAt: {
      type: Date,
      default: null
    }
  },
  {
    collection: 'alerts',
    timestamps: true,
    versionKey: false
  }
);

// Compute deterministic deduplication key before validation if omitted
alertSchema.pre('validate', function () {
  if (!this.dedupeKey && this.graphId && this.telemetryId) {
    this.dedupeKey = `${String(this.graphId).trim()}:${String(this.telemetryId).trim()}`;
  }
});

// Query & history indexes
alertSchema.index({ createdAt: -1 });
alertSchema.index({ graphId: 1, createdAt: -1 });
alertSchema.index({ deviceId: 1, createdAt: -1 });
alertSchema.index({ status: 1, severity: 1, createdAt: -1 });
alertSchema.index({ telemetryId: 1 });

const Alert = mongoose.models.Alert || mongoose.model('Alert', alertSchema);

module.exports = Alert;
module.exports.ALLOWED_SEVERITIES = ALLOWED_SEVERITIES;
module.exports.ALLOWED_STATUSES = ALLOWED_STATUSES;
module.exports.ALLOWED_NOTIFICATION_STATUSES = ALLOWED_NOTIFICATION_STATUSES;
