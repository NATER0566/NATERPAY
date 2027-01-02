'use strict';

require('dotenv').config();
const Joi = require('joi');
const logger = require('../utils/logger');

// ============================================================================
// HELPERS
// ============================================================================
const checkBool = (val, fallback = false) => {
    if (val === undefined || val === null || val === '') return fallback;
    const normalized = String(val).toLowerCase().trim();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

const trimUrl = (val, fallback = '') => {
    const cleaned = String(val || '').trim();
    return (cleaned || fallback).replace(/\/+$/, '');
};

const parseOriginList = (raw) => {
    if (!raw || typeof raw !== 'string') return [];
    return raw
        .split(',')
        .map((item) => item.trim().replace(/\/+$/, ''))
        .filter(Boolean);
};

const toKobo = (naira) => Math.round(Number(naira) * 100);

// ============================================================================
// ENVIRONMENT VALIDATION SCHEMA
// ============================================================================
const optionalString = Joi.string().trim().allow('').optional();
const optionalHttpsUri = Joi.string().trim().uri({ scheme: ['https'] }).allow('').optional();
const optionalHttpUri = Joi.string().trim().uri({ scheme: ['http', 'https'] }).allow('').optional();

const envVarsSchema = Joi.object({
    NODE_ENV: Joi.string()
        .valid('development', 'production', 'test')
        .default('production'),
    LOG_LEVEL: Joi.string()
        .valid('fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent')
        .allow('')
        .optional(),

    PORT: Joi.number().port().default(3000),
    HOST: Joi.string().trim().default('0.0.0.0'),
    TRUST_PROXY: optionalString,

    // Public app URLs & CORS (Render injects RENDER_EXTERNAL_URL automatically)
    APP_URL: optionalHttpUri,
    PUBLIC_URL: optionalHttpUri,
    RENDER_EXTERNAL_URL: optionalHttpUri,
    CORS_ORIGINS: optionalString,

    MONGODB_URI: Joi.string().trim().min(1).required(),

    JWT_SECRET: Joi.string().trim().min(1).required(),
    JWT_REFRESH_SECRET: Joi.string().trim().min(1).required(),
    JWT_EXPIRES_IN: Joi.string().trim().default('1h'),
    JWT_REFRESH_EXPIRES_IN: Joi.string().trim().default('7d'),

    // Cloud services
    CLOUDINARY_CLOUD_NAME: optionalString,
    CLOUDINARY_API_KEY: optionalString,
    CLOUDINARY_API_SECRET: optionalString,

    // Email
    RESEND_API_KEY: optionalString,
    FROM_EMAIL: Joi.string().trim().email().allow('').optional(),

    // Push notifications (OneSignal)
    ONESIGNAL_APP_ID: optionalString,
    ONESIGNAL_REST_API_KEY: optionalString,

    // PocketFi dedicated virtual accounts & Pay Online checkout
    POCKETFI_API_TOKEN: optionalString,
    POCKETFI_SECRET_KEY: optionalString,
    POCKETFI_WEBHOOK_SECRET: optionalString,
    POCKETFI_BUSINESS_ID: optionalString,
    POCKETFI_BASE_URL: optionalHttpsUri,
    POCKETFI_TIMEOUT_MS: Joi.number().integer().min(3000).max(60000).default(25000),
    POCKETFI_CHECKOUT_ENABLED: optionalString,
    POCKETFI_STATIC_VA_ABSORB_FEE: optionalString,
    POCKETFI_REDIRECT_PATH: optionalString,

    // Funding limits, throttling & background reconciliation
    MIN_FUNDING_AMOUNT: Joi.number().min(1).default(100),
    MAX_FUNDING_AMOUNT: Joi.number().min(1).default(500000),
    POCKETFI_VERIFY_COOLDOWN_SECONDS: Joi.number().integer().min(5).max(300).default(15),
    ENABLE_FUNDING_RECONCILE_CRON: optionalString,
    POCKETFI_RECONCILE_CRON: Joi.string().trim().allow('').default('*/5 * * * *'),

    // NIN verification & KYC encryption (credentials validated when KYC runs)
    NIN_PROVIDER: Joi.string().valid('dojah', 'prembly').default('dojah'),
    DOJAH_API_KEY: optionalString,
    DOJAH_APP_ID: optionalString,
    DOJAH_BASE_URL: optionalHttpUri,
    PREMBLY_API_KEY: optionalString,
    KYC_ENCRYPTION_KEY: optionalString,

    // VTU providers (supports both API key and legacy username/password keys)
    VTPASS_API_KEY: optionalString,
    VTPASS_SECRET_KEY: optionalString,
    VTPASS_PUBLIC_KEY: optionalString,
    VTPASS_USERNAME: optionalString,
    VTPASS_PASSWORD: optionalString,
    VTPASS_URL: optionalHttpUri,
    VTUGATE_API_KEY: optionalString,

    // Redis (optional; validated strictly in utils/redis.js so outages fail open)
    REDIS_URL: optionalString,

    // Rate limiting
    RATE_LIMIT_WINDOW: Joi.number().integer().positive().default(900000),
    RATE_LIMIT_MAX: Joi.number().integer().positive().default(100),

    // Security
    BCRYPT_ROUNDS: Joi.number().integer().min(8).max(15).default(12),
    MAX_LOGIN_ATTEMPTS: Joi.number().integer().positive().default(5),
    LOCKOUT_DURATION: Joi.number().integer().positive().default(30),
    SESSION_TIMEOUT: Joi.number().integer().positive().default(1800),
    OTP_EXPIRY: Joi.number().integer().positive().default(300),

    // Business settings
    DEFAULT_REFERRAL_BONUS: Joi.number().min(0).default(50),
    MIN_WITHDRAWAL: Joi.number().min(0).default(100),
    MAX_WITHDRAWAL: Joi.number().min(0).default(500000),
    TRANSACTION_FEE_PERCENTAGE: Joi.number().min(0).default(1.5),

    // Feature flags
    ENABLE_WALLET: optionalString,
    ENABLE_LOANS: optionalString,
    ENABLE_SAVINGS: optionalString,
    ENABLE_ESCROW: optionalString,
    ENABLE_VIRTUAL_CARDS: optionalString,
    ENABLE_AGENT_BANKING: optionalString,
    ENABLE_TASK_EARN: optionalString,
    ENABLE_DAILY_REWARDS: optionalString,
    ENABLE_SPIN_WIN: optionalString,
    ENABLE_AIRTIME_CASH: optionalString
}).unknown(true).required();

const { error, value: envVars } = envVarsSchema.validate(process.env, {
    abortEarly: false,
    convert: true
});

if (error) {
    const invalidFields = error.details.map((detail) => {
        const key = detail.path.join('.') || 'env';
        let issue = detail.message || 'Invalid value';
        if (detail.type === 'any.required') {
            issue = 'Required environment variable is missing.';
        } else if (detail.context && detail.context.value !== undefined) {
            const rawStr = String(detail.context.value);
            if (rawStr.length >= 3) {
                issue = issue.split(rawStr).join('[REDACTED]');
            }
        }
        return { key, rule: detail.type, issue };
    });

    logger.error(
        {
            event: 'config.validation_failed',
            stage: 'boot',
            invalidFields,
            hint: 'Open Render Dashboard -> Environment and fix the listed variable names.'
        },
        '[CRITICAL BOOT ERROR] Environment validation failed.'
    );
    process.exit(1);
}

// Cross-field threshold checks
const thresholdErrors = [];
if (envVars.MIN_WITHDRAWAL > envVars.MAX_WITHDRAWAL) {
    thresholdErrors.push('MIN_WITHDRAWAL cannot be greater than MAX_WITHDRAWAL.');
}
if (envVars.MIN_FUNDING_AMOUNT > envVars.MAX_FUNDING_AMOUNT) {
    thresholdErrors.push('MIN_FUNDING_AMOUNT cannot be greater than MAX_FUNDING_AMOUNT.');
}
if (thresholdErrors.length > 0) {
    logger.error(
        {
            event: 'config.threshold_invalid',
            stage: 'boot',
            errors: thresholdErrors,
            hint: 'Fix min/max numeric thresholds in Render Dashboard -> Environment.'
        },
        '[CRITICAL BOOT ERROR] Invalid numeric threshold configuration.'
    );
    process.exit(1);
}

// ============================================================================
// NORMALIZED VALUES
// ============================================================================
const isProduction = envVars.NODE_ENV === 'production';
const pocketfiBaseUrl = trimUrl(envVars.POCKETFI_BASE_URL, 'https://api.pocketfi.ng/api/v1');
const pocketfiApiToken = envVars.POCKETFI_API_TOKEN || '';
const pocketfiSecretKey = envVars.POCKETFI_SECRET_KEY || '';
const pocketfiWebhookSecret = envVars.POCKETFI_WEBHOOK_SECRET || pocketfiSecretKey;
const pocketfiBusinessId = envVars.POCKETFI_BUSINESS_ID || '';

let redirectPath = (envVars.POCKETFI_REDIRECT_PATH || '/fund-wallet.html').trim();
if (!/^\/(?!\/)/.test(redirectPath)) {
    logger.warn(
        {
            event: 'config.pocketfi.redirect_path_reset',
            stage: 'boot',
            hint: 'POCKETFI_REDIRECT_PATH must be a relative path starting with a single /.'
        },
        'Invalid POCKETFI_REDIRECT_PATH; falling back to /fund-wallet.html.'
    );
    redirectPath = '/fund-wallet.html';
}

const resolvedAppUrl = trimUrl(
    envVars.APP_URL || envVars.PUBLIC_URL || envVars.RENDER_EXTERNAL_URL,
    isProduction ? '' : `http://localhost:${envVars.PORT}`
);

const vtpassUrl = trimUrl(envVars.VTPASS_URL, 'https://sandbox.vtpass.com/api');
const dojahBaseUrl = trimUrl(envVars.DOJAH_BASE_URL, 'https://api.dojah.io');
const corsOrigins = parseOriginList(envVars.CORS_ORIGINS);
if (resolvedAppUrl && !corsOrigins.includes(resolvedAppUrl)) {
    corsOrigins.push(resolvedAppUrl);
}

// ============================================================================
// EXPORTED CONFIGURATION
// ============================================================================
const config = {
    env: envVars.NODE_ENV,
    isProduction,
    port: envVars.PORT,
    host: envVars.HOST,
    trustProxy: checkBool(envVars.TRUST_PROXY, isProduction),

    logging: {
        level: envVars.LOG_LEVEL || (envVars.NODE_ENV === 'test' ? 'silent' : 'info')
    },

    app: {
        url: resolvedAppUrl,
        corsOrigins
    },

    database: {
        uri: envVars.MONGODB_URI
    },

    jwt: {
        secret: envVars.JWT_SECRET,
        refreshSecret: envVars.JWT_REFRESH_SECRET,
        expiresIn: envVars.JWT_EXPIRES_IN,
        refreshExpiresIn: envVars.JWT_REFRESH_EXPIRES_IN
    },

    payment: {
        pocketfi: {
            apiToken: pocketfiApiToken,
            secretKey: pocketfiSecretKey,
            webhookSecret: pocketfiWebhookSecret,
            businessId: pocketfiBusinessId,
            baseUrl: pocketfiBaseUrl,
            timeoutMs: envVars.POCKETFI_TIMEOUT_MS,
            redirectPath
        }
    },

    funding: {
        checkoutEnabled: checkBool(envVars.POCKETFI_CHECKOUT_ENABLED, true),
        absorbStaticVaFee: checkBool(envVars.POCKETFI_STATIC_VA_ABSORB_FEE, true),
        minAmount: envVars.MIN_FUNDING_AMOUNT,
        maxAmount: envVars.MAX_FUNDING_AMOUNT,
        minAmountKobo: toKobo(envVars.MIN_FUNDING_AMOUNT),
        maxAmountKobo: toKobo(envVars.MAX_FUNDING_AMOUNT),
        verifyCooldownSeconds: envVars.POCKETFI_VERIFY_COOLDOWN_SECONDS,
        reconcileCronEnabled: checkBool(envVars.ENABLE_FUNDING_RECONCILE_CRON, true),
        reconcileCronSchedule: envVars.POCKETFI_RECONCILE_CRON || '*/5 * * * *'
    },

    kyc: {
        encryptionKey: envVars.KYC_ENCRYPTION_KEY || '',
        nin: {
            provider: envVars.NIN_PROVIDER,
            dojahApiKey: envVars.DOJAH_API_KEY || '',
            dojahAppId: envVars.DOJAH_APP_ID || '',
            dojahBaseUrl,
            premblyApiKey: envVars.PREMBLY_API_KEY || ''
        }
    },

    vtu: {
        vtpass: {
            apiKey: envVars.VTPASS_API_KEY || '',
            secretKey: envVars.VTPASS_SECRET_KEY || '',
            publicKey: envVars.VTPASS_PUBLIC_KEY || '',
            username: envVars.VTPASS_USERNAME || '',
            password: envVars.VTPASS_PASSWORD || '',
            url: vtpassUrl
        },
        vtugate: {
            apiKey: envVars.VTUGATE_API_KEY || ''
        }
    },

    email: {
        resendApiKey: envVars.RESEND_API_KEY || '',
        from: envVars.FROM_EMAIL || 'support@naterpay.com'
    },

    push: {
        onesignal: {
            appId: envVars.ONESIGNAL_APP_ID || '',
            restApiKey: envVars.ONESIGNAL_REST_API_KEY || ''
        }
    },

    cloudinary: {
        cloudName: envVars.CLOUDINARY_CLOUD_NAME || '',
        apiKey: envVars.CLOUDINARY_API_KEY || '',
        apiSecret: envVars.CLOUDINARY_API_SECRET || ''
    },

    redis: {
        url: envVars.REDIS_URL || ''
    },

    rateLimit: {
        windowMs: envVars.RATE_LIMIT_WINDOW,
        max: envVars.RATE_LIMIT_MAX
    },

    featureFlags: {
        wallet: checkBool(envVars.ENABLE_WALLET, true),
        loans: checkBool(envVars.ENABLE_LOANS),
        savings: checkBool(envVars.ENABLE_SAVINGS),
        escrow: checkBool(envVars.ENABLE_ESCROW),
        virtualCards: checkBool(envVars.ENABLE_VIRTUAL_CARDS),
        agentBanking: checkBool(envVars.ENABLE_AGENT_BANKING),
        taskEarn: checkBool(envVars.ENABLE_TASK_EARN, true),
        dailyRewards: checkBool(envVars.ENABLE_DAILY_REWARDS),
        spinWin: checkBool(envVars.ENABLE_SPIN_WIN),
        airtimeCash: checkBool(envVars.ENABLE_AIRTIME_CASH)
    },

    security: {
        bcryptRounds: envVars.BCRYPT_ROUNDS,
        maxLoginAttempts: envVars.MAX_LOGIN_ATTEMPTS,
        lockoutDuration: envVars.LOCKOUT_DURATION,
        sessionTimeout: envVars.SESSION_TIMEOUT,
        otpExpiry: envVars.OTP_EXPIRY
    },

    business: {
        defaultReferralBonus: envVars.DEFAULT_REFERRAL_BONUS,
        minWithdrawal: envVars.MIN_WITHDRAWAL,
        maxWithdrawal: envVars.MAX_WITHDRAWAL,
        transactionFeePercentage: envVars.TRANSACTION_FEE_PERCENTAGE
    }
};

config.getIntegrationStatus = function getIntegrationStatus() {
    return {
        pocketfiConfigured: Boolean(pocketfiApiToken && pocketfiSecretKey && pocketfiBusinessId),
        pocketfiCheckoutEnabled: config.funding.checkoutEnabled,
        pocketfiStaticVaAbsorbFee: config.funding.absorbStaticVaFee,
        redisConfigured: Boolean(config.redis.url && /^rediss?:\/\//i.test(config.redis.url)),
        appUrlConfigured: Boolean(config.app.url),
        cloudinaryConfigured: Boolean(config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret),
        resendConfigured: Boolean(config.email.resendApiKey),
        onesignalConfigured: Boolean(config.push.onesignal.appId && config.push.onesignal.restApiKey),
        kycEncryptionKeyConfigured: Boolean(config.kyc.encryptionKey),
        vtpassConfigured: Boolean(
            (config.vtu.vtpass.apiKey && config.vtu.vtpass.secretKey) ||
            (config.vtu.vtpass.username && config.vtu.vtpass.password)
        ),
        vtugateConfigured: Boolean(config.vtu.vtugate.apiKey)
    };
};

// ============================================================================
// NON-FATAL BOOT DIAGNOSTICS (NAMES ONLY — ZERO SECRETS)
// ============================================================================
if (config.jwt.secret === config.jwt.refreshSecret) {
    logger.warn(
        { event: 'config.security.jwt_secrets_match', stage: 'boot' },
        'JWT_SECRET and JWT_REFRESH_SECRET are identical; use separate secrets in production.'
    );
}
if (config.jwt.secret.length < 32 || config.jwt.refreshSecret.length < 32) {
    logger.warn(
        { event: 'config.security.jwt_secret_short', stage: 'boot' },
        'One or both JWT secrets are shorter than 32 characters; rotate to stronger values.'
    );
}

const missingPocketfi = [];
if (!pocketfiApiToken) missingPocketfi.push('POCKETFI_API_TOKEN');
if (!pocketfiSecretKey) missingPocketfi.push('POCKETFI_SECRET_KEY');
if (!pocketfiBusinessId) missingPocketfi.push('POCKETFI_BUSINESS_ID');
if (missingPocketfi.length > 0) {
    logger.warn(
        {
            event: 'config.pocketfi.incomplete',
            stage: 'boot',
            missingEnvVars: missingPocketfi,
            hint: 'Add these env vars in Render Dashboard to enable PocketFi funding and webhooks.'
        },
        'PocketFi credentials incomplete.'
    );
}

if (isProduction && !config.app.url) {
    logger.warn(
        {
            event: 'config.app_url.missing',
            stage: 'boot',
            hint: 'Set APP_URL in Render Dashboard so PocketFi Pay Online redirect URLs resolve cleanly.'
        },
        'APP_URL / RENDER_EXTERNAL_URL not set in production.'
    );
}

if (isProduction && vtpassUrl.includes('sandbox.vtpass.com')) {
    logger.warn(
        {
            event: 'config.vtu.sandbox_in_production',
            stage: 'boot',
            hint: 'VTPASS_URL still points to sandbox.vtpass.com while NODE_ENV=production.'
        },
        'VTpass is configured for sandbox in production.'
    );
}

if (isProduction && !config.kyc.encryptionKey) {
    logger.warn(
        {
            event: 'config.kyc.encryption_key_missing',
            stage: 'boot',
            hint: 'Set KYC_ENCRYPTION_KEY in Render Dashboard so encrypted KYC records stay readable across restarts.'
        },
        'KYC_ENCRYPTION_KEY not set in production.'
    );
}

logger.info(
    {
        event: 'config.loaded',
        stage: 'boot',
        env: config.env,
        port: config.port,
        trustProxy: config.trustProxy,
        integrations: config.getIntegrationStatus()
    },
    '[CONFIG] Environment validated and ready (secrets masked).'
);

module.exports = config;
