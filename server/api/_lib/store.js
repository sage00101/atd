// Persistent storage backed by Upstash Redis.
import crypto from 'node:crypto';
import { redis } from './redis.js';
import { generateReferenceNumber } from './reference.js';
import { businessFleetRates, getBusinessFleetRateCents, getBusinessFleetTierForCount } from '../../../shared/business-pricing.js';
import { BOOKING_SLOT_TIMES } from '../../../shared/booking-schedule.js';
import { getOnlineMonthlyContractMonths } from '../../../shared/monthly-contract.js';

export const PENDING_BOOKING_TTL_SECONDS = 60 * 60 * 24 * 5; // 5 days — abandoned checkout records expire
const CONFIRMED_BOOKING_TTL_SECONDS = 60 * 60 * 24 * 365; // 1 year — keep the slot blocked long-term
const DATE_INDEX_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days — bookings are never made further out than this
const WEBHOOK_DEDUPE_TTL_SECONDS = 60 * 60 * 24 * 3; // 3 days — longer than Yoco's retry window
const PAID_BOOKING_SMS_TTL_SECONDS = 60 * 60 * 24 * 365;
const PAID_BOOKING_SMS_CLAIM_TTL_SECONDS = 60 * 5;
const PROMO_BATCH_KEY = 'promo:shared:active-batch';
const PROMO_RESERVATION_TTL_SECONDS = 60 * 60;
const REFERENCE_TTL_SECONDS = 60 * 60 * 24 * 365; // 1 year — matches confirmed-booking retention
const CALENDAR_BLOCK_INDEX_TTL_SECONDS = 60 * 60 * 24 * 365 * 5; // 5 years — manual blocks persist until cleared

export { BOOKING_SLOT_TIMES };

const referenceKey = (reference) => `booking-ref:${reference}`;
const cancellationTokenKey = (token) => `booking-cancel-token:${token}`;
const calendarDateIndexKey = (date) => `calendar-blocks:${date}`;
const calendarSlotKey = (date, time) => `calendar-slot:${date}:${time}`;
const MARK_BOOKING_CONFIRMED_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'NOT_FOUND'} end
local booking = cjson.decode(raw)
if booking.status == 'paid' then return {'DUPLICATE'} end
if booking.status ~= 'pending' then return {booking.status} end
if ARGV[3] ~= '' and ARGV[4] ~= '' then
  local owner = redis.call('GET', KEYS[2])
  if owner and owner ~= booking.reference then return {'SLOT_TAKEN'} end
  redis.call('SET', KEYS[2], booking.reference, 'EX', ARGV[2])
  redis.call('SADD', KEYS[3], booking.bookingTime)
  redis.call('EXPIRE', KEYS[3], ARGV[5])
end
booking.status = 'paid'
booking.confirmedAt = ARGV[1]
booking.paidAt = ARGV[1]
redis.call('SET', KEYS[1], cjson.encode(booking), 'EX', ARGV[2])
if booking.cancellationToken and booking.cancellationToken ~= '' then
  redis.call('EXPIRE', KEYS[4], ARGV[2])
end
return {'OK', cjson.encode(booking)}
`;
const MARK_ONSITE_BOOKING_PAID_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'NOT_FOUND'} end
local booking = cjson.decode(raw)
if booking.paymentMethod ~= 'onsite' then return {'NOT_FOUND'} end
if booking.status == 'paid' then return {'OK', raw} end
if booking.status ~= 'confirmed_unpaid' then return {'INVALID_STATUS'} end
booking.status = 'paid'
booking.paidAt = ARGV[1]
local encoded = cjson.encode(booking)
redis.call('SET', KEYS[1], encoded, 'EX', ARGV[2])
if KEYS[2] ~= '' then redis.call('EXPIRE', KEYS[2], ARGV[2]) end
return {'OK', encoded}
`;
const CANCEL_PENDING_BOOKING_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'NOT_FOUND'} end
local booking = cjson.decode(raw)
if booking.status ~= 'pending' then return {booking.status, cjson.encode(booking)} end
booking.status = 'cancelled'
booking.cancelledAt = ARGV[1]
redis.call('SET', KEYS[1], cjson.encode(booking), 'EX', ARGV[2])
if redis.call('GET', KEYS[2]) == ARGV[3] then
  redis.call('DEL', KEYS[2])
  redis.call('SREM', KEYS[3], ARGV[4])
