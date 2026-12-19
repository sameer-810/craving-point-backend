'use strict';

/**
 * What a staff sign-in may change when it saves (PUT /api/state).
 *
 * The owner's save is merged as it comes (lib/stateSync.js). Staff only have the parts they were given, so their
 * save is taken apart here:
 *  - billing:  new orders, and changes to existing ones (dishes, checkout, cancelling). Prices and totals are
 *              checked against the menu.
 *  - orders:   kitchen status, finishing and reopening orders, customer details.
 *  - payments: how much was paid and how.
 *  - menu, inventory, purchases, expenses: those lists, merged item by item, so a device with an older copy never
 *    removes what someone else added.
 * Everything else in the request is ignored. Nothing staff send can make an order with dishes disappear: removing
 * one only marks it as cancelled.
 */

const { mergeList, newStaffOrders, nextOrderNoFor } = require('./stateSync');
const { validStaffOrder } = require('./validators');

const STATE_FIELDS = ['status', 'posStatus', 'closedAt', 'paidOpen', 'unpaidClosed', 'payLater', 'reopenedFrom'];
const PLACE_FIELDS = ['customer', 'customerPhone', 'address', 'table', 'tableNo', 'seat'];
const PAYMENT_FIELDS = ['paid', 'payment', 'paymentMethod', 'paymentParts', 'amountPaid', 'change'];
const BILL_FIELDS = [
  'items', 'subtotal', 'discount', 'discountType', 'taxRate', 'taxAmount', 'total', 'extraCharges', 'acCharge', 'notes',
];

const POS_STATES = ['active', 'closed', 'cancelled'];
const STATUSES = ['Held', 'Received', 'Preparing', 'Ready', 'Served', 'Delivered', 'Completed', 'Cancelled'];
const KITCHEN_RANK = { Held: -1, Received: 0, Preparing: 1, Ready: 2, Served: 3, Delivered: 3, Cancelled: 4 };
const METHODS = ['Cash', 'UPI', 'Due', 'Other', 'Card', 'Part', 'Split', 'Bank transfer'];

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const isEmpty = (o) => !Array.isArray(o.items) || o.items.length === 0;
const refuse = (message) => Object.assign(Error(message), { status: 400 });

/** The server works the cost of goods out itself: the counter does not show or send it. */
function withCost(order, menu, inventory) {
  let cost = 0;
  let complete = true;
  for (const line of order.items) {
    const recipe = menu.find((x) => x.id === line.menuItemId)?.recipe || [];
    if (!recipe.length) complete = false;
    for (const part of recipe) {
      const each = Number(inventory.find((i) => i.id === part.inventoryId)?.cost || 0);
      if (!(each > 0)) complete = false;
      const half = String(line.size || '').toLowerCase() === 'half' ? 0.5 : 1;
      cost += Number(part.quantity || 0) * Number(line.quantity || 0) * half * each;
    }
  }
  return { ...order, costOfGoods: round2(cost), recipeCostComplete: complete };
}

/** An order whose dishes were all taken off again costs nothing. */
const validEmpty = (o) => Number(o.total || 0) === 0 && Number(o.amountPaid || 0) === 0;

/** The payment must add up with a bill the server already has. */
function validPayment(o) {
  const total = Number(o.total || 0);
  const paid = Number(o.amountPaid || 0);
  if (!Number.isFinite(paid) || paid < 0 || paid > total + 0.01) return false;
  const expected = total <= 0 || paid >= total - 0.01 ? 'Paid' : paid > 0 ? 'Partial' : 'Pending';
  if (total > 0 && o.payment !== expected) return false;
  if (o.paymentMethod != null && !METHODS.includes(o.paymentMethod)) return false;
  const parts = o.paymentParts;
  if (parts == null) return true;
  if (!Array.isArray(parts) || parts.length > 10) return false;
  if (parts.some((p) => !isObj(p) || !(Number(p.amount) > 0) || !METHODS.includes(p.method))) return false;
  return parts.length === 0 || Math.abs(parts.reduce((n, p) => n + Number(p.amount), 0) - paid) < 0.011;
}

