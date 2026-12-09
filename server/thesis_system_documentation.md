# التوثيق التقني الشامل لنظام بوابة MikroTik السحابية
## Mk-server — Technical System Documentation

> **ملاحظة أكاديمية:** هذا الملف هو الأساس التقني المعتمد للفصلين الثالث والرابع من مشروع التخرج (تحليل وتصميم النظام). يستند محتواه كلياً إلى الكود المصدري الفعلي للمشروع.

---

## الفهرس

1. [المعمارية العامة للنظام](#1-المعمارية-العامة-للنظام)
2. [مخططات لغة النمذجة الموحدة UML](#2-مخططات-لغة-النمذجة-الموحدة-uml)
3. [جداول واجهات برمجة التطبيقات API](#3-جداول-واجهات-برمجة-التطبيقات-api)
4. [بنية البيانات والنماذج](#4-بنية-البيانات-والنماذج)
5. [نماذج الكود الجوهري](#5-نماذج-الكود-الجوهري)

---

## 1. المعمارية العامة للنظام

### 1.1 نظرة عامة على النظام

يُعدّ نظام **Mk-server** بوابةً سحابية (Cloud Gateway) مكتوبةً بلغة **TypeScript** فوق إطار عمل **Express.js**، يعمل على خادم VPS عام يمكّن أصحاب شبكات الواي-فاي من إدارة أجهزة **MikroTik RouterOS** الموجودة خلف شبكات **CGNAT** (Carrier-Grade NAT) التي تحجب الوصول المباشر إليها من الإنترنت. يحلّ النظام هذه الإشكالية عبر إنشاء أنفاق مشفرة بتقنية **WireGuard VPN**.

**المكدس التقني (Technology Stack):**

| المكوّن | التقنية المستخدمة |
|---|---|
| بيئة التشغيل | Node.js + TypeScript |
| إطار عمل الخادم | Express.js v5 |
| قاعدة البيانات السحابية | Supabase (PostgreSQL) |
| قاعدة البيانات المحلية | SQLite3 (WAL mode) |
| بروتوكول الاتصال الآمن | WireGuard VPN |
| مدير العمليات | PM2 |
| المصادقة | Supabase JWT (Bearer Token) |

---

### 1.2 مخطط المعمارية العامة للنظام

```mermaid
flowchart TD
    subgraph Client["🖥️ طبقة العميل (Client Layer)"]
        AdminPanel["لوحة التحكم الإدارية\nadmin.mikman.net"]
        UserApp["تطبيق المستخدم\napp.mikman.net"]
    end

    subgraph VPS["☁️ خادم VPS العام (VPS Server - vpn.mikman.net)"]
        direction TB
        ExpressAPI["خادم Express API\n:3000"]

        subgraph Auth["طبقة المصادقة"]
            AuthMW["authMiddleware\nSupabase JWT Verification"]
            AdminMW["adminAuthMiddleware\nx-admin-key Verification"]
        end

        subgraph Modules["وحدات المنطق الجوهري (Core Logic)"]
            RouterDB["routerDatabase.ts\nCache + Supabase Sync"]
            WGLib["wireguard.ts\nPeer & Interface Mgmt"]
            StatusPoller["statusPoller.ts\nBackground Telemetry"]
            RevenuePoller["revenuePoller.ts\nRevenue Tracking"]
        end

        subgraph WG_Interface["واجهة WireGuard"]
            WGIface["wg-api Interface\n10.8.0.1/16\nPort: 13231 UDP"]
        end
    end

    subgraph Supabase["☁️ Supabase (PostgreSQL)"]
        DB_Routers["جدول: routers"]
        DB_Users["جدول: users"]
        DB_Records["جدول: records"]
        DB_SubHistory["جدول: subscription_history"]
        Realtime["Supabase Realtime\n(postgres_changes)"]
    end

    subgraph SQLite["💾 SQLite محلي"]
        RevenueDB["revenue.db\nسجلات الإيرادات"]
    end

    subgraph Field["🏠 موقع المشترك (Behind CGNAT)"]
        MikroTik["راوتر MikroTik\nRouterOS"]
        WG_Client["WireGuard Client\nwg-api interface\n10.8.x.x/16"]
        HotspotUsers["مستخدمو الهوتسبوت\n(Vouchers)"]
    end

    AdminPanel -- "HTTPS + Bearer JWT" --> ExpressAPI
    UserApp -- "HTTPS + Bearer JWT" --> ExpressAPI

    ExpressAPI --> AuthMW
    ExpressAPI --> AdminMW
    AuthMW --> Modules
    AdminMW --> Modules

    Modules --> RouterDB
    Modules --> WGLib
    Modules --> StatusPoller
    Modules --> RevenuePoller

    RouterDB <-- "REST API\n(upsert/select)" --> Supabase
    Realtime -- "Real-time Events\n(INSERT/UPDATE/DELETE)" --> RouterDB
    RouterDB --> WGLib
    WGLib --> WGIface
    RevenuePoller --> SQLite

    WGIface <-. "🔒 WireGuard Encrypted Tunnel\nUDP :13231\npersistent-keepalive=25s" .-> WG_Client
    WG_Client --- MikroTik
    WGLib -- "HTTP REST /rest/*\nvia VPN Tunnel" --> MikroTik
    MikroTik --- HotspotUsers
```

---

### 1.3 آلية عمل النفق المشفر وتجاوز CGNAT

#### إشكالية CGNAT

يعمل أغلب مزودي الإنترنت السودانيين (ISPs) بنظام **CGNAT (Carrier-Grade NAT)**، حيث تُشارك آلاف الأجهزة عنوان IP عاماً واحداً. هذا يجعل الوصول المباشر لراوتر MikroTik في منزل المشترك من الإنترنت **مستحيلاً** بالطرق التقليدية.

#### الحل: نفق WireGuard المُبادِر (Outbound Tunnel)

بدلاً من أن يبدأ الاتصال من الخادم إلى الراوتر (وهو ما يحجبه CGNAT)، يبدأ الراوتر هو من يُنشئ الاتصال بالخادم — مثل نموذج طلب HTTP العادي — وهو ما لا يمنعه CGNAT.

**آلية العمل التقنية (من كود `lib/wireguard.ts`):**

```
الراوتر (خلف CGNAT)  ──────►  vpn.mikman.net:13231/UDP  ──────►  وصل!
       (مبادِر)                    (خادم عام)              (النفق مفتوح)
```

**معلمات النفق المستخرجة من الكود:**

| المعلمة | القيمة | المصدر في الكود |
|---|---|---|
| واجهة الخادم | `wg-api` | `IFACE = 'wg-api'` |
| منفذ الاستماع (Server) | `13231 UDP` | `LISTEN_PORT = 13231` |
| عنوان IP للشبكة الافتراضية | `10.8.0.0/16` | `ip address add 10.8.0.1/16` |
| MTU | `1420 bytes` | `ip link set mtu 1420` |
| Keepalive الدوري | كل `25 ثانية` | `persistent-keepalive 25` |
| نموذج الاتصال | متعدد الأقران (Multi-Peer) | واجهة واحدة، أقران متعددون |

**آلية Persistent-Keepalive:**

يُرسل WireGuard من طرف الراوتر (العميل) حزمة keepalive كل **25 ثانية** حتى عندما لا توجد بيانات حقيقية. هذا يضمن:

1. **إبقاء جلسة NAT مفتوحة** في الراوتر المنزلي ورائتر مزود الخدمة، لأن معظم جلسات UDP تنتهي بعد 30 ثانية من الصمت.
2. **تمكين الخادم من إرسال البيانات في أي وقت** لأن الراوتر يُحدّث خريطة NAT باستمرار.
3. **الاكتشاف السريع للانقطاع** لأن غياب الـ keepalive يعني انقطاع الاتصال.

**دورة حياة إدارة الأقران (Peer Lifecycle) من كود `addPeer()`:**

```
1. التحقق من وجود الـ peer أصلاً (wg show wg-api dump)
2. إن لم يكن موجوداً:
      wg set wg-api peer <PUBLIC_KEY>
          allowed-ips <VPN_IP>/32
          persistent-keepalive 25
3. إن كان موجوداً بنفس الإعدادات → تخطي (لا تعديل)
4. إن تغيرت الإعدادات → إعادة ضبط الـ peer
```

**تخصيص عناوين IP الافتراضية (IP Allocation):**

يستخدم النظام نظاماً رياضياً بسيطاً لتخصيص عنوان IP لكل راوتر جديد من الفضاء `10.8.0.0/16`:

```typescript
// من lib/wireguard.ts
function calculateNextSubnetIndex(routers: Router[]): number {
    // جمع كل الـ indices المستخدمة حالياً
    // إيجاد أصغر index غير مستخدم (i >= 2)
    // i % 256 !== 0 و i % 256 !== 255 (تجنب عناوين الشبكة والبث)
}
function indexToIp(index: number): string {
    return `10.8.${Math.floor(index / 256)}.${index % 256}`;
}
// مثال: index=2 → 10.8.0.2 | index=258 → 10.8.1.2
```

---

## 2. مخططات لغة النمذجة الموحدة UML

### 2.1 مخطط حالات الاستخدام (Use Case Diagram)

```mermaid
flowchart TD
    subgraph Actors["الأطراف الفاعلة (Actors)"]
        Admin["👤 مسؤول النظام\n(Admin)"]
        NetOwner["👤 مالك الشبكة\n(Network Owner)"]
    end

    subgraph AdminUseCases["حالات الاستخدام — مسؤول النظام"]
        UC_Login["UC01: تسجيل الدخول للوحة الإدارية"]
        UC_ListUsers["UC02: عرض قائمة المستخدمين"]
        UC_ApproveUser["UC03: قبول/رفض حساب مستخدم"]
        UC_AssignPlan["UC04: تعيين خطة اشتراك للمستخدم"]
        UC_TopupUser["UC05: إضافة أيام اشتراك (Topup)"]
        UC_DeleteUser["UC06: حذف مستخدم"]
        UC_ViewRouters["UC07: عرض جميع الراوترات"]
        UC_ViewStats["UC08: عرض إحصاءات النظام"]
        UC_Diagnostics["UC09: تشخيص حالة WireGuard والشبكة"]
        UC_PollRevenue["UC10: تشغيل دورة حساب الإيرادات"]
        UC_ManagePlans["UC11: تعديل خطط الاشتراك"]
    end

    subgraph OwnerUseCases["حالات الاستخدام — مالك الشبكة"]
        UC_Register["UC12: تسجيل حساب جديد"]
        UC_GenScript["UC13: توليد سكريبت WireGuard لراوتر جديد"]
        UC_ViewMyRouters["UC14: عرض حالة راوتراته (CPU/RAM/Uptime)"]
        UC_ViewSingleRouter["UC15: عرض تفاصيل راوتر واحد"]
        UC_UpdateRouter["UC16: تعديل إعدادات الراوتر"]
        UC_DeleteRouter["UC17: حذف راوتر"]
        UC_CreateVouchers["UC18: توليد بطاقات هوتسبوت (Vouchers)"]
        UC_DeleteVouchers["UC19: حذف بطاقات هوتسبوت"]
        UC_EnableVouchers["UC20: إعادة تفعيل بطاقات منتهية"]
        UC_ViewVoucherBatches["UC21: عرض مجموعات البطاقات"]
        UC_SearchVouchers["UC22: البحث عن بطاقة بعينها"]
        UC_GetProfiles["UC23: عرض ملفات هوتسبوت المستخدمين"]
        UC_AddProfile["UC24: إضافة ملف هوتسبوت جديد"]
        UC_RemoveProfile["UC25: حذف ملف هوتسبوت"]
        UC_ManageIPBindings["UC26: إدارة ربط عناوين IP"]
        UC_RemoveSession["UC27: قطع جلسة مستخدم نشطة"]
        UC_ViewRevenue["UC28: عرض سجل الإيرادات"]
        UC_ViewHistory["UC29: عرض تاريخ حالة الراوتر"]
        UC_ProvisionHotspot["UC30: إعداد Hotspot Server تلقائياً"]
        UC_ProvisionWifi["UC31: ضبط اسم شبكة Wi-Fi"]
        UC_ProvisionTimezone["UC32: ضبط المنطقة الزمنية"]
        UC_ProvisionFiles["UC33: رفع ملفات بوابة Hotspot"]
        UC_ViewPlans["UC34: عرض خطط الاشتراك المتاحة"]
        UC_SubHistory["UC35: عرض سجل الاشتراكات الخاصة"]
    end

    Admin --> UC_Login
    Admin --> UC_ListUsers
    Admin --> UC_ApproveUser
    Admin --> UC_AssignPlan
    Admin --> UC_TopupUser
    Admin --> UC_DeleteUser
    Admin --> UC_ViewRouters
    Admin --> UC_ViewStats
    Admin --> UC_Diagnostics
    Admin --> UC_PollRevenue
    Admin --> UC_ManagePlans

    NetOwner --> UC_Register
    NetOwner --> UC_GenScript
    NetOwner --> UC_ViewMyRouters
    NetOwner --> UC_ViewSingleRouter
    NetOwner --> UC_UpdateRouter
    NetOwner --> UC_DeleteRouter
    NetOwner --> UC_CreateVouchers
    NetOwner --> UC_DeleteVouchers
    NetOwner --> UC_EnableVouchers
    NetOwner --> UC_ViewVoucherBatches
    NetOwner --> UC_SearchVouchers
    NetOwner --> UC_GetProfiles
    NetOwner --> UC_AddProfile
    NetOwner --> UC_RemoveProfile
    NetOwner --> UC_ManageIPBindings
    NetOwner --> UC_RemoveSession
    NetOwner --> UC_ViewRevenue
    NetOwner --> UC_ViewHistory
    NetOwner --> UC_ProvisionHotspot
    NetOwner --> UC_ProvisionWifi
    NetOwner --> UC_ProvisionTimezone
    NetOwner --> UC_ProvisionFiles
    NetOwner --> UC_ViewPlans
    NetOwner --> UC_SubHistory
```

---

### 2.2 مخطط التتابع 1 — تسجيل راوتر جديد وتفعيل النفق

```mermaid
sequenceDiagram
    actor Owner as مالك الشبكة
    participant App as لوحة التحكم
    participant API as Express API
    participant AuthMW as authMiddleware
    participant WGCtrl as wireguardController
    participant WGLib as wireguard.ts
    participant RouterDB as routerDatabase.ts
    participant SupaDB as Supabase DB
    participant MikroTik as راوتر MikroTik

    Owner->>App: إدخال بيانات الراوتر\n(ID, Name, User, Pass, Timezone)
    App->>API: POST /api/routers/generate-script\nAuthorization: Bearer <JWT>
    API->>AuthMW: التحقق من الـ JWT
    AuthMW->>SupaDB: getUserFromToken(token)
    SupaDB-->>AuthMW: بيانات المستخدم
    AuthMW->>SupaDB: checkUserApprovalWithCache(email)
    SupaDB-->>AuthMW: {isApproved, isExpired}
    AuthMW-->>API: next() ✅

    API->>WGCtrl: generateProvisioningScript(req)
    WGCtrl->>SupaDB: getUserMaxRouters(email)
    SupaDB-->>WGCtrl: maxRouters = N
    WGCtrl->>WGCtrl: countRoutersForOwner(email)\nالتحقق من حصة الراوترات

    alt تجاوز الحصة
        WGCtrl-->>API: 403 خطة الاشتراك لا تدعم راوتر إضافي
        API-->>App: Error Response
    end

    WGCtrl->>RouterDB: findRouter(id) - فحص إن كان موجوداً مسبقاً
    RouterDB-->>WGCtrl: existingRouter | null

    WGCtrl->>WGLib: calculateNextSubnetIndex(allRouters)
    WGLib-->>WGCtrl: vpnIp = "10.8.x.y"

    WGCtrl->>WGCtrl: crypto.generateKeyPairSync('x25519')\nتوليد زوج مفاتيح WireGuard للراوتر
    WGCtrl->>WGLib: getServerKeys() - مفاتيح الخادم
    WGLib-->>WGCtrl: { publicKey: serverPubKey }

    WGCtrl->>WGCtrl: بناء سكريبت RouterOS\nيتضمن: WG interface + Peer + IP + Admin User + Firewall + NTP

    WGCtrl->>RouterDB: upsertRouter(routerData) - تحديث الذاكرة
    WGCtrl->>SupaDB: saveRouter(id, routerData) - حفظ في Supabase
    SupaDB-->>WGCtrl: ✅ تم الحفظ

    WGCtrl--)WGLib: ensureRemoteTunnels([routerData])\n(غير متزامن - background)

    WGLib->>WGLib: ensureServerInterface() - إنشاء/التحقق من wg-api
    WGLib->>WGLib: addPeer(router)\nwg set wg-api peer <MK_PUB_KEY>\n  allowed-ips 10.8.x.y/32\n  persistent-keepalive 25

    WGCtrl-->>API: { success, script, router }
    API-->>App: الكود المصدري (RouterOS Script)

    Owner->>MikroTik: تنفيذ السكريبت يدوياً على الراوتر
    MikroTik->>MikroTik: إنشاء واجهة wg-api\nإضافة peer (الخادم)
    MikroTik--)API: UDP :13231 - بدء WireGuard Handshake\n(persistent-keepalive كل 25 ثانية)
    API-->>MikroTik: ✅ النفق المشفر مفعّل

    Note over API,MikroTik: الآن يمكن للخادم الوصول لـ MikroTik REST API\nعبر http://10.8.x.y/rest/
```

---

### 2.3 مخطط التتابع 2 — توليد بطاقات الهوتسبوت (Vouchers)

```mermaid
sequenceDiagram
    actor Owner as مالك الشبكة
    participant App as لوحة التحكم
    participant API as Express API
    participant VoucherCtrl as voucherController
    participant MikroAPI as mikrotikApi.ts
    participant RouterDB as routerDatabase.ts
    participant MikroTik as MikroTik REST API
    participant SupaDB as Supabase DB
    participant Cache as cache.ts

    Owner->>App: تحديد: عدد البطاقات، الملف، التعليق
    App->>API: POST /api/routers/:id/vouchers/create\n{ count, length, profile, comment }

    API->>API: التحقق من الـ JWT + routerOwnershipMiddleware
    RouterDB->>RouterDB: findRouter(id) → التحقق من الملكية

    API->>VoucherCtrl: createVouchers(req)
    VoucherCtrl->>VoucherCtrl: validateCreateInput(body)\nالتحقق من صحة المدخلات

    VoucherCtrl->>Cache: cache.get("users:{id}") - فحص الذاكرة المؤقتة
    alt الـ cache فارغ
        VoucherCtrl->>MikroAPI: internalRouterFetch\nGET /ip/hotspot/user (جلب الأسماء الموجودة)
        MikroAPI->>RouterDB: findRouter(req.params.id) - جلب إعدادات الراوتر
        RouterDB-->>MikroAPI: { host: "10.8.x.y", user, password }
        MikroAPI->>MikroTik: HTTP GET http://10.8.x.y/rest/ip/hotspot/user\nAuthorization: Basic base64(user:pass)
        MikroTik-->>MikroAPI: قائمة المستخدمين الموجودة
        MikroAPI-->>VoucherCtrl: existingPins[]
    end

    VoucherCtrl->>VoucherCtrl: توليد PINs عشوائية فريدة\n(تجنب التكرار مع الموجودة)

    VoucherCtrl->>VoucherCtrl: إنشاء batchId وbatchComment\n"BATCH:b_xxx | DATE:ISO_TIMESTAMP"

    alt عدد البطاقات > 80 (Async Mode)
        VoucherCtrl->>API: إرجاع { jobId } فوراً
        VoucherCtrl--)VoucherCtrl: تشغيل background job

        loop لكل مجموعة chunk (100 بطاقة)
            VoucherCtrl->>MikroAPI: internalRouterFetch\nPOST /system/script/add\n{ name: "tmp_vxs_...", source: RouterOS_Script }
            MikroAPI->>MikroTik: HTTP POST /rest/system/script/add
            MikroTik-->>MikroAPI: { ".id": scriptId }
            MikroAPI-->>VoucherCtrl: scriptId

            VoucherCtrl->>MikroAPI: internalRouterFetch\nPOST /system/script/run { number: scriptName }
            MikroAPI->>MikroTik: HTTP POST /rest/system/script/run
            MikroTik->>MikroTik: تنفيذ السكريبت\n(إنشاء hotspot users دفعةً واحدة)
            MikroTik-->>MikroAPI: ✅

            VoucherCtrl->>MikroAPI: DELETE /system/script/:id (تنظيف)
            VoucherCtrl->>VoucherCtrl: تحديث نسبة التقدم في activeJobs[jobId]
        end

        VoucherCtrl->>SupaDB: logRecord(routerId, 'CREATE_VOUCHERS', email, details)
        VoucherCtrl->>Cache: clearRouterCache(routerId)
    end

    Owner->>API: GET /api/routers/:id/vouchers/jobs/:jobId
    API-->>Owner: { status: "completed", progress: 100 }
```

---

### 2.4 مخطط التتابع 3 — دورة الرصد الدوري (Status Poller)

```mermaid
sequenceDiagram
    participant Server as server.ts (Startup)
    participant StatusPoller as statusPoller.ts
    participant RouterDB as routerDatabase.ts
    participant RouterStatus as routerStatus.ts
    participant MikroAPI as mikrotikApi.ts
    participant MikroTik as MikroTik REST API
    participant HistoryDB as historyDatabase.ts
    participant Cache as cache.ts

    Server->>RouterDB: loadRoutersFromSupabase()
    RouterDB-->>Server: ✅ Routers Cached

    Server->>StatusPoller: startStatusPoller()
    Note over StatusPoller: الـ poller مُعطَّل حالياً\n(no-op - disabled per config)
    Note over StatusPoller: pollAllRouters() متاح للاستدعاء اليدوي

    Note over Server: عند استدعاء pollAllRouters():
    StatusPoller->>RouterDB: getAllRouters()
    RouterDB-->>StatusPoller: routers[] (من in-memory cache)

    loop لكل راوتر بالتوازي (Promise.all)
        StatusPoller->>RouterStatus: checkRouterStatus(router)

        RouterStatus->>RouterStatus: التحقق من صحة IP\n(isValidIp)

        par الاستعلامات المتوازية الأساسية
            RouterStatus->>MikroTik: GET /rest/system/identity (timeout: 3s)
            RouterStatus->>MikroTik: GET /rest/system/resource (timeout: 3s)
            RouterStatus->>MikroTik: GET /rest/ip/hotspot/active (timeout: 3s)
            RouterStatus->>MikroTik: GET /rest/system/clock (timeout: 3s)
        end

        par الاستعلامات الثانوية
            RouterStatus->>MikroTik: GET /rest/system/health (timeout: 2s)
            RouterStatus->>MikroTik: GET /rest/interface/wireless (timeout: 2s)
            RouterStatus->>MikroTik: GET /rest/interface/wifi (timeout: 2s)
        end

        MikroTik-->>RouterStatus: بيانات الهوية، الموارد، الجلسات النشطة، الساعة

        RouterStatus->>RouterStatus: بناء كائن الحالة:\n{ cpuLoad, totalMemory, freeMemory,\n  activeUsers, uptime, wifiName,\n  temperature, timezone }

        RouterStatus->>Cache: cache.set("status:{id}", payload, 60s)
        RouterStatus-->>StatusPoller: { cpuLoad, freeMemory, activeUsers, online, ... }

        StatusPoller->>StatusPoller: formatUptime(details.uptime)\nextractTemperature(details.health)

        StatusPoller->>HistoryDB: saveRouterStatusHistory(telemetry)
        Note over HistoryDB: حالياً: no-op (disabled)\nكانت تحفظ في SQLite

        alt فشل الاتصال بالراوتر
            StatusPoller->>HistoryDB: saveRouterStatusHistory({ online: false, ... })
        end
    end

    StatusPoller->>HistoryDB: pruneOldStatusHistory(7 days)
    StatusPoller->>StatusPoller: ✅ انتهاء دورة المسح

    Note over StatusPoller: دورة المسح الدوري للإيرادات:\nrevenuePoller.ts يعمل بشكل مستقل
```

---

## 3. جداول واجهات برمجة التطبيقات API

### 3.1 مسارات المصادقة والمستخدمين (`/api/users`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `GET` | `/api/users/plans` | `users.ts` inline | عرض جميع خطط الاشتراك المتاحة |
| `POST` | `/api/users/register` | `users.ts` inline | تسجيل مستخدم جديد عند أول دخول (Auto-register) |
| `POST` | `/api/users/set-password-flag` | `users.ts` inline | تحديث علامة `has_password = true` |
| `GET` | `/api/users/subscription-history` | `users.ts` inline | عرض سجل اشتراكات المستخدم المصادَق عليه |

---

### 3.2 مسارات الراوترات (`/api/routers`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `GET` | `/api/routers` | `getAllRoutersStatus` | جلب حالة وقياسات جميع الراوترات المملوكة للمستخدم |
| `GET` | `/api/routers/profiles` | `getCloudManagedProfiles` | جلب ملفات الإعداد السحابية لجميع الراوترات |
| `GET` | `/api/routers/:id/status` | `getSingleRouterStatus` | جلب حالة وقياسات راوتر واحد بعينه |
| `GET` | `/api/routers/:id/history` | `getRouterHistory` | جلب سجل التاريخي لحالة الراوتر (للرسوم البيانية) |
| `PUT` | `/api/routers/:id` | `updateRouterProfile` | تعديل إعدادات ملف الراوتر في Supabase |
| `DELETE` | `/api/routers/:id` | `deleteRouterProfile` | حذف ملف الراوتر من Supabase وإزالة نفق WireGuard |
| `GET` | `/api/routers/:id/revenue` | `getRevenue` | جلب سجل الإيرادات لراوتر محدد (يدعم `?from=&profile=`) |
| `GET` | `/api/routers/:id/revenue-stats` | `getRevenueStats` | جلب إحصاءات الإيرادات المجمّعة (يومي/أسبوعي/شهري) |

---

### 3.3 مسارات Provisioning الراوتر (`/api/routers/:id/provision`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `POST` | `/api/routers/:id/provision/hotspot-server` | `provisionHotspotServer` | إعداد خادم Hotspot تلقائياً على الراوتر |
| `POST` | `/api/routers/:id/provision/wifi-ssid` | `provisionWifiSSID` | ضبط اسم وإعدادات شبكة Wi-Fi |
| `POST` | `/api/routers/:id/provision/hotspot-files` | `provisionHotspotFiles` | رفع ملفات قالب بوابة الهوتسبوت (async job) |
| `GET` | `/api/routers/:id/provision/hotspot-files/status/:jobId` | `getHotspotUploadJobStatus` | متابعة حالة job رفع ملفات البوابة |
| `POST` | `/api/routers/:id/provision/timezone` | `provisionTimezone` | ضبط المنطقة الزمنية وNTP على الراوتر |

---

### 3.4 مسارات WireGuard (`/api/routers`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `POST` | `/api/routers/generate-script` | `generateProvisioningScript` | توليد سكريبت RouterOS لربط الراوتر بنفق WireGuard وتسجيله في Supabase |

---

### 3.5 مسارات الهوتسبوت — إدارة الجلسات والـ IP Bindings (`/api/routers/:id`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `POST` | `/api/routers/:id/sessions/active/remove` | `removeActiveSession` | قطع جلسة مستخدم هوتسبوت نشط |
| `GET` | `/api/routers/:id/ip-bindings` | `getIpBindings` | عرض قائمة ربط عناوين IP (IP Bindings) |
| `POST` | `/api/routers/:id/ip-bindings/add` | `addIpBinding` | إضافة ربط IP جديد (تجاوز الهوتسبوت لجهاز) |
| `POST` | `/api/routers/:id/ip-bindings/remove` | `removeIpBinding` | حذف ربط IP |
| `GET` | `/api/routers/:id/my-client-info` | `getMyClientInfo` | جلب MAC وIP للمتصفح الحالي (من بيانات الراوتر) |

---

### 3.6 مسارات ملفات مستخدمي الهوتسبوت — Profiles (`/api/routers/:id/profiles`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `GET` | `/api/routers/:id/profiles` | `getProfiles` | جلب جميع ملفات هوتسبوت المستخدمين من الراوتر |
| `POST` | `/api/routers/:id/profiles/add` | `addProfile` | إضافة ملف هوتسبوت جديد مع سكريبتات انتهاء الصلاحية |
| `POST` | `/api/routers/:id/profiles/remove` | `removeProfile` | حذف ملف هوتسبوت |
| `POST` | `/api/routers/:id/profiles/set` | `renameProfile` | إعادة تسمية ملف هوتسبوت |
| `POST` | `/api/routers/:id/profiles/sync-all` | `syncAllProfilesScripts` | تحديث سكريبتات on-login لجميع الملفات على راوتر واحد |
| `POST` | `/api/routers/sync-all-profiles` | `syncAllRoutersProfiles` | تحديث سكريبتات on-login على **جميع** الراوترات |

---

### 3.7 مسارات بطاقات الهوتسبوت — Vouchers (`/api/routers/:id/vouchers`)

| HTTP Method | المسار (Endpoint) | دالة Controller | الغرض الوظيفي |
|---|---|---|---|
| `POST` | `/api/routers/:id/vouchers/create` | `createVouchers` | توليد دفعة من بطاقات الهوتسبوت وحقنها في الراوتر |
| `POST` | `/api/routers/:id/vouchers/delete` | `deleteVouchers` | حذف دفعة من البطاقات |
| `POST` | `/api/routers/:id/vouchers/enable` | `enableVouchers` | إعادة تفعيل بطاقات منتهية الصلاحية |
| `GET` | `/api/routers/:id/vouchers/jobs/:jobId` | `getJobStatus` | متابعة حالة job خلفي لإنشاء/حذف البطاقات |
| `GET` | `/api/routers/:id/vouchers/records` | `getRecords` | جلب سجل عمليات التدقيق (Audit Records) للراوتر |
| `GET` | `/api/routers/:id/vouchers/batches` | `getVoucherBatches` | ملخص مجموعات البطاقات (عدد فقط) |
| `GET` | `/api/routers/:id/vouchers/batches/detail` | `getVoucherBatchDetail` | تفاصيل مجموعة + عينات (أقصى 20 لكل فئة) |
| `GET` | `/api/routers/:id/vouchers/batches/detail/codes` | `getVoucherCodes` | جلب جميع أكواد البطاقات في مجموعة (للطباعة/التصدير) |
| `GET` | `/api/routers/:id/vouchers/batches/detail/all` | `getAllVouchersByStatus` | جلب جميع بطاقات فئة محددة (unused/active/expired) |
| `GET` | `/api/routers/:id/vouchers/search` | `searchVouchers` | البحث عن بطاقة بالاسم (partial match) |
| `GET` | `/api/routers/:id/network-clients` | `getNetworkClients` | جلب قائمة موحدة لعملاء الشبكة (leases + hosts + active users) |

---

### 3.8 مسارات الإدارة — Admin API (`/api/admin`)

> **التوثيق الأمني:** جميع هذه المسارات محمية بـ `adminAuthMiddleware` ومستقلة عن نظام JWT الخاص بالمستخدمين. تتطلب ترويسة `x-admin-key` مطابِقة للمتغير البيئي `ADMIN_SECRET_KEY`.

| HTTP Method | المسار (Endpoint) | الغرض الوظيفي |
|---|---|---|
| `POST` | `/api/admin/login` | التحقق من بيانات المسؤول |
| `GET` | `/api/admin/stats` | إحصاءات النظام الشاملة |
| `GET` | `/api/admin/users` | قائمة جميع المستخدمين مع البيانات المحسّنة |
| `GET` | `/api/admin/users/:email` | تفاصيل مستخدم واحد |
| `PATCH` | `/api/admin/users/:email` | تعديل بيانات مستخدم (approved, quota, expires_at) |
| `POST` | `/api/admin/users/:email/approve` | قبول/حجب حساب مستخدم |
| `POST` | `/api/admin/users/:email/topup` | إضافة أيام للاشتراك |
| `POST` | `/api/admin/users/:email/apply-plan` | تطبيق خطة اشتراك كاملة على المستخدم |
| `DELETE` | `/api/admin/users/:email` | حذف مستخدم نهائياً |
| `GET` | `/api/admin/routers` | قائمة جميع الراوترات في النظام |
| `GET` | `/api/admin/plans` | قائمة خطط الاشتراك |
| `PUT` | `/api/admin/plans/:planKey` | تعديل إعدادات خطة اشتراك |
| `GET` | `/api/admin/subscription-history` | السجل الكامل لجميع الاشتراكات |
| `GET` | `/api/admin/diagnostics` | تشخيص حالة WireGuard وping الراوترات |
| `POST` | `/api/admin/revenue/poll` | تشغيل دورة حساب الإيرادات يدوياً |

---

## 4. بنية البيانات والنماذج

### 4.1 الواجهات البرمجية TypeScript الأساسية

#### 4.1.1 نموذج الراوتر `Router Interface`

```typescript
// من types/index.ts
export interface Router {
    id: string;           // معرف فريد للراوتر (يدخله المستخدم)
    name: string;         // اسم الراوتر للعرض
    host: string;         // عنوان IP الوصول (VPN IP عادةً: 10.8.x.y)
    port: number;         // منفذ RouterOS API (8728 افتراضي)
    user: string;         // اسم مستخدم RouterOS
    password: string;     // كلمة مرور RouterOS

    // ── إعدادات WireGuard VPN ──
    vpnIp?: string;                // عنوان IP في شبكة VPN (10.8.x.y)
    wgClientPrivateKey?: string;   // المفتاح الخاص للعميل (الراوتر)
    wgServerPublicKey?: string;    // المفتاح العام للعميل (يُخزَّن في الخادم)
    wgEndpointHost?: string;       // عنوان IP الحقيقي الخارجي للراوتر
    wgEndpointPort?: number;       // منفذ WireGuard على الراوتر
    wgClientIp?: string;           // عنوان IP شبكة VPN للعميل
    wgServerListenPort?: number;   // منفذ استماع WireGuard على الخادم

    // ── إعدادات الهوتسبوت والواجهة ──
    model?: string;                  // طراز الجهاز
    wifiName?: string;               // اسم شبكة Wi-Fi الحالية
    useCustomHotspotName?: boolean;  // استخدام اسم هوتسبوت مخصص
    hotspotWifiName?: string;        // اسم الهوتسبوت المخصص
    useCustomPrintLabel?: boolean;   // استخدام طابع طباعة مخصص
    cardPrintLabel?: string;         // نص طابع الطباعة
    timezone?: string;               // المنطقة الزمنية للراوتر

    // ── إعدادات الملكية ──
    owner: string;      // البريد الإلكتروني للمالك الأساسي
    owners: string[];   // قائمة المالكين المشتركين

    // ── بيانات وصفية ──
    created_at?: string | null;
    last_seen?: string | null;
    is_connected?: boolean;
    free_trial_used?: boolean;
    _rawIp?: string;    // عنوان IP الأصلي قبل التحويل لـ VPN IP
}
```

#### 4.1.2 نموذج المستخدم `User Interface`

```typescript
// من types/index.ts
export interface User {
    id?: string;
    email: string;           // البريد الإلكتروني (معرف المستخدم الأساسي)
    name?: string;           // الاسم الكامل
    uid?: string | null;     // Supabase Auth UID
    approved: boolean;       // هل الحساب مقبول من المسؤول؟
    quota?: string;          // نوع الخطة: 'free' | 'basic' | 'pro' | 'max'
    max_routers?: number;    // أقصى عدد راوترات مسموح
    expires_at?: string | null; // تاريخ انتهاء الاشتراك
    has_password?: boolean;  // هل ضبط المستخدم كلمة مرور؟
    created_at?: string;
    user_metadata?: any;     // بيانات إضافية من Supabase Auth
}
```

#### 4.1.3 نموذج سجل الإيرادات `RevenueRow Interface`

```typescript
// من lib/revenueDatabase.ts
export interface RevenueRow {
    id: string;              // معرف السجل (Voucher name + router_id hash)
    router_id: string;       // معرف الراوتر المرتبط
    router_name: string;     // اسم الراوتر للعرض
    voucher_name: string;    // اسم/كود البطاقة
    profile: string;         // ملف المستخدم المرتبط بالبطاقة
    revenue: number;         // قيمة الإيراد بالعملة المحلية
    login_at: string | null; // وقت أول استخدام للبطاقة
    expires_at: string | null; // وقت انتهاء صلاحية البطاقة
    limit_bytes: number;     // حد البيانات بالبايت (0 = بلا حد)
    recorded_at: string;     // وقت تسجيل السجل
}
```

#### 4.1.4 نموذج خطة الاشتراك `PlanConfig Interface`

```typescript
// من types/index.ts
export interface PlanConfig {
    id: string;        // معرف الخطة: 'free' | 'basic' | 'pro' | 'max'
    name: string;      // الاسم بالإنجليزية
    nameAr: string;    // الاسم بالعربية
    priceSdg: number;  // السعر بالجنيه السوداني
    priceUsd: number;  // السعر بالدولار
    maxRouters: number; // أقصى عدد راوترات
    days: number;      // عدد أيام الاشتراك
    description: string; // وصف الخطة
}
```

#### 4.1.5 نموذج القياس والحالة (Telemetry)

```typescript
// مستخلص من lib/routerStatus.ts و lib/statusPoller.ts
interface RouterTelemetry {
    routerId: string;
    cpuLoad: number | null;      // نسبة تحميل المعالج (%)
    totalMemory: number | null;  // إجمالي الذاكرة (bytes)
    freeMemory: number | null;   // الذاكرة الحرة (bytes)
    activeUsers: number;         // المستخدمون النشطون حالياً
    temperature: number | null;  // درجة حرارة الجهاز (°C)
    online: boolean;             // هل الراوتر متصل؟
    uptimeDisplay: string;       // وقت التشغيل (مُنسَّق: "3d 5h 12m")
}
```

#### 4.1.6 نموذج Voucher/Hotspot User

```typescript
// مستخلص من voucherController.ts
interface VoucherSummary {
    ".id": string;            // المعرف الداخلي في RouterOS
    name: string;             // كود البطاقة (PIN)
    profile: string;          // ملف الهوتسبوت المرتبط
    comment: string;          // التعليق (يحمل metadata: BATCH، DATE)
    "limit-bytes-total"?: string; // حد البيانات الإجمالي
    remainingSeconds: number | null; // الوقت المتبقي بالثواني
    remainingBytes: number | null;   // البيانات المتبقية بالبايت
    limitBytesTotal: number;  // حد البيانات الكلي بالبايت
    timeLeftText: string;     // نص الوقت المتبقي ("2h 30m remain")
    status: 'unused' | 'active' | 'expired';
    inUse: boolean;           // هل البطاقة مستخدمة حالياً؟
    isExpired: boolean;       // هل انتهت الصلاحية؟
    deviceName: string;       // اسم الجهاز المتصل
    ipAddress: string | null; // عنوان IP الجهاز
    uptime: string | null;    // مدة الجلسة الحالية
    bytesIn: string | null;   // البيانات الواردة
    bytesOut: string | null;  // البيانات الصادرة
}
```

---

### 4.2 مخطط علاقات الكيانات (ERD — Supabase PostgreSQL)

```mermaid
erDiagram
    USERS {
        uuid id PK
        text email UK
        text uid UK "Supabase Auth UID"
        text name
        boolean approved "false افتراضياً"
        text quota "free|basic|pro|max"
        integer max_routers "1 افتراضياً"
        timestamp expires_at
        boolean has_password
        timestamp created_at
        timestamp last_sign_in_at
    }

    ROUTERS {
        text id PK "معرف مخصص من المستخدم"
        text name
        text ip "عنوان IP الخام"
        text vpn_ip UK "10.8.x.y - عنوان VPN"
        text router_user "admin افتراضياً"
        text router_pass
        text model
        text wg_client_private_key "مفتاح WireGuard الخاص"
        text wg_server_public_key "المفتاح العام للراوتر"
        text wg_endpoint_host "IP الخارجي الحقيقي"
        integer wg_endpoint_port
        text wg_client_ip "10.8.0.1/16"
        integer wg_server_listen_port
        text owner FK "email المالك"
        text[] owners "قائمة المالكين المشتركين"
        text wifi_name
        text timezone
        boolean use_custom_hotspot_name
        text hotspot_wifi_name
        boolean use_custom_print_label
        text card_print_label
        timestamp created_at
        timestamp last_seen
        boolean is_connected
        boolean free_trial_used
    }

    RECORDS {
        uuid id PK
        text router_id FK
        text action_type "CREATE_VOUCHERS|DELETE_VOUCHERS|..."
        text operator_email FK
        jsonb details
        timestamp created_at
    }

    SUBSCRIPTION_HISTORY {
        uuid id PK
        text user_email FK
        text action "Applied Pro Plan | Account Banned | ..."
        jsonb details "plan, max_routers, days_added, expires_at"
        timestamp created_at
    }

    USERS ||--o{ ROUTERS : "owns (owner/owners)"
    USERS ||--o{ RECORDS : "performs"
    USERS ||--o{ SUBSCRIPTION_HISTORY : "has history"
    ROUTERS ||--o{ RECORDS : "has audit log"
```

---

### 4.3 مخطط قاعدة البيانات المحلية SQLite

```mermaid
erDiagram
    REVENUE {
        text id PK "Voucher_ID hash"
        text router_id "FK → routers.id"
        text router_name
        text voucher_name "كود البطاقة/PIN"
        text profile "ملف المستخدم"
        real revenue "قيمة الإيراد"
        text login_at "وقت الاستخدام الأول"
        text expires_at "وقت انتهاء الصلاحية"
        integer limit_bytes "حد البيانات بالبايت"
        text recorded_at "وقت التسجيل"
    }
```

> **ملاحظة:** قاعدة بيانات `router_status_history` (SQLite) مُعطَّلة حالياً بـ no-op كما في `lib/historyDatabase.ts` لتحسين أداء الخادم. بنيتها موثقة في تحليل المشكلة `status_poller_analysis.md`.

---

### 4.4 مخطط نظام التخزين المؤقت (In-Memory Cache)

```mermaid
flowchart LR
    subgraph CacheKeys["مفاتيح التخزين المؤقت"]
        K1["'routers:all'\n← قائمة جميع الراوترات"]
        K2["'status:{routerId}'\n← حالة راوتر (TTL: 60s online / 10s offline)"]
        K3["'profiles:{routerId}'\n← ملفات الهوتسبوت"]
        K4["'users:{routerId}'\n← مستخدمو الهوتسبوت"]
    end

    subgraph Sources["مصادر البيانات"]
        Supabase["Supabase PostgreSQL"]
        MikroTik["MikroTik REST API"]
    end

    Supabase -->|"loadRoutersFromSupabase()"| K1
    Supabase -->|"watchSupabaseRouters() - Real-time"| K1
    MikroTik -->|"checkRouterStatus()"| K2
    MikroTik -->|"getProfiles()"| K3
    MikroTik -->|"createVouchers()"| K4
```

---

## 5. نماذج الكود الجوهري

### 5.1 دالة الاتصال والتحدث مع الراوتر (`lib/mikrotikApi.ts`)

هذه الدالة هي الجسر الوحيد بين الخادم وأجهزة MikroTik RouterOS عبر **REST API المدمج** في RouterOS (المتاح على المنفذ 80). يتم الوصول إليها حصرياً عبر **نفق WireGuard** لأن عنوان `host` للراوتر هو دائماً عنوان VPN الافتراضي (`10.8.x.y`).

```typescript
// lib/mikrotikApi.ts — دالة الجلب الداخلي من MikroTik REST API

/**
 * التحقق من أن النص يمثل عنوان IP صحيحاً.
 * يمنع حقن URL/Host عند بناء روابط الـ fetch.
 */
function isValidIp(host: string): boolean {
    return /^[0-9a-fA-F.:]+$/.test(host) && host.length <= 45;
}

export const internalRouterFetch = async (
    req: any,
    path: string,           // مسار RouterOS REST: مثلاً '/ip/hotspot/user'
    method: string = 'GET',
    body: any = null,
    routerConfigOverride: Router | null = null, // استخدام إعدادات راوتر بديل
    timeoutMs: number = 10000,  // مهلة الطلب بالميلي ثانية
    retries: number = 1         // عدد المحاولات عند الفشل
): Promise<any[]> => {

    // 1. جلب إعدادات الراوتر من الـ cache أو من المعامل البديل
    const routerConfig: Router | undefined =
        routerConfigOverride || findRouter(req.params.id);
    if (!routerConfig) throw new Error('Router configuration not found');

    // 2. التحقق الأمني من عنوان IP (منع Command Injection)
    const host = routerConfig.host;
    if (!isValidIp(host)) {
        throw new Error(`Invalid router host IP address: ${host.substring(0, 20)}`);
    }

    // 3. بناء رأس المصادقة (Basic Auth: user:password → Base64)
    const auth = 'Basic ' + Buffer.from(
        `${routerConfig.user}:${routerConfig.password || ''}`
    ).toString('base64');

    // 4. تحديد نقطة الاتصال عبر نفق VPN
    const baseUrl = `http://${host}/rest`;  // host = 10.8.x.y (VPN IP)

    const options: RequestInit = {
        method,
        headers: { 'Authorization': auth, 'Content-Type': 'application/json' }
    };
    if (body) options.body = JSON.stringify(body);

    // 5. تنفيذ الطلب مع إعادة المحاولة والمهلة الزمنية
    let lastError: any = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const fetchRes = await fetch(
                `${baseUrl}${path}`,
                { ...options, signal: controller.signal }
            );
            clearTimeout(timeoutId);

            if (!fetchRes.ok) {
                const txt = await fetchRes.text();
                throw new Error(`Router returned ${fetchRes.status}: ${txt}`);
            }

            const data: any = await fetchRes.json().catch(() => ({}));

            // RouterOS يُعيد object أو array — نوحّد الاستجابة كـ array دائماً
            if (data && !Array.isArray(data) && Object.keys(data).length > 0 && !data.error) {
                return [data];
            }
            return Array.isArray(data) ? data : [];

        } catch (err: any) {
            clearTimeout(timeoutId);
            lastError = err;
            if (attempt < retries) {
                // انتظار 300ms قبل إعادة المحاولة
                await new Promise(resolve => setTimeout(resolve, 300));
            }
        }
    }

    throw lastError || new Error('Router fetch failed');
};
```

**نقاط التصميم الجوهرية في هذه الدالة:**

| الميزة | الوصف |
|---|---|
| **IP Validation** | يمنع حقن URL عبر `isValidIp()` |
| **Basic Auth** | تشفير `user:pass` بـ Base64 في كل طلب |
| **AbortController** | إلغاء الطلب تلقائياً عند تجاوز المهلة |
| **إعادة المحاولة** | محاولة واحدة إضافية عند الفشل مع تأخير 300ms |
| **توحيد الاستجابة** | دائماً يُعيد `Array` بغض النظر عن نوع استجابة RouterOS |

---

### 5.2 منطق إنشاء وإدارة أقران النفق (`lib/wireguard.ts`)

```typescript
// lib/wireguard.ts — إدارة الأقران والواجهة

const IFACE = 'wg-api';          // اسم واجهة WireGuard على الخادم
const LISTEN_PORT = 13231;        // منفذ UDP للاستماع
const SUDO = (process as any).getuid &&
             (process as any).getuid() === 0 ? '' : 'sudo -n ';

/**
 * التأكد من وجود واجهة wg-api وتهيئتها إن لم تكن موجودة.
 * يُنشئ الواجهة، يعيّن المفتاح الخاص، ويضع عنوان IP 10.8.0.1/16.
 */
export function ensureServerInterface(): void {
    let exists = false;
    try {
        const linkInfo = execSync(`ip link show dev ${IFACE} 2>/dev/null`,
                                  { timeout: 3000 }).toString();
        if (linkInfo.includes('state UP') || linkInfo.includes('state UNKNOWN')) {
            exists = true;
        }
    } catch (_) {}

    if (!exists) {
        // إنشاء الواجهة الجديدة
        execSync(`${SUDO}ip link add dev ${IFACE} type wireguard`, { timeout: 3000 });
        // تعيين المفتاح الخاص ومنفذ الاستماع
        execSync(`${SUDO}wg set ${IFACE} private-key ${PRIVATE_KEY_PATH} listen-port ${LISTEN_PORT}`,
                 { timeout: 3000 });
        // تعيين عنوان IP للشبكة الافتراضية
        execSync(`${SUDO}ip address add 10.8.0.1/16 dev ${IFACE}`, { timeout: 3000 });
        // ضبط MTU و رفع الواجهة
        execSync(`${SUDO}ip link set mtu 1420 dev ${IFACE}`, { timeout: 3000 });
        execSync(`${SUDO}ip link set up dev ${IFACE}`, { timeout: 3000 });
    }
}

/**
 * إضافة أو تحديث قرين (peer) في واجهة WireGuard.
 * يتحقق أولاً هل الـ peer موجود بنفس الإعدادات لتجنب التعديل غير الضروري.
 *
 * @param router - كائن الراوتر يحتوي على المفتاح العام وعنوان VPN
 * @param cachedPeersDump - مخرجات 'wg show dump' المخزنة مؤقتاً (اختياري)
 */
export function addPeer(router: Router, cachedPeersDump?: string): boolean {
    if (!router.wgServerPublicKey || !router.vpnIp) {
        console.warn('[WG] Skipping peer add — missing publicKey or vpnIp');
        return false;
    }

    try {
        // 1. جلب الأقران الحاليين لمقارنة الإعدادات
        let existingPeers = cachedPeersDump;
        if (existingPeers === undefined) {
            try {
                existingPeers = execSync(
                    `${SUDO}wg show ${IFACE} dump 2>/dev/null`,
                    { timeout: 3000 }
                ).toString();
            } catch (_) { existingPeers = ''; }
        }

        // 2. فحص إن كان الـ peer موجوداً بنفس allowed-ips
        const peerLine = existingPeers.split('\n')
            .find(line => line.startsWith(router.wgServerPublicKey! + '\t'));

        if (peerLine) {
            const parts = peerLine.split('\t');
            const currentAllowedIps = parts[3];
            if (currentAllowedIps === `${router.vpnIp}/32`) {
                // الـ peer مضبوط بشكل صحيح — لا حاجة لتعديل
                return true;
            }
        }

        // 3. إضافة/تحديث الـ peer مع persistent-keepalive=25
        execSync(
            `${SUDO}wg set ${IFACE} peer ${router.wgServerPublicKey} ` +
            `allowed-ips ${router.vpnIp}/32 ` +
            `persistent-keepalive 25`,
            { timeout: 3000 }
        );
        return true;

    } catch (err: any) {
        console.error(`[WG] FAILED to add peer:`, err.stderr?.toString() || err.message);
        return false;
    }
}

/**
 * حذف أقران غير نشطين من واجهة WireGuard.
 * يقارن الأقران الفعليين في الواجهة مع قائمة الراوترات النشطة،
 * ويحذف أي قرين لا يوجد له راوتر في قاعدة البيانات.
 */
export function pruneStaleTunnels(activeRouters: Router[]): void {
    try {
        const activeKeys = activeRouters
            .map(r => r.wgServerPublicKey)
            .filter((k): k is string => Boolean(k));

        const peers = execSync(
            `${SUDO}wg show ${IFACE} peers 2>/dev/null`,
            { timeout: 3000 }
        ).toString().trim();

        for (const peer of peers.split('\n').filter(Boolean)) {
            if (!activeKeys.includes(peer)) {
                // قرين غير موجود في DB → حذفه
                execSync(`${SUDO}wg set ${IFACE} peer ${peer} remove`,
                         { timeout: 3000 });
            }
        }
    } catch (_) { /* الواجهة غير موجودة بعد */ }
}
```

---

### 5.3 دالة الرصد الدوري (`lib/statusPoller.ts`)

```typescript
// lib/statusPoller.ts — دورة المسح الخلفي لحالة الراوترات

/**
 * مسح دوري لجميع الراوترات وتسجيل قياساتها.
 * تُستدعى هذه الدالة كل دورة مجدولة (كانت كل 2 دقيقة عبر setInterval).
 *
 * خطوات المسح:
 * 1. جلب قائمة جميع الراوترات من الـ cache
 * 2. لكل راوتر بالتوازي (Promise.all): سحب الحالة وحفظها
 * 3. حذف سجلات أقدم من 7 أيام
 */
export async function pollAllRouters(): Promise<void> {
    console.log(`[StatusPoller] Starting 2-minute background status sweep...`);
    try {
        // 1. جلب قائمة الراوترات من الـ in-memory cache
        const routers = getAllRouters();
        if (!routers || routers.length === 0) {
            console.log(`[StatusPoller] No routers configured. Skipping poll.`);
            return;
        }

        // 2. سحب حالة جميع الراوترات بالتوازي
        await Promise.all(routers.map(async (router) => {
            try {
                // سحب القياسات من RouterOS REST API عبر WireGuard
                const details = await checkRouterStatus(router);
                const temperature = extractTemperature(details.health);
                const uptimeDisplay = formatUptime(details.uptime);

                // بناء كائن القياسات
                const telemetry = {
                    routerId: router.id,
                    cpuLoad: details.cpuLoad,          // نسبة تحميل المعالج %
                    totalMemory: details.totalMemory,  // إجمالي الذاكرة bytes
                    freeMemory: details.freeMemory,    // الذاكرة الحرة bytes
                    activeUsers: details.activeUsers,  // المستخدمون النشطون
                    temperature: temperature,          // الحرارة °C
                    online: details.online ?? (details.status === 'online'),
                    uptimeDisplay: uptimeDisplay       // "3d 5h 12m"
                };

                // حفظ القياسات (no-op حالياً - مُعطَّل)
                await saveRouterStatusHistory(telemetry);

            } catch (err: any) {
                console.error(`[StatusPoller] Error polling router ${router.id}:`, err.message);

                // حفظ سجل "offline" كـ fallback
                const fallbackTelemetry = {
                    routerId: router.id,
                    cpuLoad: null,
                    totalMemory: null,
                    freeMemory: null,
                    activeUsers: 0,
                    temperature: null,
                    online: false,
                    uptimeDisplay: 'Offline'
                };
                await saveRouterStatusHistory(fallbackTelemetry);
            }
        }));

        // 3. تنظيف السجلات القديمة (أقدم من 7 أيام)
        await pruneOldStatusHistory(7);
        console.log(`[StatusPoller] Finished background status sweep.`);

    } catch (err) {
        console.error(`[StatusPoller] Critical error during background sweep:`, err);
    }
}

/**
 * تشغيل الـ Status Poller الدوري.
 * ملاحظة: مُعطَّل حالياً في الإنتاج (no-op) لتحسين الأداء.
 * يمكن استدعاء pollAllRouters() يدوياً من لوحة الإدارة.
 */
export function startStatusPoller(): void {
    // معطَّل بشكل متعمد — يمكن إعادة تفعيله بـ:
    // setInterval(pollAllRouters, 2 * 60 * 1000);
    console.log(`⏹️ [StatusPoller] Status background poller disabled as per configuration.`);
}
```

**ملاحظة تقنية:** الـ Status Poller مُعطَّل في الإنتاج الحالي نظراً لـ [المشاكل المعمارية الستة](./status_poller_analysis.md) الموثقة، أبرزها: خطر تداخل الدورات (Race Condition)، وتعارض الكتابة في SQLite. يُستبدل حالياً بنموذج **Pull-on-Demand** حيث يُطلب الخادم القياسات فقط عند طلب لوحة التحكم، مع تخزين مؤقت لمدة 60 ثانية.

---

## ملاحق

### أ. ملف متغيرات البيئة (.env)

| المتغير | القيمة النموذجية | الغرض |
|---|---|---|
| `PORT` | `3000` | منفذ خادم Express |
| `SUPABASE_URL` | `https://xxx.supabase.co` | عنوان Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | `eyJhb...` | مفتاح صلاحيات Supabase (سري) |
| `ADMIN_EMAIL` | `admin@domain.com` | بريد المسؤول |
| `ADMIN_SECRET_KEY` | `xxxx` | كلمة سر لوحة الإدارة (سرية) |
| `ALLOWED_ORIGINS` | `https://app.mikman.net,...` | نطاقات CORS المسموح بها |
| `NODE_ENV` | `production` | بيئة التشغيل |

### ب. هيكل المشروع

```
Mk-server/
├── server.ts              # نقطة الدخول — Bootstrap وإعداد Express
├── package.json           # تبعيات المشروع
├── tsconfig.json          # إعدادات TypeScript
├── ecosystem.config.js    # إعدادات PM2
├── types/
│   └── index.ts           # جميع الواجهات البرمجية TypeScript
├── routes/                # تعريف مسارات API
│   ├── admin.ts           # مسارات الإدارة (محمية بـ x-admin-key)
│   ├── routers.ts         # مسارات الراوترات
│   ├── hotspot.ts         # مسارات الهوتسبوت والجلسات
│   ├── mikrotik.ts        # مسارات الـ Vouchers وعملاء الشبكة
│   ├── wireguard.ts       # مسار توليد سكريبت WireGuard
│   └── users.ts           # مسارات إدارة المستخدمين
├── controllers/           # منطق معالجة الطلبات
│   ├── routerController.ts    # إدارة الراوترات والـ Provisioning
│   ├── voucherController.ts   # إدارة بطاقات الهوتسبوت
│   ├── profileController.ts   # إدارة ملفات الهوتسبوت
│   ├── hotspotController.ts   # الجلسات النشطة وIP Bindings
│   ├── wireguardController.ts # توليد سكريبت WireGuard
│   └── revenueController.ts   # تقارير الإيرادات
├── lib/                   # المنطق الجوهري المشترك
│   ├── mikrotikApi.ts     # Wrapper للتواصل مع RouterOS REST
│   ├── wireguard.ts       # إدارة أقران وواجهة WireGuard
│   ├── routerDatabase.ts  # Cache + Supabase sync
│   ├── routerStatus.ts    # سحب قياسات الراوتر
│   ├── statusPoller.ts    # دورة المسح الدوري
│   ├── revenuePoller.ts   # دورة حساب الإيرادات
│   ├── revenueDatabase.ts # SQLite للإيرادات
│   ├── historyDatabase.ts # SQLite لتاريخ الحالة (no-op)
│   ├── supabase.ts        # Supabase Client + CRUD helpers
│   ├── cache.ts           # In-memory cache
│   ├── hotspotUtils.ts    # مساعدات تحليل Vouchers
│   ├── plans.ts           # تعريف خطط الاشتراك
│   └── utils.ts           # أدوات مساعدة عامة
├── middleware/
│   └── routerOwnership.ts # التحقق من ملكية الراوتر
├── data/
│   └── revenue.db         # قاعدة بيانات SQLite للإيرادات
└── wg_public.key          # المفتاح العام لـ WireGuard (للخادم)
```

---

> **إخلاء مسؤولية:** تم إخفاء جميع المفاتيح السرية وكلمات المرور والقيم الحساسة من هذا التوثيق. الكود المعروض مُستخلص من الكود المصدري الفعلي للمشروع مع تعديلات توضيحية بسيطة للأغراض الأكاديمية.

---

*آخر تحديث: 29 سبتمبر 2026 | الإصدار: 1.0.0*
