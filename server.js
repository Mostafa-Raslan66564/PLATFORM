const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { promisify } = require('util');
const nodemailer = require('nodemailer');
const { applicationDefault, cert, getApps, initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');

// دعم fetch في بيئة Node.js (يعمل مباشرة في Node 18+، أو عبر node-fetch في النسخ الأقدم)
const fetchFn =
  typeof fetch === 'function'
    ? fetch
    : (...args) => import('node-fetch').then(({ default: f }) => f(...args));

const app = express();
const PORT = process.env.PORT || 3000;
const SITE_URL = String(process.env.SITE_URL || 'http://localhost:' + PORT).replace(/\/+$/, '');
const webPush = require('web-push');
const pbkdf2 = promisify(crypto.pbkdf2);
const SYNC_DB_URL = String(process.env.PUSH_SYNC_DB_URL || 'https://platform-ac62f-default-rtdb.firebaseio.com').replace(/\/+$/, '');
const FIREBASE_DATABASE_URL = String(process.env.FIREBASE_DATABASE_URL || SYNC_DB_URL).replace(/\/+$/, '');
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const SESSION_COOKIE = 'qu_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const PUSH_DATA_DIR = process.env.PUSH_DATA_DIR || path.join(os.homedir(), '.qu-push-data');
const PUSH_STATE_FILE = path.join(PUSH_DATA_DIR, 'state.json');
const PUSH_AUTH_SECRET = process.env.PUSH_AUTH_SECRET || '';
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';
let PUSH_READY = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT && PUSH_AUTH_SECRET.length >= 32);
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const authAttempts = new Map();
const mfaChallenges = new Map();
const mfaStartAttempts = new Map();
const emailOtpChallenges = new Map();
const emailOtpAttempts = new Map();
const emailOtpAccountAttempts = new Map();
const passwordResetChallenges = new Map();
const passwordResetAttempts = new Map();
const genericEmailAttempts = new Map();
const emailTestAttempts = new Map();

let sharedDatabase = null;
try {
  if (!getApps().length) {
    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!serviceAccount && !process.env.GOOGLE_APPLICATION_CREDENTIALS
        && !process.env.K_SERVICE && !process.env.GAE_ENV) {
      throw new Error('اضبط FIREBASE_SERVICE_ACCOUNT_JSON أو GOOGLE_APPLICATION_CREDENTIALS.');
    }
    const credential = serviceAccount
      ? cert(JSON.parse(serviceAccount))
      : applicationDefault();
    initializeApp({ credential, databaseURL: FIREBASE_DATABASE_URL });
  }
  sharedDatabase = getDatabase();
} catch (error) {
  console.error('تعذّر تهيئة Firebase Admin؛ ستُرفض عمليات قاعدة البيانات:', error.message);
}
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

app.use((req, res, next) => {
  let pathname;
  try { pathname = decodeURIComponent(req.path).toLowerCase(); }
  catch (error) { return res.sendStatus(400); }
  if (/(^|\/)(server\.js|package(?:-lock)?\.json|database\.rules\.json|push_setup\.md|[^/]+\.(?:json|env|pem|key|p12|pfx))$/.test(pathname)) {
    return res.sendStatus(404);
  }
  next();
});

// تقديم ملفات الواجهة الأمامية (مثل index.html) إذا كانت في المجلد الرئيسي
app.use(express.static(path.join(__dirname)));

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

async function pushIdentity(req, res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const email = match && verifyPushToken(match[1]);
  if (!email) return res.status(401).json({ success: false, message: 'انتهت صلاحية التحقق. أعد تسجيل الدخول.' });
  try {
    const data = await loadSharedAppData();
    const approvalStatus = accountApprovalStatus(data, email);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!accountEmailVerified(data, email)) {
      return res.status(403).json({ success: false, message: 'أكد بريد الحساب قبل استخدام إشعارات الهاتف.' });
    }
  } catch (error) {
    console.error('تعذّر التحقق من موافقة حساب Web Push:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر التحقق من حالة الحساب حالياً.' });
  }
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

function encodeFirebaseKeys(value) {
  if (Array.isArray(value)) return value.map(encodeFirebaseKeys);
  if (!value || typeof value !== 'object') return value;
  const encoded = {};
  Object.entries(value).forEach(([key, item]) => {
    encoded[key.replace(/[.#$\/\[\]]/g, character => ({
      '.': '%2E', '#': '%23', '$': '%24', '[': '%5B', ']': '%5D', '/': '%2F',
    })[character])] = encodeFirebaseKeys(item);
  });
  return encoded;
}

async function loadSharedAppData() {
  if (!sharedDatabase) throw new Error('Firebase Admin غير مهيأ. اضبط FIREBASE_DATABASE_URL وبيانات اعتماد الخادم.');
  const snapshot = await sharedDatabase.ref('qu/data').get();
  return decodeFirebaseKeys(snapshot.val() || {});
}

