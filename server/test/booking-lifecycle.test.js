import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { hasMinimumBookingNotice } from '../api/_lib/booking-time.js';
import {
    buildBookingRequestReceivedEmail,
    buildBookingRequestBusinessEmail,
    buildBookingApprovedEmail,
    buildBookingDeclinedEmail,
    buildOnsiteBookingConfirmedEmail,
} from '../api/_lib/booking-request-email-template.js';
import { buildReceiptEmailHtml } from '../api/_lib/email-template.js';
import {
    buildCustomerBookingRequestSmsText,
    buildBookingRequestSmsText,
    isSmsConfigured,
    sendBookingRequestSms,
    sendCustomerBookingRequestSms,
} from '../api/_lib/sms.js';
import { MIN_LEAD_TIME_MS, slotDateTime } from '../../src/utils/booking-time.js';
import {
    getBookingTimesForDate,
    isBookableBookingTime,
} from '../../shared/booking-schedule.js';
import { getMonthlyContractMonths } from '../../shared/monthly-contract.js';
import vm from 'node:vm';

const redis = Object.fromEntries(['get', 'mget', 'set', 'del', 'lrange', 'lpush', 'ltrim', 'expire', 'smembers', 'exists', 'eval'].map((name) => [name, () => {
    throw new Error(`Unexpected Redis call: ${name}`);
}]));
mock.module('../api/_lib/redis.js', { exports: { redis } });
mock.module('../api/_lib/sms.js', { exports: {
    sendBusinessPaidBookingSms: async () => ({ sent: true, messageId: 'sms-test-message' }),
    getBusinessSmsNumber: () => '+27821234567',
    isSmsConfigured: () => false,
    sendSms: async () => ({ sent: false, skipped: true }),
} });
const [{ validateBookingRequest, createBookingRequest, acceptBookingRequest, beginBookingContinuation, getBookingRequestByContinuationToken, completeBookingContinuation, resetBookingContinuation, listBookingRequests, cancelBookedSlotRecords }, { getBookedSlotsInRange, reserveBookingSlot, savePendingBooking, getMonthlyPackagePriceCents, getMonthlyPackageTotalCents, markBookingConfirmed, markOnsiteBookingPaid, claimPaidBookingSms, markPaidBookingSmsSent, releasePaidBookingSmsClaim },
    { default: cancelHandler }, { default: webhookHandler }, { default: calendarHandler }, { default: availabilityHandler },
    { default: promoValidationHandler }, { default: promoManagerHandler }] = await Promise.all([
    import('../api/_lib/booking-approval.js'),
    import('../api/_lib/store.js'),
    import('../handlers/bookings-cancel.js'),
    import('../api/payments/yoco/webhook.js'),
    import('../api/admin/calendar.js'),
    import('../handlers/bookings-availability.js'),
    import('../handlers/promo-validation.js'),
    import('../api/admin/promo-codes.js'),
]);

function installRedisStub(t) {
    const values = new Map();
    const sets = new Map();
    const lists = new Map();
    const ttls = new Map();
    const replace = (name, fn) => t.mock.method(redis, name, fn);
    replace('get', async (key) => values.get(key) ?? null);
    replace('mget', async (...keys) => keys.map((key) => values.get(key) ?? null));
    replace('set', async (key, value, options) => {
        if (options?.nx && values.has(key)) return null;
        values.set(key, structuredClone(value));
        if (options?.ex) ttls.set(key, options.ex);
        return 'OK';
    });
    replace('del', async (...keys) => { keys.forEach((key) => values.delete(key)); return 1; });
    replace('lrange', async (key) => lists.get(key) || []);
    replace('lpush', async (key, value) => { lists.set(key, [value, ...(lists.get(key) || [])]); });
    replace('ltrim', async () => {});
    replace('expire', async (key, ttl) => { ttls.set(key, ttl); });
    replace('smembers', async (key) => [...(sets.get(key) || [])]);
    replace('exists', async (key) => values.has(key) ? 1 : 0);
    replace('eval', async (script, keys, args) => {
        if (script.includes("claim.token ~= ARGV[1] then return 0 end") && script.includes("redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])")) {
            const claim = values.get(keys[0]);
            if (claim?.status !== 'sending' || claim.token !== args[0]) return 0;
            values.set(keys[0], JSON.parse(args[1]));
            ttls.set(keys[0], Number(args[2]));
            return 1;
        }
        if (script.includes("claim.token ~= ARGV[1] then return 0 end") && script.includes("return redis.call('DEL', KEYS[1])")) {
            const claim = values.get(keys[0]);
            if (claim?.status !== 'sending' || claim.token !== args[0]) return 0;
            values.delete(keys[0]);
            return 1;
        }
        if (script.includes('booking.confirmedAt = ARGV[1]')) {
            const booking = values.get(keys[0]);
            if (!booking) return ['NOT_FOUND'];
            if (booking.status === 'paid') return ['DUPLICATE'];
            if (booking.status !== 'pending') return [booking.status];
            if (args[2] && args[3]) {
                const owner = values.get(keys[1]);
                if (owner && owner !== booking.reference) return ['SLOT_TAKEN'];
                values.set(keys[1], booking.reference);
                ttls.set(keys[1], Number(args[1]));
                if (!sets.has(keys[2])) sets.set(keys[2], new Set());
                sets.get(keys[2]).add(booking.bookingTime);
            }
            const confirmed = { ...booking, status: 'paid', confirmedAt: args[0], paidAt: args[0] };
            values.set(keys[0], confirmed);
            return ['OK', JSON.stringify(confirmed)];
        }
        if (script.includes("request.booking.pricingSummary = cjson.decode(ARGV[7])")) {
            const request = values.get(keys[0]);
            if (!request) return ['NOT_FOUND'];
            if (request.status !== 'pending_approval') return [request.status];
            if (Number(request.requestExpiresAt) <= Number(args[0])) return ['EXPIRED'];
            const owner = values.get(keys[1]);
            if (owner && owner !== request.reference) return ['SLOT_TAKEN'];
            if (values.has(keys[3])) return ['BOOKING_EXISTS'];
            const updated = { ...request, status: 'confirmed', approvedAt: args[2], approvedBy: args[1],
                completedAt: args[2], booking: { ...request.booking, pricingSummary: JSON.parse(args[6]) } };
            values.set(keys[0], updated);
            values.set(keys[1], request.reference);
            if (!sets.has(keys[2])) sets.set(keys[2], new Set());
            sets.get(keys[2]).add(request.booking.bookingTime);
            values.set(keys[3], JSON.parse(args[5]));
            return ['OK', JSON.stringify(updated)];
        }
        if (script.includes("local owner = redis.call('GET', KEYS[1])")) {
            const owner = values.get(keys[0]);
            if (owner && owner !== args[0]) return 0;
            values.set(keys[0], args[0]);
            ttls.set(keys[0], Number(args[1]));
            if (!sets.has(keys[1])) sets.set(keys[1], new Set());
            sets.get(keys[1]).add(args[2]);
            return 1;
        }
        if (script.includes("request.continuationToken = ARGV[7]")) {
            const request = values.get(keys[0]);
            if (!request) return ['NOT_FOUND'];
            if (request.status !== 'pending_approval') return [request.status];
            if (Number(request.requestExpiresAt) <= Number(args[0])) return ['EXPIRED'];
            if (Number(args[2]) <= Number(args[0])) return ['APPROVAL_EXPIRED'];
            const updated = { ...request, status: 'approved', approvedAt: args[0], approvedBy: args[1],
                approvalExpiresAt: args[2], continuationTokenDigest: args[4], continuationToken: args[6] };
            values.set(keys[0], updated);
            values.set(keys[1], request.id);
            ttls.set(keys[1], Number(args[5]));
            return ['OK', JSON.stringify(updated)];
        }
        if (script.includes('request.checkoutExpiresAt = string.format')) {
            let request = values.get(keys[0]);
            if (!request) return ['NOT_FOUND'];
            if (Number(request.approvalExpiresAt) <= Number(args[0])) return ['EXPIRED', JSON.stringify(request)];
            if (request.status === 'awaiting_completion' && request.checkoutUrl
                && Number(request.checkoutExpiresAt) > Number(args[0])) {
                return ['EXISTING_CHECKOUT', JSON.stringify(request)];
            }
            let startNewAttempt = false;
            if (request.status === 'awaiting_completion') {
                request = { ...request, status: 'approved' };
                delete request.checkoutId;
                delete request.checkoutUrl;
                startNewAttempt = true;
            }
            if (request.status !== 'approved') return [request.status];
            if (Number(args[4]) > 0
                && Number(request.approvalExpiresAt) - Number(args[0]) < Number(args[4])) {
                return ['CHECKOUT_WINDOW_CLOSED', JSON.stringify(request)];
            }
            if (!request.checkoutAttempt || !request.checkoutExpiresAt
                || Number(request.checkoutExpiresAt) <= Number(args[0])) {
                startNewAttempt = true;
            }
            const updated = {
                ...request,
                ...(startNewAttempt ? {
                    checkoutAttempt: (request.checkoutAttempt || 0) + 1,
                    checkoutExpiresAt: String(Math.min(Number(args[0]) + Number(args[3]) * 1000, Number(request.approvalExpiresAt))),
                } : {}),
            };
            values.set(keys[0], updated);
            return ['OK', JSON.stringify(updated)];
        }
        if (script.includes("booking.cancelledAt = ARGV[1]")) {
            const booking = values.get(keys[0]);
            if (!booking) return ['NOT_FOUND'];
            if (booking.status !== 'pending') return [booking.status, JSON.stringify(booking)];
            const cancelled = { ...booking, status: 'cancelled', cancelledAt: args[0] };
            values.set(keys[0], cancelled);
            if (values.get(keys[1]) === args[2]) {
                values.delete(keys[1]);
                sets.get(keys[2])?.delete(args[3]);
            }
            return ['CANCELLED', JSON.stringify(cancelled)];
        }
        if (script.includes("booking.paymentMethod ~= 'onsite'")) {
            const booking = values.get(keys[0]);
            if (!booking) return ['NOT_FOUND'];
            if (booking.paymentMethod !== 'onsite') return ['NOT_FOUND'];
            if (booking.status === 'paid') return ['OK', JSON.stringify(booking)];
            if (booking.status !== 'confirmed_unpaid') return ['INVALID_STATUS'];
            const updated = { ...booking, status: 'paid', paidAt: args[0] };
            values.set(keys[0], updated);
            return ['OK', JSON.stringify(updated)];
        }
        if (script.includes("request.status = ARGV[2]")) {
            const request = values.get(keys[0]);
            if (!request) return ['NOT_FOUND'];
            if (request.status !== args[0]) return [request.status];
            const updated = { ...request, status: args[1], updatedAt: args[2] };
            if (args[1] === 'cancelled') updated.hiddenFromAdmin = false;
            if (['confirmed', 'cancelled', 'expired', 'declined'].includes(args[1])) {
                updated.continuationTokenDigest = null;
                updated.continuationToken = null;
                values.delete(keys[2]);
            }
            values.set(keys[0], updated);
            return ['OK', JSON.stringify(updated)];
        }
        if (script.includes("redis.call('GET', KEYS[1]) ~= ARGV[1]")) {
            if (values.get(keys[0]) !== args[0]) return 0;
            values.delete(keys[0]);
            sets.get(keys[1])?.delete(args[1]);
            return 1;
        }
        if (script.includes("redis.call('EXISTS', KEYS[1]) == 1")) {
            if (values.has(keys[0])) return 0;
            return sets.get(keys[1])?.delete(args[0]) ? 1 : 0;
        }
        if (script.includes('if not raw then return 0 end') && script.includes("redis.call('DEL', KEYS[2])")) {
            if (!values.has(keys[0])) return 0;
            values.delete(keys[1]);
            return 1;
        }
        throw new Error('Unexpected Redis script');
    });
    return { values, sets, lists, ttls };
}

