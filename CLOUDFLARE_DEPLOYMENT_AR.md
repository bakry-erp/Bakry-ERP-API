# تشغيل Bakry ERP على Neon وCloudflare — V9.3.11

## الهدف والبنية

- الواجهة: GitHub Pages من المستودع الرئيسي `bakry-erp/Bakry-erp`.
- API وBackend: Cloudflare Worker باسم `bakry-erp-api` من المستودع المستقل `bakry-erp/Bakry-ERP-API`.
- قاعدة PostgreSQL: Neon عبر Cloudflare Hyperdrive binding باسم `HYPERDRIVE`.
- النسخ الاحتياطية السحابية: Cloudflare R2 binding باسم `BAKRY_BACKUPS` إلى bucket خاص `bakry-erp-backups`.
- Render يظل متاحًا ومسار الواجهة الحالي مؤقتًا إلى أن تنجح اختبارات القبول.

هذه الحزمة لا تتصل بحساب Cloudflare أو Neon ولا تنشر Worker ولا تنفذ SQL أو تنقل بيانات الإنتاج. كل ما يلي تجهيز وتعليمات تشغيل، ويجب تنفيذ خطوات لوحة التحكم بواسطة صاحب الحساب.

## 1) Cloudflare Workers Builds

اربط المستودع المستقل `bakry-erp/Bakry-ERP-API` بالـWorker الحالي `bakry-erp-api`، ثم راجع الإعدادات التالية:

- Production branch: `main`
- Root directory: `/` (جذر مستودع API، وليس `backend/`)
- Build command: `npm install`
- Deploy command: `npm run deploy:cloudflare`
- Preview command: `npm run dev:cloudflare`
- Node.js: 20 أو أحدث

**تنبيه نشر:** أي Commit إلى فرع `main` للمستودع المرتبط قد يطلق نشرًا إلى Worker الإنتاج الحالي. لا ترفع هذا الإصدار قبل التحقق من Neon وHyperdrive وSecrets والنسخة الاحتياطية.

## 2) إزالة اسم الحساب الشخصي من رابط Workers.dev

اسم Worker في `wrangler.jsonc` هو `bakry-erp-api`. أما الجزء الذي يلي النقطة في رابط `workers.dev` فهو اسم نطاق الحساب (Account Subdomain)، وليس اسم Worker. لتغييره دون شراء نطاق خاص:

1. افتح Cloudflare Dashboard ثم `Workers & Pages`.
2. من صفحة النظرة العامة اختر `Change` بجوار `Your subdomain`.
3. جرّب اسمًا احترافيًا مثل `bakry-erp` إذا كان متاحًا؛ وإن لم يكن متاحًا فجرّب `bakryerp` أو اسمًا تختاره.
4. راجع أثر التغيير على كل Workers في الحساب قبل الحفظ؛ عنوان كل Worker على `workers.dev` سيتغير تبعًا لاسم نطاق الحساب الجديد.
5. بعد اعتماد الاسم، يصبح الشكل المتوقع للرابط: `https://bakry-erp-api.<new-account-subdomain>.workers.dev`.

لا يمكن تثبيت العنوان النهائي في الواجهة قبل أن يؤكد Cloudflare اسم النطاق الجديد. لا نضع عنوانًا تخمينيًا في الملفات. Cloudflare يتيح تغيير Account Subdomain من لوحة Workers & Pages، ولا يتطلب ذلك شراء دومين؛ وقد لا يكون الاسم المطلوب متاحًا.

## 3) مراجعة الموارد والربط

في `wrangler.jsonc` توجد حاليًا الإعدادات التالية، وقد احتفظنا بها من الحزمة دون استبدالها بقيم تخمينية:

- Worker name: `bakry-erp-api`
- Hyperdrive binding: `HYPERDRIVE` مع معرّف موجود في الملف؛ طابقه مع إعداد Hyperdrive الفعلي في حساب Cloudflare.
- R2 binding: `BAKRY_BACKUPS` إلى bucket `bakry-erp-backups`.
- `nodejs_compat` مفعّل، ومدخل Worker يستخدم `handleAsNodeRequest` بعد تهيئة Express عند أول طلب.

يجب أن يشير Hyperdrive فعلًا إلى قاعدة Neon المطلوبة. استخدم اتصال PostgreSQL المباشر غير pooled كأصل Hyperdrive، ولا تضع Connection String أو كلمات مرور في GitHub أو داخل ملفات الواجهة. لا تنشئ Hyperdrive جديدًا ولا تستبدل المعرّف الحالي قبل مراجعة الربط الموجود.

اجعل bucket `bakry-erp-backups` خاصًا دون وصول عام، وتأكد أن Binding اسمه مطابق تمامًا `BAKRY_BACKUPS`. وجود binding في الملف لا يثبت أن bucket أو الإذن موجودان في الحساب الحي.

## 4) Secrets وVariables في Worker

من إعدادات Worker Production أضف أو راجع القيم التالية، دون وضعها في Git:

- `ADMIN_USERNAME`: اسم مالك النظام الحالي.
- `ADMIN_PASSWORD`: كلمة مرور مالك النظام الحالية.
- `JWT_SECRET`: السر الحالي نفسه عند الانتقال للحفاظ على صلاحية الجلسات القائمة قدر الإمكان؛ لا ترسله في المحادثة.
- `APP_ORIGIN`: `https://bakry-erp.github.io` (Origin فقط دون مسار).
- `BACKUP_ENCRYPTION_KEY`: نفس مفتاح التشفير السابق إن كانت إعدادات نسخ احتياطي مشفرة موجودة. لا تغيّره قبل معرفة ما إذا كانت بيانات مشفرة تعتمد عليه.