const validState = (o) =>
  (o.posStatus == null || POS_STATES.includes(o.posStatus)) &&
  (o.status == null || STATUSES.includes(o.status)) &&
  (o.closedAt == null || Number.isFinite(new Date(o.closedAt).getTime())) &&
  String(o.customer || '').length <= 120 &&
  String(o.customerPhone || '').length <= 32 &&
  String(o.address || '').length <= 500 &&
  String(o.table || '').length <= 100;

/** The order with the fields this person may change. A field the device removed is removed. */
function changedOrder(old, incoming, permissions, menu, inventory, tableSetup) {
  const billing = permissions.includes('billing');
  const fields = [
    ...(billing ? BILL_FIELDS : []),
    ...(billing || permissions.includes('orders') ? [...STATE_FIELDS, ...PLACE_FIELDS] : []),
    // Paying a table's bill also closes it.
    ...(permissions.includes('payments') ? STATE_FIELDS : []),
    ...(billing || permissions.includes('payments') ? PAYMENT_FIELDS : []),
  ];
  if (!fields.length) return old;
  let next = { ...old, _mt: incoming._mt };
  for (const f of new Set(fields)) {
    if (incoming[f] === undefined) delete next[f];
    else next[f] = incoming[f];
  }
  // The kitchen may be further than this device knows.
  if (old.kitchenUpdatedAt && KITCHEN_RANK[next.status] < KITCHEN_RANK[old.status]) next.status = old.status;

  if (!validState(next)) throw refuse('An order has details that cannot be saved. Reopen it and try again.');
  const billChanged = BILL_FIELDS.some((f) => !same(old[f], next[f]));
  if (billChanged && !isEmpty(next)) {
    next = withCost(next, menu, inventory);
    if (!validStaffOrder(next, menu, inventory, { tableSetup, saved: old })) {
      throw refuse('The order price or totals do not match the current menu. Reopen the bill and try again.');
    }
  } else if (isEmpty(next)) {
    if (!validEmpty(next)) throw refuse('An order without dishes cannot have an amount.');
  } else if (PAYMENT_FIELDS.some((f) => !same(old[f], next[f])) && !validPayment(next)) {
    throw refuse('The payment does not add up with the bill. Reopen the bill and try again.');
  }
  return next;
}

/**
 * @returns {object} the restaurant's data with this save in it
 * @throws an error with `status` 400 and a message for the user when something does not add up
 */
