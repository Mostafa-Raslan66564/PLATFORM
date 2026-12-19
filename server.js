const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { promisify } = require('util');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

// دعم fetch في بيئة Node.js (يعمل مباشرة في Node 18+، أو عبر node-fetch في النسخ الأقدم)
const fetchFn =
  typeof fetch === 'function'
    ? fetch
    : (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const app = express();
// خلف وكيل الاستضافة (Render/Railway/Heroku/Nginx) يجب الوثوق بالوكيل ليعمل تحديد المحاولات لكل عنوان IP وليس للوكيل كله
app.set('trust proxy', process.env.TRUST_PROXY === '0' ? false : (Number(process.env.TRUST_PROXY) || 1));
const PORT = process.env.PORT || 3000;
const webPush = require('web-push');
const pbkdf2 = promisify(crypto.pbkdf2);
const SYNC_DB_URL = String(process.env.PUSH_SYNC_DB_URL || 'https://platform-ac62f-default-rtdb.firebaseio.com').replace(/\/+$/, '');
const SYNC_DB_TOKEN = process.env.PUSH_SYNC_DB_TOKEN || '';
const PUSH_DATA_DIR = process.env.PUSH_DATA_DIR || path.join(os.homedir(), '.qu-push-data');
const PUSH_STATE_FILE = path.join(PUSH_DATA_DIR, 'state.json');
let PUSH_AUTH_SECRET = process.env.PUSH_AUTH_SECRET || '';
let VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
let VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
let VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';
// ضبط تلقائي: إن لم تُضبط المتغيرات تُولَّد المفاتيح مرة واحدة وتُحفظ في مجلد البيانات فتعمل الإشعارات بلا إعداد يدوي.
// (المتغيرات إن وُجدت لها الأولوية. إن كان مجلد البيانات غير دائم تتغيّر المفاتيح عند كل نشر وسيُعاد ربط الأجهزة تلقائياً عند فتح الموقع.)
const KEYS_FILE = path.join(PUSH_DATA_DIR, 'keys.json');
let autoKeys = null;
try { autoKeys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')); } catch (error) { autoKeys = null; }
if (!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) || PUSH_AUTH_SECRET.length < 32 || !VAPID_SUBJECT) {
  let changed = false;
  if (!autoKeys || typeof autoKeys !== 'object') autoKeys = {};
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    if (!autoKeys.publicKey || !autoKeys.privateKey) { const k = webPush.generateVAPIDKeys(); autoKeys.publicKey = k.publicKey; autoKeys.privateKey = k.privateKey; changed = true; }
    VAPID_PUBLIC_KEY = autoKeys.publicKey; VAPID_PRIVATE_KEY = autoKeys.privateKey;
  }
  if (PUSH_AUTH_SECRET.length < 32) {
    if (!autoKeys.authSecret || autoKeys.authSecret.length < 32) { autoKeys.authSecret = crypto.randomBytes(48).toString('hex'); changed = true; }
    PUSH_AUTH_SECRET = autoKeys.authSecret;
  }
  if (!VAPID_SUBJECT) VAPID_SUBJECT = 'mailto:admin@example.com';
  if (changed) {
    try { fs.mkdirSync(PUSH_DATA_DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(KEYS_FILE, JSON.stringify(autoKeys), { mode: 0o600 }); console.log('تم توليد مفاتيح Web Push تلقائياً وحفظها في ' + KEYS_FILE); }
    catch (error) { console.error('تعذّر حفظ مفاتيح Web Push (ستتغيّر عند إعادة التشغيل):', error.message); }
  }
}
let PUSH_READY = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT && PUSH_AUTH_SECRET.length >= 32);
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const authAttempts = new Map();
if (PUSH_READY) {
  try {
    webPush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  } catch (error) {
    PUSH_READY = false;
    console.error('إعدادات VAPID غير صالحة:', error.message);
  }
}

