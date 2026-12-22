const S = require('../lib/subscription');

const now = new Date('2026-12-16T10:00:00Z');

describe('subscriptionOf', () => {
  test('restaurants without a plan are on the full plan and never locked', () => {
    expect(S.subscriptionOf({}, now)).toEqual({ plan: 'full', trialEndsAt: null, endsAt: null, locked: false, daysLeft: null, message: '' });
    expect(S.subscriptionOf({ plan: 'full' }, now).locked).toBe(false);
  });

  test('an active trial shows the days left', () => {
    const r = { plan: 'trial', trialEndsAt: new Date(now.getTime() + 3.5 * S.DAY) };
    expect(S.subscriptionOf(r, now)).toMatchObject({ plan: 'trial', locked: false, daysLeft: 4 });
  });

  test('a trial past its end date is locked', () => {
    const r = { plan: 'trial', trialEndsAt: new Date(now.getTime() - 1000) };
    expect(S.subscriptionOf(r, now)).toMatchObject({ locked: true, daysLeft: 0 });
  });

  test('a trial with no or a broken end date is locked', () => {
    expect(S.subscriptionOf({ plan: 'trial' }, now).locked).toBe(true);
    expect(S.subscriptionOf({ plan: 'trial', trialEndsAt: 'nonsense' }, now).locked).toBe(true);
  });
});

describe('days', () => {
  test('inactive subscriptions require an activation code', () => {
    expect(S.subscriptionOf({ plan: 'inactive' }, now)).toMatchObject({ locked: true, daysLeft: 0 });
    expect(S.extendFrom({ plan: 'inactive', trialEndsAt: new Date(now.getTime() + S.DAY) }, now)).toBe(now);
  });

  test('paid subscription locks at its end date with a renew message', () => {
    const p = S.paidFields(30, now);
    expect(p.plan).toBe('paid');
    expect(S.subscriptionOf(p, now)).toMatchObject({ plan: 'paid', locked: false, daysLeft: 30 });
    const ended = S.subscriptionOf(p, new Date(now.getTime() + 31 * S.DAY));
    expect(ended.locked).toBe(true);
    expect(ended.message).toMatch(/subscription has ended/);
  });

  test('blocked locks at once; unknown plans count as lifetime', () => {
    expect(S.subscriptionOf({ plan: 'blocked' }, now)).toMatchObject({ locked: true, message: expect.stringMatching(/inactive/) });
    expect(S.subscriptionOf({ plan: 'weird' }, now).locked).toBe(false);
    expect(S.extendFrom({ plan: 'blocked', trialEndsAt: new Date(now.getTime() + 9 * S.DAY) }, now)).toBe(now);
  });


  test('extensions add to the later of now and the current end', () => {
    const future = new Date(now.getTime() + 2 * S.DAY);
    expect(S.extendFrom({ trialEndsAt: future }, now)).toEqual(future);
    expect(S.extendFrom({ trialEndsAt: new Date(now.getTime() - S.DAY) }, now)).toEqual(now);
    expect(S.extendFrom({}, now)).toEqual(now);
  });
});

describe('activation codes', () => {
  test('codes look like XXXXX-XXXXX without confusing characters', () => {
    for (let i = 0; i < 50; i++) expect(S.newActivationCode()).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  });

  test('a code matches its hash regardless of case, spaces and dashes', () => {
    const code = S.newActivationCode();
    const hash = S.hashCode(code);
    expect(S.codeMatches(code, hash)).toBe(true);
    expect(S.codeMatches(code.toLowerCase().replace('-', ' '), hash)).toBe(true);
    expect(S.codeMatches(S.newActivationCode(), hash)).toBe(false);
    expect(S.codeMatches('', hash)).toBe(false);
    expect(S.codeMatches(code, '')).toBe(false);
  });
});

test('calendar subscriptions clamp month ends and preserve the time', () => {
  expect(S.paidMonths(1, new Date('2028-01-31T12:34:56Z')).trialEndsAt.toISOString()).toBe('2028-02-29T12:34:56.000Z');
  expect(S.paidMonths(3, new Date('2027-01-31T12:34:56Z')).trialEndsAt.toISOString()).toBe('2027-04-30T12:34:56.000Z');
  expect(S.paidMonths(12, new Date('2028-02-29T12:34:56Z')).trialEndsAt.toISOString()).toBe('2029-02-28T12:34:56.000Z');
});

test('inactive and expired subscriptions require activation while existing lifetime stays active', () => {
  expect(S.subscriptionOf({ plan: 'inactive' }, now).locked).toBe(true);
  expect(S.subscriptionOf(S.paidFields(1, now), new Date(now.getTime() + S.DAY)).locked).toBe(true);
  expect(S.subscriptionOf({ plan: 'full' }, now).locked).toBe(false);
});