end
return {'CANCELLED', cjson.encode(booking)}
`;
const RELEASE_BOOKING_SLOT_IF_OWNED_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[2])
return 1
`;
const RESERVE_BOOKING_SLOT_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1
`;
const REMOVE_STALE_SLOT_INDEX_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
return redis.call('SREM', KEYS[2], ARGV[1])
`;
const COMPLETE_PAID_BOOKING_SMS_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local claim = cjson.decode(raw)
if claim.status ~= 'sending' or claim.token ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;
const RELEASE_PAID_BOOKING_SMS_CLAIM_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local claim = cjson.decode(raw)
if claim.status ~= 'sending' or claim.token ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;

/** Generates a reference number and atomically claims it, retrying on the astronomically rare collision. */
export async function claimUniqueReferenceNumber() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = generateReferenceNumber();
        const claimed = await redis.set(referenceKey(candidate), 1, { nx: true, ex: REFERENCE_TTL_SECONDS });
        if (claimed === 'OK') return candidate;
    }
    throw new Error('Could not generate a unique booking reference. Please try again.');
}

export const SINGLE_WASH_CENTS = {
    'Sedan / Hatchback': 25000,
    'SUV / Bakkie': 35000,
    'Minibus / Van': 45000,
};

// Mirrors the monthly rate cards in src/data/pricing.js — first-installment amount charged at booking.
export const MONTHLY_PACKAGE_CENTS = {
    'private-standard': {
        'Sedan / Hatchback': 42000,
        'SUV / Bakkie': 62000,
        'Minibus / Van': 82000,
    },
    'private-premium': {
        'Sedan / Hatchback': 84000,
        'SUV / Bakkie': 124000,
        'Minibus / Van': 164000,
    },
    'business-standard': {
        ...Object.fromEntries(businessFleetRates.map(({ tier, prices }) => [tier, prices])),
    },
};

const MONTHLY_PACKAGE_THREE_MONTH_TOTAL_CENTS = {
    'private-standard': {
        'Sedan / Hatchback': 116000,
        'SUV / Bakkie': 176000,
        'Minibus / Van': 236000,
    },
    'private-premium': {
        'Sedan / Hatchback': 242000,
        'SUV / Bakkie': 362000,
        'Minibus / Van': 482000,
    },
};

export function getMonthlyPackagePriceCents(packageId, vehicleType, fleetSizeTier, fleetVehicleCount) {
    const packageRates = MONTHLY_PACKAGE_CENTS[packageId];
    if (packageId === 'business-standard') {
        const derivedTier = getBusinessFleetTierForCount(fleetVehicleCount);
        if (!derivedTier || derivedTier !== fleetSizeTier) return undefined;
        return getBusinessFleetRateCents(derivedTier, vehicleType);
    }
    return packageRates?.[vehicleType];
}

export function getMonthlyPackageTotalCents(packageId, vehicleType, fleetSizeTier, fleetVehicleCount, contractOption) {
    const contractMonths = getOnlineMonthlyContractMonths(contractOption, packageId);
    if (!contractMonths) return undefined;
    const pricePerVehicle = getMonthlyPackagePriceCents(packageId, vehicleType, fleetSizeTier, fleetVehicleCount);
    if (!pricePerVehicle) return undefined;
    const vehicleCount = packageId === 'business-standard' ? fleetVehicleCount : 1;
    const contractTotal = contractMonths === 3 && packageId !== 'business-standard'
        ? MONTHLY_PACKAGE_THREE_MONTH_TOTAL_CENTS[packageId]?.[vehicleType]
        : pricePerVehicle * contractMonths;
    const total = contractTotal * vehicleCount;
    return Number.isSafeInteger(total) ? total : undefined;
}

