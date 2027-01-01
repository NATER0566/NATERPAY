'use strict';

const mongoose = require('mongoose');
const Wallet = require('../models/Wallet');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const KYC = require('../models/KYC');
const secureKyc = require('../utils/secure-kyc');
const pocketfi = require('../services/pocketfi');

const FUNDING_UNAVAILABLE =
    'Card/checkout wallet funding is unavailable until configured. Use your dedicated virtual bank account on the Fund Wallet page.';
const ACCOUNT_LOCK_MS = 60 * 1000;

const BANK_CATALOG = Object.freeze([
    { code: 'kuda', name: 'Kuda Bank', requiresNinAndBvn: false },
    { code: 'nomba', name: 'Nomba', requiresNinAndBvn: false },
    { code: 'paga', name: 'Paga', requiresNinAndBvn: false },
    { code: 'palmpay', name: 'PalmPay', requiresNinAndBvn: true }
]);

function userIdOf(request) {
    return request.user?._id || request.user?.id || null;
}

function unavailable(message) {
    return async function (_request, reply) {
        return reply.code(503).send({ success: false, message });
    };
}

function splitLegalName(fullName) {
    const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;
    return {
        firstName: parts[0],
        lastName: parts.slice(1).join(' ')
    };
}

function extractPalmPayKyc(user) {
    const canDecrypt = typeof secureKyc?.decrypt === 'function';
    if (!canDecrypt || !user?.ninVerified || !user?.bvnVerified) {
        return { eligible: false, nin: null, bvn: null };
    }
    const encNin = user.kycData?.ninEncrypted;
    const encBvn = user.kycData?.bvnEncrypted;
    if (!encNin || !encBvn) {
        return { eligible: false, nin: null, bvn: null };
    }
    try {
        const nin = String(secureKyc.decrypt(encNin) || '').trim();
        const bvn = String(secureKyc.decrypt(encBvn) || '').trim();
        if (/^\d{11}$/.test(nin) && /^\d{11}$/.test(bvn)) {
            return { eligible: true, nin, bvn };
        }
    } catch (_) {
        return { eligible: false, nin: null, bvn: null };
    }
    return { eligible: false, nin: null, bvn: null };
}

function buildEligibleBanks(user) {
    const palmpay = extractPalmPayKyc(user);
    return {
        palmpayEligible: palmpay.eligible,
        banks: BANK_CATALOG.map((bank) => ({
            code: bank.code,
            name: bank.name,
            requiresNinAndBvn: bank.requiresNinAndBvn,
            eligible: bank.requiresNinAndBvn ? palmpay.eligible : true,
            reason: bank.requiresNinAndBvn && !palmpay.eligible
                ? 'Requires both verified NIN and BVN. Automated BVN verification is currently unavailable on NATERPAY.'
                : null
        }))
    };
}

function serializeVirtualAccount(va) {
    if (!va || !va.accountNumber) return null;
    return {
        provider: va.provider || 'pocketfi',
        bankName: va.bankName,
        bankCode: va.bankCode || null,
        accountNumber: va.accountNumber,
        accountName: va.accountName,
        accountReference: va.accountReference || null,
        status: va.status || 'active',
        createdAt: va.createdAt || null
    };
}

function decimalToString(value) {
    if (value === null || value === undefined) return '0.00';
    const raw = String(value).trim();
    if (!raw) return '0.00';
    return parseKoboToString(parseMoneyToKobo(raw, { allowZero: true, allowNegative: true }));
}

function parseMoneyToKobo(value, { allowZero = false, allowNegative = false } = {}) {
    if (value === null || value === undefined || value === '') return null;
    const str = String(value).trim().replace(/,/g, '');
    const match = /^(-)?(\d+)(?:\.(\d{1,}))?$/.exec(str);
    if (!match) return null;
    const negative = Boolean(match[1]);
    if (negative && !allowNegative) return null;
    const whole = BigInt(match[2]);
    const fracRaw = (match[3] || '').padEnd(2, '0');
    const frac = BigInt(fracRaw.slice(0, 2));
    let kobo = whole * 100n + frac;
    if (negative) kobo = -kobo;
    if (!allowZero && !allowNegative && kobo <= 0n) return null;
    return kobo;
}

