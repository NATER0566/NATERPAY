'use strict';

const crypto = require('crypto');
const logger = require('./logger');

let Redis = null;
try {
    Redis = require('ioredis');
} catch (_) {
    Redis = null;
}

const ERROR_LOG_INTERVAL_MS = 30000;
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
`;

let client = null;
let configured = false;
let targetInfo = { protocol: null, host: null, port: null };
let lastErrorLogAt = 0;
let suppressedErrorCount = 0;

function parseSafeTarget(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return {
            valid: parsed.protocol === 'redis:' || parsed.protocol === 'rediss:',
            protocol: parsed.protocol,
            host: parsed.hostname || null,
            port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'rediss:' ? 6380 : 6379)
        };
    } catch (_) {
        return { valid: false, protocol: null, host: null, port: null };
    }
}

function logThrottledError(event, err, meta = {}) {
    const now = Date.now();
    if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) {
        suppressedErrorCount += 1;
        return;
    }

    const suppressed = suppressedErrorCount;
    suppressedErrorCount = 0;
    lastErrorLogAt = now;

    logger.failure(event, err, {
        stage: 'redis',
        redisHost: targetInfo.host,
        redisPort: targetInfo.port,
        suppressedSinceLastLog: suppressed,
        ...meta
    });
}

function initRedis() {
    const rawUrl = (process.env.REDIS_URL || '').trim();

    if (!rawUrl) {
        logger.info({ event: 'redis.disabled', stage: 'boot' }, 'REDIS_URL not set; running in fail-open single-instance mode.');
        return null;
    }

    if (!Redis) {
        logger.warn({ event: 'redis.driver_missing', stage: 'boot' }, 'ioredis package not installed; Redis features disabled.');
        return null;
    }

    const target = parseSafeTarget(rawUrl);
    if (!target.valid) {
        logger.error(
            {
                event: 'redis.config.invalid_url',
                stage: 'boot',
                hint: 'REDIS_URL must be a valid redis:// or rediss:// URI.'
            },
            'Invalid REDIS_URL format; Redis disabled (fail-open).'
        );
        return null;
    }

    configured = true;
    targetInfo = { protocol: target.protocol, host: target.host, port: target.port };

    const instance = new Redis(rawUrl, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 5000,
        retryStrategy: (times) => Math.min(times * 1000, 30000)
    });

    instance.on('connect', () => {
        logger.info({ event: 'redis.connecting', stage: 'redis', host: target.host, port: target.port }, 'Redis TCP connection opened.');
    });

    instance.on('ready', () => {
        suppressedErrorCount = 0;
        lastErrorLogAt = 0;
        logger.info({ event: 'redis.ready', stage: 'redis', host: target.host, port: target.port }, 'Redis client ready.');
    });

    instance.on('reconnecting', (delayMs) => {
        logger.warn({ event: 'redis.reconnecting', stage: 'redis', host: target.host, delayMs }, 'Redis reconnecting.');
    });

    instance.on('close', () => {
        logger.warn({ event: 'redis.closed', stage: 'redis', host: target.host }, 'Redis connection closed.');
    });

    instance.on('end', () => {
        logger.warn({ event: 'redis.ended', stage: 'redis', host: target.host }, 'Redis client ended.');
    });

    instance.on('error', (err) => {
        logThrottledError('redis.connection.error', err, {
            hint: 'Check REDIS_URL credentials, host reachability, or TLS settings.'
        });
    });

    return instance;
}

client = initRedis();

function isConfigured() {
    return configured;
}

function isReady() {
    return Boolean(client && client.status === 'ready');
}

function getClient() {
    return client;
}

function getStatus() {
    return {
        configured,
        ready: isReady(),
        status: client ? client.status : (configured ? 'disconnected' : 'disabled'),
        host: targetInfo.host,
        port: targetInfo.port
    };
}

async function get(key, context = {}) {
    if (!isReady()) return null;
    try {
        return await client.get(key);
    } catch (err) {
        logThrottledError('redis.get.failed', err, { key, ...context });
        return null;
    }
}

async function set(key, value, ttlSeconds, context = {}) {
    if (!isReady()) return false;
    try {
        if (ttlSeconds && Number(ttlSeconds) > 0) {
            await client.set(key, value, 'EX', Math.ceil(Number(ttlSeconds)));
        } else {
            await client.set(key, value);
        }
        return true;
    } catch (err) {
        logThrottledError('redis.set.failed', err, { key, ...context });
        return false;
    }
}

async function del(key, context = {}) {
    if (!isReady()) return false;
    try {
        await client.del(key);
        return true;
    } catch (err) {
        logThrottledError('redis.del.failed', err, { key, ...context });
        return false;
    }
}

/**
 * Distributed lock for cron reconciliation or idempotent workers.
 * Fails open (skipped: true) when Redis is disabled/unavailable because
 * financial writes are independently protected by atomic MongoDB guards.
 */
async function acquireLock(key, ttlSeconds = 120) {
    if (!isReady()) {
        return {
            acquired: true,
            skipped: true,
            token: null,
            reason: configured ? 'redis_unavailable' : 'redis_disabled'
        };
    }

    const token = crypto.randomUUID();
    try {
        const result = await client.set(key, token, 'NX', 'EX', Math.ceil(Number(ttlSeconds)));
        if (result === 'OK') {
            return { acquired: true, skipped: false, token };
        }
        return { acquired: false, skipped: false, token: null };
    } catch (err) {
        logThrottledError('redis.lock_acquire.failed', err, { key });
        return { acquired: true, skipped: true, token: null, reason: 'redis_error' };
    }
}

async function releaseLock(key, token) {
    if (!token || !isReady()) return false;
    try {
        const res = await client.eval(RELEASE_LOCK_LUA, 1, key, token);
        return res === 1;
    } catch (err) {
        logThrottledError('redis.lock_release.failed', err, { key });
        return false;
    }
}

async function ping() {
    if (!isReady()) return false;
    try {
        const res = await client.ping();
        return res === 'PONG';
    } catch (err) {
        logThrottledError('redis.ping.failed', err);
        return false;
    }
}

async function close() {
    if (!client) return;
    try {
        await client.quit();
    } catch (_) {
        try {
            client.disconnect();
        } catch (_) {}
    }
}

module.exports = {
    getClient,
    isConfigured,
    isReady,
    getStatus,
    get,
    set,
    del,
    acquireLock,
    releaseLock,
    ping,
    close
};
