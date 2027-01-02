'use strict';

const crypto = require('crypto');
const logger = require('./logger');

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

let warnedJwtFallback = false;
let warnedMissingKey = false;

function makeCryptoError(message, code, statusCode = 500) {
    const err = new Error(message);
    err.code = code;
    err.statusCode = statusCode;
    return err;
}

function deriveKey(secret) {
    return crypto.createHash('sha256')
        .update(String(secret), 'utf8')
        .digest();
}

function getKeyRing() {
    const dedicatedKey = String(process.env.KYC_ENCRYPTION_KEY || '').trim();
    const previousDedicatedKey = String(process.env.KYC_ENCRYPTION_KEY_PREVIOUS || '').trim();
    const jwtSecret = String(process.env.JWT_SECRET || '').trim();

    let primary = null;
    if (dedicatedKey) {
        primary = { source: 'KYC_ENCRYPTION_KEY', secret: dedicatedKey };
    } else if (jwtSecret) {
        primary = { source: 'JWT_SECRET', secret: jwtSecret };
    }

    const fallbacks = [];
    const seen = new Set(primary ? [primary.secret] : []);

    if (previousDedicatedKey && !seen.has(previousDedicatedKey)) {
        fallbacks.push({ source: 'KYC_ENCRYPTION_KEY_PREVIOUS', secret: previousDedicatedKey });
        seen.add(previousDedicatedKey);
    }

    if (jwtSecret && !seen.has(jwtSecret)) {
        fallbacks.push({ source: 'JWT_SECRET', secret: jwtSecret });
        seen.add(jwtSecret);
    }

    return { primary, fallbacks };
}

function requirePrimaryKey(context = {}) {
    const { primary } = getKeyRing();

    if (!primary) {
        if (!warnedMissingKey) {
            warnedMissingKey = true;
            logger.error(
                {
                    event: 'kyc.crypto.key_missing',
                    stage: 'kyc_crypto',
                    field: context.field || undefined,
                    userId: context.userId || undefined,
                    hint: 'Set KYC_ENCRYPTION_KEY (recommended) or JWT_SECRET in Render Dashboard -> Environment.'
                },
                'KYC encryption key is missing; refusing to encrypt/decrypt with an empty key.'
            );
        }
        throw makeCryptoError('KYC encryption key is not configured.', 'KYC_ENCRYPTION_KEY_MISSING', 500);
    }

    if (primary.source === 'JWT_SECRET' && !warnedJwtFallback) {
        warnedJwtFallback = true;
        logger.warn(
            {
                event: 'kyc.crypto.using_jwt_fallback',
                stage: 'kyc_crypto',
                hint: 'Set a dedicated KYC_ENCRYPTION_KEY in Render Dashboard so rotating JWT_SECRET does not break KYC records.'
            },
            'KYC encryption is falling back to JWT_SECRET.'
        );
    }

    return primary;
}

function parseEnvelope(value) {
    if (typeof value !== 'string') {
        return { ok: false, reason: 'non_string_payload' };
    }

    const trimmed = value.trim();
    const parts = trimmed.split(':');
    if (parts.length !== 4) {
        return { ok: false, reason: 'wrong_segment_count', segmentCount: parts.length };
    }

    const [version, ivText, tagText, encryptedText] = parts;
    if (version !== VERSION) {
        return { ok: false, reason: 'unsupported_version', version };
    }

    if (!ivText || !tagText || !encryptedText) {
        return { ok: false, reason: 'empty_segment' };
    }

    if (!BASE64URL_REGEX.test(ivText) || !BASE64URL_REGEX.test(tagText) || !BASE64URL_REGEX.test(encryptedText)) {
        return { ok: false, reason: 'invalid_base64url' };
    }

    const iv = Buffer.from(ivText, 'base64url');
    const authTag = Buffer.from(tagText, 'base64url');
    const encrypted = Buffer.from(encryptedText, 'base64url');

    if (iv.length !== IV_LENGTH) {
        return { ok: false, reason: 'invalid_iv_length', ivLength: iv.length };
    }

    if (authTag.length !== AUTH_TAG_LENGTH) {
        return { ok: false, reason: 'invalid_tag_length', tagLength: authTag.length };
    }

    if (encrypted.length === 0) {
        return { ok: false, reason: 'empty_ciphertext' };
    }

    return { ok: true, version, iv, authTag, encrypted };
}

/**
 * Encrypt sensitive KYC strings (BVN/NIN) with AES-256-GCM.
 * Preserves the exact v1:<iv>:<tag>:<ciphertext> format.
 */
