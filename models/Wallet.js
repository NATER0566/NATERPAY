'use strict';

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const logger = require('../utils/logger');

const PIN_FORMAT_REGEX = /^\d{4,6}$/;
const BCRYPT_SALT_ROUNDS = 10;

// ============================================================================
// EXACT INTEGER-KOBO HELPERS (no float drift, handles Decimal128)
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
  const fracPadded = ((match[3] || '') + '000').slice(0, 3);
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
  const kobo = parseAmountToKobo(val);
  return kobo === null ? '0.00' : formatKobo(kobo);
}

function resolvePositiveKobo({ amountKobo, amount }) {
  let kobo = null;
  if (amountKobo !== undefined && amountKobo !== null) {
    if (typeof amountKobo === 'bigint') {
      kobo = amountKobo;
    } else if (Number.isInteger(Number(amountKobo)) && Number.isFinite(Number(amountKobo))) {
      kobo = BigInt(Number(amountKobo));
    }
  } else if (amount !== undefined && amount !== null) {
    kobo = parseAmountToKobo(amount);
  }

  if (kobo === null || kobo <= 0n) {
    const err = new Error('Amount must be a positive numeric value.');
    err.code = 'INVALID_AMOUNT';
    err.statusCode = 400;
    throw err;
  }

  return kobo;
}

function makeWalletError(message, code, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

// ============================================================================
// WALLET SCHEMA
// ============================================================================
const walletSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true
  },
  // Ensure default is 0 so it is never 'undefined'
  balance: {
    type: mongoose.Schema.Types.Decimal128,
    default: 0
  },
  availableBalance: {
    type: mongoose.Schema.Types.Decimal128,
    default: 0
  },
  pin: {
    type: String,
    default: null
  },
  pinFailedAttempts: {
    type: Number,
    default: 0,
    min: 0
  },
  pinLockedUntil: {
    type: Date,
    default: null
  },
  isFrozen: {
    type: Boolean,
    default: false
  },
  frozenReason: {
    type: String,
    default: null
  },
  frozenAt: {
    type: Date,
    default: null
  },
  currency: {
    type: String,
    default: 'NGN',
    uppercase: true,
    trim: true
  },
  lastCreditedAt: {
    type: Date,
    default: null
  },
  lastDebitedAt: {
    type: Date,
    default: null
  },
  lastCreditTransaction: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    default: null
  },
  virtualAccount: {
    provider: { type: String, default: null },
    bankName: { type: String, default: null },
    bankCode: { type: String, default: null },
    accountNumber: { type: String, default: null },
    accountName: { type: String, default: null },
    accountReference: { type: String, default: null },
    businessId: { type: String, default: null },
    providerAccountId: { type: String, default: null },
    providerUserId: { type: String, default: null },
    status: { type: String, default: null },
    createdAt: { type: Date, default: null }
  },
  // Short-lived atomic lock preventing concurrent duplicate account creation
  virtualAccountLockUntil: {
    type: Date,
    default: null
  }
}, {
  timestamps: true
});

// Existing partial unique index kept byte-for-byte identical
walletSchema.index(
  { 'virtualAccount.accountNumber': 1 },
  {
    unique: true,
    partialFilterExpression: {
      'virtualAccount.accountNumber': { $type: 'string' }
    }
  }
);

// Non-unique partial index for fast webhook reference lookups
walletSchema.index(
  { 'virtualAccount.accountReference': 1 },
  {
    name: 'idx_wallet_va_reference',
    partialFilterExpression: {
      'virtualAccount.accountReference': { $type: 'string' }
    }
  }
);

// ============================================================================
// VIRTUALS
// ============================================================================
walletSchema.virtual('pinSet').get(function () {
  return !!this.pin;
});

walletSchema.virtual('hasVirtualAccount').get(function () {
  return Boolean(this.virtualAccount && this.virtualAccount.accountNumber);
});

// ============================================================================
// INSTANCE METHODS
// ============================================================================
walletSchema.methods.isPinLocked = function () {
  return Boolean(this.pinLockedUntil && this.pinLockedUntil.getTime() > Date.now());
};