// إعدادات WaAPI
const WAAPI_TOKEN = process.env.WAAPI_TOKEN || 'YOUR_API_TOKEN';
const WAAPI_INSTANCE_ID = process.env.WAAPI_INSTANCE_ID || '108518';
const WAAPI_URL = `https://waapi.app/api/v1/instances/${WAAPI_INSTANCE_ID}/client/action/send-message`;

// قراءة بيانات JSON و x-www-form-urlencoded
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: true }));

// لا تُقدَّم ملفات الخادم أو الإعدادات أو بيانات الاشتراكات للعامة (كان express.static يكشف server.js وpackage.json وغيرها)
const BLOCKED_STATIC = /^\/(server\.js|package(-lock)?\.json|_?\.gitignore|\.env.*|\.git(\/|$).*|readme\.md|push_setup\.md|node_modules(\/|$).*|data(\/|$).*|subscriptions\.json)$/i;
app.use((req, res, next) => {
  let requested;
  try { requested = decodeURIComponent(req.path); } catch (error) { return res.status(400).end(); }
  if (BLOCKED_STATIC.test(requested) || /(^|\/)\.(?!well-known)/.test(requested)) return res.status(404).end();
  next();
});

// تقديم ملفات الواجهة الأمامية (مثل index.html) إذا كانت في المجلد الرئيسي
app.use(express.static(path.join(__dirname), {
  setHeaders(res, filePath) {
    // يجب ألّا يُخزَّن sw.js مؤقتاً حتى تصل تحديثات الإشعارات للأجهزة فوراً
    if (/[\\/]sw\.js$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
}));

function loadPushState() {
  try {
    const state = JSON.parse(fs.readFileSync(PUSH_STATE_FILE, 'utf8'));
    return {
      subscriptions: Array.isArray(state.subscriptions) ? state.subscriptions : [],
      seenNotificationIds: Array.isArray(state.seenNotificationIds) ? state.seenNotificationIds : [],
      delivered: state.delivered && typeof state.delivered === 'object' ? state.delivered : {},
      initialized: state.initialized === true,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('تعذّر قراءة بيانات Web Push:', error.message);
    return { subscriptions: [], seenNotificationIds: [], delivered: {}, initialized: false };
  }
}

const pushState = loadPushState();
let persistQueue = Promise.resolve();

function persistPushState() {
  const snapshot = JSON.stringify(pushState);
  persistQueue = persistQueue.catch(() => {}).then(async () => {
    await fs.promises.mkdir(PUSH_DATA_DIR, { recursive: true, mode: 0o700 });
    const temporaryFile = PUSH_STATE_FILE + '.tmp';
    await fs.promises.writeFile(temporaryFile, snapshot, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temporaryFile, PUSH_STATE_FILE);
  });
  return persistQueue;
}

function base64Url(value) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodeBase64Url(value) {
  const normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized + '='.repeat((4 - normalized.length % 4) % 4), 'base64');
}

function createPushToken(email) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ sub: email, iat: now, exp: now + TOKEN_TTL_SECONDS }));
  const body = header + '.' + payload;
  const signature = crypto.createHmac('sha256', PUSH_AUTH_SECRET).update(body).digest();
  return body + '.' + base64Url(signature);
}

function verifyPushToken(token) {
  if (!PUSH_AUTH_SECRET || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const body = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', PUSH_AUTH_SECRET).update(body).digest();
  const actual = decodeBase64Url(parts[2]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const claims = JSON.parse(decodeBase64Url(parts[1]).toString('utf8'));
    if (!claims.sub || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000) return null;
    return String(claims.sub).trim().toLowerCase();
  } catch (error) {
    return null;
  }
}

function pushIdentity(req, res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const email = match && verifyPushToken(match[1]);
  if (!email) return res.status(401).json({ success: false, message: 'انتهت صلاحية التحقق. أعد تسجيل الدخول.' });
  req.pushEmail = email;
  next();
}

function authRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const entry = authAttempts.get(key);
  if (entry && now - entry.started < 60000 && entry.count >= 10) {
    return res.status(429).json({ success: false, message: 'محاولات كثيرة. حاول بعد دقيقة.' });
  }
  if (!entry || now - entry.started >= 60000) authAttempts.set(key, { started: now, count: 1 });
  else entry.count++;
  next();
}

