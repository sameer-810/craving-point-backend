'use strict';
const { applyStaffSave, staffView } = require('../lib/staffSave');
const { validStaffOrder } = require('../lib/validators');

const RICE = {
  id: 'rice', name: 'Fried Rice', available: true, price: 90, prices: null,
  variants: [{ key: 'veg', half: 90, full: 160, price: null, acHalf: 100, acFull: 180, acPrice: null }],
};
const ROTI = { id: 'roti', name: 'Roti', available: true, price: 20, prices: null, variants: [{ key: 'veg', price: 20 }] };
const MENU = [RICE, ROTI];

const line = (o = {}) => ({
  menuItemId: 'rice', name: 'Fried Rice', variant: 'veg', size: 'full', style: '', price: 160, quantity: 1, taxExempt: false, ...o,
});
const roti = (quantity = 1) => line({ menuItemId: 'roti', name: 'Roti', size: 'regular', price: 20, quantity });
const order = (o = {}) => {
  const items = o.items || [line()];
  const subtotal = items.reduce((n, l) => n + l.price * l.quantity, 0);
  const extra = (o.extraCharges || []).reduce((n, c) => n + c.amount, 0);
  return {
    id: '#1', no: 1, uid: 'u1', _mt: 100, type: 'Dine-in', status: 'Received', posStatus: 'active', table: 'Table 1', tableNo: 1,
    items, subtotal, discount: 0, discountType: 'amount', taxRate: 0, taxAmount: 0, total: subtotal + extra,
    costOfGoods: 0, recipeCostComplete: false,
    paid: false, payment: 'Pending', paymentMethod: 'Cash', amountPaid: 0, ...o,
  };
};
const paid = (o) => ({ ...o, paid: true, payment: 'Paid', amountPaid: o.total, posStatus: 'closed', status: 'Served', closedAt: '2026-12-17T10:00:00.000Z' });
const state = (o = {}) => ({ menu: MENU, inventory: [], orders: [], expenses: [], nextOrderNo: 2, ...o });
const save = (old, d, p = ['billing', 'orders']) => applyStaffSave(old, { _rev: 5, _sync: { deleted: {} }, menu: [], inventory: [], ...d }, p);

describe('AC tables', () => {
  test('AC prices are accepted at a table, not for takeaway', () => {
    expect(validStaffOrder(order({ items: [line({ price: 180 })] }), MENU)).toBe(true);
    expect(validStaffOrder(order({ type: 'Takeaway', items: [line({ price: 180 })] }), MENU)).toBe(false);
    expect(validStaffOrder(order({ items: [line({ price: 170 })] }), MENU)).toBe(false);
  });
  test('the AC charge must be the one in the settings', () => {
    const tableSetup = { acChargeType: 'percent', acChargeValue: 10 };
    const charged = (amount, value = 10) =>
      order({ acCharge: { type: 'percent', value }, extraCharges: [{ kind: 'ac', label: 'AC charge', amount }] });
    expect(validStaffOrder(charged(16), MENU, [], { tableSetup })).toBe(true);
    expect(validStaffOrder(charged(5), MENU, [], { tableSetup })).toBe(false);
    expect(validStaffOrder(charged(8, 5), MENU, [], { tableSetup })).toBe(false);
    expect(validStaffOrder(charged(16), MENU)).toBe(false);
  });
  test('no other charge can be slipped in', () => {
    expect(validStaffOrder(order({ extraCharges: [{ label: 'Off', amount: -100 }] }), MENU)).toBe(false);
  });
});

