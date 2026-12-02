# بالقرآن نحيا: تشغيل الإشعارات

## 1) متغيرات البيئة على السيرفر
- `VAPID_PUBLIC_KEY` و `VAPID_PRIVATE_KEY`: ولّدهما مرة واحدة بالأمر:
  `npx web-push generate-vapid-keys`
- `VAPID_SUBJECT`: مثل `mailto:you@example.com`
- `PUSH_SECRET`: كلمة سر طويلة من اختيارك، تُكتب نفسها في `public/push-notifications.js` داخل `QU_PUSH_SECRET`
- `WAAPI_TOKEN` و `WAAPI_INSTANCE_ID`: اختياريان لرسائل واتساب

## 2) التشغيل
```
npm install
npm start
```
الموقع يعمل على HTTPS فقط (الإشعارات لا تعمل على HTTP).

## 3) كيف تتكلم الملفات
- `index.html` يحمّل `push-notifications.js` ويستعمل `sw.js`.
- عند تفعيل جهاز: يطلب المتصفح الإذن، فيأخذ `push-notifications.js` المفتاح العام من `/api/vapid-public-key`، ثم يرسل الاشتراك مع بريد الحساب إلى `/subscribe`.
- عند إنشاء إشعار في التطبيق يُحفظ في `appData.pushQueue`، فيرسله الجهاز كل 15 ثانية إلى `/api/push` مع `QU_PUSH_SECRET`، والسيرفر يرسله لأجهزة بريدات المستلمين فقط.
- `sw.js` يعرض الإشعار حتى لو الموقع مغلق.

## ملاحظات
- `subscriptions.json` ملف محلي. على منصات مثل Render أو Railway يضيع عند إعادة التشغيل، فاستخدم قرصاً دائماً أو قاعدة بيانات.
- سر الإرسال موجود في كود الصفحة، فمن يفتح المصدر يراه. هذا مقبول لمستوى التطبيق الحالي، والحل الأمن أن يُرسل الإشعار من السيرفر نفسه عبر قاعدة البيانات.