function smtpConfigurationError() {
  const missing = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM']
    .filter(name => !process.env[name]);
  if (missing.length) return 'إعداد SMTP غير مكتمل. المتغيرات الناقصة: ' + missing.join(', ') + '.';
  const port = Number(process.env.SMTP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'قيمة SMTP_PORT غير صالحة.';
  const secureValue = String(process.env.SMTP_SECURE || '').toLowerCase();
  if (secureValue && secureValue !== 'true' && secureValue !== 'false') {
    return 'قيمة SMTP_SECURE يجب أن تكون true أو false.';
  }
  return '';
}

function emailTransportConfigured() {
  return !smtpConfigurationError();
}

function createEmailTransport() {
  const configurationError = smtpConfigurationError();
  if (configurationError) throw new Error(configurationError);
  const port = Number(process.env.SMTP_PORT);
  const secureValue = String(process.env.SMTP_SECURE).toLowerCase();
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: secureValue === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
}

async function sendEmail({ to, subject, text, html }) {
  return createEmailTransport().sendMail({
    from: process.env.MAIL_FROM,
    to,
    subject,
    text,
    html,
  });
}

function validEmail(value) {
  return typeof value === 'string' && value.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function firebaseKey(value) {
  return String(value).replace(/[.#$\/\[\]]/g, character => ({
    '.': '%2E', '#': '%23', '$': '%24', '[': '%5B', ']': '%5D', '/': '%2F',
  })[character]);
}

async function patchSharedAppData(updates) {
  if (!sharedDatabase) throw new Error('Firebase Admin غير مهيأ. اضبط FIREBASE_DATABASE_URL وبيانات اعتماد الخادم.');
  await sharedDatabase.ref('qu/data').update(updates);
}

function accountRecords(data, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const matches = [];
  ['students', 'users'].forEach(collection => {
    const records = Array.isArray(data[collection]) ? data[collection] : [];
    records.forEach((record, index) => {
      if (record && String(record.email || '').trim().toLowerCase() === normalizedEmail) {
        matches.push({ collection, index, record });
      }
    });
  });
  return matches;
}

function accountApprovalStatus(data, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (normalizedEmail === String(data.adminEmail || '').trim().toLowerCase()) return 'approved';
  const records = accountRecords(data, normalizedEmail);
  if (!records.length) return 'missing';
  if (records.some(({ record }) => record.accountStatus === 'rejected')) return 'rejected';
  if (records.some(({ record }) => record.accountStatus === 'pending_approval')) return 'pending_approval';
  if (records.some(({ record }) => record.accountStatus && record.accountStatus !== 'approved')) return 'pending_approval';
  return 'approved';
}

function approvalMessage(status) {
  if (status === 'approved') return 'الحساب معتمد.';
  if (status === 'rejected') return 'تم رفض الحساب. تواصل مع إدارة المنصة.';
  if (status === 'pending_approval') return 'الحساب بانتظار موافقة الإدارة قبل السماح بالدخول.';
  return 'تعذّر العثور على الحساب.';
}

function emailOtpSecret() {
  return process.env.EMAIL_OTP_SECRET || '';
}

function hashEmailOtp(challengeId, code) {
  const secret = emailOtpSecret();
  if (secret.length < 32) throw new Error('EMAIL_OTP_SECRET يجب أن يتكون من 32 حرفاً على الأقل.');
  return crypto.createHmac('sha256', secret).update(challengeId + ':' + code).digest();
}

function accountExists(data, email) {
  return email === String(data.adminEmail || '').trim().toLowerCase()
    || (Array.isArray(data.users) && data.users.some(user => user && String(user.email || '').trim().toLowerCase() === email))
    || (Array.isArray(data.students) && data.students.some(student => student && String(student.email || '').trim().toLowerCase() === email));
}

function accountEmailVerified(data, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (normalizedEmail === String(data.adminEmail || '').trim().toLowerCase()) {
    return data.adminEmailVerified === true
      || accountRecords(data, normalizedEmail).some(({ record }) => record.emailVerified === true);
  }
  return accountRecords(data, normalizedEmail).some(({ record }) => record.emailVerified === true);
}

function accountProfile(data, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const record = accountRecords(data, normalizedEmail).map(({ record: item }) => item)[0];
  const credential = data.creds && data.creds[normalizedEmail];
  return {
    email: normalizedEmail,
    name: record && record.name || 'مستخدم',
    role: record && record.role || '',
    title: record && record.title || '',
    owner: isOwnerAccount(data, normalizedEmail),
    emailVerified: accountEmailVerified(data, normalizedEmail),
    must: !credential || !!credential.must || !!credential.reset,
  };
}

function resolveAccountEmail(data, identifier) {
  const value = String(identifier || '').trim().toLowerCase();
  if (validEmail(value)) return value;
  const records = (Array.isArray(data.students) ? data.students : [])
    .concat(Array.isArray(data.users) ? data.users : []);
  const record = records.find(item => item && String(item.id || '').trim().toLowerCase() === value);
  return record ? String(record.email || '').trim().toLowerCase() : value;
}

function isOwnerAccount(data, email) {
  return String(email || '').trim().toLowerCase() === String(data.adminEmail || '').trim().toLowerCase();
}

function hasPermission(data, email, section, level) {
  if (isOwnerAccount(data, email)) return true;
  const record = accountRecords(data, email).map(({ record: item }) => item).find(item => item.perms);
  const permission = record && record.perms && record.perms[section];
  return level === 'view' ? permission === 'view' || permission === 'edit' : permission === 'edit';
}

function staffDataAccess(data, email) {
  if (isOwnerAccount(data, email)) return true;
  return accountRecords(data, email).some(({ record }) =>
    record.perms && Object.values(record.perms).some(value => value === 'view' || value === 'edit')
  );
}

function sessionToken(email) {
  if (SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET يجب أن يتكون من 32 حرفاً عشوائياً على الأقل.');
  const now = Math.floor(Date.now() / 1000);
  const payload = base64Url(JSON.stringify({ sub: email, iat: now, exp: now + SESSION_TTL_SECONDS }));
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  return payload + '.' + base64Url(signature);
}

function readSessionToken(token) {
  if (SESSION_SECRET.length < 32 || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(parts[0]).digest();
  const actual = decodeBase64Url(parts[1]);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(decodeBase64Url(parts[0]).toString('utf8'));
    if (!claims.sub || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000) return null;
    return String(claims.sub).trim().toLowerCase();
  } catch (error) {
    return null;
  }
}

function setSessionCookie(req, res, email) {
  const secure = process.env.NODE_ENV === 'production' || req.secure;
  const parts = [
    SESSION_COOKIE + '=' + encodeURIComponent(sessionToken(email)),
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=' + SESSION_TTL_SECONDS,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const secure = process.env.NODE_ENV === 'production' || req.secure;
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' + (secure ? '; Secure' : ''));
}

function sessionEmail(req) {
  const cookie = String(req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(SESSION_COOKIE + '='));
  if (!cookie) return null;
  try { return readSessionToken(decodeURIComponent(cookie.slice(SESSION_COOKIE.length + 1))); }
  catch (error) { return null; }
}

function requireSameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (!origin) return next();
  let allowedOrigin;
  try { allowedOrigin = new URL(SITE_URL).origin; }
  catch (error) { return res.status(503).json({ success: false, message: 'SITE_URL غير صالح في إعدادات الخادم.' }); }
  if (origin !== allowedOrigin) return res.status(403).json({ success: false, message: 'مصدر الطلب غير مسموح.' });
  next();
}

async function requireSession(req, res, next) {
  const email = sessionEmail(req);
  if (!email) {
    clearSessionCookie(req, res);
    return res.status(401).json({ success: false, message: 'سجّل الدخول للمتابعة.' });
  }
  try {
    const data = await loadSharedAppData();
    const status = accountApprovalStatus(data, email);
    if (status !== 'approved') {
      clearSessionCookie(req, res);
      return res.status(403).json({ success: false, message: approvalMessage(status) });
    }
    req.authEmail = email;
    req.appData = data;
    req.authEmailVerified = accountEmailVerified(data, email);
    next();
  } catch (error) {
    console.error('تعذّر التحقق من جلسة المستخدم:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر التحقق من الحساب حالياً.' });
  }
}

function requireVerifiedSession(req, res, next) {
  if (!req.authEmailVerified) {
    return res.status(403).json({ success: false, message: 'أكد بريدك الإلكتروني قبل الوصول إلى بيانات المنصة.' });
  }
  next();
}

function publicDataForAccount(data, email) {
  const result = JSON.parse(JSON.stringify(data || {}));
  delete result.adminPass;
  if (result.creds && typeof result.creds === 'object') {
    Object.keys(result.creds).forEach(key => {
      const credential = result.creds[key];
      result.creds[key] = credential && {
        reset: !!credential.reset,
        must: !!credential.must,
        t: Number(credential.t) || 0,
      };
    });
  }
  ['users', 'students'].forEach(collection => {
    if (!Array.isArray(result[collection])) return;
    result[collection].forEach(record => { if (record) delete record.pass; });
  });

  if (isOwnerAccount(data, email)) return result;

  if (staffDataAccess(data, email)) {
    const ownEmail = String(email).trim().toLowerCase();
    const ownStudent = (result.students || []).filter(record => String(record.email || '').trim().toLowerCase() === ownEmail);
    if (!hasPermission(data, ownEmail, 'students', 'view')) result.students = ownStudent;
    if (!hasPermission(data, ownEmail, 'payments', 'view')) {
      (result.students || []).forEach(record => ['payment', 'payMonths', 'feeUsd', 'exempt', 'exemptForever'].forEach(field => delete record[field]));
    }
    if (!hasPermission(data, ownEmail, 'grades', 'view')) {
      (result.students || []).forEach(record => ['grade', 'marks', 'portion', 'memo', 'memorization', 'tajweed'].forEach(field => delete record[field]));
    }
    if (!hasPermission(data, ownEmail, 'classes', 'view')) {
      result.classes = []; result.classwork = []; result.stream = [];
    }
    if (!hasPermission(data, ownEmail, 'staff', 'view')) {
      result.users = (result.users || []).filter(record => String(record.email || '').trim().toLowerCase() === ownEmail);
      result.roles = [];
      result.qr = {};
    }
    if (!hasPermission(data, ownEmail, 'trash', 'view')) result.trash = [];
    result.creds = result.creds && result.creds[ownEmail] ? { [ownEmail]: result.creds[ownEmail] } : {};
    result.inbox = result.inbox && result.inbox[ownEmail] ? { [ownEmail]: result.inbox[ownEmail] } : {};
    return result;
  }

  const ownRecords = accountRecords(result, email);
  const ownStudent = ownRecords.find(item => item.collection === 'students');
  const ownUser = ownRecords.find(item => item.collection === 'users');
  const ownRecord = (ownStudent || ownUser || {}).record || {};
  const classNames = new Set([ownRecord.className].concat(ownRecord.classNames || []).filter(Boolean));
  const ownClasses = (result.classes || []).filter(item => item && classNames.has(item.name)).map(item => {
    const copy = Object.assign({}, item);
    delete copy.attendance;
    delete copy.members;
    return copy;
  });
  const allowedClasses = new Set(ownClasses.map(item => item.name));
  const inbox = result.inbox && result.inbox[email];
  const ownCredential = result.creds && result.creds[email];
  return {
    _rev: Number(data._rev) || 0,
    adminEmail: data.adminEmail || '',
    students: ownStudent ? [JSON.parse(JSON.stringify(ownStudent.record))] : [],
    users: ownUser ? [JSON.parse(JSON.stringify(ownUser.record))] : [],
    classes: ownClasses,
    classwork: (result.classwork || []).filter(item => item && allowedClasses.has(item.className)),
    stream: (result.stream || []).filter(item => item && allowedClasses.has(item.className)),
    inbox: inbox ? { [email]: inbox } : {},
    creds: ownCredential ? { [email]: { reset: !!ownCredential.reset, must: !!ownCredential.must, t: Number(ownCredential.t) || 0 } } : {},
    settings: {},
  };
}

function restoreHiddenData(current, incoming, email) {
  const next = JSON.parse(JSON.stringify(incoming));
  const restoreStudentFields = fields => {
    const records = new Map((current.students || []).map(record => [String(record.email || record.id || ''), record]));
    (next.students || []).forEach(record => {
      const saved = records.get(String(record.email || record.id || ''));
      if (saved) fields.forEach(field => { if (Object.prototype.hasOwnProperty.call(saved, field)) record[field] = saved[field]; else delete record[field]; });
    });
  };
  if (!hasPermission(current, email, 'students', 'view')) next.students = current.students || [];
  else {
    if (!hasPermission(current, email, 'payments', 'view')) restoreStudentFields(['payment', 'payMonths', 'feeUsd', 'exempt', 'exemptForever']);
    if (!hasPermission(current, email, 'grades', 'view')) restoreStudentFields(['grade', 'marks', 'portion', 'memo', 'memorization', 'tajweed']);
  }
  if (!hasPermission(current, email, 'classes', 'view')) {
    next.classes = current.classes || [];
    next.classwork = current.classwork || [];
    next.stream = current.stream || [];
  }
  if (!hasPermission(current, email, 'staff', 'view')) {
    next.users = current.users || [];
    next.roles = current.roles || [];
    next.qr = current.qr || {};
  }
  if (!hasPermission(current, email, 'trash', 'view')) next.trash = current.trash || [];
  next.creds = current.creds || {};
  next.adminPass = current.adminPass;
  next.adminEmail = current.adminEmail;
  next.adminEmailVerified = current.adminEmailVerified;
  next.inbox = Object.assign({}, current.inbox || {}, next.inbox || {});
  return next;
}

function authorizeDataWrite(current, incoming, email) {
  const owner = isOwnerAccount(current, email);
  if (!accountExists(current, email) || accountApprovalStatus(current, email) !== 'approved'
      || !accountEmailVerified(current, email)) {
    return { allowed: false, message: 'الحساب غير معتمد أو البريد غير مؤكد.' };
  }
  if (owner) {
    const previousEmails = new Map();
    ['students', 'users'].forEach(collection => {
      (current[collection] || []).forEach(record => {
        if (record && record.id) previousEmails.set(collection + ':' + record.id, String(record.email || '').trim().toLowerCase());
      });
    });
    for (const collection of ['students', 'users']) {
      for (const record of incoming[collection] || []) {
        const previousEmail = record && previousEmails.get(collection + ':' + record.id);
        if (previousEmail && previousEmail !== String(record.email || '').trim().toLowerCase()) {
          return { allowed: false, message: 'تغيير بريد الحساب يتطلب رمز تحقق على البريد الجديد.' };
        }
      }
    }
    const next = Object.assign({}, incoming);
    next.adminEmail = current.adminEmail;
    next.adminPass = current.adminPass;
    next.creds = current.creds;
    next._rev = Math.max(Date.now(), Number(current._rev || 0) + 1);
    return { allowed: true, data: next };
  }
  if (!privilegedAccount(current, email)) {
    const ownRecords = accountRecords(current, email);
    const incomingRecords = (Array.isArray(incoming.students) ? incoming.students : [])
      .concat(Array.isArray(incoming.users) ? incoming.users : [])
      .filter(record => record && String(record.email || '').trim().toLowerCase() === email);
    const incomingHasOtherAccounts = (Array.isArray(incoming.students) ? incoming.students : [])
      .concat(Array.isArray(incoming.users) ? incoming.users : [])
      .some(record => record && String(record.email || '').trim().toLowerCase() !== email);
    if (!ownRecords.length || incomingHasOtherAccounts || incomingRecords.length > ownRecords.length) {
      return { allowed: false, message: 'لا يمكن لهذا الحساب تعديل بيانات حسابات أخرى.' };
    }
    const next = JSON.parse(JSON.stringify(current));
    const profileFields = ['name', 'phone', 'location', 'avatar'];
    ownRecords.forEach(({ collection, index }) => {
      const incomingRecord = (incoming[collection] || []).find(record =>
        record && String(record.email || '').trim().toLowerCase() === email
      );
      if (!incomingRecord) return;
      const target = next[collection][index];
      profileFields.forEach(field => {
        if (Object.prototype.hasOwnProperty.call(incomingRecord, field)) target[field] = incomingRecord[field];
      });
    });
    const incomingInbox = incoming.inbox || {};
    const currentInbox = current.inbox || {};
    const changedOtherInbox = Object.keys(incomingInbox).concat(Object.keys(currentInbox)).some(key =>
      key !== email && JSON.stringify(incomingInbox[key]) !== JSON.stringify(currentInbox[key])
    );
    if (changedOtherInbox) return { allowed: false, message: 'لا يمكن لهذا الحساب تعديل صندوق إشعارات مستخدم آخر.' };
    if (Object.prototype.hasOwnProperty.call(incomingInbox, email)) {
      next.inbox = Object.assign({}, currentInbox, { [email]: incomingInbox[email] });
    }
    next._rev = Math.max(Date.now(), Number(current._rev || 0) + 1);
    return { allowed: true, data: next };
  }

  const comparableUsers = value => (Array.isArray(value) ? value : []).map(record => {
    const safe = Object.assign({}, record);
    delete safe.pass;
    if (String(safe.email || '').trim().toLowerCase() === email) {
      ['name', 'phone', 'location', 'avatar'].forEach(field => delete safe[field]);
    }
    return safe;
  });
  if (JSON.stringify(comparableUsers(incoming.users)) !== JSON.stringify(comparableUsers(current.users))
      || JSON.stringify(incoming.creds || {}) !== JSON.stringify(publicDataForAccount(current, email).creds || {})
      || JSON.stringify(incoming.roles || []) !== JSON.stringify(current.roles || [])
      || JSON.stringify(incoming.qr || {}) !== JSON.stringify(current.qr || {})
      || incoming.adminEmail !== current.adminEmail
      || incoming.adminEmailVerified !== current.adminEmailVerified
      || incoming.adminPass !== current.adminPass) {
    return { allowed: false, message: 'لا تملك صلاحية تعديل الحسابات أو بيانات الاعتماد.' };
  }

  const changedPermission = section => !hasPermission(current, email, section, 'edit');
  const oldStudents = new Map((current.students || []).map(item => [String(item.email || item.id || ''), item]));
  const newStudents = new Map((incoming.students || []).map(item => [String(item.email || item.id || ''), item]));
  for (const [key, next] of newStudents) {
    const previous = oldStudents.get(key);
    if (!previous) {
      if (changedPermission('students') || next.accountStatus !== 'pending_approval' || next.perms) {
        return { allowed: false, message: 'إضافة الحسابات بانتظار الموافقة متاحة للمخولين فقط.' };
      }
      continue;
    }
    const changed = new Set(Object.keys(previous).concat(Object.keys(next))
      .filter(field => JSON.stringify(previous[field]) !== JSON.stringify(next[field])));
    if (!changed.size) continue;
    const protectedFields = ['id', 'email', 'role', 'title', 'staffTitle', 'perms', 'accountStatus', 'approvalUpdatedAt', 'approvalUpdatedBy', 'emailVerified', 'pass'];
    if (protectedFields.some(field => changed.has(field))) {
      return { allowed: false, message: 'تعديل حالة الحساب أو صلاحياته متاح للمالك فقط.' };
    }
    const paymentFields = ['payment', 'payMonths', 'feeUsd', 'exempt'];
    const gradeFields = ['grade', 'marks', 'portion', 'memo', 'memorization', 'tajweed'];
    if (Array.from(changed).some(field => paymentFields.indexOf(field) >= 0) && changedPermission('payments')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل السداد.' };
    }
    if (Array.from(changed).some(field => gradeFields.indexOf(field) >= 0) && changedPermission('grades')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل العلامات.' };
    }
    if (Array.from(changed).some(field => paymentFields.concat(gradeFields).indexOf(field) < 0)
        && changedPermission('students')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل بيانات الطلاب.' };
    }
  }
  for (const [key] of oldStudents) {
    if (!newStudents.has(key) && changedPermission('students') && changedPermission('trash')) {
      return { allowed: false, message: 'ليس لديك صلاحية حذف الطلاب أو نقلهم إلى السلة.' };
    }
  }
  for (const section of ['classes', 'classwork', 'stream']) {
    if (JSON.stringify(incoming[section] || []) !== JSON.stringify(current[section] || []) && changedPermission('classes')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل الصفوف ومحتواها.' };
    }
    if (JSON.stringify(incoming.settings || {}) !== JSON.stringify(current.settings || {}) && changedPermission('importexport')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل إعدادات المنصة.' };
    }
  }
  if (JSON.stringify(incoming.trash || []) !== JSON.stringify(current.trash || []) && changedPermission('trash')) {
    return { allowed: false, message: 'ليس لديك صلاحية إدارة سلة المحذوفات.' };
  }
  if (JSON.stringify(incoming.inbox || {}) !== JSON.stringify(current.inbox || {})) {
    const incomingInbox = incoming.inbox || {};
    const currentInbox = current.inbox || {};
    const otherEmails = new Set(Object.keys(incomingInbox).concat(Object.keys(currentInbox))
      .filter(key => key !== email && JSON.stringify(incomingInbox[key]) !== JSON.stringify(currentInbox[key])));
    if (otherEmails.size && !hasPermission(current, email, 'classes', 'edit')) {
      return { allowed: false, message: 'لا تملك صلاحية إرسال الإشعارات لهذه الحسابات.' };
    }
  }
  for (const key of Object.keys(incoming)) {
    if (['_rev', 'students', 'users', 'creds', 'roles', 'qr', 'adminEmail', 'adminEmailVerified', 'adminPass', 'classes', 'classwork', 'stream', 'trash', 'inbox', 'settings'].indexOf(key) >= 0) continue;
    if (JSON.stringify(incoming[key]) !== JSON.stringify(current[key]) && changedPermission('importexport')) {
      return { allowed: false, message: 'ليس لديك صلاحية تعديل هذه البيانات.' };
    }
  }

  const users = (current.users || []).map(record => Object.assign({}, record));
  const ownIncomingUser = (incoming.users || []).find(record =>
    record && String(record.email || '').trim().toLowerCase() === email
  );
  const ownCurrentUser = users.find(record => String(record.email || '').trim().toLowerCase() === email);
  if (ownIncomingUser && ownCurrentUser) {
    ['name', 'phone', 'location', 'avatar'].forEach(field => {
      if (Object.prototype.hasOwnProperty.call(ownIncomingUser, field)) ownCurrentUser[field] = ownIncomingUser[field];
    });
  }
  const safeIncoming = Object.assign({}, incoming, {
    adminEmail: current.adminEmail,
    adminPass: current.adminPass,
    users,
    creds: current.creds,
    roles: current.roles,
    qr: current.qr,
    adminEmailVerified: current.adminEmailVerified,
    _rev: Math.max(Date.now(), Number(current._rev || 0) + 1),
  });
  return { allowed: true, data: safeIncoming };
}

app.get('/api/auth/session', requireSession, (req, res) => {
  return res.json({
    success: true,
    user: accountProfile(req.appData, req.authEmail),
    emailVerified: req.authEmailVerified,
  });
});

app.post('/api/auth/session', requireSession, (req, res) => {
  return res.json({
    success: true,
    user: accountProfile(req.appData, req.authEmail),
    emailVerified: req.authEmailVerified,
  });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  return res.json({ success: true });
});

app.post('/api/auth/login', authRateLimit, requireSameOrigin, async (req, res) => {
  const identifier = String(req.body && req.body.email || '').trim();
  const password = req.body && req.body.password;
  if (!identifier || identifier.length > 254 || typeof password !== 'string' || password.length > 1024) {
    return res.status(400).json({ success: false, message: 'بيانات تسجيل الدخول غير صالحة.' });
  }
  try {
    const data = await loadSharedAppData();
    const email = resolveAccountEmail(data, identifier);
    const credential = data.creds && data.creds[email];
    const mustSetPassword = !credential || !!credential.reset || !!credential.must;
    const passwordMatches = accountExists(data, email) && await verifyAccountPassword(data, email, password);
    if (!accountExists(data, email) || (!passwordMatches && !(mustSetPassword && password === ''))) {
      return res.status(401).json({ success: false, message: 'البريد أو كلمة المرور غير صحيحة.' });
    }
    const status = accountApprovalStatus(data, email);
    if (status !== 'approved') return res.status(403).json({ success: false, message: approvalMessage(status) });
    const user = accountProfile(data, email);
    if (user.emailVerified && privilegedAccount(data, email)) {
      return res.json({ success: true, requiresMfa: true, user });
    }
    setSessionCookie(req, res, email);
    return res.json({ success: true, user, needsEmailVerification: !user.emailVerified });
  } catch (error) {
    console.error('تعذّر تسجيل الدخول عبر الخادم:', error.message);
    return res.status(503).json({ success: false, message: error.message || 'تعذّر التحقق من بيانات الحساب.' });
  }
});

app.post('/api/auth/qr', authRateLimit, requireSameOrigin, async (req, res) => {
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  const key = String(req.body && req.body.key || '');
  if (!validEmail(email) || key.length < 20 || key.length > 128) {
    return res.status(400).json({ success: false, message: 'رمز الدخول غير صالح.' });
  }
  try {
    const data = await loadSharedAppData();
    const status = accountApprovalStatus(data, email);
    if (status !== 'approved') return res.status(403).json({ success: false, message: approvalMessage(status) });
    if (!accountEmailVerified(data, email)) {
      return res.status(403).json({ success: false, message: 'أكد بريد الحساب قبل استخدام رمز الدخول.' });
    }
    if (privilegedAccount(data, email)) {
      return res.status(403).json({ success: false, message: 'لأمان الحسابات الإدارية، استخدم كلمة المرور ورمز التحقق.' });
    }
    const expected = String(data.qr && data.qr[email] && data.qr[email].k || '');
    const supplied = Buffer.from(key);
    const expectedBuffer = Buffer.from(expected);
    if (!expected || supplied.length !== expectedBuffer.length || !crypto.timingSafeEqual(supplied, expectedBuffer)) {
      return res.status(401).json({ success: false, message: 'الرمز غير صالح أو تم تجديده.' });
    }
    setSessionCookie(req, res, email);
    return res.json({ success: true, user: accountProfile(data, email) });
  } catch (error) {
    console.error('تعذّر تسجيل الدخول برمز QR:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر التحقق من رمز الدخول.' });
  }
});

