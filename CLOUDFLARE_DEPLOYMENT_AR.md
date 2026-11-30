# تجهيز Bakry ERP على Cloudflare — اعتماد V9.3.9

هذه الملفات تجهز Backend الحالي المبني على Express للعمل على Cloudflare Workers من خلال تكامل GitHub. لا يتم استخدام محرر Cloudflare، ولا يتم تغيير رابط API في الواجهة في هذه المرحلة.

## ما الذي يبقى كما هو؟

- تطبيق Express الحالي ومسارات تسجيل الدخول والاشتراكات وأكواد التفعيل والمزامنة.
- قاعدة PostgreSQL عبر Hyperdrive إلى Neon.
- واجهة GitHub Pages الحالية ورابط Render القديم حتى اجتياز اختبارات التحويل.
- تخزين IndexedDB المحلي وسلوك الوضع المحلي.

## ملفات هذه المرحلة

- `cloudflare-worker.js`: مدخل Workers يمرر الطلبات إلى تطبيق Express الحالي.
- `wrangler.jsonc`: تعريف Worker وربط Hyperdrive وR2.
- `storage-services.js` و`server.js`: إضافة رفع نسخ احتياطية إلى R2 عبر Binding خاص، دون مفاتيح S3 في المتصفح.
- `../index.html` و`../js/modules/settings.js`: خيار Cloudflare R2 في إعدادات النسخ الاحتياطي.

## إعداد GitHub Builds

في Cloudflare Workers Builds اختر المستودع والفرع المخصص لهذه المرحلة، ثم اجعل Root directory هو `backend` حتى لا يحاول Wrangler نشر واجهة GitHub Pages بدل Backend.

- Build command: `npm install`
- Deploy command: `npm run deploy:cloudflare`
- Preview command: `npm run dev:cloudflare`
- استخدم Node.js 20 أو أحدث لهذا الإصدار المثبت من Wrangler.
- يفرض `package.json` الإصدار `iconv-lite@0.7.2` عبر `overrides` لتجاوز تعارض حزمة `iconv-lite` القديمة مع Node.js compatibility في Workers، والذي كان يوقف التحقق من Worker قبل النشر. لا تحذف هذا القيد.

لا تضغط Deploy قبل استبدال قيمة Hyperdrive placeholder بالمعرّف الحقيقي الذي يصدره Cloudflare.

## موارد Cloudflare المطلوبة

1. أنشئ R2 bucket باسم `bakry-erp-backups`، واجعل الوصول العام مغلقًا.
2. أنشئ Hyperdrive configuration باسم `bakry-erp-neon` واتصل بقاعدة Neon باستخدام **الاتصال المباشر غير pooled** (المضيف الذي لا يحتوي على `-pooler`). لا تضع connection string في GitHub.
3. انسخ Hyperdrive ID إلى قيمة `hyperdrive[0].id` في `wrangler.jsonc` عبر GitHub.
4. تأكد أن R2 binding اسمه `BAKRY_BACKUPS` وHyperdrive binding اسمه `HYPERDRIVE` كما في الملف.

## Secrets المطلوبة في Worker

أضف القيم التالية من لوحة Cloudflare كـ Secrets/Variables، ولا تضعها في ملفات GitHub أو المحادثة:

- `ADMIN_USERNAME`: نفس اسم مالك النظام الحالي.
- `ADMIN_PASSWORD`: نفس كلمة مرور مالك النظام الحالية.
- `JWT_SECRET`: نفس السر الحالي حتى لا تتعطل الرموز السارية عند التحويل.
- `APP_ORIGIN`: `https://bakry-erp.github.io`
- `BACKUP_ENCRYPTION_KEY`: نفس مفتاح التشفير الحالي إن كان مضبوطًا على Render؛ وإلا استخدم قيمة عشوائية ثابتة بطول 32 حرفًا على الأقل قبل ترحيل إعدادات التخزين المشفرة.

لا تنشئ `DATABASE_URL` يدويًا داخل Worker؛ Worker يأخذ الاتصال من `HYPERDRIVE.connectionString`.

## ترحيل قاعدة البيانات — لا تتخط هذه المرحلة

مشروع Neon الذي تم إنشاؤه جديد وفارغ. ربط Worker به وحده لا ينقل العملاء أو الفواتير أو الاشتراكات. قبل أي تحويل إنتاجي يجب أخذ dump كامل من PostgreSQL الحالي على Render، ثم استعادته إلى Neon، والتحقق من الجداول والعلاقات والأعداد، بما فيها بيانات المالك والمنشآت وأكواد الاشتراك وسجلات التدقيق و`app_records` و`sync_operations`. لا تشغّل `schema_subscription_v1.sql` عشوائيًا على قاعدة الإنتاج ولا تستبدل قاعدة الإنتاج بقاعدة فارغة.

## خطة التحقق قبل التحويل

