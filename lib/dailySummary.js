'use strict';
/**
 * Day totals, so old orders do not have to stay in the database.
 *
 * The database keeps full orders for the last KEEP_DAYS days (and every unpaid or still-open order, however old).
 * Each night, after the exact full snapshot is confirmed by Drive and Gmail, older finished orders are folded into one
 * small total per day (state.dailySummaries["YYYY-MM-DD"]) and removed. state.archivedBefore is the first day that
 * still has full orders. The same rules are copied in frontend/pos-data.js and mobile/src/pos/daySummary.ts.
 */

const KEEP_DAYS = 30;
const TOP_ITEMS = 15;

/** YYYY-MM-DD in India time. */
function indiaDay(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/** The day `n` days before `day` (both YYYY-MM-DD). */
function dayMinus(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const orderDay = (o) => indiaDay(o && (o.closedAt || o.createdAt || o.time));

function typeKey(o) {
  const t = String((o && o.type) || '').toLowerCase();
  if (t.includes('dine')) return 'dinein';
  if (t.includes('deliv')) return 'delivery';
  return 'takeaway';
}
const isCancelled = (o) => o.posStatus === 'cancelled' || o.status === 'Cancelled';
const isPaid = (o) => Boolean(o.paid || o.payment === 'Paid');
function isActive(o) {
  if (isCancelled(o)) return false;
  if (o.posStatus === 'closed') return false;
  if (o.posStatus === 'active') return true;
  return !(o.payment === 'Paid' || ['Served', 'Delivered', 'Completed'].includes(o.status));
}

/**
 * True for an order that may leave the database: from before `before`, finished, and nothing left to collect.
 * Unpaid (Not paid) and open orders always stay.
 */
function isArchivable(o, before) {
  if (!o || !before) return false;
  const day = orderDay(o);
  if (!day || day >= before) return false;
  if (isCancelled(o)) return true;
  if (o.payLater || o.unpaidClosed) return false;
  return !isActive(o) && isPaid(o);
}

const blank = () => ({ orders: 0, amount: 0 });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** One day's totals from that day's orders. */
function summarize(day, orders) {
  const s = {
    date: day,
    dinein: blank(),
    takeaway: blank(),
    delivery: blank(),
    total: blank(),
    paid: blank(),
    notPaid: blank(),
    cancelled: blank(),
    payments: {},
    items: {},
  };
  const items = {};
  for (const o of orders) {
    const amount = Number(o.total || 0) || 0;
    if (isCancelled(o)) {
      s.cancelled.orders++;
      s.cancelled.amount += amount;
      continue;
    }
    const k = typeKey(o);
    s[k].orders++;
    s[k].amount += amount;
    s.total.orders++;
    s.total.amount += amount;
    if (isPaid(o)) {
      s.paid.orders++;
      s.paid.amount += amount;
      const parts = Array.isArray(o.paymentParts) && o.paymentParts.length > 0
        ? o.paymentParts : [{ method: o.paymentMethod || 'Cash', amount: o.amountPaid ?? amount }];
      for (const part of parts) {
        const method = String(part.method || 'Cash');
        s.payments[method] = (s.payments[method] || 0) + (Number(part.amount) || 0);
      }
    } else {
      s.notPaid.orders++;
      s.notPaid.amount += amount;
    }
    for (const l of Array.isArray(o.items) ? o.items : []) {
      const name = String((l && l.name) || 'Item').slice(0, 60);
      items[name] = (items[name] || 0) + (Number(l.quantity ?? l.qty ?? 1) || 0);
    }
  }
  for (const k of ['dinein', 'takeaway', 'delivery', 'total', 'paid', 'notPaid', 'cancelled']) s[k].amount = round2(s[k].amount);
  for (const m of Object.keys(s.payments)) s.payments[m] = round2(s.payments[m]);
  s.items = Object.fromEntries(Object.entries(items).sort((a, b) => b[1] - a[1]).slice(0, TOP_ITEMS));
  return s;
}

/**
 * Sum only the finished orders removed by this snapshot. Live unpaid/open bills continue to be reported
 * individually. Historical summaries from the earlier format already counted live orders, so preserve those
 * totals when those orders eventually finish.
 */
function archive(data, today, keepDays = KEEP_DAYS) {
  const orders = Array.isArray(data && data.orders) ? data.orders : [];
  const newBefore = dayMinus(today, keepDays);
  const oldBefore = (data && data.archivedBefore) || '';
  const byDay = new Map();
  const summaries = { ...((data && data.dailySummaries) || {}) };
  const kept = [];
  for (const o of orders) {
    if (!isArchivable(o, newBefore)) { kept.push(o); continue; }
    const day = orderDay(o);
    const legacy = summaries[indiaDay(o.createdAt || o.time)];
    if (legacy && legacy.archiveVersion !== 2) continue;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(o);
  }
  for (const [day, list] of byDay) {
    const added = summarize(day, list);
    const previous = summaries[day];
    if (previous) {
      for (const key of ['dinein', 'takeaway', 'delivery', 'total', 'paid', 'notPaid', 'cancelled']) {
        added[key].orders += Number(previous[key]?.orders) || 0;
        added[key].amount = round2(added[key].amount + (Number(previous[key]?.amount) || 0));
      }
      for (const [key, amount] of Object.entries(previous.payments || {})) added.payments[key] = round2((added.payments[key] || 0) + Number(amount || 0));
      for (const [key, qty] of Object.entries(previous.items || {})) added.items[key] = (added.items[key] || 0) + Number(qty || 0);
      added.items = Object.fromEntries(Object.entries(added.items).sort((a, b) => b[1] - a[1]).slice(0, TOP_ITEMS));
    }
    summaries[day] = { ...added, archiveVersion: previous && previous.archiveVersion !== 2 ? previous.archiveVersion : 2 };
  }
  const removed = orders.length - kept.length;
  if (!removed && oldBefore && oldBefore >= newBefore) return null;
  return {
    orders: kept,
    dailySummaries: summaries,
    archivedBefore: oldBefore > newBefore ? oldBefore : newBefore,
    removed,
    days: byDay.size,
  };
}

/**
 * Saving from a device: day totals are made by the server. A device may only add days the server does not have
 * (restoring a backup into an empty account); it can never change or drop a stored day.
 */
function mergeSummaries(serverSide, incoming) {
  const a = serverSide && typeof serverSide === 'object' ? serverSide : {};
  const b = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
  const out = { ...a };
  for (const [day, s] of Object.entries(b)) {
    if (!out[day] && /^\d{4}-\d{2}-\d{2}$/.test(day) && s && typeof s === 'object') out[day] = s;
  }
  return out;
}

/**
 * The server refuses an oversized state rather than pruning bills without verified external backups.
 * The shrink helper remains available for offline maintenance; the nightly backup always uses KEEP_DAYS.
 */
const SIZE_LIMIT = 5500000;
const LADDER = [30, 15, 7, 3, 1];
const sizeOf = (data) => JSON.stringify(data || {}).length;

function shrink(data, today, targetBytes, startKeep = KEEP_DAYS) {
  let cur = data;
  let removed = 0;
  let days = 0;
  let keepDays = null;
  for (const keep of LADDER.filter((k) => k <= startKeep)) {
    if (keepDays !== null && sizeOf(cur) <= targetBytes) break;
    const out = archive(cur, today, keep);
    if (out) {
      cur = { ...cur, orders: out.orders, dailySummaries: out.dailySummaries, archivedBefore: out.archivedBefore };
      removed += out.removed;
      days += out.days;
    }
    keepDays = keep;
  }
  return removed || days ? { data: cur, removed, days, keepDays } : null;
}

/** Nightly step after both destinations confirm the same snapshot. Keep the full 30 days. */
function nightly(data, today) {
  const out = archive(data, today, KEEP_DAYS);
  return out ? {
    data: { ...data, orders: out.orders, dailySummaries: out.dailySummaries, archivedBefore: out.archivedBefore },
    removed: out.removed,
    days: out.days,
    keepDays: KEEP_DAYS,
  } : null;
}

/** Without a backup email: nothing is removed unless the data is close to the limit. */
const emergency = (data, today) => (sizeOf(data) > SIZE_LIMIT * 0.85 ? shrink(data, today, SIZE_LIMIT * 0.7) : null);

const laterDay = (a, b) => {
  const x = /^\d{4}-\d{2}-\d{2}$/.test(String(a || '')) ? String(a) : '';
  const y = /^\d{4}-\d{2}-\d{2}$/.test(String(b || '')) ? String(b) : '';
  return x > y ? x : y;
};

module.exports = { SIZE_LIMIT, sizeOf, shrink, nightly, emergency, KEEP_DAYS, indiaDay, dayMinus, orderDay, typeKey, isArchivable, summarize, archive, mergeSummaries, laterDay };
