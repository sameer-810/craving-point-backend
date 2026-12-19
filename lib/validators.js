'use strict';

/**
 * Password must be at least 12 Unicode code points and fit in 72 UTF-8 bytes
 * (bcrypt silently truncates at 72 bytes).
 */
function passwordIsValid(value) {
  return [...value].length >= 12 && Buffer.byteLength(value, 'utf8') <= 72;
}

/**
 * Normalise an Indian / international phone number to E.164.
 * Returns '' for unrecognisable input.
 */
function normalizePhone(value, defaultCountryCode) {
  const cc = defaultCountryCode || process.env.TWILIO_DEFAULT_COUNTRY_CODE || '+91';
  let phone = String(value || '').trim();
  if (!phone) return '';
  if (phone.startsWith('+'))
    return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return cc + digits;
  if (digits.length >= 11 && digits.length <= 15) return '+' + digits;
  return '';
}

/**
 * Server-side validation of an order submitted by a staff/billing user.
 * Returns true only when every price, total, tax, and payment field is
 * internally consistent with the current menu and inventory.
 *
 * `tableSetup`: the restaurant's AC charge, which a dine-in bill may carry.
 * `saved`: the order as the server has it. Its lines were checked when they were added, so a price that has
 * changed on the menu since then, or a dish that is sold out now, does not stop the bill.
 */
