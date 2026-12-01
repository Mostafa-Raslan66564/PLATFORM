// ===== سيرفر بالقرآن نحيا: إشعارات الدفع (Web Push) + رسائل واتساب =====
// كل المفاتيح والتوكنات تُقرأ من متغيرات البيئة فقط.

const path = require('path');
const fs = require('fs');
const express = require('express');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;

// مفاتيح VAPID
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com';
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('تحذير: VAPID_PUBLIC_KEY أو VAPID_PRIVATE_KEY غير موجود، إشعارات الدفع معطّلة.');
}

// سر الإرسال (لحماية /api/push)
const PUSH_SECRET = process.env.PUSH_SECRET;

// إعدادات WaAPI (واتساب)
const WAAPI_TOKEN = process.env.WAAPI_TOKEN;
const WAAPI_INSTANCE_ID = process.env.WAAPI_INSTANCE_ID;
const WAAPI_URL = WAAPI_INSTANCE_ID
  ? `https://waapi.app/api/v1/instances/${WAAPI_INSTANCE_ID}/client/action/send-message`
  : null;

// ملف حفظ الاشتراكات
const SUBS_FILE = path.join(__dirname, 'subscriptions.json');
function readSubs() {
  try { return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch (e) { return []; }
}
function writeSubs(list) {
  fs.writeFileSync(SUBS_FILE, JSON.stringify(list, null, 2));
}

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));

// الملفات العامة فقط من مجلد public
app.use(express.static(path.join(__dirname, 'public')));

// تسجيل جهاز جديد للإشعارات
app.post('/subscribe', (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) {
    return res.status(400).json({ success: false, message: 'بيانات الاشتراك غير صالحة' });
  }
  const list = readSubs();
  if (!list.some((s) => s.endpoint === sub.endpoint)) {
    list.push(sub);
    writeSubs(list);
  }
  res.status(201).json({ success: true, message: 'تم تسجيل الاشتراك بنجاح' });
});

// إرسال إشعار دفع لكل الأجهزة (محمي بالسر)
app.post('/api/push', async (req, res) => {
  if (!PUSH_SECRET || req.get('x-push-secret') !== PUSH_SECRET) {
    return res.status(401).json({ success: false, message: 'غير مصرّح' });
  }
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return res.status(503).json({ success: false, message: 'مفاتيح VAPID غير مضبوطة على السيرفر' });
  }
  const { title, body, url } = req.body || {};
  const payload = JSON.stringify({ title: title || 'بالقرآن نحيا', body: body || '', url: url || '/' });

  const list = readSubs();
  const alive = [];
  let sent = 0;
  for (const sub of list) {
    try {
      await webpush.sendNotification(sub, payload);
      sent++;
      alive.push(sub);
    } catch (err) {
      // 404 أو 410 يعني أن الاشتراك انتهى
      if (err.statusCode !== 404 && err.statusCode !== 410) alive.push(sub);
    }
  }
  writeSubs(alive);
  res.json({ success: true, sent, removed: list.length - alive.length });
});

// إرسال رسالة واتساب (يتطلب رقماً صريحاً، ومحمي بالسر)
function formatChatId(to) {
  const t = String(to || '').trim();
  if (t.endsWith('@c.us') || t.endsWith('@g.us')) return t;
  const digits = t.replace(/\D/g, '');
  return digits ? `${digits}@c.us` : null;
}

app.post('/api/notify', async (req, res) => {
  if (!PUSH_SECRET || req.get('x-push-secret') !== PUSH_SECRET) {
    return res.status(401).json({ success: false, message: 'غير مصرّح' });
  }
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