test('online booking requests and checkout do not hold a slot before payment', async (t) => {
    const db = installRedisStub(t);
    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    const start = slot - 30 * 86400000;
    const approvalDeadline = slot - 60 * 60 * 1000;
    t.mock.method(Date, 'now', () => start);
    const booking = {
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', bookingDate: '2026-11-10', bookingTime: '14:30',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '0821234567', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        termsAccepted: true, requestedPaymentMethod: 'online',
    };
    const { request } = await createBookingRequest(booking);
    const slotKey = 'booking-slot:2026-11-10:14:30';
    const fiveDays = 5 * 86400;
    assert.equal(request.requestExpiresAt, start + fiveDays * 1000);
    assert.equal(db.values.has(slotKey), false);
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
    Date.now.mock.mockImplementation(() => start + fiveDays * 1000 - 1);
    assert.equal((await listBookingRequests())[0].status, 'pending_approval');
    const approved = await acceptBookingRequest(request.id, 'Manager');
    assert.equal(Number(approved.request.approvalExpiresAt), approvalDeadline);
    assert.equal(db.values.has(slotKey), false);
    const tokenKey = `booking:request-continuation:${approved.request.continuationTokenDigest}`;
    const approvalTtl = Math.ceil((approvalDeadline - Date.now()) / 1000);
    assert.equal(db.ttls.get(tokenKey), approvalTtl);
    db.values.delete(tokenKey);
    assert.equal((await getBookingRequestByContinuationToken(approved.continuationToken)).id, request.id);
    assert.equal(db.values.get(tokenKey), request.id);
    const continuation = await beginBookingContinuation(approved.continuationToken);
    assert.equal(Number(continuation.request.checkoutExpiresAt), Date.now() + fiveDays * 1000);
    assert.equal(continuation.request.checkoutAttempt, 1);
    await resetBookingContinuation(request.id);
    const retriedCreation = await beginBookingContinuation(approved.continuationToken);
    assert.equal(retriedCreation.request.checkoutAttempt, 1);
    assert.equal(retriedCreation.request.checkoutExpiresAt, continuation.request.checkoutExpiresAt);

    await savePendingBooking('checkout', {
        ...booking,
        reference: request.reference,
        cancellationToken: 'cancel-token',
        status: 'pending',
    });
    assert.equal(db.values.has(slotKey), false);
    assert.equal(db.ttls.get('booking:checkout'), fiveDays);
    assert.equal(db.ttls.get('booking-cancel-token:cancel-token'), fiveDays);
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
    assert.equal(await completeBookingContinuation(request.id, {
        status: 'awaiting_completion', checkoutId: 'checkout', checkoutUrl: 'https://example.test/checkout',
    }), true);
    assert.equal(db.ttls.get(tokenKey), approvalTtl);
    const firstCheckoutExpiry = Number(continuation.request.checkoutExpiresAt);
    Date.now.mock.mockImplementation(() => firstCheckoutExpiry - 1);
    assert.equal((await listBookingRequests())[0].status, 'awaiting_completion');
    Date.now.mock.mockImplementation(() => approvalDeadline - 2 * 86400000);
    const retry = await beginBookingContinuation(approved.continuationToken);
    assert.equal(retry.status, 'OK');
    assert.equal(retry.request.checkoutAttempt, 2);
    assert.equal(Number(retry.request.checkoutExpiresAt), approvalDeadline);
    Date.now.mock.mockImplementation(() => approvalDeadline - 1);
    assert.equal((await listBookingRequests())[0].status, 'approved');
    Date.now.mock.mockImplementation(() => approvalDeadline);
    assert.equal((await listBookingRequests())[0].status, 'expired');
});

test('manager cannot issue an approval link within one hour of the booking', async (t) => {
    const db = installRedisStub(t);
    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    t.mock.method(Date, 'now', () => slot - 60 * 60 * 1000);
    const request = {
        id: 'late-request',
        reference: 'LATE123',
        status: 'pending_approval',
        requestExpiresAt: slot + 86400000,
        booking: {
            bookingDate: '2026-11-10',
            bookingTime: '14:30',
            requestedPaymentMethod: 'online',
        },
    };
    db.values.set('booking:request:late-request', request);

    await assert.rejects(acceptBookingRequest(request.id, 'Manager'), /within one hour/);
    assert.deepEqual([...db.values.keys()], ['booking:request:late-request']);
});

test('new Yoco checkouts stop before the provider minimum-expiry window', async (t) => {
    const db = installRedisStub(t);
    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    const approvalDeadline = slot - 60 * 60 * 1000;
    const now = approvalDeadline - 30 * 60 * 1000;
    t.mock.method(Date, 'now', () => now);
    const token = 'near-cutoff-token';
    const tokenDigest = crypto.createHash('sha256').update(token).digest('hex');
    db.values.set('booking:request:near-cutoff', {
        id: 'near-cutoff',
        reference: 'NEAR123',
        status: 'approved',
        booking: {
            bookingDate: '2026-11-10',
            bookingTime: '14:30',
            requestedPaymentMethod: 'online',
        },
        approvalExpiresAt: approvalDeadline,
        continuationToken: token,
        continuationTokenDigest: tokenDigest,
    });
    db.values.set(`booking:request-continuation:${tokenDigest}`, 'near-cutoff');

    await assert.rejects(beginBookingContinuation(token), /not enough time to start Yoco payment/);
    assert.equal(db.values.get('booking:request:near-cutoff').status, 'approved');
});

