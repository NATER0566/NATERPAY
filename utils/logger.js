'use strict';

const SERVICE_NAME = 'naterpay';
const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 25;
const MAX_OBJECT_KEYS = 40;
const MAX_STRING_LEN = 1000;
const MAX_STACK_LINES = 12;

const SENSITIVE_KEY_REGEX = /^(?:.*_)?(password|passwd|passphrase|secret|token|apikey|api_key|apitoken|api_token|authorization|cookie|set_cookie|bvn|nin|pin|otp|cvv|signature|jwt|private_key|encryption_key|mongodb_uri|redis_url|rest_api_key)(?:_.*)?$/;

function scrubString(value) {
    if (typeof value !== 'string') return value;

    let clean = value
        .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
        .replace(/((?:mongodb(?:\+srv)?|rediss?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED]:[REDACTED]@')
        .replace(/([?&](?:token|secret|key|api_key|apikey|password|signature|auth)=)([^&\s]+)/gi, '$1[REDACTED]');

    if (clean.length > MAX_STRING_LEN) {
        clean = `${clean.slice(0, MAX_STRING_LEN)}...[truncated:${clean.length}]`;
    }

    return clean;
}

function isSensitiveKey(key) {
    if (!key || typeof key !== 'string') return false;
    const normalized = key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[-\s]+/g, '_')
        .toLowerCase();
    return SENSITIVE_KEY_REGEX.test(normalized);
}

function serializeError(err) {
    if (!err) return undefined;

    if (typeof err === 'string') {
        return { message: scrubString(err) };
    }

    if (typeof err !== 'object') {
        return { message: scrubString(String(err)) };
    }

    const out = {
        name: err.name || 'Error',
        message: scrubString(err.message || 'Unknown error'),
        code: err.code || undefined
    };

    const httpStatus = (err.response && err.response.status) || err.statusCode || err.status;
    if (httpStatus !== undefined) {
        out.httpStatus = httpStatus;
    }

    // Axios / HTTP upstream error details (without leaking request Authorization headers)
    if (err.config && (err.config.url || err.isAxiosError)) {
        out.upstreamMethod = err.config.method ? String(err.config.method).toUpperCase() : undefined;
        out.upstreamUrl = err.config.url ? scrubString(String(err.config.url)) : undefined;
        if (err.code === 'ECONNABORTED') {
            out.timeout = true;
        }
    }

    if (err.response && err.response.data !== undefined) {
        const resData = err.response.data;
        if (typeof resData === 'string') {
            out.upstreamMessage = scrubString(resData);
        } else if (resData && typeof resData === 'object') {
            const msg = resData.message || resData.error || resData.response_description || resData.status;
            if (msg !== undefined) {
                out.upstreamMessage = scrubString(typeof msg === 'string' ? msg : JSON.stringify(msg));
            }
        }
    }

    // Mongoose ValidationError (omit raw field values)
    if (err.name === 'ValidationError' && err.errors && typeof err.errors === 'object') {
        out.validationErrors = Object.keys(err.errors).slice(0, 15).map((field) => ({
            field,
            kind: err.errors[field] && err.errors[field].kind,
            message: scrubString(err.errors[field] && err.errors[field].message)
        }));
    }

    // Mongo duplicate key error (log key names only, never values)
    if (err.code === 11000 && err.keyPattern && typeof err.keyPattern === 'object') {
        out.duplicateKeys = Object.keys(err.keyPattern);
    }

    if (typeof err.stack === 'string') {
        out.stack = scrubString(err.stack.split('\n').slice(0, MAX_STACK_LINES).join('\n'));
    }

    Object.keys(out).forEach((k) => {
        if (out[k] === undefined) delete out[k];
    });

    return out;
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return scrubString(value);
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function') return '[Function]';

    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }

    if (Buffer.isBuffer(value)) {
        return `[Buffer length=${value.length}]`;
    }

    if (value instanceof Error || value.isAxiosError) {
        return serializeError(value);
    }

    if (typeof value === 'object') {
        if (typeof value.toHexString === 'function') {
            return value.toHexString();
        }
        if (value.$numberDecimal !== undefined) {
            return String(value.$numberDecimal);
        }
        if (seen.has(value)) {
            return '[Circular]';
        }
        if (depth >= MAX_DEPTH) {
            return '[MaxDepth]';
        }
        seen.add(value);

        if (Array.isArray(value)) {
            const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1, seen));
            if (value.length > MAX_ARRAY_ITEMS) {
                items.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
            }
            return items;
        }

        const out = {};
        const keys = Object.keys(value).slice(0, MAX_OBJECT_KEYS);
        for (const key of keys) {
            const prop = value[key];
            if (prop === undefined) continue;
            if (isSensitiveKey(key) && typeof prop !== 'boolean') {
                out[key] = '[REDACTED]';
            } else {
                out[key] = sanitizeValue(prop, depth + 1, seen);
            }
        }
        if (Object.keys(value).length > MAX_OBJECT_KEYS) {
            out._truncatedKeys = Object.keys(value).length - MAX_OBJECT_KEYS;
        }
        return out;
    }

    return scrubString(String(value));
}

function sanitizeMeta(meta) {
    if (!meta || typeof meta !== 'object') return {};
    const sanitized = sanitizeValue(meta, 0, new WeakSet());
    return (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) ? sanitized : {};
}