describe('billing staff', () => {
  test('a dish added to an open table is saved', () => {
    const next = save(state({ orders: [order()] }), { orders: [order({ _mt: 200, items: [line(), roti(2)] })] });
    expect(next.orders).toHaveLength(1);
    expect(next.orders[0].total).toBe(200);
  });
  test('checkout closes the table and records the money', () => {
    const next = save(state({ orders: [order()] }), { orders: [paid(order({ _mt: 200 }))] });
    expect(next.orders[0]).toMatchObject({ posStatus: 'closed', paid: true, payment: 'Paid', amountPaid: 160 });
  });
  test('an order opened and closed while offline arrives closed', () => {
    const next = save(state(), { orders: [paid(order())] });
    expect(next.orders[0].posStatus).toBe('closed');
    expect(next.nextOrderNo).toBe(2);
  });
  test('an older copy never undoes a newer change', () => {
    const newer = paid(order({ _mt: 300 }));
    expect(save(state({ orders: [newer] }), { orders: [order({ _mt: 200 })] }).orders[0]).toBe(newer);
  });
  test('a made up price or payment is refused', () => {
    const old = state({ orders: [order()] });
    expect(() => save(old, { orders: [order({ _mt: 200, items: [line({ price: 1 })] })] })).toThrow(/menu/);
    expect(() => save(old, { orders: [{ ...paid(order({ _mt: 200 })), amountPaid: 10 }] })).toThrow(/add up/);
  });
  test('the bill still saves after the price or the dish changed on the menu', () => {
    const menu = [{ ...RICE, available: false, variants: [{ key: 'veg', half: 95, full: 170 }] }, ROTI];
    const next = save(state({ menu, orders: [order()] }), { orders: [order({ _mt: 200, items: [line(), roti()] })] });
    expect(next.orders[0].total).toBe(180);
  });
  test('two devices with the same number keep both orders', () => {
    const next = save(state({ orders: [order()] }), { orders: [order({ uid: 'u2', items: [roti()] })] });
    expect(next.orders.map((o) => [o.no, o.uid])).toEqual([[1, 'u1'], [2, 'u2']]);
  });
  test('an order with no dishes yet is left for later, and does not stop the rest', () => {
    const next = save(state(), { orders: [order({ items: [] }), order({ id: '#2', no: 2, uid: 'u2' })] });
    expect(next.orders.map((o) => o.no)).toEqual([2]);
  });
  test('taking all dishes off and removing the order frees the table but keeps a record', () => {
    const next = save(state({ orders: [order()] }), { orders: [], _sync: { deleted: { orders: ['#1'] } } });
    expect(next.orders[0]).toMatchObject({ posStatus: 'cancelled', total: 160 });
    const closed = paid(order());
    expect(save(state({ orders: [closed] }), { orders: [], _sync: { deleted: { orders: ['#1'] } } }).orders[0]).toBe(closed);
  });
  test('the cost of goods is worked out here', () => {
    const menu = [{ ...RICE, recipe: [{ inventoryId: 'i', quantity: 2 }] }];
    const next = save(state({ menu, inventory: [{ id: 'i', cost: 15 }] }), { orders: [order()] });
    expect(next.orders[0]).toMatchObject({ costOfGoods: 30, recipeCostComplete: true });
  });
  test('menu, settings and expenses cannot be changed without permission', () => {
    const old = state({ billSettings: { shopName: 'A' }, expenses: [{ id: 'e' }] });
    const next = save(old, { orders: [], menu: [], expenses: [], billSettings: { shopName: 'B' }, cashMovements: [{ id: 'c' }] });
    expect(next).toMatchObject({ menu: MENU, billSettings: { shopName: 'A' }, expenses: [{ id: 'e' }] });
    expect(next.cashMovements).toBeUndefined();
  });
});

describe('other staff', () => {
  test('payments: takes money, but cannot change the dishes', () => {
    const inc = { ...paid(order({ _mt: 200 })), items: [] };
    const next = save(state({ orders: [order({ posStatus: 'closed' })] }), { orders: [inc] }, ['payments']);
    expect(next.orders[0]).toMatchObject({ paid: true, amountPaid: 160, total: 160 });
    expect(next.orders[0].items).toHaveLength(1);
  });
  test('orders: hands over, but cannot mark as paid', () => {
    const next = save(state({ orders: [order()] }), { orders: [paid(order({ _mt: 200 }))] }, ['orders']);
    expect(next.orders[0]).toMatchObject({ posStatus: 'closed', paid: false, amountPaid: 0 });
  });
  test('reports: changes nothing', () => {
    const old = state({ orders: [order()] });
    expect(save(old, { orders: [paid(order({ _mt: 200 }))], menu: [] }, ['reports'])).toEqual(old);
  });
  test('menu: a device with an older copy does not remove a new dish', () => {
    const next = save(state(), { orders: [], menu: [{ ...RICE, price: 95, _mt: 9 }] }, ['menu']);
    expect(next.menu.map((m) => m.id)).toEqual(['rice', 'roti']);
    expect(next.menu[0].price).toBe(95);
    expect(save(state(), { orders: [], menu: [RICE], _sync: { deleted: { menu: ['roti'] } } }, ['menu']).menu).toHaveLength(1);
  });
  test('older versions of the app keep working', () => {
    const { _mt, ...old } = order();
    const next = applyStaffSave(state({ orders: [old] }), { orders: [{ ...old, status: 'Ready', payment: 'Paid' }] }, ['orders']);
    expect(next.orders[0]).toMatchObject({ status: 'Ready', payment: 'Pending' });
  });
});

test('staff see tables and bill details, and day totals only with reports', () => {
  const data = state({ tableSetup: { ac: 2 }, billSettings: { shopName: 'A' }, dailySummaries: { '2026-01-01': {} }, archivedBefore: '2026-01-02', cashMovements: [{}] });
  expect(staffView(data, ['billing'])).toMatchObject({ tableSetup: { ac: 2 }, billSettings: { shopName: 'A' }, nextOrderNo: 2 });
  expect(staffView(data, ['billing']).dailySummaries).toBeUndefined();
  expect(staffView(data, ['reports'])).toMatchObject({ dailySummaries: { '2026-01-01': {} }, menu: [] });
  expect(staffView(data, ['billing', 'reports']).cashMovements).toBeUndefined();
});