function decodeFirebaseKeys(value) {
  if (Array.isArray(value)) return value.map(decodeFirebaseKeys);
  if (!value || typeof value !== 'object') return value;
  const decoded = {};
  Object.entries(value).forEach(([key, item]) => {
    decoded[key.replace(/%2E|%24|%23|%5B|%5D|%2F/gi, part => ({
      '%2E': '.', '%24': '$', '%23': '#', '%5B': '[', '%5D': ']', '%2F': '/',
    })[part.toUpperCase()]) ] = decodeFirebaseKeys(item);
  });
  return decoded;
}

async function loadSharedAppData() {
  const headers = { Accept: 'application/json' };
  if (SYNC_DB_TOKEN) headers.Authorization = 'Bearer ' + SYNC_DB_TOKEN;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetchFn(SYNC_DB_URL + '/qu/data.json', { headers, signal: controller.signal });
    if (!response.ok) throw new Error('تعذّر قراءة بيانات الحسابات من قاعدة المزامنة (' + response.status + ')');
    return decodeFirebaseKeys(await response.json());
  } finally {
    clearTimeout(timeout);
  }
}

function accountExists(data, email) {
  return email === String(data.adminEmail || '').trim().toLowerCase()
    || (Array.isArray(data.users) && data.users.some(user => user && String(user.email || '').trim().toLowerCase() === email))
    || (Array.isArray(data.students) && data.students.some(student => student && String(student.email || '').trim().toLowerCase() === email));
}

async function verifyAccountPassword(data, email, password) {
  const creds = data.creds && data.creds[email];
  if (creds && /^[a-f0-9]{32}$/i.test(String(creds.salt || ''))
      && /^[a-f0-9]{64}$/i.test(String(creds.hash || '')) && !creds.reset) {
    const actual = await pbkdf2(String(password), Buffer.from(creds.salt, 'hex'), 120000, 32, 'sha256');
    const expected = Buffer.from(creds.hash, 'hex');
    return crypto.timingSafeEqual(actual, expected);
  }
  const people = (Array.isArray(data.users) ? data.users : []).concat(Array.isArray(data.students) ? data.students : []);
  const account = people.find(person => person && String(person.email || '').trim().toLowerCase() === email);
  if (!account || typeof account.pass !== 'string' || account.pass.length === 0) return false;
  const actual = Buffer.from(String(password));
  const expected = Buffer.from(account.pass);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function cleanSubscription(value) {
  if (!value || typeof value !== 'object' || typeof value.endpoint !== 'string') return null;
  let endpoint;
  try {
    endpoint = new URL(value.endpoint);
    const allowedHosts = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
    const trustedHost = allowedHosts.some(host => endpoint.hostname === host || endpoint.hostname.endsWith('.' + host));
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password
        || endpoint.hash || !trustedHost || value.endpoint.length > 2048) return null;
  } catch (error) {
    return null;
  }
  const keys = value.keys;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  if (!/^[A-Za-z0-9_-]+$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]+$/.test(keys.auth)) return null;
  if (decodeBase64Url(keys.p256dh).length !== 65 || decodeBase64Url(keys.auth).length !== 16) return null;
  return { endpoint: endpoint.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

app.get('/api/push/public-key', (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, message: 'إعدادات Web Push غير مكتملة على الخادم.' });
  res.json({ success: true, publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push/auth', authRateLimit, async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, message: 'إعدادات Web Push غير مكتملة على الخادم.' });
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  const password = req.body && req.body.password;
  if (!email || email.length > 254 || typeof password !== 'string' || password.length > 1024) {
    return res.status(400).json({ success: false, message: 'أدخل البريد وكلمة المرور.' });
  }
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, email) || !(await verifyAccountPassword(data, email, password))) {
      return res.status(401).json({ success: false, message: 'تعذّر التحقق من بيانات الحساب. تأكد من مزامنة كلمة المرور ثم أعد المحاولة.' });
    }
    return res.json({ success: true, token: createPushToken(email), expiresIn: TOKEN_TTL_SECONDS });
  } catch (error) {
    console.error('تعذّر التحقق من حساب Web Push:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر الاتصال بقاعدة الحسابات المشتركة.' });
  }
});

