'use strict';

const mongoose = require('mongoose');
const logger = require('../utils/logger');

const AUDIT_ACTIONS = [
  // Auth & account
  'login', 'logout', 'register', 'password_change', 'pin_change', 'pin_lock',

  // KYC
  'kyc_submit', 'kyc_approve', 'kyc_reject',

  // Transactions & funding lifecycle
  'transaction_create', 'transaction_success', 'transaction_failed',
  'transaction_reverse', 'transaction_review_required',
  'funding', 'withdrawal', 'transfer',
  'virtual_account_create', 'virtual_account_create_failed',
  'funding_checkout_init', 'funding_verify',
  'funding_review_required', 'funding_reconcile',

  // Webhooks
  'webhook_received', 'webhook_signature_failed',
  'webhook_processed', 'webhook_failed',

  // Commerce & invoicing
  'payment_link_create', 'payment_link_update', 'payment_link_delete',
  'invoice_create', 'invoice_update', 'invoice_delete', 'invoice_paid',

  // API keys & devices
  'api_key_create', 'api_key_revoke',
  'device_trust', 'device_block', 'device_unblock',

  // Security & admin operations
  'wallet_freeze', 'wallet_unfreeze',
  'user_suspend', 'user_unsuspend',
  'admin_balance_adjust', 'payment_settings_update',
  'admin_action', 'system_change'
];

const AUDIT_STATUSES = ['success', 'failure', 'pending', 'review_required'];
const AUDIT_SEVERITIES = ['info', 'warn', 'error', 'critical'];

const MAX_TEXT_LEN = 1000;
const MAX_UA_LEN = 500;
const MAX_ARRAY_ITEMS = 25;