export const PROMO_DISCOUNT_RATE = 0.5; // 50%

export function normaliseReg(value) {
    return String(value || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

export function looksLikeVehicleRegistration(value) {
    const cleaned = normaliseReg(value);
    if (cleaned.length < 5 || cleaned.length > 12) return false;
    if (!/^[A-Z0-9]+$/.test(cleaned)) return false;
    if (!/[A-Z]/.test(cleaned) || !/[0-9]/.test(cleaned)) return false;
    return true;
}

export function normaliseEmail(value) {
    return String(value || '').trim().toLowerCase();
}

export function looksLikeEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normaliseEmail(value));
}

// ---------------------------------------------------------------------------
// Single-wash promo eligibility — the customer's own vehicle registration
// number doubles as their promo code, so there's no separate code to
// generate, deliver, or lose. One-time use per vehicle, forever.
// ---------------------------------------------------------------------------

const vehiclePromoKey = (reg) => `promo:vehicle:${reg}`;

export async function getVehiclePromo(vehicleRegistration) {
    return redis.get(vehiclePromoKey(normaliseReg(vehicleRegistration)));
}

/** Call after approving a vehicle for the promo (admin action via /api/promos/issue). */
export async function approveVehicleForPromo({ vehicleRegistration, email }) {
    if (!looksLikeVehicleRegistration(vehicleRegistration)) {
        throw new Error('Invalid vehicle registration format.');
    }
    const reg = normaliseReg(vehicleRegistration);
    const record = {
        vehicleRegistration: reg,
        email: email ? normaliseEmail(email) : null,
        usedAt: null,
        approvedAt: new Date().toISOString(),
    };

    // Atomic "claim" — only succeeds if this vehicle hasn't been approved before,
    // preventing a race between two simultaneous approval calls for the same reg.
    const claimed = await redis.set(vehiclePromoKey(reg), record, { nx: true });
    if (!claimed) {
        throw new Error('This vehicle registration has already been approved for the promo and cannot be registered again.');
    }
    return record;
}

/** Marks a vehicle's promo as redeemed, so it can never be discounted again. */
export async function markVehiclePromoUsed(vehicleRegistration) {
    const reg = normaliseReg(vehicleRegistration);
    const record = await redis.get(vehiclePromoKey(reg));
    if (!record || record.usedAt) return record;

    record.usedAt = new Date().toISOString();
    await redis.set(vehiclePromoKey(reg), record);
    return record;
}

// ---------------------------------------------------------------------------
// Admin-managed password/code batches and one-time shared code redemption
// ---------------------------------------------------------------------------

const promoCodeDigest = (code) => crypto.createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex');
const promoUsedKey = (code) => `promo:shared:used:${promoCodeDigest(code)}`;
const promoReservationKey = (code) => `promo:shared:reservation:${promoCodeDigest(code)}`;

export async function getSharedPromoBatch() {
    return redis.get(PROMO_BATCH_KEY);
}

export async function getSharedPromoBatchForAdmin() {
    const batch = await getSharedPromoBatch();
    if (!batch) return { batchId: null, updatedAt: null, pairs: [] };

    const pairs = await Promise.all(batch.pairs.map(async (pair) => {
        const usedRecord = await redis.get(promoUsedKey(pair.promoCode));
        return { ...pair, used: Boolean(usedRecord), usedAt: usedRecord?.usedAt || null };
    }));
    return { ...batch, pairs };
}

