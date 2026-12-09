/**
 * Notification Delivery Log Mongoose Model
 *
 * Tracks individual delivery attempts for alert notifications across
 * channels (webhook, sms) without storing sensitive credentials.
 *
 * @module models/notificationLog.model
 */

const mongoose = require('mongoose');

const ALLOWED_CHANNELS = ['webhook', 'sms'];
const ALLOWED_DELIVERY_STATUSES = ['success', 'retrying', 'failed'];

const notificationLogSchema = new mongoose.Schema(
  {
    alertId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Alert',
      required: [true, 'alertId is required']
    },
    channel: {
      type: String,
      enum: {
        values: ALLOWED_CHANNELS,
        message: 'Channel "{VALUE}" is not supported. Allowed: webhook, sms'
      },
      required: [true, 'channel is required']
    },
    attempt: {
      type: Number,
      required: [true, 'attempt is required'],
      min: [1, 'attempt must be >= 1']
    },
    status: {
      type: String,
      enum: {
        values: ALLOWED_DELIVERY_STATUSES,
        message: 'Delivery status "{VALUE}" is not supported'
      },
      required: [true, 'status is required']
    },
    httpStatus: {
      type: Number,
      default: null
    },
    destination: {
      type: String,
      default: '',
      trim: true
    },
    errorMessage: {
      type: String,
      default: null,
      trim: true
    },
    timestamp: {
      type: Date,
      default: Date.now
    }
  },
  {
    collection: 'notification_logs',
    versionKey: false
  }
);

notificationLogSchema.index({ alertId: 1, timestamp: 1 });
notificationLogSchema.index({ channel: 1, status: 1, timestamp: -1 });

const NotificationLog = mongoose.models.NotificationLog || mongoose.model('NotificationLog', notificationLogSchema);

module.exports = NotificationLog;
