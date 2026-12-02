// ===== سيرفر بالقرآن نحيا: إشعارات الدفع (Web Push) + رسائل واتساب =====
// كل المفاتيح والأسرار تُقرأ من متغيرات البيئة فقط.

const path = require('path');
const fs = require('fs');
const express = require('express');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;

// مفاتيح VAPID (تُولَّد مرة واحدة بالأمر: npx web-push generate-vapid-keys)
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';
const PUSH_READY = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_READY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('تحذير: مفاتيح VAPID غير مضبوطة، إشعارات الدفع معطّلة.');
}

// سر الإرسال: يجب أن يطابق QU_PUSH_SECRET داخل public/push-notifications.js
const PUSH_SECRET = process.env.PUSH_SECRET || '';

// إعدادات WaAPI (واتساب)
const WAAPI_TOKEN = process.env.WAAPI_TOKEN;
const WAAPI_INSTANCE_ID = process.env.WAAPI_INSTANCE_ID;
const WAAPI_URL = WAAPI_INSTANCE_ID
  ? `https://waapi.app/api/v1/instances/${WAAPI_INSTANCE_ID}/client/action/send-message`
  : null;

// ملف الاشتراكات (كل جهاز: endpoint + مفاتيح + بريد الحساب المسجَّل عليه)
const SUBS_FILE = path.join(__dirname, 'subscriptions.json');
function readSubs() {
  try { return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch (e) { return []; }
}
function writeSubs(list) {
  fs.writeFileSync(SUBS_FILE, JSON.stringify(list, null, 2));
}
const lc = (s) => String(s || '').trim().toLowerCase();
const authorized = (req) => !!PUSH_SECRET && req.get('x-push-secret') === PUSH_SECRET;

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));

// الملفات العامة فقط من مجلد public (index.html و sw.js و push-notifications.js و logo.png)
app.use(express.static(path.join(__dirname, 'public')));

// المفتاح العام يأتي من السيرفر، فيتطابق دائماً مع المفتاح الخاص
app.get('/api/vapid-public-key', (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ success: false, message: 'مفاتيح VAPID غير مضبوطة' });
  res.json({ key: VAPID_PUBLIC_KEY });
});

// تسجيل جهاز للإشعارات مع بريد الحساب الذي يستخدمه
// يقبل { subscription, email } أو اشتراكاً مباشراً
app.post('/subscribe', (req, res) => {
  const body = req.body || {};
  const sub = body.subscription && body.subscription.endpoint ? body.subscription : body;
  if (!sub || !sub.endpoint) {
    return res.status(400).json({ success: false, message: 'بيانات الاشتراك غير صالحة' });
  }
  // الجهاز الواحد يرتبط بآخر حساب سجّل الدخول عليه
  const list = readSubs().filter((s) => s.endpoint !== sub.endpoint);
  list.push({ endpoint: sub.endpoint, keys: sub.keys, expirationTime: sub.expirationTime || null, email: lc(body.email), updated: Date.now() });
  writeSubs(list);
  res.status(201).json({ success: true, message: 'تم تسجيل الاشتراك بنجاح' });
});

// إرسال إشعار دفع (محمي بالسر)
// to: قائمة بريدات. إن كانت فارغة يُرسل لكل الأجهزة.
app.post('/api/push', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ success: false, message: 'غير مصرّح' });
  if (!PUSH_READY) return res.status(503).json({ success: false, message: 'مفاتيح VAPID غير مضبوطة على السيرفر' });

  const { title, body, url, tag, to } = req.body || {};
  const targets = (Array.isArray(to) ? to : (to ? [to] : [])).map(lc).filter(Boolean);
  const payload = JSON.stringify({ title: title || 'بالقرآن نحيا', body: body || '', url: url || '/', tag: tag || undefined });

  const list = readSubs();
  const selected = targets.length ? list.filter((s) => targets.includes(lc(s.email))) : list;

  const results = await Promise.allSettled(selected.map((sub) => webpush.sendNotification(sub, payload)));
  const dead = new Set();
  let sent = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { sent++; return; }
    const code = r.reason && r.reason.statusCode;
    // 404 أو 410 يعني أن الاشتراك انتهى
    if (code === 404 || code === 410) dead.add(selected[i].endpoint);
  });
  if (dead.size) writeSubs(readSubs().filter((s) => !dead.has(s.endpoint)));
  res.json({ success: true, sent, devices: selected.length, removed: dead.size });
});

// إرسال رسالة واتساب (محمي بالسر)
function formatChatId(to) {
  const t = String(to || '').trim();
  if (t.endsWith('@c.us') || t.endsWith('@g.us')) return t;
  const digits = t.replace(/\D/g, '');
  return digits ? `${digits}@c.us` : null;
}

app.post('/api/notify', async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ success: false, message: 'غير مصرّح' });
  const { to, chatId, body, message } = req.body || {};
  const chat = formatChatId(chatId || to);
  const text = body || message;

  if (!chat) return res.status(400).json({ success: false, message: 'الرقم مطلوب' });
  if (!text) return res.status(400).json({ success: false, message: 'نص الرسالة مطلوب' });
  if (!WAAPI_URL || !WAAPI_TOKEN) {
    return res.status(503).json({ success: false, message: 'إعدادات واتساب غير مضبوطة على السيرفر' });
  }

  try {
    const r = await fetch(WAAPI_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WAAPI_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: chat, message: text }),
    });
    const raw = await r.text();
    let data; try { data = JSON.parse(raw); } catch (e) { data = raw; }
    if (!r.ok) return res.status(502).json({ success: false, message: 'فشل إرسال الواتساب', waapi: data });
    res.json({ success: true, message: 'تم إرسال الرسالة', waapi: data });
  } catch (err) {
    console.error('خطأ أثناء الإرسال:', err.message);
    res.status(500).json({ success: false, message: 'خطأ في السيرفر أثناء الإرسال' });
  }
});

app.listen(PORT, () => {
  console.log(`السيرفر يعمل على المنفذ ${PORT}`);
});
