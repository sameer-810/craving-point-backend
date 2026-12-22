const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const validPin = pin => typeof pin === 'string' && /^(?:\d{4}|\d{6})$/.test(pin);
const temporaryPin = () => crypto.randomInt(1000000).toString().padStart(6, '0');
const publicLock = lock => ({
  enabled: lock?.enabled === true,
  temporary: lock?.enabled === true && lock?.temporary === true,
  version: Number(lock?.version || 0)
});
const material = (pin, secret) => crypto.createHmac('sha256', secret).update('management-pin:' + pin).digest('hex');
const hashPin = (pin, secret) => bcrypt.hash(material(pin, secret), 10);
const verifyPin = (pin, hash, secret) => validPin(pin) && typeof hash === 'string'
  ? bcrypt.compare(material(pin, secret), hash) : Promise.resolve(false);
function issueProof(user, version, secret) {
  const expiresIn = 1800;
  return {
    proof: jwt.sign({ kind: 'management-unlock', sid: user.sid, role: user.role,
      restaurantId: user.restaurantId, staffId: user.staffId || '', version }, secret,
    { expiresIn, issuer: 'craving-point-management' }),
    expiresAt: Date.now() + expiresIn * 1000
  };
}
function acceptsProof(proof, user, lock, secret) {
  if (!lock?.enabled) return true;
  if (!proof || lock.temporary) return false;
  try {
    const p = jwt.verify(proof, secret, { issuer: 'craving-point-management', algorithms: ['HS256'] });
    return p.kind === 'management-unlock' && Boolean(user.sid) && p.sid === user.sid &&
      p.role === user.role && p.restaurantId === user.restaurantId &&
      p.staffId === (user.staffId || '') && p.version === Number(lock.version || 0);
  } catch { return false; }
}
module.exports = { validPin, temporaryPin, publicLock, hashPin, verifyPin, issueProof, acceptsProof };