test('successful online payment atomically claims its slot and exposes it as booked', async (t) => {
    const db = installRedisStub(t);
    const booking = {
        reference: 'PAID123',
        bookingDate: '2026-11-10',
        bookingTime: '14:30',
        status: 'pending',
    };
    db.values.set('booking:checkout-paid', booking);
    assert.deepEqual(await getBookedSlotsInRange(booking.bookingDate, booking.bookingDate), {});

    const paid = await markBookingConfirmed('checkout-paid');
    assert.equal(paid.status, 'paid');
    assert.equal(db.values.get('booking-slot:2026-11-10:14:30'), booking.reference);
    assert.deepEqual(await getBookedSlotsInRange(booking.bookingDate, booking.bookingDate), {
        '2026-11-10': ['14:30'],
    });
    const availability = response();
    await availabilityHandler({
        method: 'GET',
        headers: {},
        query: { from: booking.bookingDate, to: booking.bookingDate },
    }, availability);
    assert.deepEqual(availability.body.bookedSlots, { '2026-11-10': ['14:30'] });

    db.values.set('booking:checkout-conflict', { ...booking, reference: 'OTHER123', status: 'pending' });
    assert.equal(await markBookingConfirmed('checkout-conflict'), null);
    assert.equal(db.values.get('booking:checkout-conflict').status, 'pending');
    assert.equal(db.values.get('booking-slot:2026-11-10:14:30'), booking.reference);
});

test('unapproved requests expire at the five-day boundary', async (t) => {
    const db = installRedisStub(t);
    const start = slotDateTime('2026-11-10', '14:30').getTime() - 10 * 86400000;
    t.mock.method(Date, 'now', () => start);
    const { request } = await createBookingRequest({
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', bookingDate: '2026-11-10', bookingTime: '14:30',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '0821234567', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        termsAccepted: true, requestedPaymentMethod: 'online',
    });
    Date.now.mock.mockImplementation(() => start + 5 * 86400000 - 1);
    assert.equal((await listBookingRequests())[0].status, 'pending_approval');
    Date.now.mock.mockImplementation(() => start + 5 * 86400000);
    assert.equal((await listBookingRequests())[0].status, 'expired');
    assert.equal(db.values.has('booking-slot:2026-11-10:14:30'), false);
    await assert.rejects(acceptBookingRequest(request.id, 'Manager'), /expired/);
});

test('onsite requests hold their slot immediately', async (t) => {
    installRedisStub(t);
    const now = slotDateTime('2026-11-10', '14:30').getTime() - 7200000;
    t.mock.method(Date, 'now', () => now);
    const { request } = await createBookingRequest({
        purchaseType: 'single',
        vehicleType: 'Sedan / Hatchback',
        bookingDate: '2026-11-10',
        bookingTime: '14:30',
        customer: { firstName: 'Jane', surname: 'Doe', mobile: '0821234567', email: 'jane@example.com', registration: 'ABC123', address: '1 Main Road' },
        termsAccepted: true,
        requestedPaymentMethod: 'onsite',
    });
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {
        '2026-11-10': ['14:30'],
    });
    assert.equal(request.status, 'pending_approval');
});

test('onsite approval confirms the booking and calendar without collecting payment', async (t) => {
    const db = installRedisStub(t);
    const now = slotDateTime('2026-11-10', '14:30').getTime() - 7200000;
    t.mock.method(Date, 'now', () => now);
    const booking = {
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', packageName: 'Standard Wash',
        bookingDate: '2026-11-10', bookingTime: '14:30', termsAccepted: true, requestedPaymentMethod: 'onsite',
        customer: { firstName: 'Jane', surname: 'Doe', mobile: '0821234567', email: 'jane@example.com', registration: 'ABC123', address: '1 Main Road' },
    };
    const request = { id: 'onsite', reference: 'REF123', status: 'pending_approval', requestExpiresAt: now + 3600000, booking };
    db.values.set('booking:request:onsite', request);
    db.values.set('booking-slot:2026-11-10:14:30', 'REF123');
    const result = await acceptBookingRequest('onsite', 'Manager');
    assert.equal(result.request.status, 'confirmed');
    assert.equal(result.continuationToken, null);
    const saved = db.values.get('booking:REF123');
    assert.equal(saved.status, 'confirmed_unpaid');
    assert.equal(saved.amountCents, 25000);
    assert.equal(saved.paymentMethod, 'onsite');
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), { '2026-11-10': ['14:30'] });
    const email = buildOnsiteBookingConfirmedEmail(result.request);
    assert.match(email, /slot is confirmed/);
    assert.match(email, /Amount due on-site/);
    assert.match(email, /R250\.00/);
    assert.doesNotMatch(email, /Continue With My Booking/);
    await assert.rejects(acceptBookingRequest('onsite', 'Manager'), /already been completed/);

    db.values.set('booking:request:other', { ...request, id: 'other', reference: 'REF999' });
    await assert.rejects(acceptBookingRequest('other', 'Manager'), /no longer available/);
    assert.equal(db.values.get('booking:request:other').status, 'pending_approval');
    assert.equal(db.values.get('booking-slot:2026-11-10:14:30'), 'REF123');
});

test('onsite approval reserves a valid promo, rejects conflicts, and releases it on cancellation', async (t) => {
    const db = installRedisStub(t);
    const now = slotDateTime('2026-11-10', '14:30').getTime() - 7200000;
    t.mock.method(Date, 'now', () => now);
    redis.set.mock.mockImplementation(async (key, value, options = {}) => {
        if (options.nx && db.values.has(key)) return null;
        db.values.set(key, structuredClone(value));
        return 'OK';
    });
    const booking = {
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', packageName: 'Wash',
        bookingDate: '2026-11-10', bookingTime: '14:30', termsAccepted: true,
        requestedPaymentMethod: 'onsite', promoCode: 'SAVE50',
        customer: { firstName: 'Jane', surname: 'Doe', mobile: '0821234567', email: 'jane@example.com', registration: 'ABC123', address: '1 Main Road' },
    };
    const request = { id: 'promo', reference: 'PROMO1', status: 'pending_approval', requestExpiresAt: now + 3600000, booking };
    db.values.set('booking:request:promo', request);
    await assert.rejects(acceptBookingRequest('promo', 'Manager'), /promo code is invalid/i);
    db.values.set('promo:shared:active-batch', { pairs: [{ promoCode: 'SAVE50' }] });
    const promoKey = `promo:shared:reservation:${crypto.createHash('sha256').update('SAVE50').digest('hex')}`;
    db.values.set('booking-slot:2026-11-10:14:30', 'OTHER');
    await assert.rejects(acceptBookingRequest('promo', 'Manager'), /no longer available/);
    assert.equal(db.values.has(promoKey), false);
    db.values.set('booking-slot:2026-11-10:14:30', 'PROMO1');
    const { request: confirmed } = await acceptBookingRequest('promo', 'Manager');
    assert.equal(db.values.get('booking:PROMO1').amountCents, 12500);
    assert.equal(confirmed.booking.pricingSummary.totalAmountCents, 12500);
    assert.ok(db.values.has(promoKey));
    await cancelBookedSlotRecords(confirmed);
    assert.equal(db.values.has(promoKey), false);
});