// Securely hash the PIN before saving
walletSchema.methods.setPin = async function (rawPin) {
  const cleaned = String(rawPin === undefined || rawPin === null ? '' : rawPin).trim();
  if (!PIN_FORMAT_REGEX.test(cleaned)) {
    throw makeWalletError('Transaction PIN must be 4 to 6 numeric digits.', 'INVALID_PIN_FORMAT', 400);
  }

  const salt = await bcrypt.genSalt(BCRYPT_SALT_ROUNDS);
  this.pin = await bcrypt.hash(cleaned, salt);
  this.pinFailedAttempts = 0;
  this.pinLockedUntil = null;
  const saved = await this.save();

  logger.info(
    { event: 'wallet.pin.updated', stage: 'wallet', userId: this.user },
    'Wallet transaction PIN updated.'
  );
  return saved;
};

// Pure PIN verification (no unexpected doc.save() side effects)
walletSchema.methods.verifyPin = async function (rawPin) {
  if (!this.pin) return false;
  if (this.isPinLocked()) {
    logger.warn(
      {
        event: 'wallet.pin.verify_blocked_locked',
        stage: 'wallet',
        userId: this.user,
        lockedUntil: this.pinLockedUntil
      },
      'Blocked wallet PIN verification because PIN is temporarily locked.'
    );
    return false;
  }

  const cleaned = String(rawPin === undefined || rawPin === null ? '' : rawPin).trim();
  if (!cleaned) return false;

  try {
    return await bcrypt.compare(cleaned, this.pin);
  } catch (err) {
    logger.failure('wallet.pin.verify_error', err, {
      stage: 'wallet',
      userId: this.user,
      hint: 'Stored wallet PIN hash may be corrupted.'
    });
    return false;
  }
};

walletSchema.methods.recordPinFailure = async function ({ maxAttempts = 5, lockMinutes = 30 } = {}) {
  const updated = await this.constructor.findByIdAndUpdate(
    this._id,
    { $inc: { pinFailedAttempts: 1 } },
    { new: true }
  );

  if (!updated) return null;

  if (updated.pinFailedAttempts >= maxAttempts && !updated.isPinLocked()) {
    const lockUntil = new Date(Date.now() + lockMinutes * 60 * 1000);
    await this.constructor.updateOne(
      { _id: this._id },
      { $set: { pinLockedUntil: lockUntil } }
    );
    updated.pinLockedUntil = lockUntil;

    logger.warn(
      {
        event: 'wallet.pin.locked',
        stage: 'wallet',
        userId: this.user,
        attempts: updated.pinFailedAttempts,
        lockedUntil: lockUntil
      },
      'Wallet PIN locked after repeated failed attempts.'
    );
  }

  return updated;
};

walletSchema.methods.resetPinFailures = async function () {
  if (!this.pinFailedAttempts && !this.pinLockedUntil) return;
  await this.constructor.updateOne(
    { _id: this._id },
    { $set: { pinFailedAttempts: 0, pinLockedUntil: null } }
  );
};

walletSchema.methods.freeze = async function (reason, actor = null) {
  this.isFrozen = true;
  this.frozenReason = reason ? String(reason).slice(0, 300) : 'Frozen by administration';
  this.frozenAt = new Date();
  const saved = await this.save();

  logger.warn(
    {
      event: 'wallet.frozen',
      stage: 'wallet',
      userId: this.user,
      actor: actor ? String(actor) : undefined,
      reason: this.frozenReason
    },
    'Wallet frozen.'
  );
  return saved;
};

walletSchema.methods.unfreeze = async function (actor = null) {
  this.isFrozen = false;
  this.frozenReason = null;
  this.frozenAt = null;
  const saved = await this.save();

  logger.info(
    {
      event: 'wallet.unfrozen',
      stage: 'wallet',
      userId: this.user,
      actor: actor ? String(actor) : undefined
    },
    'Wallet unfrozen.'
  );
  return saved;
};

walletSchema.methods.getPublicSummary = function () {
  const json = this.toJSON();
  return {
    balance: json.balance,
    availableBalance: json.availableBalance,
    currency: json.currency || 'NGN',
    isFrozen: Boolean(json.isFrozen),
    pinSet: Boolean(json.pinSet),
    hasVirtualAccount: Boolean(json.virtualAccount && json.virtualAccount.accountNumber),
    virtualAccount: json.virtualAccount && json.virtualAccount.accountNumber
      ? {
          provider: json.virtualAccount.provider,
          bankName: json.virtualAccount.bankName,
          bankCode: json.virtualAccount.bankCode,
          accountNumber: json.virtualAccount.accountNumber,
          accountName: json.virtualAccount.accountName,
          status: json.virtualAccount.status,
          createdAt: json.virtualAccount.createdAt
        }
      : null
  };
};

