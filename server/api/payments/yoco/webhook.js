import crypto from 'node:crypto';
import '../../_lib/load-env.js';
import { applyCors } from '../../_lib/cors.js';
import { sendReceiptEmail } from '../../_lib/email.js';
import {
    getBooking,
    getVehiclePromo,
    hasProcessedWebhook,
    markBookingConfirmed,
    markSharedPromoCodeUsed,
    markVehiclePromoUsed,
    markWebhookProcessed,
    cancelPendingBookingById,
    claimPaidBookingSms,
    markPaidBookingSmsSent,
    releasePaidBookingSmsClaim,
} from '../../_lib/store.js';
import { finishPendingBookingCancellation } from '../../_lib/booking-cancellation.js';
import { provisionMonthlyEntitlementFromPaidPurchase } from '../../_lib/monthly-promos.js';
import { sendBusinessPaidBookingSms } from '../../_lib/sms.js';
import {
    findBookingRequestBySlot,
    markBookingRequestConfirmed,
} from '../../_lib/booking-approval.js';

// Do not pre-parse the body — signature verification requires the
// exact raw bytes that Yoco signed.
export const config = { api: { bodyParser: false } };

function readRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

/** Verifies the Yoco Standard Webhooks signature. Returns true only if authentic and fresh. */
function verifySignature({ webhookId, timestamp, rawBody, signatureHeader, secret }) {
    if (!webhookId || !timestamp || !signatureHeader || !secret) return false;

    const timestampSeconds = Number(timestamp);
    if (!Number.isFinite(timestampSeconds) || Math.abs(Date.now() / 1000 - timestampSeconds) > 180) {
        return false; // reject stale/replayed events (>3 minutes old)
    }

    const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const signedContent = `${webhookId}.${timestamp}.${rawBody.toString('utf8')}`;
    const expectedSignature = crypto.createHmac('sha256', secretBytes).update(signedContent).digest('base64');
    const expectedBuffer = Buffer.from(expectedSignature);

    return signatureHeader
        .split(' ')
        .map((entry) => entry.split(',')[1])
        .filter(Boolean)
        .some((candidate) => {
            const candidateBuffer = Buffer.from(candidate);
            return candidateBuffer.length === expectedBuffer.length
                && crypto.timingSafeEqual(candidateBuffer, expectedBuffer);
        });
}

