# Web Push setup

يعرض التطبيق الإشعارات داخل مركز الإشعارات، ويرسل إشعار النظام عند وصولها خارج الصفحة. التسليم عند إغلاق الصفحة يعتمد على Web Push وService Worker وخادم Node.js عامل باستمرار. تُستخدم قاعدة Firebase Realtime Database المشتركة كصندوق وارد؛ لا يلزم دمج Firebase Cloud Messaging مباشرةً، فخدمة Web Push الخاصة بالمتصفح تتولى إيصال الإشعار إلى الجهاز.


## قائمة التحقق السريعة (لتصل الإشعارات إلى شريط إشعارات الهاتف فعلاً)

1. **استضافة دائمة بـ HTTPS**: شغّل `npm start` على خادم Node.js يعمل دائماً (Render/Railway/VPS...). لا يعمل Web Push من `index.html` مفتوح كملف ولا من استضافة ثابتة لا تشغّل `server.js`. تأكد أن `https://موقعك/api/push/public-key` يعيد `success: true` وليس `503`.
2. **المتغيرات**: انسخ القيم من `.env.example` إلى Environment Variables في الاستضافة: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `PUSH_AUTH_SECRET`. ولّد المفاتيح بـ `npm run push:keys`. عند نقص أي متغير يطبع الخادم عند الإقلاع أسماء المتغيرات الناقصة.
3. **تخزين دائم**: اضبط `PUSH_DATA_DIR` على مجلد داخل Volume/Disk دائم، وإلا تضيع اشتراكات الأجهزة عند كل إعادة نشر.
4. **على كل هاتف**: سجّل الدخول ← الأجهزة (أو مركز الإشعارات) ← أدخل كلمة مرور حسابك ← «تفعيل على هذا الجهاز» ← اسمح بالإشعارات ← «اختبار إشعار النظام». يجب أن يصل إشعار حتى لو أُغلق التبويب.
5. **iPhone/iPad**: iOS 16.4 أو أحدث، وافتح الموقع في Safari ثم المشاركة ← «إضافة إلى الشاشة الرئيسية»، وافتحه من الأيقونة ثم فعّل الإشعارات (ملف `manifest.webmanifest` يجعل ذلك ممكناً).
6. **Android**: Chrome، وتأكد أن إشعارات Chrome/الموقع غير مكتومة، وأن توفير الطاقة لا يقيّد المتصفح.
7. **خلف وكيل (Proxy)**: الافتراضي `TRUST_PROXY=1`؛ اضبطه على `0` فقط إذا كان الخادم يستقبل الاتصال مباشرة بلا وكيل.

### سلوك التسليم (منعاً للتكرار)
- الصفحة مفتوحة ومرئية لنفس الحساب ← إشعار داخل الموقع فقط (جرس + شريط + نغمة) ولا يظهر إشعار نظام مكرر.
- الصفحة مغلقة أو مخفية أو الهاتف مقفل ← إشعار نظام عبر Web Push فقط، ويفتح الضغط عليه الإشعار داخل المنصة.
- لا يوجد أي مسار إشعار محلي (`new Notification`) بديل؛ الخادم هو المسار الوحيد لإشعارات النظام خارج الموقع.

## الصفوف المتعددة للطالب
يمكن تسجيل الطالب في 1–5 صفوف كحد أقصى (`MAX_CLASS_ENROLLMENTS = 5` في `index.html`). كل تغيير في صفوف الطالب يمر عبر الدالة `setStudentClasses` التي ترفض تجاوز 5.

## Configure the server

1. استخدم Node.js 18 أو أحدث وثبّت الاعتماديات:

   ```sh
   npm install
   npm run push:keys
   ```

2. أضف القيم التالية إلى **متغيرات بيئة الخادم** أو إعدادات Environment Variables في منصة الاستضافة:

   - `VAPID_PUBLIC_KEY`: المفتاح العام الذي طُبع من أمر توليد المفاتيح.
   - `VAPID_PRIVATE_KEY`: المفتاح الخاص؛ يبقى على الخادم ولا يوضع في HTML أو JavaScript أو المستودع.
   - `VAPID_SUBJECT`: وسيلة تواصل بصيغة مثل `mailto:admin@example.com`.
   - `PUSH_AUTH_SECRET`: سر عشوائي طويل لتوقيع رموز ربط الأجهزة. لتوليده محلياً شغّل `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`.
   - `PUSH_SYNC_DB_URL`: اختياري؛ الافتراضي هو قاعدة المزامنة المستخدمة في التطبيق.
   - `PUSH_SYNC_DB_TOKEN`: اختياري إذا كانت قراءة قاعدة Firebase تتطلب رمز وصول.
   - `PUSH_DATA_DIR`: اختياري لمجلد خاص ودائم لحفظ الاشتراكات وسجل التسليم. تأكد أن مساحة التخزين تبقى بين مرات إعادة تشغيل الخدمة.

   في PowerShell، عيّن القيم محلياً قبل تشغيل الخادم مثلاً:

   ```powershell
   $env:VAPID_PUBLIC_KEY = "..."
   $env:VAPID_PRIVATE_KEY = "..."
   $env:VAPID_SUBJECT = "mailto:admin@example.com"
   $env:PUSH_AUTH_SECRET = "..."
   npm start
   ```