app.post('/api/auth/register', authRateLimit, requireSameOrigin, async (req, res) => {
  const name = String(req.body && req.body.name || '').trim();
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  const password = req.body && req.body.password;
  if (name.length < 3 || name.length > 120 || !validEmail(email)
      || typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return res.status(400).json({ success: false, message: 'أدخل اسماً وبريداً صالحين وكلمة مرور من 8 أحرف على الأقل.' });
  }
  try {
    const reference = sharedDatabase && sharedDatabase.ref('qu/data');
    if (!reference) throw new Error('Firebase Admin غير مهيأ.');
    const salt = crypto.randomBytes(16);
    const hash = await pbkdf2(password, salt, 120000, 32, 'sha256');
    const now = Date.now();
    let duplicate = false;
    const transaction = await reference.transaction(currentValue => {
      const current = decodeFirebaseKeys(currentValue || {});
      if (accountExists(current, email)) { duplicate = true; return; }
      const students = Array.isArray(current.students) ? current.students.slice() : [];
      const ids = students.map(student => parseInt(String(student && student.id || '').replace(/\D/g, ''), 10)).filter(Number.isFinite);
      students.push({
        id: 'QURAN-' + String(Math.max(1000, ...ids) + 1),
        name, email, role: 'طالب', accountStatus: 'pending_approval',
        className: 'غير معين', phone: '-', location: '-', avatar: 'شعار.png',
        payment: 'غير مدفوع', grade: null, portion: '-', isBlocked: false, joinedAt: now,
      });
      current.students = students;
      current.creds = current.creds || {};
      current.creds[email] = { salt: salt.toString('hex'), hash: hash.toString('hex'), must: false, t: now };
      current._rev = Math.max(now, Number(current._rev || 0) + 1);
      return encodeFirebaseKeys(current);
    }, undefined, false);
    if (duplicate) return res.status(409).json({ success: false, message: 'هذا البريد مسجل مسبقاً.' });
    if (!transaction.committed) return res.status(409).json({ success: false, message: 'تعذّر إنشاء الحساب. حاول مجدداً.' });
    return res.status(201).json({ success: true, status: 'pending_approval' });
  } catch (error) {
    console.error('تعذّر إنشاء الحساب:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر إنشاء الحساب حالياً.' });
  }
});

