'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

const MAX_STATUS_HISTORY = 30;

const TRANSACTION_TYPES = [
  'funding', 'withdrawal', 'transfer', 'airtime', 'data', 'electricity',
  'cable', 'exam', 'education', 'betting', 'bulk_sms', 'insurance', 'pos',
  'payment_link', 'qr_payment', 'invoice', 'cashback', 'referral_bonus',
  'refund', 'charge', 'fee', 'loan_disbursement', 'loan_repayment',
  'savings_deposit', 'savings_withdrawal', 'escrow_deposit', 'escrow_release',
  'virtual_card_fund', 'virtual_card_charge', 'crypto_sell', 'giftcard_trade',
  'airtime_to_cash', 'task_reward', 'spin_win', 'daily_reward',
  'reseller_upgrade', 'merchant_payout', 'api_transaction', 'sms',
  'foreign-airtime', 'foreign-data'
];

const LEGACY_AND_FUNDING_STATUSES = [
  'pending',
  'awaiting_payment',
  'processing',
  'success',
  'failed',
  'reversed',
  'cancelled',
  'expired',
  'review_required'
];

const FUNDING_METHODS = [
  'static_va',
  'checkout',
  'manual',
  'legacy'
];

const PAYMENT_STATUSES = [
  'not_applicable',
  'awaiting_payment',
  'pending',
  'verifying',
  'paid',
  'failed',
  'expired',
  'cancelled',
  'reversed',
  'review_required'
];

const WALLET_CREDIT_STATUSES = [
  'not_applicable',
  'not_credited',
  'pending_credit',
  'retrying',
  'credited',
  'skipped_duplicate',
  'review_required',
  'reversed'
];

const FEE_BEARERS = [
  'merchant',
  'customer',
  'split',
  'none'
];

// ============================================================================
// EXACT INTEGER-KOBO MONEY HELPERS (no float drift, handles Decimal128)
// ============================================================================
function unwrapDecimalString(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'object' && val.$numberDecimal !== undefined) {
    return String(val.$numberDecimal).trim();
  }
  return String(val).trim();
}

function parseAmountToKobo(val) {
  let raw = unwrapDecimalString(val);
  if (!raw) return null;

  // Handle scientific notation occasionally emitted by Decimal128 (e.g. 0E-2, 1E-7)
  if (/[eE]/.test(raw)) {
    const asNum = Number(raw);
    if (!Number.isFinite(asNum)) return null;
    raw = asNum.toFixed(6);
  }

  raw = raw.replace(/,/g, '');
  const match = raw.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) return null;

  const isNeg = match[1] === '-';
  const wholePart = BigInt(match[2]);
  const fracRaw = match[3] || '';
  const fracPadded = (fracRaw + '000').slice(0, 3);
  const twoDigits = BigInt(fracPadded.slice(0, 2));
  const thirdDigit = Number(fracPadded[2]);

  let absKobo = wholePart * 100n + twoDigits;
  if (thirdDigit >= 5) {
    absKobo += 1n;
  }

  return isNeg ? -absKobo : absKobo;
}

function formatKobo(koboValue) {
  if (koboValue === null || koboValue === undefined) return '0.00';
  const kobo = typeof koboValue === 'bigint' ? koboValue : BigInt(Math.round(Number(koboValue)));
  const sign = kobo < 0n ? '-' : '';
  const abs = kobo < 0n ? -kobo : kobo;
  const naira = abs / 100n;
  const cents = String(abs % 100n).padStart(2, '0');
  return `${sign}${naira}.${cents}`;
}

function koboToDecimal128(koboValue) {
  return mongoose.Types.Decimal128.fromString(formatKobo(koboValue));
}

function formatDecimalField(val) {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const kobo = parseAmountToKobo(val);
  return kobo === null ? '0.00' : formatKobo(kobo);
}

// ============================================================================
// STATUS HISTORY SUB-SCHEMA
// ============================================================================
const statusHistorySchema = new mongoose.Schema({
  fromStatus: { type: String, default: null },
  toStatus: { type: String, default: null },
  paymentStatus: { type: String, default: null },
  walletCreditStatus: { type: String, default: null },
  source: { type: String, default: 'system' },
  actor: { type: String, default: null },
  reason: { type: String, default: null },
  at: { type: Date, default: Date.now }
}, { _id: false });