app.post('/api/push/subscribe', pushIdentity, async (req, res) => {
  const subscription = cleanSubscription(req.body && req.body.subscription);
  if (!subscription) return res.status(400).json({ success: false, message: 'بيانات اشتراك الجهاز غير صالحة.' });
  const existing = pushState.subscriptions.find(item => item.subscription.endpoint === subscription.endpoint);
  const count = pushState.subscriptions.filter(item => item.email === req.pushEmail).length;
  if (!existing && count >= 10) return res.status(429).json({ success: false, message: 'وصلت إلى حد 10 أجهزة لهذا الحساب.' });
  const record = { email: req.pushEmail, subscription, prefs: sanitizePrefs(req.body && req.body.prefs), updatedAt: Date.now() };
  if (existing) Object.assign(existing, record);
  else pushState.subscriptions.push(record);
  try {
    await persistPushState();
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر حفظ اشتراك Web Push:', error.message);
    return res.status(500).json({ success: false, message: 'تعذّر حفظ اشتراك هذا الجهاز.' });
  }
});

app.post('/api/push/unsubscribe', pushIdentity, async (req, res) => {
  const endpoint = String(req.body && req.body.endpoint || '');
  const before = pushState.subscriptions.length;
  pushState.subscriptions = pushState.subscriptions.filter(item => !(item.email === req.pushEmail && item.subscription.endpoint === endpoint));
  if (before === pushState.subscriptions.length) return res.json({ success: true });
  try {
    await persistPushState();
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر حذف اشتراك Web Push:', error.message);
    return res.status(500).json({ success: false, message: 'تعذّر إيقاف اشتراك هذا الجهاز.' });
  }
});

function sanitizePrefs(value) {
  const p = value && typeof value === 'object' ? value : {};
  return { hideBody: !!p.hideBody, silent: !!p.silent };
}
function withPrefs(message, prefs) {
  if (!prefs) return message;
  const out = { ...message };
  if (prefs.hideBody) { out.title = 'بالقرآن نحيا'; out.body = 'لديك إشعار جديد.'; }
  if (prefs.silent) out.silent = true;
  return out;
}
app.post('/api/push/prefs', pushIdentity, async (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  const record = pushState.subscriptions.find(item => item.subscription.endpoint === endpoint && item.email === req.pushEmail);
  if (!record) return res.status(404).json({ success: false, message: 'هذا الجهاز غير مفعّل للإشعارات.' });
  record.prefs = sanitizePrefs(req.body.prefs);
  try { await persistPushState(); return res.json({ success: true }); }
  catch (error) { return res.status(500).json({ success: false, message: 'تعذّر حفظ الإعدادات.' }); }
});

app.post('/api/push/test', pushIdentity, async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, message: 'إعدادات Web Push غير مكتملة على الخادم.' });
  const notificationId = 'push-test-' + Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex');
  const result = await sendPushToEmail(req.pushEmail, {
    id: notificationId,
    title: 'اختبار إشعارات بالقرآن نحيا',
    body: 'هذا اختبار لإشعار النظام خارج مركز الإشعارات.',
    url: './',
    icon: './شعار.png',
    tag: notificationId,
    recipient: req.pushEmail,
    timestamp: Date.now(),
    data: {},
  });
  if (result.changed) {
    try {
      await persistPushState();
    } catch (error) {
      console.error('تعذّر حفظ نتيجة اختبار Web Push:', error.message);
      return res.status(500).json({ success: false, message: 'تعذّر حفظ حالة إرسال الاختبار.' });
    }
  }
  if (!result.targets) return res.status(409).json({ success: false, message: 'لا يوجد جهاز مشترك لهذا الحساب. فعّل الإشعارات أولاً.' });
  if (!result.delivered) return res.status(502).json({ success: false, message: 'تعذّر إيصال الاختبار إلى أي جهاز. تحقق من الاشتراك وحاول مجدداً.' });
  return res.json({ success: true, devices: result.delivered });
});

