import { ApiError } from './api.js';

const AR: Record<string, string> = {
  NETWORK: 'لا يوجد اتصال بالإنترنت',
  UPLOAD_FAILED: 'تعذّر رفع الصورة. جرّب صورة أخرى أو أعد المحاولة.',
  UNSUPPORTED_IMAGE: 'نوع الصورة غير مدعوم. اختر صورة JPG أو PNG.',
  FILE_TOO_LARGE: 'الصورة كبيرة جداً. التقط صورة جديدة أو اختر صورة أصغر.',
  UNSUPPORTED_MEDIA: 'تعذّر رفع الصورة بهذه الطريقة. أعد المحاولة.',
  VALIDATION_FAILED: 'البيانات المدخلة غير صحيحة',
  UNAUTHENTICATED: 'انتهت الجلسة، سجّل الدخول مرة أخرى',
  FORBIDDEN: 'غير مسموح بهذا الإجراء',
  BRANCH_INACTIVE: 'هذا الفرع موقوف. راجع الإدارة',
  OTHER_BRANCH: 'هذا يخص فرعاً آخر',
  NOT_FOUND: 'غير موجود',
  QR_MALFORMED: 'رمز QR غير صالح',
  QR_WRONG_ISSUER: 'هذا الرمز ليس من تطبيق هذه الاستراحة',
  QR_EXPIRED: 'انتهت صلاحية الرمز أو ساعة هاتف صاحبه مختلفة. سيظهر على هاتفه رمز جديد خلال ثوانٍ (أو يضغط «رمز جديد»)، امسحه مرة أخرى',
  QR_SIGNATURE_INVALID: 'رمز QR غير موثّق أو مزوّر',
  QR_REPLAYED: 'تم استخدام هذا الرمز من قبل، اطلب رمزاً جديداً',
  QR_PROOF_INVALID: 'إثبات الحضور غير صالح',
  DRIVER_NOT_ACTIVE: 'حساب السائق غير مفعّل أو موقوف',
  DEVICE_REVOKED: 'هذا الجهاز ملغى',
  COOLDOWN_ACTIVE: 'السائق حصل على مكافأة مؤخراً',
  COOLDOWN_CONFLICT: 'مكافأة مكررة خلال فترة الانتظار',
  LIMIT_EXCEEDED: 'تم الوصول للحد اليومي',
  CAP_EXCEEDED: 'تم تجاوز الحد المسموح',
  OFFLINE_CASH_OFF: 'البيع بالرصيد النقدي بدون إنترنت متوقف من الإدارة. بِع بالنقاط أو انتظر عودة الإنترنت',
  INSUFFICIENT_FUNDS: 'الرصيد غير كافٍ',
  ORDER_EXPIRED: 'انتهت مهلة تأكيد الطلب',
  ORDER_NOT_PENDING: 'الطلب لم يعد بانتظار التأكيد',
  ITEM_NOT_PRICED_IN_ASSET: 'هذا الصنف لا يُدفع بالنقاط',
  ITEM_UNAVAILABLE: 'الصنف غير متاح',
  PRICE_CHANGED: 'تغيّرت الأسعار. راجع الطلب بالأسعار الجديدة ثم أعد المسح',
  RATE_NOT_SET: 'لم تحدد الإدارة سعراً لهذه المركبة مع جنسية الركاب',
  OVERRIDE_OUT_OF_BOUNDS: 'القيمة خارج الحدود المسموحة',
  REASON_NOT_ALLOWED: 'اختر سبباً من القائمة. السبب المكتوب غير مسموح هنا، أو أوقفت الإدارة هذا السبب.',
  PIN_WRONG: 'الرقم السري غير صحيح',
  PIN_LOCKED: 'الرقم السري مقفول بعد محاولات خاطئة كثيرة. انتظر قليلاً أو اطلب موافقة الإدارة.',
  PIN_NOT_SET: 'هذا الحساب ليس له رقم سري بعد. اطلب موافقة الإدارة، ويستطيع السائق وضع رقمه من تطبيقه.',
  MANUAL_ID_OFF: 'أوقفت الإدارة خدمة السائق بدون هاتف',
  MANUAL_ID_LIMIT: 'وصلت لحد اليوم من التعريف اليدوي. اطلب موافقة الإدارة.',
  MANUAL_ID_PENDING: 'بانتظار موافقة الإدارة على التعريف اليدوي',
  MANUAL_ID_EXPIRED: 'انتهى التعريف اليدوي أو رفضته الإدارة. ابدأ من جديد.',
  MANUAL_ID_NOT_ALLOWED: 'هذه العملية تحتاج رمز السائق أو كارته، ولا تتم بالرقم السري',
  AMOUNT_BELOW_MINIMUM: 'المبلغ أقل من الحد الأدنى',
  INVALID_STATE: 'لا يمكن تنفيذ هذا الإجراء في الحالة الحالية',
  DELIVERY_FAILED: 'تعذّر إرسال الرمز الآن. حاول مرة أخرى بعد قليل.',
  PUSH_NOT_CONFIGURED: 'إشعارات الهاتف غير مفعّلة على السيرفر بعد. شغّل الأمر tf push على السيرفر.',
  PUSH_NOT_SUBSCRIBED: 'فعّل الإشعارات على هذا الجهاز أولاً.',
  FOOD_INSUFFICIENT: 'رصيد الوجبة لا يكفي لهذا الطلب.',
  FOOD_NO_VISIT: 'لا توجد وجبة سارية لهذا العميل. الزيادة تحتاج موافقة الإدارة.',
  WORKER_NO_REWARD: 'هذا عامل في المكان: لا تُمنح له مكافآت ولا رصيد. يستلم حصته اليومية من الطعام والمشروبات.',
  WORKER_DAILY_DONE: 'انتهت حصة العامل اليوم. الزيادة تحتاج موافقة الإدارة.',
  FEATURE_OFF: 'هذه الخدمة غير مفعّلة',
  READ_FAILED: 'تعذّرت قراءة الصورة. اكتب البيانات بنفسك.',
  FOOD_EXTRA_LIMIT: 'الزيادة أكبر من المسموح. أرسل طلباً للإدارة.',
  POINTS_SPENDING_OFF: 'الشراء بالنقاط متوقف حالياً بقرار الإدارة.',
  WITHDRAWAL_METHOD_OFF: 'طريقة الصرف هذه متوقفة حالياً بقرار الإدارة. اختر طريقة أخرى.',
  CARD_UNKNOWN: 'هذا ليس كارت Take 5 صالحاً',
  CARD_NOT_LINKED: 'هذا الكارت غير مربوط بأي حساب بعد',
  CARD_CANCELLED: 'هذا الكارت ملغى ولا يعمل',
  CARD_TAKEN: 'هذا الكارت مربوط بحساب آخر',
  CARD_EXISTS: 'الحساب مربوط بكارت آخر. ألغ الكارت القديم أولاً',
  CARD_OFFLINE: 'الكارت المطبوع يحتاج إنترنت. تحقق من الاتصال، أو امسح الرمز من الهاتف',
  CLOCK_SUSPECT: 'وقت الجهاز غير صحيح',
  OTP_INVALID: 'الرمز غير صحيح أو منتهي',
  RATE_LIMITED: 'محاولات كثيرة، حاول لاحقاً',
  DUPLICATE: 'مسجّل من قبل',
  CONFLICT: 'تم تنفيذ هذه العملية من قبل أو تغيّرت البيانات. حدّث الصفحة وحاول مرة أخرى.',
  DEVICE_REVOKED_LOCAL: 'الجهاز ملغى',
  OFFLINE_EXPIRED: 'انتهت مدة العمل بدون إنترنت، يجب المزامنة',
};

