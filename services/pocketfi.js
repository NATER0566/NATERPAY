'use strict';

/*
 * PocketFi Dedicated Virtual Account Service (Live Production Spec)
 *
 * Official documented base URLs:
 *   Live:    https://api.pocketfi.ng/api/v1
 *   Sandbox: https://api.pocketfi.ng/api/test
 *
 * Active endpoints used (without duplicating /api/v1):
 *   POST  /virtual-accounts/create
 *   GET   /virtual-accounts/fetch?businessId={businessId}
 *
 * Dynamic virtual accounts (documented, intentionally NOT exposed in customer UI):
 *   Same POST /virtual-accounts/create endpoint with:
 *     amount (string, required), type ("dynamic", required),
 *     bank ("saveheaven" | "kuda" | "nomba"),
 *     expiry_minutes (integer, Nomba only, min 5, default 30),
 *     expiryDate (string, Nomba only, overrides expiry_minutes).
 *   Dynamic Nomba responses additionally return reference, totalPaymentAmount, expiryDate,
 *   and bankName (actual issuing bank).
 */

const crypto = require('crypto');
const axios = require('axios');
const config = require('../config');

const STATIC_BANKS = Object.freeze(['nomba', 'kuda', 'paga', 'palmpay']);
const DEFAULT_BASE_URL = 'https://api.pocketfi.ng/api/v1';
const REQUEST_TIMEOUT_MS = 20000;

class PocketFiError extends Error {
    constructor(message, { statusCode = 502, code = 'POCKETFI_ERROR', providerStatus = null, validationErrors = null } = {}) {
        super(message);
        this.name = 'PocketFiError';
        this.statusCode = statusCode;
        this.code = code;
        this.providerStatus = providerStatus;
        this.validationErrors = validationErrors;
    }
}

function getPocketFiConfig({ requireApi = true, requireWebhookSecret = false } = {}) {
    const pf = config.payment?.pocketfi || {};
    const baseUrl = String(pf.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const apiToken = String(pf.apiToken || '').trim();
    const secretKey = String(pf.secretKey || '').trim();
    const businessId = String(pf.businessId || '').trim();

    if (requireApi && (!apiToken || !businessId)) {
        throw new PocketFiError(
            'Dedicated account service is temporarily unavailable because PocketFi is not fully configured.',
            { statusCode: 503, code: 'POCKETFI_NOT_CONFIGURED' }
        );
    }

    if (requireWebhookSecret && (!secretKey || !businessId)) {
        throw new PocketFiError(
            'PocketFi webhook secret or business ID is not configured.',
            { statusCode: 503, code: 'POCKETFI_WEBHOOK_NOT_CONFIGURED' }
        );
    }

    return { baseUrl, apiToken, secretKey, businessId };
}

function buildEndpointUrl(baseUrl, pathSuffix) {
    // baseUrl is https://api.pocketfi.ng/api/v1; pathSuffix begins with /virtual-accounts/...
    // Never generate /api/v1/api/v1.
    const cleanBase = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const cleanPath = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
    return `${cleanBase}${cleanPath}`;
}

function buildHeaders(apiToken) {
    return {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
    };
}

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

function sanitizeMessage(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned || /bearer|token|secret|authorization|sk_|pk_/i.test(cleaned)) {
        return fallback;
    }
    return cleaned.slice(0, 260);
}

function mapAxiosError(error, actionLabel) {
    if (error instanceof PocketFiError) return error;

    if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') {
        return new PocketFiError(
            `PocketFi timed out while attempting to ${actionLabel}. Please try again shortly.`,
            { statusCode: 504, code: 'POCKETFI_TIMEOUT' }
        );
    }

    const response = error?.response;
    if (!response) {
        return new PocketFiError(
            `Unable to reach PocketFi right now. Please try again shortly.`,
            { statusCode: 503, code: 'POCKETFI_NETWORK_ERROR' }
        );
    }

    const providerStatus = response.status;
    const data = response.data && typeof response.data === 'object' ? response.data : {};
    const providerMessage = typeof data.message === 'string' ? data.message : '';

    if (providerStatus === 401) {
        // Return 502 (not 401) so the browser does not treat it as an expired customer JWT.
        return new PocketFiError(
            'Payment provider authentication failed. Please contact NATERPAY support.',
            { statusCode: 502, code: 'POCKETFI_AUTH_FAILED', providerStatus }
        );
    }

    if (providerStatus === 422) {
        const fieldDetails = flattenValidationErrors(data.errors);
        const message = sanitizeMessage(
            fieldDetails || providerMessage,
            'PocketFi rejected the account details provided. Please check your profile information.'
        );
        return new PocketFiError(message, {
            statusCode: 422,
            code: 'POCKETFI_VALIDATION_ERROR',
            providerStatus,
            validationErrors: data.errors || null
        });
    }

    if (providerStatus === 400) {
        return new PocketFiError(
            sanitizeMessage(providerMessage, `PocketFi rejected the request to ${actionLabel}.`),
            { statusCode: 400, code: 'POCKETFI_BAD_REQUEST', providerStatus }
        );
    }

    if (providerStatus === 404) {
        return new PocketFiError(
            'The requested PocketFi resource was not found. Please contact NATERPAY support.',
            { statusCode: 502, code: 'POCKETFI_NOT_FOUND', providerStatus }
        );
    }

    if (providerStatus >= 500) {
        return new PocketFiError(
            'PocketFi is temporarily unavailable. Please try again in a few minutes.',
            { statusCode: 503, code: 'POCKETFI_SERVER_ERROR', providerStatus }
        );
    }

    return new PocketFiError(
        sanitizeMessage(providerMessage, `PocketFi could not ${actionLabel}.`),
        { statusCode: 502, code: 'POCKETFI_ERROR', providerStatus }
    );
}