function inboxItems(data) {
  const inbox = data && data.inbox && typeof data.inbox === 'object' ? data.inbox : {};
  const result = [];
  Object.entries(inbox).forEach(([email, value]) => {
    const messages = Array.isArray(value) ? value : (value && typeof value === 'object' ? Object.values(value) : []);
    messages.forEach(item => {
      if (item && item.id && item.title) {
        result.push({ email: email.trim().toLowerCase(), item });
      }
    });
  });
  return result;
}

async function sendPushToEmail(email, message) {
  const targets = pushState.subscriptions.filter(record => record.email === email);
  let delivered = 0;
  let failed = 0;
  let changed = false;
  for (const record of targets) {
    const deliveryKey = crypto.createHash('sha256').update(record.subscription.endpoint + '|' + email + '|' + message.id).digest('hex');
    if (pushState.delivered[deliveryKey]) {
      delivered++;
      continue;
    }
    try {
      await webPush.sendNotification(record.subscription, JSON.stringify(withPrefs(message, record.prefs)), { TTL: 86400, urgency: 'normal' });
      pushState.delivered[deliveryKey] = Date.now();
      delivered++;
      changed = true;
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        pushState.subscriptions = pushState.subscriptions.filter(saved => saved.subscription.endpoint !== record.subscription.endpoint);
        pushState.delivered[deliveryKey] = Date.now();
        delivered++;
        changed = true;
      } else {
        console.error('تعذّر إرسال Web Push:', error.statusCode || error.message);
        failed++;
      }
    }
  }
  return { targets: targets.length, delivered, failed, changed };
}

async function deliverPush(email, item) {
  return sendPushToEmail(email, {
    id: String(item.id),
    title: String(item.title).slice(0, 120),
    body: String(item.text || '').slice(0, 500),
    url: './?quNotification=' + encodeURIComponent(String(item.id)),
    icon: './شعار.png',
    tag: String(item.id),
    recipient: email,
    timestamp: Number(item.ts) || Date.now(),
    read: false,
    data: item.ref || {},
  });
}

let inboxPolling = false;
async function pollNotificationInbox() {
  if (!PUSH_READY || inboxPolling) return;
  inboxPolling = true;
  try {
    const data = await loadSharedAppData();
    const messages = inboxItems(data);
    if (!pushState.initialized) {
      pushState.seenNotificationIds = messages.map(entry => entry.email + ':' + entry.item.id).slice(-20000);
      pushState.initialized = true;
      await persistPushState();
      return;
    }
    const seen = new Set(pushState.seenNotificationIds);
    let changed = false;
    for (const entry of messages) {
      const key = entry.email + ':' + entry.item.id;
      if (seen.has(key)) continue;
      const delivery = await deliverPush(entry.email, entry.item);
      if (delivery.changed) changed = true;
      if (delivery.failed === 0) {
        seen.add(key);
        pushState.seenNotificationIds.push(key);
        changed = true;
      }
    }
    if (pushState.seenNotificationIds.length > 20000) {
      pushState.seenNotificationIds = pushState.seenNotificationIds.slice(-20000);
      changed = true;
    }
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    Object.keys(pushState.delivered).forEach(key => {
      if (pushState.delivered[key] < cutoff) {
        delete pushState.delivered[key];
        changed = true;
      }
    });
    if (changed) await persistPushState();
  } catch (error) {
    console.error('تعذّر فحص صندوق إشعارات Web Push:', error.message);
  } finally {
    inboxPolling = false;
  }
}

// تنسيق الرقم إلى صيغة chatId الخاصة بـ WaAPI مثل 96179369895@c.us
function formatChatId(to) {
  if (!to) return '96179369895@c.us';
  const trimmed = String(to).trim();
  if (trimmed.endsWith('@c.us') || trimmed.endsWith('@g.us')) {
    return trimmed;
  }
  const digitsOnly = trimmed.replace(/\D/g, '');
  return `${digitsOnly}@c.us`;
}