export async function saveSharedPromoBatch(inputPairs) {
    if (!Array.isArray(inputPairs) || inputPairs.length < 1 || inputPairs.length > 50) {
        throw new Error('A batch must contain between 1 and 50 password/code pairs.');
    }

    const passwords = new Set();
    const pairs = inputPairs.map((pair, index) => {
        const password = String(pair?.password || '').trim();
        const promoCode = String(pair?.promoCode || '').trim();
        if (!password || !promoCode) {
            throw new Error(`Row ${index + 1} needs both a password and a promo code.`);
        }
        if (passwords.has(password)) {
            throw new Error(`Password on row ${index + 1} is duplicated.`);
        }
        passwords.add(password);
        return { password, promoCode };
    });

    const promoCodes = [...new Set(pairs.map((pair) => pair.promoCode.toUpperCase()))];
    for (const promoCode of promoCodes) {
        if (await redis.get(promoUsedKey(promoCode))) {
            throw new Error(`Promo code ${promoCode} has already been redeemed and cannot be reused.`);
        }
    }

    const batch = {
        batchId: crypto.randomUUID(),
        updatedAt: new Date().toISOString(),
        pairs,
    };
    await redis.set(PROMO_BATCH_KEY, batch);
    return batch;
}

export async function findSharedPromoForPassword(password) {
    const batch = await getSharedPromoBatch();
    if (!batch) return { status: 'unconfigured' };

    const submitted = crypto.createHash('sha256').update(String(password).trim()).digest();
    let promoCode = null;
    for (const pair of batch.pairs) {
        const candidate = crypto.createHash('sha256').update(pair.password).digest();
        if (crypto.timingSafeEqual(submitted, candidate)) promoCode = pair.promoCode;
    }
    if (!promoCode) return { status: 'invalid' };
    if (await redis.get(promoUsedKey(promoCode))) return { status: 'used' };
    if (await redis.get(promoReservationKey(promoCode))) return { status: 'reserved' };
    return { status: 'available', promoCode };
}

export async function getSharedPromoCodeStatus(promoCode) {
    const batch = await getSharedPromoBatch();
    if (!batch || !batch.pairs.some((pair) => pair.promoCode.toUpperCase() === String(promoCode).trim().toUpperCase())) {
        return { status: 'invalid' };
    }
    if (await redis.get(promoUsedKey(promoCode))) return { status: 'used' };
    if (await redis.get(promoReservationKey(promoCode))) return { status: 'reserved' };
    return { status: 'available', promoCode: String(promoCode).trim().toUpperCase() };
}

export async function reserveSharedPromoCode(promoCode, reservationId, ttlSeconds = PROMO_RESERVATION_TTL_SECONDS) {
    const result = await redis.set(promoReservationKey(promoCode), reservationId, {
        nx: true,
        ex: ttlSeconds,
    });
    return result === 'OK';
}

export async function releaseSharedPromoCode(promoCode, reservationId) {
    const key = promoReservationKey(promoCode);
    if (await redis.get(key) === reservationId) await redis.del(key);
}

export async function markSharedPromoCodeUsed(promoCode, reservationId) {
    const usedKey = promoUsedKey(promoCode);
    if (await redis.get(usedKey)) return true;

    const reservationKey = promoReservationKey(promoCode);
    const reservedBy = await redis.get(reservationKey);
    if (reservedBy && reservedBy !== reservationId) return false;

    await redis.set(usedKey, { usedAt: new Date().toISOString(), reservationId }, { nx: true });
    if (reservedBy === reservationId) await redis.del(reservationKey);
    return true;
}

// ---------------------------------------------------------------------------
// Each slot has its own key (`booking-slot:<date>:<time>`). Yoco online
// checkouts claim it atomically when payment is confirmed; onsite requests may
// hold it earlier. The per-date SET is only a candidate list, and
// getBookedSlotsInRange cross-checks each slot key before reporting it as taken.
// ---------------------------------------------------------------------------

const bookingKey = (checkoutId) => `booking:${checkoutId}`;
const dateIndexKey = (date) => `booking-index:${date}`;
const slotKey = (date, time) => `booking-slot:${date}:${time}`;

export async function getBooking(checkoutId) {
    return redis.get(bookingKey(checkoutId));
}

/** Atomically claims a date/time slot. Returns false if it's already actively held by someone else. */
export async function reserveBookingSlot(bookingDate, bookingTime, token, ttlSeconds = PENDING_BOOKING_TTL_SECONDS) {
    if (!bookingDate || !bookingTime) return true;
    const claimed = await redis.eval(RESERVE_BOOKING_SLOT_SCRIPT, [
        slotKey(bookingDate, bookingTime),
        dateIndexKey(bookingDate),
    ], [token, String(ttlSeconds), bookingTime, String(DATE_INDEX_TTL_SECONDS)]);
    return Boolean(claimed);
}

