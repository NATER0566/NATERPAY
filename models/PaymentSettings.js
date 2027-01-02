'use strict';

const mongoose = require('mongoose');
const logger = require('../utils/logger');

const SETTINGS_KEY = 'default';

const DEFAULTS = Object.freeze({
  payOnlineEnabled: true,
  payOnlinePausedMessage: 'Pay Online is temporarily unavailable. Please use Bank Transfer to fund your wallet with zero deposit charges.',
  payOnlineChargeNoticeEnabled: false,
  payOnlineNoticeOnMessage: 'PocketFi processing charges apply to online payments. The exact total payable will be shown on the checkout page before you confirm payment.',
  payOnlineNoticeOffMessage: 'No extra deposit fee is added by NATERPAY for online payments. Your wallet is credited once PocketFi confirms settlement.',
  staticVaNoticeMessage: 'No deposit charges. Transfer any amount to your dedicated bank account and receive the full amount in your wallet.'
});

const ALLOWED_UPDATE_FIELDS = [
  'payOnlineEnabled',
  'payOnlinePausedMessage',
  'payOnlineChargeNoticeEnabled',
  'payOnlineNoticeOnMessage',
  'payOnlineNoticeOffMessage',
  'staticVaNoticeMessage'
];

const paymentSettingsSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
    default: SETTINGS_KEY,
    enum: [SETTINGS_KEY]
  },

  // Dedicated Pay Online emergency switch (independent from CMS/slides)
  payOnlineEnabled: {
    type: Boolean,
    default: DEFAULTS.payOnlineEnabled
  },

  payOnlinePausedMessage: {
    type: String,
    trim: true,
    maxlength: 400,
    default: DEFAULTS.payOnlinePausedMessage
  },

  // ON = remind customers PocketFi checkout charges apply (match PocketFi dashboard Charges Mode)
  // OFF = inform customers no extra deposit charge applies
  payOnlineChargeNoticeEnabled: {
    type: Boolean,
    default: DEFAULTS.payOnlineChargeNoticeEnabled
  },

  payOnlineNoticeOnMessage: {
    type: String,
    trim: true,
    maxlength: 400,
    default: DEFAULTS.payOnlineNoticeOnMessage
  },

  payOnlineNoticeOffMessage: {
    type: String,
    trim: true,
    maxlength: 400,
    default: DEFAULTS.payOnlineNoticeOffMessage
  },

  // Static Virtual Account message (fees always absorbed by NATERPAY)
  staticVaNoticeMessage: {
    type: String,
    trim: true,
    maxlength: 300,
    default: DEFAULTS.staticVaNoticeMessage
  },

  version: {
    type: Number,
    default: 1,
    min: 1
  },

  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },

  updatedByEmail: {
    type: String,
    trim: true,
    default: null
  }
}, {
  timestamps: true,
  collection: 'payment_settings'
});

paymentSettingsSchema.statics.DEFAULTS = DEFAULTS;

paymentSettingsSchema.statics.getSettings = async function () {
  try {
    return await this.findOneAndUpdate(
      { key: SETTINGS_KEY },
      {
        $setOnInsert: {
          key: SETTINGS_KEY,
          ...DEFAULTS,
          version: 1
        }
      },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true
      }
    );
  } catch (err) {
    // Handle rare simultaneous first-boot upsert race cleanly
    if (err && err.code === 11000) {
      const existing = await this.findOne({ key: SETTINGS_KEY });
      if (existing) return existing;
    }

    logger.failure('payment_settings.load_failed', err, {
      stage: 'model',
      hint: 'Check MongoDB connectivity and payment_settings collection permissions.'
    });
    throw err;
  }
};