// دالة إرسال رسالة واتساب عبر WaAPI
async function sendWhatsAppMessage({ to, body }) {
  const chatId = formatChatId(to);

  const requestOptions = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${WAAPI_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      chatId,
      message: body,
    }),
  };

  const response = await fetchFn(WAAPI_URL, requestOptions);
  const resultText = await response.text();

  try {
    return { ok: response.ok, status: response.status, data: JSON.parse(resultText) };
  } catch {
    return { ok: response.ok, status: response.status, data: resultText };
  }
}

// ===== معاينة الروابط (عنوان + صورة الصفحة) مع حماية من SSRF =====
function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === '::1' || x === '::' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x)) return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  return true;
}
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    if (!list.length || list.some(item => isPrivateAddress(item.address))) return callback(new Error('blocked address'));
    callback(null, address, family);
  });
}
function decodeEntities(v) {
  return String(v || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&'; if (k === 'lt') return '<'; if (k === 'gt') return '>';
    if (k === 'quot') return '"'; if (k === 'apos') return "'"; if (k === 'nbsp') return ' ';
    const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    try { return String.fromCodePoint(code); } catch (error) { return ''; }
  }).replace(/\s+/g, ' ').trim();
}
function fetchPageHead(urlString, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlString); } catch (error) { return reject(new Error('bad url')); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return reject(new Error('bad url'));
    if (u.port && u.port !== '80' && u.port !== '443') return reject(new Error('bad port'));
    const bare = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(bare) && isPrivateAddress(bare)) return reject(new Error('blocked address'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET', timeout: 7000, lookup: safeLookup,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuranPlatformPreview/1.0)', Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'ar,en;q=0.8' },
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 3) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u).href; } catch (error) { return reject(error); }
        return fetchPageHead(next, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200 || !/html|xml/i.test(res.headers['content-type'] || '')) { res.resume(); return reject(new Error('not html')); }
      const chunks = []; let size = 0;
      res.on('data', chunk => { chunks.push(chunk); size += chunk.length; if (size > 400000) { res.destroy(); } });
      const finish = () => {
        const buffer = Buffer.concat(chunks);
        const cs = /charset=([\w-]+)/i.exec(res.headers['content-type'] || '');
        let html; try { html = new TextDecoder(cs ? cs[1] : 'utf-8').decode(buffer); } catch (error) { html = buffer.toString('utf8'); }
        resolve({ html, finalUrl: u.href });
      };
      res.on('end', finish); res.on('close', finish);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
function parsePreview(html, baseUrl) {
  const meta = {};
  (html.match(/<meta\s+[^>]*>/gi) || []).forEach(tag => {
    const attrs = {};
    tag.replace(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g, (m, k, a, b, c) => { attrs[k.toLowerCase()] = a !== undefined ? a : (b !== undefined ? b : c); return m; });
    const key = String(attrs.property || attrs.name || '').toLowerCase();
    if (key && attrs.content !== undefined && !(key in meta)) meta[key] = decodeEntities(attrs.content);
  });
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let image = meta['og:image'] || meta['og:image:url'] || meta['twitter:image'] || meta['twitter:image:src'] || '';
  if (image) {
    try { const abs = new URL(image, baseUrl); if (abs.protocol === 'http:') abs.protocol = 'https:'; image = /^https:$/.test(abs.protocol) ? abs.href : ''; } catch (error) { image = ''; }
  }
  return {
    title: (meta['og:title'] || meta['twitter:title'] || (titleTag ? decodeEntities(titleTag[1]) : '')).slice(0, 200),
    description: (meta['og:description'] || meta['twitter:description'] || meta.description || '').slice(0, 300),
    image,
    site: (meta['og:site_name'] || '').slice(0, 80),
  };
}
const previewCache = new Map();
const previewHits = new Map();
app.get('/api/link-preview', async (req, res) => {
  const ip = req.ip || 'unknown', now = Date.now();
  const hit = previewHits.get(ip);
  if (hit && now - hit.started < 60000) { if (++hit.count > 30) return res.status(429).json({ success: false, message: 'طلبات كثيرة.' }); }
  else previewHits.set(ip, { started: now, count: 1 });
  if (previewHits.size > 5000) previewHits.clear();
  const target = String(req.query.url || '').slice(0, 2000);
  try { const u = new URL(target); if (!/^https?:$/.test(u.protocol)) throw new Error('x'); } catch (error) { return res.status(400).json({ success: false, message: 'رابط غير صالح.' }); }
  const cached = previewCache.get(target);
  if (cached && now - cached.at < 3600000) return res.json(cached.data);
  try {
    const { html, finalUrl } = await fetchPageHead(target);
    const data = Object.assign({ success: true }, parsePreview(html, finalUrl));
    if (previewCache.size > 500) previewCache.clear();
    previewCache.set(target, { at: now, data });
    return res.json(data);
  } catch (error) {
    return res.json({ success: false, message: 'تعذّر جلب معاينة الرابط.' });
  }
});

