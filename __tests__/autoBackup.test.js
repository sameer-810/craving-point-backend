const B = require('../lib/autoBackup');

describe('auto backup', () => {
  test('starts at 2 AM India time and schedules the next day after the window opens', () => {
    expect(B.backupWindow(new Date('2026-12-22T20:29:59Z'))).toMatchObject({
      due: false, nextAt: new Date('2026-12-22T20:30:00Z'),
    });
    expect(B.backupWindow(new Date('2026-12-22T20:30:00Z'))).toMatchObject({
      due: true, nextAt: new Date('2026-12-23T20:30:00Z'),
    });
    expect(B.backupWindow(new Date('2026-12-23T18:30:00Z')).due).toBe(false);
  });
  test('uses the restaurant time and rejects invalid times', () => {
    expect(B.validBackupTime('23:59')).toBe(true);
    for (const time of ['24:00', '2:00', '12:60', '', null]) expect(B.validBackupTime(time)).toBe(false);
    expect(B.backupWindow(new Date('2026-12-23T12:59:00Z'), '18:30')).toMatchObject({
      due: false, nextAt: new Date('2026-12-23T13:00:00Z'),
    });
    expect(B.backupWindow(new Date('2026-12-23T13:00:00Z'), '18:30').due).toBe(true);
    expect(B.backupWindow(new Date('2026-12-23T13:00:00Z'), 'invalid').due).toBe(true);
  });
  test('india date rolls over at midnight IST, not UTC', () => {
    expect(B.indiaDate(new Date('2026-12-16T18:29:00Z'))).toBe('2026-12-16');
    expect(B.indiaDate(new Date('2026-12-16T18:31:00Z'))).toBe('2026-12-17');
  });

  test('backup file matches the app format and leaves out staff', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const b = B.buildBackup({ id: 'r1', name: 'Al Farooq & Sons' }, { orders: [{ id: 1 }, { id: 2 }], menu: [], staff: [{ id: 's' }] }, now);
    const parsed = JSON.parse(b.json);
    expect(parsed).toMatchObject({ app: 'al-farooq-pos', kind: 'backup', version: 1, owner: 'r1', orderCount: 2 });
    expect(parsed.data.staff).toBeUndefined();
    expect(Array.isArray(parsed.data.orders)).toBe(true);
    expect(b.filename).toBe('CravingPoint-Backup-Al-Farooq-Sons-2026-12-16.json');
    expect(b.bytes).toBeGreaterThan(0);
  });

  test('backup works when the data has no orders yet', () => {
    const b = B.buildBackup({ id: 'r1', name: 'X' }, null);
    expect(JSON.parse(b.json).data).toEqual({});
    expect(b.orderCount).toBe(0);
  });

  test('email subject and body', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const b = B.buildBackup({ id: 'r1', name: 'Shop' }, { orders: [] }, now);
    const m = B.backupEmail({ name: 'Shop' }, b, now);
    expect(m.subject).toBe('Craving Point POS backup – Shop – 2026-12-16');
    expect(m.text).toContain(b.filename);
  });

  test('isEmail', () => {
    expect(B.isEmail('name@gmail.com')).toBe(true);
    expect(B.isEmail('bad')).toBe(false);
    expect(B.isEmail('')).toBe(false);
  });
});

describe('backupHealth', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  test('nothing when the server sender is not set up', () => {
    expect(B.backupHealth({}, false, now)).toBeNull();
  });
  test('asks for an email when none is set', () => {
    expect(B.backupHealth({}, true, now).ok).toBe(false);
  });
  test('ok when sent recently, warning when failing for 2+ days', () => {
    expect(B.backupHealth({ backupEmail: 'a@b.co', lastAutoBackupAt: new Date('2026-12-16T20:00:00Z'), lastAutoBackupError: 'x' }, true, now).ok).toBe(true);
    const h = B.backupHealth({ backupEmail: 'a@b.co', lastAutoBackupAt: new Date('2026-12-10T20:00:00Z'), lastAutoBackupError: 'auth failed' }, true, now);
    expect(h.ok).toBe(false);
    expect(h.message).toMatch(/not been sent since/);
  });
});

describe('verified archival', () => {
  const snapshot = {
    _id: 'state',
    rev: 12,
    data: { orders: [{ id: 'old', createdAt: '2026-10-01T10:00:00Z', posStatus: 'closed', paid: true, total: 100 }] },
  };
  const today = '2026-12-22';

  test('missing or mismatched destination revision never changes the database', async () => {
    const states = { replaceOne: jest.fn() };
    const restaurants = { updateOne: jest.fn() };
    expect(await B.archiveVerifiedSnapshot(states, restaurants, 'r1', snapshot, today, 12, 11)).toBe(false);
    expect(states.replaceOne).not.toHaveBeenCalled();
    expect(restaurants.updateOne).not.toHaveBeenCalled();
  });

  test('concurrent writes prevent archival and a verified revision retains totals', async () => {
    const states = { replaceOne: jest.fn().mockResolvedValueOnce({ matchedCount: 0 }).mockResolvedValueOnce({ matchedCount: 1 }) };
    const restaurants = { updateOne: jest.fn() };
    expect(await B.archiveVerifiedSnapshot(states, restaurants, 'r1', snapshot, today, 12, 12)).toBe(false);
    expect(restaurants.updateOne).not.toHaveBeenCalled();
    expect(await B.archiveVerifiedSnapshot(states, restaurants, 'r1', snapshot, today, 12, 12)).toBe(true);
    expect(states.replaceOne.mock.calls[1][0]).toEqual({ _id: 'state', rev: 12 });
    expect(states.replaceOne.mock.calls[1][1].data.orders).toEqual([]);
    expect(states.replaceOne.mock.calls[1][1].data.dailySummaries['2026-10-01'].total.amount).toBe(100);
  });
});
