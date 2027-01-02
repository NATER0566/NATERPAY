'use strict';

const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');

const DEFAULT_DOJAH_BASE_URL = 'https://api.dojah.io';
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const NIN_DIGITS_REGEX = /^\d{11}$/;

class NINVerificationError extends Error {
  constructor(
    message,
    statusCode = 502,
    details = null,
    code = 'NIN_VERIFICATION_FAILED',
    provider = null
  ) {
    super(message);
    this.name = 'NINVerificationError';
    this.statusCode = statusCode;
    this.httpStatus = statusCode;
    this.code = code;
    this.provider = provider;
    this.details = details;
  }
}

function getNinConfig() {
  const raw = (config.kyc && config.kyc.nin) || {};
  const provider = String(raw.provider || 'dojah').trim().toLowerCase();
  const dojahBaseUrl = String(raw.dojahBaseUrl || DEFAULT_DOJAH_BASE_URL).trim().replace(/\/+$/, '');
  const dojahApiKey = String(raw.dojahApiKey || '').trim();
  const dojahAppId = String(raw.dojahAppId || '').trim();
  const premblyApiKey = String(raw.premblyApiKey || '').trim();
  const rawTimeout = Number(raw.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 5000 && rawTimeout <= 60000
    ? Math.floor(rawTimeout)
    : DEFAULT_REQUEST_TIMEOUT_MS;

  return {
    provider,
    dojahBaseUrl,
    dojahApiKey,
    dojahAppId,
    premblyApiKey,
    timeoutMs
  };
}

function getProviderStatus() {
  const cfg = getNinConfig();
  const missingEnvVars = [];

  if (cfg.provider === 'dojah') {
    if (!cfg.dojahApiKey) missingEnvVars.push('DOJAH_API_KEY');
    if (!cfg.dojahAppId) missingEnvVars.push('DOJAH_APP_ID');

    return {
      provider: cfg.provider,
      supported: true,
      configured: missingEnvVars.length === 0,
      missingEnvVars,
      baseUrl: cfg.dojahBaseUrl,
      timeoutMs: cfg.timeoutMs
    };
  }

  if (cfg.provider === 'prembly') {
    if (!cfg.premblyApiKey) missingEnvVars.push('PREMBLY_API_KEY');
    return {
      provider: cfg.provider,
      supported: false,
      configured: false,
      missingEnvVars,
      baseUrl: null,
      timeoutMs: cfg.timeoutMs
    };
  }

  return {
    provider: cfg.provider || 'unknown',
    supported: false,
    configured: false,
    missingEnvVars,
    baseUrl: null,
    timeoutMs: cfg.timeoutMs
  };
}

function isConfigured() {
  return getProviderStatus().configured;
}

function scrubNinText(value, rawNin) {
  if (value === undefined || value === null) return undefined;
  let text = String(value);
  if (rawNin && rawNin.length >= 4) {
    const masked = `*******${rawNin.slice(-4)}`;
    text = text.split(rawNin).join(masked);
  }
  text = logger.scrubString(text);
  return text.length > 300 ? `${text.slice(0, 300)}...[truncated]` : text;
}

function extractUpstreamMessage(data, rawNin) {
  if (!data) return undefined;
  if (typeof data === 'string') {
    return scrubNinText(data, rawNin);
  }
  if (typeof data === 'object') {
    const candidate = data.error || data.message || data.detail || data.description;
    if (candidate !== undefined && candidate !== null) {
      return scrubNinText(
        typeof candidate === 'string' ? candidate : JSON.stringify(candidate),
        rawNin
      );
    }
  }
  return undefined;
}

function buildSafeDiagnosticError(message, code, httpStatus) {
  const err = new Error(message);
  err.name = 'NINUpstreamError';
  err.code = code || 'UPSTREAM_ERROR';
  if (httpStatus !== undefined) err.httpStatus = httpStatus;
  return err;
}

function classifyAxiosFailure(error, cleanNin) {
  const upstreamStatus = error && error.response ? error.response.status : undefined;
  const axiosCode = error && error.code ? String(error.code) : undefined;
  const upstreamMessage = extractUpstreamMessage(
    error && error.response ? error.response.data : null,
    cleanNin
  );

  // Request timeout
  if (axiosCode === 'ECONNABORTED' || axiosCode === 'ETIMEDOUT') {
    return {
      statusCode: 504,
      code: 'NIN_PROVIDER_TIMEOUT',
      clientMessage: 'NIN verification timed out. Please try again in a moment.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Dojah did not respond before timeout. Check Dojah status or retry.'
    };
  }

  // DNS / connection reset / TLS failure (no HTTP response received)
  if (!upstreamStatus) {
    return {
      statusCode: 503,
      code: 'NIN_PROVIDER_NETWORK_ERROR',
      clientMessage: 'Could not reach the NIN verification service right now. Please try again shortly.',
      upstreamStatus: undefined,
      upstreamCode: axiosCode || 'NETWORK_ERROR',
      upstreamMessage: scrubNinText(error && error.message, cleanNin),
      hint: 'Verify DOJAH_BASE_URL, DNS resolution, and outbound HTTPS connectivity from Render.'
    };
  }

  // Auth/permission failure on provider credentials (never return 401 to client)
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      statusCode: 503,
      code: 'NIN_PROVIDER_AUTH_FAILED',
      clientMessage: 'NIN verification is temporarily unavailable. Please try again later.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Check DOJAH_API_KEY, DOJAH_APP_ID, and whether DOJAH_BASE_URL matches live vs sandbox credentials in Render Dashboard -> Environment.'
    };
  }

  // Provider billing / exhausted credits
  if (upstreamStatus === 402) {
    return {
      statusCode: 503,
      code: 'NIN_PROVIDER_INSUFFICIENT_CREDITS',
      clientMessage: 'NIN verification is temporarily unavailable. Please try again later.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Dojah rejected the call due to billing/insufficient credits. Top up your Dojah wallet.'
    };
  }

  // Rate limit
  if (upstreamStatus === 429) {
    return {
      statusCode: 429,
      code: 'NIN_PROVIDER_RATE_LIMITED',
      clientMessage: 'Too many NIN verification attempts right now. Please wait a moment and try again.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Dojah rate limit reached; slow down retries or upgrade provider quota.'
    };
  }

  // Invalid / not found NIN
  if (upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 422) {
    return {
      statusCode: upstreamStatus === 404 ? 404 : 400,
      code: 'NIN_NOT_FOUND_OR_INVALID',
      clientMessage: 'NIN verification failed - please check your 11-digit NIN and try again.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Dojah rejected the NIN or returned no matching record.'
    };
  }

  // Provider 5xx outage
  if (upstreamStatus >= 500) {
    return {
      statusCode: 502,
      code: 'NIN_PROVIDER_UNAVAILABLE',
      clientMessage: 'NIN verification service is temporarily unavailable. Please try again later.',
      upstreamStatus,
      upstreamCode: axiosCode,
      upstreamMessage,
      hint: 'Dojah returned a 5xx server error. Check Dojah status and retry later.'
    };
  }

  return {
    statusCode: 502,
    code: 'NIN_VERIFICATION_FAILED',
    clientMessage: 'NIN verification could not be completed. Please try again.',
    upstreamStatus,
    upstreamCode: axiosCode,
    upstreamMessage,
    hint: 'Unexpected HTTP response from Dojah NIN endpoint.'
  };
}