function response() {
    return {
        statusCode: 200,
        headers: {},
        setHeader(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        send(body) { this.body = body; return this; },
    };
}

test('calendar emails follow the current slot owner and stay out of public availability', async (t) => {
    const db = installRedisStub(t);
    const previousKey = process.env.CALENDAR_API_KEY;
    process.env.CALENDAR_API_KEY = 'calendar-test-key';
    t.after(() => {
        if (previousKey === undefined) delete process.env.CALENDAR_API_KEY;
        else process.env.CALENDAR_API_KEY = previousKey;
    });
    const date = '2026-11-20';
    db.sets.set(`booking-index:${date}`, new Set(['09:00', '10:00', '11:00', '12:00']));
    db.values.set(`booking-slot:${date}:09:00`, 'REF1');
    db.values.set(`booking-slot:${date}:10:00`, 'REF2');
    db.values.set(`booking-slot:${date}:11:00`, 'REF3');
    db.values.set(`booking-slot:${date}:12:00`, 'REF4');
    db.lists.set('booking:requests:index', ['old', 'hidden', 'wrong-date']);
    db.values.set('booking:request:old', {
        reference: 'OLD', booking: { bookingDate: date, bookingTime: '09:00', customer: { email: 'old@example.com' } },
    });
    db.values.set('booking:request:hidden', {
        reference: 'REF1', hiddenFromAdmin: true,
        booking: { bookingDate: date, bookingTime: '09:00', customer: { email: 'customer@example.com' } },
    });
    db.values.set('booking:request:wrong-date', {
        reference: 'REF3', booking: { bookingDate: '2026-11-21', bookingTime: '11:00', customer: { email: 'wrong@example.com' } },
    });
    db.values.set('booking:REF2', {
        reference: 'REF2', bookingDate: date, bookingTime: '10:00', customer: { email: 'onsite@example.com' },
    });
    db.values.set('booking:REF4', {
        reference: 'REF4', bookingDate: '2026-11-21', bookingTime: '12:00', customer: { email: 'wrong-fallback@example.com' },
    });
    const query = { from: date, to: date };

    const denied = response();
    await calendarHandler({ method: 'GET', headers: { 'x-calendar-key': 'wrong-key' }, query }, denied);
    assert.equal(denied.statusCode, 401);
    assert.equal(denied.body.bookedSlotEmails, undefined);

    const calendar = response();
    await calendarHandler({ method: 'GET', headers: { 'x-calendar-key': 'calendar-test-key' }, query }, calendar);
    assert.equal(calendar.statusCode, 200);
    assert.equal(calendar.headers['Cache-Control'], 'no-store');
    assert.deepEqual(calendar.body.bookedSlotEmails, {
        [date]: { '09:00': 'customer@example.com', '10:00': 'onsite@example.com' },
    });

    const saved = response();
    await calendarHandler({ method: 'PUT', headers: { 'x-calendar-key': 'calendar-test-key' }, query, body: { blocks: {} } }, saved);
    assert.deepEqual(saved.body.bookedSlotEmails, calendar.body.bookedSlotEmails);

    const publicResponse = response();
    await availabilityHandler({ method: 'GET', headers: {}, query }, publicResponse);
    assert.equal(publicResponse.headers['Cache-Control'], 'no-store');
    assert.deepEqual(publicResponse.body.bookedSlots[date], ['09:00', '10:00', '11:00', '12:00']);
    assert.equal(JSON.stringify(publicResponse.body).includes('@example.com'), false);
});

function seedBooking(db, status = 'pending') {
    const booking = { reference: 'REF1', bookingDate: '2026-11-10', bookingTime: '15:30', status };
    db.values.set('booking:checkout1', booking);
    db.values.set('booking-cancel-token:token1', 'checkout1');
    db.values.set('booking:request:req1', {
        id: 'req1', reference: 'REF1', status: 'awaiting_completion', hiddenFromAdmin: true,
        booking: { bookingDate: booking.bookingDate, bookingTime: booking.bookingTime },
    });
    db.lists.set('booking:requests:index', ['req1']);
    return booking;
}

test('one-hour threshold is identical on client and server in South African time', async (t) => {
    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    assert.equal(MIN_LEAD_TIME_MS, 3600000);
    assert.equal(hasMinimumBookingNotice('2026-11-10', '14:30', slot - 3600000), true);
    assert.equal(hasMinimumBookingNotice('2026-11-10', '14:30', slot - 3599999), false);
    assert.equal(hasMinimumBookingNotice('invalid', '14:30', slot), false);
    const booking = {
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', bookingDate: '2026-11-10', bookingTime: '14:30',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '123', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        serviceLocation: { latitude: -33.978, longitude: 18.444 },
        serviceAreaAccepted: true, termsAccepted: true, requestedPaymentMethod: 'online',
    };
    t.mock.method(Date, 'now', () => slot - 3600000);
    await assert.doesNotReject(validateBookingRequest(booking));
    Date.now.mock.mockImplementation(() => slot - 3599999);
    await assert.rejects(validateBookingRequest(booking), /at least 1 hour/);
});

test('business package uses the selected fleet tier and requires that tier', async (t) => {
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'Sedan / Hatchback', '3-5', 5), 25000);
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'Sedan / Hatchback', '6-8', 6), 22000);
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'SUV / Bakkie', '6-8', 8), 32000);
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'Minibus / Van', '9+', 9), 39000);
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'Sedan / Hatchback', '9+', 25), 19000);
    assert.equal(getMonthlyPackagePriceCents('business-standard', 'Sedan / Hatchback', '3-5', 7), undefined);
    assert.equal(getMonthlyPackageTotalCents('business-standard', 'Sedan / Hatchback', '6-8', 7), undefined);
    assert.equal(getMonthlyPackageTotalCents('business-standard', 'Sedan / Hatchback', '6-8', 7, '1-months'), 154000);
    assert.equal(getMonthlyPackageTotalCents('business-standard', 'Sedan / Hatchback', '6-8', 7, '3-months'), 462000);
    assert.equal(getMonthlyPackagePriceCents('private-standard', 'Sedan / Hatchback'), 42000);
    assert.equal(getMonthlyPackageTotalCents('private-standard', 'Sedan / Hatchback', '', 1, '3-months'), 116000);
    assert.equal(getMonthlyPackageTotalCents('private-premium', 'SUV / Bakkie', '', 1, '3-months'), 362000);
    assert.equal(getMonthlyPackageTotalCents('private-standard', 'Sedan / Hatchback', '', 1, '6-months'), undefined);
    assert.equal(getMonthlyPackageTotalCents('business-standard', 'Sedan / Hatchback', '6-8', 7, '6-months'), undefined);
    assert.equal(getMonthlyPackageTotalCents('business-standard', 'Sedan / Hatchback', '6-8', 7, '12-months'), undefined);
    assert.equal(getMonthlyContractMonths('6-months', 'business-standard'), 6);
    assert.equal(getMonthlyContractMonths('12-months', 'business-standard'), 12);

    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    t.mock.method(Date, 'now', () => slot - 3600000);
    const booking = {
        purchaseType: 'monthly', packageId: 'business-standard', vehicleType: 'Sedan / Hatchback',
        fleetSizeTier: '6-8', fleetVehicleCount: 7,
        bookingDate: '2026-11-10', bookingTime: '14:30', contractOption: '3-months',
        contractAccepted: true, contractFileBase64: 'ZmlsZQ==',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '0821234567', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        serviceLocation: { latitude: -33.978, longitude: 18.444 },
        serviceAreaAccepted: true, termsAccepted: true, requestedPaymentMethod: 'online',
    };
    await assert.doesNotReject(validateBookingRequest(booking));
    await assert.rejects(validateBookingRequest({ ...booking, customer: { ...booking.customer, mobile: '123' } }), /valid customer contact number/);
    await assert.doesNotReject(validateBookingRequest({
        ...booking,
        contractOption: '1-months',
        contractAccepted: false,
        contractFileBase64: null,
    }));
    await assert.rejects(validateBookingRequest({
        ...booking,
        contractAccepted: false,
        contractFileBase64: null,
    }), /Attach the completed monthly contract/);
    await assert.rejects(validateBookingRequest({ ...booking, fleetSizeTier: '3-5' }), /valid monthly package and vehicle category/);
    await assert.rejects(validateBookingRequest({ ...booking, fleetVehicleCount: 9 }), /valid monthly package and vehicle category/);
});

test('paid booking SMS claims suppress duplicate notifications and permit retry after release', async (t) => {
    const db = installRedisStub(t);
    const first = await claimPaidBookingSms('REF-SMS-1');
    assert.equal(first.status, 'claimed');
    const concurrent = await claimPaidBookingSms('REF-SMS-1');
    assert.equal(concurrent.status, 'in_progress');

    await releasePaidBookingSmsClaim('REF-SMS-1', first.token);
    const retry = await claimPaidBookingSms('REF-SMS-1');
    assert.equal(retry.status, 'claimed');
    await markPaidBookingSmsSent('REF-SMS-1', retry.token, 'sms-message-1');
    const duplicate = await claimPaidBookingSms('REF-SMS-1');
    assert.equal(duplicate.status, 'sent');
    assert.equal(db.values.get('booking:paid-sms:REF-SMS-1').messageId, 'sms-message-1');
});

