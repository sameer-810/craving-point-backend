'use strict';

const crypto = require('node:crypto');
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const GMAIL_SEND = 'https://www.googleapis.com/auth/gmail.send';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function config(env = process.env) {
  const clientId = env.GOOGLE_DRIVE_CLIENT_ID;
  const clientSecret = env.GOOGLE_DRIVE_CLIENT_SECRET;
  const redirectUri = env.GOOGLE_DRIVE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) return null;
  try {
    const url = new URL(redirectUri);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/api/backup/drive/callback') return null;
  } catch { return null; }
  return { clientId, clientSecret, redirectUri };
}

function authorization(config, state, verifier) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
    scope: [SCOPE, GMAIL_SEND, 'openid', 'email'].join(' '), access_type: 'offline', prompt: 'consent', state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

function tokenKey(secret) {
  return crypto.createHmac('sha256', secret).update('craving-point-drive-backup-v1').digest();
}

/** Refresh tokens remain encrypted in the server-side tenant's connection record. */
function sealToken(token, secret, restaurantId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  cipher.setAAD(Buffer.from(String(restaurantId)));
  const encoded = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encoded].map(b => b.toString('base64url')).join('.');
}

function openToken(value, secret, restaurantId) {
  const [iv, tag, encoded] = String(value).split('.').map(v => Buffer.from(v, 'base64url'));
  const cipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(secret), iv);
  cipher.setAAD(Buffer.from(String(restaurantId)));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encoded), cipher.final()]).toString('utf8');
}

async function tokenRequest(cfg, params) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...params }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw Error('Google Drive authorization failed. Reconnect the Google account.');
  return response.json();
}

const exchange = (cfg, code, verifier) => tokenRequest(cfg, {
  grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri, code_verifier: verifier,
});
async function accessToken(cfg, refreshToken) {
  const result = await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!result.access_token) throw Error('Google Drive access is unavailable. Reconnect the Google account.');
  return result.access_token;
}

async function request(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw Error(`Google Drive returned HTTP ${response.status}.`);
  return response;
}

async function gmailAccount(token) {
  const result = await (await request('https://openidconnect.googleapis.com/v1/userinfo', token)).json();
  if (result.email_verified !== true || typeof result.email !== 'string') throw Error('Google did not verify the sender email address.');
  return result.email;
}

async function sendGmail(token, message) {
  const result = await (await request('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: message.toString('base64url') }),
  })).json();
  if (!result.id) throw Error('Gmail did not confirm the backup email.');
  return result.id;
}

const tenant = restaurantId => sha256(restaurantId).slice(0, 32);
const property = (key, value) => `appProperties has { key='${key}' and value='${value}' }`;
async function files(token, restaurantId, kind, extra = []) {
  const url = new URL(DRIVE);
  url.search = new URLSearchParams({
    q: ['trashed = false', property('posRestaurant', tenant(restaurantId)), property('posKind', kind), ...extra].join(' and '),
    fields: 'files(id,name,createdTime,size,appProperties)',
    pageSize: '100',
    orderBy: 'createdTime desc',
  }).toString();
  const result = await (await request(url, token)).json();
  return Array.isArray(result.files) ? result.files : [];
}

async function folder(token, restaurantId) {
  const existing = await files(token, restaurantId, 'folder');
  if (existing[0]?.id) return existing[0].id;
  const result = await (await request(`${DRIVE}?fields=id`, token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Craving Point POS backups', mimeType: 'application/vnd.google-apps.folder',
      appProperties: { posRestaurant: tenant(restaurantId), posKind: 'folder' },
    }),
  })).json();
  if (!result.id) throw Error('Google Drive did not create the backup folder.');
  return result.id;
}

/** A Drive backup is immutable and idempotent for this tenant/day/database revision. */
async function uploadBackup(token, restaurantId, backup, day, rev) {
  const revision = String(Number(rev) || 0);
  const existing = await files(token, restaurantId, 'backup', [property('posDay', day), property('posRev', revision)]);
  const complete = existing.find(file => file.id && Number(file.size) === backup.bytes);
  if (complete) return complete.id;
  const parent = await folder(token, restaurantId);
  const session = await request(`${UPLOAD}?uploadType=resumable&fields=id,size`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/json', 'X-Upload-Content-Length': String(backup.bytes) },
    body: JSON.stringify({
      name: backup.filename.replace(/\.json$/, `-r${revision}.json`),
      mimeType: 'application/json', parents: [parent],
      appProperties: { posRestaurant: tenant(restaurantId), posKind: 'backup', posDay: day, posRev: revision },
    }),
  });
  const location = new URL(session.headers.get('Location') || '');
  if (location.protocol !== 'https:' || !['www.googleapis.com', 'upload.googleapis.com'].includes(location.hostname)) throw Error('Google Drive returned an invalid upload URL.');
  const result = await (await request(location, token, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'Content-Length': String(backup.bytes) },
    body: backup.json,
  })).json();
  if (!result.id || Number(result.size) !== backup.bytes) throw Error('Google Drive did not confirm the complete backup.');
  return result.id;
}

async function latest(token, restaurantId) {
  const existing = await files(token, restaurantId, 'backup');
  const file = existing[0];
  if (!file) return null;
  const result = await (await request(`${DRIVE}/${encodeURIComponent(file.id)}?alt=media`, token)).json();
  if (result?.app !== 'al-farooq-pos' || result.owner !== restaurantId || result.kind !== 'backup' || result.version !== 1 ||
      !Array.isArray(result.data?.orders) || !Array.isArray(result.data?.menu)) {
    throw Error('The Drive file is not a valid backup for this restaurant.');
  }
  return result;
}

module.exports = { config, authorization, sha256, sealToken, openToken, exchange, accessToken, uploadBackup, latest, gmailAccount, sendGmail, GMAIL_SEND, DRIVE_SCOPE: SCOPE };
