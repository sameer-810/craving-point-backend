const L = require('../lib/appLock');
const secret = 'test-only-secret-that-is-at-least-32-characters';
const user = { sid: 'session-1', role: 'restaurant_admin', restaurantId: 'restaurant-1' };
test('PINs are six digits, hashed with a secret, and never exposed in status', async () => {
  expect(L.validPin('001234')).toBe(true);
  expect(L.validPin('1234')).toBe(true);
  for (const pin of ['12345', '1234567', 'abcdef', 123456]) expect(L.validPin(pin)).toBe(false);
  expect(L.temporaryPin()).toMatch(/^\d{6}$/);
  const pinHash = await L.hashPin('001234', secret);
  expect(pinHash).not.toContain('001234');
  expect(await L.verifyPin('001234', pinHash, secret)).toBe(true);
  expect(await L.verifyPin('001235', pinHash, secret)).toBe(false);
  expect(await L.verifyPin('001234', pinHash, secret + 'other')).toBe(false);
  expect(L.publicLock({ enabled: true, temporary: true, version: 2, pinHash }))
    .toEqual({ enabled: true, temporary: true, version: 2 });
});
test('grants are bound to the session, restaurant, role and PIN version', () => {
  const lock = { enabled: true, temporary: false, version: 4 };
  const { proof } = L.issueProof(user, 4, secret);
  expect(L.acceptsProof(proof, user, lock, secret)).toBe(true);
  for (const other of [{ sid: 'other' }, { restaurantId: 'other' }, { role: 'restaurant_staff' }, { staffId: 'other' }])
    expect(L.acceptsProof(proof, { ...user, ...other }, lock, secret)).toBe(false);
  expect(L.acceptsProof(proof, user, { ...lock, version: 5 }, secret)).toBe(false);
  expect(L.acceptsProof(proof, user, { ...lock, temporary: true }, secret)).toBe(false);
  expect(L.acceptsProof('bad', user, lock, secret)).toBe(false);
  expect(L.acceptsProof(null, user, { enabled: false }, secret)).toBe(true);
});