function normalizePhone(rawPhone) {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    if (digits.startsWith('234') && digits.length === 13) {
        return `0${digits.slice(3)}`;
    }
    return digits;
}

/**
 * Create a permanent STATIC virtual account on PocketFi.
 * Exact endpoint: POST /api/v1/virtual-accounts/create
 */
async function createStaticVirtualAccount({ firstName, lastName, phone, email, bank, nin, bvn }) {
    const cfg = getPocketFiConfig({ requireApi: true });
    const normalizedBank = String(bank || '').trim().toLowerCase();

    if (!STATIC_BANKS.includes(normalizedBank)) {
        throw new PocketFiError(
            `Unsupported bank selected. Choose one of: ${STATIC_BANKS.join(', ')}.`,
            { statusCode: 400, code: 'UNSUPPORTED_BANK' }
        );
    }

    if (normalizedBank === 'palmpay' && (!nin || !bvn)) {
        throw new PocketFiError(
            'PalmPay requires both a valid 11-digit NIN and BVN. Automated BVN verification is currently unavailable on NATERPAY; please select Kuda, Nomba, or Paga.',
            { statusCode: 400, code: 'PALMPAY_KYC_REQUIRED' }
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

    if (nin) payload.nin = String(nin).trim();
    if (bvn) payload.bvn = String(bvn).trim();

    if (!payload.first_name || !payload.last_name || !payload.phone || !payload.email) {
        throw new PocketFiError(
            'First name, last name, phone number, and email address are required to create a dedicated account.',
            { statusCode: 400, code: 'MISSING_CUSTOMER_FIELDS' }
        );
    }

    const url = buildEndpointUrl(cfg.baseUrl, '/virtual-accounts/create');

    try {
        const response = await axios.post(url, payload, {
            headers: buildHeaders(cfg.apiToken),
            timeout: REQUEST_TIMEOUT_MS
        });

        const data = response?.data;
        if (!data || data.status !== true || !Array.isArray(data.banks) || data.banks.length === 0) {
            throw new PocketFiError(
                sanitizeMessage(data?.message, 'PocketFi did not return virtual account details.'),
                { statusCode: 502, code: 'POCKETFI_INVALID_RESPONSE', providerStatus: response?.status || null }
            );
        }

        const matchedBank =
            data.banks.find((item) => String(item?.bankName || '').toLowerCase() === normalizedBank) ||
            data.banks[0];

        const bankName = String(matchedBank?.bankName || '').trim();
        const accountNumber = String(matchedBank?.accountNumber || '').trim();
        const accountName = String(matchedBank?.accountName || '').trim();

        if (!bankName || !accountNumber || !accountName) {
            throw new PocketFiError(
                'PocketFi returned an incomplete virtual account record.',
                { statusCode: 502, code: 'POCKETFI_INCOMPLETE_ACCOUNT' }
            );
        }

        return {
            service: data.service || null,
            businessId: String(data.businessId ?? cfg.businessId),
            bankCode: normalizedBank,
            bankName,
            accountNumber,
            accountName
        };
    } catch (error) {
        throw mapAxiosError(error, 'create your dedicated virtual account');
    }
}

/**
 * Retrieve all virtual accounts belonging to NATERPAY's PocketFi businessId.
 * Exact endpoint: GET /api/v1/virtual-accounts/fetch?businessId=...
 */
async function fetchVirtualAccounts() {
    const cfg = getPocketFiConfig({ requireApi: true });
    const url = buildEndpointUrl(cfg.baseUrl, '/virtual-accounts/fetch');

    try {
        const response = await axios.get(url, {
            headers: buildHeaders(cfg.apiToken),
            params: { businessId: String(cfg.businessId) },
            timeout: REQUEST_TIMEOUT_MS
        });

        const data = response?.data;
        if (!data || data.status !== true || !Array.isArray(data.accounts)) {
            throw new PocketFiError(
                sanitizeMessage(data?.message, 'PocketFi returned an unexpected account list response.'),
                { statusCode: 502, code: 'POCKETFI_INVALID_RESPONSE', providerStatus: response?.status || null }
            );
        }

        return {
            service: data.service || null,
            businessId: String(data.businessId ?? cfg.businessId),
            accounts: data.accounts
        };
    } catch (error) {
        throw mapAxiosError(error, 'retrieve virtual accounts');
    }
}

/**
 * Verify PocketFi HMAC-SHA512 signature over the RAW request body buffer.
 * Exact documented Node.js algorithm:
 *   crypto.createHmac('sha512', process.env.POCKETFI_SECRET_KEY).update(payload).digest('hex')
 */
function verifyWebhookSignature(rawBody, providedSignature, secretKey) {
    if (!rawBody || !providedSignature || typeof providedSignature !== 'string' || !secretKey) {
        return false;
    }

    const expectedHex = crypto
        .createHmac('sha512', secretKey)
        .update(rawBody)
        .digest('hex');

    const expectedBuffer = Buffer.from(expectedHex, 'utf8');
    const providedBuffer = Buffer.from(providedSignature.trim().toLowerCase(), 'utf8');

    if (expectedBuffer.length !== providedBuffer.length) {
        return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

module.exports = {
    STATIC_BANKS,
    PocketFiError,
    getPocketFiConfig,
    buildEndpointUrl,
    createStaticVirtualAccount,
    fetchVirtualAccounts,
    verifyWebhookSignature
};