app.post('/api/password/set', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  const password = req.body && req.body.password;
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return res.status(400).json({ success: false, message: 'كلمة المرور يجب أن تكون من 8 إلى 256 حرفاً.' });
  }
  const credential = req.appData.creds && req.appData.creds[req.authEmail];
  if (credential && !credential.reset && !credential.must) {
    return res.status(403).json({ success: false, message: 'تغيير كلمة المرور يتطلب إدخال كلمة المرور الحالية.' });
  }
  try {
    const salt = crypto.randomBytes(16);
    const hash = await pbkdf2(password, salt, 120000, 32, 'sha256');
    const updates = {
      ['creds/' + firebaseKey(req.authEmail)]: { salt: salt.toString('hex'), hash: hash.toString('hex'), must: false, t: Date.now() },
    };
    accountRecords(req.appData, req.authEmail).forEach(({ collection, index }) => {
      updates[collection + '/' + index + '/pass'] = null;
    });
    if (isOwnerAccount(req.appData, req.authEmail)) updates.adminPass = null;
    await patchSharedAppData(updates);
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر حفظ كلمة المرور:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر حفظ كلمة المرور حالياً.' });
  }
});

app.post('/api/password/change', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  const currentPassword = req.body && req.body.currentPassword;
  const password = req.body && req.body.password;
  if (typeof currentPassword !== 'string' || currentPassword.length > 1024
      || typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return res.status(400).json({ success: false, message: 'أدخل كلمة المرور الحالية وكلمة جديدة من 8 إلى 256 حرفاً.' });
  }
  try {
    if (!(await verifyAccountPassword(req.appData, req.authEmail, currentPassword))) {
      return res.status(401).json({ success: false, message: 'كلمة المرور الحالية غير صحيحة.' });
    }
    const salt = crypto.randomBytes(16);
    const hash = await pbkdf2(password, salt, 120000, 32, 'sha256');
    const updates = {
      ['creds/' + firebaseKey(req.authEmail)]: { salt: salt.toString('hex'), hash: hash.toString('hex'), must: false, t: Date.now() },
    };
    accountRecords(req.appData, req.authEmail).forEach(({ collection, index }) => {
      updates[collection + '/' + index + '/pass'] = null;
    });
    if (isOwnerAccount(req.appData, req.authEmail)) updates.adminPass = null;
    await patchSharedAppData(updates);
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر تغيير كلمة المرور:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر تغيير كلمة المرور حالياً.' });
  }
});

