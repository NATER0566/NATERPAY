'use strict';

const mongoose = require('mongoose');
const logger = require('../utils/logger');

const ID_TYPES = [
  'national_id',
  'drivers_license',
  'international_passport',
  'voters_card'
];

const KYC_STATUSES = [
  'pending',
  'under_review',
  'approved',
  'rejected',
  'verified',
  'bvn_verified_awaiting_nin',
  'bvn_verified_nin_failed'
];

const VALID_LEVELS = [1, 2, 3];

// ============================================================================
// HELPERS
// ============================================================================
function sanitizeLast4(val) {
  if (val === undefined || val === null || val === '') return null;
  const digits = String(val).replace(/\D/g, '');
  if (!digits) return null;
  return digits.slice(-4);
}

function scrubText(val, maxLen = 500) {
  if (val === undefined || val === null) return null;
  const cleaned = logger.scrubString(String(val).trim());
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...[truncated]` : cleaned;
}

function sanitizeObjectId(val, fieldName, userId) {
  if (val === undefined || val === null || val === '') return undefined;
  if (mongoose.Types.ObjectId.isValid(val)) return val;

  logger.warn(
    {
      event: 'kyc.invalid_object_id',
      stage: 'kyc',
      field: fieldName,
      userId
    },
    `Ignored invalid ObjectId for ${fieldName} on KYC record.`
  );
  return undefined;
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
  return new Map(Object.entries(logger.sanitizeMeta(rawObj)));
}

function makeKycError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function computeCurrentLevel(doc) {
  if (doc.level3 && doc.level3.completed) return 3;
  if (doc.level2 && doc.level2.completed) return 2;
  if (doc.level1 && doc.level1.completed) return 1;
  return 0;
}

function computePendingLevel(doc) {
  if (doc.level3 && doc.level3.submittedAt && !doc.level3.completed) return 3;
  if (doc.level2 && doc.level2.submittedAt && !doc.level2.completed) return 2;
  if (doc.level1 && doc.level1.submittedAt && !doc.level1.completed) return 1;
  return null;
}

async function saveWithDiagnostic(doc, event, meta = {}) {
  try {
    return await doc.save();
  } catch (err) {
    logger.failure(event, err, {
      stage: 'kyc',
      userId: doc.user,
      kycId: doc._id,
      currentLevel: doc.currentLevel,
      status: doc.status,
      hint: 'Check KYC schema validation rules and MongoDB connectivity.',
      ...meta
    });
    throw err;
  }
}

// ============================================================================
// SCHEMA
// ============================================================================
const kycSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },

  // Level 1: Basic Info
  level1: {
    completed: {
      type: Boolean,
      default: false
    },
    bvnEncrypted: {
      type: String,
      required: false
    },
    bvnLast4: String,
    bvnName: String,
    bvnPhoneNumber: String,
    bvnDateOfBirth: Date,
    bvnVerified: {
      type: Boolean,
      default: false
    },
    ninEncrypted: {
      type: String,
      required: false
    },
    ninLast4: String,
    ninVerified: {
      type: Boolean,
      default: false
    },
    ninVerifiedAt: Date,
    bvnVerifiedAt: Date,
    submittedAt: Date,
    verifiedAt: Date,
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  },

  // Level 2: ID Document
  level2: {
    completed: {
      type: Boolean,
      default: false
    },
    idType: {
      type: String,
      enum: ID_TYPES,
      required: false
    },
    idNumber: {
      type: String,
      required: false
    },
    idImage: {
      type: String,
      required: false
    },
    idImageVerified: {
      type: Boolean,
      default: false
    },
    selfieImage: {
      type: String,
      required: false
    },
    selfieVerified: {
      type: Boolean,
      default: false
    },
    submittedAt: Date,
    verifiedAt: Date,
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  },

  // Level 3: Address Verification
  level3: {
    completed: {
      type: Boolean,
      default: false
    },
    address: {
      type: String,
      required: false
    },
    city: {
      type: String,
      required: false
    },
    state: {
      type: String,
      required: false
    },
    country: {
      type: String,
      default: 'Nigeria'
    },
    utilityBill: {
      type: String,
      required: false
    },
    utilityBillVerified: {
      type: Boolean,
      default: false
    },
    submittedAt: Date,
    verifiedAt: Date,
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  },

  // Overall status
  currentLevel: {
    type: Number,
    default: 0,
    enum: [0, 1, 2, 3]
  },

  status: {
    type: String,
    enum: KYC_STATUSES,
    default: 'pending'
  },

  rejectionReason: String,

  rejectedAt: {
    type: Date,
    default: null
  },

  rejectedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },

  // Metadata (factory function prevents shared Map instance across docs)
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
// Existing indexes kept identical to avoid IndexOptionsConflict on boot.
// ============================================================================
kycSchema.index({ currentLevel: 1 });
kycSchema.index({ status: 1 });

// Non-conflicting index for Admin review queue sorting
kycSchema.index(
  { status: 1, updatedAt: 1 },
  { name: 'idx_kyc_status_updated' }
);

// ============================================================================
// VIRTUALS
// ============================================================================
kycSchema.virtual('pendingLevel').get(function () {
  return computePendingLevel(this);
});

// ============================================================================
// HOOKS
// ============================================================================
kycSchema.pre('save', function () {
  if (this.level1) {
    if (this.level1.bvnLast4 !== undefined && this.level1.bvnLast4 !== null) {
      this.level1.bvnLast4 = sanitizeLast4(this.level1.bvnLast4);
    }
    if (this.level1.ninLast4 !== undefined && this.level1.ninLast4 !== null) {
      this.level1.ninLast4 = sanitizeLast4(this.level1.ninLast4);
    }
  }

  if (this.rejectionReason !== undefined && this.rejectionReason !== null) {
    this.rejectionReason = scrubText(this.rejectionReason, 500);
  }

  if (this.metadata instanceof Map && this.metadata.size > 0) {
    this.metadata = normalizeMetadata(this.metadata);
  }
});

// ============================================================================
// INSTANCE METHODS
// ============================================================================
kycSchema.methods.recomputeCurrentLevel = function () {
  this.currentLevel = computeCurrentLevel(this);
  return this.currentLevel;
};

kycSchema.methods.submitLevel1 = async function (bvnEncrypted, ninEncrypted, bvnLast4, ninLast4) {
  if (!this.level1) this.level1 = {};

  // Only overwrite fields that are actually supplied so partial submissions
  // (e.g. bvn_verified_awaiting_nin -> adding NIN later) do not erase existing data.
  if (bvnEncrypted) this.level1.bvnEncrypted = bvnEncrypted;
  if (bvnLast4 !== undefined && bvnLast4 !== null && bvnLast4 !== '') {
    this.level1.bvnLast4 = sanitizeLast4(bvnLast4);
  }
  if (ninEncrypted) this.level1.ninEncrypted = ninEncrypted;
  if (ninLast4 !== undefined && ninLast4 !== null && ninLast4 !== '') {
    this.level1.ninLast4 = sanitizeLast4(ninLast4);
  }

  if (!this.level1.bvnEncrypted && !this.level1.ninEncrypted) {
    const err = makeKycError('At least one encrypted BVN or NIN record is required for Level 1 KYC.', 'KYC_LEVEL1_MISSING_ID', 400);
    logger.failure('kyc.submit_level1.missing_id', err, { stage: 'kyc', userId: this.user });
    throw err;
  }

  this.level1.submittedAt = new Date();
  this.status = 'under_review';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.submit_level1.save_failed', { level: 1 });
  logger.info(
    {
      event: 'kyc.level1.submitted',
      stage: 'kyc',
      userId: this.user,
      hasBvn: Boolean(this.level1.bvnEncrypted),
      hasNin: Boolean(this.level1.ninEncrypted)
    },
    'KYC Level 1 submitted for review.'
  );
  return saved;
};

kycSchema.methods.submitLevel2 = async function (idType, idNumber, idImage, selfieImage) {
  if (idType && !ID_TYPES.includes(idType)) {
    const err = makeKycError(`Invalid ID type "${idType}".`, 'KYC_INVALID_ID_TYPE', 400);
    logger.failure('kyc.submit_level2.invalid_id_type', err, { stage: 'kyc', userId: this.user, idType });
    throw err;
  }

  if (!this.level2) this.level2 = {};
  if (idType !== undefined) this.level2.idType = idType;
  if (idNumber !== undefined) this.level2.idNumber = idNumber ? String(idNumber).trim() : idNumber;
  if (idImage !== undefined) this.level2.idImage = idImage;
  if (selfieImage !== undefined) this.level2.selfieImage = selfieImage;
  this.level2.submittedAt = new Date();

  this.status = 'under_review';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.submit_level2.save_failed', { level: 2 });
  logger.info(
    {
      event: 'kyc.level2.submitted',
      stage: 'kyc',
      userId: this.user,
      idType: this.level2.idType || null,
      hasIdImage: Boolean(this.level2.idImage),
      hasSelfie: Boolean(this.level2.selfieImage)
    },
    'KYC Level 2 submitted for review.'
  );
  return saved;
};

kycSchema.methods.submitLevel3 = async function (address, city, state, utilityBill) {
  if (!this.level3) this.level3 = {};
  if (address !== undefined) this.level3.address = address ? String(address).trim() : address;
  if (city !== undefined) this.level3.city = city ? String(city).trim() : city;
  if (state !== undefined) this.level3.state = state ? String(state).trim() : state;
  if (utilityBill !== undefined) this.level3.utilityBill = utilityBill;
  this.level3.submittedAt = new Date();

  this.status = 'under_review';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.submit_level3.save_failed', { level: 3 });
  logger.info(
    {
      event: 'kyc.level3.submitted',
      stage: 'kyc',
      userId: this.user,
      hasUtilityBill: Boolean(this.level3.utilityBill)
    },
    'KYC Level 3 submitted for review.'
  );
  return saved;
};

kycSchema.methods.approveLevel1 = async function (verifiedBy) {
  if (!this.level1) this.level1 = {};
  this.level1.completed = true;
  this.level1.verifiedAt = new Date();
  this.level1.verifiedBy = sanitizeObjectId(verifiedBy, 'level1.verifiedBy', this.user);
  this.currentLevel = Math.max(Number(this.currentLevel) || 0, 1);
  this.status = 'approved';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.approve_level1.save_failed', { level: 1 });
  logger.info(
    {
      event: 'kyc.level1.approved',
      stage: 'kyc',
      userId: this.user,
      verifiedBy: this.level1.verifiedBy || null,
      currentLevel: this.currentLevel
    },
    'KYC Level 1 approved.'
  );
  return saved;
};

kycSchema.methods.approveLevel2 = async function (verifiedBy) {
  if (!this.level2) this.level2 = {};
  this.level2.completed = true;
  this.level2.verifiedAt = new Date();
  this.level2.verifiedBy = sanitizeObjectId(verifiedBy, 'level2.verifiedBy', this.user);
  this.currentLevel = Math.max(Number(this.currentLevel) || 0, 2);
  this.status = 'approved';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.approve_level2.save_failed', { level: 2 });
  logger.info(
    {
      event: 'kyc.level2.approved',
      stage: 'kyc',
      userId: this.user,
      verifiedBy: this.level2.verifiedBy || null,
      currentLevel: this.currentLevel
    },
    'KYC Level 2 approved.'
  );
  return saved;
};

kycSchema.methods.approveLevel3 = async function (verifiedBy) {
  if (!this.level3) this.level3 = {};
  this.level3.completed = true;
  this.level3.verifiedAt = new Date();
  this.level3.verifiedBy = sanitizeObjectId(verifiedBy, 'level3.verifiedBy', this.user);
  this.currentLevel = 3;
  this.status = 'approved';
  this.rejectionReason = null;
  this.rejectedAt = null;
  this.rejectedBy = null;

  const saved = await saveWithDiagnostic(this, 'kyc.approve_level3.save_failed', { level: 3 });
  logger.info(
    {
      event: 'kyc.level3.approved',
      stage: 'kyc',
      userId: this.user,
      verifiedBy: this.level3.verifiedBy || null,
      currentLevel: this.currentLevel
    },
    'KYC Level 3 approved.'
  );
  return saved;
};

kycSchema.methods.reject = async function (reason, rejectedBy = null) {
  const cleanReason = scrubText(reason, 500) || 'Submission did not meet verification requirements.';
  this.status = 'rejected';
  this.rejectionReason = cleanReason;
  this.rejectedAt = new Date();
  this.rejectedBy = sanitizeObjectId(rejectedBy, 'rejectedBy', this.user) || null;

  const saved = await saveWithDiagnostic(this, 'kyc.reject.save_failed', {
    rejectedBy: this.rejectedBy || undefined
  });

  logger.warn(
    {
      event: 'kyc.rejected',
      stage: 'kyc',
      userId: this.user,
      currentLevel: this.currentLevel,
      pendingLevel: computePendingLevel(this),
      rejectedBy: this.rejectedBy || null,
      reason: cleanReason
    },
    'KYC submission rejected.'
  );
  return saved;
};

kycSchema.methods.resetLevel = async function (level, options = {}) {
  const numericLevel = Number(level);
  if (!VALID_LEVELS.includes(numericLevel)) {
    const err = makeKycError(`Invalid KYC level "${level}". Expected 1, 2, or 3.`, 'INVALID_KYC_LEVEL', 400);
    logger.failure('kyc.reset_level.invalid_level', err, { stage: 'kyc', userId: this.user, level });
    throw err;
  }

  const clearVerificationData = Boolean(options && options.clearVerificationData);

  if (numericLevel === 1 && this.level1) {
    this.level1.completed = false;
    this.level1.verifiedAt = null;
    this.level1.verifiedBy = null;
    if (clearVerificationData) {
      this.level1.bvnEncrypted = undefined;
      this.level1.bvnLast4 = null;
      this.level1.bvnVerified = false;
      this.level1.bvnVerifiedAt = null;
      this.level1.ninEncrypted = undefined;
      this.level1.ninLast4 = null;
      this.level1.ninVerified = false;
      this.level1.ninVerifiedAt = null;
    }
  } else if (numericLevel === 2 && this.level2) {
    this.level2.completed = false;
    this.level2.verifiedAt = null;
    this.level2.verifiedBy = null;
    this.level2.idImageVerified = false;
    this.level2.selfieVerified = false;
  } else if (numericLevel === 3 && this.level3) {
    this.level3.completed = false;
    this.level3.verifiedAt = null;
    this.level3.verifiedBy = null;
    this.level3.utilityBillVerified = false;
  }

  this.currentLevel = computeCurrentLevel(this);
  this.status = this.currentLevel > 0 ? 'approved' : 'pending';

  const saved = await saveWithDiagnostic(this, 'kyc.reset_level.save_failed', { level: numericLevel });
  logger.warn(
    {
      event: 'kyc.level.reset',
      stage: 'kyc',
      userId: this.user,
      resetLevel: numericLevel,
      clearedVerificationData: clearVerificationData,
      currentLevel: this.currentLevel,
      status: this.status
    },
    `KYC Level ${numericLevel} reset.`
  );
  return saved;
};

kycSchema.methods.getSafeSummary = function () {
  return {
    currentLevel: this.currentLevel || 0,
    pendingLevel: computePendingLevel(this),
    status: this.status || 'pending',
    rejectionReason: this.rejectionReason || null,
    level1Completed: Boolean(this.level1 && this.level1.completed),
    level2Completed: Boolean(this.level2 && this.level2.completed),
    level3Completed: Boolean(this.level3 && this.level3.completed),
    bvnVerified: Boolean(this.level1 && this.level1.bvnVerified),
    ninVerified: Boolean(this.level1 && this.level1.ninVerified),
    bvnLast4: (this.level1 && this.level1.bvnLast4) || null,
    ninLast4: (this.level1 && this.level1.ninLast4) || null,
    updatedAt: this.updatedAt || null
  };
};

// ============================================================================
// STATIC METHODS
// ============================================================================
kycSchema.statics.ID_TYPES = ID_TYPES;
kycSchema.statics.KYC_STATUSES = KYC_STATUSES;

kycSchema.statics.findByUser = function (userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    logger.warn(
      { event: 'kyc.find_by_user.invalid_id', stage: 'kyc' },
      'Invalid userId passed to KYC.findByUser.'
    );
    return Promise.resolve(null);
  }
  return this.findOne({ user: userId });
};

kycSchema.statics.findPending = function (options = {}) {
  const statuses = options.includePartial
    ? ['under_review', 'bvn_verified_awaiting_nin', 'bvn_verified_nin_failed']
    : ['under_review'];

  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 250);
  const skip = Math.max(Number(options.skip) || 0, 0);

  return this.find({ status: { $in: statuses } })
    .populate('user', 'name email phoneNumber')
    .sort({ createdAt: 1 })
    .skip(skip)
    .limit(limit);
};

// ============================================================================
// JSON TRANSFORMATION (never leak encrypted BVN/NIN ciphertexts to clients)
// ============================================================================
kycSchema.set('toJSON', {
  virtuals: true,
  flattenMaps: true,
  transform: function (doc, ret) {
    if (ret.level1 && typeof ret.level1 === 'object') {
      ret.level1.hasBvn = Boolean(ret.level1.bvnEncrypted);
      ret.level1.hasNin = Boolean(ret.level1.ninEncrypted);
      delete ret.level1.bvnEncrypted;
      delete ret.level1.ninEncrypted;
    }
    delete ret.__v;
    return ret;
  }
});

module.exports = mongoose.models.KYC || mongoose.model('KYC', kycSchema);