/** Stores the booking record once the slot is already claimed via reserveBookingSlot. */
export async function savePendingBooking(checkoutId, booking, ttlSeconds = PENDING_BOOKING_TTL_SECONDS) {
    await redis.set(bookingKey(checkoutId), { ...booking, status: 'pending' }, { ex: ttlSeconds });
    if (booking.cancellationToken) {
        await redis.set(cancellationTokenKey(booking.cancellationToken), checkoutId, { ex: ttlSeconds });
    }
}

/** Stores an onsite booking ticket and retains the slot until its appointment has passed. */
export async function saveOnsiteBooking(reference, booking) {
    await redis.set(bookingKey(reference), { ...booking, status: 'confirmed_unpaid' }, { ex: CONFIRMED_BOOKING_TTL_SECONDS });
}

/** Marks an onsite ticket paid after the business confirms the card-machine transaction. */
export async function markOnsiteBookingPaid(reference) {
    const booking = await redis.get(bookingKey(reference));
    if (!booking || booking.paymentMethod !== 'onsite') return null;
    const result = await redis.eval(MARK_ONSITE_BOOKING_PAID_SCRIPT, [
        bookingKey(reference),
        booking.bookingDate && booking.bookingTime ? slotKey(booking.bookingDate, booking.bookingTime) : '',
    ], [new Date().toISOString(), String(CONFIRMED_BOOKING_TTL_SECONDS)]);
    if (result?.[0] !== 'OK') return null;
    return typeof result[1] === 'string' ? JSON.parse(result[1]) : result[1];
}

/** Marks a booking as paid once the webhook confirms it — extends the slot hold long-term. */
export async function markBookingConfirmed(checkoutId) {
    const booking = await redis.get(bookingKey(checkoutId));
    if (!booking) return null;
    const result = await redis.eval(MARK_BOOKING_CONFIRMED_SCRIPT, [
        bookingKey(checkoutId),
        slotKey(booking.bookingDate, booking.bookingTime),
        dateIndexKey(booking.bookingDate),
        booking.cancellationToken ? cancellationTokenKey(booking.cancellationToken) : 'booking-cancel-token:none',
    ], [
        new Date().toISOString(),
        String(CONFIRMED_BOOKING_TTL_SECONDS),
        booking.bookingDate || '',
        booking.bookingTime || '',
        String(DATE_INDEX_TTL_SECONDS),
    ]);
    return result?.[0] === 'OK' ? (typeof result[1] === 'string' ? JSON.parse(result[1]) : result[1]) : null;
}

/** Cancels only a pending online booking and releases its slot only if it still owns it. */
export async function cancelPendingBookingByToken(token) {
    if (!token) return null;
    const checkoutId = await redis.get(cancellationTokenKey(token));
    if (!checkoutId) return null;

    return cancelPendingBookingById(checkoutId);
}

export async function cancelPendingBookingById(checkoutId) {
    if (!checkoutId) return null;
    const booking = await getBooking(checkoutId);
    if (!booking) return null;
    const result = await redis.eval(CANCEL_PENDING_BOOKING_SCRIPT, [
        bookingKey(checkoutId),
        slotKey(booking.bookingDate, booking.bookingTime),
        dateIndexKey(booking.bookingDate),
    ], [
        new Date().toISOString(),
        String(PENDING_BOOKING_TTL_SECONDS),
        booking.reference || '',
        booking.bookingTime || '',
    ]);
    return {
        status: result?.[0] || 'NOT_FOUND',
        booking: result?.[1] ? (typeof result[1] === 'string' ? JSON.parse(result[1]) : result[1]) : booking,
    };
}