app.post('/api/admin/password/set', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  if (!isOwnerAccount(req.appData, req.authEmail)) {
    return res.status(403).json({ success: false, message: 'تعيين كلمات المرور متاح لمالك المنصة فقط.' });
  }
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  const password = req.body && req.body.password;
  const must = req.body && req.body.must === true;
  if (!validEmail(email) || email === req.authEmail || typeof password !== 'string'
      || password.length < 8 || password.length > 256) {
    return res.status(400).json({ success: false, message: 'بيانات الحساب أو كلمة المرور غير صالحة.' });
  }
  try {
    const salt = crypto.randomBytes(16);
    const hash = await pbkdf2(password, salt, 120000, 32, 'sha256');
    await patchSharedAppData({
      ['creds/' + firebaseKey(email)]: { salt: salt.toString('hex'), hash: hash.toString('hex'), must, t: Date.now() },
    });
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر تعيين كلمة مرور الحساب:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر تعيين كلمة المرور حالياً.' });
  }
});

app.post('/api/admin/passwords/reset', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  if (!isOwnerAccount(req.appData, req.authEmail)) {
    return res.status(403).json({ success: false, message: 'تصفير كلمات المرور متاح لمالك المنصة فقط.' });
  }
  const now = Date.now();
  const updates = {};
  const emails = new Set();
  (req.appData.users || []).concat(req.appData.students || []).forEach(record => {
    const email = String(record && record.email || '').trim().toLowerCase();
    if (email && email !== req.authEmail) {
      emails.add(email);
      updates['creds/' + firebaseKey(email)] = { reset: true, t: now };
      accountRecords(req.appData, email).forEach(({ collection, index }) => {
        updates[collection + '/' + index + '/pass'] = null;
      });
    }
  });
  try {
    await patchSharedAppData(updates);
    return res.json({ success: true, count: emails.size });
  } catch (error) {
    console.error('تعذّر تصفير كلمات المرور:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر تصفير كلمات المرور حالياً.' });
  }
});

app.post('/api/admin/passwords/reset-one', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  if (!isOwnerAccount(req.appData, req.authEmail)) {
    return res.status(403).json({ success: false, message: 'تصفير كلمة المرور متاح لمالك المنصة فقط.' });
  }
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  if (!validEmail(email) || email === req.authEmail || !accountExists(req.appData, email)) {
    return res.status(400).json({ success: false, message: 'الحساب المطلوب غير صالح.' });
  }
  try {
    const updates = { ['creds/' + firebaseKey(email)]: { reset: true, t: Date.now() } };
    accountRecords(req.appData, email).forEach(({ collection, index }) => {
      updates[collection + '/' + index + '/pass'] = null;
    });
    await patchSharedAppData(updates);
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر تصفير كلمة مرور الحساب:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر تصفير كلمة المرور حالياً.' });
  }
});

app.get('/api/data/revision', requireSession, requireVerifiedSession, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ revision: Number(req.appData._rev) || 0 });
});

app.get('/api/data', requireSession, requireVerifiedSession, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json(publicDataForAccount(req.appData, req.authEmail));
});

app.put('/api/data', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ success: false, message: 'بيانات المزامنة غير صالحة.' });
  }
  if (!sharedDatabase) return res.status(503).json({ success: false, message: 'Firebase Admin غير مهيأ.' });
  let denialMessage = '';
  try {
    const transaction = await sharedDatabase.ref('qu/data').transaction(currentValue => {
      const current = decodeFirebaseKeys(currentValue || {});
      const proposed = staffDataAccess(current, req.authEmail)
        ? restoreHiddenData(current, req.body, req.authEmail)
        : req.body;
      const authorization = authorizeDataWrite(current, proposed, req.authEmail);
      if (!authorization.allowed) { denialMessage = authorization.message; return; }
      return encodeFirebaseKeys(authorization.data);
    }, undefined, false);
    if (!transaction.committed) {
      return res.status(denialMessage ? 403 : 409).json({
        success: false,
        message: denialMessage || 'تغيّرت البيانات بالتزامن؛ أعد تحميلها ثم حاول مجدداً.',
      });
    }
    return res.json({ success: true, revision: Number(transaction.snapshot.val()._rev) || 0 });
  } catch (error) {
    console.error('تعذّر حفظ مزامنة المنصة:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر حفظ البيانات المشتركة.' });
  }
});

app.post('/api/account/approval-status', authRateLimit, async (req, res) => {
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  if (!validEmail(email)) {
    return res.status(400).json({ success: false, message: 'أدخل بريداً إلكترونياً صالحاً.' });
  }
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, email)) {
      return res.status(404).json({ success: false, message: 'تعذّر العثور على الحساب.' });
    }
    const status = accountApprovalStatus(data, email);
    return res.json({ success: true, status, message: approvalMessage(status) });
  } catch (error) {
    console.error('تعذّر قراءة حالة موافقة الحساب:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر التحقق من الموافقة حالياً. حاول مجدداً.' });
  }
});

function privilegedAccount(data, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (normalizedEmail === String(data.adminEmail || '').trim().toLowerCase()) return true;
  const people = (Array.isArray(data.users) ? data.users : [])
    .concat(Array.isArray(data.students) ? data.students : []);
  const person = people.find(item => item && String(item.email || '').trim().toLowerCase() === normalizedEmail);
  if (!person) return false;
  if (person.perms && Object.values(person.perms).some(value => value === 'view' || value === 'edit')) return true;
  const role = [person.role, person.title, person.staffTitle].filter(Boolean).join(' ').toLowerCase();
  return /مفوض|مؤسس|مدير|إداري|مسؤول|مشرف|منسق|معلم|admin|manager|official|administrator/.test(role);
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
  const legacyPassword = account && account.pass;
  const adminPassword = String(data.adminEmail || '').trim().toLowerCase() === email ? data.adminPass : null;
  const expectedPassword = typeof legacyPassword === 'string' ? legacyPassword : adminPassword;
  if (typeof expectedPassword !== 'string' || expectedPassword.length === 0) return false;
  const actual = Buffer.from(String(password));
  const expected = Buffer.from(expectedPassword);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function mfaEmailConfig() {
  return emailTransportConfigured();
}

async function sendMfaCode(email, code) {
  await sendEmail({
    to: email,
    subject: 'رمز التحقق لتسجيل الدخول - منصة بالقرآن نحيا',
    text: 'رمز التحقق الخاص بك هو: ' + code + '\nتنتهي صلاحيته خلال 10 دقائق. إذا لم تطلب هذا الرمز فتجاهل الرسالة.',
    html: '<div dir="rtl" style="font-family:Arial,sans-serif"><img src="' + SITE_URL + '/شعار.png" alt="منصة بالقرآن نحيا" width="72"><h2>منصة بالقرآن نحيا</h2><p>رمز التحقق لتسجيل الدخول:</p><p style="font-size:30px;font-weight:bold;letter-spacing:8px">' + code + '</p><p>تنتهي صلاحيته خلال 10 دقائق. إذا لم تطلب هذا الرمز فتجاهل الرسالة.</p></div>',
  });
}

function hashMfaCode(challengeId, code) {
  return crypto.createHash('sha256').update(challengeId + ':' + code).digest();
}

app.post('/api/auth/mfa/start', authRateLimit, async (req, res) => {
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  const password = req.body && req.body.password;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
      || typeof password !== 'string' || password.length > 1024) {
    return res.status(400).json({ success: false, message: 'بيانات تسجيل الدخول غير صالحة.' });
  }
  const priorSend = mfaStartAttempts.get(email);
  if (priorSend && Date.now() - priorSend < 60000) {
    return res.status(429).json({ success: false, message: 'انتظر دقيقة قبل طلب رمز جديد.' });
  }
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, email) || !(await verifyAccountPassword(data, email, password))) {
      return res.status(401).json({ success: false, message: 'تعذّر التحقق من بيانات الحساب.' });
    }
    const approvalStatus = accountApprovalStatus(data, email);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!privilegedAccount(data, email)) {
      return res.status(403).json({ success: false, message: 'هذا الحساب لا يستخدم تحقق المسؤولين.' });
    }
    if (!accountEmailVerified(data, email)) {
      return res.status(403).json({ success: false, message: 'أكد بريد الحساب قبل طلب رمز الدخول.' });
    }
    if (!mfaEmailConfig()) {
      return res.status(503).json({ success: false, message: smtpConfigurationError() || 'التحقق بالبريد غير مهيأ على الخادم.' });
    }
    const challengeId = crypto.randomUUID();
    const code = String(crypto.randomInt(100000, 1000000));
    mfaStartAttempts.set(email, Date.now());
    await sendMfaCode(email, code);
    for (const [id, challenge] of mfaChallenges) {
      if (challenge.email === email) mfaChallenges.delete(id);
    }
    mfaChallenges.set(challengeId, {
      email,
      codeHash: hashMfaCode(challengeId, code),
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });
    return res.json({ success: true, challengeId, expiresIn: 600 });
  } catch (error) {
    console.error('تعذّر بدء التحقق بخطوتين:', error.message);
    return res.status(503).json({ success: false, message: error.message || 'تعذّر إرسال رمز التحقق.' });
  }
});