function createBaseLogger() {
    const level = (process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info')).toLowerCase();

    try {
        const pino = require('pino');
        return pino({
            level,
            base: {
                service: SERVICE_NAME,
                env: process.env.NODE_ENV || 'production'
            },
            timestamp: pino.stdTimeFunctions.isoTime,
            formatters: {
                level(label) {
                    return { level: label };
                }
            },
            redact: {
                paths: [
                    'req.headers.authorization',
                    'req.headers.cookie',
                    'headers.authorization',
                    'headers.cookie',
                    '*.password',
                    '*.authorization',
                    '*.secretKey',
                    '*.apiToken',
                    '*.apiKey',
                    '*.bvn',
                    '*.nin'
                ],
                censor: '[REDACTED]'
            }
        });
    } catch (_) {
        const write = (lvl, obj, msg) => {
            if (level === 'silent') return;
            const entry = JSON.stringify({
                level: lvl,
                timestamp: new Date().toISOString(),
                service: SERVICE_NAME,
                env: process.env.NODE_ENV || 'production',
                ...obj,
                msg
            });
            if (lvl === 'error' || lvl === 'fatal') console.error(entry);
            else if (lvl === 'warn') console.warn(entry);
            else console.log(entry);
        };

        const fallback = {
            level,
            trace: (obj, msg) => write('trace', obj, msg),
            debug: (obj, msg) => write('debug', obj, msg),
            info: (obj, msg) => write('info', obj, msg),
            warn: (obj, msg) => write('warn', obj, msg),
            error: (obj, msg) => write('error', obj, msg),
            fatal: (obj, msg) => write('fatal', obj, msg),
            child: (bindings = {}) => {
                const wrap = (lvl) => (obj, msg) => write(lvl, { ...bindings, ...obj }, msg);
                return {
                    level,
                    trace: wrap('trace'),
                    debug: wrap('debug'),
                    info: wrap('info'),
                    warn: wrap('warn'),
                    error: wrap('error'),
                    fatal: wrap('fatal'),
                    child: (extra = {}) => fallback.child({ ...bindings, ...extra })
                };
            }
        };
        return fallback;
    }
}

function normalizeLogArgs(first, second, third) {
    let payload = {};
    let message = '';

    if (typeof first === 'string') {
        message = scrubString(first);
        if (second instanceof Error || (second && second.isAxiosError)) {
            payload.error = serializeError(second);
            if (third && typeof third === 'object') {
                Object.assign(payload, sanitizeMeta(third));
            }
        } else if (second && typeof second === 'object') {
            Object.assign(payload, sanitizeMeta(second));
        }
    } else if (first instanceof Error || (first && first.isAxiosError)) {
        payload.error = serializeError(first);
        message = typeof second === 'string' ? scrubString(second) : payload.error.message;
        if (third && typeof third === 'object') {
            Object.assign(payload, sanitizeMeta(third));
        }
    } else if (first && typeof first === 'object') {
        const clone = { ...first };
        if (clone.err) {
            payload.error = serializeError(clone.err);
            delete clone.err;
        }
        if (clone.error instanceof Error || (clone.error && clone.error.isAxiosError)) {
            payload.error = serializeError(clone.error);
            delete clone.error;
        }
        Object.assign(payload, sanitizeMeta(clone));
        message = typeof second === 'string' ? scrubString(second) : (payload.event || payload.msg || '');
    } else if (first !== undefined) {
        message = scrubString(String(first));
    }

    return { payload, message };
}

function wrapPino(instance) {
    const emit = (lvl, first, second, third) => {
        const { payload, message } = normalizeLogArgs(first, second, third);
        instance[lvl](payload, message);
    };

    const api = {
        raw: instance,
        trace: (a, b, c) => emit('trace', a, b, c),
        debug: (a, b, c) => emit('debug', a, b, c),
        info: (a, b, c) => emit('info', a, b, c),
        warn: (a, b, c) => emit('warn', a, b, c),
        error: (a, b, c) => emit('error', a, b, c),
        fatal: (a, b, c) => emit('fatal', a, b, c),

        /**
         * Standardized Render failure diagnostic log.
         * Use for failed webhooks, PocketFi calls, DB writes, auth crashes, and cron errors.
         */
        failure(event, err, meta = {}) {
            const serialized = serializeError(err);
            const cleanMeta = sanitizeMeta(meta);
            const payload = {
                event: event || 'app.failure',
                stage: cleanMeta.stage || undefined,
                requestId: cleanMeta.requestId || undefined,
                userId: cleanMeta.userId || undefined,
                txId: cleanMeta.txId || undefined,
                reference: cleanMeta.reference || undefined,
                provider: cleanMeta.provider || undefined,
                httpStatus: cleanMeta.httpStatus ?? (serialized && serialized.httpStatus) ?? undefined,
                errorCode: cleanMeta.errorCode ?? (serialized && serialized.code) ?? undefined,
                errorMessage: serialized ? serialized.message : undefined,
                hint: cleanMeta.hint || undefined,
                ...cleanMeta,
                error: serialized
            };
            Object.keys(payload).forEach((k) => {
                if (payload[k] === undefined) delete payload[k];
            });
            instance.error(payload, `[FAILURE] ${event || 'app.failure'}: ${payload.errorMessage || 'Operation failed'}`);
        },

        child(bindings = {}) {
            return wrapPino(instance.child(sanitizeMeta(bindings)));
        },

        serializeError,
        sanitizeMeta,
        scrubString
    };

    return api;
}

const logger = wrapPino(createBaseLogger());

module.exports = logger;