/** Frees a reserved slot after a failed/cancelled payment so it goes back up for booking immediately. */
export async function releaseBookingSlot(bookingDate, bookingTime) {
    if (!bookingDate || !bookingTime) return;
    await redis.del(slotKey(bookingDate, bookingTime));
    await redis.srem(dateIndexKey(bookingDate), bookingTime);
}

export async function getBookingSlotOwner(bookingDate, bookingTime) {
    if (!bookingDate || !bookingTime) return null;
    return await redis.get(slotKey(bookingDate, bookingTime)) || null;
}

/** Marks a stored booking record (online checkout id or reference) as cancelled, if one exists. */
export async function markStoredBookingCancelled(id) {
    if (!id) return false;
    const booking = await redis.get(bookingKey(id));
    if (!booking || typeof booking !== 'object') return false;
    await redis.set(
        bookingKey(id),
        { ...booking, status: 'cancelled', cancelledAt: new Date().toISOString() },
        { ex: CONFIRMED_BOOKING_TTL_SECONDS },
    );
    return true;
}

export async function releaseBookingSlotIfOwned(bookingDate, bookingTime, token) {
    if (!bookingDate || !bookingTime || !token) return false;
    return Boolean(await redis.eval(RELEASE_BOOKING_SLOT_IF_OWNED_SCRIPT, [
        slotKey(bookingDate, bookingTime),
        dateIndexKey(bookingDate),
    ], [token, bookingTime]));
}

/** Returns { [date]: [time, ...] } for every held or paid slot in the date range. */
export async function getBookedSlotsInRange(fromDate, toDate) {
    const bookedSlots = {};
    if (!fromDate || !toDate) return bookedSlots;

    const dates = [];
    const cursor = new Date(`${fromDate}T00:00:00`);
    const end = new Date(`${toDate}T00:00:00`);
    while (cursor <= end) {
        const y = cursor.getFullYear();
        const m = String(cursor.getMonth() + 1).padStart(2, '0');
        const d = String(cursor.getDate()).padStart(2, '0');
        dates.push(`${y}-${m}-${d}`);
        cursor.setDate(cursor.getDate() + 1);
    }

    await Promise.all(dates.map(async (date) => {
        const candidates = await redis.smembers(dateIndexKey(date));
        if (!candidates.length) return;

        const stillHeld = await Promise.all(candidates.map((time) => redis.exists(slotKey(date, time))));
        const times = candidates.filter((_, index) => stillHeld[index]);
        const stale = candidates.filter((_, index) => !stillHeld[index]);
        await Promise.all(stale.map((time) => redis.eval(REMOVE_STALE_SLOT_INDEX_SCRIPT, [
            slotKey(date, time),
            dateIndexKey(date),
        ], [time])));
        if (times.length) bookedSlots[date] = times;
    }));

    return bookedSlots;
}

/** Admin-managed day/time blocks for maintenance, holidays, and manual overrides. */
export async function setCalendarBlock(date, time, reason = 'manual') {
    if (!date || !time) return false;
    await redis.sadd(calendarDateIndexKey(date), time);
    await redis.set(calendarSlotKey(date, time), {
        blocked: true,
        reason,
        blockedAt: new Date().toISOString(),
    }, { ex: CALENDAR_BLOCK_INDEX_TTL_SECONDS });
    return true;
}

export async function clearCalendarBlock(date, time) {
    if (!date || !time) return false;
    await redis.srem(calendarDateIndexKey(date), time);
    await redis.del(calendarSlotKey(date, time));
    return true;
}

export async function setCalendarBlockRange(date, times, reason = 'manual') {
    if (!date || !Array.isArray(times)) return false;
    for (const time of times) {
        await setCalendarBlock(date, time, reason);
    }
    return true;
}

export async function getBlockedSlotsInRange(fromDate, toDate) {
    const blockedSlots = {};
    if (!fromDate || !toDate) return blockedSlots;

    const dates = [];
    const cursor = new Date(`${fromDate}T00:00:00`);
    const end = new Date(`${toDate}T00:00:00`);
    while (cursor <= end) {
        const y = cursor.getFullYear();
        const m = String(cursor.getMonth() + 1).padStart(2, '0');
        const d = String(cursor.getDate()).padStart(2, '0');
        dates.push(`${y}-${m}-${d}`);
        cursor.setDate(cursor.getDate() + 1);
    }

    await Promise.all(dates.map(async (date) => {
        const times = await redis.smembers(calendarDateIndexKey(date));
        if (times.length) blockedSlots[date] = times;
    }));

    return blockedSlots;
}