app.post('/api/auth/mfa/verify', authRateLimit, async (req, res) => {
  const challengeId = String(req.body && req.body.challengeId || '');
  const code = String(req.body && req.body.code || '');
  if (!/^[0-9a-f-]{36}$/i.test(challengeId) || !/^[0-9]{6}$/.test(code)) {
    return res.status(400).json({ success: false, message: 'أدخل رمز التحقق المكوّن من 6 أرقام.' });
  }
  const challenge = mfaChallenges.get(challengeId);
  if (!challenge || challenge.expiresAt <= Date.now()) {
    mfaChallenges.delete(challengeId);
    return res.status(401).json({ success: false, message: 'انتهت صلاحية الرمز. أعد تسجيل الدخول لطلب رمز جديد.' });
  }
  challenge.attempts++;
  const supplied = hashMfaCode(challengeId, code);
  if (!crypto.timingSafeEqual(challenge.codeHash, supplied)) {
    if (challenge.attempts >= 5) mfaChallenges.delete(challengeId);
    return res.status(401).json({
      success: false,
      message: challenge.attempts >= 5 ? 'انتهت المحاولات. أعد تسجيل الدخول لطلب رمز جديد.' : 'رمز التحقق غير صحيح.',
    });
  }
  try {
    const data = await loadSharedAppData();
    const approvalStatus = accountApprovalStatus(data, challenge.email);
    if (approvalStatus !== 'approved') {
      mfaChallenges.delete(challengeId);
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!accountEmailVerified(data, challenge.email)) {
      mfaChallenges.delete(challengeId);
      return res.status(403).json({ success: false, message: 'أكد بريد الحساب قبل تسجيل الدخول.' });
    }
    setSessionCookie(req, res, challenge.email);
    const user = accountProfile(data, challenge.email);
    mfaChallenges.delete(challengeId);
    return res.json({ success: true, email: challenge.email, user });
  } catch (error) {
    console.error('تعذّر إعادة التحقق من موافقة حساب المسؤول:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر التحقق من حالة الحساب. حاول مجدداً.' });
  }
});

function emailRecipientAllowed(data, requester, recipient) {
  const configured = String(process.env.EMAIL_ALLOWED_RECIPIENTS || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  if (recipient === requester) return true;
  return configured.includes(recipient) && accountEmailVerified(data, recipient);
}

app.post('/api/email/test', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  if (!isOwnerAccount(req.appData, req.authEmail)) {
    return res.status(403).json({ success: false, message: 'اختبار البريد متاح لمالك المنصة فقط.' });
  }
  const to = String(req.body && req.body.to || req.authEmail).trim().toLowerCase();
  if (!validEmail(to) || !emailRecipientAllowed(req.appData, req.authEmail, to)) {
    return res.status(403).json({ success: false, message: 'وجهة الاختبار يجب أن تكون بريد المالك أو بريداً موثقاً ضمن EMAIL_ALLOWED_RECIPIENTS.' });
  }
  const previous = emailTestAttempts.get(req.authEmail);
  if (previous && Date.now() - previous < 10 * 60 * 1000) {
    return res.status(429).json({ success: false, message: 'انتظر 10 دقائق قبل اختبار بريد آخر.' });
  }
  emailTestAttempts.set(req.authEmail, Date.now());
  try {
    const transport = createEmailTransport();
    await transport.verify();
    await transport.sendMail({
      from: process.env.MAIL_FROM,
      to,
      subject: 'اختبار البريد - منصة بالقرآن نحيا',
      text: 'تم التحقق من إعداد SMTP وإرسال رسالة اختبار فعلية بنجاح.',
      html: '<div dir="rtl" style="font-family:Arial,sans-serif"><h2>منصة بالقرآن نحيا</h2><p>تم التحقق من إعداد SMTP وإرسال رسالة اختبار فعلية بنجاح.</p></div>',
    });
    return res.json({ success: true, message: 'تم إرسال رسالة الاختبار. تحقق من صندوق الوارد والبريد غير الهام.' });
  } catch (error) {
    console.error('فشل اختبار SMTP:', error.message);
    return res.status(503).json({ success: false, message: error.message || 'تعذّر التحقق من SMTP أو إرسال الرسالة.' });
  }
});

app.post('/api/email/send', requireSession, requireVerifiedSession, requireSameOrigin, async (req, res) => {
  const now = Date.now();
  if (!isOwnerAccount(req.appData, req.authEmail)) {
    return res.status(403).json({ success: false, message: 'إرسال البريد متاح لمالك المنصة فقط.' });
  }
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const key = req.authEmail + ':' + ip;
  const entry = genericEmailAttempts.get(key);
  if (entry && now - entry.started < 60 * 60 * 1000 && entry.count >= 5) {
    return res.status(429).json({ success: false, message: 'تم بلوغ حد الإرسال. حاول لاحقاً.' });
  }
  const to = String(req.body && req.body.to || '').trim().toLowerCase();
  const subject = String(req.body && req.body.subject || '').trim();
  const text = typeof (req.body && req.body.text) === 'string' ? req.body.text : '';
  const html = typeof (req.body && req.body.html) === 'string' ? req.body.html : '';
  if (!validEmail(to) || !subject || subject.length > 200 || /[\r\n]/.test(subject) || (!text && !html)
      || text.length > 12000 || html.length > 24000) {
    return res.status(400).json({ success: false, message: 'راجع البريد والعنوان ومحتوى الرسالة.' });
  }
  if (!emailRecipientAllowed(req.appData, req.authEmail, to)) {
    return res.status(403).json({ success: false, message: 'وجهة البريد غير مسموحة؛ استخدم بريد المالك أو أضف بريداً موثقاً إلى EMAIL_ALLOWED_RECIPIENTS.' });
  }
  if (!entry || now - entry.started >= 60 * 60 * 1000) genericEmailAttempts.set(key, { started: now, count: 1 });
  else entry.count++;
  try {
    await sendEmail({ to, subject, text, html: html || undefined });
    return res.json({ success: true });
  } catch (error) {
    console.error('تعذّر إرسال البريد المطلوب:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر إرسال البريد حالياً.' });
  }
});

