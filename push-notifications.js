/* ===== الإشعارات: تسجيل الجهاز + إرسال طابور الإشعارات إلى السيرفر ===== */
(function () {
    'use strict';

    /* ضع هنا نفس PUSH_SECRET الموجود في إعدادات السيرفر. */
    var QU_PUSH_SECRET = '';

    function lc(s) { return String(s || '').trim().toLowerCase(); }
    function b64ToU8(b) {
        var pad = '='.repeat((4 - b.length % 4) % 4), base = (b + pad).replace(/-/g, '+').replace(/_/g, '/');
        var raw = atob(base), out = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
        return out;
    }
    function msg(t, silent) {
        var el = document.getElementById('qu-push-msg'); if (el) el.textContent = t;
        if (!silent) { try { showToast(t); } catch (e) { } }
    }
    function myEmail() { try { return currentUser ? lc(currentUser.email) : ''; } catch (e) { return ''; } }

    /* تفعيل الجهاز: يطلب الإذن، يشترك عبر المفتاح الذي يعطيه السيرفر، ثم يسجّل الاشتراك مع بريد الحساب */
    window.__quPushWeb = async function (silent) {
        try {
            if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
                return msg('هذا المتصفح لا يدعم إشعارات الموقع المغلق.', silent);
            if (location.protocol !== 'https:' && location.hostname !== 'localhost')
                return msg('الإشعارات تعمل فقط على رابط HTTPS.', silent);
            if (!silent) {
                var perm = await Notification.requestPermission();
                if (perm !== 'granted') return msg('لم تُسمح الإشعارات على هذا الجهاز.', silent);
            } else if (Notification.permission !== 'granted') return;

            var reg = await navigator.serviceWorker.register('/sw.js');
            await navigator.serviceWorker.ready;

            var kr = await fetch('/api/vapid-public-key'), kj = await kr.json().catch(function () { return {}; });
            if (!kr.ok || !kj.key) return msg('السيرفر لم يُضبط بمفاتيح الإشعارات بعد.', silent);

            var sub = await reg.pushManager.getSubscription();
            if (sub) await sub.unsubscribe();
            sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(kj.key) });

            var r = await fetch('/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub, email: myEmail() }) });
            if (!r.ok) return msg('تعذّر حفظ الاشتراك في السيرفر.', silent);
            msg('تم تفعيل الإشعارات على هذا الجهاز ✔', silent);
        } catch (e) { msg('تعذّر التفعيل: ' + (e && e.message ? e.message : e), silent); }
    };

    /* إرسال طابور الإشعارات: كل إشعار أنشأه التطبيق يُرسل مرة واحدة إلى بريدات مستلميه */
    var busy = false;
    async function flushQueue() {
        if (busy || !QU_PUSH_SECRET) return;
        if (typeof appData === 'undefined' || !appData || !Array.isArray(appData.pushQueue)) return;
        var cutoff = Date.now() - 3 * 864e5; /* لا نرسل إشعارات أقدم من 3 أيام */
        var items = appData.pushQueue.filter(function (x) { return x && !x.sent && x.to && x.to.length && x.t > cutoff; });
        if (!items.length) return;
        busy = true;
        var changed = false;
        try {
            for (var i = 0; i < items.length; i++) {
                var it = items[i];
                var r = await fetch('/api/push', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-push-secret': QU_PUSH_SECRET },
                    body: JSON.stringify({ to: it.to, title: it.title, body: it.text, url: '/', tag: it.id })
                });
                if (r.status === 401) break;
                if (r.ok) { it.sent = true; it.sentAt = Date.now(); changed = true; }
            }
            if (changed && typeof saveData === 'function') saveData();
        } catch (e) { } finally { busy = false; }
    }
    setInterval(flushQueue, 15000);

    /* الجهاز الذي سبق أن أذن للإشعارات يُسجَّل تلقائياً عند الدخول */
    setTimeout(function () {
        try { if ('Notification' in window && Notification.permission === 'granted' && myEmail()) window.__quPushWeb(true); } catch (e) { }
    }, 4000);
})();