function validStaffOrder(order, menu, inventory = [], { tableSetup, saved } = {}) {
  if (
    !order || typeof order !== 'object' ||
    !String(order.id || '').trim() || String(order.id).length > 80 ||
    !['Dine-in', 'Delivery', 'Pick Up', 'Takeaway'].includes(order.type) ||
    !Array.isArray(order.items) || !order.items.length || order.items.length > 100
  ) return false;

  if (
    String(order.customer || '').length > 120 ||
    String(order.customerPhone || '').length > 32 ||
    String(order.address || '').length > 500 ||
    String(order.notes || '').length > 1000 ||
    String(order.source || '').length > 40 ||
    String(order.externalOrderId || '').length > 100 ||
    String(order.table || '').length > 100
  ) return false;

  const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
  const near = (a, b) => Number.isFinite(Number(a)) && Math.abs(Number(a) - b) < 0.011;

  const lineKey = l => [l.menuItemId, l.variant, l.size, l.style, l.price, l.name, Boolean(l.taxExempt),
    (Array.isArray(l.addOns) ? l.addOns.map(x => x.id).sort().join(',') : '')].map(x => String(x ?? '')).join('|');
  const savedLines = new Set((saved?.items || []).map(lineKey));

  let subtotal = 0, taxable = 0, expectedCost = 0;

  const recipeCostComplete = order.items.every(line => {
    const recipe = menu.find(x => x.id === line.menuItemId)?.recipe || [];
    return recipe.length > 0 &&
      recipe.every(part => Number(inventory.find(i => i.id === part.inventoryId)?.cost || 0) > 0);
  });

  for (const line of order.items) {
    const item       = menu.find(x => x.id === line.menuItemId);
    const quantity   = Number(line.quantity);
    const price      = Number(line.price);
    const size       = String(line.size || 'regular').toLowerCase();
    const variantKey = String(line.variant || '').toLowerCase();

    if (
      !Number.isInteger(quantity) || quantity < 1 || quantity > 100 ||
      !Number.isFinite(price) || price < 0
    ) return false;

    if (savedLines.has(lineKey(line))) {
      subtotal += price * quantity;
      if (!line.taxExempt) taxable += price * quantity;
      for (const part of item?.recipe || []) {
        const ingredient = inventory.find(x => x.id === part.inventoryId);
        if (ingredient)
          expectedCost += Number(part.quantity || 0) * quantity *
            (size === 'half' ? 0.5 : 1) * Number(ingredient.cost || 0);
      }
      continue;
    }

    if (!item || item.available === false) return false;

    if (Array.isArray(item.channels) && !item.channels.includes(order.type)) return false;

    const variantObj = Array.isArray(item.variants) && variantKey
      ? item.variants.find(v => String(v.key || '').toLowerCase() === variantKey)
      : null;

    let addOnTotal = 0;
    for (const selected of Array.isArray(line.addOns) ? line.addOns : []) {
      const allowed = (item.addOns || []).find(x => x.id === selected.id);
      if (!allowed || selected.name !== allowed.name || !near(selected.price, Number(allowed.price))) return false;
      addOnTotal += Number(allowed.price);
    }

    const base = variantObj
      ? (size === 'half' ? Number(variantObj.half)
        : size === 'full' ? Number(variantObj.full)
        : size === 'regular' ? Number(variantObj.price ?? variantObj.full ?? variantObj.half)
        : NaN)
      : (item.prices ? Number(item.prices[size]) : size === 'regular' ? Number(item.price) : NaN);

    const cheese   = Boolean(line.cheese);
    const expected = base + addOnTotal + (cheese ? Number(item.cheeseExtra || 0) : 0);

    // AC tables may have their own prices.
    const acBase = order.type !== 'Dine-in' ? null
      : variantObj
        ? (size === 'half' ? variantObj.acHalf : size === 'full' ? variantObj.acFull : variantObj.acPrice ?? variantObj.acFull)
        : item.acPrice;
    const isAcPrice = acBase != null && near(price, Number(acBase) + expected - base);

    if (
      !Number.isFinite(base) || !Number.isFinite(expected) ||
      !(near(price, expected) || isAcPrice) ||
      String(line.name || '') !== String(item.name || '') ||
      Boolean(line.taxExempt) !== Boolean(item.taxExempt)
    ) return false;

    const lineTotal = price * quantity;
    subtotal += lineTotal;
    if (!item.taxExempt) taxable += lineTotal;

    for (const part of item.recipe || []) {
      const ingredient = inventory.find(x => x.id === part.inventoryId);
      if (ingredient)
        expectedCost += Number(part.quantity || 0) * quantity *
          (size === 'half' ? 0.5 : 1) * Number(ingredient.cost || 0);
    }
  }

  if (!near(order.subtotal, round2(subtotal))) return false;

  const rate  = Number(order.taxRate);
  const value = Number(order.discount);
  const type  = String(order.discountType || '');

  if (
    !Number.isFinite(rate) || rate < 0 || rate > 100 ||
    !Number.isFinite(value) || value < 0 ||
    (type === 'percent' && value > 100) ||
    !['amount', 'percent', 'bogo', 'complimentary'].includes(type)
  ) return false;

  const discount =
    type === 'bogo'
      ? Math.min(subtotal, order.items.reduce(
          (sum, x) => sum + Math.floor(Number(x.quantity) / 2) * Number(x.price), 0))
      : type === 'complimentary'
        ? subtotal
        : Math.min(subtotal,
            type === 'percent' ? subtotal * Math.min(value, 100) / 100 : value);

  const tax   = round2(Math.max(0, taxable - (subtotal ? discount * taxable / subtotal : 0)) * rate / 100);
  const charges = Array.isArray(order.extraCharges) ? order.extraCharges : [];
  const setUp = { type: tableSetup?.acChargeType === 'amount' ? 'amount' : 'percent', value: Number(tableSetup?.acChargeValue) || 0 };
  const isCharge = c => c && ((c.type === setUp.type && Number(c.value) === setUp.value) ||
    (saved?.acCharge && c.type === saved.acCharge.type && Number(c.value) === Number(saved.acCharge.value)));
  const acCharge = order.type === 'Dine-in' && isCharge(order.acCharge) ? Number(order.acCharge.value) : 0;
  const acAmount = order.acCharge?.type === 'amount' ? acCharge : Math.round(subtotal * acCharge / 100);
  const savedCharges = (saved?.extraCharges || []).filter(c => c?.kind !== 'ac').map(c => JSON.stringify(c));
  if (
    charges.length > 10 ||
    charges.filter(c => c?.kind === 'ac').length > 1 ||
    charges.some(c => c?.kind === 'ac'
      ? !acCharge || !near(c.amount, acAmount)
      : !savedCharges.includes(JSON.stringify(c)))
  ) return false;

  const total = round2(subtotal - discount + tax + charges.reduce((n, c) => n + Number(c.amount || 0), 0));
  const paid  = Number(order.amountPaid);

  // For 'percent' type, order.discount stores the percentage (e.g. 10 for 10%),
  // not the rupee amount — correctness is proven by taxAmount and total checks below.
  // For all other types, order.discount is the rupee discount amount.
  const discountFieldOk = type === 'percent' || near(order.discount, round2(discount));

  if (
    !discountFieldOk ||
    !near(order.taxAmount, tax) ||
    !near(order.total, total) ||
    typeof order.amountPaid !== 'number' ||
    !Number.isFinite(paid) || paid < 0 || paid > total + 0.01 ||
    !near(order.costOfGoods, round2(expectedCost)) ||
    Boolean(order.recipeCostComplete) !== recipeCostComplete
  ) return false;

  const paymentParts = Array.isArray(order.paymentParts) ? order.paymentParts : [];
  const partMethods  = ['Cash', 'UPI', 'Due', 'Other', 'Card', 'Bank transfer', 'Part'];

  if (
    paymentParts.length > 10 ||
    paymentParts.some(x =>
      !x || !Number.isFinite(Number(x.amount)) || Number(x.amount) <= 0 ||
      !partMethods.includes(x.method)) ||
    (paymentParts.length && !near(paymentParts.reduce((n, x) => n + Number(x.amount), 0), paid)) ||
    (paid > 0 && paid < total && !paymentParts.length)
  ) return false;

  const payment = total <= 0 || paid >= total ? 'Paid' : paid > 0 ? 'Partial' : 'Pending';

  if (
    order.payment !== payment ||
    !['Pending', 'Partial', 'Paid'].includes(order.payment) ||
    !['Cash', 'UPI', 'Due', 'Other', 'Card', 'Part', 'Split', 'Bank transfer'].includes(order.paymentMethod)
  ) return false;

  // An order can be taken and finished while the device is offline, so it may arrive closed or cancelled.
  const done = order.posStatus === 'closed' || order.posStatus === 'cancelled';
  return ['Held', 'Received', ...(done ? ['Served', 'Delivered', 'Cancelled'] : []), ...(saved ? ['Preparing', 'Ready'] : [])].includes(order.status);
}

module.exports = { passwordIsValid, normalizePhone, validStaffOrder };
