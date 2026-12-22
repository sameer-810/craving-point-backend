const D = require('../lib/driveBackup');
const B = require('../lib/autoBackup');

const restaurant = { id: 'tenant-one', name: 'Craving Point' };
const cfg = { clientId: 'test-client', clientSecret: 'test-secret', redirectUri: 'https://api.example.com/api/backup/drive/callback' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

afterEach(() => jest.restoreAllMocks());

test('OAuth requests only application-created Drive files and uses offline access with PKCE', () => {
  const url = new URL(D.authorization(cfg, 'state', 'verifier'));
  expect(url.hostname).toBe('accounts.google.com');
  expect(url.searchParams.get('scope').split(' ')).toEqual(expect.arrayContaining(['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/gmail.send']));
  expect(url.searchParams.get('access_type')).toBe('offline');
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('state')).toBe('state');
  expect(url.searchParams.has('client_secret')).toBe(false);
  expect(D.config({ GOOGLE_DRIVE_CLIENT_ID: 'x', GOOGLE_DRIVE_CLIENT_SECRET: 'y', GOOGLE_DRIVE_REDIRECT_URI: 'http://example.com/api/backup/drive/callback' })).toBeNull();
});

test('encrypted refresh tokens are tenant-bound and decrypt only with the server secret', () => {
  const secret = 'a-test-secret-at-least-thirty-two-characters';
  const sealed = D.sealToken('testing-google-token', secret, restaurant.id);
  expect(sealed).not.toContain('testing-google-token');
  expect(D.openToken(sealed, secret, restaurant.id)).toBe('testing-google-token');
  expect(() => D.openToken(sealed, secret, 'another-restaurant')).toThrow();
  expect(() => D.openToken(sealed, 'another-secret', restaurant.id)).toThrow();
});

test('daily Drive upload creates a tenant folder and verifies the exact backup byte count', async () => {
  const backup = B.buildBackup(restaurant, { orders: [], menu: [{ image: 'https://res.cloudinary.com/test/image/upload/meal.jpg' }] });
  const fetcher = jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(json({ files: [] }))
    .mockResolvedValueOnce(json({ files: [] }))
    .mockResolvedValueOnce(json({ id: 'folder' }))
    .mockResolvedValueOnce(new Response(null, { status: 200, headers: { Location: 'https://www.googleapis.com/upload/session' } }))
    .mockResolvedValueOnce(json({ id: 'backup', size: String(backup.bytes) }));
  await expect(D.uploadBackup('access', restaurant.id, backup, '2026-12-22', 7)).resolves.toBe('backup');
  expect(fetcher.mock.calls[0][0].searchParams.get('q')).toContain('posRestaurant');
  const metadata = JSON.parse(fetcher.mock.calls[3][1].body);
  expect(metadata.parents).toEqual(['folder']);
  expect(metadata.appProperties.posRev).toBe('7');
  expect(fetcher.mock.calls[4][1].body).toBe(backup.json);
});

test('rejects a truncated or different-tenant backup and accepts an untouched one', async () => {
  const fetcher = jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(json({ files: [{ id: 'file' }] }))
    .mockResolvedValueOnce(json({ app: 'al-farooq-pos', owner: 'other', kind: 'backup', version: 1, data: { orders: [], menu: [] } }))
    .mockResolvedValueOnce(json({ files: [{ id: 'file' }] }))
    .mockResolvedValueOnce(json({ app: 'al-farooq-pos', owner: restaurant.id, kind: 'backup', version: 1, data: { orders: [], menu: [] } }));
  await expect(D.latest('access', restaurant.id)).rejects.toThrow('valid backup');
  await expect(D.latest('access', restaurant.id)).resolves.toMatchObject({ owner: restaurant.id });
  expect(fetcher).toHaveBeenCalledTimes(4);
});

test('Gmail sends a raw MIME backup over HTTPS without SMTP', async () => {
  const fetcher = jest.spyOn(global, 'fetch').mockResolvedValueOnce(json({ id: 'mail' }));
  const attachment = Buffer.from('From: owner@example.com\r\nTo: backup@example.com\r\n\r\nBackup');
  await expect(D.sendGmail('access', attachment)).resolves.toBe('mail');
  expect(fetcher.mock.calls[0][0]).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  expect(JSON.parse(fetcher.mock.calls[0][1].body).raw).toBe(attachment.toString('base64url'));
});