// ============================================================================
// SANITIZATION & VALIDATION HELPERS
// ============================================================================
function scrubText(value, maxLen = MAX_TEXT_LEN) {
  if (value === undefined || value === null) return value;
  const cleaned = logger.scrubString(String(value).trim());
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...[truncated]` : cleaned;
}

function sanitizeMixed(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return scrubText(value);
  if (value instanceof Date) return value;
  if (value instanceof Error || value.isAxiosError) {
    return logger.serializeError(value);
  }
  if (typeof value === 'object') {
    if (typeof value.toHexString === 'function') {
      return value.toHexString();
    }
    if (value.$numberDecimal !== undefined) {
      return String(value.$numberDecimal);
    }
    if (value instanceof Map) {
      const obj = {};
      for (const [k, v] of value.entries()) {
        obj[String(k)] = v;
      }
      return logger.sanitizeMeta(obj);
    }
    if (Array.isArray(value)) {
      return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeMixed(item));
    }
    return logger.sanitizeMeta(value);
  }
  return scrubText(value);
}

function normalizeMetadata(input) {
  if (!input) return new Map();

  const entries = input instanceof Map
    ? Array.from(input.entries())
    : (typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : []);

  if (entries.length === 0) return new Map();

  const rawObj = {};
  for (const [k, v] of entries) {
    if (v !== undefined) rawObj[String(k)] = v;
  }
  const safeObj = logger.sanitizeMeta(rawObj);
  return new Map(Object.entries(safeObj));
}

function parseOptionalDate(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

function clampLimit(val, fallback = 100) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), 500);
}

function resolveSeverity(explicit, status) {
  if (explicit && AUDIT_SEVERITIES.includes(explicit)) return explicit;
  if (status === 'failure') return 'error';
  if (status === 'review_required') return 'warn';
  return 'info';
}

function sanitizeObjectId(val, fieldName, action) {
  if (val === undefined || val === null || val === '') return undefined;
  if (mongoose.Types.ObjectId.isValid(val)) return val;

  logger.warn(
    { event: 'audit_log.invalid_object_id', stage: 'audit', field: fieldName, action },
    `Dropped invalid ObjectId for ${fieldName} while writing audit log.`
  );
  return undefined;
}

// ============================================================================
// SCHEMA
// ============================================================================
const auditLogSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    index: true
  },

  transaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },

  action: {
    type: String,
    required: true,
    enum: AUDIT_ACTIONS
  },

  description: {
    type: String,
    required: true
  },

  // Details (auto-scrubbed before persistence)
  details: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },

  // Correlation fields for Render / Admin troubleshooting
  reference: {
    type: String,
    trim: true,
    default: null
  },

  provider: {
    type: String,
    trim: true,
    default: null
  },

  requestId: {
    type: String,
    trim: true,
    default: null
  },

  stage: {
    type: String,
    trim: true,
    default: null
  },

  errorCode: {
    type: String,
    trim: true,
    default: null
  },

  severity: {
    type: String,
    enum: AUDIT_SEVERITIES,
    default: 'info'
  },

  // IP and device
  ipAddress: String,
  userAgent: String,
  deviceId: String,

  // Result
  status: {
    type: String,
    enum: AUDIT_STATUSES,
    default: 'success'
  },

  errorMessage: String,

  // Admin actions
  performedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },

  // Metadata (factory function prevents shared Map across documents)
  metadata: {
    type: Map,
    of: mongoose.Schema.Types.Mixed,
    default: () => new Map()
  }
}, {
  timestamps: true
});

// ============================================================================
// INDEXES
// Existing indexes kept byte-for-byte identical to avoid IndexOptionsConflict.
// ============================================================================
auditLogSchema.index({ user: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ performedBy: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

// Non-conflicting indexes for Admin filtering & Render failure correlation
auditLogSchema.index(
  { status: 1, createdAt: -1 },
  { name: 'idx_audit_status_created' }
);

auditLogSchema.index(
  { reference: 1, createdAt: -1 },
  {
    name: 'idx_audit_reference_created',
    partialFilterExpression: { reference: { $type: 'string' } }
  }
);

auditLogSchema.index(
  { requestId: 1 },
  {
    name: 'idx_audit_request_id',
    partialFilterExpression: { requestId: { $type: 'string' } }
  }
);

auditLogSchema.index(
  { transaction: 1, createdAt: -1 },
  {
    name: 'idx_audit_transaction_created',
    partialFilterExpression: { transaction: { $type: 'objectId' } }
  }
);

// ============================================================================
// HOOKS (scrubs direct AuditLog.create() callers as well as logAction())
// ============================================================================
auditLogSchema.pre('save', function () {
  if (this.description !== undefined && this.description !== null) {
    this.description = scrubText(this.description, MAX_TEXT_LEN) || 'Audit event recorded';
  }
  if (this.errorMessage !== undefined && this.errorMessage !== null) {
    this.errorMessage = scrubText(this.errorMessage, MAX_TEXT_LEN);
  }
  if (this.userAgent !== undefined && this.userAgent !== null) {
    this.userAgent = scrubText(this.userAgent, MAX_UA_LEN);
  }
  if (this.ipAddress !== undefined && this.ipAddress !== null) {
    this.ipAddress = scrubText(this.ipAddress, 100);
  }
  if (this.details !== null && this.details !== undefined) {
    this.details = sanitizeMixed(this.details);
  }
  if (this.metadata instanceof Map && this.metadata.size > 0) {
    this.metadata = normalizeMetadata(this.metadata);
  }
  if (!this.severity) {
    this.severity = resolveSeverity(null, this.status);
  }
});

// ============================================================================
// STATIC HELPERS & QUERIES
// ============================================================================
auditLogSchema.statics.ACTIONS = AUDIT_ACTIONS;
auditLogSchema.statics.STATUSES = AUDIT_STATUSES;
auditLogSchema.statics.SEVERITIES = AUDIT_SEVERITIES;

function applyDateAndFilterOptions(query, options = {}) {
  if (options.action && typeof options.action === 'string') {
    query.action = options.action;
  }
  if (options.status && AUDIT_STATUSES.includes(options.status)) {
    query.status = options.status;
  }
  if (options.severity && AUDIT_SEVERITIES.includes(options.severity)) {
    query.severity = options.severity;
  }

  const startDate = parseOptionalDate(options.startDate);
  const endDate = parseOptionalDate(options.endDate);
  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = startDate;
    if (endDate) query.createdAt.$lte = endDate;
  }

  return query;
}

auditLogSchema.statics.findByUser = function (userId, options = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    logger.warn(
      { event: 'audit_log.find_by_user.invalid_id', stage: 'audit' },
      'Invalid userId passed to AuditLog.findByUser.'
    );
    return Promise.resolve([]);
  }

  const query = applyDateAndFilterOptions({ user: userId }, options);
  const limit = clampLimit(options.limit, 100);
  const skip = Math.max(Number(options.skip) || 0, 0);

  return this.find(query)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
};

auditLogSchema.statics.findByAction = function (action, options = {}) {
  if (!action || typeof action !== 'string') return Promise.resolve([]);

  const query = applyDateAndFilterOptions({ action }, options);
  const limit = clampLimit(options.limit, 100);
  const skip = Math.max(Number(options.skip) || 0, 0);

  return this.find(query)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
};

auditLogSchema.statics.findByAdmin = function (adminId, options = {}) {
  if (!adminId || !mongoose.Types.ObjectId.isValid(adminId)) {
    logger.warn(
      { event: 'audit_log.find_by_admin.invalid_id', stage: 'audit' },
      'Invalid adminId passed to AuditLog.findByAdmin.'
    );
    return Promise.resolve([]);
  }

  const query = applyDateAndFilterOptions({ performedBy: adminId }, options);
  const limit = clampLimit(options.limit, 100);
  const skip = Math.max(Number(options.skip) || 0, 0);

  return this.find(query)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
};

auditLogSchema.statics.findByReference = function (reference, options = {}) {
  const cleanRef = typeof reference === 'string' ? reference.trim() : '';
  if (!cleanRef || cleanRef.length > 200) return Promise.resolve([]);

  const query = applyDateAndFilterOptions({ reference: cleanRef }, options);
  return this.find(query)
    .sort({ createdAt: -1 })
    .limit(clampLimit(options.limit, 100));
};

auditLogSchema.statics.getRecentFailures = function (options = {}) {
  const query = applyDateAndFilterOptions(
    { status: { $in: ['failure', 'review_required'] } },
    options
  );
  if (options.provider && typeof options.provider === 'string') {
    query.provider = options.provider.trim();
  }

  return this.find(query)
    .populate('user', 'name email')
    .sort({ createdAt: -1 })
    .limit(clampLimit(options.limit, 100));
};

/**
 * Safely write a redacted AuditLog record and mirror high-severity entries to Render logs.
 * Fails open (returns null) unless options.strict === true so audit outages never abort payments.
 */
auditLogSchema.statics.logAction = async function (data = {}, options = {}) {
  const strict = Boolean(options && options.strict);

  if (!data || typeof data !== 'object') {
    logger.warn(
      { event: 'audit_log.invalid_payload', stage: 'audit' },
      'Skipped AuditLog.logAction because payload was not an object.'
    );
    return null;
  }

  let action = typeof data.action === 'string' ? data.action.trim() : '';
  let details = data.details !== undefined && data.details !== null ? sanitizeMixed(data.details) : null;

  if (!AUDIT_ACTIONS.includes(action)) {
    const fallbackAction = data.performedBy ? 'admin_action' : 'system_change';
    logger.warn(
      {
        event: 'audit_log.unknown_action',
        stage: 'audit',
        receivedAction: action || null,
        fallbackAction
      },
      `Unknown audit action "${action || '(empty)'}" mapped to "${fallbackAction}".`
    );

    if (details && typeof details === 'object' && !Array.isArray(details)) {
      details.originalAction = action || null;
    } else {
      details = { originalAction: action || null, payload: details };
    }
    action = fallbackAction;
  }

  let status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : 'success';
  if (!AUDIT_STATUSES.includes(status)) {
    logger.warn(
      { event: 'audit_log.unknown_status', stage: 'audit', action, receivedStatus: status },
      `Unknown audit status "${status}" defaulted to "success".`
    );
    status = 'success';
  }

  const severity = resolveSeverity(data.severity, status);
  const reference = data.reference ? scrubText(data.reference, 200) : null;
  const provider = data.provider ? scrubText(data.provider, 80) : null;
  const requestId = data.requestId ? scrubText(data.requestId, 120) : null;
  const stage = data.stage ? scrubText(data.stage, 80) : null;
  const errorCode = data.errorCode ? scrubText(data.errorCode, 100) : null;
  const errorMessage = data.errorMessage ? scrubText(data.errorMessage, MAX_TEXT_LEN) : undefined;
  const description = scrubText(data.description || `Audit event: ${action}`, MAX_TEXT_LEN);

  const docPayload = {
    user: sanitizeObjectId(data.user, 'user', action),
    transaction: sanitizeObjectId(data.transaction, 'transaction', action) || null,
    performedBy: sanitizeObjectId(data.performedBy, 'performedBy', action),
    action,
    description,
    details,
    reference,
    provider,
    requestId,
    stage,
    errorCode,
    severity,
    ipAddress: data.ipAddress ? scrubText(data.ipAddress, 100) : undefined,
    userAgent: data.userAgent ? scrubText(data.userAgent, MAX_UA_LEN) : undefined,
    deviceId: data.deviceId ? scrubText(data.deviceId, 150) : undefined,
    status,
    errorMessage,
    metadata: normalizeMetadata(data.metadata)
  };

  if (status === 'failure' || severity === 'error' || severity === 'critical') {
    logger.error(
      {
        event: `audit.${action}`,
        stage: stage || 'audit',
        userId: docPayload.user,
        performedBy: docPayload.performedBy,
        txId: docPayload.transaction || undefined,
        reference: reference || undefined,
        provider: provider || undefined,
        requestId: requestId || undefined,
        errorCode: errorCode || undefined,
        errorMessage
      },
      `[AUDIT:${status.toUpperCase()}] ${description}`
    );
  } else if (status === 'review_required' || severity === 'warn') {
    logger.warn(
      {
        event: `audit.${action}`,
        stage: stage || 'audit',
        userId: docPayload.user,
        performedBy: docPayload.performedBy,
        txId: docPayload.transaction || undefined,
        reference: reference || undefined,
        provider: provider || undefined,
        requestId: requestId || undefined
      },
      `[AUDIT:${status.toUpperCase()}] ${description}`
    );
  }

  try {
    return await this.create(docPayload);
  } catch (err) {
    logger.failure('audit_log.write_failed', err, {
      stage: 'audit',
      action,
      userId: docPayload.user,
      txId: docPayload.transaction || undefined,
      reference: reference || undefined,
      provider: provider || undefined,
      requestId: requestId || undefined,
      hint: 'Check MongoDB Atlas health and auditlogs collection permissions/schema.'
    });

    if (strict) throw err;
    return null;
  }
};

// ============================================================================
// JSON TRANSFORMATION
// ============================================================================
auditLogSchema.set('toJSON', {
  flattenMaps: true,
  transform: function (doc, ret) {
    delete ret.__v;
    return ret;
  }
});

module.exports = mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
