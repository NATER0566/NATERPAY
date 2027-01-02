'use strict';

/*
 * PocketFi Dedicated Virtual Account Service (Live Production Spec)
 *
 * Official documented base URLs:
 *   Live:    https://api.pocketfi.ng/api/v1
 *   Sandbox: https://api.pocketfi.ng/api/test
 *
 * Confirmed endpoints implemented here (without duplicating /api/v1):
 *   POST  /virtual-accounts/create
 *   GET   /virtual-accounts/fetch?businessId={businessId}
 *
 * Dynamic virtual accounts (documented in repo, NOT exposed in customer UI):
 *   Same POST /virtual-accounts/create endpoint with:
 *     amount (string, required), type ("dynamic", required),
 *     bank ("saveheaven" | "kuda" | "nomba"),
 *     expiry_minutes (integer, Nomba only, min 5, default 30),
 *     expiryDate (string, Nomba only, overrides expiry_minutes).
 *
 * Pay Online Checkout initialize / verify endpoints are intentionally NOT
 * hardcoded here until the exact official PocketFi checkout contract is confirmed.
 */

const crypto = require('crypto');
const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');

const STATIC_BANKS = Object.freeze(['nomba', 'kuda', 'paga', 'palmpay']);
const DYNAMIC_BANKS = Object.freeze(['saveheaven', 'kuda', 'nomba']);
const DEFAULT_BASE_URL = 'https://api.pocketfi.ng/api/v1';
const DEFAULT_REQUEST_TIMEOUT_MS = 25000;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ELEVEN_DIGITS_REGEX = /^\d{11}$/;
const SHA512_HEX_REGEX = /^[0-9a-f]{128}$/;

let warnedSandboxInProd = false;
let warnedInsecureBaseUrl = false;

class PocketFiError extends Error {
    constructor(
        message,
        {
            statusCode = 502,
            code = 'POCKETFI_ERROR',
            providerStatus = null,
            validationErrors = null
        } = {}
    ) {
        super(message);
        this.name = 'PocketFiError';
        this.statusCode = statusCode;
        this.httpStatus = statusCode;
        this.code = code;
        this.providerStatus = providerStatus;
        this.validationErrors = validationErrors;
    }
}