لا تضبط `DATABASE_URL` في Worker؛ اتصال Neon يأتي من `HYPERDRIVE.connectionString`. ملف `.env.example` مخصص لتشغيل Node محليًا فقط.

## 5) تجهيز Neon ونقل البيانات بأمان

1. تأكد من مشروع Neon والـbranch وقاعدة البيانات المستهدفة.
2. أنشئ Backup/Branch قبل أي تغيير، وتحقق من إمكانية الاستعادة.
3. خذ PostgreSQL dump من مصدر البيانات الحالي قبل تحويل أي حركة إنتاجية.
4. استعد الـdump في Neon مع الحفاظ على العلاقات والقيود والفهارس والصلاحيات.
5. قارن أعداد السجلات وعيّنات فعلية بين المصدر وNeon، خصوصًا العملاء والمنتجات والوحدات والمبيعات والأقساط والتحصيلات والمعاملات والاشتراكات وأكواد التفعيل وسجلات التدقيق.
6. لا تستورد نسخة JSON أو تشغّل `001_schema_preparation.sql` أو `schema_subscription_v1.sql` على قاعدة الإنتاج لمجرد وجود الملف. راجع المخطط الفعلي أولًا؛ الترحيل الإضافي يترك سجلات `app_records` القديمة بلا `tenant_id` ولا ينسبها تلقائيًا.
7. لا تستخدم مسار `adopt-legacy-records` قبل تحديد المنشأة المالكة لكل سجل ومراجعة النتائج وموافقة صريحة.

## 6) اختبار صفحة الاشتراكات — شرط قبول إلزامي

لا تعتبر الانتقال مكتملًا حتى تنجح الاختبارات التالية من `owner.html` على Worker متصل ببيانات Neon الصحيحة:

- فحص `/api/auth/owner-login-status` ودخول المالك.
- عرض أكواد التفعيل والمنشآت الحالية.
- إنشاء كود اختبار بمدة وحد مستخدمين محددين، والتحقق من حفظه.
- تفعيل الكود على منشأة اختبارية وإنشاء حساب المدير.
- ظهور المنشأة والاشتراك وحالتهما في لوحة المالك.
- تمديد الاشتراك، وتغيير حد المستخدمين، وتعليق/إعادة تفعيل المنشأة حسب المسارات المتاحة.
- التحقق من تاريخ البداية والانتهاء وحالات الاشتراك وعدم فقدان البيانات بعد إعادة تحميل الصفحة وإعادة نشر Worker.

لا تختبر إنشاء أو إلغاء أكواد إنتاجية على عميل فعلي. استخدم كودًا ومنشأة اختبارية.

## 7) فحوص Worker قبل تحويل الواجهة

اختبر بالترتيب على عنوان Worker الجديد بعد تغييره في لوحة Cloudflare:

1. `GET /api/health/runtime-config`: يجب أن يرجع HTTP 200 و`ok: true`، وكل من `has_hyperdrive` و`has_admin_username` و`has_admin_password` و`has_jwt_secret` يجب أن تكون `true`.
2. `GET /api/health`: يجب أن يرجع HTTP 200 و`database: connected` و`subscriptions_schema_ready: true` و`api_version: 9.3.11`.
3. `GET /api/auth/owner-login-status`: يجب أن يظهر `owner_login_ready: true` ومسارات دخول المالك الثلاثة.
4. اختبر دخول منشأة، ثم قراءة/إضافة/تعديل/حذف سجل تجريبي والمزامنة من جهازين.
5. اختبر الفواتير والأقساط والسداد والتحصيلات والمصروفات من الواجهة.
6. اختبر رفع نسخة احتياطية إلى R2 والتحقق من وجودها دون جعل bucket عامًا.
7. اختبر CORS من أصل `https://bakry-erp.github.io` على الهاتف والكمبيوتر والمتصفحات المستخدمة.

محدد المحاولات الحالي داخل التطبيق محفوظ في ذاكرة Worker، لذلك يظل best-effort عند تعدد العوازل. أضف Cloudflare Rate Limiting rule لمسارات دخول المالك والمنشأة قبل التشغيل الرسمي، ولا تعتمد على عداد الذاكرة وحده للحماية على بيئة موزعة.

## 8) التحويل النهائي من Render

بعد نجاح جميع الاختبارات السابقة وموافقة صاحب المشروع فقط:

1. حدّث `DEFAULT_API_BASE` في `js/cloud-sync.js`، وروابط API في `index.html` و`owner.html` وأي fallback داخل `js/modules/settings.js` إلى عنوان Worker المؤكد.
2. حدّث رسائل التشخيص التي تشير إلى Render لتشير إلى Cloudflare.
3. ارفع تحديث الواجهة إلى GitHub Pages.
4. اختبر تسجيل الدخول والمزامنة والاشتراكات والفواتير والأقساط والنسخ الاحتياطي على الإصدار المنشور.
5. أبقِ Render والقاعدة القديمة دون حذف طوال فترة تحقق متفق عليها؛ لا توقفهما إلا بعد التأكد من عدم وجود طلبات أو بيانات معلقة عليهما.

## الاختبارات المحلية المتاحة

من جذر مستودع API:

```bash
npm install
npm test
```

وفي الحزمة المجمعة التي تحتوي الواجهة بجوار مجلد المستودع المستقل يمكن تشغيل اختبارات التكامل التاريخية أيضًا:

```bash
npm run test:combined
```

هذه الاختبارات لا تستبدل فحوص Cloudflare/Neon الحية أو الاختبار اليدوي للواجهة.