// ============================================================================
// STATIC HELPERS & ATOMIC LEDGER OPERATIONS
// ============================================================================
walletSchema.statics.parseAmountToKobo = parseAmountToKobo;
walletSchema.statics.formatKobo = formatKobo;
walletSchema.statics.koboToDecimal128 = koboToDecimal128;

walletSchema.statics.findByUser = function (userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    logger.warn(
      { event: 'wallet.find_by_user.invalid_id', stage: 'wallet' },
      'Invalid userId passed to Wallet.findByUser.'
    );
    return Promise.resolve(null);
  }
  return this.findOne({ user: userId });
};

walletSchema.statics.ensureWalletForUser = async function (userId, { session = null } = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw makeWalletError('Invalid user identifier for wallet lookup.', 'INVALID_USER_ID', 400);
  }

  try {
    const opts = { new: true, upsert: true, setDefaultsOnInsert: true };
    if (session) opts.session = session;

    return await this.findOneAndUpdate(
      { user: userId },
      {
        $setOnInsert: {
          user: userId,
          balance: koboToDecimal128(0n),
          availableBalance: koboToDecimal128(0n),
          currency: 'NGN',
          isFrozen: false
        }
      },
      opts
    );
  } catch (err) {
    // Handle concurrent first-wallet upsert race cleanly
    if (err && err.code === 11000 && !session) {
      const existing = await this.findOne({ user: userId });
      if (existing) return existing;
    }

    logger.failure('wallet.ensure.failed', err, {
      stage: 'wallet',
      userId,
      hint: 'Check MongoDB connectivity and wallets collection unique index on user.'
    });
    throw err;
  }
};

walletSchema.statics.findByVirtualAccountNumber = function (accountNumber) {
  const cleaned = typeof accountNumber === 'string' ? accountNumber.trim() : '';
  if (!cleaned) {
    logger.warn(
      { event: 'wallet.find_by_va_number.empty', stage: 'wallet' },
      'Skipped wallet lookup because virtual account number was empty.'
    );
    return Promise.resolve(null);
  }
  return this.findOne({ 'virtualAccount.accountNumber': cleaned });
};

walletSchema.statics.findByVirtualAccountReference = function (accountReference) {
  const cleaned = typeof accountReference === 'string' ? accountReference.trim() : '';
  if (!cleaned) {
    logger.warn(
      { event: 'wallet.find_by_va_ref.empty', stage: 'wallet' },
      'Skipped wallet lookup because virtual account reference was empty.'
    );
    return Promise.resolve(null);
  }
  return this.findOne({ 'virtualAccount.accountReference': cleaned });
};

walletSchema.statics.acquireVirtualAccountLock = async function (userId, ttlMs = 30000) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw makeWalletError('Invalid user identifier for virtual account lock.', 'INVALID_USER_ID', 400);
  }

  await this.ensureWalletForUser(userId);

  const now = new Date();
  const lockUntil = new Date(now.getTime() + Math.max(Number(ttlMs) || 30000, 5000));

  const locked = await this.findOneAndUpdate(
    {
      user: userId,
      $or: [
        { virtualAccountLockUntil: null },
        { virtualAccountLockUntil: { $lte: now } }
      ]
    },
    { $set: { virtualAccountLockUntil: lockUntil } },
    { new: true }
  );

  if (locked) {
    logger.info(
      { event: 'wallet.va_lock.acquired', stage: 'pocketfi_va', userId, lockUntil },
      'Acquired virtual account creation lock.'
    );
    return { acquired: true, wallet: locked };
  }

  logger.warn(
    { event: 'wallet.va_lock.contended', stage: 'pocketfi_va', userId },
    'Blocked duplicate concurrent virtual account creation request.'
  );
  return { acquired: false, wallet: null };
};

