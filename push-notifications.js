const publicVapidKey = 'BH1Wf9od7nCwGIVMLP2YfPxZSTX775OOjeb5sSiajDQHIJo_Y9UmvnDiD6mpv_YnsAtyMckXl9u3FEI0cIucBac';

// دالة لتحويل المفتاح العام إلى الصيغة التي يفهمها المتصفح
function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding)
        .replace(/-/g, '+')
        .replace(/_/g, '/');

    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

// دالة تفعيل الإشعارات والاشتراك
async function subscribeUserToPush() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        console.error('المتصفح لا يدعم الإشعارات.');
        return;
    }

    try {
        // 1. تسجيل ملف الـ Service Worker (تأكد من وجود ملف sw.js في مشروعك)
        const registration = await navigator.serviceWorker.register('/sw.js');

        // 2. طلب إذن الإشعارات من المستخدم
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            console.warn('تم رفض إذن الإشعارات.');
            return;
        }

        // 3. الاشتراك في خدمة الإشعارات باستخدام المفتاح العام
        const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicVapidKey)
        });

        console.log('تم الاشتراك بنجاح! بيانات الاشتراك:', JSON.stringify(subscription));
        
        // هنا تقوم بإرسال كائن (subscription) إلى السيرفر لحفظه في قاعدة البيانات
        // await fetch('/subscribe', { method: 'POST', body: JSON.stringify(subscription), headers: { 'Content-Type': 'application/json' } });

    } catch (error) {
        console.error('حدث خطأ أثناء تفعيل الإشعارات:', error);
    }
}