app.post('/api/email-otp/request', authRateLimit, async (req, res) => {
  const accountEmail = String(req.body && req.body.accountEmail || '').trim().toLowerCase();
  const targetEmail = String(req.body && req.body.email || '').trim().toLowerCase();
  const password = req.body && req.body.password;
  if (!validEmail(accountEmail) || !validEmail(targetEmail)
      || typeof password !== 'string' || password.length > 1024) {
    return res.status(400).json({ success: false, message: 'أدخل بريداً صالحاً وكلمة المرور لتأكيد ملكية الحساب.' });
  }
  const priorRequest = emailOtpAttempts.get(targetEmail);
  const priorAccountRequest = emailOtpAccountAttempts.get(accountEmail);
  if ((priorRequest && Date.now() - priorRequest < 60000)
      || (priorAccountRequest && Date.now() - priorAccountRequest < 60000)) {
    return res.status(429).json({ success: false, message: 'انتظر دقيقة قبل طلب رمز جديد لهذا البريد.' });
  }
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, accountEmail) || !(await verifyAccountPassword(data, accountEmail, password))) {
      return res.status(401).json({ success: false, message: 'تعذّر التحقق من الحساب. أعد تسجيل الدخول وحاول مجدداً.' });
    }
    const approvalStatus = accountApprovalStatus(data, accountEmail);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (targetEmail !== accountEmail && accountExists(data, targetEmail)) {
      return res.status(409).json({ success: false, message: 'هذا البريد مرتبط بحساب آخر.' });
    }
    if (!emailTransportConfigured()) {
      return res.status(503).json({ success: false, message: smtpConfigurationError() });
    }
    const challengeId = crypto.randomUUID();
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashEmailOtp(challengeId, code);
    const requestTime = Date.now();
    emailOtpAttempts.set(targetEmail, requestTime);
    emailOtpAccountAttempts.set(accountEmail, requestTime);
    await sendEmail({
      to: targetEmail,
      subject: 'تأكيد البريد الإلكتروني - منصة بالقرآن نحيا',
      text: 'رمز تأكيد بريدك الإلكتروني هو: ' + code + '\nتنتهي صلاحيته خلال 10 دقائق.',
      html: '<div dir="rtl" style="font-family:Arial,sans-serif"><img src="' + SITE_URL + '/شعار.png" alt="منصة بالقرآن نحيا" width="72"><h2>تأكيد البريد الإلكتروني</h2><p>رمز التأكيد:</p><p style="font-size:30px;font-weight:bold;letter-spacing:8px">' + code + '</p><p>تنتهي صلاحية الرمز خلال 10 دقائق.</p></div>',
    });
    for (const [id, challenge] of emailOtpChallenges) {
      if (challenge.accountEmail === accountEmail) emailOtpChallenges.delete(id);
    }
    emailOtpChallenges.set(challengeId, {
      accountEmail,
      targetEmail,
      codeHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      used: false,
    });
    return res.json({ success: true, challengeId, expiresIn: 600 });
  } catch (error) {
    console.error('تعذّر طلب رمز تأكيد البريد:', error.message);
    return res.status(503).json({ success: false, message: error.message || 'تعذّر إرسال رمز التأكيد.' });
  }
});

app.post('/api/email-otp/verify', authRateLimit, async (req, res) => {
  const challengeId = String(req.body && req.body.challengeId || '');
  const code = String(req.body && req.body.code || '');
  if (!/^[0-9a-f-]{36}$/i.test(challengeId) || !/^[0-9]{6}$/.test(code)) {
    return res.status(400).json({ success: false, message: 'أدخل رمز التحقق المكوّن من 6 أرقام.' });
  }
  const challenge = emailOtpChallenges.get(challengeId);
  if (!challenge || challenge.used || challenge.expiresAt <= Date.now()) {
    emailOtpChallenges.delete(challengeId);
    return res.status(401).json({ success: false, message: 'انتهت صلاحية الرمز. اطلب رمزاً جديداً.' });
  }
  challenge.attempts++;
  const supplied = hashEmailOtp(challengeId, code);
  if (!crypto.timingSafeEqual(challenge.codeHash, supplied)) {
    if (challenge.attempts >= 5) {
      challenge.used = true;
      emailOtpChallenges.delete(challengeId);
    }
    return res.status(401).json({
      success: false,
      message: challenge.attempts >= 5 ? 'انتهت المحاولات. اطلب رمزاً جديداً.' : 'رمز التحقق غير صحيح.',
    });
  }

  challenge.used = true;
  emailOtpChallenges.delete(challengeId);
  try {
    const data = await loadSharedAppData();
    const records = accountRecords(data, challenge.accountEmail);
    const approvalStatus = accountApprovalStatus(data, challenge.accountEmail);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!records.length && String(data.adminEmail || '').trim().toLowerCase() !== challenge.accountEmail) {
      return res.status(409).json({ success: false, message: 'تعذّر العثور على سجل الحساب في قاعدة البيانات.' });
    }
    if (challenge.targetEmail !== challenge.accountEmail && accountExists(data, challenge.targetEmail)) {
      return res.status(409).json({ success: false, message: 'هذا البريد مرتبط بحساب آخر.' });
    }
    const updates = {};
    records.forEach(({ collection, index }) => {
      updates[collection + '/' + index + '/email'] = challenge.targetEmail;
      updates[collection + '/' + index + '/emailVerified'] = true;
    });
    if (String(data.adminEmail || '').trim().toLowerCase() === challenge.accountEmail) {
      updates.adminEmail = challenge.targetEmail;
      updates.adminEmailVerified = true;
    }
    if (challenge.targetEmail !== challenge.accountEmail && data.inbox
        && Object.prototype.hasOwnProperty.call(data.inbox, challenge.accountEmail)) {
      const oldInbox = data.inbox[challenge.accountEmail];
      const newInbox = data.inbox[challenge.targetEmail];
      let mergedInbox = oldInbox;
      if (Array.isArray(oldInbox) && Array.isArray(newInbox)) {
        const byId = new Map();
        newInbox.concat(oldInbox).forEach(item => { if (item && item.id) byId.set(String(item.id), item); });
        mergedInbox = Array.from(byId.values());
      } else if (oldInbox && newInbox && typeof oldInbox === 'object' && typeof newInbox === 'object') {
        mergedInbox = Object.assign({}, oldInbox, newInbox);
      } else if (newInbox) {
        mergedInbox = newInbox;
      }
      updates['inbox/' + firebaseKey(challenge.targetEmail)] = mergedInbox;
      updates['inbox/' + firebaseKey(challenge.accountEmail)] = null;
    }
    if (data.creds && data.creds[challenge.accountEmail]) {
      updates['creds/' + firebaseKey(challenge.targetEmail)] = data.creds[challenge.accountEmail];
      if (challenge.targetEmail !== challenge.accountEmail) {
        updates['creds/' + firebaseKey(challenge.accountEmail)] = null;
      }
    }
    await patchSharedAppData(updates);
    if (challenge.targetEmail !== challenge.accountEmail) {
      let migratedSubscription = false;
      pushState.subscriptions.forEach(subscription => {
        if (subscription.email === challenge.accountEmail) {
          subscription.email = challenge.targetEmail;
          migratedSubscription = true;
        }
      });
      if (migratedSubscription) {
        try { await persistPushState(); }
        catch (error) { console.error('تم تحديث البريد لكن تعذّر حفظ ربط إشعارات الهاتف بالبريد الجديد:', error.message); }
      }
    }
    setSessionCookie(req, res, challenge.targetEmail);
    return res.json({ success: true, email: challenge.targetEmail, previousEmail: challenge.accountEmail });
  } catch (error) {
    console.error('تعذّر حفظ البريد المؤكد:', error.message);
    return res.status(503).json({ success: false, message: 'تم استهلاك الرمز، لكن تعذّر حفظ التغيير. اطلب رمزاً جديداً.' });
  }
});

app.post('/api/password-reset/request', authRateLimit, async (req, res) => {
  const email = String(req.body && req.body.email || '').trim().toLowerCase();
  if (!validEmail(email)) {
    return res.status(400).json({ success: false, message: 'أدخل بريداً إلكترونياً صالحاً.' });
  }
  const previousRequest = passwordResetAttempts.get(email);
  if (previousRequest && Date.now() - previousRequest < 60000) {
    return res.status(429).json({ success: false, message: 'انتظر دقيقة قبل طلب رمز استعادة جديد.' });
  }
  passwordResetAttempts.set(email, Date.now());
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, email)) {
      return res.status(404).json({ success: false, message: 'لا يوجد حساب مسجل بهذا البريد.' });
    }
    const approvalStatus = accountApprovalStatus(data, email);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!emailTransportConfigured()) {
      return res.status(503).json({ success: false, message: smtpConfigurationError() });
    }
    const challengeId = crypto.randomUUID();
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashEmailOtp(challengeId, code);
    await sendEmail({
      to: email,
      subject: 'رمز استعادة كلمة المرور - منصة بالقرآن نحيا',
      text: 'رمز استعادة كلمة المرور هو: ' + code + '\nتنتهي صلاحيته خلال 10 دقائق. إذا لم تطلبه فتجاهل الرسالة.',
      html: '<div dir="rtl" style="font-family:Arial,sans-serif"><img src="' + SITE_URL + '/شعار.png" alt="منصة بالقرآن نحيا" width="72"><h2>استعادة كلمة المرور</h2><p>رمز التحقق:</p><p style="font-size:30px;font-weight:bold;letter-spacing:8px">' + code + '</p><p>تنتهي صلاحيته خلال 10 دقائق. إذا لم تطلبه فتجاهل الرسالة.</p></div>',
    });
    for (const [id, challenge] of passwordResetChallenges) {
      if (challenge.email === email) passwordResetChallenges.delete(id);
    }
    passwordResetChallenges.set(challengeId, {
      email,
      codeHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      used: false,
    });
    return res.json({ success: true, challengeId, expiresIn: 600 });
  } catch (error) {
    console.error('تعذّر طلب رمز استعادة كلمة المرور:', error.message);
    return res.status(503).json({ success: false, message: error.message || 'تعذّر إرسال رمز الاستعادة.' });
  }
});

