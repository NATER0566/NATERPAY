'use strict';

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Transaction = require('../models/Transaction');
const walletRoutes = require('../routes/wallet');
const paymentLinkRoutes = require('../routes/payment-link');
const invoiceRoutes = require('../routes/invoice');

async function assertUnavailable(handler, request = {}) {
    const response = {
        statusCode: 200,
        body: null,
        code(statusCode) {
            this.statusCode = statusCode;
            return this;
        },
        send(body) {
            this.body = body;
            return this;
        }
    };

    await handler({
        params: { id: 'test-link', invoiceId: 'test-invoice' },
        query: {},
        body: {},
        headers: {},
        ...request
    }, response);

    assert.equal(response.statusCode, 503);
    assert.equal(response.body.success, false);
    assert.match(response.body.message, /unavailable/i);
}

(async () => {
    const providerHistory = new Transaction({
        user: new mongoose.Types.ObjectId(),
        type: 'funding',
        description: 'Historical funding record',
        amount: 100,
        balanceBefore: 0,
        balanceAfter: 100,
        status: 'success',
        provider: 'historical-provider'
    });
    assert.equal(providerHistory.validateSync(), undefined);
    assert.equal(providerHistory.provider, 'historical-provider');

    const operations = [
        walletRoutes.getVirtualAccount,
        walletRoutes.fundWallet,
        walletRoutes.verifyFunding,
        walletRoutes.cancelFunding,
        walletRoutes.checkPending,
        paymentLinkRoutes.payLink,
        paymentLinkRoutes.verifyLinkPayment,
        invoiceRoutes.payInvoice,
        invoiceRoutes.verifyInvoicePayment
    ];

    for (const operation of operations) {
        await assertUnavailable(operation);
    }

    console.log('Payment-unavailable and transaction-history tests passed.');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