test('all online monthly package terms validate without requiring a payment', async (t) => {
    const vehicles = ['Sedan / Hatchback', 'SUV / Bakkie', 'Minibus / Van'];
    const packages = [
        { packageId: 'private-standard', clientType: 'private', packageTier: 'standard', terms: ['1-months', '3-months'] },
        { packageId: 'private-premium', clientType: 'private', packageTier: 'premium', terms: ['1-months', '3-months'] },
        { packageId: 'business-standard', clientType: 'business', packageTier: 'standard', terms: ['1-months', '3-months'] },
    ];
    const date = '2026-11-17';
    const slot = slotDateTime(date, '14:30').getTime();
    t.mock.method(Date, 'now', () => slot - 3600000);

    for (const { packageId, clientType, packageTier, terms } of packages) {
        const fleetVehicleCount = packageId === 'business-standard' ? 7 : 1;
        const fleetSizeTier = packageId === 'business-standard' ? '6-8' : undefined;
        for (const vehicleType of vehicles) {
            for (const contractOption of terms) {
                assert.ok(getMonthlyPackageTotalCents(
                    packageId,
                    vehicleType,
                    fleetSizeTier,
                    fleetVehicleCount,
                    contractOption,
                ) > 0, `${packageId} ${vehicleType} ${contractOption} should have a checkout total`);
                const requiresContract = contractOption !== '1-months';
                await assert.doesNotReject(validateBookingRequest({
                    purchaseType: 'monthly',
                    packageId,
                    packageName: packageId,
                    vehicleType,
                    fleetSizeTier,
                    fleetVehicleCount,
                    contractOption,
                    bookingDate: date,
                    bookingTime: '14:30',
                    contractAccepted: requiresContract,
                    contractFileBase64: requiresContract ? 'ZmlsZQ==' : null,
                    customer: {
                        firstName: 'Test',
                        surname: 'Customer',
                        mobile: '0821234567',
                        email: 'test@example.com',
                        registration: 'ABC123',
                        address: 'Test address',
                    },
                    serviceLocation: { latitude: -33.978, longitude: 18.444 },
                    serviceAreaAccepted: true,
                    termsAccepted: true,
                    requestedPaymentMethod: 'online',
                }));
            }
        }
    }
});

test('request and decision emails show server-calculated totals and conditional discounts', async (t) => {
    const date = '2026-11-17';
    const slot = slotDateTime(date, '14:30').getTime();
    t.mock.method(Date, 'now', () => slot - 3600000);
    const base = {
        purchaseType: 'single',
        packageId: 'single-wash',
        packageName: 'Single Wash',
        vehicleType: 'SUV / Bakkie',
        bookingDate: date,
        bookingTime: '14:30',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '0821234567', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        termsAccepted: true,
        requestedPaymentMethod: 'online',
        pricingSummary: { totalAmountCents: 1 },
    };
    const cases = [
        { booking: base, expected: 'R350.00', label: 'Requested total' },
        { booking: { ...base, promoCode: 'TESTPROMO' }, expected: 'R175.00', label: 'Estimated total if promo is valid' },
        { booking: { ...base, purchaseType: 'monthly', packageId: 'private-standard', contractOption: '1-months' }, expected: 'R620.00', label: 'Requested total' },
        { booking: { ...base, purchaseType: 'monthly', packageId: 'private-premium', contractOption: '3-months', contractAccepted: true, contractFileBase64: 'ZmlsZQ==' }, expected: 'R3620.00', label: 'Requested total' },
        { booking: { ...base, purchaseType: 'monthly', packageId: 'business-standard', fleetSizeTier: '6-8', fleetVehicleCount: 7, contractOption: '3-months', contractAccepted: true, contractFileBase64: 'ZmlsZQ==' }, expected: 'R6720.00', label: 'Requested total' },
    ];
    for (const { booking, expected, label } of cases) {
        const validated = await validateBookingRequest(booking);
        const request = { reference: 'TEST123', booking: validated, status: 'pending_approval' };
        for (const html of [
            buildBookingRequestReceivedEmail(request, 'https://example.test/status'),
            buildBookingRequestBusinessEmail(request, 'https://example.test/manager'),
            buildBookingApprovedEmail(request, 'https://example.test/continue'),
            buildBookingDeclinedEmail(request),
        ]) {
            assert.ok(html.includes(label));
            assert.ok(html.includes(expected));
            assert.ok(!html.includes('R0.01'));
            if (booking.promoCode) assert.match(html, /Not yet verified/);
        }
    }

    const coveredRequest = {
        reference: 'TEST123',
        booking: { ...base, bookingType: 'monthly-entitlement', pricingSummary: { totalAmountCents: 0, monthlyCovered: true } },
    };
    assert.match(buildBookingRequestReceivedEmail(coveredRequest, ''), /R0\.00 \(covered by monthly credits\)/);
    assert.match(buildBookingDeclinedEmail(coveredRequest), /R0\.00 \(covered by monthly credits\)/);
    const legacyRequest = { reference: 'OLD123', booking: { ...base, pricingSummary: undefined } };
    assert.match(buildBookingDeclinedEmail(legacyRequest), /Unavailable for this request/);
});

test('confirmation receipts distinguish paid, onsite and monthly-credit totals', () => {
    const receipt = {
        reference: 'TEST123',
        bookingDate: '2026-11-17',
        bookingTime: '14:30',
        packageName: 'Single Wash',
        vehicleType: 'SUV / Bakkie',
        amountZar: 'R175.00',
        originalAmountZar: 'R350.00',
        discountZar: 'R175.00',
        promoApplied: true,
        promoCode: 'TESTPROMO',
    };
    const paid = buildReceiptEmailHtml({ ...receipt, paymentMethod: 'online' });
    assert.match(paid, /Amount paid/);
    assert.match(paid, /R175\.00/);
    assert.match(paid, /R350\.00/);
    const onsite = buildReceiptEmailHtml({ ...receipt, paymentMethod: 'onsite', paymentStatus: 'unpaid' });
    assert.match(onsite, /Amount due on-site/);
    assert.match(onsite, /R175\.00/);
    const onsitePaid = buildReceiptEmailHtml({ ...receipt, paymentMethod: 'onsite', paymentStatus: 'paid' });
    assert.match(onsitePaid, /Amount paid/);
    assert.match(onsitePaid, /R175\.00/);
    const covered = buildReceiptEmailHtml({ ...receipt, amountZar: 'R0.00', paymentMethod: 'monthly-entitlement' });
    assert.match(covered, /Amount due/);
    assert.match(covered, /R0\.00/);
    const monthly = buildReceiptEmailHtml({ ...receipt, monthlyCode: 'CODE123', monthlyPurchaseNeedsReview: true });
    assert.match(monthly, /CODE123/);
    assert.match(monthly, /awaiting manager review/i);
    const reviewWithoutCode = buildReceiptEmailHtml({ ...receipt, monthlyPurchaseNeedsReview: true });
    assert.match(reviewWithoutCode, /awaiting manager review/i);
});

test('on-site payment transitions are retryable and reject cancelled or invalid bookings', async (t) => {
    const db = installRedisStub(t);
    assert.equal(await markOnsiteBookingPaid('missing'), null);
    db.values.set('booking:onsite1', { status: 'confirmed_unpaid', paymentMethod: 'onsite' });
    const first = await markOnsiteBookingPaid('onsite1');
    assert.equal(first.status, 'paid');
    assert.ok(first.paidAt);
    const retry = await markOnsiteBookingPaid('onsite1');
    assert.equal(retry.status, 'paid');
    assert.equal(retry.paidAt, first.paidAt);
    db.values.set('booking:cancelled1', { status: 'cancelled', paymentMethod: 'onsite' });
    assert.equal(await markOnsiteBookingPaid('cancelled1'), null);
    db.values.set('booking:online1', { status: 'confirmed_unpaid', paymentMethod: 'online' });
    assert.equal(await markOnsiteBookingPaid('online1'), null);
});

test('manager activity receives on-site monthly payment status and its script parses', async (t) => {
    const db = installRedisStub(t);
    db.lists.set('booking:requests:index', ['request1']);
    db.values.set('booking:request:request1', {
        id: 'request1', reference: 'REF1', status: 'confirmed',
        booking: { purchaseType: 'monthly', requestedPaymentMethod: 'onsite' },
    });
    db.values.set('booking:REF1', { reference: 'REF1', paymentMethod: 'onsite', status: 'confirmed_unpaid' });
    let request = (await listBookingRequests())[0];
    assert.equal(request.onsitePaymentStatus, 'confirmed_unpaid');
    assert.deepEqual(request.activityPayment, { status: 'unpaid' });
    db.values.set('booking:REF1', { reference: 'REF1', paymentMethod: 'onsite', status: 'paid', amountCents: 37500 });
    request = (await listBookingRequests())[0];
    assert.equal(request.onsitePaymentStatus, 'paid');
    assert.deepEqual(request.activityPayment, { status: 'paid', amountCents: 37500 });

    db.values.set('booking:request:request2', {
        id: 'request2', reference: 'REF2', checkoutId: 'checkout2', status: 'confirmed',
        booking: { purchaseType: 'single', requestedPaymentMethod: 'online' },
    });
    db.lists.set('booking:requests:index', ['request1', 'request2']);
    db.values.set('booking:checkout2', { reference: 'REF2', paymentMethod: 'online', status: 'paid', amountCents: 24500 });
    request = (await listBookingRequests()).find((item) => item.id === 'request2');
    assert.deepEqual(request.activityPayment, { status: 'paid', amountCents: 24500 });

    db.values.set('booking:request:request3', {
        id: 'request3', reference: 'REF3', status: 'confirmed',
        booking: { bookingType: 'monthly-entitlement', requestedPaymentMethod: 'monthly' },
    });
    db.values.set('booking:REF3', { reference: 'REF3', paymentMethod: 'monthly-entitlement', status: 'paid', amountCents: 0 });
    db.lists.set('booking:requests:index', ['request1', 'request2', 'request3']);
    request = (await listBookingRequests()).find((item) => item.id === 'request3');
    assert.deepEqual(request.activityPayment, { status: 'covered' });

    const res = response();
    await promoManagerHandler({ method: 'GET', headers: { accept: 'text/html' } }, res);
    const script = res.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(script);
    assert.doesNotThrow(() => new vm.Script(script[1]));
    assert.match(script[1], /Confirm on-site payment/);
    assert.match(script[1], /Retry paid receipt/);
});

