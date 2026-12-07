export const MIN_LEAD_TIME_MS = 60 * 60 * 1000;

export function getBookingCompletionDeadline(date, time) {
    const slot = new Date(`${date}T${time}:00+02:00`).getTime();
    return Number.isFinite(slot) ? slot - MIN_LEAD_TIME_MS : NaN;
}

export function hasMinimumBookingNotice(date, time, now = Date.now()) {
    const deadline = getBookingCompletionDeadline(date, time);
    return Number.isFinite(deadline) && deadline >= now;
}