const FIELD_AR: Record<string, string> = { license_no: 'رقم الرخصة', plate: 'رقم اللوحة', national_id: 'الرقم القومي', phone: 'رقم الهاتف' };

const CONSTRAINT_AR: Record<string, string> = {
  nationalities_name_unique: 'هذه الجنسية مضافة من قبل',
  vehicle_nationality_rates_pair_unique: 'يوجد سعر لهذه المركبة مع هذه الجنسية، عدّله من الجدول',
  vehicle_classes_code_key: 'رمز المركبة مستخدم من قبل',
};

const LOGIN_AR: Record<string, string> = {
  credentials: 'البريد/الهاتف أو كلمة المرور غير صحيحة',
  totp_required: 'أدخل رمز تطبيق المصادقة (6 أرقام) من تطبيق Google Authenticator',
  totp_invalid: 'رمز تطبيق المصادقة غير صحيح أو انتهت صلاحيته. أدخل الرمز الظاهر الآن في التطبيق',
  device: 'هذا الجهاز غير مصرّح له بحساب هذا الموظف',
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    let msg = AR[e.code] ?? e.message ?? e.code;
    if (e.code === 'UNAUTHENTICATED' && e.body.reason && LOGIN_AR[e.body.reason]) msg = LOGIN_AR[e.body.reason]!;
    if (e.code === 'RATE_LIMITED' && /locked/i.test(e.body.detail ?? '')) msg = 'تم إيقاف الدخول مؤقتاً بعد عدة محاولات خاطئة. حاول بعد قليل.';
    if (e.code === 'INSUFFICIENT_FUNDS' && e.body.points != null) msg += `. رصيده ${e.body.points} نقطة والمطلوب ${e.body.total}`;
    if (e.code === 'DUPLICATE' && e.body.field) msg = `${FIELD_AR[e.body.field] ?? e.body.field} مسجّل من قبل`;
    if (e.code === 'DUPLICATE' && CONSTRAINT_AR[e.body.constraint]) msg = CONSTRAINT_AR[e.body.constraint]!;
    if (e.code === 'VALIDATION_FAILED' && e.body.field === 'vehicle_class_id') msg = 'المركبة غير متاحة، اختر مركبة أخرى';
    if (e.code === 'CONFLICT' && e.body.paid_minor) msg = `تم سحب ${(e.body.paid_minor / 100).toFixed(2)} ج.م بهذا المسح بالفعل. لسحب جديد امسح رمزاً جديداً.`;
    if (e.code === 'AMOUNT_BELOW_MINIMUM' && e.body.min_minor) msg += ` (${(e.body.min_minor / 100).toFixed(2)} ج.م)`;
    if (e.body.approvable_at) {
      msg = `وجهة سحب جديدة في فترة الأمان. يمكن الموافقة بعد ${new Date(e.body.approvable_at).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' })}`;
    }
    return msg;
  }
  if (e instanceof Error && /webcrypto is not available/i.test(e.message)) return 'افتح التطبيق عبر رابط يبدأ بـ https، فالمتصفح لا يسمح بإنشاء مفتاح الأمان على رابط http.';
  if (e && typeof e === 'object' && 'code' in e && typeof (e as any).code === 'string' && AR[(e as any).code]) return AR[(e as any).code]!;
  return e instanceof Error ? e.message : String(e);
}

export const reasonText = (code: string) => AR[code] ?? code;