test('manager separates cancelled requests from expired requests', async () => {
    const res = response();
    await promoManagerHandler({ method: 'GET', headers: { accept: 'text/html' } }, res);
    const script = res.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    const start = script.indexOf('function renderExpiredRequests()');
    const end = script.indexOf('function renderNotifications()', start);
    const context = vm.createContext({
        bookingRequests: [
            { id: 'expired', status: 'expired' },
            { id: 'cancelled', status: 'cancelled' },
        ],
        expiredRequestCards: {}, expiredRequestsEmpty: {}, activityCards: {}, activityEmpty: {},
        renderBookingRequestCard: (record) => record.id,
    });
    vm.runInContext(`${script.slice(start, end)}\nrenderExpiredRequests(); renderBookingActivity();`, context);
    assert.equal(context.expiredRequestCards.innerHTML, 'expired');
    assert.equal(context.activityCards.innerHTML, 'cancelled');
});

test('manager booking details show only the requested fields in order', async () => {
    const res = response();
    await promoManagerHandler({ method: 'GET', headers: { accept: 'text/html' } }, res);
    const script = res.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    const start = script.indexOf('function requestDisplayValue(');
    const end = script.indexOf('function renderBookingRequests()', start);
    const context = vm.createContext({
        binIcon: '',
        escapeHtml: (value) => String(value ?? ''),
    });
    vm.runInContext(`${script.slice(start, end)}\nthis.renderCard = renderBookingRequestCard;`, context);

    const html = context.renderCard({
        id: 'request-1',
        reference: 'REF123',
        kind: 'single-wash',
        submittedAt: '2026-11-30T08:00:00.000Z',
        status: 'confirmed',
        publicStatus: 'Confirmed',
        booking: {
            bookingDate: '2026-12-01',
            bookingTime: '14:30',
            purchaseType: 'single',
            requestedPaymentMethod: 'onsite',
            vehicleType: 'SUV / Bakkie',
            packageName: 'Single Wash',
            customer: {
                firstName: 'Eugene',
                surname: 'Gregory',
                address: '37 Adamastor Road',
                mobile: '083 405 0842',
                email: 'eugene@example.com',
                vehicle: 'Renault Kiger',
                registration: 'CAA427677',
                notes: 'Call on arrival',
            },
        },
    });
    const labels = Array.from(html.matchAll(/<dt>(.*?)<\/dt>/g), ([, label]) => label);

    assert.deepEqual(labels, [
        'Customer Name',
        'Customer Surname',
        'Booking date',
        'Booking time',
        'Booking reference',
        'Purchase type',
        'Payment method',
        'Amount paid',
        'Location',
        'Contact mobile',
        'Customer email',
        'Vehicle make and model',
        'Customer Vehicle',
        'Customer registration',
    ]);
    assert.ok(html.includes('<dt>Location</dt><dd>37 Adamastor Road</dd>'));
    assert.ok(html.includes('<dt>Payment method</dt><dd>onsite</dd>'));
    assert.ok(html.includes('<dt>Amount paid</dt><dd>Payment unverified</dd>'));
    assert.ok(html.includes('<dt>Vehicle make and model</dt><dd>Renault Kiger</dd>'));
    assert.ok(html.includes('<dt>Customer Vehicle</dt><dd>SUV / Bakkie</dd>'));
    assert.equal(labels.filter((label) => label === 'Booking reference').length, 1);
});

test('manager labels monthly contracts from recorded terms and never defaults missing terms to one month', async () => {
    const res = response();
    await promoManagerHandler({ method: 'GET', headers: { accept: 'text/html' } }, res);
    const script = res.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    const labelStart = script.indexOf('function purchaseTypeLabel(record)');
    const labelEnd = script.indexOf('function normalizeSearch(', labelStart);
    const context = vm.createContext({
        escapeHtml: (value) => String(value ?? ''),
        requestDisplayValue: (value) => String(value ?? '—'),
        formatZar: (cents) => 'R' + (Number(cents) / 100).toFixed(2),
        whatsAppButton: () => '',
        binIcon: '',
    });
    vm.runInContext(`${script.slice(labelStart, labelEnd)}\nthis.purchaseTypeLabel = purchaseTypeLabel;`, context);
    assert.equal(context.latestContractPaidAmount({ contractAmountPaidCents: 58500 }), 'R585.00');
    assert.equal(
        context.latestContractPaidAmount({ contractAmountPaidCents: null, paymentHistory: [{ amountCents: 32400 }] }),
        'R324.00',
    );
    assert.equal(context.latestContractPaidAmount({ paymentHistory: [{ amountCents: 32400 }] }), 'R324.00');
    assert.equal(context.latestContractPaidAmount({ paymentHistory: [] }), 'Not recorded');
    assert.equal(context.purchaseTypeLabel({ packageId: 'private-standard', contractOption: '1-months' }), 'Private: Standard - 1 month');
    assert.equal(context.purchaseTypeLabel({ packageId: 'private-standard', contractOption: '3-months' }), 'Private: Standard - 3 months');
    assert.equal(context.purchaseTypeLabel({ packageId: 'business-standard', contractOption: '6-months' }), 'Business: Standard - 6 months');
    assert.equal(context.purchaseTypeLabel({ packageId: 'private-standard' }), 'Private: Standard - Contract duration unverified');
    assert.equal(context.purchaseTypeLabel({ packageId: 'business-standard', contractOption: '12-months' }), 'Business: Standard - 12 months');

    const cardStart = script.indexOf('function requestDisplayValue(');
    const cardEnd = script.indexOf('function renderBookingRequests()', cardStart);
    vm.runInContext(`${script.slice(cardStart, cardEnd)}\nthis.renderRequestCard = renderBookingRequestCard;`, context);
    const html = context.renderRequestCard({
        id: 'monthly-request',
        reference: 'REF123',
        status: 'confirmed',
        publicStatus: 'Confirmed',
        booking: {
            purchaseType: 'monthly',
            contractOption: '3-months',
            packageId: 'private-standard',
            customer: { firstName: 'Test', surname: 'Client' },
        },
    });
    assert.match(html, /Private: Standard - 3 months/);
    assert.match(html, /Amount paid: Payment unverified/);
});