function encrypt(value, context = {}) {
    if (value === null || value === undefined) {
        const err = makeCryptoError('Cannot encrypt null or undefined KYC value.', 'KYC_ENCRYPTION_INVALID_INPUT', 400);
        logger.failure('kyc.crypto.encrypt_invalid_input', err, {
            stage: 'kyc_crypto',
            field: context.field || undefined,
            userId: context.userId || undefined
        });
        throw err;
    }

    const plaintext = String(value);
    if (!plaintext.trim()) {
        const err = makeCryptoError('Cannot encrypt an empty KYC value.', 'KYC_ENCRYPTION_INVALID_INPUT', 400);
        logger.failure('kyc.crypto.encrypt_invalid_input', err, {
            stage: 'kyc_crypto',
            field: context.field || undefined,
            userId: context.userId || undefined
        });
        throw err;
    }

    const primary = requirePrimaryKey(context);

    try {
        const iv = crypto.randomBytes(IV_LENGTH);
        const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(primary.secret), iv, {
            authTagLength: AUTH_TAG_LENGTH
        });
        const encrypted = Buffer.concat([
            cipher.update(plaintext, 'utf8'),
            cipher.final()
        ]);
        const authTag = cipher.getAuthTag();
        return `${VERSION}:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
    } catch (err) {
        logger.failure('kyc.crypto.encrypt_failed', err, {
            stage: 'kyc_crypto',
            keySource: primary.source,
            field: context.field || undefined,
            userId: context.userId || undefined
        });
        throw err;
    }
}

/**
 * Decrypt v1 AES-256-GCM KYC ciphertext.
 * Returns null for empty/unreadable values (unless options.throwOnError is true)
 * and logs redacted diagnostic details to Render on failure.
 */
function decrypt(value, options = {}) {
    if (value === null || value === undefined || value === '') {
        return null;
    }

    const parsed = parseEnvelope(value);
    if (!parsed.ok) {
        logger.warn(
            {
                event: 'kyc.crypto.decrypt_invalid_format',
                stage: 'kyc_crypto',
                reason: parsed.reason,
                version: parsed.version || undefined,
                segmentCount: parsed.segmentCount || undefined,
                ivLength: parsed.ivLength || undefined,
                tagLength: parsed.tagLength || undefined,
                field: options.field || undefined,
                userId: options.userId || undefined,
                hint: 'Stored KYC ciphertext is malformed or uses an unsupported encryption version.'
            },
            'KYC ciphertext failed format validation.'
        );
        if (options.throwOnError) {
            throw makeCryptoError('Stored KYC data format is invalid.', 'KYC_DECRYPT_INVALID_FORMAT', 500);
        }
        return null;
    }

    const { primary, fallbacks } = getKeyRing();
    if (!primary) {
        logger.error(
            {
                event: 'kyc.crypto.key_missing',
                stage: 'kyc_crypto',
                field: options.field || undefined,
                userId: options.userId || undefined,
                hint: 'Set KYC_ENCRYPTION_KEY or JWT_SECRET in Render Dashboard -> Environment.'
            },
            'Cannot decrypt KYC data because no encryption key is configured.'
        );
        if (options.throwOnError) {
            throw makeCryptoError('KYC encryption key is not configured.', 'KYC_ENCRYPTION_KEY_MISSING', 500);
        }
        return null;
    }

    const candidates = [primary, ...fallbacks];
    const triedSources = [];
    let lastError = null;

    for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i];
        triedSources.push(candidate.source);

        try {
            const decipher = crypto.createDecipheriv(ALGORITHM, deriveKey(candidate.secret), parsed.iv, {
                authTagLength: AUTH_TAG_LENGTH
            });
            decipher.setAuthTag(parsed.authTag);
            const plaintext = Buffer.concat([
                decipher.update(parsed.encrypted),
                decipher.final()
            ]).toString('utf8');

            if (i > 0) {
                logger.warn(
                    {
                        event: 'kyc.crypto.decrypted_with_fallback_key',
                        stage: 'kyc_crypto',
                        primaryKeySource: primary.source,
                        usedKeySource: candidate.source,
                        field: options.field || undefined,
                        userId: options.userId || undefined,
                        hint: 'Record was encrypted under a previous key or JWT_SECRET. Re-encrypt it under KYC_ENCRYPTION_KEY when updating.'
                    },
                    `KYC record decrypted with fallback key (${candidate.source}).`
                );
            }

            return plaintext;
        } catch (err) {
            lastError = err;
        }
    }

    logger.failure('kyc.crypto.decrypt_failed', lastError || new Error('Decryption authentication failed'), {
        stage: 'kyc_crypto',
        version: parsed.version,
        primaryKeySource: primary.source,
        triedSources,
        field: options.field || undefined,
        userId: options.userId || undefined,
        hint: 'Likely cause: KYC_ENCRYPTION_KEY or JWT_SECRET changed since this record was encrypted, or ciphertext was corrupted. Set KYC_ENCRYPTION_KEY_PREVIOUS temporarily if migrating.'
    });

    if (options.throwOnError) {
        throw makeCryptoError('Failed to decrypt stored KYC data.', 'KYC_DECRYPT_FAILED', 500);
    }

    return null;
}

/**
 * Check whether a stored string matches the v1 encrypted envelope format.
 */
function isEncrypted(value) {
    return parseEnvelope(value).ok;
}

/**
 * Safely extract only the last 4 digits (returns null if fewer than 4 digits).
 */
function maskLast4(value) {
    if (value === null || value === undefined) return null;
    const digits = String(value).replace(/\D/g, '');
    return digits.length >= 4 ? digits.slice(-4) : null;
}

/**
 * Deterministic keyed HMAC-SHA256 blind index for duplicate checks without storing plaintext.
 */
function hashForLookup(value, options = {}) {
    if (value === null || value === undefined) return null;
    let normalized = String(value).trim();
    if (options.digitsOnly) {
        normalized = normalized.replace(/\D/g, '');
    }
    if (!normalized) return null;

    const primary = requirePrimaryKey(options);
    return crypto.createHmac('sha256', deriveKey(primary.secret))
        .update(normalized, 'utf8')
        .digest('hex');
}

/**
 * Safe non-secret diagnostics for startup / health endpoints.
 */
function getEncryptionStatus() {
    const { primary, fallbacks } = getKeyRing();
    return {
        configured: Boolean(primary),
        primaryKeySource: primary ? primary.source : null,
        usingDedicatedKey: Boolean(primary && primary.source === 'KYC_ENCRYPTION_KEY'),
        fallbackCount: fallbacks.length,
        algorithm: ALGORITHM,
        version: VERSION
    };
}

module.exports = {
    encrypt,
    decrypt,
    isEncrypted,
    maskLast4,
    hashForLookup,
    getEncryptionStatus
};
