require('dotenv').config();
const express = require('express'),
  cors = require('cors'),
  helmet = require('helmet'),
  jwt = require('jsonwebtoken'),
  bcrypt = require('bcryptjs'),
  {
    MongoClient
  } = require('mongodb'),
  crypto = require('crypto');
const clientIp = require('./lib/clientIp');
const asyncRoute = require('./lib/asyncRoute');
const QRCode = require('qrcode');
const mongoSanitize = require('express-mongo-sanitize');
const cloudinary = require('cloudinary').v2;
const multer = require('multer');
const {
  Readable
} = require('stream');
const {
  applyOwnerSave,
  parseImageDataUrl,
  moveEmbeddedImages
} = require('./lib/stateSync');
const { applyStaffSave, staffView } = require('./lib/staffSave');
const subscription = require('./lib/subscription');
const autoBackup = require('./lib/autoBackup');
const driveBackup = require('./lib/driveBackup');
const { catalogSources, applyCatalogLinks } = require('./lib/catalogPhotos');
const { GENERATED_MENU_PHOTOS, applyGeneratedPhotoAliases } = require('./lib/generatedMenuPhotos');
const path = require('path');
const dailySummary = require('./lib/dailySummary');
const appLock = require('./lib/appLock');
const nodemailer = require('nodemailer');
const app = express(),
  required = ['MONGODB_URI', 'JWT_SECRET', 'PLATFORM_ADMIN_EMAIL', 'PLATFORM_ADMIN_PASSWORD', 'FRONTEND_ORIGIN'];