// POST /api/payments/yoco/webhook
export default async function handler(req, res) {
    if (applyCors(req, res)) return;
    if (req.method !== 'POST') {
        res.status(405).send('method not allowed');
        return;
    }

    const rawBody = await readRawBody(req);
    const webhookId = req.headers['webhook-id'];
    const timestamp = req.headers['webhook-timestamp'];
    const signatureHeader = req.headers['webhook-signature'];
    const secret = process.env.YOCO_WEBHOOK_SECRET;

    const verified = verifySignature({ webhookId, timestamp, rawBody, signatureHeader, secret });
    if (!verified) {
        res.status(403).send('invalid signature');
        return;
    }

    if (await hasProcessedWebhook(webhookId)) {
        res.status(200).send('already processed');
        return;
    }

    let event;
    try {
        event = JSON.parse(rawBody.toString('utf8'));
    } catch {
        await markWebhookProcessed(webhookId);
        res.status(400).send('bad payload');
        return;
    }

    const checkoutId = event.payload?.metadata?.checkoutId;
    let pending = checkoutId ? await getBooking(checkoutId) : null;
    const meta = event.payload?.metadata || pending || {};

    if (event.type === 'payment.failed') {
        let failedCheckoutId = checkoutId;
        if (!failedCheckoutId && meta.bookingDate && meta.bookingTime && meta.reference) {
            const { owner, request } = await findBookingRequestBySlot(meta.bookingDate, meta.bookingTime);
            if (owner === meta.reference) failedCheckoutId = request?.checkoutId;
        }
        if (failedCheckoutId) {
            await finishPendingBookingCancellation(await cancelPendingBookingById(failedCheckoutId));
        } else {
            console.error('[failed payment could not be matched to a checkout]', webhookId);
        }
        await markWebhookProcessed(webhookId);
        res.status(200).send('ignored');
        return;
    }
    if (event.type !== 'payment.succeeded') {
        await markWebhookProcessed(webhookId);
        res.status(200).send('ignored');
        return;
    }

    const payment = event.payload;
    if (
        !pending
        || payment?.type !== 'payment'
        || payment?.status !== 'succeeded'
        || payment?.currency !== 'ZAR'
        || Number(payment?.amount) !== Number(pending.amountCents)
    ) {
        console.error('[payment confirmation rejected]', {
            checkoutId,
            pendingFound: Boolean(pending),
            paymentType: payment?.type,
            paymentStatus: payment?.status,
            currency: payment?.currency,
            amount: payment?.amount,
        });
        await markWebhookProcessed(webhookId);
        res.status(200).send('ignored');
        return;
    }

    const confirmedBooking = checkoutId ? await markBookingConfirmed(checkoutId) : null;
    if (checkoutId && !confirmedBooking) pending = await getBooking(checkoutId);
    if (checkoutId && !confirmedBooking && pending?.status !== 'paid') {
        console.error('[payment received for an unconfirmed booking; manual review required]', checkoutId, pending?.status);
        await markWebhookProcessed(webhookId);
        res.status(200).send('manual review required');
        return;
    }
    const paidBooking = confirmedBooking || pending;
    // Redeem only after the pending booking has actually been confirmed.
    const promo = meta.promoCode || paidBooking?.appliedPromo;
    const promoCodeType = meta.promoCodeType || paidBooking?.appliedPromoType;
    if (promo && promoCodeType === 'shared-code') {
        const reservationId = meta.promoReservationId || paidBooking?.promoReservationId;
        if (reservationId) await markSharedPromoCodeUsed(promo, reservationId);
    } else if (promo && await getVehiclePromo(promo)) {
        await markVehiclePromoUsed(promo);
    }
    await markBookingRequestConfirmed(meta.reference || paidBooking?.reference || '');
    let monthlyProvisioning = null;
    if (pending?.purchaseType === 'monthly') {
        monthlyProvisioning = await provisionMonthlyEntitlementFromPaidPurchase({ ...paidBooking, checkoutId });
        if (monthlyProvisioning.status === 'needs_manager') {
            console.error('[monthly purchase requires manager action]', pending.reference, monthlyProvisioning.existingEntitlementId || '');
        }
    }

    const amountCents = pending?.amountCents || event.payload?.amount || 0;
    const discountCents = Number(meta.discountCents || pending?.discountCents || 0);
    const originalAmountCents = Number(meta.originalAmountCents || pending?.originalAmountCents || amountCents + discountCents);
    const formatZar = (cents) => `R${(cents / 100).toFixed(2)}`;
    const receipt = {
        reference: meta.reference || pending?.reference || (checkoutId || event.id),
        bookingDate: meta.bookingDate || pending?.bookingDate,
        bookingTime: meta.bookingTime || pending?.bookingTime,
        packageName: meta.packageName || pending?.packageName,
        vehicleType: meta.vehicleType || pending?.vehicleType,
        registration: meta.registration || pending?.customer?.registration,
        customerName: meta.customerName || `${pending?.customer?.firstName || ''} ${pending?.customer?.surname || ''}`.trim(),
        customerEmail: meta.customerEmail || pending?.customer?.email,
        customerMobile: meta.customerMobile || pending?.customer?.mobile,
        address: pending?.customer?.address,
        monthlyCode: monthlyProvisioning?.monthlyCode || '',
        monthlyPurchaseNeedsReview: monthlyProvisioning?.status === 'needs_manager',
        receiptIdempotencyKey: monthlyProvisioning
            ? `monthly-paid-receipt-${paidBooking.reference}`
            : `online-paid-receipt-${paidBooking.reference}`,
        originalAmountZar: formatZar(originalAmountCents),
        discountZar: discountCents > 0 ? formatZar(discountCents) : null,
        amountZar: formatZar(amountCents),
        promoCode: promo || null,
        promoApplied: Boolean(promo && discountCents > 0),
        paymentMethod: 'online',
        yocoRef: checkoutId || event.id,
    };

    let monthlyReceiptFailed = false;
    try {
        const result = await sendReceiptEmail(receipt);
        if (monthlyProvisioning && result?.skipped) throw new Error('Monthly purchase receipt email is not configured.');
    } catch (err) {
        console.error('[receipt email failed]', receipt.reference, err);
        monthlyReceiptFailed = Boolean(monthlyProvisioning);
    }

    const smsClaim = await claimPaidBookingSms(paidBooking.reference);
    if (smsClaim.status === 'in_progress') {
        res.status(503).send('business payment SMS is already being processed');
        return;
    }
    if (smsClaim.status === 'claimed') {
        try {
            const result = await sendBusinessPaidBookingSms(paidBooking);
            if (result.skipped) throw new Error('Business paid-booking SMS is not configured.');
            await markPaidBookingSmsSent(paidBooking.reference, smsClaim.token, result.messageId);
        } catch (error) {
            await releasePaidBookingSmsClaim(paidBooking.reference, smsClaim.token);
            console.error('[business paid-booking SMS failed]', paidBooking.reference, error);
            res.status(503).send('business payment SMS failed');
            return;
        }
    }

    if (monthlyReceiptFailed) {
        res.status(503).send('monthly receipt email failed');
        return;
    }

    // Keep the slot durably blocked (booking stays, just flipped to "paid").
    await markWebhookProcessed(webhookId);
    res.status(200).send('ok');
}
