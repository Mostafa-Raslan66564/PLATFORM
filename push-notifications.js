/* Web Push client for the authenticated /api/push routes in server.js. */
(function () {
    'use strict';

    function showMessage(text) {
        ['qu-push-msg', 'qu-push-device-msg'].forEach(function (id) {
            var el = document.getElementById(id);
            if (el) el.textContent = text;
        });
        if (typeof window.showToast === 'function') window.showToast(text);
    }

    function showStatus(text, failed) {
        ['qu-push-status', 'qu-push-device-status'].forEach(function (id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.textContent = text;
            el.style.color = failed ? '#b91c1c' : '';
        });
    }

    function passwordInput() {
        var inputs = ['qu-push-password', 'qu-push-device-password'].map(function (id) {
            return document.getElementById(id);
        }).filter(Boolean);
        return inputs.find(function (input) { return input.value; }) || inputs[0] || null;
    }

    function clearPasswords() {
        ['qu-push-password', 'qu-push-device-password'].forEach(function (id) {
            var input = document.getElementById(id);
            if (input) input.value = '';
        });
    }

    function securePushContext() {
        return window.isSecureContext && (location.protocol === 'https:'
            || (location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].indexOf(location.hostname) >= 0));
    }

    /* iPhone/iPad: Web Push يعمل فقط من نسخة الموقع المضافة إلى الشاشة الرئيسية (iOS 16.4+) */
    function iosNeedsInstall() {
        var ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        var standalone = (window.navigator && window.navigator.standalone === true)
            || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
        return ios && !standalone;
    }

    function base64Bytes(value) {
        var padding = '='.repeat((4 - value.length % 4) % 4);
        var decoded = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
        return Uint8Array.from(decoded, function (character) { return character.charCodeAt(0); });
    }

    async function api(path, body, token) {
        var response = await fetch(path, {
            method: body ? 'POST' : 'GET',
            headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
            body: body ? JSON.stringify(body) : undefined,
            cache: 'no-store'
        });
        var result;
        try {
            result = await response.json();
        } catch (error) {
            throw new Error('استجابة غير صالحة من خادم الإشعارات.');
        }
        if (!response.ok || !result.success) throw new Error(result.message || 'تعذّر إكمال طلب الإشعارات.');
        return result;
    }

    var AUTH_KEY = 'qu_push_auth';
    function storedToken() {
        try {
            var a = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
            return a && a.token && a.exp > Date.now() ? a.token : '';
        } catch (e) { return ''; }
    }
    function localPrefs() {
        try { var p = JSON.parse(localStorage.getItem('qu_notif_prefs') || '{}'); return { hideBody: !!p.hideBody, silent: !!p.silent }; }
        catch (e) { return { hideBody: false, silent: false }; }
    }

    async function authorize() {
        var email = typeof window.quCurrentEmail === 'function' ? window.quCurrentEmail() : '';
        var input = passwordInput();
        var password = input && input.value;
        if (!email) throw new Error('سجّل الدخول أولاً.');
        if (!password) throw new Error('أدخل كلمة مرور حسابك.');
        try {
            var res = await api('./api/push/auth', { email: email, password: password });
            try { localStorage.setItem(AUTH_KEY, JSON.stringify({ token: res.token, exp: Date.now() + (res.expiresIn || 0) * 1000 })); } catch (e) { }
            return res.token;
        } finally {
            clearPasswords();
        }
    }

    async function registration() {
        if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
            throw new Error('هذا المتصفح لا يدعم إشعارات الموقع المغلق.');
        }
        if (!securePushContext()) throw new Error('إشعارات الموقع المغلق تتطلب HTTPS أو localhost.');
        var reg = await navigator.serviceWorker.register('./sw.js');
        await navigator.serviceWorker.ready;
        return reg;
    }

    async function refreshStatus() {
        if (iosNeedsInstall()) {
            showStatus('على iPhone/iPad: اضغط زر المشاركة ثم «إضافة إلى الشاشة الرئيسية»، وافتح الموقع من أيقونته هناك ثم فعّل الإشعارات.', true);
            return;
        }
        if (!('Notification' in window)) {
            showStatus('إشعارات النظام غير مدعومة في هذا المتصفح.', true);
            return;
        }
        if (!securePushContext()) {
            showStatus('يلزم فتح الموقع عبر HTTPS أو localhost لتفعيل Web Push.', true);
            return;
        }
        if (!navigator.onLine) {
            showStatus('لا يوجد اتصال بالإنترنت؛ ستُحدّث حالة الإشعارات تلقائياً عند عودته.', true);
            return;
        }
        if (Notification.permission === 'denied') {
            showStatus('الإشعارات محظورة من إعدادات المتصفح أو الجهاز.', true);
            return;
        }
        try {
            await api('./api/push/public-key');
        } catch (error) {
            showStatus('خدمة Web Push غير جاهزة على الخادم: ' + (error.message || error), true);
            return;
        }
        try {
            var reg = await navigator.serviceWorker.getRegistration('./');
            var subscription = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
            if (subscription && Notification.permission === 'granted') {
                showStatus('يوجد اشتراك على هذا الجهاز. يمكنك إرسال اختبار نظام الآن.', false);
            } else if (Notification.permission === 'granted') {
                showStatus('إذن المتصفح مفعّل؛ أكمل ربط الجهاز بكلمة مرور حسابك.', false);
            } else {
                showStatus('غير مفعّلة على هذا الجهاز. استخدم زر التفعيل أدناه.', false);
            }
        } catch (error) {
            showStatus('تعذّر فحص تسجيل Service Worker: ' + (error.message || error), true);
        }
    }

    window.quPushRefreshStatus = refreshStatus;

    window.quPushSavePrefs = async function (prefs) {
        try {
            var reg = await navigator.serviceWorker.getRegistration('./');
            var sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
            if (!sub) return;
            var token = storedToken();
            if (!token) return showMessage('فعّل الإشعارات على هذا الجهاز بكلمة المرور لتطبيق الخصوصية.');
            await api('./api/push/prefs', { endpoint: sub.endpoint, prefs: prefs }, token);
        } catch (error) {
            showMessage('تعذّر حفظ إعدادات الخصوصية: ' + (error && error.message ? error.message : error));
        }
    };

    window.__quPushRequest = async function () {
        try {
            if (iosNeedsInstall()) throw new Error('على iPhone/iPad أضف الموقع إلى الشاشة الرئيسية وافتحه من الأيقونة أولاً.');
            if (!('Notification' in window)) throw new Error('هذا المتصفح لا يدعم إشعارات الموقع المغلق.');
            if (!securePushContext()) throw new Error('إشعارات الموقع المغلق تتطلب HTTPS أو localhost.');
            var permission = await Notification.requestPermission();
            if (permission !== 'granted') throw new Error('لم يُمنح إذن الإشعارات على هذا الجهاز.');

            var config = await api('./api/push/public-key');
            var token = await authorize();
            var reg = await registration();
            var key = base64Bytes(config.publicKey);
            var subscription = await reg.pushManager.getSubscription();
            if (subscription) {
                var serverKey = subscription.options.applicationServerKey;
                var existingKey = serverKey ? new Uint8Array(serverKey) : new Uint8Array();
                if (existingKey.length !== key.length || existingKey.some(function (value, index) { return value !== key[index]; })) {
                    await api('./api/push/unsubscribe', { endpoint: subscription.endpoint }, token);
                    await subscription.unsubscribe();
                    subscription = null;
                }
            }
            if (!subscription) {
                subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
            }
            await api('./api/push/subscribe', { subscription: subscription.toJSON(), prefs: localPrefs() }, token);
            showMessage('تم تفعيل Web Push وربط هذا الجهاز بحسابك.');
            await refreshStatus();
        } catch (error) {
            showMessage('تعذّر تفعيل الإشعارات: ' + (error && error.message ? error.message : error));
            await refreshStatus();
        }
    };

    window.__quPushDisable = async function () {
        try {
            var reg = await navigator.serviceWorker.getRegistration('./');
            var subscription = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
            if (!subscription) throw new Error('لا يوجد اشتراك مفعّل على هذا الجهاز.');
            var token = await authorize();
            await api('./api/push/unsubscribe', { endpoint: subscription.endpoint }, token);
            await subscription.unsubscribe();
            showMessage('تم إيقاف إشعارات هذا الجهاز.');
            await refreshStatus();
        } catch (error) {
            showMessage('تعذّر إيقاف الإشعارات: ' + (error && error.message ? error.message : error));
        }
    };

    window.quPushTest = async function () {
        try {
            var token = await authorize();
            var result = await api('./api/push/test', {}, token);
            showMessage('أُرسل إشعار النظام التجريبي إلى ' + result.devices + ' جهاز.');
        } catch (error) {
            showMessage('تعذّر إرسال اختبار Web Push: ' + (error && error.message ? error.message : error));
        }
    };

    /* إعادة ربط الجهاز تلقائياً (دون إدخال كلمة المرور) إذا كان الإذن ممنوحاً والرمز صالحاً: يعالج ضياع الاشتراك بعد إعادة نشر الخادم أو تغيّر المفاتيح */
    async function autoResync() {
        try {
            if (iosNeedsInstall() || !('Notification' in window) || Notification.permission !== 'granted' || !securePushContext() || !navigator.onLine) return;
            var token = storedToken(); if (!token) return;
            var config = await api('./api/push/public-key');
            var reg = await registration();
            var key = base64Bytes(config.publicKey);
            var subscription = await reg.pushManager.getSubscription();
            if (subscription) {
                var sk = subscription.options && subscription.options.applicationServerKey;
                var ek = sk ? new Uint8Array(sk) : new Uint8Array();
                if (ek.length !== key.length || ek.some(function (v, i) { return v !== key[i]; })) { try { await subscription.unsubscribe(); } catch (e) { } subscription = null; }
            }
            if (!subscription) subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
            await api('./api/push/subscribe', { subscription: subscription.toJSON(), prefs: localPrefs() }, token);
            refreshStatus();
        } catch (error) { /* صامت: يظهر السبب عند الضغط على زر التفعيل */ }
    }
    window.quPushAutoResync = autoResync;
    function startup() { refreshStatus(); setTimeout(autoResync, 2500); }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startup);
    } else {
        startup();
    }
    window.addEventListener('online', refreshStatus);
    window.addEventListener('offline', function () {
        showStatus('لا يوجد اتصال بالإنترنت؛ ستُحدّث حالة الإشعارات تلقائياً عند عودته.', true);
    });
})();