for (const k of required) if (!process.env[k]) {
  console.error(`Missing environment variable: ${k}`);
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be at least 32 characters.');
  process.exit(1);
}
function isCloudinaryConfigured() {
  return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
}
const allowedOrigins = [...new Set([
  ...process.env.FRONTEND_ORIGIN.split(',').map(x => x.trim().replace(/\/+$/, '')).filter(Boolean),
  'https://craving-point-frontend.vercel.app'
])];
if (!allowedOrigins.length || allowedOrigins.includes('*') || allowedOrigins.some(x => {
  try {
    const u = new URL(x);
    return u.origin !== x || u.username || u.password || u.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && u.hostname === 'localhost');
  } catch {
    return true;
  }
})) {
  console.error('FRONTEND_ORIGIN must contain exact HTTPS origins (wildcards and URL paths are not allowed).');
  process.exit(1);
}
if (isCloudinaryConfigured()) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}
const mongo = new MongoClient(process.env.MONGODB_URI);
let db, restaurants, states, staffAccounts, securityLimits, sessions, menuImages, driveConnections, driveOAuthStates, catalogImages;
/* Trust one hop of reverse proxy (Render, Vercel, Cloudflare) so clientIp() reads the real IP; without this x-forwarded-for is spoofable by clients */
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"]
    }
  },
  hsts: {
    maxAge: 63072000,
    includeSubDomains: true,
    preload: true
  },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: {
    policy: 'same-origin-allow-popups'
  }
}));
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'PUT', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-App-Lock'],
  exposedHeaders: ['X-Request-Id']
}));
app.use(express.json({
  limit: '6mb'
}));
app.use(mongoSanitize({
  replaceWith: '_',
  allowDots: false
}));
/* Assign correlation ID to every request for audit trail */
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.set('X-Request-Id', req.requestId);
  next();
});
/* Global API security headers and no-cache */
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('Pragma', 'no-cache');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
/* clientIp is defined below — global rate limit is applied after it is available */
let _globalRateLimitReady = false;
function attachGlobalRateLimit(app) {
  if (_globalRateLimitReady) return;
  _globalRateLimitReady = true;
  app.use('/api', (req, res, next) => {
    (async () => {
      const ip = clientIp(req),
        key = 'global-ip:' + crypto.createHash('sha256').update(ip).digest('hex');
      if (await bumpSecurityLimit(key, 60000, 2000)) {
        res.set('Retry-After', '60');
        return res.status(429).json({
          error: 'Too many requests from this device. Please wait and try again.'
        });
      }
      next();
    })().catch(() => next());
  });
}
/* Validate that :id path params are safe UUIDs or simple alphanumeric identifiers */
function safeId(req, res, next) {
  const id = req.params.id;
  if (id && !/^[a-zA-Z0-9_\-]{1,128}$/.test(id)) return res.status(400).json({
    error: 'Invalid identifier.'
  });
  next();
}
/* Validate :printerId path param against the known printer whitelist */
function safePrinterId(req, res, next) {
  const id = req.params.printerId;
  if (!id || !/^[a-zA-Z0-9_\-]{1,64}$/.test(id)) return res.status(400).json({
    error: 'Invalid printer ID.'
  });
  next();
}
const initialState = {
  menu: require('./lib/cravingPointMenu.json'),
  inventory: [],
  orders: [],
  stockBatches: [],
  suppliers: [],
  purchases: [],
  expenses: []
};
const websiteMenu = require('./lib/cravingPointMenu.json');
const catalogPhotoSources = catalogSources(websiteMenu);
const catalogPhotoLinks = new Map();
const generatedSources = new Map(websiteMenu.filter(d => GENERATED_MENU_PHOTOS[d.id]).map(d => [d.id, d.image]));
const generatedVersions = new Set();
const catalogPhotoAliases = new Map();
function updateSeedPhotoLinks() {
  const result = applyCatalogLinks(websiteMenu, catalogPhotoLinks);
  if (result.changed) websiteMenu.splice(0, websiteMenu.length, ...result.menu);
}
const websiteMenuIds = new Set(websiteMenu.map(dish => String(dish.id)));
const legacyMenuId = dish => /^(?:AF|CP|HG)\d+$/i.test(String(dish?.id || ''));
function migrateSavedMenu(menu) {
  const saved = Array.isArray(menu) ? menu : [];
  const stale = saved.length === 0 || saved.some(dish => legacyMenuId(dish) ||
    (websiteMenuIds.has(String(dish?.id)) && Number(dish?.menuRev) !== 2));
  if (!stale) return applyCatalogLinks(saved, catalogPhotoLinks);

  const oldById = new Map(saved.map(dish => [String(dish.id), dish]));
  const nameKey = dish => String(dish?.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const oldByName = new Map(saved.filter(legacyMenuId).map(dish => [nameKey(dish), dish]));
  const fresh = websiteMenu.map(dish => {
    const old = oldById.get(String(dish.id)) || oldByName.get(nameKey(dish));
    return {
      ...dish,
      ...(old?.available === false ? { available: false } : {}),
      ...(old?.favorite ? { favorite: true } : {}),
      ...(old?.shortCode ? { shortCode: old.shortCode } : {}),
      ...(old?.image ? { image: catalogPhotoLinks.get(old.image) || old.image } : {}),
    };
  });
  const custom = saved.filter(dish => !legacyMenuId(dish) && !websiteMenuIds.has(String(dish.id)));
  return { menu: [...fresh, ...custom], changed: true };
}
async function migrateStoredMenu(restaurantId, current) {
  let q = current;
  for (let attempt = 0; q && attempt < 3; attempt++) {
    const upgraded = migrateSavedMenu(q.data?.menu);
    if (!upgraded.changed) return q;
    const data = { ...(q.data || {}), menu: upgraded.menu };
    const result = await states.updateOne(
      { _id: q._id, rev: q.rev ?? null },
      { $set: { data, updatedAt: new Date() }, $inc: { rev: 1 } },
    );
    if (result.modifiedCount) return { ...q, data, rev: (Number(q.rev) || 0) + 1 };
    q = await states.findOne({ restaurantId });
  }
  return q;
}
let platformHash = bcrypt.hashSync(process.env.PLATFORM_ADMIN_PASSWORD, 12),
  platformSettings;
async function init() {
  await mongo.connect();
  db = mongo.db(process.env.MONGODB_DB || 'al_farooq');
  restaurants = db.collection('restaurants');
  states = db.collection('restaurant_state');
  menuImages = db.collection('menu_images');
  staffAccounts = db.collection('restaurant_staff');
  platformSettings = db.collection('platform_settings');
  securityLimits = db.collection('security_limits');
  sessions = db.collection('sessions');
  driveConnections = db.collection('drive_backup_connections');
  driveOAuthStates = db.collection('drive_backup_oauth_states');
  catalogImages = db.collection('catalog_photo_links');
  if (isCloudinaryConfigured()) {
    const savedLinks = await catalogImages.find({ cloud: process.env.CLOUDINARY_CLOUD_NAME }).toArray();
    for (const link of savedLinks) if (catalogPhotoSources.includes(link.source) && link.url) {
      catalogPhotoLinks.set(link.source, link.url);
      if (link.assetVersion === 1) generatedVersions.add(link.source);
      for (const old of link.previousUrls || []) if (old !== link.url) catalogPhotoAliases.set(old, link.url);
    }
    updateSeedPhotoLinks();
  }
  await driveOAuthStates.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await securityLimits.createIndex({
    expiresAt: 1
  }, {
    expireAfterSeconds: 0
  });
  await sessions.createIndex({
    expiresAt: 1
  }, {
    expireAfterSeconds: 0
  });
  await sessions.createIndex({ id: 1 });
  const savedPlatform = await platformSettings.findOne({
    _id: 'platform-admin'
  });
  if (savedPlatform?.passwordHash) platformHash = savedPlatform.passwordHash;
  await restaurants.createIndex({
    id: 1
  }, {
    unique: true
  });
  await restaurants.createIndex({
    email: 1
  }, {
    unique: true
  });
  await restaurants.createIndex({
    username: 1
  }, {
    unique: true,
    sparse: true
  });
  await staffAccounts.createIndex({
    username: 1
  }, {
    unique: true
  });
  await staffAccounts.createIndex({
    email: 1
  }, {
    unique: true
  });
  await staffAccounts.createIndex({
    restaurantId: 1
  });
  await staffAccounts.createIndex({ restaurantId: 1, id: 1 });
  await states.createIndex({
    restaurantId: 1
  }, {
    unique: true
  });
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (email && process.env.ADMIN_PASSWORD) {
    const found = await restaurants.findOne({
      email
    });
    if (!found) {
      const id = 'restaurant-main';
      await restaurants.insertOne({
        id,
        name: 'Al-Farook',
        ownerName: 'Restaurant Owner',
        email,
        phone: '',
        address: 'Main Branch',
        passwordHash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12),
        mustChangePassword: false,
        createdAt: new Date()
      });
      await states.insertOne({
        restaurantId: id,
        data: initialState,
        updatedAt: new Date()
      });
    }
  }
}
async function createSession(claims) {
  const sid = crypto.randomUUID(),
    expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
  await sessions.insertOne({
    id: sid,
    role: claims.role,
    sub: claims.sub,
    restaurantId: claims.restaurantId || null,
    staffId: claims.staffId || null,
    expiresAt,
    createdAt: new Date()
  });
  return jwt.sign({
    ...claims,
    sid
  }, process.env.JWT_SECRET, {
    expiresIn: '12h'
  });
}
const auth = asyncRoute(async (req, res, next) => {
  const unauthorized = () => res.status(401).json({ error: 'Your sign-in expired. Please sign in again.' });
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return unauthorized();
  try {
    req.user = jwt.verify(h.slice(7), process.env.JWT_SECRET);
  } catch {
    return unauthorized();
  }
  if (!req.user.sid) return unauthorized();
  const session = await sessions.findOne({
    id: req.user.sid,
    expiresAt: {
      $gt: new Date()
    }
  });
  if (!session || session.role !== req.user.role || session.sub !== req.user.sub || session.restaurantId !== (req.user.restaurantId || null) || session.staffId !== (req.user.staffId || null)) return unauthorized();
  if (req.user.role === 'platform_admin') {
    const setting = await platformSettings.findOne({
      _id: 'platform-admin'
    }, {
      projection: {
        tokenVersion: 1
      }
    });
    if (Number(req.user.ver || 0) !== Number(setting?.tokenVersion || 0)) return unauthorized();
  }
  next();
});
app.post('/api/auth/logout', auth, asyncRoute(async (req, res) => {
  await sessions.deleteOne({
    id: req.user.sid
  });
  res.json({
    ok: true
  });
}));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    cb(allowed.includes(file.mimetype) ? null : new Error('Invalid file type'), allowed.includes(file.mimetype));
  }
});
app.post('/api/upload', auth, requireRole('restaurant_admin', 'restaurant_staff'), upload.single('image'), asyncRoute(async (req, res) => {
  if (!isCloudinaryConfigured()) {
    return res.status(503).json({
      error: 'Image upload is not configured. Contact support.'
    });
  }
  if (!req.file) {
    return res.status(400).json({
      error: 'No image file provided.'
    });
  }
  try {
    const uploadStream = cloudinary.uploader.upload_stream({
        resource_type: 'image',
        folder: `al-farooq/${req.user.restaurantId}`
      }, (err, result) => {
        if (err) {
          console.error('Cloudinary upload error:', err.message);
          return res.status(500).json({
            error: 'Failed to upload image. Please try again.'
          });
        }
        res.json({
          url: result.secure_url,
          publicId: result.public_id,
          width: result.width,
          height: result.height
        });
      }),
      bufferStream = Readable.from(req.file.buffer);
    bufferStream.pipe(uploadStream);
  } catch (e) {
    console.error('Upload error:', e.message);
    res.status(500).json({
      error: 'Failed to process upload. Please try again.'
    });
  }
}));
/* Audit logger — structured JSON lines for security events */
function auditLog(event, req, extra = {}) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      event,
      rid: req.requestId || '-',
      ip: clientIp(req),
      ...extra
    };
    console.log('[AUDIT]', JSON.stringify(entry));
  } catch {}
}
/* Attach global rate limiter now that clientIp is defined */
attachGlobalRateLimit(app);
async function bumpSecurityLimit(key, windowMs, limit) {
  const now = new Date(),
    expiresAt = new Date(now.getTime() + windowMs),
    result = await securityLimits.findOneAndUpdate({
      _id: key
    }, [{
      $set: {
        count: {
          $cond: [{
            $gt: ['$expiresAt', now]
          }, {
            $add: [{
              $ifNull: ['$count', 0]
            }, 1]
          }, 1]
        },
        expiresAt: {
          $cond: [{
            $gt: ['$expiresAt', now]
          }, '$expiresAt', expiresAt]
        }
      }
    }], {
      upsert: true,
      returnDocument: 'after'
    });
  const row = result?.value || result;
  return Number(row?.count || 0) > limit;
}
function loginThrottle(req, res, next) {
  (async () => {
    const ip = clientIp(req),
      id = String(req.body?.email || req.body?.loginId || '').trim().toLowerCase().slice(0, 254),
      digest = x => crypto.createHash('sha256').update(x).digest('hex'),
      windowMs = 15 * 60 * 1000,
      [ipBlocked, idBlocked] = await Promise.all([bumpSecurityLimit('login-ip:' + digest(ip), windowMs, 300), bumpSecurityLimit('login-id:' + digest(ip + '\n' + id), windowMs, 10)]);
    if (ipBlocked || idBlocked) {
      res.set('Retry-After', '900');
      return res.status(429).json({
        error: 'Too many sign-in attempts. Wait 15 minutes and try again.'
      });
    }
    next();
  })().catch(e => {
    console.error('Login throttling failed:', e.message);
    res.status(503).json({
      error: 'Sign-in is temporarily unavailable. Please try again shortly.'
    });
  });
}
async function clearLoginIdentity(req, id) {
  const digest = x => crypto.createHash('sha256').update(x).digest('hex');
  await securityLimits.deleteOne({
    _id: 'login-id:' + digest(clientIp(req) + '\n' + String(id || '').trim().toLowerCase().slice(0, 254))
  });
}
function tenantThrottle(scope, limit, windowMs) {
  return (req, res, next) => {
    (async () => {
      const tenant = String(req.user?.restaurantId || 'unknown'),
        key = 'traffic:' + scope + ':' + crypto.createHash('sha256').update(tenant).digest('hex');
      if (await bumpSecurityLimit(key, windowMs, limit)) {
        res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
        return res.status(429).json({
          error: 'Too many requests. Please wait and try again.'
        });
      }
      next();
    })().catch(e => {
      console.error('Request throttling failed:', e.message);
      res.status(503).json({
        error: 'This action is temporarily unavailable. Please try again shortly.'
      });
    });
  };
}
function passwordIsValid(value) {
  return [...value].length >= 12 && Buffer.byteLength(value, 'utf8') <= 72;
}
function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role) ? next() : res.status(403).json({
    error: 'You do not have access to this action.'
  });
}
function normalizePhone(value) {
  let phone = String(value || '').trim();
  if (!phone) return '';
  if (phone.startsWith('+')) return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return (process.env.TWILIO_DEFAULT_COUNTRY_CODE || '+91') + digits;
  if (digits.length >= 11 && digits.length <= 15) return '+' + digits;
  return '';
}
async function sendCustomerNotification({
  channel,
  phone,
  body,
  templateSid,
  variables
}) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID,
    authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!accountSid || !authToken) throw Object.assign(Error('Messaging is not configured yet. Add the Twilio account settings to the API environment.'), {
    status: 503
  });
  const form = new URLSearchParams();
  form.set('To', channel === 'whatsapp' ? 'whatsapp:' + phone : phone);
  if (channel === 'whatsapp') {
    const sender = String(process.env.TWILIO_WHATSAPP_FROM || '').replace(/^whatsapp:/, '');
    if (!sender || !templateSid) throw Object.assign(Error('WhatsApp needs an approved sender and the matching confirmation template configured.'), {
      status: 503
    });
    form.set('From', 'whatsapp:' + sender);
    form.set('ContentSid', templateSid);
    form.set('ContentVariables', JSON.stringify(variables));
  } else {
    if (process.env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);else if (process.env.TWILIO_SMS_FROM) form.set('From', process.env.TWILIO_SMS_FROM);else throw Object.assign(Error('SMS sender is not configured. Add a Twilio SMS sender or Messaging Service.'), {
      status: 503
    });
    form.set('Body', body);
  }
  const response = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(accountSid) + '/Messages.json', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('Customer message provider rejected request:', response.status, result.code || '');
    throw Object.assign(Error('The message provider could not send this confirmation. Check the phone number and sender/template setup.'), {
      status: 502
    });
  }
  return {
    sid: result.sid,
    status: result.status || 'accepted'
  };
}
function restaurantAccess(req, res, next) {
  (async () => {
    const account = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        active: 1,
        mustChangePassword: 1,
        features: 1,
        tokenVersion: 1,
        plan: 1,
        trialEndsAt: 1,
        appLock: 1
      }
    });
    if (!account || account.active === false) throw Object.assign(Error('This restaurant account is inactive.'), {
      status: 403
    });
    // Trial over: everything stops until the platform admin activates the plan or the owner enters a code.
    const sub = subscription.subscriptionOf(account);
    if (sub.locked) throw Object.assign(Error(sub.message || subscription.LOCK_MESSAGE), {
      status: 402,
      code: 'TRIAL_ENDED',
      plan: sub.plan
    });
    if (Number(req.user.accountVer ?? req.user.ver ?? 0) !== Number(account.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired because account security settings changed. Please sign in again.'), {
      status: 401
    });
    if (account.mustChangePassword) throw Object.assign(Error('Set your own password before continuing.'), {
      status: 403
    });
    if (req.user.role === 'restaurant_staff') {
      if (account.features?.staff === false) throw Object.assign(Error('Staff accounts are disabled for this restaurant.'), {
        status: 403
      });
      const staff = await staffAccounts.findOne({
        id: req.user.staffId,
        restaurantId: req.user.restaurantId
      }, {
        projection: {
          active: 1,
          mustChangePassword: 1,
          permissions: 1,
          username: 1,
          tokenVersion: 1
        }
      });
      if (!staff || staff.active === false) throw Object.assign(Error('This staff account is inactive.'), {
        status: 403
      });
      if (Number(req.user.ver || 0) !== Number(staff.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired because account security settings changed. Please sign in again.'), {
        status: 401
      });
      const enabled = account.features || {},
        requested = (staff.permissions || []).filter(k => k !== 'kitchen');
      if (!requested.length) throw Object.assign(Error('This account has no active restaurant permissions. Ask the restaurant admin to assign a staff role.'), {
        status: 403
      });
      req.user.permissions = requested.filter(k => !['menu', 'inventory', 'payments', 'purchases', 'expenses', 'staff'].includes(k) || enabled[k] !== false);
      req.user.username = staff.username;
      if (staff.mustChangePassword) throw Object.assign(Error('Set your own password before continuing.'), {
        status: 403
      });
    }
    req.restaurantAccount = account;
  })().then(() => next()).catch(async e => {
    if (e.code === 'TRIAL_ENDED') return res.status(402).json({
      error: e.message,
      code: 'TRIAL_ENDED',
      plan: e.plan,
      canActivate: req.user.role === 'restaurant_admin',
      contact: await supportContact()
    });
    res.status(e.status || 500).json({
      error: e.status ? e.message : 'Server error. Please try again.'
    });
  }).catch(next);
}
// Who to contact to buy the full plan (set by the platform admin in Settings); shown on the lock screen.
let supportContactCache = {
  at: 0,
  value: ''
};
async function supportContact() {
  if (Date.now() - supportContactCache.at < 60000) return supportContactCache.value;
  try {
    const x = await platformSettings.findOne({
      _id: 'platform-admin'
    }, {
      projection: {
        'appearance.supportContact': 1
      }
    });
    supportContactCache = {
      at: Date.now(),
      value: String(x?.appearance?.supportContact || '')
    };
  } catch {}
  return supportContactCache.value;
}
app.get('/health', (req, res) => res.json({
  ok: true
}));
app.post('/api/auth/platform/login', loginThrottle, asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase(),
    password = String(req.body?.password || '');
  if (Buffer.byteLength(email, 'utf8') > 254 || Buffer.byteLength(password, 'utf8') > 72) {
    auditLog('platform_login_fail', req, {
      reason: 'oversized_input'
    });
    return res.status(401).json({
      error: 'Email or password is incorrect.'
    });
  }
  const matches = email === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() && (await bcrypt.compare(password, platformHash));
  if (!matches) {
    auditLog('platform_login_fail', req, {
      email
    });
    return res.status(401).json({
      error: 'Email or password is incorrect.'
    });
  }
  const setting = await platformSettings.findOne({
      _id: 'platform-admin'
    }, {
      projection: {
        tokenVersion: 1
      }
    }),
    [token] = await Promise.all([createSession({
      role: 'platform_admin',
      ver: Number(setting?.tokenVersion || 0),
      sub: email
    }), clearLoginIdentity(req, email)]);
  auditLog('platform_login_ok', req, {
    email
  });
  res.json({
    token,
    role: 'platform_admin'
  });
}));
app.post('/api/auth/login', loginThrottle, asyncRoute(async (req, res) => {
  const loginId = String(req.body?.email || req.body?.loginId || '').trim(),
    loginLower = loginId.toLowerCase(),
    password = String(req.body?.password || '');
  if (Buffer.byteLength(loginId, 'utf8') > 254 || Buffer.byteLength(password, 'utf8') > 72) return res.status(401).json({
    error: 'Email, username, or password is incorrect.'
  });
  if (loginLower === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() && (await bcrypt.compare(password, platformHash))) {
    const setting = await platformSettings.findOne({
        _id: 'platform-admin'
      }, {
        projection: {
          tokenVersion: 1
        }
      }),
      token = await createSession({
        role: 'platform_admin',
        ver: Number(setting?.tokenVersion || 0),
        sub: loginLower
      });
    await clearLoginIdentity(req, loginLower);
    return res.json({
      token,
      role: 'platform_admin',
      mustChangePassword: false
    });
  }
  const [restaurant, staff] = await Promise.all([restaurants.findOne({
    $or: [{
      email: loginLower
    }, {
      id: loginId
    }, {
      username: loginLower
    }]
  }, {
    projection: { id: 1, email: 1, passwordHash: 1, active: 1, tokenVersion: 1, mustChangePassword: 1, plan: 1, trialEndsAt: 1 }
  }), staffAccounts.findOne({
    $or: [{
      email: loginLower
    }, {
      username: loginLower
    }]
  }, {
    projection: { id: 1, restaurantId: 1, email: 1, username: 1, passwordHash: 1, active: 1, tokenVersion: 1, mustChangePassword: 1, permissions: 1 }
  })]);
  if (restaurant && (await bcrypt.compare(password, restaurant.passwordHash))) {
    if (restaurant.active === false) return res.status(403).json({
      error: 'This restaurant account is inactive. Contact the platform admin.'
    });
    const [token] = await Promise.all([createSession({
      role: 'restaurant_admin',
      restaurantId: restaurant.id,
      ver: Number(restaurant.tokenVersion || 0),
      accountVer: Number(restaurant.tokenVersion || 0),
      sub: restaurant.email
    }), clearLoginIdentity(req, loginId)]);
    auditLog('login_ok', req, {
      role: 'restaurant_admin',
      restaurantId: restaurant.id
    });
    return res.json({
      token,
      role: 'restaurant_admin',
      mustChangePassword: restaurant.mustChangePassword,
      subscription: subscription.subscriptionOf(restaurant)
    });
  }
  if (!staff || !(await bcrypt.compare(password, staff.passwordHash))) {
    auditLog('login_fail', req, {
      loginId
    });
    return res.status(401).json({
      error: 'Email, username, or password is incorrect.'
    });
  }
  if (staff.active === false) return res.status(403).json({
    error: 'This staff account is inactive. Contact the restaurant owner.'
  });
  const owner = await restaurants.findOne({
    id: staff.restaurantId
  }, {
    projection: { active: 1, tokenVersion: 1, plan: 1, trialEndsAt: 1 }
  });
  if (!owner || owner.active === false) return res.status(403).json({
    error: 'This restaurant account is inactive.'
  });
  const permissions = staff.permissions || [],
    [token] = await Promise.all([createSession({
      role: 'restaurant_staff',
      restaurantId: staff.restaurantId,
      staffId: staff.id,
      ver: Number(staff.tokenVersion || 0),
      accountVer: Number(owner.tokenVersion || 0),
      username: staff.username,
      permissions,
      sub: staff.email
    }), clearLoginIdentity(req, loginId)]);
  auditLog('login_ok', req, {
    role: 'restaurant_staff',
    restaurantId: staff.restaurantId,
    staffId: staff.id
  });
  res.json({
    token,
    role: 'restaurant_staff',
    mustChangePassword: staff.mustChangePassword,
    subscription: subscription.subscriptionOf(owner)
  });
}));
app.post('/api/auth/change-password', auth, requireRole('restaurant_admin', 'restaurant_staff'), asyncRoute(async (req, res) => {
  const p = String(req.body?.password || '');
  if (!passwordIsValid(p)) return res.status(400).json({
    error: 'Choose a password with at least 12 characters and no more than 72 UTF-8 bytes.'
  });
  const update = {
    passwordHash: await bcrypt.hash(p, 12),
    mustChangePassword: false
  };
  if (req.user.role === 'restaurant_staff') await staffAccounts.updateOne({
    id: req.user.staffId,
    restaurantId: req.user.restaurantId
  }, {
    $set: update,
    $inc: {
      tokenVersion: 1
    }
  });else await restaurants.updateOne({
    id: req.user.restaurantId
  }, {
    $set: update,
    $inc: {
      tokenVersion: 1
    }
  });
  auditLog('password_changed', req, {
    role: req.user.role,
    sub: req.user.sub
  });
  res.json({
    ok: true,
    reauthenticate: true
  });
}));
app.get('/api/platform/restaurants', auth, requireRole('platform_admin'), asyncRoute(async (req, res) => {
  const rows = await restaurants.find({}).sort({
    createdAt: -1
  }).toArray();
  // size of each restaurant's data record (the save limit is dailySummary.SIZE_LIMIT)
  const sizes = new Map();
  try {
    for (const x of await states.aggregate([{
      $project: {
        _id: 0,
        restaurantId: 1,
        bytes: {
          $bsonSize: '$$ROOT'
        }
      }
    }]).toArray()) sizes.set(x.restaurantId, x.bytes);
  } catch (e) {
    console.error('Data size check failed', e.message);
  }
  res.json(rows.map(r => ({
    dataBytes: sizes.get(r.id) || 0,
    dataLimit: dailySummary.SIZE_LIMIT,
    id: r.id,
    name: r.name,
    ownerName: r.ownerName,
    email: r.email,
    username: r.username || '',
    phone: r.phone,
    address: r.address,
    gstin: r.gstin || '',
    taxRate: Number(r.taxRate) || 0,
    businessType: r.businessType || 'restaurant',
    website: r.website || '',
    features: r.features || null,
    appLock: appLock.publicLock(r.appLock),
    active: r.active !== false,
    mustChangePassword: r.mustChangePassword,
    createdAt: r.createdAt,
    subscription: subscription.subscriptionOf(r),
    activationCodePending: Boolean(r.activationCodeHash),
    autoBackup: r.backupEmail ? {
      email: r.backupEmail,
      lastSentAt: r.lastAutoBackupAt || null,
      lastError: r.lastAutoBackupError || ''
    } : null
  })));
}));
app.post('/api/platform/restaurants', auth, requireRole('platform_admin'), asyncRoute(async (req, res) => {
  const b = req.body || {},
    name = String(b.name || '').trim(),
    ownerName = String(b.ownerName || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    phone = String(b.phone || '').trim(),
    address = String(b.address || '').trim(),
    gstin = String(b.gstin || '').trim().toUpperCase(),
    taxRate = Number(b.taxRate) || 0,
    businessType = String(b.businessType || 'restaurant'),
    website = String(b.website || '').trim(),
    features = {
      billing: true,
      orders: true,
      reports: true,
      gst: true,
      menu: b.features?.menu !== false,
      payments: b.features?.payments !== false,
      inventory: b.features?.inventory !== false,
      delivery: b.features?.delivery !== false,
      tableService: b.features?.tableService !== false,
      customerDetails: b.features?.customerDetails !== false,
      purchases: b.features?.purchases !== false,
      expenses: b.features?.expenses !== false,
      staff: b.features?.staff !== false
    };
  if (!['restaurant', 'cafe', 'bakery', 'cloud_kitchen', 'food_truck', 'catering'].includes(businessType)) return res.status(400).json({
    error: 'Choose a valid restaurant business type.'
  });
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) return res.status(400).json({
    error: 'Default GST rate must be between 0 and 100 percent.'
  });
  if (!name || !ownerName || !email || !username || !phone || !address) return res.status(400).json({
    error: 'Restaurant, owner, email, username, phone, and address are required.'
  });
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) return res.status(400).json({
    error: 'Default GST rate must be between 0 and 100 percent.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid owner email address.'
  });
  if (await staffAccounts.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  })) return res.status(409).json({
    error: 'This email or username is already used by a staff account.'
  });
  const id = crypto.randomUUID(),
    temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url'),
    createdAt = new Date();
  try {
    await restaurants.insertOne({
      id,
      name,
      ownerName,
      email,
      username,
      phone,
      address,
      gstin,
      taxRate,
      businessType,
      website,
      features,
      plan: 'inactive',
      trialEndsAt: null,
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true,
      active: true,
      createdAt
    });
    await states.insertOne({
      restaurantId: id,
      data: initialState,
      updatedAt: createdAt
    });
    res.status(201).json({
      restaurant: {
        id,
        name,
        ownerName,
        email,
        username,
        phone,
        address,
        gstin,
        taxRate,
        businessType,
        website,
        features,
        mustChangePassword: true,
        temporaryPassword,
        subscription: subscription.subscriptionOf({ plan: 'inactive' })
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'An admin account already uses this email or username.'
    });
    throw e;
  }
}));
app.put('/api/platform/restaurants/:id', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const b = req.body || {},
    name = String(b.name || '').trim(),
    ownerName = String(b.ownerName || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    phone = String(b.phone || '').trim(),
    address = String(b.address || '').trim(),
    gstin = String(b.gstin || '').trim().toUpperCase(),
    taxRate = Number(b.taxRate) || 0,
    businessType = String(b.businessType || 'restaurant'),
    website = String(b.website || '').trim(),
    features = {
      billing: true,
      orders: true,
      reports: true,
      gst: true,
      menu: b.features?.menu !== false,
      payments: b.features?.payments !== false,
      inventory: b.features?.inventory !== false,
      delivery: b.features?.delivery !== false,
      tableService: b.features?.tableService !== false,
      customerDetails: b.features?.customerDetails !== false,
      purchases: b.features?.purchases !== false,
      expenses: b.features?.expenses !== false,
      staff: b.features?.staff !== false
    };
  if (!['restaurant', 'cafe', 'bakery', 'cloud_kitchen', 'food_truck', 'catering'].includes(businessType)) return res.status(400).json({
    error: 'Choose a valid restaurant business type.'
  });
  if (!name || !ownerName || !email || !username || !phone || !address) return res.status(400).json({
    error: 'Restaurant, owner, email, username, phone, and address are required.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid owner email address.'
  });
  try {
    const r = await restaurants.findOneAndUpdate({
      id: req.params.id
    }, {
      $set: {
        name,
        ownerName,
        email,
        username,
        phone,
        address,
        gstin,
        taxRate,
        businessType,
        website,
        features
      }
    }, {
      returnDocument: 'after'
    });
    if (!r) return res.status(404).json({
      error: 'Restaurant not found.'
    });
    res.json({
      restaurant: {
        id: r.id,
        name: r.name,
        ownerName: r.ownerName,
        email: r.email,
        username: r.username || '',
        phone: r.phone,
        address: r.address,
        gstin: r.gstin || '',
        taxRate: Number(r.taxRate) || 0,
        businessType: r.businessType || 'restaurant',
        website: r.website || '',
        features: r.features || null,
        active: r.active !== false,
        mustChangePassword: r.mustChangePassword
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'An admin account already uses this email or username.'
    });
    throw e;
  }
}));
async function notifyLockChange(restaurantId) {
  await states.updateOne({ restaurantId }, { $inc: { rev: 1 }, $set: { updatedAt: new Date() } });
}
function requireManagementUnlock(req, res, next) {
  if (appLock.acceptsProof(req.get('X-App-Lock'), req.user, req.restaurantAccount?.appLock, process.env.JWT_SECRET)) return next();
  return res.status(423).json({ error: 'Unlock management with your PIN to continue.' });
}
app.patch('/api/platform/restaurants/:id/app-lock', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const { enabled, reset } = req.body || {};
  if (typeof enabled !== 'boolean' || (reset != null && typeof reset !== 'boolean')) return res.status(400).json({ error: 'Choose whether to enable app lock.' });
  const r = await restaurants.findOne({ id: req.params.id });
  if (!r) return res.status(404).json({ error: 'Restaurant not found.' });
  const previous = r.appLock || {};
  if (Boolean(previous.enabled) === enabled && !reset) return res.json({ appLock: appLock.publicLock(previous) });
  const pin = enabled ? appLock.temporaryPin() : null;
  const next = { enabled, temporary: enabled, version: Number(previous.version || 0) + 1,
    pinHash: pin ? await appLock.hashPin(pin, process.env.JWT_SECRET) : null };
  const result = await restaurants.updateOne({ id: r.id, ...(r.appLock ? { 'appLock.version': previous.version } : { appLock: { $exists: false } }) }, { $set: { appLock: next } });
  if (!result.matchedCount) return res.status(409).json({ error: 'App lock changed. Refresh and try again.' });
  await notifyLockChange(r.id);
  auditLog('app-lock-platform', req, { restaurantId: r.id, enabled });
  res.json({ appLock: appLock.publicLock(next), ...(pin ? { temporaryPin: pin } : {}) });
}));
app.post('/api/app-lock/unlock', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, asyncRoute(async (req, res) => {
  const lock = req.restaurantAccount.appLock;
  if (!lock?.enabled) return res.json({ appLock: appLock.publicLock(lock), proof: '', expiresAt: 0 });
  const { pin, newPin } = req.body || {};
  if (!appLock.validPin(pin) || (newPin !== undefined && !appLock.validPin(newPin))) return res.status(400).json({ error: 'Enter a 4 or 6 digit PIN.' });
  if (lock.temporary && req.user.role !== 'restaurant_admin') return res.status(403).json({ error: 'Ask the restaurant admin to set the management PIN first.' });
  if (lock.temporary && !newPin) return res.status(400).json({ error: 'Set your own PIN to continue.' });
  if (newPin && req.user.role !== 'restaurant_admin') return res.status(403).json({ error: 'Only the restaurant admin can change the PIN.' });
  if (newPin === pin) return res.status(400).json({ error: 'Choose a different PIN.' });
  const key = 'management-pin:' + crypto.createHash('sha256').update(String(req.user.restaurantId)).digest('hex');
  if (await bumpSecurityLimit(key, 15 * 60000, 10)) {
    res.set('Retry-After', '900');
    return res.status(429).json({ error: 'Too many PIN attempts. Try again in 15 minutes.' });
  }
  if (!await appLock.verifyPin(pin, lock.pinHash, process.env.JWT_SECRET)) return res.status(403).json({ error: 'Incorrect PIN.' });
  await securityLimits.deleteOne({ _id: key });
  let current = lock;
  if (newPin) {
    current = { enabled: true, temporary: false, version: Number(lock.version || 0) + 1,
      pinHash: await appLock.hashPin(newPin, process.env.JWT_SECRET) };
    const result = await restaurants.updateOne({ id: req.user.restaurantId, 'appLock.version': lock.version, 'appLock.pinHash': lock.pinHash }, { $set: { appLock: current } });
    if (!result.matchedCount) return res.status(409).json({ error: 'App lock changed. Try again.' });
    await notifyLockChange(req.user.restaurantId);
    auditLog('app-lock-pin-changed', req, { restaurantId: req.user.restaurantId });
  }
  res.json({ appLock: appLock.publicLock(current), ...appLock.issueProof(req.user, current.version, process.env.JWT_SECRET) });
}));
app.patch('/api/platform/restaurants/:id/status', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const active = !!req.body?.active,
    update = {
      $set: {
        active
      }
    };
  if (active) {
    const previous = await restaurants.findOne({ id: req.params.id }, { projection: { active: 1 } });
    if (previous?.active === false) {
      // Re-enable sign-in for legacy suspended accounts, requiring a fresh subscription code.
      update.$set.plan = 'inactive';
      update.$set.trialEndsAt = null;
      update.$unset = { activationCodeHash: '', activationCodeDays: '',
      activationCodeMonths: '', activationCodeCreatedAt: '' };
    }
  }
  if (!active) update.$inc = {
    tokenVersion: 1
  };
  const r = await restaurants.findOneAndUpdate({
    id: req.params.id
  }, update, {
    returnDocument: 'after'
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  res.json({
    id: r.id,
    active: r.active
  });
}));
// Platform admin: deactivate the subscription and invalidate any unused code.
app.patch('/api/platform/restaurants/:id/subscription', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const b = req.body || {},
    action = String(b.action || '');
  const r = await restaurants.findOne({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  if (action !== 'deactivate' && action !== 'block') return res.status(400).json({
    error: 'Deactivate the subscription or generate an activation code.'
  });
  const set = { plan: 'inactive', trialEndsAt: null };
  await restaurants.updateOne({
    id: r.id
  }, {
    $set: {
      ...set,
      subscriptionUpdatedAt: new Date()
    },
    $unset: {
      activationCodeHash: '',
      activationCodeDays: '',
      activationCodeMonths: '',
      activationCodeCreatedAt: ''
    }
  });
  auditLog('subscription_changed', req, {
    restaurantId: r.id,
    action,
    days: b.days
  });
  res.json({
    id: r.id,
    subscription: subscription.subscriptionOf(set)
  });
}));
// Platform admin: generate a one-time code for a calendar period, custom days, or lifetime.
// Only a hash is stored and the code is shown once; a new code replaces the previous one.
app.post('/api/platform/restaurants/:id/activation-code', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const months = b.months === undefined ? null : b.months;
  const days = months === null && b.days !== undefined && b.days !== null && b.days !== '' ? Number(b.days) : null;
  if (months !== null ? ![1, 3, 12].includes(months) : days !== 0 && !subscription.validDays(days)) return res.status(400).json({
    error: 'Choose 1, 3 or 12 months, lifetime, or 1 to 3650 custom days.'
  });
  const code = subscription.newActivationCode();
  const w = await restaurants.updateOne({
    id: req.params.id
  }, {
    $set: {
      activationCodeHash: subscription.hashCode(code),
      activationCodeDays: days ?? 0,
      activationCodeMonths: months,
      activationCodeCreatedAt: new Date()
    }
  });
  if (!w.matchedCount) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  auditLog('activation_code_created', req, {
    restaurantId: req.params.id,
    days, months
  });
  res.json({
    code,
    days, months
  });
}));
app.post('/api/platform/restaurants/:id/reset-password', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const r = await restaurants.findOne({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url');
  await restaurants.updateOne({
    id: r.id
  }, {
    $set: {
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true
    },
    $inc: {
      tokenVersion: 1
    }
  });
  res.json({
    temporaryPassword
  });
}));
app.delete('/api/platform/restaurants/:id', auth, requireRole('platform_admin'), safeId, asyncRoute(async (req, res) => {
  const r = await restaurants.findOneAndDelete({
    id: req.params.id
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant not found.'
  });
  await states.deleteOne({
    restaurantId: r.id
  });
  res.json({
    ok: true
  });
}));
app.post('/api/platform/password', auth, requireRole('platform_admin'), asyncRoute(async (req, res) => {
  const current = String(req.body?.currentPassword || ''),
    next = String(req.body?.newPassword || '');
  if (!(await bcrypt.compare(current, platformHash))) return res.status(400).json({
    error: 'Current password is incorrect.'
  });
  if (!passwordIsValid(next)) return res.status(400).json({
    error: 'Choose a password with at least 12 characters and no more than 72 UTF-8 bytes.'
  });
  if (await bcrypt.compare(next, platformHash)) return res.status(400).json({
    error: 'Choose a password you have not used before.'
  });
  platformHash = await bcrypt.hash(next, 12);
  await platformSettings.updateOne({
    _id: 'platform-admin'
  }, {
    $set: {
      passwordHash: platformHash,
      updatedAt: new Date()
    },
    $inc: {
      tokenVersion: 1
    }
  }, {
    upsert: true
  });
  res.json({
    ok: true,
    reauthenticate: true
  });
}));
app.get('/api/platform/settings', auth, requireRole('platform_admin'), asyncRoute(async (req, res) => {
  const x = await platformSettings.findOne({
    _id: 'platform-admin'
  }, {
    projection: {
      appearance: 1
    }
  });
  res.json({
    name: 'FiveM Infotech Billing Software',
    logoMode: 'text',
    logoText: 'FI',
    logoImage: '',
    primary: '#9f1d2d',
    accent: '#b42332',
    sidebar: '#761827',
    button: '#b42332',
    ...(x?.appearance || {})
  });
}));
app.put('/api/platform/settings', auth, requireRole('platform_admin'), asyncRoute(async (req, res) => {
  const b = req.body || {},
    appearance = {
      name: String(b.name || '').trim().slice(0, 60),
      logoMode: String(b.logoMode || 'text'),
      logoText: String(b.logoText || '').trim().slice(0, 8),
      logoImage: String(b.logoImage || ''),
      primary: String(b.primary || ''),
      accent: String(b.accent || ''),
      sidebar: String(b.sidebar || ''),
      button: String(b.button || ''),
      supportContact: String(b.supportContact || '').trim().slice(0, 120)
    };
  if (!appearance.name || !['text', 'initials', 'image', 'none'].includes(appearance.logoMode) || appearance.logoImage && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(appearance.logoImage) || appearance.logoImage.length > 1500000 || appearance.logoMode === 'image' && !appearance.logoImage || ['primary', 'accent', 'sidebar', 'button'].some(k => !/^#[0-9a-fA-F]{6}$/.test(appearance[k]))) return res.status(400).json({
    error: 'Enter an application name and valid colors.'
  });
  await platformSettings.updateOne({
    _id: 'platform-admin'
  }, {
    $set: {
      appearance,
      updatedAt: new Date()
    }
  }, {
    upsert: true
  });
  supportContactCache.at = 0;
  res.json(appearance);
}));
app.get('/api/platform/profile', auth, requireRole('platform_admin'), (req, res) => res.json({
  email: req.user.sub,
  role: 'platform_admin'
}));
const STAFF_PERMISSIONS = ['billing', 'orders', 'payments', 'menu', 'inventory', 'purchases', 'expenses', 'reports'];
app.get('/api/staff', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      features: 1
    }
  });
  if (account?.features?.staff === false) return res.status(403).json({
    error: 'Staff management is disabled for this restaurant.'
  });
  const rows = await staffAccounts.find({
    restaurantId: req.user.restaurantId
  }).sort({
    createdAt: -1
  }).toArray();
  res.json(rows.map(x => ({
    id: x.id,
    name: x.name,
    email: x.email,
    username: x.username,
    permissions: (x.permissions || []).filter(k => k !== 'kitchen'),
    active: x.active !== false,
    mustChangePassword: x.mustChangePassword,
    createdAt: x.createdAt
  })));
}));
app.post('/api/staff', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      features: 1
    }
  });
  if (account?.features?.staff === false) return res.status(403).json({
    error: 'Staff management is disabled for this restaurant.'
  });
  const b = req.body || {},
    name = String(b.name || '').trim(),
    email = String(b.email || '').trim().toLowerCase(),
    username = String(b.username || '').trim().toLowerCase(),
    permissions = [...new Set((Array.isArray(b.permissions) ? b.permissions : []).filter(x => STAFF_PERMISSIONS.includes(x) && (['billing', 'orders', 'reports'].includes(x) || req.restaurantAccount.features?.[x] !== false)))];
  if (!name || !email || !username || permissions.length === 0) return res.status(400).json({
    error: 'Name, email, username, and at least one permission are required.'
  });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({
    error: 'Username must be 3–32 letters, numbers, dots, underscores, or hyphens.'
  });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({
    error: 'Enter a valid staff email address.'
  });
  if (email === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() || username === process.env.PLATFORM_ADMIN_EMAIL.trim().toLowerCase() || (await staffAccounts.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  })) || (await restaurants.findOne({
    $or: [{
      email
    }, {
      username
    }, {
      email: username
    }, {
      username: email
    }]
  }))) return res.status(409).json({
    error: 'This email or username is already in use.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url'),
    staff = {
      id: crypto.randomUUID(),
      restaurantId: req.user.restaurantId,
      name,
      email,
      username,
      permissions,
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true,
      active: true,
      createdAt: new Date()
    };
  try {
    await staffAccounts.insertOne(staff);
    res.status(201).json({
      staff: {
        id: staff.id,
        name,
        email,
        username,
        permissions,
        temporaryPassword
      }
    });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'This staff email or username is already in use.'
    });
    throw e;
  }
}));
app.patch('/api/staff/:id', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, safeId, asyncRoute(async (req, res) => {
  const b = req.body || {},
    permissions = [...new Set((Array.isArray(b.permissions) ? b.permissions : []).filter(x => STAFF_PERMISSIONS.includes(x) && (['billing', 'orders', 'reports'].includes(x) || req.restaurantAccount.features?.[x] !== false)))];
  if (!permissions.length) return res.status(400).json({
    error: 'Select at least one permission.'
  });
  const x = await staffAccounts.findOneAndUpdate({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  }, {
    $set: {
      permissions,
      active: b.active !== false
    },
    $inc: {
      tokenVersion: 1
    }
  }, {
    returnDocument: 'after'
  });
  if (!x) return res.status(404).json({
    error: 'Staff account not found.'
  });
  res.json({
    ok: true
  });
}));
app.post('/api/staff/:id/reset-password', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, safeId, asyncRoute(async (req, res) => {
  const x = await staffAccounts.findOne({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  });
  if (!x) return res.status(404).json({
    error: 'Staff account not found.'
  });
  const temporaryPassword = 'HG-' + crypto.randomBytes(9).toString('base64url');
  await staffAccounts.updateOne({
    id: x.id
  }, {
    $set: {
      passwordHash: await bcrypt.hash(temporaryPassword, 12),
      mustChangePassword: true
    },
    $inc: {
      tokenVersion: 1
    }
  });
  res.json({
    temporaryPassword
  });
}));
app.delete('/api/staff/:id', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, safeId, asyncRoute(async (req, res) => {
  const x = await staffAccounts.deleteOne({
    id: req.params.id,
    restaurantId: req.user.restaurantId
  });
  if (!x.deletedCount) return res.status(404).json({
    error: 'Staff account not found.'
  });
  res.json({
    ok: true
  });
}));
app.get('/api/payment-settings', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      upiId: 1,
      upiName: 1
    }
  });
  if (!r) return res.status(404).json({
    error: 'Restaurant profile not found.'
  });
  res.json({
    upiId: r.upiId || '',
    upiName: r.upiName || ''
  });
}));
app.put('/api/payment-settings', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const upiId = String(req.body?.upiId || '').trim(),
    upiName = String(req.body?.upiName || '').trim();
  if (upiId && !/^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9.-]{2,64}$/.test(upiId)) return res.status(400).json({
    error: 'Enter a valid UPI ID, for example restaurant@bank.'
  });
  if (upiName.length > 80) return res.status(400).json({
    error: 'Payee name must be 80 characters or fewer.'
  });
  if (upiId && !upiName) return res.status(400).json({
    error: 'Enter the name customers should see in their UPI app.'
  });
  await restaurants.updateOne({
    id: req.user.restaurantId
  }, {
    $set: {
      upiId,
      upiName,
      updatedAt: new Date()
    }
  });
  res.json({
    upiId,
    upiName
  });
}));
app.post('/api/upi/qr', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('upi-qr', 120, 3600000), asyncRoute(async (req, res) => {
  if (req.user.role === 'restaurant_staff' && !(req.user.permissions || []).some(x => ['billing', 'payments'].includes(x))) return res.status(403).json({
    error: 'Billing or payments permission is required to create payment requests.'
  });
  const restaurant = await restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      name: 1,
      upiId: 1,
      upiName: 1
    }
  });
  if (!restaurant?.upiId) return res.status(409).json({
    error: 'Configure your restaurant UPI ID in Payments & bills first.'
  });
  const amount = Number(req.body?.amount),
    reference = String(req.body?.reference || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Math.round(amount * 100) / 100 - amount) > 0.000001) return res.status(400).json({
    error: 'Bill amount must be greater than zero with at most two decimal places.'
  });
  if (!reference) return res.status(400).json({
    error: 'A bill reference is required.'
  });
  const upiUri = 'upi://pay?' + new URLSearchParams({
    pa: restaurant.upiId,
    pn: restaurant.upiName || restaurant.name || 'Restaurant',
    tr: reference,
    tn: 'Bill ' + reference,
    am: amount.toFixed(2),
    cu: 'INR'
  }).toString();
  try {
    const qrDataUrl = await QRCode.toDataURL(upiUri, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320
    });
    res.json({
      qrDataUrl,
      upiUri,
      amount,
      reference,
      upiName: restaurant.upiName || restaurant.name || 'Restaurant',
      upiId: restaurant.upiId
    });
  } catch {
    res.status(500).json({
      error: 'Could not generate the UPI QR. Please try again.'
    });
  }
}));
// The owner's account without the subscription check.
async function ownAccount(req) {
  const account = await restaurants.findOne({
    id: req.user.restaurantId
  });
  if (!account || account.active === false) throw Object.assign(Error('This restaurant account is inactive.'), {
    status: 403
  });
  if (Number(req.user.accountVer ?? req.user.ver ?? 0) !== Number(account.tokenVersion || 0)) throw Object.assign(Error('Your sign-in expired. Please sign in again.'), {
    status: 401
  });
  return account;
}
const sendError = (res, e) => res.status(e.status || 500).json({
  error: e.status ? e.message : 'Server error. Please try again.'
});
app.get('/api/subscription', auth, requireRole('restaurant_admin', 'restaurant_staff'), asyncRoute(async (req, res) => {
  try {
    const account = await ownAccount(req);
    res.json({
      ...subscription.subscriptionOf(account),
      contact: await supportContact()
    });
  } catch (e) {
    sendError(res, e);
  }
}));
app.post('/api/subscription/activate', auth, requireRole('restaurant_admin'), tenantThrottle('activate', 8, 15 * 60 * 1000), asyncRoute(async (req, res) => {
  try {
    const account = await ownAccount(req);
    if (!subscription.codeMatches(req.body?.code, account.activationCodeHash)) {
      auditLog('activation_code_wrong', req, {
        restaurantId: account.id
      });
      return res.status(400).json({
        error: 'That activation code is not correct. Check it and try again.'
      });
    }
    const days = account.activationCodeDays;
    const months = account.activationCodeMonths ?? null;
    if (!Number.isInteger(days) || days < 0 || days > 3650 || (months !== null && ![1, 3, 12].includes(months))) {
      return res.status(400).json({ error: 'This code is invalid. Ask the platform administrator for a new code.' });
    }
    const from = account.plan === 'paid' ? subscription.extendFrom(account) : new Date();
    const set = months ? subscription.paidMonths(months, from) : days > 0 ? subscription.paidFields(days, from) : {
      plan: 'full',
      trialEndsAt: null
    };
    // one-time use: only succeeds if the same code is still stored
    const w = await restaurants.updateOne({
      id: account.id,
      activationCodeHash: account.activationCodeHash
    }, {
      $set: {
        ...set,
        subscriptionUpdatedAt: new Date()
      },
      $unset: {
        activationCodeHash: '',
        activationCodeDays: '',
      activationCodeMonths: '',
        activationCodeCreatedAt: ''
      }
    });
    if (!w.modifiedCount) return res.status(400).json({
      error: 'That activation code was already used.'
    });
    auditLog('activation_code_used', req, {
      restaurantId: account.id,
      days
    });
    res.json({
      ok: true,
      subscription: subscription.subscriptionOf(set)
    });
  } catch (e) {
    sendError(res, e);
  }
}));
// ---------- automatic daily backup by email ----------
// Needs SMTP_USER + SMTP_PASS (a Gmail address and its Google "App password") and CRON_SECRET on the server.
let mailer = null;
const smtpReady = () => Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
const mailReady = connection => Boolean((driveConfig() && connection?.gmailSend && connection?.email) || smtpReady());
function getMailer() {
  if (!smtpReady()) return null;
  if (!mailer) {
    const port = Number(process.env.SMTP_PORT || 465);
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
  }
  return mailer;
}
async function sendBackupMail(restaurant, snapshot, existingConnection) {
  const connection = existingConnection ?? await connectionFor(restaurant.id);
  const oauthMail = Boolean(driveConfig() && connection?.gmailSend && connection?.email);
  if (!oauthMail && !smtpReady()) throw Object.assign(Error('Connect Google Drive and grant Gmail sending access, or configure the server email sender.'), {
    status: 503
  });
  const st = snapshot ?? await states.findOne({
    restaurantId: restaurant.id
  });
  const now = new Date();
  const backup = autoBackup.buildBackup(restaurant, st?.data ?? initialState, now);
  const mail = autoBackup.backupEmail(restaurant, backup, now);
  try {
    const message = {
      from: `"Craving Point POS Backup" <${oauthMail ? connection.email : process.env.SMTP_USER}>`,
      to: restaurant.backupEmail,
      subject: mail.subject,
      text: mail.text,
      attachments: [{
        filename: backup.filename,
        content: backup.json,
        contentType: 'application/json'
      }]
    };
    if (oauthMail) {
      const token = await tokenForDrive(connection);
      const mime = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail(message);
      await driveBackup.sendGmail(token, mime.message);
    } else {
      await getMailer().sendMail(message);
    }
  } catch (e) {
    const msg = String(e?.message || 'Email could not be sent').slice(0, 200);
    await restaurants.updateOne({
      id: restaurant.id
    }, {
      $set: {
        lastAutoBackupError: msg,
        lastAutoBackupTriedAt: now
      }
    });
    throw Object.assign(Error('The backup email could not be sent: ' + msg), {
      status: 502
    });
  }
  const saved = await restaurants.updateOne({
    id: restaurant.id, backupEmail: restaurant.backupEmail
  }, {
    $set: {
      lastAutoBackupAt: now,
      lastAutoBackupDay: autoBackup.indiaDate(now),
      lastAutoBackupRev: Number(st?.rev) || 0,
      lastAutoBackupBytes: backup.bytes,
      lastAutoBackupError: ''
    }
  });
  if (!saved.matchedCount) throw Error('The backup email address changed. Try again.');
  return {
    sentAt: now.toISOString(),
    orderCount: backup.orderCount,
    bytes: backup.bytes
  };
}
const backupStatus = (r, connection) => ({
  email: r.backupEmail || '',
  backupTime: autoBackup.validBackupTime(r.backupTime) ? r.backupTime : autoBackup.DEFAULT_BACKUP_TIME,
  timeZone: 'Asia/Kolkata',
  lastScheduledEmailAt: r.lastScheduledEmailAt || null,
  lastScheduledDriveAt: connection?.lastScheduledDriveAt || null,
  serverReady: mailReady(connection),
  lastSentAt: r.lastAutoBackupAt || null,
  lastBytes: r.lastAutoBackupBytes || 0,
  lastError: r.lastAutoBackupError || ''
});
const driveConfig = () => driveBackup.config();
const connectionFor = restaurantId => driveConnections.findOne({ _id: restaurantId });
const driveStatus = connection => ({
  serverReady: Boolean(driveConfig()),
  connected: Boolean(connection?.refreshToken),
  gmailReady: Boolean(connection?.gmailSend && connection?.email),
  lastSentAt: connection?.lastBackupAt || null,
  lastError: connection?.lastError || '',
});
async function tokenForDrive(connection) {
  const cfg = driveConfig();
  if (!cfg || !connection?.refreshToken) throw Object.assign(Error('Connect your Google Drive in Backup settings first.'), { status: 400 });
  const refresh = driveBackup.openToken(connection.refreshToken, process.env.JWT_SECRET, connection._id);
  return driveBackup.accessToken(cfg, refresh);
}
async function sendBackupDrive(restaurant, connection, snapshot) {
  const st = snapshot ?? await states.findOne({ restaurantId: restaurant.id });
  const now = new Date();
  const backup = autoBackup.buildBackup(restaurant, st?.data ?? initialState, now);
  try {
    const token = await tokenForDrive(connection);
    const id = await driveBackup.uploadBackup(token, restaurant.id, backup, autoBackup.indiaDate(now), st?.rev);
    const saved = await driveConnections.updateOne({ _id: restaurant.id, refreshToken: connection.refreshToken }, {
      $set: { lastBackupAt: now, lastBackupDay: autoBackup.indiaDate(now), lastBackupRev: Number(st?.rev) || 0, lastFileId: id, lastError: '' },
    });
    if (!saved.matchedCount) throw Error('Google Drive connection changed. Try again.');
    return { sentAt: now.toISOString(), orderCount: backup.orderCount, bytes: backup.bytes };
  } catch (e) {
    await driveConnections.updateOne({ _id: restaurant.id, refreshToken: connection.refreshToken }, {
      $set: { lastError: String(e.message || 'Google Drive backup failed.').slice(0, 200) },
    });
    throw Object.assign(Error('Google Drive backup could not be saved. ' + e.message), { status: 502 });
  }
}
app.get('/api/backup/drive', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  res.json(driveStatus(await connectionFor(req.user.restaurantId)));
}));
app.post('/api/backup/drive/connect', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, tenantThrottle('drive-connect', 10, 600000), asyncRoute(async (req, res) => {
  const cfg = driveConfig();
  if (!cfg) return res.status(503).json({ error: 'Google Drive is not configured on the server yet.' });
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  await driveOAuthStates.insertOne({
    _id: driveBackup.sha256(state), restaurantId: req.user.restaurantId, sessionId: req.user.sid, verifier,
    accountVer: Number(req.user.accountVer ?? req.user.ver ?? 0),
    expiresAt: new Date(Date.now() + 10 * 60000),
  });
  res.json({ url: driveBackup.authorization(cfg, state, verifier) });
}));
app.get('/api/backup/drive/callback', asyncRoute(async (req, res) => {
  const fail = () => res.status(400).type('html').send('<h1>Google Drive connection was not completed</h1><p>Return to Craving Point POS and try connecting again.</p>');
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!state || !driveConfig()) return fail();
  const pending = await driveOAuthStates.findOneAndDelete({ _id: driveBackup.sha256(state), expiresAt: { $gt: new Date() } });
  if (!pending || typeof req.query.code !== 'string' || req.query.error) return fail();
  const session = await sessions.findOne({ id: pending.sessionId, role: 'restaurant_admin', restaurantId: pending.restaurantId, expiresAt: { $gt: new Date() } });
  const restaurant = await restaurants.findOne({ id: pending.restaurantId, active: { $ne: false } });
  if (!session || !restaurant || Number(restaurant.tokenVersion || 0) !== pending.accountVer) return fail();
  try {
    const token = await driveBackup.exchange(driveConfig(), req.query.code, pending.verifier);
    const granted = String(token.scope || '').split(' ');
    if (!token.refresh_token || !granted.includes(driveBackup.DRIVE_SCOPE)) return fail();
    const gmailSend = granted.includes(driveBackup.GMAIL_SEND);
    const email = gmailSend && token.access_token ? await driveBackup.gmailAccount(token.access_token) : '';
    await driveConnections.replaceOne({ _id: pending.restaurantId }, {
      _id: pending.restaurantId,
      refreshToken: driveBackup.sealToken(token.refresh_token, process.env.JWT_SECRET, pending.restaurantId),
      connectedAt: new Date(),
      gmailSend,
      email,
    }, { upsert: true });
    res.type('html').send('<h1>Google Drive connected</h1><p>Return to Craving Point POS, open Backup and refresh the connection status. You can close this page.</p>');
  } catch (e) {
    console.error('Drive connection failed:', e.message);
    return fail();
  }
}));
app.post('/api/backup/drive/send-now', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, tenantThrottle('drive-backup', 6, 60 * 60000), asyncRoute(async (req, res) => {
  const restaurant = await restaurants.findOne({ id: req.user.restaurantId });
  const connection = await connectionFor(req.user.restaurantId);
  if (!connection) return res.status(400).json({ error: 'Connect Google Drive first.' });
  try {
    res.json(await sendBackupDrive(restaurant, connection));
  } catch (e) { sendError(res, e); }
}));
app.get('/api/backup/drive/latest', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, tenantThrottle('drive-restore', 20, 60 * 60000), asyncRoute(async (req, res) => {
  const connection = await connectionFor(req.user.restaurantId);
  try {
    const token = await tokenForDrive(connection);
    const backup = await driveBackup.latest(token, req.user.restaurantId);
    if (!backup) return res.status(404).json({ error: 'There is no Google Drive backup yet.' });
    res.json(backup);
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || 'The Google Drive backup could not be opened.' });
  }
}));
app.get('/api/backup-settings', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  });
  const [connection, cron] = await Promise.all([
    connectionFor(req.user.restaurantId), platformSettings.findOne({ _id: 'backup-cron-status' }, { projection: { lastPingAt: 1 } })
  ]);
  res.json({ ...backupStatus(r || {}, connection), lastCronPingAt: cron?.lastPingAt || null });
}));
app.put('/api/backup-settings', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, asyncRoute(async (req, res) => {
  const hasEmail = Object.prototype.hasOwnProperty.call(req.body || {}, 'email');
  const hasTime = Object.prototype.hasOwnProperty.call(req.body || {}, 'backupTime');
  const email = hasEmail ? String(req.body.email || '').trim().toLowerCase() : undefined;
  if (hasEmail && email && !autoBackup.isEmail(email)) return res.status(400).json({
    error: 'Enter a valid email address, like name@gmail.com'
  });
  if (hasTime && !autoBackup.validBackupTime(req.body.backupTime)) return res.status(400).json({ error: 'Enter a valid backup time in HH:MM format.' });
  if (hasEmail) {
    await restaurants.updateOne({ id: req.user.restaurantId, backupEmail: { $ne: email } }, email ? {
      $set: { backupEmail: email },
      $unset: { lastAutoBackupDay: '', lastAutoBackupRev: '', lastArchiveDay: '' }
    } : { $unset: { backupEmail: '', lastAutoBackupDay: '', lastAutoBackupRev: '', lastArchiveDay: '' } });
  }
  if (hasTime) await restaurants.updateOne({ id: req.user.restaurantId }, { $set: { backupTime: req.body.backupTime } });
  const r = await restaurants.findOne({
    id: req.user.restaurantId
  });
  res.json(backupStatus(r || {}, await connectionFor(req.user.restaurantId)));
}));
// Run all configured destinations against the same snapshot without waiting for the schedule.
app.post('/api/backup/now', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, tenantThrottle('backup-now', 6, 60 * 60000), asyncRoute(async (req, res) => {
  const r = await restaurants.findOne({ id: req.user.restaurantId });
  if (!r) return res.status(404).json({ error: 'Restaurant not found.' });
  const connection = await connectionFor(r.id);
  const snapshot = await states.findOne({ restaurantId: r.id });
  if (!snapshot?.data) return res.status(400).json({ error: 'No restaurant data to back up yet.' });
  const results = {};
  if (driveConfig() && connection?.refreshToken) {
    try { await sendBackupDrive(r, connection, snapshot); results.drive = { ok: true }; }
    catch (e) { results.drive = { ok: false, error: e.message }; }
  }
  if (r.backupEmail && mailReady(connection)) {
    try { await sendBackupMail(r, snapshot, connection); results.email = { ok: true }; }
    catch (e) { results.email = { ok: false, error: e.message }; }
  }
  if (!Object.keys(results).length) return res.status(400).json({ error: 'Connect Google Drive or configure a backup email first.' });
  res.json({ results });
}));
// "Send a backup now": also a quick test that the automatic email works.
app.post('/api/backup/send-now', auth, requireRole('restaurant_admin'), restaurantAccess, requireManagementUnlock, tenantThrottle('backup-mail', 6, 60 * 60 * 1000), asyncRoute(async (req, res) => {
  try {
    const r = await restaurants.findOne({
      id: req.user.restaurantId
    });
    if (!r?.backupEmail) return res.status(400).json({
      error: 'Save the Gmail address for backups first.'
    });
    const out = await sendBackupMail(r);
    res.json({
      ok: true,
      ...out,
      to: r.backupEmail
    });
  } catch (e) {
    sendError(res, e);
  }
}));
let cronRunning = false;
function cronKeyOk(req) {
  const want = process.env.CRON_SECRET || '';
  const got = String(req.get('x-cron-key') || req.query.key || '');
  if (want.length < 16 || !got) return false;
  const a = crypto.createHash('sha256').update(want).digest(),
    b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
app.all('/api/cron/daily-backup', asyncRoute(async (req, res) => {
  if (!cronKeyOk(req)) return res.status(403).json({
    error: 'Not allowed.'
  });
  await platformSettings.updateOne({ _id: 'backup-cron-status' }, { $set: { lastPingAt: new Date() } }, { upsert: true });
  if (cronRunning) return res.status(202).json({
    ok: true,
    running: true
  });
  res.status(202).json({
    ok: true,
    started: true,
    emailReady: smtpReady() || Boolean(driveConfig())
  });
  void runDailyBackups();
}));
async function runDailyBackups() {
  if (cronRunning) return;
  cronRunning = true;
  try {
    const today = autoBackup.indiaDate();
    const list = await restaurants.find({
      active: {
        $ne: false
      }
    }).toArray();
    for (const r of list) {
      if (subscription.subscriptionOf(r).locked) continue; // locked: nothing changes, nothing to back up
      const window = autoBackup.backupWindow(new Date(), r.backupTime);
      if (!window.due) continue;
      try {
        const connection = await connectionFor(r.id);
        const emailReady = Boolean(mailReady(connection) && r.backupEmail);
        const driveReady = Boolean(driveConfig() && connection?.refreshToken);
        const shouldArchive = emailReady && driveReady && r.lastArchiveDay !== today;
        const snapshot = await states.findOne({ restaurantId: r.id });
        if (!snapshot?.data) continue;
        const rev = Number(snapshot.rev) || 0;
        let mailDone = r.lastAutoBackupDay === today && new Date(r.lastAutoBackupAt) >= window.scheduledAt && (!shouldArchive || r.lastAutoBackupRev === rev);
        let driveDone = connection?.lastBackupDay === today && new Date(connection?.lastBackupAt) >= window.scheduledAt && (!shouldArchive || connection.lastBackupRev === rev);
        if (emailReady && !mailDone) {
          try {
            await sendBackupMail(r, snapshot, connection); mailDone = true;
            await restaurants.updateOne({ id: r.id }, { $set: { lastScheduledEmailAt: new Date() } });
          }
          catch (e) { console.error('Daily email backup failed for', r.id, e.message); }
        }
        if (driveReady && !driveDone) {
          try {
            await sendBackupDrive(r, connection, snapshot); driveDone = true;
            await driveConnections.updateOne({ _id: r.id }, { $set: { lastScheduledDriveAt: new Date() } });
          }
          catch (e) { console.error('Daily Drive backup failed for', r.id, e.message); }
        }
        if (shouldArchive && mailDone && driveDone) {
          await autoBackup.archiveVerifiedSnapshot(states, restaurants, r.id, snapshot, today, rev, rev);
        }
      } catch (e) {
        console.error('Daily backup/archive failed for', r.id, e.message);
      }
    }
  } catch (e) {
    console.error('Daily backup run failed', e.message);
  } finally {
    cronRunning = false;
  }
}
app.get('/api/profile', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, asyncRoute(async (req, res) => {
  const [r, connection] = await Promise.all([restaurants.findOne({
    id: req.user.restaurantId
  }, {
    projection: {
      _id: 0,
      name: 1,
      ownerName: 1,
      email: 1,
      username: 1,
      phone: 1,
      address: 1,
      gstin: 1,
      taxRate: 1,
      taxLabel: 1,
      features: 1,
      appLock: 1,
      upiId: 1,
      upiName: 1,
      website: 1,
      businessType: 1,
      backupEmail: 1,
      lastAutoBackupAt: 1,
      lastAutoBackupError: 1
    }
  }), req.user.role === 'restaurant_admin' ? connectionFor(req.user.restaurantId) : Promise.resolve(null)]);
  if (!r) return res.status(404).json({
    error: 'Restaurant profile not found.'
  });
  const lockStatus = appLock.publicLock(r.appLock);
  delete r.appLock;
  if (req.user.role === 'restaurant_staff') {
    const permissions = req.user.permissions || [],
      profile = {
        name: r.name,
        username: req.user.username,
        role: 'restaurant_staff',
        permissions,
        appLock: lockStatus,
        features: r.features || {},
        subscription: {
      ...subscription.subscriptionOf(req.restaurantAccount),
      contact: await supportContact()
    }
      };
    if (permissions.some(x => ['billing', 'orders', 'payments'].includes(x))) Object.assign(profile, {
      ownerName: r.ownerName,
      phone: r.phone,
      address: r.address,
      gstin: r.gstin,
      taxRate: r.taxRate,
      taxLabel: r.taxLabel,
      upiId: r.upiId,
      upiName: r.upiName
    });
    return res.json(profile);
  }
  const backupHealth = !driveConfig() || !connection?.refreshToken
    ? { ok: false, message: 'Connect Google Drive in Backup settings to protect individual bills and enable 30-day archival.' }
    : !mailReady(connection)
      ? { ok: false, message: 'Reconnect Google Drive with Gmail sending permission to enable email backups.' }
      : connection.lastError
        ? { ok: false, message: 'Google Drive backup failed. Open Backup and try saving one now.' }
        : autoBackup.backupHealth(r, true);
  delete r.lastAutoBackupError;
  res.json({
    ...r,
    appLock: lockStatus,
    role: 'restaurant_admin',
    permissions: ['billing', 'orders', 'payments', 'menu', 'inventory', 'purchases', 'expenses', 'reports', 'staff'],
    backupHealth,
    subscription: {
      ...subscription.subscriptionOf(req.restaurantAccount),
      contact: await supportContact()
    }
  });
}));
// One background photo move per restaurant at a time. Uploads happen once, then the links are
// applied to the latest saved data (re-read each try) so edits made meanwhile are never overwritten.
const imageMoves = new Set();
const hasEmbeddedImage = data => (Array.isArray(data?.menu) ? data.menu : []).some(m => m && (typeof m.image === 'string' && m.image.startsWith('data:') || m.variantImages && Object.values(m.variantImages).some(v => typeof v === 'string' && v.startsWith('data:'))));
function moveImagesInBackground(req) {
  const restaurantId = req.user.restaurantId;
  if (imageMoves.has(restaurantId)) return;
  imageMoves.add(restaurantId);
  (async () => {
    const first = await states.findOne({
      restaurantId
    });
    if (!hasEmbeddedImage(first?.data)) return;
    const links = new Map();
    await moveEmbeddedImages(JSON.parse(JSON.stringify(first.data)), async src => {
      try {
        const url = await storeImage(req, src);
        if (url) links.set(src, url);
        return url;
      } catch (e) {
        console.error('Image move failed:', e.message);
        return '';
      }
    });
    if (!links.size) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = await states.findOne({
        restaurantId
      });
      if (!cur?.data) return;
      const moved = await moveEmbeddedImages(cur.data, async src => links.get(src) || '');
      if (!moved) return;
      const u = await states.updateOne({
        _id: cur._id,
        rev: cur.rev ?? null
      }, {
        $set: {
          data: cur.data,
          updatedAt: new Date()
        },
        $inc: {
          rev: 1
        }
      });
      if (u.modifiedCount) {
        console.log(`Moved ${moved} embedded photo(s) out of restaurant ${restaurantId} data`);
        return;
      }
    }
  })().catch(e => console.error('Image move failed:', e.message)).finally(() => imageMoves.delete(restaurantId));
}
app.get('/api/state', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, asyncRoute(async (req, res) => {
  let q = await states.findOne({ restaurantId: req.user.restaurantId });
  if (q) {
    const before = Number(q.rev) || 0;
    q = await migrateStoredMenu(req.user.restaurantId, q);
    if ((Number(q?.rev) || 0) !== before) {
      console.log(`Upgraded saved menu for restaurant ${req.user.restaurantId} to the Craving Point website catalog`);
    }
  }
  const data = q?.data || initialState;
  const rev = Number(q?.rev) || 0;
  // photos that older versions stored inside the data are moved out in the background,
  // so loading never waits on uploads; clients pick up the new links on their next refresh
  if (q && req.user.role === 'restaurant_admin') moveImagesInBackground(req);
  if (req.user.role === 'restaurant_admin') return res.json({
    ...data,
    _rev: rev
  });
  res.json({
    _rev: rev,
    ...staffView(data, req.user.permissions)
  });
}));
app.put('/api/state', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('state-write', 300, 60000), asyncRoute(async (req, res) => {
  const d = req.body;
  if (!d || !Array.isArray(d.menu) || !Array.isArray(d.inventory) || !Array.isArray(d.orders)) return res.status(400).json({
    error: 'State must include menu, inventory, and orders arrays.'
  });
  if (!isCloudinaryConfigured() && hasEmbeddedImage(d)) return res.status(503).json({
    error: 'Cloudinary is not configured. Menu photos cannot be saved until Cloudinary is enabled.'
  });
  // Photos must be uploaded to Cloudinary; the state document stores only their links.
  try {
    await moveEmbeddedImages(d, src => storeImage(req, src));
    d.menu = applyCatalogLinks(d.menu, catalogPhotoLinks).menu;
  } catch (e) {
    console.error('Image move failed:', e.message);
    return res.status(500).json({
      error: 'Could not save the dish photos. Please try again.'
    });
  }
  if (hasEmbeddedImage(d)) return res.status(503).json({
    error: 'A menu photo could not be moved to Cloudinary. No menu changes were saved; please try again.'
  });
  // a phone may still hold bills the server already folded into day totals, so the raw upload may be larger
  if (JSON.stringify(d).length > 12000000) return res.status(413).json({
    error: 'Data is too large. Please contact support.'
  });
  // optimistic concurrency: the write only succeeds if nobody saved since we read; otherwise merge again
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await states.findOne({
        restaurantId: req.user.restaurantId
      }),
      old = current?.data || initialState,
      oldRev = Number(current?.rev) || 0;
    // Orders already removed by the verified nightly archive must not return from a stale device.
    // Currently stored orders, including older open/unpaid bills, must survive until backed up again.
    const existingOrderIds = new Set((old.orders || []).map(o => String(o.id)));
    const existingOrderUids = new Set((old.orders || []).filter(o => o.uid).map(o => String(o.uid)));
    const wasArchived = (o, cutoff) => dailySummary.isArchivable(o, cutoff) && !(o.uid ? existingOrderUids.has(String(o.uid)) : existingOrderIds.has(String(o.id)));
    const incoming = old.archivedBefore ? { ...d, orders: d.orders.filter(o => !wasArchived(o, old.archivedBefore)) } : d;
    let next = {
        ...old
      },
      merged = false;
    if (req.user.role === 'restaurant_admin') {
      ({
        next,
        merged
      } = applyOwnerSave(old, oldRev, incoming));
    } else {
      try {
        next = applyStaffSave(old, incoming, req.user.permissions);
      } catch (e) {
        if (!e.status) throw e;
        return res.status(e.status).json({
          error: e.message
        });
      }
    }
    // day totals are made by the server; a device can only add days the server does not have (backup restore)
    const isOwner = req.user.role === 'restaurant_admin';
    const summaries = dailySummary.mergeSummaries(old.dailySummaries, isOwner ? d.dailySummaries : null);
    const archivedBefore = dailySummary.laterDay(old.archivedBefore, isOwner ? d.archivedBefore : '');
    if (Object.keys(summaries).length) next.dailySummaries = summaries;else delete next.dailySummaries;
    if (archivedBefore) {
      next.archivedBefore = archivedBefore;
      next.orders = (next.orders || []).filter(o => !wasArchived(o, archivedBefore));
    } else delete next.archivedBefore;
    if (dailySummary.sizeOf(next) > dailySummary.SIZE_LIMIT) return res.status(413).json({
      error: 'Data is too large. Please contact support.'
    });
    const doc = {
      restaurantId: req.user.restaurantId,
      data: next,
      rev: oldRev + 1,
      updatedAt: new Date()
    };
    const w = current ? await states.replaceOne({
      _id: current._id,
      rev: current.rev ?? null
    }, doc) : await states.replaceOne({
      restaurantId: req.user.restaurantId
    }, doc, {
      upsert: true
    });
    if (w.matchedCount || w.upsertedCount) return res.json({
      ok: true,
      rev: oldRev + 1,
      ...(merged && req.user.role === 'restaurant_admin' ? {
        state: {
          ...next,
          _rev: oldRev + 1
        }
      } : {})
    });
  }
  res.status(409).json({
    error: 'Another device is saving at the same moment. Please try again.'
  });
}));