test('manager deactivation and permanent deletion require an explicit yes', async () => {
    const res = response();
    await promoManagerHandler({ method: 'GET', headers: { accept: 'text/html' } }, res);
    const script = res.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    function button() {
        const listeners = new Map();
        return {
            disabled: false,
            addEventListener(event, callback) { listeners.set(event, callback); },
            removeEventListener(event) { listeners.delete(event); },
            click() { listeners.get('click')(); },
        };
    }
    const yes = button();
    const no = button();
    const dialog = {
        open: false, addEventListener() {}, removeEventListener() {},
        showModal() { this.open = true; }, close() { this.open = false; },
    };
    const message = {};
    const requests = [];
    const record = { id: 'client', firstName: 'Jean', customerName: 'Jean Smith', active: true };
    const context = vm.createContext({
        confirmDialog: dialog, confirmMessage: message,
        document: { getElementById: (id) => id === 'confirmYes' ? yes : no },
        monthlyEntitlements: [record],
        isArchivedRecord: (client) => Boolean(client.archived) || client.active === false,
        monthlyRequest: async (...args) => { requests.push(args); },
        loadMonthlyEntitlements: async () => {}, setStatus() {}, managerAdminName: () => 'Admin',
    });
    const confirmation = script.slice(script.indexOf('function askYesNo('), script.indexOf('const dismissedStorageKey='));
    const action = script.slice(script.indexOf('async function handleMonthlyCardAction('), script.indexOf("monthlyCards.addEventListener('click',handleMonthlyCardAction)"));
    vm.runInContext(`${confirmation}\n${action}`, context);
    const actionButton = { disabled: false, dataset: { action: 'toggle' }, closest: () => ({ dataset: { id: 'client' } }) };
    const event = { target: { closest: () => actionButton } };
    let pending = context.handleMonthlyCardAction(event);
    assert.equal(dialog.open, true);
    assert.match(message.textContent, /deactivate Jean's account/i);
    assert.match(message.textContent, /removed from the active list/i);
    no.click();
    await pending;
    assert.equal(requests.length, 0);
    pending = context.handleMonthlyCardAction(event);
    yes.click();
    await pending;
    assert.equal(requests[0][0], 'DELETE');
    assert.equal(requests[0][1].id, 'client');
    record.active = false;
    record.archived = true;
    actionButton.dataset.action = 'delete-permanent';
    pending = context.handleMonthlyCardAction(event);
    assert.match(message.textContent, /separate booking, payment and email activity records may remain/i);
    no.click();
    await pending;
    assert.equal(requests.length, 1);
    pending = context.handleMonthlyCardAction(event);
    yes.click();
    await pending;
    assert.equal(requests[1][0], 'POST');
    assert.equal(requests[1][1].action, 'delete-permanently');
    assert.match(script, /data-action="delete-permanent"/);
});

test('live promo verification checks availability without reserving or redeeming codes', async (t) => {
    const records = new Map([
        ['promo:shared:active-batch', { pairs: [{ promoCode: 'SAVE50' }] }],
    ]);
    let attempts = 0;
    t.mock.method(redis, 'get', async (key) => records.get(key) || null);
    t.mock.method(redis, 'eval', async () => ++attempts);
    const verify = async (promoCode) => {
        const res = response();
        await promoValidationHandler({ method: 'POST', headers: {}, body: { promoCode }, socket: { remoteAddress: 'test-ip' } }, res);
        return res;
    };
    const digest = crypto.createHash('sha256').update('SAVE50').digest('hex');
    let result = await verify(' save50 ');
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.body, { valid: true, discountPercent: 50 });
    assert.equal(records.size, 1);
    result = await verify('WRONG');
    assert.match(result.body.message, /not valid/);
    records.set(`promo:shared:used:${digest}`, { usedAt: '2026-01-01' });
    result = await verify('SAVE50');
    assert.match(result.body.message, /already been redeemed/);
    records.delete(`promo:shared:used:${digest}`);
    records.set(`promo:shared:reservation:${digest}`, 'other-checkout');
    result = await verify('SAVE50');
    assert.match(result.body.message, /currently being used/);
    records.delete(`promo:shared:reservation:${digest}`);
    records.set(`promo:monthly:code:${digest}`, 'monthly-id');
    records.set('promo:monthly:entitlement:monthly-id', { active: true, currentCodeDigest: digest });
    result = await verify('SAVE50');
    assert.match(result.body.message, /Monthly Users/);
    attempts = 60;
    result = await verify('SAVE50');
    assert.equal(result.statusCode, 429);
    t.mock.method(console, 'error', () => {});
    redis.eval.mock.mockImplementation(async () => { throw new Error('Storage unavailable'); });
    result = await verify('SAVE50');
    assert.equal(result.statusCode, 503);
    assert.match(result.body.message, /temporarily unavailable/);
});

test('weekday and Saturday booking slots are accepted, while Sunday and mismatched times are rejected', async (t) => {
    assert.deepEqual(getBookingTimesForDate('2026-11-10'), ['09:30', '12:00', '14:30', '16:00', '18:30']);
    assert.deepEqual(getBookingTimesForDate('2026-11-14'), ['09:00', '11:30', '13:30']);
    assert.deepEqual(getBookingTimesForDate('2026-11-15'), []);
    assert.equal(isBookableBookingTime('2026-11-14', '09:00'), true);
    assert.equal(isBookableBookingTime('2026-11-14', '09:30'), false);

    const saturdaySlot = slotDateTime('2026-11-14', '09:00').getTime();
    t.mock.method(Date, 'now', () => saturdaySlot - 3600000);
    const booking = {
        purchaseType: 'single',
        vehicleType: 'Sedan / Hatchback',
        bookingDate: '2026-11-14',
        bookingTime: '09:00',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '123', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        serviceLocation: { latitude: -33.978, longitude: 18.444 },
        serviceAreaAccepted: true,
        termsAccepted: true,
        requestedPaymentMethod: 'online',
    };

    await assert.doesNotReject(validateBookingRequest(booking));
    await assert.rejects(validateBookingRequest({ ...booking, bookingTime: '09:30' }), /valid booking date and time/);
    await assert.rejects(validateBookingRequest({ ...booking, bookingDate: '2026-11-15' }), /valid booking date and time/);
});

test('existing held weekday appointments remain valid at their original time', async (t) => {
    installRedisStub(t);
    const date = '2026-12-09';
    const time = '12:00';
    const slot = slotDateTime(date, time).getTime();
    t.mock.method(Date, 'now', () => slot - 2 * 3600000);
    await reserveBookingSlot(date, time, 'EXISTING123');
    const booking = {
        purchaseType: 'single',
        vehicleType: 'Sedan / Hatchback',
        bookingDate: date,
        bookingTime: time,
        customer: { firstName: 'Test', surname: 'Customer', mobile: '123', email: 'test@example.com', registration: 'ABC123', address: 'Test address' },
        termsAccepted: true,
        requestedPaymentMethod: 'onsite',
    };

    await assert.doesNotReject(validateBookingRequest(booking, { existingSlotReference: 'EXISTING123' }));
    await assert.rejects(validateBookingRequest(booking), /valid booking date and time/);
});

test('booking requests accept manual and distant addresses without coverage confirmation', async (t) => {
    const slot = slotDateTime('2026-11-10', '14:30').getTime();
    t.mock.method(Date, 'now', () => slot - 3600000);
    const booking = {
        purchaseType: 'single', vehicleType: 'Sedan / Hatchback', bookingDate: '2026-11-10', bookingTime: '14:30',
        customer: { firstName: 'Test', surname: 'Customer', mobile: '123', email: 'test@example.com', registration: 'ABC123', address: 'A manually entered address' },
        termsAccepted: true, requestedPaymentMethod: 'online',
    };
    await assert.doesNotReject(validateBookingRequest(booking));
    await assert.doesNotReject(validateBookingRequest({ ...booking, serviceLocation: { latitude: -26.2, longitude: 28.0 } }));
    await assert.rejects(validateBookingRequest({ ...booking, customer: { ...booking.customer, address: '   ' } }), /service address/);
    await assert.rejects(validateBookingRequest({ ...booking, termsAccepted: false }), /booking terms/);
});

test('customer booking SMS targets the supplied mobile and includes request tracking details', async (t) => {
    const envKeys = ['SMSMESSENGER_EMAIL', 'SMSMESSENGER_API_KEY'];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    t.after(() => envKeys.forEach((key) => {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
    }));
    process.env.SMSMESSENGER_EMAIL = 'sms-test@example.com';
    process.env.SMSMESSENGER_API_KEY = 'test-token';

    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push({ url, options });
        return new Response(JSON.stringify({ messageId: 'test-message' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    });

    const request = {
        reference: 'REQ123',
        booking: {
            bookingDate: '2026-11-20',
            bookingTime: '10:30',
            customer: { firstName: 'Test', mobile: '082 123 4567' },
        },
    };
    const statusUrl = 'https://example.com/booking-request?token=private-test-token';
    assert.equal(isSmsConfigured(), true);
    assert.match(buildCustomerBookingRequestSmsText(request, statusUrl), /REQ123/);
    assert.match(buildCustomerBookingRequestSmsText(request, statusUrl), new RegExp(statusUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const result = await sendCustomerBookingRequestSms(request, statusUrl);

    assert.equal(result.sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.headers.email, 'sms-test@example.com');
    assert.equal(JSON.parse(calls[0].options.body).recipientNumber, '27821234567');
    assert.match(JSON.parse(calls[0].options.body).message, /Your request is pending review/);

});

test('business booking enquiry SMS contains the requested details in one GSM-safe segment', async (t) => {
    const request = {
        reference: 'REQ123',
        booking: {
            bookingDate: '2026-11-20',
            bookingTime: '14:30',
            customer: {
                firstName: 'Jane',
                surname: 'Doe',
                address: '12 Main Road, Cape Town',
            },
        },
    };
    assert.equal(buildBookingRequestSmsText(request), [
        'A10tion To Detail: Booking Request',
        'Customer: Jane Doe',
        'Date/Time: 20.11.2026 at 14:30',
        'Address: 12 Main Road, Cape Town',
    ].join('\n'));

    const longRequest = {
        ...request,
        booking: {
            ...request.booking,
            customer: { firstName: 'É'.repeat(100), surname: 'Doe', address: 'Long [road] '.repeat(30) },
        },
    };
    const message = buildBookingRequestSmsText(longRequest);
    assert.ok(message.length <= 160);
    assert.match(message, /Customer: E+\.\.\.\nDate\/Time: 20\.11\.2026 at 14:30\nAddress: Long road/);
    assert.match(message, /\.\.\.$/);
    assert.doesNotMatch(message, /[^A-Za-z0-9 @._,+()'/:;\-\n]/);
    assert.throws(() => buildBookingRequestSmsText({ booking: { bookingDate: 'invalid' } }), /date and time/);

    const keys = ['SMSMESSENGER_EMAIL', 'SMSMESSENGER_API_KEY', 'BUSINESS_SMS'];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    t.after(() => keys.forEach((key) => {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
    }));
    process.env.SMSMESSENGER_EMAIL = 'sms-test@example.com';
    process.env.SMSMESSENGER_API_KEY = 'test-token';
    process.env.BUSINESS_SMS = '0831234567';
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        calls.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ messageId: 'message-123' }), { status: 200 });
    });
    assert.equal((await sendBookingRequestSms(request)).sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].recipientNumber, '27831234567');
    assert.equal(calls[0].message, buildBookingRequestSmsText(request));
});