1. تحقق من `/api/health` وأن `database` متصل و`subscriptions_schema_ready` تساوي `true`.
2. تحقق من `/api/auth/owner-login-status` ثم تسجيل دخول المالك.
3. اختبر إصدار كود اشتراك تجريبي وتفعيله على منشأة اختبارية.
4. اختبر تسجيل الدخول السحابي من جهازين ومزامنة عمليات إضافة وتعديل وحذف.
5. اختبر رفع نسخة احتياطية إلى R2، ثم تحقق من وجود كائن مضغوط داخل المسار الخاص بالمنشأة.
6. اختبر كل مسارات المبيعات والتحصيل والأقساط.
7. لا تغير `DEFAULT_API_BASE` في `js/cloud-sync.js` ولا رابط `owner.html` ولا حقول رابط API قبل اكتمال الاختبارات وموافقة المستخدم.
8. اترك Render وقاعدة البيانات القديمة دون حذف أو إيقاف حتى انتهاء فترة اختبار القبول.

## معالجة خطأ require_streams أثناء النشر

إذا ظهر الخطأ `require_streams(...) is not a function` من `iconv-lite` عبر `raw-body` و`body-parser`، فتحقق أن عملية البناء قرأت `backend/package.json` وأن قيد `overrides.iconv-lite` بقيمة `0.7.2` موجود. بعد رفع التعديل، نفّذ Build جديدًا بدل إعادة محاولة النسخة القديمة.

## حدود الاختبار الحالي

الملفات لا تثبت اتصالًا حيًا بـ Neon أو R2. يتطلب ذلك Hyperdrive ID وR2 bucket وSecrets صحيحة ونسخة قاعدة بيانات مستعادة. كما أن تحديد المحاولات الحالي داخل الذاكرة يصبح best-effort على Workers متعددة العوازل؛ يجب تفعيل Cloudflare Rate Limiting أمام مسارات الدخول قبل اعتبار الحماية مكافئة لخادم Node طويل التشغيل.

## فحص إعدادات التشغيل دون كشف الأسرار

بعد نشر إصدار V9.3.10 يمكن فتح المسار التالي:

`/api/health/runtime-config`

يعرض هذا المسار مؤشرات وجود الإعدادات فقط، ولا يعرض أي قيمة سرية أو سلسلة اتصال. يعرض HTTP 200 إذا كانت متغيرات الدخول وHyperdrive المطلوبة متاحة، وHTTP 503 مع أسماء المتغيرات الناقصة إذا لم تكن متاحة. عند اكتمال الإعدادات ينتقل الاختبار التالي إلى `/api/health` لفحص اتصال Neon ومخطط الاشتراكات.

تنبيه: رابط `https://bakry-erp-api.<subdomain>.workers.dev` هو رابط Worker الإنتاجي. روابط Worker Previews لها اسم فرع/معاينة قبل اسم Worker، وبيئة Previews لا ترث إعدادات Production. لذلك يجب أن تكون القيم المطلوبة موجودة في Production عند اختبار رابط الإنتاج؛ إعداد Previews Base وحده لا يضبط Worker الإنتاجي.

## معالجة خطأ Disallowed operation داخل Global Scope

يعتمد مدخل Worker الآن على تهيئة كسولة عند أول طلب:

- يقتصر الاستيراد الثابت في مدخل Worker على `cloudflare:node`، وهو جسر Cloudflare الرسمي دون تشغيل التطبيق.
- يتم تحميل `pg` و`server.js` ديناميكيًا داخل أول `fetch` فقط.
- يتم إنشاء تطبيق Express وخادم HTTP داخل سياق أول طلب وتسجيله على منفذ توجيه ثابت.
- يتم تمرير الطلبات الواردة إلى `handleAsNodeRequest(PORT, request)` من معالج `fetch` المخصص. هذه هي واجهة Cloudflare المناسبة عندما نحتاج إلى تهيئة الخادم بشكل كسول بعد قراءة إعدادات Runtime؛ ولا يجوز استدعاء ناتج `httpServerHandler(server)` كأنه دالة عادية.
- تتم قراءة `HYPERDRIVE.connectionString` فقط عند تنفيذ استعلام قاعدة البيانات.
- عند فشل بدء التشغيل البارد، يُسمح للطلب التالي بمحاولة التهيئة من جديد.

هذا يمنع تنفيذ تهيئة الحزم أو إنشاء الخادم أو أي عملية قد تتطلب I/O أو مؤقتات أو عشوائية أثناء تقييم وحدة Worker عالميًا.
## فصل عمليات البناء عن بقية المشروع

راجع [`CLOUDFLARE_BUILD_WATCH_PATHS_AR.md`](./CLOUDFLARE_BUILD_WATCH_PATHS_AR.md) لضبط Build watch paths بحيث لا يبدأ Worker عند تعديل الواجهة أو ملفات Neon أو التوثيق خارج مجلد Backend.
