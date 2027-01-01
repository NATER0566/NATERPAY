'use strict';

const Wallet = require('../models/Wallet');

const FUNDING_UNAVAILABLE =
    'Wallet funding is unavailable until a payment provider is configured. Existing wallet balances and transaction history are unchanged.';
const ACCOUNT_UNAVAILABLE =
    'Dedicated account deposits are unavailable until a payment provider is configured.';

function userIdOf(request) {
    return request.user?._id || request.user?.id || null;
}

function unavailable(message) {
    return async function (_request, reply) {
        return reply.code(503).send({ success: false, message });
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

module.exports = {
    getWallet,
    getVirtualAccount: unavailable(ACCOUNT_UNAVAILABLE),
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