function parseKoboToString(kobo) {
    if (kobo === null || kobo === undefined) return '0.00';
    const negative = kobo < 0n;
    const abs = negative ? -kobo : kobo;
    const whole = abs / 100n;
    const frac = String(abs % 100n).padStart(2, '0');
    return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

function serializeFundingTransaction(tx) {
    const metadataObj = tx.metadata instanceof Map
        ? Object.fromEntries(tx.metadata.entries())
        : (tx.metadata || {});
    return {
        id: tx._id,
        reference: tx.providerReference || tx.idempotencyKey || String(tx._id),
        provider: tx.provider || null,
        description: tx.description,
        amount: decimalToString(tx.amount),
        fee: decimalToString(tx.fee),
        grossAmount: metadataObj.grossAmount || null,
        settlementAmount: metadataObj.settlementAmount || decimalToString(tx.amount),
        balanceBefore: decimalToString(tx.balanceBefore),
        balanceAfter: decimalToString(tx.balanceAfter),
        status: tx.status,
        createdAt: tx.createdAt
    };
}

async function getWallet(request, reply) {
    try {
        const wallet = await Wallet.findOne({ user: userIdOf(request) });
        if (!wallet) {
            return reply.code(404).send({ success: false, message: 'Wallet not found.' });
        }
        return reply.send({ success: true, wallet });
    } catch (error) {
        request.log?.error({ err: error }, 'Unable to retrieve wallet.');
        return reply.code(500).send({ success: false, message: 'Unable to retrieve wallet.' });
    }
}

async function getVirtualAccount(request, reply) {
    try {
        const userId = userIdOf(request);
        const [wallet, user] = await Promise.all([
            Wallet.findOne({ user: userId }),
            User.findById(userId).select('name email phoneNumber ninVerified bvnVerified kycData.ninEncrypted kycData.bvnEncrypted')
        ]);

        if (!wallet) {
            return reply.code(404).send({ success: false, message: 'Wallet not found.' });
        }

        const { palmpayEligible, banks } = buildEligibleBanks(user);

        if (wallet.virtualAccount && wallet.virtualAccount.accountNumber) {
            // Best-effort metadata sync using exact accountNumber + businessId only (never name matching).
            if (
                wallet.virtualAccount.provider === 'pocketfi' &&
                (!wallet.virtualAccount.providerAccountId || !wallet.virtualAccount.providerUserId)
            ) {
                try {
                    const fetched = await pocketfi.fetchVirtualAccounts();
                    const storedBusinessId = String(wallet.virtualAccount.businessId || fetched.businessId);
                    const exactMatch = fetched.accounts.find(
                        (acc) =>
                            String(acc?.account || '').trim() === String(wallet.virtualAccount.accountNumber).trim() &&
                            String(acc?.businessId ?? '').trim() === storedBusinessId
                    );
                    if (exactMatch) {
                        wallet.virtualAccount.providerAccountId = String(exactMatch.id);
                        wallet.virtualAccount.providerUserId = exactMatch.user_id != null ? String(exactMatch.user_id) : null;
                        if (!wallet.virtualAccount.businessId) {
                            wallet.virtualAccount.businessId = String(exactMatch.businessId);
                        }
                        if (!wallet.virtualAccount.createdAt && exactMatch.created_at) {
                            const createdDate = new Date(exactMatch.created_at);
                            if (!Number.isNaN(createdDate.getTime())) {
                                wallet.virtualAccount.createdAt = createdDate;
                            }
                        }
                        await wallet.save();
                    }
                } catch (_) {
                    // Never fail displaying a valid stored dedicated account if PocketFi fetch is temporarily down.
                }
            }

            return reply.send({
                success: true,
                exists: true,
                virtualAccount: serializeVirtualAccount(wallet.virtualAccount),
                balance: decimalToString(wallet.balance),
                availableBalance: decimalToString(wallet.availableBalance),
                currency: wallet.currency || 'NGN',
                palmpayEligible,
                eligibleBanks: banks
            });
        }

        return reply.code(404).send({
            success: false,
            code: 'VIRTUAL_ACCOUNT_NOT_FOUND',
            exists: false,
            message: 'No dedicated virtual account has been created for your wallet yet.',
            virtualAccount: null,
            balance: decimalToString(wallet.balance),
            availableBalance: decimalToString(wallet.availableBalance),
            currency: wallet.currency || 'NGN',
            palmpayEligible,
            eligibleBanks: banks
        });
    } catch (error) {
        console.error('[POCKETFI][GET_VIRTUAL_ACCOUNT]', error?.message);
        return reply.code(500).send({ success: false, message: 'Unable to retrieve your dedicated virtual account.' });
    }
}

async function createVirtualAccount(request, reply) {
    const userId = userIdOf(request);
    let lockedWalletId = null;

    try {
        const selectedBank = String(request.body?.bank || '').trim().toLowerCase();
        if (!pocketfi.STATIC_BANKS.includes(selectedBank)) {
            return reply.code(400).send({
                success: false,
                code: 'UNSUPPORTED_BANK',
                message: `Please select a supported bank: ${pocketfi.STATIC_BANKS.join(', ')}.`
            });
        }

        const [wallet, user, kyc] = await Promise.all([
            Wallet.findOne({ user: userId }),
            User.findById(userId).select('name email phoneNumber ninVerified bvnVerified kycData.ninEncrypted kycData.bvnEncrypted'),
            KYC.findOne({ user: userId }).select('level1.legalName')
        ]);

        if (!user) {
            return reply.code(404).send({ success: false, message: 'Customer account not found.' });
        }

        if (!wallet) {
            return reply.code(404).send({ success: false, message: 'Wallet not found.' });
        }

        // Return existing account immediately if already created
        if (wallet.virtualAccount && wallet.virtualAccount.accountNumber) {
            return reply.send({
                success: true,
                alreadyExists: true,
                message: 'Your dedicated virtual account is already active.',
                virtualAccount: serializeVirtualAccount(wallet.virtualAccount)
            });
        }

        // Validate PalmPay KYC requirements strictly before locking or calling PocketFi
        let nin = null;
        let bvn = null;
        if (selectedBank === 'palmpay') {
            const palmpayKyc = extractPalmPayKyc(user);
            if (!palmpayKyc.eligible) {
                return reply.code(400).send({
                    success: false,
                    code: 'PALMPAY_KYC_REQUIRED',
                    message: 'PalmPay requires both a verified 11-digit NIN and BVN. Automated BVN verification is currently unavailable on NATERPAY. Please select Kuda, Nomba, or Paga.'
                });
            }
            nin = palmpayKyc.nin;
            bvn = palmpayKyc.bvn;
        }

        // Never invent customer legal names, phone, or email
        const legalNameSource = kyc?.level1?.legalName || user.name;
        const nameParts = splitLegalName(legalNameSource);
        if (!nameParts) {
            return reply.code(400).send({
                success: false,
                code: 'INCOMPLETE_LEGAL_NAME',
                message: 'Your profile must include both your legal first name and last name before creating a dedicated virtual account.'
            });
        }

        if (!user.email || !user.phoneNumber) {
            return reply.code(400).send({
                success: false,
                code: 'INCOMPLETE_PROFILE',
                message: 'A registered phone number and email address are required to create a dedicated virtual account.'
            });
        }

        // Validate PocketFi configuration before acquiring lock
        pocketfi.getPocketFiConfig({ requireApi: true });

        // Atomically lock this wallet so simultaneous requests cannot call PocketFi twice
        const now = new Date();
        const lockUntil = new Date(now.getTime() + ACCOUNT_LOCK_MS);
        const lockedWallet = await Wallet.findOneAndUpdate(
            {
                _id: wallet._id,
                $and: [
                    {
                        $or: [
                            { 'virtualAccount.accountNumber': null },
                            { 'virtualAccount.accountNumber': { $exists: false } },
                            { 'virtualAccount.accountNumber': '' }
                        ]
                    },
                    {
                        $or: [
                            { virtualAccountLockUntil: null },
                            { virtualAccountLockUntil: { $exists: false } },
                            { virtualAccountLockUntil: { $lt: now } }
                        ]
                    }
                ]
            },
            { $set: { virtualAccountLockUntil: lockUntil } },
            { new: true }
        );

        if (!lockedWallet) {
            const latestWallet = await Wallet.findById(wallet._id);
            if (latestWallet?.virtualAccount?.accountNumber) {
                return reply.send({
                    success: true,
                    alreadyExists: true,
                    message: 'Your dedicated virtual account is already active.',
                    virtualAccount: serializeVirtualAccount(latestWallet.virtualAccount)
                });
            }
            return reply.code(409).send({
                success: false,
                code: 'ACCOUNT_CREATION_IN_PROGRESS',
                message: 'Your dedicated account is currently being generated. Please wait a moment and refresh.'
            });
        }

        lockedWalletId = lockedWallet._id;

        const created = await pocketfi.createStaticVirtualAccount({
            firstName: nameParts.firstName,
            lastName: nameParts.lastName,
            phone: user.phoneNumber,
            email: user.email,
            bank: selectedBank,
            nin,
            bvn
        });

        const updatedWallet = await Wallet.findOneAndUpdate(
            {
                _id: lockedWallet._id,
                $or: [
                    { 'virtualAccount.accountNumber': null },
                    { 'virtualAccount.accountNumber': { $exists: false } },
                    { 'virtualAccount.accountNumber': '' }
                ]
            },
            {
                $set: {
                    virtualAccount: {
                        provider: 'pocketfi',
                        bankName: created.bankName,
                        bankCode: created.bankCode,
                        accountNumber: created.accountNumber,
                        accountName: created.accountName,
                        accountReference: created.service || 'CREATE_VIRTUAL_ACCOUNT',
                        businessId: created.businessId,
                        providerAccountId: null,
                        providerUserId: null,
                        status: 'active',
                        createdAt: new Date()
                    }
                },
                $unset: { virtualAccountLockUntil: 1 }
            },
            { new: true }
        );

        lockedWalletId = null;

        if (!updatedWallet) {
            const existing = await Wallet.findById(wallet._id);
            return reply.send({
                success: true,
                alreadyExists: true,
                message: 'Your dedicated virtual account is already active.',
                virtualAccount: serializeVirtualAccount(existing?.virtualAccount)
            });
        }

        return reply.code(201).send({
            success: true,
            alreadyExists: false,
            message: 'Dedicated virtual account created successfully.',
            virtualAccount: serializeVirtualAccount(updatedWallet.virtualAccount)
        });
    } catch (error) {
        if (lockedWalletId) {
            await Wallet.updateOne(
                { _id: lockedWalletId },
                { $unset: { virtualAccountLockUntil: 1 } }
            ).catch(() => {});
        }

        if (error instanceof pocketfi.PocketFiError) {
            console.error('[POCKETFI][CREATE_VIRTUAL_ACCOUNT]', {
                userId: String(userId || ''),
                code: error.code,
                providerStatus: error.providerStatus,
                message: error.message
            });
            return reply.code(error.statusCode).send({
                success: false,
                code: error.code,
                message: error.message
            });
        }

        if (error?.code === 11000) {
            console.error('[POCKETFI][CREATE_VIRTUAL_ACCOUNT] Duplicate account number returned.', {
                userId: String(userId || '')
            });
            return reply.code(409).send({
                success: false,
                code: 'DUPLICATE_VIRTUAL_ACCOUNT',
                message: 'This virtual account number is already linked to another wallet. Please contact support.'
            });
        }

        console.error('[POCKETFI][CREATE_VIRTUAL_ACCOUNT] Unexpected error:', error?.message);
        return reply.code(500).send({
            success: false,
            message: 'Unable to create your dedicated virtual account right now.'
        });
    }
}

async function getFundingHistory(request, reply) {
    try {
        const userId = userIdOf(request);
        const transactions = await Transaction.find({
            user: userId,
            type: 'funding'
        })
            .sort({ createdAt: -1 })
            .limit(15);

        return reply.send({
            success: true,
            transactions: transactions.map(serializeFundingTransaction)
        });
    } catch (error) {
        console.error('[WALLET][FUNDING_HISTORY]', error?.message);
        return reply.code(500).send({
            success: false,
            message: 'Unable to load funding history.'
        });
    }
}

/**
 * Public PocketFi webhook endpoint: POST /webhook/pocketfi
 * Secured exclusively via HMAC-SHA512 over rawBody using POCKETFI_SECRET_KEY.
 * Exact documented Node.js header: req.headers['http_pocketfi_signature']
 */
async function pocketfiWebhook(request, reply) {
    let cfg;
    try {
        cfg = pocketfi.getPocketFiConfig({ requireApi: false, requireWebhookSecret: true });
    } catch (configError) {
        console.error('[POCKETFI][WEBHOOK] Missing webhook configuration:', configError.message);
        return reply.code(503).send({ message: 'Webhook configuration unavailable.' });
    }

    const signature = request.headers['http_pocketfi_signature'];
    const rawBody = request.rawBody;

    if (!pocketfi.verifyWebhookSignature(rawBody, signature, cfg.secretKey)) {
        console.warn('[POCKETFI][WEBHOOK] Rejected invalid signature.', {
            hasSignatureHeader: Boolean(signature),
            headerNames: Object.keys(request.headers || {})
        });
        return reply.code(400).send({ message: 'Invalid signature' });
    }

    const data = request.body;
    if (!data || typeof data !== 'object') {
        return reply.code(400).send({ message: 'Invalid payload.' });
    }

    const reference = String(data.transaction?.reference || '').trim();
    const accountNumber = String(data.account_number || '').trim();
    const incomingBusinessId = String(data.customer?.businessId ?? '').trim();

    if (!reference || !accountNumber) {
        console.warn('[POCKETFI][WEBHOOK] Missing reference or account_number.', {
            hasReference: Boolean(reference),
            hasAccountNumber: Boolean(accountNumber)
        });
        return reply.code(400).send({ message: 'Missing transaction reference or account number.' });
    }

    if (!incomingBusinessId || incomingBusinessId !== String(cfg.businessId).trim()) {
        console.warn('[POCKETFI][WEBHOOK] Business ID mismatch.', { reference });
        return reply.code(400).send({ message: 'Business ID mismatch.' });
    }

    const grossKobo = parseMoneyToKobo(data.order?.amount);
    const feeKobo = data.order?.fee !== undefined && data.order?.fee !== null
        ? parseMoneyToKobo(data.order.fee, { allowZero: true })
        : 0n;
    const settlementKobo = parseMoneyToKobo(data.order?.settlement_amount);

    if (grossKobo === null || feeKobo === null || settlementKobo === null) {
        console.warn('[POCKETFI][WEBHOOK] Invalid order amounts.', { reference });
        return reply.code(400).send({ message: 'Invalid order amount values.' });
    }

    const grossAmountStr = parseKoboToString(grossKobo);
    const feeAmountStr = parseKoboToString(feeKobo);
    const settlementAmountStr = parseKoboToString(settlementKobo);
    const idempotencyKey = `pocketfi_${reference}`;

    // Fast pre-check for duplicate deliveries before opening a transaction
    const existingTx = await Transaction.findOne({
        $or: [
            { idempotencyKey },
            { provider: 'pocketfi', providerReference: reference }
        ]
    }).select('_id status');

    if (existingTx) {
        return reply.code(200).send({ message: 'success' });
    }

    // Exact match against stored PocketFi virtual account (never guess by name/email)
    const wallet = await Wallet.findOne({
        'virtualAccount.provider': 'pocketfi',
        'virtualAccount.accountNumber': accountNumber
    });

    if (!wallet) {
        console.warn('[POCKETFI][WEBHOOK] Unmatched virtual account number.', {
            reference,
            accountLast4: accountNumber.slice(-4)
        });
        // Returning 404 allows PocketFi retry backoff if the account write was mid-flight.
        return reply.code(404).send({ message: 'Virtual account not mapped to a wallet.' });
    }

    const description = typeof data.order?.description === 'string' && data.order.description.trim()
        ? data.order.description.trim().slice(0, 500)
        : `Wallet funding via PocketFi (${accountNumber})`;

    const providerCustomerId = data.customer?.id != null ? String(data.customer.id) : null;
    const settlementDecimal = mongoose.Types.Decimal128.fromString(settlementAmountStr);
    const feeDecimal = mongoose.Types.Decimal128.fromString(feeAmountStr);

    let committedBalanceAfter = null;
    let duplicateDetected = false;

    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            const alreadyRecorded = await Transaction.findOne({
                $or: [
                    { idempotencyKey },
                    { provider: 'pocketfi', providerReference: reference }
                ]
            }).session(session);

            if (alreadyRecorded) {
                duplicateDetected = true;
                return;
            }

            const updatePayload = {
                $inc: {
                    balance: settlementDecimal,
                    availableBalance: settlementDecimal
                }
            };
            if (providerCustomerId && !wallet.virtualAccount?.providerUserId) {
                updatePayload.$set = {
                    'virtualAccount.providerUserId': providerCustomerId
                };
            }

            const updatedWallet = await Wallet.findOneAndUpdate(
                { _id: wallet._id },
                updatePayload,
                { new: true, session }
            );

            const balanceAfterKobo = parseMoneyToKobo(
                String(updatedWallet.balance),
                { allowZero: true, allowNegative: true }
            );
            const balanceBeforeKobo = balanceAfterKobo - settlementKobo;
            const balanceBeforeStr = parseKoboToString(balanceBeforeKobo);
            const balanceAfterStr = parseKoboToString(balanceAfterKobo);

            const txDoc = new Transaction({
                user: wallet.user,
                type: 'funding',
                subtype: 'pocketfi_virtual_account',
                description,
                amount: settlementDecimal,
                fee: feeDecimal,
                balanceBefore: mongoose.Types.Decimal128.fromString(balanceBeforeStr),
                balanceAfter: mongoose.Types.Decimal128.fromString(balanceAfterStr),
                status: 'success',
                provider: 'pocketfi',
                providerReference: reference,
                providerResponse: {
                    order: {
                        amount: grossAmountStr,
                        settlement_amount: settlementAmountStr,
                        fee: feeAmountStr,
                        description
                    },
                    transaction: { reference },
                    account_number: accountNumber,
                    customer: {
                        id: data.customer?.id ?? null,
                        businessId: incomingBusinessId
                    }
                },
                idempotencyKey,
                metadata: {
                    grossAmount: grossAmountStr,
                    pocketfiFee: feeAmountStr,
                    settlementAmount: settlementAmountStr,
                    accountNumber,
                    businessId: incomingBusinessId,
                    customerId: providerCustomerId,
                    source: 'pocketfi_webhook'
                },
                reconciled: true,
                reconciledAt: new Date()
            });

            await txDoc.save({ session });
            committedBalanceAfter = balanceAfterStr;
        });
    } catch (error) {
        if (error?.code === 11000) {
            return reply.code(200).send({ message: 'success' });
        }
        console.error('[POCKETFI][WEBHOOK] Processing failed:', {
            reference,
            error: error?.message
        });
        return reply.code(500).send({ message: 'Webhook processing error.' });
    } finally {
        await session.endSession();
    }

    if (!duplicateDetected && committedBalanceAfter !== null && request.server?.io) {
        const room = `user:${wallet.user.toString()}`;
        request.server.io.to(room).emit('wallet:update', { balance: committedBalanceAfter });
        request.server.io.to(room).emit('dashboard:refresh');
    }

    return reply.code(200).send({ message: 'success' });
}

module.exports = {
    getWallet,
    getVirtualAccount,
    createVirtualAccount,
    getFundingHistory,
    pocketfiWebhook,
    fundWallet: unavailable(FUNDING_UNAVAILABLE),
    verifyFunding: unavailable(FUNDING_UNAVAILABLE),
    cancelFunding: unavailable(FUNDING_UNAVAILABLE),
    checkPending: unavailable(FUNDING_UNAVAILABLE),
    fundManualWallet: unavailable(FUNDING_UNAVAILABLE),
    adminApproveManualFunding: unavailable(FUNDING_UNAVAILABLE),
    adminRejectManualFunding: unavailable(FUNDING_UNAVAILABLE),
    withdraw: unavailable('Withdrawals are unavailable until a payment provider is configured.'),
    transfer: unavailable('Wallet transfers are unavailable.'),
    setPin: unavailable('Transaction PIN management is unavailable in this controller.'),
    resolveBankAccount: unavailable('Bank account resolution is unavailable until a provider is configured.')
};