// ============================================================================
// TRANSACTION SCHEMA
// ============================================================================
const transactionSchema = new mongoose.Schema({
  // User
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },

  // Transaction details
  type: {
    type: String,
    required: true,
    enum: TRANSACTION_TYPES
  },

  subtype: {
    type: String,
    default: null
  },

  description: {
    type: String,
    required: true
  },

  // Money: Decimal128 precision
  amount: {
    type: mongoose.Schema.Types.Decimal128,
    required: true
  },

  // Legacy customer-facing fee (keep 0 for absorbed Static VA deposits)
  fee: {
    type: mongoose.Schema.Types.Decimal128,
    default: 0
  },

  // Extended funding financial breakdown (optional for non-funding/legacy docs)
  grossAmount: {
    type: mongoose.Schema.Types.Decimal128,
    default: null
  },

  settledAmount: {
    type: mongoose.Schema.Types.Decimal128,
    default: null
  },

  providerFee: {
    type: mongoose.Schema.Types.Decimal128,
    default: null
  },

  customerFee: {
    type: mongoose.Schema.Types.Decimal128,
    default: null
  },

  feeBearer: {
    type: String,
    enum: [...FEE_BEARERS, null],
    default: null
  },

  currency: {
    type: String,
    default: 'NGN',
    uppercase: true,
    trim: true
  },

  balanceBefore: {
    type: mongoose.Schema.Types.Decimal128,
    required: true
  },

  balanceAfter: {
    type: mongoose.Schema.Types.Decimal128,
    required: true
  },

  // Overall transaction status (backwards-compatible + explicit funding states)
  status: {
    type: String,
    required: true,
    enum: LEGACY_AND_FUNDING_STATUSES,
    default: 'pending'
  },

  // Two-axis funding lifecycle state (prevents payment vs credit ambiguity)
  fundingMethod: {
    type: String,
    enum: [...FUNDING_METHODS, null],
    default: null
  },

  paymentStatus: {
    type: String,
    enum: PAYMENT_STATUSES,
    default: 'not_applicable'
  },

  walletCreditStatus: {
    type: String,
    enum: WALLET_CREDIT_STATUSES,
    default: 'not_applicable'
  },

  // Internal merchant reference (do NOT default to null so partial unique index ignores absent values)
  reference: {
    type: String,
    trim: true
  },

  // Keep provider identifiers unmodified for historical transaction records
  provider: {
    type: String,
    default: null
  },

  providerReference: {
    type: String,
    default: null
  },

  // PocketFi identifiers (preserve raw values including pipe `|` characters)
  pocketfiPaymentId: {
    type: String,
    default: null
  },

  pocketfiTransactionRef: {
    type: String,
    default: null
  },

  providerEventId: {
    type: String,
    default: null
  },

  checkoutUrl: {
    type: String,
    default: null
  },

  virtualAccountNumber: {
    type: String,
    default: null
  },

  virtualAccountBank: {
    type: String,
    default: null
  },

  // Snapshot of Admin Pay Online charge-notice setting at checkout init time
  chargeNoticeEnabledAtInit: {
    type: Boolean,
    default: null
  },

  chargesModeLabel: {
    type: String,
    default: null
  },

  providerResponse: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },

  // Lifecycle timing & verification/retry tracking
  paymentInitiatedAt: {
    type: Date,
    default: null
  },

  paymentExpiresAt: {
    type: Date,
    default: null
  },

  paidAt: {
    type: Date,
    default: null
  },

  creditedAt: {
    type: Date,
    default: null
  },

  lastVerifiedAt: {
    type: Date,
    default: null
  },

  verifyAttempts: {
    type: Number,
    default: 0,
    min: 0
  },

  retryCount: {
    type: Number,
    default: 0,
    min: 0
  },

  nextRetryAt: {
    type: Date,
    default: null
  },

  // Structured diagnostics (for Admin UI & Render troubleshooting)
  reviewReason: {
    type: String,
    default: null
  },

  failureReason: {
    type: String,
    default: null
  },

  lastErrorCode: {
    type: String,
    default: null
  },

  lastErrorMessage: {
    type: String,
    default: null
  },

  statusHistory: {
    type: [statusHistorySchema],
    default: []
  },

  // VTU service details
  serviceDetails: {
    phone: String,
    network: String,
    plan: String,
    meterNumber: String,
    cablePackage: String,
    smartcardNumber: String,
    examType: String,
    quantity: Number,
    betAccount: String,
    recipient: String
  },

  // Payment link / QR
  paymentLinkDetails: {
    linkId: String,
    qrCode: String,
    customerEmail: String,
    customerName: String
  },

  // Invoice
  invoiceDetails: {
    invoiceId: String,
    customerEmail: String,
    customerName: String,
    dueDate: Date
  },

  // Idempotency (existing unique + sparse index preserved unchanged)
  idempotencyKey: {
    type: String,
    unique: true,
    sparse: true
  },

  // Metadata
  metadata: {
    type: Map,
    of: mongoose.Schema.Types.Mixed,
    default: () => new Map()
  },

  // IP and device
  ipAddress: String,
  userAgent: String,
  deviceId: String,

  // Fraud detection
  fraudFlag: {
    type: Boolean,
    default: false
  },

  fraudReason: String,
  fraudReviewedAt: Date,

  fraudReviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },

  // Reconciliation
  reconciled: {
    type: Boolean,
    default: false
  },

  reconciledAt: Date,
  reconciliationNotes: String

}, {
  timestamps: true
});