/**
 * Verify an 11-digit Nigerian NIN through the configured provider (Dojah).
 * Optional context ({ userId, requestId }) correlates logs in Render without exposing raw NIN.
 */
async function verifyNIN(nin, context = {}) {
  const cfg = getNinConfig();
  const status = getProviderStatus();
  const cleanNin = String(nin === undefined || nin === null ? '' : nin).trim();
  const userId = context && context.userId ? context.userId : undefined;
  const requestId = context && context.requestId ? context.requestId : undefined;

  if (!NIN_DIGITS_REGEX.test(cleanNin)) {
    logger.warn(
      {
        event: 'kyc.nin.invalid_format',
        stage: 'kyc_nin',
        provider: cfg.provider,
        userId,
        requestId,
        inputLength: cleanNin.length,
        isDigitsOnly: /^\d+$/.test(cleanNin)
      },
      'Rejected NIN verification request due to invalid format.'
    );

    throw new NINVerificationError(
      'NIN verification failed - please enter a valid 11-digit NIN.',
      400,
      { code: 'NIN_INVALID_FORMAT', provider: cfg.provider },
      'NIN_INVALID_FORMAT',
      cfg.provider
    );
  }

  const ninLast4 = cleanNin.slice(-4);

  if (!status.supported) {
    const err = buildSafeDiagnosticError(
      `Unsupported NIN provider "${status.provider}".`,
      'NIN_PROVIDER_UNSUPPORTED',
      503
    );
    logger.failure('kyc.nin.provider_unsupported', err, {
      stage: 'kyc_nin',
      provider: status.provider,
      userId,
      requestId,
      ninLast4,
      hint: status.provider === 'prembly'
        ? 'Prembly adapter is not implemented in services/nin.js. Set NIN_PROVIDER=dojah in Render Dashboard -> Environment or add a Prembly adapter.'
        : 'Set NIN_PROVIDER=dojah in Render Dashboard -> Environment.'
    });

    throw new NINVerificationError(
      'NIN verification is temporarily unavailable. Please try again later.',
      503,
      { code: 'NIN_PROVIDER_UNSUPPORTED', provider: status.provider },
      'NIN_PROVIDER_UNSUPPORTED',
      status.provider
    );
  }

  if (!status.configured) {
    const err = buildSafeDiagnosticError(
      `NIN provider "${status.provider}" is missing required environment variables: ${status.missingEnvVars.join(', ')}.`,
      'NIN_PROVIDER_NOT_CONFIGURED',
      503
    );
    logger.failure('kyc.nin.provider_not_configured', err, {
      stage: 'kyc_nin',
      provider: status.provider,
      missingEnvVars: status.missingEnvVars,
      userId,
      requestId,
      ninLast4,
      hint: `Add ${status.missingEnvVars.join(' and ')} in Render Dashboard -> Environment.`
    });

    throw new NINVerificationError(
      'NIN verification is temporarily unavailable. Please try again later.',
      503,
      { code: 'NIN_PROVIDER_NOT_CONFIGURED', provider: status.provider },
      'NIN_PROVIDER_NOT_CONFIGURED',
      status.provider
    );
  }

  const endpointUrl = `${cfg.dojahBaseUrl}/api/v1/kyc/nin`;
  const startedAt = Date.now();

  try {
    const response = await axios.get(endpointUrl, {
      params: { nin: cleanNin },
      headers: {
        Accept: 'application/json',
        AppId: cfg.dojahAppId,
        Authorization: cfg.dojahApiKey
      },
      timeout: cfg.timeoutMs
    });

    const durationMs = Date.now() - startedAt;
    const body = response ? response.data : null;

    if (!body || typeof body !== 'object') {
      const err = buildSafeDiagnosticError(
        'Dojah returned an empty or non-JSON NIN response.',
        'NIN_PROVIDER_INVALID_RESPONSE',
        response ? response.status : 502
      );
      logger.failure('kyc.nin.invalid_response', err, {
        stage: 'kyc_nin',
        provider: cfg.provider,
        upstreamUrl: endpointUrl,
        httpStatus: response ? response.status : undefined,
        durationMs,
        userId,
        requestId,
        ninLast4,
        hint: 'Check DOJAH_BASE_URL in Render Dashboard -> Environment (must point to Dojah API base URL).'
      });

      throw new NINVerificationError(
        'NIN verification service returned an unexpected response. Please try again later.',
        502,
        { code: 'NIN_PROVIDER_INVALID_RESPONSE', provider: cfg.provider },
        'NIN_PROVIDER_INVALID_RESPONSE',
        cfg.provider
      );
    }

    const upstreamMessage = extractUpstreamMessage(body, cleanNin);
    const bodyStatus = String(body.status || '').trim().toLowerCase();
    const isExplicitError = Boolean(body.error) ||
      body.success === false ||
      bodyStatus === 'error' ||
      bodyStatus === 'failed' ||
      bodyStatus === 'fail';

    const entity = body.entity || body.data;
    const hasEntity = Boolean(
      entity &&
      typeof entity === 'object' &&
      !Array.isArray(entity) &&
      Object.keys(entity).length > 0
    );

    if (isExplicitError || !hasEntity) {
      logger.warn(
        {
          event: 'kyc.nin.rejected_by_provider',
          stage: 'kyc_nin',
          provider: cfg.provider,
          upstreamUrl: endpointUrl,
          httpStatus: response.status,
          durationMs,
          userId,
          requestId,
          ninLast4,
          upstreamMessage: upstreamMessage || 'No matching NIN entity returned.'
        },
        'NIN lookup returned no valid verification record.'
      );

      throw new NINVerificationError(
        'NIN verification failed - please check your 11-digit NIN and try again.',
        400,
        {
          code: 'NIN_NOT_FOUND_OR_INVALID',
          provider: cfg.provider,
          upstreamStatus: response.status
        },
        'NIN_NOT_FOUND_OR_INVALID',
        cfg.provider
      );
    }

    logger.info(
      {
        event: 'kyc.nin.verified',
        stage: 'kyc_nin',
        provider: cfg.provider,
        httpStatus: response.status,
        durationMs,
        userId,
        requestId,
        ninLast4
      },
      'NIN verification succeeded.'
    );

    return entity;
  } catch (error) {
    if (error instanceof NINVerificationError) {
      throw error;
    }

    const durationMs = Date.now() - startedAt;
    const classified = classifyAxiosFailure(error, cleanNin);
    const safeErr = buildSafeDiagnosticError(
      classified.upstreamMessage || classified.clientMessage,
      classified.upstreamCode || classified.code,
      classified.upstreamStatus
    );

    logger.failure('kyc.nin.verify_failed', safeErr, {
      stage: 'kyc_nin',
      provider: cfg.provider,
      upstreamMethod: 'GET',
      upstreamUrl: endpointUrl,
      httpStatus: classified.upstreamStatus,
      errorCode: classified.code,
      durationMs,
      userId,
      requestId,
      ninLast4,
      hint: classified.hint
    });

    throw new NINVerificationError(
      classified.clientMessage,
      classified.statusCode,
      {
        code: classified.code,
        provider: cfg.provider,
        upstreamStatus: classified.upstreamStatus
      },
      classified.code,
      cfg.provider
    );
  }
}

module.exports = {
  NINVerificationError,
  verifyNIN,
  isConfigured,
  getProviderStatus
};