paymentSettingsSchema.statics.toPublicConfig = function (settingsDoc, envOverrides = {}) {
  const doc = settingsDoc || DEFAULTS;
  const envCheckoutAllowed = envOverrides.checkoutEnabled !== false;
  const payOnlineEnabled = Boolean(envCheckoutAllowed && doc.payOnlineEnabled !== false);
  const chargeNoticeEnabled = Boolean(doc.payOnlineChargeNoticeEnabled);

  let activePayOnlineNotice = chargeNoticeEnabled
    ? (doc.payOnlineNoticeOnMessage || DEFAULTS.payOnlineNoticeOnMessage)
    : (doc.payOnlineNoticeOffMessage || DEFAULTS.payOnlineNoticeOffMessage);

  if (!payOnlineEnabled) {
    activePayOnlineNotice = doc.payOnlinePausedMessage || DEFAULTS.payOnlinePausedMessage;
  }

  return {
    payOnlineEnabled,
    payOnlineChargeNoticeEnabled: chargeNoticeEnabled,
    payOnlineNotice: activePayOnlineNotice,
    payOnlineNoticeOnMessage: doc.payOnlineNoticeOnMessage || DEFAULTS.payOnlineNoticeOnMessage,
    payOnlineNoticeOffMessage: doc.payOnlineNoticeOffMessage || DEFAULTS.payOnlineNoticeOffMessage,
    payOnlinePausedMessage: doc.payOnlinePausedMessage || DEFAULTS.payOnlinePausedMessage,
    staticVaAbsorbFee: envOverrides.absorbStaticVaFee !== false,
    staticVaNotice: doc.staticVaNoticeMessage || DEFAULTS.staticVaNoticeMessage,
    minAmount: envOverrides.minAmount ?? 100,
    maxAmount: envOverrides.maxAmount ?? 500000,
    version: doc.version || 1,
    updatedAt: doc.updatedAt || null
  };
};

paymentSettingsSchema.statics.getPublicFundingConfig = async function (envOverrides = {}) {
  const settings = await this.getSettings();
  return this.toPublicConfig(settings, envOverrides);
};

paymentSettingsSchema.statics.updateSettings = async function (patch = {}, adminUser = null) {
  const update = {};

  for (const field of ALLOWED_UPDATE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;

    const val = patch[field];
    if (field === 'payOnlineEnabled' || field === 'payOnlineChargeNoticeEnabled') {
      if (typeof val !== 'boolean') {
        const err = new Error(`${field} must be a boolean.`);
        err.code = 'VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }
      update[field] = val;
    } else {
      if (typeof val !== 'string') {
        const err = new Error(`${field} must be a string.`);
        err.code = 'VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }
      const trimmed = val.trim();
      const maxLen = field === 'staticVaNoticeMessage' ? 300 : 400;
      if (!trimmed) {
        const err = new Error(`${field} cannot be empty.`);
        err.code = 'VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }
      if (trimmed.length > maxLen) {
        const err = new Error(`${field} cannot exceed ${maxLen} characters.`);
        err.code = 'VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }
      update[field] = trimmed;
    }
  }

  if (Object.keys(update).length === 0) {
    const err = new Error('No valid payment settings fields were provided.');
    err.code = 'VALIDATION_ERROR';
    err.statusCode = 400;
    throw err;
  }

  if (adminUser && adminUser._id) {
    update.updatedBy = adminUser._id;
  }
  if (adminUser && adminUser.email) {
    update.updatedByEmail = String(adminUser.email).trim().toLowerCase();
  }

  try {
    // Ensure singleton exists before atomic update/version increment
    await this.getSettings();

    const updated = await this.findOneAndUpdate(
      { key: SETTINGS_KEY },
      {
        $set: update,
        $inc: { version: 1 }
      },
      {
        new: true,
        runValidators: true
      }
    );

    logger.info(
      {
        event: 'payment_settings.updated',
        stage: 'admin',
        adminUserId: adminUser ? adminUser._id : undefined,
        changedFields: Object.keys(update).filter((k) => k !== 'updatedBy' && k !== 'updatedByEmail'),
        payOnlineEnabled: updated.payOnlineEnabled,
        payOnlineChargeNoticeEnabled: updated.payOnlineChargeNoticeEnabled,
        version: updated.version
      },
      'Payment settings updated by superadmin.'
    );

    return updated;
  } catch (err) {
    logger.failure('payment_settings.update_failed', err, {
      stage: 'admin',
      adminUserId: adminUser ? adminUser._id : undefined
    });
    throw err;
  }
};

module.exports = mongoose.model('PaymentSettings', paymentSettingsSchema);