// ============================================================================
// INDEXES
// Existing indexes kept identical to avoid MongoDB IndexOptionsConflict on boot.
// ============================================================================
transactionSchema.index({ user: 1, createdAt: -1 });
transactionSchema.index({ status: 1, createdAt: -1 });
transactionSchema.index({ type: 1, createdAt: -1 });
transactionSchema.index({ provider: 1, providerReference: 1 });
transactionSchema.index({ createdAt: -1 });

// New non-conflicting funding & reconciliation indexes
transactionSchema.index(
  { reference: 1 },
  {
    name: 'idx_tx_reference_unique',
    unique: true,
    partialFilterExpression: { reference: { $type: 'string' } }
  }
);

transactionSchema.index(
  { provider: 1, providerEventId: 1 },
  {
    name: 'idx_tx_provider_event_unique',
    unique: true,
    partialFilterExpression: {
      provider: { $type: 'string' },
      providerEventId: { $type: 'string' }
    }
  }
);

transactionSchema.index(
  { provider: 1, pocketfiPaymentId: 1 },
  {
    name: 'idx_tx_pocketfi_payment_id',
    partialFilterExpression: { pocketfiPaymentId: { $type: 'string' } }
  }
);

transactionSchema.index(
  { paymentStatus: 1, walletCreditStatus: 1, createdAt: -1 },
  { name: 'idx_tx_funding_lifecycle' }
);

transactionSchema.index(
  { provider: 1, paymentStatus: 1, walletCreditStatus: 1, nextRetryAt: 1 },
  { name: 'idx_tx_reconcile_queue' }
);

transactionSchema.index(
  { user: 1, type: 1, fundingMethod: 1, createdAt: -1 },
  { name: 'idx_tx_user_funding_history' }
);

// ============================================================================
// VIRTUALS
// ============================================================================
transactionSchema.virtual('totalAmount').get(function () {
  const amtKobo = parseAmountToKobo(this.amount) || 0n;
  const feeKobo = parseAmountToKobo(this.fee) || 0n;
  return formatKobo(amtKobo + feeKobo);
});

