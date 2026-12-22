// Isolated Mongo substitute for the app-lock HTTP/browser test. Never used by the server normally.
if (process.env.CRAVING_LOCK_TEST !== '1') throw Error('Test fixture requires CRAVING_LOCK_TEST=1');
const Module = require('node:module');
const bcrypt = require('bcryptjs');
const originalLoad = Module._load;
const collections = new Map();
const clone = value => value == null ? value : structuredClone(value);
const pathGet = (obj, path) => path.split('.').reduce((v, key) => v?.[key], obj);
const pathSet = (obj, path, value) => {
  const keys = path.split('.');
  const last = keys.pop();
  const parent = keys.reduce((v, key) => v[key] ??= {}, obj);
  parent[last] = clone(value);
};
function matches(doc, query) {
  return Object.entries(query).every(([key, value]) => {
    if (key === '$or') return value.some(q => matches(doc, q));
    const actual = pathGet(doc, key);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('$gt' in value) return actual > value.$gt;
      if ('$exists' in value) return (actual !== undefined) === value.$exists;
    }
    return actual === value || (value === null && actual === undefined);
  });
}
class Collection {
  constructor(rows = []) { this.rows = rows; }
  async createIndex() { return 'test-index'; }
  async findOne(query) { return clone(this.rows.find(row => matches(row, query)) ?? null); }
  find(query) {
    const rows = this.rows.filter(row => matches(row, query)).map(clone);
    return {
      sort() { return this; },
      async toArray() { return rows; },
      async *[Symbol.asyncIterator]() { yield* rows; },
    };
  }
  aggregate() { return this.find({}); }
  async countDocuments() { return this.rows.length; }
  async insertOne(row) { this.rows.push({ _id: crypto.randomUUID(), ...clone(row) }); return { acknowledged: true }; }
  async deleteOne(query) {
    const i = this.rows.findIndex(row => matches(row, query));
    if (i >= 0) this.rows.splice(i, 1);
    return { deletedCount: Number(i >= 0) };
  }
  async updateOne(query, update) {
    const row = this.rows.find(item => matches(item, query));
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    for (const [key, value] of Object.entries(update.$set || {})) pathSet(row, key, value);
    for (const [key, value] of Object.entries(update.$inc || {})) pathSet(row, key, (pathGet(row, key) || 0) + value);
    return { matchedCount: 1, modifiedCount: 1 };
  }
  async findOneAndUpdate(query) {
    let row = this.rows.find(item => matches(item, query));
    if (!row) { row = { ...query, count: 0 }; this.rows.push(row); }
    row.count++;
    row.expiresAt = new Date(Date.now() + 900000);
    return clone(row);
  }
}
const passwordHash = bcrypt.hashSync('LockTestPassword123!', 4);
collections.set('restaurants', new Collection([{
  _id: 'restaurant-test', id: 'lock-test', name: 'Lock Test Restaurant',
  ownerName: 'Test Owner', email: 'owner@lock.test', username: 'lockowner',
  passwordHash, active: true, plan: 'full', tokenVersion: 0,
}]));
collections.set('restaurant_state', new Collection([{
  _id: 'state-test', restaurantId: 'lock-test', rev: 1,
  data: { menu: [{ id: 'qa-dish', name: 'Test dish', price: 100 }], inventory: [], orders: [], expenses: [] },
}]));
class TestMongoClient {
  async connect() {}
  db() { return { collection(name) {
    if (!collections.has(name)) collections.set(name, new Collection());
    return collections.get(name);
  } }; }
}
Module._load = function(name, parent, ...args) {
  const result = originalLoad.call(this, name, parent, ...args);
  return name === 'mongodb' ? { ...result, MongoClient: TestMongoClient } : result;
};
