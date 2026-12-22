'use strict';
/** Subscription rules. Legacy trial and blocked records remain readable. */
const crypto = require('crypto');

const DAY = 24 * 60 * 60 * 1000;
const MAX_DAYS = 3650;
// No 0/O or 1/I/L, so a code read out over the phone is not mistyped.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const PLANS = ['trial', 'paid', 'full', 'blocked', 'inactive'];

const MESSAGES = {
  trial: 'Your subscription has ended. Enter an activation code to continue.',
  paid: 'Your subscription has ended. Contact us to renew it and continue using the app.',
  blocked: 'Your subscription is inactive. Enter an activation code to continue.',
  inactive: 'Your subscription is inactive. Enter an activation code to continue.',
};

function subscriptionOf(r, now = new Date()) {
  const plan = r && PLANS.includes(r.plan) ? r.plan : 'full';
  if (plan === 'full') return { plan, trialEndsAt: null, endsAt: null, locked: false, daysLeft: null, message: '' };
  if (plan === 'blocked' || plan === 'inactive') return { plan, trialEndsAt: null, endsAt: null, locked: true, daysLeft: 0, message: MESSAGES.blocked };
  const end = r.trialEndsAt ? new Date(r.trialEndsAt) : null;
  const ok = end && Number.isFinite(end.getTime());
  const ms = ok ? end.getTime() - now.getTime() : -1;
  return {
    plan,
    trialEndsAt: ok ? end.toISOString() : null,
    endsAt: ok ? end.toISOString() : null,
    locked: ms <= 0,
    daysLeft: ms <= 0 ? 0 : Math.ceil(ms / DAY),
    message: ms <= 0 ? MESSAGES[plan] : '',
  };
}

/** Whole days, 1..MAX_DAYS; anything else is null. */
function validDays(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : null;
}

/** Fields to $set for a paid subscription of `days` from `from`. */
function paidFields(days, from = new Date()) {
  return { plan: 'paid', trialEndsAt: new Date(from.getTime() + days * DAY) };
}

/** Add calendar months, clamping to the last day of shorter months. */
function paidMonths(months, from = new Date()) {
  const end = new Date(from);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, last));
  return { plan: 'paid', trialEndsAt: end };
}

/** Days are added to whichever is later: now, or the current end date (not for a blocked account). */
function extendFrom(r, now = new Date()) {
  if (!r || r.plan === 'blocked' || r.plan === 'inactive') return now;
  const end = r.trialEndsAt ? new Date(r.trialEndsAt) : null;
  return end && end.getTime() > now.getTime() ? end : now;
}

function newActivationCode() {
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** Codes are compared case-insensitively and without spaces or dashes. */
function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashCode(code) {
  return crypto.createHash('sha256').update('al-farooq-activation:' + normalizeCode(code)).digest('hex');
}

function codeMatches(code, hash) {
  if (!hash || typeof hash !== 'string' || normalizeCode(code).length !== 10) return false;
  const a = Buffer.from(hashCode(code), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const LOCK_MESSAGE = MESSAGES.paid;

module.exports = {
  DAY,
  LOCK_MESSAGE,
  subscriptionOf,
  validDays,
  paidFields,
  paidMonths,
  extendFrom,
  newActivationCode,
  normalizeCode,
  hashCode,
  codeMatches,
};