test('cancelled checkout releases the slot and appears in manager records, including on retry', async (t) => {
    const db = installRedisStub(t);
    seedBooking(db);
    assert.equal(await reserveBookingSlot('2026-11-10', '15:30', 'REF1'), true);
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), { '2026-11-10': ['15:30'] });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = response();
        await cancelHandler({ method: 'POST', headers: {}, body: { cancellationToken: 'token1' } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.cancelled, true);
    }
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
    const requests = await listBookingRequests();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].status, 'cancelled');
    assert.equal(requests[0].publicStatus, 'Expired or Cancelled');
});

test('cancellation never releases a different owner or a paid booking', async (t) => {
    const db = installRedisStub(t);
    seedBooking(db);
    await reserveBookingSlot('2026-11-10', '15:30', 'REF2');
    const res = response();
    await cancelHandler({ method: 'POST', headers: {}, body: { cancellationToken: 'token1' } }, res);
    assert.equal(res.body.cancelled, true);
    assert.equal(db.values.get('booking-slot:2026-11-10:15:30'), 'REF2');
    seedBooking(db, 'paid');
    const paidRes = response();
    await cancelHandler({ method: 'POST', headers: {}, body: { cancellationToken: 'token1' } }, paidRes);
    assert.equal(paidRes.body.cancelled, false);
    assert.equal(db.values.get('booking-slot:2026-11-10:15:30'), 'REF2');
});

test('manager can cancel a pending request and release its slot', async (t) => {
    const db = installRedisStub(t);
    seedBooking(db);
    const request = db.values.get('booking:request:req1');
    request.status = 'pending_approval';
    await reserveBookingSlot('2026-11-10', '15:30', 'REF1');
    await cancelBookedSlotRecords(request);
    assert.equal(db.values.get('booking:request:req1').status, 'cancelled');
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
});

test('calendar cancels booked legacy times only after the customer email succeeds', async (t) => {
    const db = installRedisStub(t);
    const keys = ['CALENDAR_API_KEY', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL'];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    t.after(() => keys.forEach((key) => {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
    }));
    process.env.CALENDAR_API_KEY = 'calendar-test-key';
    process.env.RESEND_API_KEY = 'resend-test-key';
    process.env.RESEND_FROM_EMAIL = 'Test <test@example.com>';
    const date = '2026-11-13';
    const times = ['08:00', '13:00', '09:30'];
    const ids = [];
    for (const [index, time] of times.entries()) {
        const id = `request-${index}`;
        const reference = `REF${index}`;
        ids.push(id);
        db.values.set(`booking:request:${id}`, {
            id, reference, status: 'confirmed',
            booking: { bookingDate: date, bookingTime: time, customer: { firstName: 'Test', email: 'customer@example.com' } },
        });
        await reserveBookingSlot(date, time, reference);
    }
    db.lists.set('booking:requests:index', ids);
    let emailFails = false;
    const emails = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        emails.push(JSON.parse(options.body));
        return new Response(JSON.stringify(emailFails ? { message: 'Rejected' } : { id: 'email-1' }), {
            status: emailFails ? 400 : 200,
        });
    });
    async function cancel(bookingDate, time, key = 'calendar-test-key') {
        const res = response();
        await calendarHandler({
            method: 'POST', headers: { 'x-calendar-key': key },
            body: { date: bookingDate, time, reason: 'Test cancellation' },
        }, res);
        return res;
    }

    assert.equal((await cancel(date, '08:00', 'wrong-key')).statusCode, 401);
    for (const [badDate, badTime] of [['2026-02-30', '08:00'], [date, '24:00'], [date, '13:60'], [date, '8:00']]) {
        assert.equal((await cancel(badDate, badTime)).statusCode, 400);
    }
    assert.equal((await cancel(date, '16:45')).statusCode, 404);
    assert.equal(emails.length, 0);

    emailFails = true;
    assert.equal((await cancel(date, '08:00')).statusCode, 502);
    assert.equal(db.values.get(`booking-slot:${date}:08:00`), 'REF0');
    assert.equal(db.values.get('booking:request:request-0').status, 'confirmed');
    emailFails = false;
    for (const [index, time] of times.entries()) {
        const result = await cancel(date, time);
        assert.equal(result.statusCode, 200);
        assert.equal(result.body.emailSent, true);
        assert.equal(db.values.has(`booking-slot:${date}:${time}`), false);
        assert.equal(db.values.get(`booking:request:request-${index}`).status, 'cancelled');
    }
    assert.deepEqual(emails.at(-1).to, ['customer@example.com']);
    assert.deepEqual(await getBookedSlotsInRange(date, date), {});
});

test('failed payment webhook cancels the pending booking and manager record', async (t) => {
    const db = installRedisStub(t);
    seedBooking(db);
    await reserveBookingSlot('2026-11-10', '15:30', 'REF1');
    const secret = Buffer.from('test-webhook-secret').toString('base64');
    const previousSecret = process.env.YOCO_WEBHOOK_SECRET;
    process.env.YOCO_WEBHOOK_SECRET = `whsec_${secret}`;
    t.after(() => {
        if (previousSecret === undefined) delete process.env.YOCO_WEBHOOK_SECRET;
        else process.env.YOCO_WEBHOOK_SECRET = previousSecret;
    });
    const body = JSON.stringify({ type: 'payment.failed', payload: { metadata: { checkoutId: 'checkout1' } } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(`event1.${timestamp}.${body}`).digest('base64');
    const req = Readable.from([Buffer.from(body)]);
    req.method = 'POST';
    req.headers = { 'webhook-id': 'event1', 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` };
    const res = response();
    await webhookHandler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(db.values.get('booking:checkout1').status, 'cancelled');
    assert.equal(db.values.get('booking:request:req1').status, 'cancelled');
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
});

test('failed webhook can match the slot owner when checkout ID is absent', async (t) => {
    const db = installRedisStub(t);
    seedBooking(db);
    db.values.get('booking:request:req1').checkoutId = 'checkout1';
    await reserveBookingSlot('2026-11-10', '15:30', 'REF1');
    const previousSecret = process.env.YOCO_WEBHOOK_SECRET;
    const secret = Buffer.from('test-webhook-secret').toString('base64');
    process.env.YOCO_WEBHOOK_SECRET = `whsec_${secret}`;
    t.after(() => {
        if (previousSecret === undefined) delete process.env.YOCO_WEBHOOK_SECRET;
        else process.env.YOCO_WEBHOOK_SECRET = previousSecret;
    });
    const body = JSON.stringify({ type: 'payment.failed', payload: { metadata: {
        reference: 'REF1', bookingDate: '2026-11-10', bookingTime: '15:30',
    } } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(`event2.${timestamp}.${body}`).digest('base64');
    const req = Readable.from([Buffer.from(body)]);
    req.method = 'POST';
    req.headers = { 'webhook-id': 'event2', 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` };
    const res = response();
    await webhookHandler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(db.values.get('booking:checkout1').status, 'cancelled');
    assert.equal(db.values.get('booking:request:req1').status, 'cancelled');
    assert.deepEqual(await getBookedSlotsInRange('2026-11-10', '2026-11-10'), {});
});