// Revision of the saved data, so devices can check cheaply whether another device changed something.
app.get('/api/state/rev', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, asyncRoute(async (req, res) => {
  const restaurantId = req.user.restaurantId;
  let q = await states.findOne({ restaurantId }, {
    projection: { rev: 1, 'data.menu.id': 1, 'data.menu.menuRev': 1 },
  });
  if (q && migrateSavedMenu(q.data?.menu).changed) {
    const current = await states.findOne({ restaurantId });
    q = await migrateStoredMenu(restaurantId, current);
    console.log(`Upgraded saved menu for restaurant ${restaurantId} to the Craving Point website catalog`);
  }
  res.json({
    rev: Number(q?.rev) || 0,
    appLock: appLock.publicLock(req.restaurantAccount.appLock)
  });
}));

// Dish photos: uploaded once, then referenced by link from the menu.
function publicBase(req) {
  return String(process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}
async function storeImage(req, src) {
  const img = parseImageDataUrl(src);
  if (!img) return '';
  if (!isCloudinaryConfigured()) {
    const error = new Error('Cloudinary is not configured; image data is not stored in MongoDB.');
    error.status = 503;
    throw error;
  }
  const r = await cloudinary.uploader.upload(`data:${img.mime};base64,${img.buf.toString('base64')}`, {
    resource_type: 'image',
    folder: `craving-point/${req.user.restaurantId}/menu`
  });
  return r.secure_url;
}
app.post('/api/images', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('image-upload', 60, 60000), asyncRoute(async (req, res) => {
  if (req.user.role === 'restaurant_staff' && !(req.user.permissions || []).includes('menu')) return res.status(403).json({
    error: 'You do not have permission to change menu photos.'
  });
  const src = String(req.body?.dataUrl || '');
  if (!parseImageDataUrl(src)) return res.status(400).json({
    error: 'Choose a JPG, PNG, WebP or GIF image up to 3 MB.'
  });
  try {
    res.json({
      url: await storeImage(req, src)
    });
  } catch (e) {
    console.error('Image upload failed:', e.message);
    res.status(e.status || 500).json({
      error: e.status === 503 ? e.message : 'Could not upload the photo. Please try again.'
    });
  }
}));
app.get('/api/images/:id', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).end();
  const img = await menuImages.findOne({
    _id: id
  });
  if (!img) return res.status(404).end();
  res.removeHeader('Pragma');
  res.set({
    'Content-Type': img.mime,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  });
  res.send(Buffer.from(img.data.buffer ?? img.data));
}));
function rewriteMongoImageLinks(data, imageId, cloudinaryUrl) {
  let changed = false;
  const marker = `/api/images/${imageId}`;
  const replace = value => {
    if (typeof value !== 'string' || !value.includes(marker)) return value;
    changed = true;
    return cloudinaryUrl;
  };
  for (const item of Array.isArray(data?.menu) ? data.menu : []) {
    if (!item || typeof item !== 'object') continue;
    item.image = replace(item.image);
    if (item.variantImages && typeof item.variantImages === 'object') {
      for (const key of Object.keys(item.variantImages)) item.variantImages[key] = replace(item.variantImages[key]);
    }
  }
  return changed;
}
async function migrateMongoImagesToCloudinary() {
  if (!isCloudinaryConfigured()) {
    const count = await menuImages.countDocuments();
    if (count) console.warn(`Cloudinary is not configured; ${count} legacy menu image(s) remain in MongoDB and new image uploads are disabled.`);
    return;
  }
  const cursor = menuImages.find({});
  let migratedCount = 0;
  for await (const image of cursor) {
    try {
      const restaurantId = String(image.restaurantId || 'legacy');
      const buffer = Buffer.from(image.data?.buffer ?? image.data);
      const result = await cloudinary.uploader.upload(`data:${image.mime};base64,${buffer.toString('base64')}`, {
        resource_type: 'image',
        folder: `craving-point/${restaurantId}/menu`,
        public_id: `legacy-mongo-${image._id}`,
        overwrite: true,
      });
      let migrated = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const state = await states.findOne({ restaurantId: image.restaurantId });
        if (!state?.data || !rewriteMongoImageLinks(state.data, image._id, result.secure_url)) {
          migrated = true;
          break;
        }
        const saved = await states.updateOne(
          { _id: state._id, rev: state.rev ?? null },
          { $set: { data: state.data, updatedAt: new Date() }, $inc: { rev: 1 } },
        );
        if (saved.modifiedCount) {
          migrated = true;
          break;
        }
      }
      if (migrated) {
        await menuImages.deleteOne({ _id: image._id });
        migratedCount++;
      }
    } catch (error) {
      console.error('Could not migrate a MongoDB menu image to Cloudinary:', error.message);
    }
  }
  const remaining = await menuImages.countDocuments();
  if (remaining) console.warn(`${remaining} legacy menu image(s) could not be migrated and remain in MongoDB.`);
  else if (migratedCount) console.log(`Migrated ${migratedCount} legacy menu image(s) from MongoDB to Cloudinary.`);
}
async function syncCatalogPhotoLinks() {
  updateSeedPhotoLinks();
  if (!catalogPhotoLinks.size) return;
  const allPhotoLinks = new Map([...catalogPhotoLinks, ...catalogPhotoAliases]);
  const cursor = states.find({ 'data.menu.image': { $in: [...allPhotoLinks.keys()] } });
  for await (const original of cursor) {
    let current = original;
    for (let attempt = 0; current && attempt < 5; attempt++) {
      const result = applyCatalogLinks(current.data?.menu, catalogPhotoLinks);
      const generated = applyGeneratedPhotoAliases(result.menu, generatedSources, catalogPhotoLinks, catalogPhotoAliases);
      if (!result.changed && !generated.changed) break;
      const saved = await states.updateOne({ _id: current._id, rev: current.rev ?? null }, {
        $set: { 'data.menu': generated.menu, updatedAt: new Date() },
        $inc: { rev: 1 },
      });
      if (saved.modifiedCount) break;
      current = await states.findOne({ _id: current._id });
    }
  }
}
async function migrateCatalogPhotosToCloudinary() {
  if (!isCloudinaryConfigured()) return;
  // Publish the supplied dish photos first, preserving any separately customized photos.
  for (const [id, file] of Object.entries(GENERATED_MENU_PHOTOS)) {
    const source = generatedSources.get(id);
    if (!source || generatedVersions.has(source)) continue;
    try {
      const result = await cloudinary.uploader.upload(path.join(__dirname, 'assets', 'menu', file), {
        resource_type: 'image', folder: 'craving-point/catalog', public_id: 'generated-v1-' + id,
        overwrite: false, unique_filename: false,
      });
      if (!result.secure_url || new URL(result.secure_url).protocol !== 'https:') throw Error('Invalid Cloudinary URL.');
      const previous = catalogPhotoLinks.get(source);
      const previousUrls = [...new Set([...(previous ? [previous] : []),
        ...[...catalogPhotoAliases].filter(([, target]) => target === previous).map(([old]) => old)])];
      await catalogImages.updateOne({ _id: `${process.env.CLOUDINARY_CLOUD_NAME}:${crypto.createHash('sha256').update(source).digest('hex').slice(0, 24)}` }, {
        $set: { cloud: process.env.CLOUDINARY_CLOUD_NAME, source, url: result.secure_url, assetVersion: 1, previousUrls },
      }, { upsert: true });
      for (const old of previousUrls) if (old !== result.secure_url) catalogPhotoAliases.set(old, result.secure_url);
      catalogPhotoLinks.set(source, result.secure_url);
      generatedVersions.add(source);
    } catch (e) { console.error('Generated dish photo could not be published:', id, e.message); }
  }
  await syncCatalogPhotoLinks();
  // Some website image paths return the SPA's HTML with HTTP 200. Do not send those to Cloudinary.
  const remaining = catalogPhotoSources.filter(source => !catalogPhotoLinks.has(source) && ![...generatedSources.values()].includes(source));
  let next = 0;
  async function importWorker() {
    while (next < remaining.length) {
      const source = remaining[next++];
      try {
        const response = await fetch(source, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
        if (!response.ok || !String(response.headers.get('content-type') || '').toLowerCase().startsWith('image/')) continue;
        const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 24);
        const result = await cloudinary.uploader.upload(source, {
          resource_type: 'image', folder: 'craving-point/catalog', public_id: hash,
          overwrite: false, unique_filename: false,
        });
        if (!result.secure_url || new URL(result.secure_url).protocol !== 'https:') throw Error('Invalid Cloudinary URL.');
        await catalogImages.updateOne({ _id: `${process.env.CLOUDINARY_CLOUD_NAME}:${hash}` }, {
          $set: { cloud: process.env.CLOUDINARY_CLOUD_NAME, source, url: result.secure_url },
        }, { upsert: true });
        catalogPhotoLinks.set(source, result.secure_url);
      } catch { /* An unavailable website photo can be retried on the next startup. */ }
    }
  }
  await Promise.all(Array.from({ length: 6 }, importWorker));
  await syncCatalogPhotoLinks();
  console.log(`Cloudinary catalog photos: ${catalogPhotoLinks.size}/${catalogPhotoSources.length}`);
}
app.post('/api/notifications/order', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('customer-messages', 240, 3600000), asyncRoute(async (req, res) => {
  const stateDoc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    orders = stateDoc?.data?.orders || [],
    order = orders.find(x => x.id === String(req.body?.id || ''));
  if (!order) return res.status(404).json({
    error: 'Order not found.'
  });
  if (!order.confirmationConsent) return res.status(400).json({
    error: 'Customer message consent was not recorded.'
  });
  if (order.confirmationQueuedAt) return res.json({
    queued: true,
    duplicate: true,
    channel: order.confirmationChannel
  });
  if (order.status === 'Held') return res.status(400).json({
    error: 'Held orders do not send customer confirmations.'
  });
  const channel = order.confirmationChannel;
  if (!['sms', 'whatsapp'].includes(channel)) return res.status(400).json({
    error: 'Choose SMS or WhatsApp for this confirmation.'
  });
  const phone = normalizePhone(order.customerPhone);
  if (!phone) return res.status(400).json({
    error: 'Enter a valid customer phone number with country code.'
  });
  const restaurant = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        name: 1
      }
    }),
    name = restaurant?.name || 'Restaurant',
    items = (order.items || []).map(x => String(x.quantity || 1) + ' × ' + String(x.name || 'Item') + (x.size && x.size !== 'regular' ? ' (' + x.size + ')' : '')).slice(0, 8).join(', '),
    total = '₹' + Number(order.total || 0).toLocaleString('en-IN'),
    body = 'Thank you, ' + (order.customer || 'Guest') + '. Your order ' + order.id + ' at ' + name + ' (' + order.type + ') is confirmed. Items: ' + (items || 'as ordered') + '. Total: ' + total + '. Payment: ' + (order.payment || 'Pending') + '.';
  const variables = {
    '1': String(order.customer || 'Guest'),
    '2': name,
    '3': String(order.id),
    '4': String(order.type || 'Order'),
    '5': items || 'As ordered',
    '6': total,
    '7': String(order.payment || 'Pending')
  };
  try {
    const sent = await sendCustomerNotification({
      channel,
      phone,
      body,
      templateSid: process.env.TWILIO_ORDER_WHATSAPP_CONTENT_SID,
      variables
    });
    const sentAt = new Date();
    await states.updateOne({
      restaurantId: req.user.restaurantId,
      'data.orders.id': order.id
    }, {
      $set: {
        'data.orders.$.confirmationQueuedAt': sentAt,
        'data.orders.$.confirmationMessageSid': sent.sid
      }
    });
    res.json({
      queued: true,
      channel,
      status: sent.status
    });
  } catch (error) {
    res.status(error.status || 502).json({
      error: error.message || 'Could not send the confirmation.'
    });
  }
}));
app.post('/api/notifications/reservation', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, tenantThrottle('customer-messages', 240, 3600000), asyncRoute(async (req, res) => {
  const stateDoc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    reservations = stateDoc?.data?.reservations || [],
    reservation = reservations.find(x => x.id === String(req.body?.id || ''));
  if (!reservation) return res.status(404).json({
    error: 'Reservation not found.'
  });
  if (!reservation.confirmationConsent) return res.status(400).json({
    error: 'Customer message consent was not recorded.'
  });
  if (reservation.confirmationQueuedAt) return res.json({
    queued: true,
    duplicate: true,
    channel: reservation.confirmationChannel
  });
  const channel = reservation.confirmationChannel;
  if (!['sms', 'whatsapp'].includes(channel)) return res.status(400).json({
    error: 'Choose SMS or WhatsApp for this confirmation.'
  });
  const phone = normalizePhone(reservation.phone);
  if (!phone) return res.status(400).json({
    error: 'Enter a valid customer phone number with country code.'
  });
  const restaurant = await restaurants.findOne({
      id: req.user.restaurantId
    }, {
      projection: {
        name: 1
      }
    }),
    name = restaurant?.name || 'Restaurant',
    date = reservation.date ? new Date(reservation.date + 'T12:00:00').toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }) : 'Date to be confirmed',
    table = reservation.tableLabel || 'Table to be confirmed',
    guests = String(reservation.guests || 1),
    body = 'Hello ' + (reservation.customer || 'Guest') + ', your table at ' + name + ' is reserved for ' + date + ' at ' + (reservation.time || 'time to be confirmed') + '. Table: ' + table + '. Guests: ' + guests + '.' + (reservation.notes ? ' Note: ' + reservation.notes : '');
  const variables = {
    '1': String(reservation.customer || 'Guest'),
    '2': name,
    '3': date,
    '4': String(reservation.time || ''),
    '5': table,
    '6': guests,
    '7': String(reservation.notes || '')
  };
  try {
    const sent = await sendCustomerNotification({
      channel,
      phone,
      body,
      templateSid: process.env.TWILIO_RESERVATION_WHATSAPP_CONTENT_SID,
      variables
    });
    const sentAt = new Date();
    await states.updateOne({
      restaurantId: req.user.restaurantId,
      'data.reservations.id': reservation.id
    }, {
      $set: {
        'data.reservations.$.confirmationQueuedAt': sentAt,
        'data.reservations.$.confirmationMessageSid': sent.sid
      }
    });
    res.json({
      sent: true,
      channel,
      status: sent.status
    });
  } catch (error) {
    res.status(error.status || 502).json({
      error: error.message || 'Could not send the confirmation.'
    });
  }
}));
app.post('/api/menu-items/:itemId/image', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, requireManagementUnlock, safeId, upload.single('image'), asyncRoute(async (req, res) => {
  if (!isCloudinaryConfigured()) {
    return res.status(503).json({
      error: 'Image upload is not configured. Contact support.'
    });
  }
  if (!req.file) {
    return res.status(400).json({
      error: 'No image file provided.'
    });
  }
  const itemId = req.params.itemId,
    rawVariant = String(req.body?.variant || '').toLowerCase(),
    variant = /^[a-z0-9_-]{1,32}$/.test(rawVariant) ? rawVariant : null;
  try {
    const uploadStream = cloudinary.uploader.upload_stream({
        resource_type: 'image',
        folder: `al-farooq/${req.user.restaurantId}/menu-items`,
        public_id: `${itemId}${variant ? '-' + variant : ''}`
      }, (err, result) => {
        if (err) {
          console.error('Cloudinary upload error:', err.message);
          return res.status(500).json({
            error: 'Failed to upload image. Please try again.'
          });
        }
        const stateDoc = states.findOne({
          restaurantId: req.user.restaurantId
        });
        stateDoc.then(doc => {
          const data = doc?.data || initialState,
            menu = data.menu || [],
            item = menu.find(m => m.id === itemId);
          if (item) {
            if (variant && Array.isArray(item.variants)) {
              item.variantImages = item.variantImages || {};
              item.variantImages[variant] = result.secure_url;
            } else {
              item.image = result.secure_url;
            }
            states.updateOne({
              restaurantId: req.user.restaurantId
            }, {
              $set: {
                'data.menu': menu,
                updatedAt: new Date()
              }
            }, {
              upsert: true
            });
          }
          res.json({
            url: result.secure_url,
            publicId: result.public_id,
            width: result.width,
            height: result.height,
            itemId,
            variant
          });
        });
      }),
      bufferStream = Readable.from(req.file.buffer);
    bufferStream.pipe(uploadStream);
  } catch (e) {
    console.error('Upload error:', e.message);
    res.status(500).json({
      error: 'Failed to process upload. Please try again.'
    });
  }
}));
app.get('/api/menu-items/:itemId/images', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, requireManagementUnlock, safeId, asyncRoute(async (req, res) => {
  const itemId = req.params.itemId,
    doc = await states.findOne({
      restaurantId: req.user.restaurantId
    }),
    menu = doc?.data?.menu || [],
    item = menu.find(m => m.id === itemId);
  if (!item) return res.status(404).json({
    error: 'Menu item not found.'
  });
  res.json({
    itemId,
    name: item.name,
    image: item.image || null,
    variantImages: item.variantImages || {}
  });
}));
/* ============ THERMAL PRINTER API ============ */
const ThermalPrinterService = require('./print-service.js');
const printerService = new ThermalPrinterService();
/* Printer routes require auth + restaurant role + restaurant account access */
app.get('/api/print/printers', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, (req, res) => {
  try {
    const printers = Object.entries(printerService.printers).map(([id, config]) => ({
      id,
      name: config.name,
      host: config.host,
      port: config.port
    }));
    res.json(printers);
  } catch {
    res.status(500).json({
      error: 'Could not list printers.'
    });
  }
});
app.post('/api/print/test/:printerId', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, safePrinterId, asyncRoute(async (req, res) => {
  try {
    const result = await printerService.testPrinter(req.params.printerId);
    res.json({
      success: true,
      printer: result.printer
    });
  } catch {
    res.status(503).json({
      error: 'Printer is not reachable. Check it is on and connected to the network.'
    });
  }
}));
app.post('/api/print/bill', auth, requireRole('restaurant_admin', 'restaurant_staff'), restaurantAccess, asyncRoute(async (req, res) => {
  try {
    const {
      printerId,
      billData
    } = req.body;
    if (!printerId || typeof printerId !== 'string' || !/^[a-zA-Z0-9_\-]{1,64}$/.test(printerId) || !billData) return res.status(400).json({
      error: 'printerId and billData required'
    });
    const buffer = printerService.formatBill(billData);
    const result = await printerService.print(printerId, buffer);
    res.json({
      success: true,
      printer: result.printer
    });
  } catch {
    res.status(500).json({
      error: 'Print failed. Check the printer connection and try again.'
    });
  }
}));
app.use((err, req, res, next) => {
  const rid = req.requestId || '-';
  console.error('[ERROR]', JSON.stringify({
    ts: new Date().toISOString(),
    rid,
    message: err?.message || String(err),
    stack: process.env.NODE_ENV === 'development' ? err?.stack : undefined
  }));
  if (res.headersSent) return next(err);
  res.status(500).json({
    error: 'Server error. Please try again.'
  });
});
const port = Number(process.env.PORT) || 10000;
init().then(() => {
  app.listen(port, '0.0.0.0', () => console.log(`Craving Point API listening on ${port}`));
  setImmediate(() => void migrateMongoImagesToCloudinary().catch(e => console.error('Legacy image migration failed:', e.message)));
  setImmediate(() => void migrateCatalogPhotosToCloudinary().catch(e => console.error('Catalog image migration failed:', e.message)));
  // Check each restaurant's saved India-time schedule and retry missed or failed backups.
  const checkBackups = () => {
    void runDailyBackups();
  };
  checkBackups();
  setInterval(checkBackups, 60_000).unref();
}).catch(e => {
  console.error('Database startup failed:', e.message);
  process.exit(1);
});