walletSchema.statics.releaseVirtualAccountLock = async function (userId) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return;
  try {
    await this.updateOne(
      { user: userId },
      { $set: { virtualAccountLockUntil: null } }
    );
    logger.info(
      { event: 'wallet.va_lock.released', stage: 'pocketfi_va', userId },
      'Released virtual account creation lock.'
    );
  } catch (err) {
    logger.failure('wallet.va_lock.release_failed', err, {
      stage: 'pocketfi_va',
      userId,
      hint: 'Lock will expire automatically after virtualAccountLockUntil passes.'
    });
  }
};

/**
 * Atomic credit using integer kobo -> Decimal128 $inc.
 * Returns fresh wallet + exact balanceBefore/balanceAfter strings for Transaction ledger.
 */
walletSchema.statics.creditAtomically = async function ({
  userId,
  amountKobo,
  amount,
  transactionId = null,
  reference = null,
  source = 'system',
  allowFrozen = false,
  createIfMissing = true,
  session = null
} = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw makeWalletError('Invalid userId for wallet credit.', 'INVALID_USER_ID', 400);
  }

  const creditKobo = resolvePositiveKobo({ amountKobo, amount });
  const deltaDecimal = koboToDecimal128(creditKobo);

  if (createIfMissing) {
    await this.ensureWalletForUser(userId, { session });
  }

  const filter = { user: userId };
  if (!allowFrozen) {
    filter.isFrozen = { $ne: true };
  }

  const setFields = { lastCreditedAt: new Date() };
  if (transactionId && mongoose.Types.ObjectId.isValid(transactionId)) {
    setFields.lastCreditTransaction = transactionId;
  }

  const opts = { new: true };
  if (session) opts.session = session;

  try {
    const updated = await this.findOneAndUpdate(
      filter,
      {
        $inc: {
          balance: deltaDecimal,
          availableBalance: deltaDecimal
        },
        $set: setFields
      },
      opts
    );

    if (!updated) {
      const existingQuery = this.findOne({ user: userId }).select('isFrozen frozenReason');
      if (session) existingQuery.session(session);
      const existing = await existingQuery;

      if (!existing) {
        logger.error(
          { event: 'wallet.credit.not_found', stage: 'wallet', userId, reference, source },
          'Wallet not found during credit attempt.'
        );
        throw makeWalletError('Wallet record not found.', 'WALLET_NOT_FOUND', 404);
      }

      logger.warn(
        {
          event: 'wallet.credit.blocked_frozen',
          stage: 'wallet',
          userId,
          reference,
          source,
          frozenReason: existing.frozenReason || undefined
        },
        'Wallet credit blocked because wallet is frozen.'
      );
      throw makeWalletError('Wallet is frozen; deposit requires manual review.', 'WALLET_FROZEN', 423);
    }

    const balanceAfterKobo = parseAmountToKobo(updated.availableBalance);
    const totalAfterKobo = parseAmountToKobo(updated.balance);
    const safeAfterKobo = balanceAfterKobo !== null ? balanceAfterKobo : (totalAfterKobo || 0n);
    const safeBeforeKobo = safeAfterKobo - creditKobo;

    logger.info(
      {
        event: 'wallet.credit.applied',
        stage: 'wallet',
        userId,
        reference: reference || undefined,
        txId: transactionId || undefined,
        source,
        creditAmount: formatKobo(creditKobo),
        balanceBefore: formatKobo(safeBeforeKobo),
        balanceAfter: formatKobo(safeAfterKobo)
      },
      'Wallet credited atomically.'
    );

    return {
      wallet: updated,
      creditKobo,
      balanceBeforeKobo: safeBeforeKobo,
      balanceAfterKobo: safeAfterKobo,
      balanceBefore: formatKobo(safeBeforeKobo),
      balanceAfter: formatKobo(safeAfterKobo)
    };
  } catch (err) {
    if (err.code === 'WALLET_NOT_FOUND' || err.code === 'WALLET_FROZEN') {
      throw err;
    }

    const hint = err.code === 14
      ? 'Legacy wallet balance or availableBalance is null/non-numeric in MongoDB; convert it to Decimal128(0).'
      : 'Check MongoDB Atlas health and wallet document integrity.';

    logger.failure('wallet.credit.failed', err, {
      stage: 'wallet',
      userId,
      reference: reference || undefined,
      txId: transactionId || undefined,
      source,
      creditAmount: formatKobo(creditKobo),
      hint
    });
    throw err;
  }
};

/**
 * Atomic debit using integer kobo -> conditional $gte + Decimal128 $inc.
 */
