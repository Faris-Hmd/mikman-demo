(function () {
  var translations = {
    // Session & Device Limits
    "user already logged in":                    "الكرت مستخدم حالياً على جهاز آخر — قطع الاتصال من الجهاز الآخر أولاً",
    "already logged in":                         "الكرت مستخدم حالياً على جهاز آخر — قطع الاتصال من الجهاز الآخر أولاً",
    "already signed":                            "الكرت مستخدم حالياً — وصل للحد الأقصى للأجهزة",
    "already active":                            "الكرت مستخدم حالياً — لا يمكن تسجيل دخول جديد",
    "no more sessions are allowed":              "الكرت مستخدم حالياً — لا يمكن تسجيل دخول جديد",
    "user session limit":                        "الكرت مستخدم حالياً — الحد الأقصى للأجهزة وصل",
    "session limit reached":                     "تم الوصول إلى الحد الأقصى لعدد الاتصالات المسموح بها",
    "license-session-limit":                     "تم الوصول إلى الحد الأقصى لاتصالات الشبكة",
    "reached its limit":                         "وصل الكرت للحد الأقصى المسموح به من الأجهزة أو الوقت",
    "reached limit":                             "وصل للحد الأقصى المسموح به",
    "simultaneous":                              "الكرت مستخدم حالياً — لا يمكن فتح جلسات إضافية",

    // Authentication & Credentials
    "invalid username or password":              "رمز الاشتراك غير صحيح، يرجى المحاولة مرة أخرى",
    "invalid password":                          "كلمة المرور غير صحيحة",
    "invalid username":                          "رمز الاشتراك غير موجود",
    "invalid mac":                               "غير مسموح لهذا الجهاز بتسجيل الدخول",
    "wrong-mac-username":                        "عنوان MAC غير صحيح لهذا المستخدم",
    "this mac address is not yours":             "عنوان الجهاز لا يتطابق مع الحساب",
    "not allowed to log in":                     "غير مسموح لهذا الجهاز بتسجيل الدخول",

    // Traffic & Data Limits
    "has reached traffic limit":                 "رصيد البيانات في الكرت نفد — يرجى تجديد الاشتراك",
    "traffic-limit":                             "رصيد البيانات في الكرت نفد — يرجى تجديد الاشتراك",
    "exceeded the data limit":                   "رصيد البيانات في الكرت نفد — يرجى تجديد الاشتراك",

    // Time & Uptime Limits
    "has reached uptime limit":                  "انتهت مدة الكرت الزمنية — يرجى تجديد الاشتراك",
    "uptime-limit":                              "انتهت مدة الكرت الزمنية — يرجى تجديد الاشتراك",
    "exceeded the time limit":                   "انتهت مدة الكرت الزمنية — يرجى تجديد الاشتراك",
    "exceeded uptime limit":                     "انتهت مدة الاتصال المسموح بها",
    "uptime limit exceeded":                     "انتهت مدة الاتصال المسموح بها",
    "limit for this user exceeded":              "تجاوزت الحد المسموح به لهذا الكرت",

    // Account Status
    "account expired":                           "انتهت صلاحية الكرت — يرجى شراء كرت جديد",
    "user account expired":                      "انتهت صلاحية الكرت — يرجى شراء كرت جديد",
    "user disabled":                             "الكرت موقوف — تواصل مع الدعم",
    "user not found":                            "رمز الاشتراك غير موجود",
    "you are not logged in":                     "أنت لست مسجل الدخول",
    "not logged in":                             "أنت لست مسجل الدخول",
    "user profile limit reached":                "تم الوصول إلى الحد الأقصى للملف الشخصي",

    // Network / IP Pool / RADIUS
    "cannot assign ip address":                  "لا توجد عناوين IP متاحة — يرجى المحاولة لاحقاً",
    "ippool-empty":                              "لا توجد عناوين IP متاحة — يرجى المحاولة لاحقاً",
    "ip/mac binding violation":                  "خطأ في ربط عنوان الجهاز بالشبكة",
    "mac cookie login failed":                   "فشل تسجيل الدخول التلقائي، يرجى إعادة المحاولة",
    "radius server is not responding":           "خادم المصادقة لا يستجيب — يرجى المحاولة لاحقاً",
    "radius-timeout":                            "انتهت مهلة الاتصال بالخادم — يرجى المحاولة لاحقاً",
    "internal error":                            "خطأ داخلي في النظام — يرجى التواصل مع الدعم",
    "configuration error":                       "خطأ في الإعدادات — يرجى التواصل مع الدعم",
    "hotspot service is shutting down":          "الشبكة تتوقف مؤقتاً — يرجى المحاولة بعد قليل",

    // CHAP / JavaScript / Progress
    "web browser did not send challenge response": "تأكد من تفعيل JavaScript في المتصفح وأعد المحاولة",
    "chap-missing":                              "تأكد من تفعيل JavaScript في المتصفح وأعد المحاولة",
    "already authorizing":                       "طلب المصادقة جارٍ بالفعل — انتظر لحظة وأعد المحاولة",
    "auth-in-progress":                          "طلب المصادقة جارٍ بالفعل — انتظر لحظة وأعد المحاولة",
    "advertisement pending":                     "يجب مشاهدة الإعلان أولاً للمتابعة",

    // Fallback
    "error":                                     "حدث خطأ، يرجى المحاولة مرة أخرى"
  };

  function translateError(text) {
    if (!text) return text;
    var lower = text.trim().toLowerCase();
    for (var key in translations) {
      if (lower.indexOf(key) !== -1) {
        return translations[key];
      }
    }
    return text;
  }

  function runTranslation() {
    var nodes = document.querySelectorAll(".error-msg, .field-error, #field-error");
    nodes.forEach(function (el) {
      if (el && el.textContent && el.textContent.trim().length > 0) {
        el.textContent = translateError(el.textContent);
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", runTranslation);
  } else {
    runTranslation();
  }
})();
