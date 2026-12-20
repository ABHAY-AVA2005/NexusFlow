/**
 * User Mongoose Model
 *
 * Stores dashboard/API users with role-based access control (RBAC)
 * and salted scrypt password hashes.
 *
 * @module models/user.model
 */

const mongoose = require('mongoose');

const ALLOWED_ROLES = ['admin', 'operator', 'viewer'];

const userSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: [true, 'Username is required'],
      unique: true,
      trim: true,
      minlength: [2, 'Username must be at least 2 characters'],
      maxlength: [64, 'Username cannot exceed 64 characters']
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address']
    },
    passwordHash: {
      type: String,
      required: [true, 'Password hash is required'],
      select: false
    },
    role: {
      type: String,
      enum: {
        values: ALLOWED_ROLES,
        message: 'Role "{VALUE}" is not supported. Allowed: admin, operator, viewer'
      },
      default: 'viewer',
      index: true
    },
    active: {
      type: Boolean,
      default: true,
      index: true
    },
    lastLoginAt: {
      type: Date,
      default: null
    },
    tokenVersion: {
      type: Number,
      default: 0
    }
  },
  {
    collection: 'users',
    timestamps: true,
    versionKey: false
  }
);

const stripPasswordHash = (_, ret) => {
  if (ret && typeof ret === 'object') {
    delete ret.passwordHash;
  }
  return ret;
};

userSchema.set('toJSON', { transform: stripPasswordHash });
userSchema.set('toObject', { transform: stripPasswordHash });

const User = mongoose.models.User || mongoose.model('User', userSchema);

module.exports = User;
module.exports.ALLOWED_ROLES = ALLOWED_ROLES;