// نقطة استقبال طلبات الدفع أو الإشعارات
const NOTIFY_API_KEY = process.env.NOTIFY_API_KEY || '';
app.post('/api/notify', authRateLimit, async (req, res) => {
  // حماية: كانت هذه النقطة مفتوحة للجميع وتسمح لأي شخص بإرسال واتساب من رقمك. عيّن NOTIFY_API_KEY وأرسله في الترويسة x-api-key
  if (NOTIFY_API_KEY && req.get('x-api-key') !== NOTIFY_API_KEY) return res.status(401).json({ success: false, message: 'غير مصرّح.' });
  const { to, chatId, body, message } = req.body || {};
  const targetRecipient = chatId || to || '96179369895@c.us';
  const messageText = body || message || 'Hello from the API';

  try {
    const whatsappResult = await sendWhatsAppMessage({
      to: targetRecipient,
      body: messageText,
    });

    console.log('نتيجة WaAPI:', whatsappResult);

    if (!whatsappResult.ok) {
      return res.status(502).json({
        success: false,
        message: 'تم استلام الطلب لكن فشل إرسال رسالة الواتساب',
        waapi: whatsappResult.data,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'تم استلام الطلب وإرسال رسالة الواتساب بنجاح',
      waapi: whatsappResult.data,
    });
  } catch (error) {
    console.error('خطأ أثناء إرسال رسالة WaAPI:', error);
    return res.status(500).json({
      success: false,
      message: 'حدث خطأ في السيرفر أثناء محاولة الإرسال',
      error: error.message,
    });
  }
});

// تشغيل السيرفر
app.listen(PORT, () => {
  console.log(`السيرفر يعمل على المنفذ ${PORT}`);
  if (!NOTIFY_API_KEY) console.warn('تنبيه: /api/notify (واتساب) بلا حماية. عيّن NOTIFY_API_KEY في المتغيرات.');
  if (!PUSH_READY) {
    const missing = [
      !VAPID_PUBLIC_KEY && 'VAPID_PUBLIC_KEY',
      !VAPID_PRIVATE_KEY && 'VAPID_PRIVATE_KEY',
      !VAPID_SUBJECT && 'VAPID_SUBJECT (مثل mailto:admin@example.com)',
      PUSH_AUTH_SECRET.length < 32 && 'PUSH_AUTH_SECRET (32 حرفاً عشوائياً على الأقل)',
    ].filter(Boolean);
    console.warn('إشعارات Web Push غير مفعّلة. المتغيرات الناقصة أو غير الصالحة: ' + (missing.join('، ') || 'تحقق من صحة مفاتيح VAPID أعلاه') + '. راجع PUSH_SETUP.md.');
    return;
  }
  console.log('Web Push جاهز: فحص صندوق الإشعارات كل 15 ثانية. مجلد الحفظ: ' + PUSH_DATA_DIR);
  pollNotificationInbox();
  const timer = setInterval(pollNotificationInbox, 15000);
  if (typeof timer.unref === 'function') timer.unref();
});