const calendarHistoryKey = 'calendar:history';

export async function appendCalendarHistory(entry) {
    if (!entry || !entry.date || !entry.action) return null;
    const record = {
        ...entry,
        timestamp: entry.timestamp || new Date().toISOString(),
    };
    const current = await redis.lrange(calendarHistoryKey, 0, 49);
    const next = [record, ...current].slice(0, 50);
    await redis.del(calendarHistoryKey);
    if (next.length) await redis.rpush(calendarHistoryKey, ...next);
    return record;
}

export async function getCalendarHistory(limit = 20) {
    const items = await redis.lrange(calendarHistoryKey, 0, Math.max(0, limit - 1));
    return items;
}

export async function clearCalendarBlocksForDate(date) {
    const times = await redis.smembers(calendarDateIndexKey(date));
    if (!times.length) return false;
    for (const time of times) {
        await clearCalendarBlock(date, time);
    }
    return true;
}

// ---------------------------------------------------------------------------
// Webhook delivery de-duplication
// ---------------------------------------------------------------------------

export async function hasProcessedWebhook(webhookId) {
    return Boolean(await redis.get(`webhook:processed:${webhookId}`));
}

export async function markWebhookProcessed(webhookId) {
    await redis.set(`webhook:processed:${webhookId}`, 1, { ex: WEBHOOK_DEDUPE_TTL_SECONDS });
}

export async function claimPaidBookingSms(reference) {
    const bookingReference = String(reference || '').trim();
    if (!bookingReference) throw new Error('Paid booking reference is required for the SMS claim.');
    const key = `booking:paid-sms:${bookingReference}`;
    const token = crypto.randomUUID();
    const claim = {
        status: 'sending',
        token,
        claimedAt: new Date().toISOString(),
    };
    const result = await redis.set(key, claim, { nx: true, ex: PAID_BOOKING_SMS_CLAIM_TTL_SECONDS });
    if (result === 'OK') return { status: 'claimed', token };
    const existing = await redis.get(key);
    return existing?.status === 'sent'
        ? { status: 'sent' }
        : { status: 'in_progress' };
}

export async function markPaidBookingSmsSent(reference, token, messageId) {
    const bookingReference = String(reference || '').trim();
    if (!bookingReference || !token || !messageId) {
        throw new Error('Paid booking reference, SMS claim and provider message id are required.');
    }
    const sent = {
        status: 'sent',
        messageId: String(messageId),
        sentAt: new Date().toISOString(),
    };
    const result = await redis.eval(COMPLETE_PAID_BOOKING_SMS_SCRIPT, [
        `booking:paid-sms:${bookingReference}`,
    ], [token, JSON.stringify(sent), String(PAID_BOOKING_SMS_TTL_SECONDS)]);
    if (Number(result) !== 1) throw new Error('Paid booking SMS claim expired before delivery was recorded.');
}

export async function releasePaidBookingSmsClaim(reference, token) {
    const bookingReference = String(reference || '').trim();
    if (!bookingReference || !token) return;
    await redis.eval(RELEASE_PAID_BOOKING_SMS_CLAIM_SCRIPT, [
        `booking:paid-sms:${bookingReference}`,
    ], [token]);
}

// ---------------------------------------------------------------------------
// Google review moderation queue
// ---------------------------------------------------------------------------

const GOOGLE_REVIEW_QUEUE_KEY = 'google-reviews:moderation';

export async function getGoogleReviewQueue() {
    return redis.get(GOOGLE_REVIEW_QUEUE_KEY);
}

export async function setGoogleReviewQueue(queue) {
    await redis.set(GOOGLE_REVIEW_QUEUE_KEY, queue);
}