3. شغّل `npm start` على خادم دائم، واجعل الموقع والخادم متاحين عبر **HTTPS**. لا يكفي فتح `index.html` مباشرة أو تشغيل خادم ثابت لا يشغّل `server.js`؛ يجب أن تكون مسارات `/api/push/*` متاحة من نفس الأصل. افحص سجل الخادم للتأكد من عدم ظهور تحذير بأن إعدادات Web Push غير مكتملة.

4. يستطيع الخادم قراءة `/qu/data.json` من قاعدة Firebase المشتركة للتحقق من الحسابات ومتابعة صندوق الوارد. إذا كانت قواعد Firebase تمنع ذلك، اضبط `PUSH_SYNC_DB_TOKEN` بصلاحيات قراءة مناسبة. لا تضع المفاتيح الخاصة أو أسرار الخادم في ملفات الواجهة.

VAPID private keys and the token-signing secret must never be placed in `index.html`, browser storage, or a public repository. Use HTTPS in production; `localhost` is supported for development.

## Enable a device

Sign in to the app, open the device settings, enter the account password, and select **تفعيل على هذا الجهاز**. The server verifies the password against the account credentials in the shared app database before associating the subscription with that account. The password is sent only to this server over HTTPS and is not retained.

يراقب الخادم صندوق Firebase كل 15 ثانية تقريباً ويرسل الإشعارات الجديدة للأجهزة المسجلة، حتى لو تغيرت حالة القراءة قبل دورة الفحص. لا يعيد الخادم إرسال الإشعارات الموجودة قبل أول تشغيل مهيأ له. الإشعارات التي أُنشئت أثناء توقف الخادم تُلتقط عند عودته ما دامت موجودة في صندوق الوارد.

If account verification fails, make sure the password has been set and synchronized to the shared database, and that the server can read `/qu/data.json`. Push subscriptions and delivery state are stored separately from app data.

## Test both channels

1. **In-app:** Sign in, open the notification center, and choose **إشعار تجريبي**. Confirm the notification appears in the list and unread badge; open it, mark all read, and clear the inbox to verify those existing controls.
2. **Background push:** In **الأجهزة**, enter the account password and choose **تفعيل على هذا الجهاز**. Confirm the browser permission is granted and the page reports success. Trigger a notification for that same account from another signed-in device, then close or background the recipient tab. The Node server checks the shared inbox within about 15 seconds and sends a Web Push notification. Click it to reopen the app and route to the relevant notification.

## إعداد الهاتف واللابتوب

- **Android:** افتح الموقع في متصفح يدعم Web Push مثل Chrome، واسمح بالإشعارات. يمكن تثبيت الموقع كتطبيق من قائمة المتصفح لتسهيل الوصول؛ لا يحتاج Web Push عادةً إلى بقاء الصفحة مفتوحة.
- **iPhone وiPad:** يتطلب Web Push عادةً iOS/iPadOS 16.4 أو أحدث، وإضافة الموقع إلى الشاشة الرئيسية، ثم فتح نسخة الموقع المثبتة ومنحها إذن الإشعارات.
- **اللابتوب:** استخدم متصفحاً يدعم Service Worker وPush API مثل Chrome أو Edge أو Firefox، واسمح بإشعارات الموقع في إعدادات المتصفح والنظام. أوقف وضع عدم الإزعاج/Focus Assist إذا كان يمنع التنبيهات.
- صوت الإشعار تحدده إعدادات النظام والمتصفح؛ لا تستطيع صفحة الويب فرض صوت مخصص أو تجاوز كتم الجهاز. وقد تؤثر قيود البطارية أو سياسات المؤسسة في توقيت التسليم.

## المزامنة ومنع التكرار

الإشعار نفسه يُحفظ مرة واحدة في صندوق وارد الحساب ويُستخدم معرّفه نفسه للشارة والقائمة الداخلية وإشعار النظام. يحتفظ الخادم بسجل يمنع إعادة إرسال المعرف نفسه للجهاز. إذا كانت المنصة مفتوحة ومرئية، يطلب Service Worker تحديث صندوق الوارد بدلاً من عرض نسخة نظامية مكررة؛ وإذا كانت مخفية أو مغلقة، يعرض إشعار النظام. الضغط على إشعار النظام يفتح رابط الإشعار في المنصة.

اختبر الإشعارات من مركز الإشعارات باختيار **إشعار تجريبي**. بعد ذلك، من **الأجهزة الموثوقة** فعّل الجهاز وتأكد من نجاح الاشتراك، ثم أرسل إشعاراً للحساب من جهاز آخر. اختبر مع الصفحة مفتوحة ثم أخفها أو أغلقها وانتظر دورة الفحص (حتى نحو 15 ثانية).

يعتمد التسليم عند إغلاق التطبيق على دعم المتصفح والنظام لـWeb Push وتشغيل الخادم واتصاله بالإنترنت. قد يوقف النظام بعض المتصفحات كلياً بسبب إعدادات الطاقة؛ لا يستطيع كود الموقع تجاوز ذلك.