function applyStaffSave(old, incoming, permissions) {
  const p = permissions || [];
  const d = incoming || {};
  const deleted = isObj(d._sync) && isObj(d._sync.deleted) ? d._sync.deleted : {};
  const goneOf = (key) => new Set((Array.isArray(deleted[key]) ? deleted[key] : []).map(String));
  const next = { ...old };

  // Devices that send no revision (older versions) keep the old behaviour: their list is the new list.
  const take = (key) => {
    if (!Array.isArray(d[key])) return;
    next[key] = d._rev === undefined || d._rev === null ? d[key] : mergeList(old[key], d[key], { deleted: [...goneOf(key)] });
  };
  if (p.includes('menu')) take('menu');
  if (p.includes('inventory') || p.includes('purchases')) {
    take('inventory');
    take('stockBatches');
  }
  if (p.includes('purchases')) {
    take('suppliers');
    take('purchases');
  }
  if (p.includes('expenses')) take('expenses');
  if (p.includes('orders')) take('reservations');

  if (!p.some((x) => ['billing', 'orders', 'payments'].includes(x))) return next;

  const menu = old.menu || [];
  const inventory = old.inventory || [];
  const sent = (Array.isArray(d.orders) ? d.orders : []).filter(isObj);
  const byUid = new Map(sent.filter((o) => o.uid).map((o) => [o.uid, o]));
  const byId = new Map(sent.map((o) => [String(o.id), o]));
  const gone = goneOf('orders');

  const orders = [];
  for (const o of old.orders || []) {
    if (gone.has(String(o.id)) && !(o.uid && byUid.has(o.uid)) && p.includes('billing')) {
      if (isEmpty(o)) continue;
      // Emptied and thrown away at the counter before the empty order was sent. The record stays.
      const open = o.posStatus === 'active' && !(Number(o.amountPaid) > 0);
      orders.push(open ? { ...o, posStatus: 'cancelled', status: 'Cancelled', closedAt: new Date().toISOString(), _mt: Date.now() } : o);
      continue;
    }
    const inc = (o.uid && byUid.get(o.uid)) || byId.get(String(o.id));
    // Same number, but another order: it is added below under a new number.
    const other = inc && inc.uid && o.uid && inc.uid !== o.uid;
    if (!inc || other) {
      orders.push(o);
      continue;
    }
    if (inc._mt === undefined) {
      orders.push(changedByOldDevice(o, inc, p));
      continue;
    }
    const newer = (Number(inc._mt) || 0) > (Number(o._mt) || 0);
    orders.push(newer ? changedOrder(o, inc, p, menu, inventory, old.tableSetup) : o);
  }

  if (p.includes('billing')) {
    const ids = new Set();
    // An order nobody has put a dish on yet is sent again once it has one.
    for (const x of newStaffOrders(old.orders, sent.filter((o) => !isEmpty(o)))) {
      if (!x.id || ids.has(x.id)) throw refuse('Order IDs must be unique.');
      ids.add(x.id);
      const order = x._mt === undefined ? x : withCost(x, menu, inventory);
      if (!validState(order) || !validStaffOrder(order, menu, inventory, { tableSetup: old.tableSetup })) {
        throw refuse('The order price or totals do not match the current menu. Reopen the bill and try again.');
      }
      orders.push(order);
    }
  }
  next.orders = orders;
  next.nextOrderNo = nextOrderNoFor(next, old.nextOrderNo);
  return next;
}

/** Versions that do not say when an order was changed: only its kitchen status and payment labels are taken. */
function changedByOldDevice(o, inc, p) {
  let next = o;
  if (p.includes('orders')) {
    const cancelling = inc.status === 'Cancelled' && !p.includes('inventory') && !p.includes('purchases');
    const behind = o.kitchenUpdatedAt && KITCHEN_RANK[inc.status] < KITCHEN_RANK[o.status];
    if (!cancelling && !behind) next = { ...next, status: inc.status };
  }
  if (p.includes('payments')) next = { ...next, payment: inc.payment, paymentMethod: inc.paymentMethod };
  return next;
}

/** The part of the data a staff sign-in gets (GET /api/state). */
function staffView(data, permissions) {
  const p = permissions || [];
  const has = (...names) => names.some((n) => p.includes(n));
  const counter = has('orders', 'billing');
  return {
    menu: has('menu', 'billing', 'orders') ? data.menu : [],
    inventory: has('inventory', 'purchases') ? data.inventory : [],
    stockBatches: has('inventory', 'purchases') ? data.stockBatches || [] : [],
    orders: has('orders', 'billing', 'payments', 'reports') ? data.orders : [],
    suppliers: has('purchases') ? data.suppliers || [] : [],
    purchases: has('purchases') ? data.purchases || [] : [],
    expenses: has('expenses', 'reports') ? data.expenses || [] : [],
    reservations: has('orders') ? data.reservations || [] : [],
    customerLoyalty: counter ? data.customerLoyalty || [] : [],
    tableCount: counter ? Number(data.tableCount) || 10 : 0,
    tableAreas: counter ? data.tableAreas || [] : [],
    // Tables, AC charge and bill details: the counter cannot take an order or print a bill without them.
    ...(has('orders', 'billing', 'payments') && data.tableSetup ? { tableSetup: data.tableSetup } : {}),
    ...(has('orders', 'billing', 'payments', 'reports') && data.billSettings ? { billSettings: data.billSettings } : {}),
    ...(counter && data.nextOrderNo ? { nextOrderNo: data.nextOrderNo } : {}),
    ...(has('reports') && data.dailySummaries ? { dailySummaries: data.dailySummaries } : {}),
    ...(has('reports') && data.archivedBefore ? { archivedBefore: data.archivedBefore } : {}),
  };
}

module.exports = { applyStaffSave, staffView };