// ============================================================================
// HOOKS
// ============================================================================
transactionSchema.pre('save', function () {
  if (!this.idempotencyKey) {
    this.idempotencyKey = `tx_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
  }

  // Keep statusHistory bounded so documents never bloat
  if (Array.isArray(this.statusHistory) && this.statusHistory.length > MAX_STATUS_HISTORY) {
    this.statusHistory = this.statusHistory.slice(-MAX_STATUS_HISTORY);
  }
});

// ============================================================================
// STATIC HELPERS & QUERIES
// ============================================================================
transactionSchema.statics.parseAmountToKobo = parseAmountToKobo;
transactionSchema.statics.formatKobo = formatKobo;
transactionSchema.statics.koboToDecimal128 = koboToDecimal128;

transactionSchema.statics.findByUser = function (userId, options = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    logger.warn({ event: 'transaction.find_by_user.invalid_id', stage: 'model' }, 'Invalid userId passed to findByUser.');
    return Promise.resolve([]);
  }

  const query = { user: userId };

  if (options.type) query.type = options.type;
  if (options.status) query.status = options.status;
  if (options.fundingMethod) query.fundingMethod = options.fundingMethod;
  if (options.paymentStatus) query.paymentStatus = options.paymentStatus;
  if (options.walletCreditStatus) query.walletCreditStatus = options.walletCreditStatus;

  if (options.startDate || options.endDate) {
    query.createdAt = {};
    if (options.startDate) query.createdAt.$gte = options.startDate;
    if (options.endDate) query.createdAt.$lte = options.endDate;
  }

  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);

  return this.find(query)
    .sort({ createdAt: -1 })
    .limit(limit);
};

transactionSchema.statics.findByProviderReference = function (provider, reference) {
  const cleanProvider = typeof provider === 'string' ? provider.trim() : '';
  const cleanRef = typeof reference === 'string' ? reference.trim() : '';

  if (!cleanProvider || !cleanRef) {
    logger.warn(
      {
        event: 'transaction.find_by_provider_ref.missing_arg',
        stage: 'model',
        hasProvider: Boolean(cleanProvider),
        hasReference: Boolean(cleanRef)
      },
      'Skipped findByProviderReference because provider or reference was empty.'
    );
    return Promise.resolve(null);
  }

  return this.findOne({
    provider: cleanProvider,
    providerReference: cleanRef
  });
};

transactionSchema.statics.findByIdempotencyKey = function (key) {
  const cleanKey = typeof key === 'string' ? key.trim() : '';
  if (!cleanKey) return Promise.resolve(null);
  return this.findOne({ idempotencyKey: cleanKey });
};

transactionSchema.statics.findByAnyReference = function (rawRef, options = {}) {
  const cleanRef = typeof rawRef === 'string' ? rawRef.trim() : '';
  if (!cleanRef || cleanRef.length > 200) return Promise.resolve(null);

  const query = {
    $or: [
      { reference: cleanRef },
      { providerReference: cleanRef },
      { pocketfiPaymentId: cleanRef },
      { pocketfiTransactionRef: cleanRef },
      { idempotencyKey: cleanRef }
    ]
  };

  if (options.userId && mongoose.Types.ObjectId.isValid(options.userId)) {
    query.user = options.userId;
  }
  if (options.provider) {
    query.provider = options.provider;
  }
  if (options.type) {
    query.type = options.type;
  }

  return this.findOne(query);
};

transactionSchema.statics.getPendingTransactions = function (options = {}) {
  const query = {
    status: { $in: ['pending', 'awaiting_payment', 'processing'] }
  };

  if (options.type) query.type = options.type;
  if (options.provider) query.provider = options.provider;

  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 250);

  return this.find(query)
    .sort({ createdAt: 1 })
    .limit(limit);
};

transactionSchema.statics.getTransactionsForReconciliation = function (options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const provider = options.provider || 'pocketfi';
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 100);
  const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : 60 * 1000;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 7 * 24 * 60 * 60 * 1000;

  return this.find({
    provider,
    type: 'funding',
    createdAt: { $gte: new Date(now.getTime() - maxAgeMs) },
    $or: [
      {
        paymentStatus: { $in: ['awaiting_payment', 'pending', 'verifying'] },
        updatedAt: { $lte: new Date(now.getTime() - minAgeMs) },
        $and: [
          {
            $or: [
              { nextRetryAt: null },
              { nextRetryAt: { $lte: now } }
            ]
          }
        ]
      },
      {
        walletCreditStatus: { $in: ['pending_credit', 'retrying'] },
        $and: [
          {
            $or: [
              { nextRetryAt: null },
              { nextRetryAt: { $lte: now } }
            ]
          }
        ]
      }
    ]
  })
    .sort({ nextRetryAt: 1, createdAt: 1 })
    .limit(limit);
};

transactionSchema.statics.getReviewRequiredTransactions = function (options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 250);

  return this.find({
    $or: [
      { status: 'review_required' },
      { paymentStatus: 'review_required' },
      { walletCreditStatus: 'review_required' }
    ]
  })
    .populate('user', 'name firstName lastName email phoneNumber kycLevel role')
    .sort({ createdAt: -1 })
    .limit(limit);
};

transactionSchema.statics.getFailedTransactions = function (options = {}) {
  const query = { status: 'failed' };

  if (options.since) {
    query.createdAt = { $gte: options.since };
  }

  return this.find(query)
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(Number(options.limit) || 50, 1), 200));
};

transactionSchema.statics.getUserStats = function (userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    logger.warn(
      { event: 'transaction.get_user_stats.invalid_id', stage: 'model' },
      'Invalid userId passed to getUserStats.'
    );
    return Promise.resolve([]);
  }

  return this.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(userId)
      }
    },
    {
      $group: {
        _id: '$type',
        totalAmount: {
          $sum: { $toDecimal: '$amount' }
        },
        totalFee: {
          $sum: { $toDecimal: '$fee' }
        },
        count: { $sum: 1 },
        successCount: {
          $sum: {
            $cond: [{ $eq: ['$status', 'success'] }, 1, 0]
          }
        }
      }
    }
  ]);
};

// ============================================================================
// INSTANCE METHODS
// ============================================================================
transactionSchema.methods.setMetadataValue = function (key, value) {
  if (this.metadata instanceof Map) {
    this.metadata.set(key, value);
  } else {
    const next = new Map(this.metadata && typeof this.metadata === 'object' ? Object.entries(this.metadata) : []);
    next.set(key, value);
    this.metadata = next;
  }
};

transactionSchema.methods.recordTransition = function ({
  toStatus,
  paymentStatus,
  walletCreditStatus,
  source = 'system',
  actor = null,
  reason = null
}) {
  const prevStatus = this.status;

  if (toStatus) this.status = toStatus;
  if (paymentStatus) this.paymentStatus = paymentStatus;
  if (walletCreditStatus) this.walletCreditStatus = walletCreditStatus;

  if (!Array.isArray(this.statusHistory)) {
    this.statusHistory = [];
  }

  this.statusHistory.push({
    fromStatus: prevStatus || null,
    toStatus: this.status,
    paymentStatus: this.paymentStatus,
    walletCreditStatus: this.walletCreditStatus,
    source,
    actor: actor ? String(actor) : null,
    reason: reason ? String(reason).slice(0, 300) : null,
    at: new Date()
  });

  if (this.statusHistory.length > MAX_STATUS_HISTORY) {
    this.statusHistory = this.statusHistory.slice(-MAX_STATUS_HISTORY);
  }
};

transactionSchema.methods.markAsSuccess = function (providerData = null, options = {}) {
  if (this.status === 'reversed') {
    const err = new Error('Cannot mark a reversed transaction as success.');
    err.code = 'INVALID_STATE_TRANSITION';
    logger.failure('transaction.invalid_transition', err, {
      stage: 'model',
      txId: this._id,
      reference: this.reference || this.providerReference,
      fromStatus: this.status,
      toStatus: 'success'
    });
    throw err;
  }

  const nextPaymentStatus = this.type === 'funding' ? 'paid' : this.paymentStatus;
  const nextCreditStatus = this.type === 'funding' ? 'credited' : this.walletCreditStatus;

  this.recordTransition({
    toStatus: 'success',
    paymentStatus: nextPaymentStatus,
    walletCreditStatus: nextCreditStatus,
    source: options.source || 'system',
    actor: options.actor || null,
    reason: options.reason || 'Transaction completed'
  });

  if (this.type === 'funding') {
    if (!this.paidAt) this.paidAt = new Date();
    if (!this.creditedAt) this.creditedAt = new Date();
    this.nextRetryAt = null;
    this.reviewReason = null;
    this.failureReason = null;
  }

  if (providerData) {
    this.providerResponse = providerData;
  }

  return this.save();
};

transactionSchema.methods.markAsFailed = function (reason = null, options = {}) {
  // Never downgrade a credited/successful transaction to failed
  if (this.status === 'success' || this.walletCreditStatus === 'credited') {
    const err = new Error('Refused to mark an already credited/successful transaction as failed.');
    err.code = 'INVALID_STATE_TRANSITION';
    logger.failure('transaction.invalid_transition', err, {
      stage: 'model',
      txId: this._id,
      reference: this.reference || this.providerReference,
      provider: this.provider,
      fromStatus: this.status,
      walletCreditStatus: this.walletCreditStatus,
      toStatus: 'failed'
    });
    throw err;
  }

  const nextPaymentStatus = this.type === 'funding' ? 'failed' : this.paymentStatus;
  const nextCreditStatus = this.type === 'funding' ? 'not_credited' : this.walletCreditStatus;

  this.recordTransition({
    toStatus: 'failed',
    paymentStatus: nextPaymentStatus,
    walletCreditStatus: nextCreditStatus,
    source: options.source || 'system',
    actor: options.actor || null,
    reason: reason || 'Transaction failed'
  });

  if (reason) {
    this.failureReason = String(reason).slice(0, 500);
    this.setMetadataValue('failureReason', this.failureReason);
  }
  if (options.errorCode) {
    this.lastErrorCode = String(options.errorCode).slice(0, 100);
  }
  if (options.errorMessage) {
    this.lastErrorMessage = String(options.errorMessage).slice(0, 500);
  }

  this.nextRetryAt = null;
  return this.save();
};

transactionSchema.methods.markReviewRequired = function (reason, options = {}) {
  const cleanReason = String(reason || 'MANUAL_REVIEW_REQUIRED').slice(0, 500);

  this.recordTransition({
    toStatus: 'review_required',
    paymentStatus: options.paymentStatus || (this.type === 'funding' ? 'review_required' : this.paymentStatus),
    walletCreditStatus: options.walletCreditStatus || (this.type === 'funding' ? 'review_required' : this.walletCreditStatus),
    source: options.source || 'system',
    actor: options.actor || null,
    reason: cleanReason
  });

  this.reviewReason = cleanReason;
  this.nextRetryAt = null;
  if (options.errorCode) {
    this.lastErrorCode = String(options.errorCode).slice(0, 100);
  }
  if (options.errorMessage) {
    this.lastErrorMessage = String(options.errorMessage).slice(0, 500);
  }
  if (options.providerData) {
    this.providerResponse = options.providerData;
  }

  logger.warn(
    {
      event: 'transaction.review_required',
      stage: 'model',
      txId: this._id,
      userId: this.user,
      reference: this.reference || this.providerReference,
      provider: this.provider,
      fundingMethod: this.fundingMethod,
      reviewReason: cleanReason,
      errorCode: this.lastErrorCode || undefined
    },
    `Transaction flagged for manual review: ${cleanReason}`
  );

  return this.save();
};

transactionSchema.methods.reverse = function (reason = null, actor = null) {
  this.recordTransition({
    toStatus: 'reversed',
    paymentStatus: this.type === 'funding' ? 'reversed' : this.paymentStatus,
    walletCreditStatus: this.type === 'funding' ? 'reversed' : this.walletCreditStatus,
    source: actor ? 'admin' : 'system',
    actor,
    reason: reason || 'Transaction reversed'
  });

  if (reason) {
    this.setMetadataValue('reversalReason', String(reason).slice(0, 500));
  }
  return this.save();
};

transactionSchema.methods.markReconciled = function (notes = null) {
  this.reconciled = true;
  this.reconciledAt = new Date();

  if (notes) {
    this.reconciliationNotes = String(notes).slice(0, 1000);
  }

  return this.save();
};

transactionSchema.methods.flagForFraud = function (reason) {
  this.fraudFlag = true;
  this.fraudReason = reason ? String(reason).slice(0, 500) : 'Flagged by fraud engine';

  logger.warn(
    {
      event: 'transaction.fraud_flagged',
      stage: 'model',
      txId: this._id,
      userId: this.user,
      reference: this.reference || this.providerReference,
      fraudReason: this.fraudReason
    },
    'Transaction flagged for fraud review.'
  );

  return this.save();
};

transactionSchema.methods.reviewFraud = function (reviewedBy, approved) {
  this.fraudReviewedAt = new Date();
  this.fraudReviewedBy = reviewedBy;

  if (!approved) {
    this.fraudFlag = false;
    this.fraudReason = null;
  }

  return this.save();
};

// ============================================================================
// JSON TRANSFORMATION (null-safe + flattens Map metadata + reference fallback)
// ============================================================================
transactionSchema.set('toJSON', {
  flattenMaps: true,
  transform: function (doc, ret) {
    const moneyFields = [
      'amount',
      'fee',
      'balanceBefore',
      'balanceAfter',
      'grossAmount',
      'settledAmount',
      'providerFee',
      'customerFee'
    ];

    for (const field of moneyFields) {
      if (ret[field] !== undefined) {
        ret[field] = formatDecimalField(ret[field]);
      }
    }

    if (!ret.reference) {
      ret.reference = ret.providerReference || ret.idempotencyKey || (ret._id ? String(ret._id) : undefined);
    }

    return ret;
  }
});

module.exports = mongoose.model('Transaction', transactionSchema);