walletSchema.statics.debitAtomically = async function ({
  userId,
  amountKobo,
  amount,
  reference = null,
  source = 'system',
  session = null
} = {}) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw makeWalletError('Invalid userId for wallet debit.', 'INVALID_USER_ID', 400);
  }

  const debitKobo = resolvePositiveKobo({ amountKobo, amount });
  const requiredDecimal = koboToDecimal128(debitKobo);
  const negativeDelta = koboToDecimal128(-debitKobo);

  const opts = { new: true };
  if (session) opts.session = session;

  try {
    const updated = await this.findOneAndUpdate(
      {
        user: userId,
        isFrozen: { $ne: true },
        availableBalance: { $gte: requiredDecimal }
      },
      {
        $inc: {
          balance: negativeDelta,
          availableBalance: negativeDelta
        },
        $set: { lastDebitedAt: new Date() }
      },
      opts
    );

    if (!updated) {
      const existingQuery = this.findOne({ user: userId }).select('isFrozen availableBalance balance');
      if (session) existingQuery.session(session);
      const existing = await existingQuery;

      if (!existing) {
        logger.error(
          { event: 'wallet.debit.not_found', stage: 'wallet', userId, reference, source },
          'Wallet not found during debit attempt.'
        );
        throw makeWalletError('Wallet record not found.', 'WALLET_NOT_FOUND', 404);
      }

      if (existing.isFrozen) {
        logger.warn(
          { event: 'wallet.debit.blocked_frozen', stage: 'wallet', userId, reference, source },
          'Wallet debit blocked because wallet is frozen.'
        );
        throw makeWalletError('Wallet is currently frozen.', 'WALLET_FROZEN', 403);
      }

      logger.warn(
        {
          event: 'wallet.debit.insufficient_funds',
          stage: 'wallet',
          userId,
          reference,
          source,
          requestedAmount: formatKobo(debitKobo),
          availableBalance: formatDecimalField(existing.availableBalance)
        },
        'Wallet debit rejected due to insufficient available balance.'
      );
      throw makeWalletError('Insufficient wallet balance.', 'INSUFFICIENT_FUNDS', 400);
    }

    const safeAfterKobo = parseAmountToKobo(updated.availableBalance) || 0n;
    const safeBeforeKobo = safeAfterKobo + debitKobo;

    logger.info(
      {
        event: 'wallet.debit.applied',
        stage: 'wallet',
        userId,
        reference: reference || undefined,
        source,
        debitAmount: formatKobo(debitKobo),
        balanceBefore: formatKobo(safeBeforeKobo),
        balanceAfter: formatKobo(safeAfterKobo)
      },
      'Wallet debited atomically.'
    );

    return {
      wallet: updated,
      debitKobo,
      balanceBeforeKobo: safeBeforeKobo,
      balanceAfterKobo: safeAfterKobo,
      balanceBefore: formatKobo(safeBeforeKobo),
      balanceAfter: formatKobo(safeAfterKobo)
    };
  } catch (err) {
    if (
      err.code === 'WALLET_NOT_FOUND' ||
      err.code === 'WALLET_FROZEN' ||
      err.code === 'INSUFFICIENT_FUNDS'
    ) {
      throw err;
    }

    const hint = err.code === 14
      ? 'Legacy wallet balance or availableBalance is null/non-numeric in MongoDB; convert it to Decimal128(0).'
      : 'Check MongoDB Atlas health and wallet document integrity.';

    logger.failure('wallet.debit.failed', err, {
      stage: 'wallet',
      userId,
      reference: reference || undefined,
      source,
      debitAmount: formatKobo(debitKobo),
      hint
    });
    throw err;
  }
};

// ============================================================================
// JSON TRANSFORMATION (exact Decimal128 strings + strip sensitive internals)
// ============================================================================
walletSchema.set('toJSON', {
  virtuals: true,
  transform: function (doc, ret) {
    ret.balance = formatDecimalField(ret.balance);
    ret.availableBalance = formatDecimalField(ret.availableBalance);
    delete ret.pin;
    delete ret.pinFailedAttempts;
    delete ret.pinLockedUntil;
    delete ret.virtualAccountLockUntil;
    return ret;
  }
});

module.exports = mongoose.models.Wallet || mongoose.model('Wallet', walletSchema);