// ============================================================================
// EXACT INTEGER-KOBO HELPERS (no float drift)
// ============================================================================
function parseAmountToKobo(val) {
    if (val === undefined || val === null) return null;
    let raw = (typeof val === 'object' && val.$numberDecimal !== undefined)
        ? String(val.$numberDecimal).trim()
        : String(val).trim();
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
    return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

// ============================================================================
// CONFIGURATION & URL HELPERS
// ============================================================================
function readRawPocketFiConfig() {
    const pf = (config.payment && config.payment.pocketfi) || {};
    const baseUrl = String(pf.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const apiToken = String(pf.apiToken || '').trim();
    const secretKey = String(pf.secretKey || '').trim();
    const webhookSecret = String(pf.webhookSecret || secretKey || '').trim();
    const businessId = String(pf.businessId || '').trim();
    const rawTimeout = Number(pf.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 3000 && rawTimeout <= 60000
        ? Math.floor(rawTimeout)
        : DEFAULT_REQUEST_TIMEOUT_MS;

    const webhookSecretSource = pf.webhookSecret
        ? 'POCKETFI_WEBHOOK_SECRET'
        : (secretKey ? 'POCKETFI_SECRET_KEY' : null);

    return {
        baseUrl,
        apiToken,
        secretKey,
        webhookSecret,
        webhookSecretSource,
        businessId,
        timeoutMs
    };
}

function checkBaseUrlWarnings(baseUrl) {
    if (!config.isProduction) return;

    if (baseUrl.includes('/api/test') && !warnedSandboxInProd) {
        warnedSandboxInProd = true;
        logger.warn(
            {
                event: 'pocketfi.config.sandbox_in_production',
                stage: 'pocketfi',
                provider: 'pocketfi',
                baseUrl,
                hint: 'POCKETFI_BASE_URL points to /api/test while NODE_ENV=production. Use https://api.pocketfi.ng/api/v1 for live accounts.'
            },
            'PocketFi is configured with sandbox URL in production.'
        );
    }

    if (!baseUrl.startsWith('https://') && !warnedInsecureBaseUrl) {
        warnedInsecureBaseUrl = true;
        logger.warn(
            {
                event: 'pocketfi.config.insecure_base_url',
                stage: 'pocketfi',
                provider: 'pocketfi',
                baseUrl,
                hint: 'Use HTTPS for POCKETFI_BASE_URL in production.'
            },
            'PocketFi base URL is not using HTTPS.'
        );
    }
}

function getPocketFiConfig({ requireApi = true, requireWebhookSecret = false, context = {} } = {}) {
    const cfg = readRawPocketFiConfig();
    checkBaseUrlWarnings(cfg.baseUrl);

    if (requireApi) {
        const missing = [];
        if (!cfg.apiToken) missing.push('POCKETFI_API_TOKEN');
        if (!cfg.businessId) missing.push('POCKETFI_BUSINESS_ID');

        if (missing.length > 0) {
            const err = new PocketFiError(
                'Dedicated account service is temporarily unavailable because PocketFi is not fully configured.',
                { statusCode: 503, code: 'POCKETFI_NOT_CONFIGURED' }
            );
            logger.failure('pocketfi.config.missing', err, {
                stage: 'pocketfi',
                provider: 'pocketfi',
                missingEnvVars: missing,
                userId: context.userId || undefined,
                requestId: context.requestId || undefined,
                hint: `Set ${missing.join(' and ')} in Render Dashboard -> Environment.`
            });
            throw err;
        }
    }

    if (requireWebhookSecret) {
        const missing = [];
        if (!cfg.webhookSecret) missing.push('POCKETFI_WEBHOOK_SECRET or POCKETFI_SECRET_KEY');
        if (!cfg.businessId) missing.push('POCKETFI_BUSINESS_ID');

        if (missing.length > 0) {
            const err = new PocketFiError(
                'PocketFi webhook secret or business ID is not configured.',
                { statusCode: 503, code: 'POCKETFI_WEBHOOK_NOT_CONFIGURED' }
            );
            logger.failure('pocketfi.config.webhook_missing', err, {
                stage: 'pocketfi_webhook',
                provider: 'pocketfi',
                missingEnvVars: missing,
                requestId: context.requestId || undefined,
                hint: `Set ${missing.join(' and ')} in Render Dashboard -> Environment.`
            });
            throw err;
        }
    }

    return cfg;
}

function getProviderStatus() {
    const cfg = readRawPocketFiConfig();
    const missingEnvVars = [];
    if (!cfg.apiToken) missingEnvVars.push('POCKETFI_API_TOKEN');
    if (!cfg.secretKey && !cfg.webhookSecret) missingEnvVars.push('POCKETFI_SECRET_KEY');
    if (!cfg.businessId) missingEnvVars.push('POCKETFI_BUSINESS_ID');

    return {
        provider: 'pocketfi',
        configured: Boolean(cfg.apiToken && cfg.businessId),
        webhookConfigured: Boolean(cfg.webhookSecret && cfg.businessId),
        webhookSecretSource: cfg.webhookSecretSource,
        missingEnvVars,
        baseUrl: cfg.baseUrl,
        mode: cfg.baseUrl.includes('/api/test') ? 'sandbox' : 'live',
        timeoutMs: cfg.timeoutMs,
        staticBanks: STATIC_BANKS,
        dynamicBanks: DYNAMIC_BANKS
    };
}

function buildEndpointUrl(baseUrl, pathSuffix) {
    const cleanBase = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    let cleanPath = String(pathSuffix || '').trim();
    if (!cleanPath.startsWith('/')) {
        cleanPath = `/${cleanPath}`;
    }

    // Prevent accidental /api/v1/api/v1 or /api/test/api/test duplication
    if (cleanBase.endsWith('/api/v1') && cleanPath.startsWith('/api/v1/')) {
        cleanPath = cleanPath.slice('/api/v1'.length);
    } else if (cleanBase.endsWith('/api/test') && cleanPath.startsWith('/api/test/')) {
        cleanPath = cleanPath.slice('/api/test'.length);
    }

    return `${cleanBase}${cleanPath}`;
}

function buildHeaders(apiToken) {
    return {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
    };
}

// ============================================================================
// SANITIZATION & ERROR CLASSIFICATION
// ============================================================================
function flattenValidationErrors(errorsObj) {
    if (!errorsObj || typeof errorsObj !== 'object') return '';
    const messages = [];
    for (const value of Object.values(errorsObj)) {
        if (Array.isArray(value)) {
            messages.push(...value.map((v) => String(v).trim()).filter(Boolean));
        } else if (value) {
            messages.push(String(value).trim());
        }
    }
    return messages.join(' ');
}

function sanitizeMessage(raw, fallback, valuesToMask = []) {
    if (!raw || typeof raw !== 'string') return fallback;
    let cleaned = raw.replace(/\s+/g, ' ').trim();

    for (const secretVal of valuesToMask) {
        if (secretVal && String(secretVal).length >= 6) {
            const s = String(secretVal);
            const masked = `***${s.slice(-4)}`;
            cleaned = cleaned.split(s).join(masked);
        }
    }

    cleaned = logger.scrubString(cleaned);
    if (!cleaned || /bearer|token|secret|authorization|sk_|pk_/i.test(cleaned)) {
        return fallback;
    }
    return cleaned.slice(0, 260);
}

function normalizePhone(rawPhone) {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    if (digits.startsWith('234') && digits.length === 13) {
        return `0${digits.slice(3)}`;
    }
    return digits;
}

function buildSafeDiagnosticError(message, code, httpStatus) {
    const err = new Error(message);
    err.name = 'PocketFiUpstreamError';
    err.code = code || 'POCKETFI_ERROR';
    if (httpStatus !== undefined && httpStatus !== null) {
        err.httpStatus = httpStatus;
    }
    return err;
}

function logAndBuildPocketFiError({
    message,
    statusCode,
    code,
    providerStatus = null,
    validationErrors = null,
    diagnosticMessage,
    hint,
    meta = {},
    valuesToMask = []
}) {
    const safeErr = buildSafeDiagnosticError(
        diagnosticMessage || message,
        code,
        providerStatus || statusCode
    );

    logger.failure('pocketfi.request.failed', safeErr, {
        stage: meta.stage || 'pocketfi',
        provider: 'pocketfi',
        action: meta.action || undefined,
        upstreamMethod: meta.upstreamMethod || undefined,
        upstreamUrl: meta.upstreamUrl || undefined,
        httpStatus: providerStatus || undefined,
        errorCode: code,
        durationMs: meta.durationMs !== undefined ? meta.durationMs : undefined,
        userId: meta.userId || undefined,
        requestId: meta.requestId || undefined,
        reference: meta.reference || undefined,
        bank: meta.bank || undefined,
        errorFields: validationErrors && typeof validationErrors === 'object'
            ? Object.keys(validationErrors).slice(0, 15)
            : undefined,
        upstreamMessage: diagnosticMessage
            ? sanitizeMessage(diagnosticMessage, undefined, valuesToMask)
            : undefined,
        hint
    });

    return new PocketFiError(message, {
        statusCode,
        code,
        providerStatus,
        validationErrors
    });
}

function mapAxiosError(error, actionLabel, meta = {}, valuesToMask = []) {
    if (error instanceof PocketFiError) return error;

    const axiosCode = error && error.code ? String(error.code) : '';

    if (axiosCode === 'ECONNABORTED' || axiosCode === 'ETIMEDOUT') {
        return logAndBuildPocketFiError({
            message: `PocketFi timed out while attempting to ${actionLabel}. Please try again shortly.`,
            statusCode: 504,
            code: 'POCKETFI_TIMEOUT',
            diagnosticMessage: error.message || 'PocketFi request timed out',
            hint: 'PocketFi did not reply within POCKETFI_TIMEOUT_MS. Check PocketFi status or retry.',
            meta,
            valuesToMask
        });
    }

    const response = error && error.response;
    if (!response) {
        return logAndBuildPocketFiError({
            message: 'Unable to reach PocketFi right now. Please try again shortly.',
            statusCode: 503,
            code: 'POCKETFI_NETWORK_ERROR',
            diagnosticMessage: error && error.message ? error.message : 'Network error reaching PocketFi',
            hint: 'Check POCKETFI_BASE_URL, DNS resolution, and outbound HTTPS connectivity from Render.',
            meta,
            valuesToMask
        });
    }

    const providerStatus = response.status;
    const data = response.data && typeof response.data === 'object' ? response.data : {};
    const providerMessage = typeof data.message === 'string'
        ? data.message
        : (typeof response.data === 'string' ? response.data : '');

    if (providerStatus === 401) {
        // Return 502 (not 401) so browsers do not treat it as an expired customer JWT.
        return logAndBuildPocketFiError({
            message: 'Payment provider authentication failed. Please contact NATERPAY support.',
            statusCode: 502,
            code: 'POCKETFI_AUTH_FAILED',
            providerStatus,
            diagnosticMessage: providerMessage || 'PocketFi returned HTTP 401 Unauthorized',
            hint: 'Check POCKETFI_API_TOKEN and verify live vs sandbox POCKETFI_BASE_URL in Render Dashboard -> Environment.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus === 403) {
        return logAndBuildPocketFiError({
            message: 'Payment provider rejected access. Please contact NATERPAY support.',
            statusCode: 502,
            code: 'POCKETFI_FORBIDDEN',
            providerStatus,
            diagnosticMessage: providerMessage || 'PocketFi returned HTTP 403 Forbidden',
            hint: 'Verify API token permissions, business activation, or IP whitelist settings in your PocketFi dashboard.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus === 429) {
        return logAndBuildPocketFiError({
            message: 'PocketFi is busy right now. Please wait a moment and try again.',
            statusCode: 429,
            code: 'POCKETFI_RATE_LIMITED',
            providerStatus,
            diagnosticMessage: providerMessage || 'PocketFi returned HTTP 429 Too Many Requests',
            hint: 'PocketFi rate limit reached; reduce polling/retry frequency.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus === 422) {
        const fieldDetails = flattenValidationErrors(data.errors);
        const safeMsg = sanitizeMessage(
            fieldDetails || providerMessage,
            'PocketFi rejected the account details provided. Please check your profile information.',
            valuesToMask
        );
        return logAndBuildPocketFiError({
            message: safeMsg,
            statusCode: 422,
            code: 'POCKETFI_VALIDATION_ERROR',
            providerStatus,
            validationErrors: data.errors || null,
            diagnosticMessage: fieldDetails || providerMessage || 'PocketFi returned HTTP 422 Validation Error',
            hint: 'Inspect errorFields and customer profile fields (name, phone, email, NIN/BVN) for rejected values.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus === 400) {
        const safeMsg = sanitizeMessage(
            providerMessage,
            `PocketFi rejected the request to ${actionLabel}.`,
            valuesToMask
        );
        return logAndBuildPocketFiError({
            message: safeMsg,
            statusCode: 400,
            code: 'POCKETFI_BAD_REQUEST',
            providerStatus,
            diagnosticMessage: providerMessage || 'PocketFi returned HTTP 400 Bad Request',
            hint: 'Confirm bank code, businessId, and required fields match PocketFi API requirements.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus === 404) {
        return logAndBuildPocketFiError({
            message: 'The requested PocketFi resource was not found. Please contact NATERPAY support.',
            statusCode: 502,
            code: 'POCKETFI_NOT_FOUND',
            providerStatus,
            diagnosticMessage: providerMessage || 'PocketFi returned HTTP 404 Not Found',
            hint: 'Check POCKETFI_BASE_URL (must be https://api.pocketfi.ng/api/v1 with no trailing /virtual-accounts) and POCKETFI_BUSINESS_ID.',
            meta,
            valuesToMask
        });
    }

    if (providerStatus >= 500) {
        return logAndBuildPocketFiError({
            message: 'PocketFi is temporarily unavailable. Please try again in a few minutes.',
            statusCode: 503,
            code: 'POCKETFI_SERVER_ERROR',
            providerStatus,
            diagnosticMessage: providerMessage || `PocketFi returned HTTP ${providerStatus}`,
            hint: 'PocketFi returned an upstream 5xx server error. Check PocketFi status and retry.',
            meta,
            valuesToMask
        });
    }

    return logAndBuildPocketFiError({
        message: sanitizeMessage(providerMessage, `PocketFi could not ${actionLabel}.`, valuesToMask),
        statusCode: 502,
        code: 'POCKETFI_ERROR',
        providerStatus,
        diagnosticMessage: providerMessage || `PocketFi returned unexpected HTTP ${providerStatus}`,
        hint: 'Inspect upstream HTTP status and message from PocketFi.',
        meta,
        valuesToMask
    });
}

// ============================================================================
// VIRTUAL ACCOUNT API METHODS
// ============================================================================

/**
 * Create a permanent STATIC virtual account on PocketFi.
 * Exact endpoint: POST /api/v1/virtual-accounts/create
 * Optional second argument `context` ({ userId, requestId, reference }) tags Render logs.
 */
async function createStaticVirtualAccount(
    { firstName, lastName, phone, email, bank, nin, bvn } = {},
    context = {}
) {
    const cfg = getPocketFiConfig({ requireApi: true, context });
    const normalizedBank = String(bank || '').trim().toLowerCase();
    const cleanNin = nin ? String(nin).replace(/\s+/g, '') : '';
    const cleanBvn = bvn ? String(bvn).replace(/\s+/g, '') : '';
    const sensitiveValues = [cleanNin, cleanBvn].filter(Boolean);

    if (!STATIC_BANKS.includes(normalizedBank)) {
        logger.warn(
            {
                event: 'pocketfi.va.unsupported_bank',
                stage: 'pocketfi_va',
                provider: 'pocketfi',
                userId: context.userId || undefined,
                requestId: context.requestId || undefined,
                bank: normalizedBank || null
            },
            'Rejected static virtual account request for unsupported bank.'
        );
        throw new PocketFiError(
            `Unsupported bank selected. Choose one of: ${STATIC_BANKS.join(', ')}.`,
            { statusCode: 400, code: 'UNSUPPORTED_BANK' }
        );
    }

    if (normalizedBank === 'palmpay' && (!cleanNin || !cleanBvn)) {
        throw new PocketFiError(
            'PalmPay requires both a valid 11-digit NIN and BVN. Automated BVN verification is currently unavailable on NATERPAY; please select Kuda, Nomba, or Paga.',
            { statusCode: 400, code: 'PALMPAY_KYC_REQUIRED' }
        );
    }

    if (cleanNin && !ELEVEN_DIGITS_REGEX.test(cleanNin)) {
        logger.warn(
            {
                event: 'pocketfi.va.invalid_nin_format',
                stage: 'pocketfi_va',
                provider: 'pocketfi',
                userId: context.userId || undefined,
                requestId: context.requestId || undefined,
                ninLength: cleanNin.length
            },
            'Rejected static virtual account request due to invalid NIN format.'
        );
        throw new PocketFiError(
            'NIN must be a valid 11-digit number.',
            { statusCode: 400, code: 'INVALID_NIN_FORMAT' }
        );
    }

    if (cleanBvn && !ELEVEN_DIGITS_REGEX.test(cleanBvn)) {
        logger.warn(
            {
                event: 'pocketfi.va.invalid_bvn_format',
                stage: 'pocketfi_va',
                provider: 'pocketfi',
                userId: context.userId || undefined,
                requestId: context.requestId || undefined,
                bvnLength: cleanBvn.length
            },
            'Rejected static virtual account request due to invalid BVN format.'
        );
        throw new PocketFiError(
            'BVN must be a valid 11-digit number.',
            { statusCode: 400, code: 'INVALID_BVN_FORMAT' }
        );
    }

    const payload = {
        first_name: String(firstName || '').trim(),
        last_name: String(lastName || '').trim(),
        phone: normalizePhone(phone),
        email: String(email || '').trim().toLowerCase(),
        businessId: String(cfg.businessId),
        bank: normalizedBank
    };

    if (cleanNin) payload.nin = cleanNin;
    if (cleanBvn) payload.bvn = cleanBvn;

    if (!payload.first_name || !payload.last_name || !payload.phone || !payload.email) {
        throw new PocketFiError(
            'First name, last name, phone number, and email address are required to create a dedicated account.',
            { statusCode: 400, code: 'MISSING_CUSTOMER_FIELDS' }
        );
    }

    if (!/^\d{10,15}$/.test(payload.phone)) {
        throw new PocketFiError(
            'Please update your profile with a valid Nigerian phone number before creating a dedicated account.',
            { statusCode: 400, code: 'INVALID_PHONE_NUMBER' }
        );
    }

    if (!EMAIL_REGEX.test(payload.email)) {
        throw new PocketFiError(
            'Please update your profile with a valid email address before creating a dedicated account.',
            { statusCode: 400, code: 'INVALID_EMAIL' }
        );
    }

    const url = buildEndpointUrl(cfg.baseUrl, '/virtual-accounts/create');
    const startedAt = Date.now();
    const requestMeta = {
        stage: 'pocketfi_va',
        action: 'create your dedicated virtual account',
        upstreamMethod: 'POST',
        upstreamUrl: url,
        userId: context.userId || undefined,
        requestId: context.requestId || undefined,
        reference: context.reference || undefined,
        bank: normalizedBank
    };

    logger.info(
        {
            event: 'pocketfi.va.create_attempt',
            stage: 'pocketfi_va',
            provider: 'pocketfi',
            userId: context.userId || undefined,
            requestId: context.requestId || undefined,
            bank: normalizedBank,
            hasNin: Boolean(cleanNin),
            hasBvn: Boolean(cleanBvn),
            baseUrl: cfg.baseUrl
        },
        'Sending PocketFi static virtual account creation request.'
    );

    try {
        const response = await axios.post(url, payload, {
            headers: buildHeaders(cfg.apiToken),
            timeout: cfg.timeoutMs
        });

        const durationMs = Date.now() - startedAt;
        const data = response && response.data;

        if (!data || typeof data !== 'object' || data.status !== true || !Array.isArray(data.banks) || data.banks.length === 0) {
            logger.error(
                {
                    event: 'pocketfi.va.invalid_response',
                    stage: 'pocketfi_va',
                    provider: 'pocketfi',
                    upstreamMethod: 'POST',
                    upstreamUrl: url,
                    httpStatus: response ? response.status : undefined,
                    durationMs,
                    userId: context.userId || undefined,
                    requestId: context.requestId || undefined,
                    bank: normalizedBank,
                    responseKeys: data && typeof data === 'object' ? Object.keys(data).slice(0, 20) : [],
                    statusType: data && typeof data === 'object' ? typeof data.status : typeof data,
                    banksCount: data && Array.isArray(data.banks) ? data.banks.length : null,
                    upstreamMessage: data && typeof data.message === 'string'
                        ? sanitizeMessage(data.message, undefined, sensitiveValues)
                        : undefined,
                    hint: 'PocketFi returned HTTP 200 without status:true and a non-empty banks array.'
                },
                'PocketFi returned an unexpected virtual account creation response.'
            );

            throw new PocketFiError(
                sanitizeMessage(data && data.message, 'PocketFi did not return virtual account details.', sensitiveValues),
                {
                    statusCode: 502,
                    code: 'POCKETFI_INVALID_RESPONSE',
                    providerStatus: response ? response.status : null
                }
            );
        }

        const exactMatch = data.banks.find(
            (item) => String((item && item.bankName) || '').toLowerCase() === normalizedBank
        );
        const matchedBank = exactMatch || data.banks[0];

        if (!exactMatch && matchedBank) {
            logger.warn(
                {
                    event: 'pocketfi.va.bank_fallback_match',
                    stage: 'pocketfi_va',
                    provider: 'pocketfi',
                    userId: context.userId || undefined,
                    requestId: context.requestId || undefined,
                    requestedBank: normalizedBank,
                    returnedBankName: matchedBank.bankName || null,
                    banksCount: data.banks.length
                },
                'PocketFi bankName differed from requested bank; used first returned bank entry.'
            );
        }

        const bankName = String((matchedBank && matchedBank.bankName) || '').trim();
        const accountNumber = String((matchedBank && matchedBank.accountNumber) || '').trim();
        const accountName = String((matchedBank && matchedBank.accountName) || '').trim();

        if (!bankName || !accountNumber || !accountName) {
            logger.error(
                {
                    event: 'pocketfi.va.incomplete_account',
                    stage: 'pocketfi_va',
                    provider: 'pocketfi',
                    userId: context.userId || undefined,
                    requestId: context.requestId || undefined,
                    bank: normalizedBank,
                    hasBankName: Boolean(bankName),
                    hasAccountNumber: Boolean(accountNumber),
                    hasAccountName: Boolean(accountName),
                    returnedKeys: matchedBank && typeof matchedBank === 'object' ? Object.keys(matchedBank).slice(0, 15) : [],
                    hint: 'Check PocketFi banks[] item keys; expected bankName, accountNumber, accountName.'
                },
                'PocketFi returned an incomplete virtual account record.'
            );

            throw new PocketFiError(
                'PocketFi returned an incomplete virtual account record.',
                { statusCode: 502, code: 'POCKETFI_INCOMPLETE_ACCOUNT' }
            );
        }

        const result = {
            service: data.service || null,
            businessId: String(data.businessId !== undefined && data.businessId !== null ? data.businessId : cfg.businessId),
            bankCode: normalizedBank,
            bankName,
            accountNumber,
            accountName
        };

        // Pass through optional provider identifiers if returned
        const accountRef = (matchedBank && (matchedBank.reference || matchedBank.accountReference)) || data.reference;
        if (accountRef) result.accountReference = String(accountRef).trim();

        const providerAccountId = matchedBank && (matchedBank.id || matchedBank.accountId);
        if (providerAccountId !== undefined && providerAccountId !== null && providerAccountId !== '') {
            result.providerAccountId = String(providerAccountId).trim();
        }

        if (matchedBank && matchedBank.status) {
            result.status = String(matchedBank.status).trim();
        }

        logger.info(
            {
                event: 'pocketfi.va.created',
                stage: 'pocketfi_va',
                provider: 'pocketfi',
                userId: context.userId || undefined,
                requestId: context.requestId || undefined,
                bankCode: normalizedBank,
                bankName,
                accountLast4: accountNumber.slice(-4),
                httpStatus: response.status,
                durationMs
            },
            'PocketFi static virtual account created.'
        );

        return result;
    } catch (error) {
        requestMeta.durationMs = Date.now() - startedAt;
        throw mapAxiosError(error, 'create your dedicated virtual account', requestMeta, sensitiveValues);
    }
}

/**
 * Retrieve all virtual accounts belonging to NATERPAY's PocketFi businessId.
 * Exact endpoint: GET /api/v1/virtual-accounts/fetch?businessId=...
 */
async function fetchVirtualAccounts(context = {}) {
    const cfg = getPocketFiConfig({ requireApi: true, context });
    const url = buildEndpointUrl(cfg.baseUrl, '/virtual-accounts/fetch');
    const startedAt = Date.now();
    const requestMeta = {
        stage: 'pocketfi_va',
        action: 'retrieve virtual accounts',
        upstreamMethod: 'GET',
        upstreamUrl: url,
        userId: context.userId || undefined,
        requestId: context.requestId || undefined
    };

    try {
        const response = await axios.get(url, {
            headers: buildHeaders(cfg.apiToken),
            params: { businessId: String(cfg.businessId) },
            timeout: cfg.timeoutMs
        });

        const durationMs = Date.now() - startedAt;
        const data = response && response.data;

        if (!data || typeof data !== 'object' || data.status !== true || !Array.isArray(data.accounts)) {
            logger.error(
                {
                    event: 'pocketfi.va.fetch_invalid_response',
                    stage: 'pocketfi_va',
                    provider: 'pocketfi',
                    upstreamMethod: 'GET',
                    upstreamUrl: url,
                    httpStatus: response ? response.status : undefined,
                    durationMs,
                    requestId: context.requestId || undefined,
                    responseKeys: data && typeof data === 'object' ? Object.keys(data).slice(0, 20) : [],
                    statusType: data && typeof data === 'object' ? typeof data.status : typeof data,
                    accountsType: data && typeof data === 'object' ? typeof data.accounts : undefined,
                    hint: 'PocketFi fetch endpoint did not return status:true and an accounts array.'
                },
                'PocketFi returned an unexpected virtual account list response.'
            );

            throw new PocketFiError(
                sanitizeMessage(data && data.message, 'PocketFi returned an unexpected account list response.'),
                {
                    statusCode: 502,
                    code: 'POCKETFI_INVALID_RESPONSE',
                    providerStatus: response ? response.status : null
                }
            );
        }

        logger.info(
            {
                event: 'pocketfi.va.fetch_ok',
                stage: 'pocketfi_va',
                provider: 'pocketfi',
                requestId: context.requestId || undefined,
                accountsCount: data.accounts.length,
                httpStatus: response.status,
                durationMs
            },
            'Fetched PocketFi virtual accounts.'
        );

        return {
            service: data.service || null,
            businessId: String(data.businessId !== undefined && data.businessId !== null ? data.businessId : cfg.businessId),
            accounts: data.accounts
        };
    } catch (error) {
        requestMeta.durationMs = Date.now() - startedAt;
        throw mapAxiosError(error, 'retrieve virtual accounts', requestMeta);
    }
}

/**
 * Look up a specific virtual account number from PocketFi's business account list.
 */
async function findVirtualAccountByNumber(accountNumber, context = {}) {
    const cleanTarget = String(accountNumber || '').trim();
    if (!cleanTarget) return null;

    const { accounts } = await fetchVirtualAccounts(context);
    return accounts.find((item) => {
        if (!item || typeof item !== 'object') return false;
        const num = String(item.accountNumber || item.account_number || '').trim();
        return num === cleanTarget;
    }) || null;
}

// ============================================================================
// WEBHOOK SIGNATURE VERIFICATION (HMAC-SHA512 over raw body)
// ============================================================================

/**
 * Detailed PocketFi HMAC-SHA512 verifier with redacted Render diagnostics.
 * If secretKey is omitted (undefined), falls back to POCKETFI_WEBHOOK_SECRET || POCKETFI_SECRET_KEY.
 * Passing an explicit empty string/null deliberately returns valid: false.
 */
function verifyWebhookSignatureDetailed(rawBody, providedSignature, secretKey, context = {}) {
    const hasExplicitSecret = secretKey !== undefined;
    const cfg = hasExplicitSecret ? null : readRawPocketFiConfig();
    const resolvedSecret = hasExplicitSecret
        ? (typeof secretKey === 'string' ? secretKey.trim() : '')
        : cfg.webhookSecret;
    const secretSource = hasExplicitSecret ? 'explicit' : cfg.webhookSecretSource;

    const logFail = (reason, extra = {}) => {
        logger.warn(
            {
                event: 'pocketfi.webhook.signature_failed',
                stage: 'pocketfi_webhook',
                provider: 'pocketfi',
                reason,
                secretSource: secretSource || 'missing',
                requestId: context.requestId || undefined,
                ...extra
            },
            `PocketFi webhook signature verification failed (${reason}).`
        );
        return { valid: false, reason };
    };

    if (!resolvedSecret) {
        return logFail('missing_secret', {
            hint: 'Set POCKETFI_WEBHOOK_SECRET or POCKETFI_SECRET_KEY in Render Dashboard -> Environment.'
        });
    }

    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
        return logFail('invalid_raw_body_type', {
            rawBodyType: rawBody === null ? 'null' : typeof rawBody,
            hint: 'Fastify must pass the exact raw Buffer/string request body (not a parsed JSON object) into verifyWebhookSignature.'
        });
    }

    const rawBodyBytes = Buffer.isBuffer(rawBody) ? rawBody.length : Buffer.byteLength(rawBody, 'utf8');
    if (rawBodyBytes === 0) {
        return logFail('empty_raw_body', {
            rawBodyBytes,
            hint: 'Webhook request body arrived empty.'
        });
    }

    if (typeof providedSignature !== 'string' || !providedSignature.trim()) {
        return logFail('missing_signature_header', {
            rawBodyBytes,
            hint: 'Ensure the PocketFi signature header name matches the route handler.'
        });
    }

    const normalizedProvided = providedSignature.trim().toLowerCase();
    if (normalizedProvided.length !== 128) {
        return logFail('length_mismatch', {
            rawBodyBytes,
            providedLength: normalizedProvided.length,
            expectedLength: 128,
            hint: 'Expected a 128-character hex HMAC-SHA512 digest.'
        });
    }

    if (!SHA512_HEX_REGEX.test(normalizedProvided)) {
        return logFail('invalid_hex_format', {
            rawBodyBytes,
            providedLength: normalizedProvided.length,
            hint: 'Provided signature header is not valid lowercase/uppercase hex.'
        });
    }

    const expectedHex = crypto
        .createHmac('sha512', resolvedSecret)
        .update(rawBody)
        .digest('hex');

    const expectedBuffer = Buffer.from(expectedHex, 'utf8');
    const providedBuffer = Buffer.from(normalizedProvided, 'utf8');

    const valid = expectedBuffer.length === providedBuffer.length &&
        crypto.timingSafeEqual(expectedBuffer, providedBuffer);

    if (!valid) {
        return logFail('signature_mismatch', {
            rawBodyBytes,
            hint: 'Confirm POCKETFI_WEBHOOK_SECRET / POCKETFI_SECRET_KEY matches your PocketFi dashboard secret and that Fastify preserves raw body bytes.'
        });
    }

    return { valid: true, reason: null };
}

/**
 * Boolean wrapper matching the existing PocketFi signature verification API.
 */
function verifyWebhookSignature(rawBody, providedSignature, secretKey, context = {}) {
    return verifyWebhookSignatureDetailed(rawBody, providedSignature, secretKey, context).valid;
}

module.exports = {
    STATIC_BANKS,
    DYNAMIC_BANKS,
    PocketFiError,
    getPocketFiConfig,
    getProviderStatus,
    buildEndpointUrl,
    createStaticVirtualAccount,
    fetchVirtualAccounts,
    findVirtualAccountByNumber,
    verifyWebhookSignatureDetailed,
    verifyWebhookSignature,
    parseAmountToKobo,
    formatKobo
};