app.post('/api/password-reset/verify', authRateLimit, async (req, res) => {
  const challengeId = String(req.body && req.body.challengeId || '');
  const code = String(req.body && req.body.code || '');
  const password = req.body && req.body.password;
  if (!/^[0-9a-f-]{36}$/i.test(challengeId) || !/^[0-9]{6}$/.test(code)
      || typeof password !== 'string' || password.length < 8 || password.length > 256) {
    return res.status(400).json({ success: false, message: 'أدخل الرمز الصحيح وكلمة مرور من 8 أحرف على الأقل.' });
  }
  const challenge = passwordResetChallenges.get(challengeId);
  if (!challenge || challenge.used || challenge.expiresAt <= Date.now()) {
    passwordResetChallenges.delete(challengeId);
    return res.status(401).json({ success: false, message: 'انتهت صلاحية الرمز. اطلب رمزاً جديداً.' });
  }
  challenge.attempts++;
  const supplied = hashEmailOtp(challengeId, code);
  if (!crypto.timingSafeEqual(challenge.codeHash, supplied)) {
    if (challenge.attempts >= 5) {
      challenge.used = true;
      passwordResetChallenges.delete(challengeId);
    }
    return res.status(401).json({
      success: false,
      message: challenge.attempts >= 5 ? 'انتهت المحاولات. اطلب رمزاً جديداً.' : 'رمز التحقق غير صحيح.',
    });
  }
  challenge.used = true;
  passwordResetChallenges.delete(challengeId);
  try {
    const data = await loadSharedAppData();
    if (!accountExists(data, challenge.email)) {
      return res.status(404).json({ success: false, message: 'تعذّر العثور على الحساب.' });
    }
    const approvalStatus = accountApprovalStatus(data, challenge.email);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    const salt = crypto.randomBytes(16);
    const hash = await pbkdf2(password, salt, 120000, 32, 'sha256');
    const records = accountRecords(data, challenge.email);
    const updates = {
      ['creds/' + firebaseKey(challenge.email)]: {
        salt: salt.toString('hex'),
        hash: hash.toString('hex'),
        must: false,
        t: Date.now(),
      },
      _rev: Math.max(Date.now(), Number(data._rev || 0) + 1),
    };
    records.forEach(({ collection, index }) => {
      updates[collection + '/' + index + '/pass'] = null;
      updates[collection + '/' + index + '/emailVerified'] = true;
    });
    if (challenge.email === String(data.adminEmail || '').trim().toLowerCase()) updates.adminEmailVerified = true;
    await patchSharedAppData(updates);
    return res.json({ success: true, message: 'تم تغيير كلمة المرور. يمكنك تسجيل الدخول الآن.' });
  } catch (error) {
    console.error('تعذّر حفظ كلمة المرور الجديدة:', error.message);
    return res.status(503).json({ success: false, message: 'تعذّر حفظ كلمة المرور حالياً. اطلب رمزاً جديداً.' });
  }
});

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
    const approvalStatus = accountApprovalStatus(data, email);
    if (approvalStatus !== 'approved') {
      return res.status(403).json({ success: false, message: approvalMessage(approvalStatus) });
    }
    if (!accountEmailVerified(data, email)) {
      return res.status(403).json({ success: false, message: 'أكد بريد الحساب قبل تفعيل إشعارات الهاتف.' });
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
  const record = { email: req.pushEmail, subscription, updatedAt: Date.now() };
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

function inboxItems(data) {
  const inbox = data && data.inbox && typeof data.inbox === 'object' ? data.inbox : {};
  const result = [];
  Object.entries(inbox).forEach(([email, value]) => {
    const messages = Array.isArray(value) ? value : (value && typeof value === 'object' ? Object.values(value) : []);
    messages.forEach(item => {
      if (item && item.id && item.title && item.read !== true) {
        result.push({ email: email.toLowerCase(), item });
      }
    });
  });
  return result;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function emailNotificationCopy(email, item) {
  if (!validEmail(email) || email.endsWith('@qu.local')) return;
  const notificationId = String(item.id);
  const deliveryKey = 'email:' + crypto.createHash('sha256')
    .update(email + '|' + notificationId).digest('hex');
  if (pushState.delivered[deliveryKey] || !emailTransportConfigured()) return;

  const title = String(item.title || 'إشعار جديد').slice(0, 120);
  const text = String(item.text || '').slice(0, 2000);
  const link = SITE_URL + '/?quNotification=' + encodeURIComponent(notificationId);
  try {
    await sendEmail({
      to: email,
      subject: title + ' - منصة بالقرآن نحيا',
      text: title + '\n\n' + text + '\n\nعرض الإشعار: ' + link,
      html: '<div dir="rtl" style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#1f2937">'
        + '<img src="' + SITE_URL + '/شعار.png" alt="منصة بالقرآن نحيا" width="72">'
        + '<h2 style="color:#1b4332">منصة بالقرآن نحيا</h2><h3>' + escapeHtml(title) + '</h3>'
        + '<p style="white-space:pre-wrap">' + escapeHtml(text) + '</p>'
        + '<p><a href="' + escapeHtml(link) + '">فتح الإشعار في المنصة</a></p></div>',
    });
    pushState.delivered[deliveryKey] = Date.now();
    await persistPushState();
  } catch (error) {
    console.error('تعذّر إرسال نسخة البريد من الإشعار:', error.message);
  }
}

function pushDeliveryKey(record, email, item) {
  return crypto.createHash('sha256')
    .update(record.subscription.endpoint + '|' + email + '|' + item.id).digest('hex');
}

async function retryNotificationEmailCopy(email, item) {
  const targets = pushState.subscriptions.filter(record => record.email === email);
  const reachedDevice = targets.some(record => pushState.delivered[pushDeliveryKey(record, email, item)]);
  if (reachedDevice) await emailNotificationCopy(email, item);
}

async function deliverPush(email, item) {
  const payload = JSON.stringify({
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
  const targets = pushState.subscriptions.filter(record => record.email === email);
  for (const record of targets) {
    const deliveryKey = pushDeliveryKey(record, email, item);
    if (pushState.delivered[deliveryKey]) {
      await emailNotificationCopy(email, item);
      continue;
    }
    try {
      await webPush.sendNotification(record.subscription, payload, { TTL: 86400, urgency: 'normal' });
      pushState.delivered[deliveryKey] = Date.now();
      await emailNotificationCopy(email, item);
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        pushState.subscriptions = pushState.subscriptions.filter(saved => saved.subscription.endpoint !== record.subscription.endpoint);
        pushState.delivered[deliveryKey] = Date.now();
      } else {
        console.error('تعذّر إرسال Web Push:', error.statusCode || error.message);
      }
    }
  }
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
      if (accountApprovalStatus(data, entry.email) !== 'approved') continue;
      const key = entry.email + ':' + entry.item.id;
      if (seen.has(key)) {
        await retryNotificationEmailCopy(entry.email, entry.item);
        continue;
      }
      seen.add(key);
      pushState.seenNotificationIds.push(key);
      changed = true;
      await deliverPush(entry.email, entry.item);
    }
    if (pushState.seenNotificationIds.length > 20000) {
      pushState.seenNotificationIds = pushState.seenNotificationIds.slice(-20000);
      changed = true;
    }
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    Object.keys(pushState.delivered).forEach(key => {
      if (key.startsWith('email:')) return;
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

// نقطة استقبال طلبات الدفع أو الإشعارات
app.post('/api/notify', async (req, res) => {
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
  if (!sharedDatabase) {
    console.error('قاعدة البيانات محمية وموقوفة حتى تهيئة Firebase Admin؛ اضبط FIREBASE_DATABASE_URL وFIREBASE_SERVICE_ACCOUNT_JSON أو GOOGLE_APPLICATION_CREDENTIALS.');
  }
  if (SESSION_SECRET.length < 32) {
    console.error('تسجيل الدخول الآمن متوقف: اضبط SESSION_SECRET بطول 32 حرفاً عشوائياً على الأقل.');
  }
  if (!emailTransportConfigured()) {
    console.warn(smtpConfigurationError());
  }
  if (!PUSH_READY) {
    console.warn('إشعارات Web Push غير مفعّلة: اضبط مفاتيح VAPID وPUSH_AUTH_SECRET (32 حرفاً عشوائياً على الأقل).');
    return;
  }
  if (!sharedDatabase) return;
  pollNotificationInbox();
  const timer = setInterval(pollNotificationInbox, 15000);
  if (typeof timer.unref === 'function') timer.unref();
});
