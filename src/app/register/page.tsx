"use client";
import { useState, useRef, type FormEvent } from "react";
import { supabase, supabaseAdmin } from "@/lib/supabase";
import { BATTERY_OPTIONS, getBatteryWeeklyPrice } from "@/lib/pricing";
import { normalizePhone } from "@/lib/phone";
import SignaturePad from "signature_pad";
import { storagePublicUrl } from "@/lib/env";

type Step = 1 | 2 | 3;
type FormState = {
  fullName: string;
  phone: string;
  email: string;
  city: string;
  address: string;
  taxId: string;
  passport: string;
  weeklyPrice: string;
  scooterModel: string;
  batteries: string[];
};

const init: FormState = {
  fullName: "", phone: "+380", email: "",
  city: "Луцьк", address: "", taxId: "", passport: "",
  weeklyPrice: "2400", scooterModel: "FADA Flit II", batteries: []
};

const CONTRACT_URL = storagePublicUrl("templates", "contract-template.pdf");
const PRIVACY_URL = "/privacy-policy";
const WEEKLY_PRICES = ["1750", "2100", "2400", "2800"];
const SCOOTER_MODELS = ["FADA Flit II", "Aima u1s", "Dominator A-9", "Crosser CR 21 Tank"];

export default function RegisterPage() {
  const [step, setStep] = useState<Step>(1);
  const [form, setForm] = useState<FormState>(init);
  const [courierId, setCourierId] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [smsCode, setSmsCode] = useState("");
  const [smsError, setSmsError] = useState<string | null>(null);
  const [signed, setSigned] = useState(false);
  const [contractPdfUrl, setContractPdfUrl] = useState<string | null>(null);
  const [passportFile, setPassportFile] = useState<File | null>(null);
  const [propyskaFile, setPropyskaFile] = useState<File | null>(null);
  const [rnokppFile, setRnokppFile] = useState<File | null>(null);
  const [consentPd, setConsentPd] = useState(false);
  const [consentContract, setConsentContract] = useState(false);
  const [customPrice, setCustomPrice] = useState("");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sigPadRef = useRef<SignaturePad | null>(null);

  function set<K extends keyof FormState>(k: K, v: FormState[K]) {
    setForm(p => ({ ...p, [k]: v }));
    setError(null);
  }

  function toggleBattery(id: string) {
    setForm(p => ({
      ...p,
      batteries: p.batteries.includes(id) ? p.batteries.filter(b => b !== id) : [...p.batteries, id],
    }));
  }

  async function handleStep1(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!consentPd) {
      setError("Будь ласка, надайте згоду на обробку персональних даних"); return;
    }
    if (!consentContract) {
      setError("Будь ласка, підтвердіть ознайомлення з умовами договору"); return;
    }
    const emailTrimmed = form.email.trim();
    if (!emailTrimmed) {
      setError("Будь ласка, вкажіть email — він потрібен, щоб надіслати копію договору"); return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed)) {
      setError("Вкажіть коректний email"); return;
    }
    // Приводимо до єдиного формату +380XXXXXXXXX — інакше номер типу
    // "0678805016" зберігався б як є, реєстрація не знаходила б існуючий
    // запис при повторному вході, а SMS-код йшов би в нікуди.
    const phone = normalizePhone(form.phone);
    if (!/^\+380\d{9}$/.test(phone)) {
      setError("Введіть коректний номер телефону у форматі +380XXXXXXXXX");
      return;
    }
    if (phone !== form.phone) {
      setForm((p) => ({ ...p, phone }));
    }

    setLoading(true);

    // Якщо цим номером уже починали реєстрацію, але не завершили (не підписали договір) —
    // оновлюємо той самий запис замість створення дубля, і рахуємо спробу.
    const { data: existing } = await supabase
      .from("couriers")
      .select("id, registration_step, registration_attempts")
      .eq("phone", phone)
      .maybeSingle();

    if (existing && (existing.registration_step ?? 3) < 3) {
      const { error: updErr } = await supabase
        .from("couriers")
        .update({
          full_name: form.fullName.trim(),
          email: form.email.trim() || null,
          registration_step: 1,
          registration_attempts: (existing.registration_attempts || 1) + 1,
        })
        .eq("id", existing.id);
      setLoading(false);
      if (updErr) {
        setError("Помилка реєстрації. Спробуйте ще раз.");
        return;
      }
      setCourierId(existing.id);
      setStep(2);
      return;
    }

    const { data, error: err } = await supabase
      .from("couriers")
      .insert({
        full_name: form.fullName.trim(),
        phone,
        email: form.email.trim() || null,
        registration_step: 1,
        registration_attempts: 1,
      })
      .select("id")
      .single();
    setLoading(false);
    if (err) {
      if (err.code === "23505") {
        setError("Цей номер телефону вже зареєстрований.");
      } else {
        setError("Помилка реєстрації. Спробуйте ще раз.");
      }
      return;
    }
    setCourierId(data.id);
    setStep(2);
  }

  async function handleStep2(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!form.address.trim() || !form.taxId.trim() || !form.passport.trim()) {
      setError("Будь ласка, заповніть адресу, РНОКПП та паспортні дані"); return;
    }
    if (!passportFile || !propyskaFile || !rnokppFile) {
      setError("Будь ласка, завантажте всі документи"); return;
    }
    setLoading(true);
    const uploadFile = async (file: File, name: string) => {
      const ext = (file.name.split(".").pop() || "jpg").replace(/[^a-zA-Z0-9]/g, "");
      const path = `${courierId}/${name}.${ext}`;
      const { error: upErr } = await supabaseAdmin.storage
        .from("documents")
        .upload(path, file, { upsert: true });
      if (upErr) throw upErr;
      return path;
    };
    try {
      await uploadFile(passportFile, "passport");
      await uploadFile(propyskaFile, "propiska");
      await uploadFile(rnokppFile, "rnokpp");
      const finalPrice = customPrice || form.weeklyPrice;

      await supabase.from("couriers").update({
        city: form.city,
        address: form.address.trim(),
        tax_id: form.taxId.trim(),
        passport: form.passport.trim(),
        // weekly_price — лише тариф скутера; акумулятор додається окремо
        // (getWeeklyPrice = скутер + battery_types). У договір іде загальна сума.
        weekly_price: parseInt(finalPrice),
        scooter_model: form.scooterModel,
        battery_types: form.batteries,
        registration_step: 2,
      }).eq("id", courierId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Помилка завантаження");
      setLoading(false);
      return;
    }
    setLoading(false);
    setStep(3);
    setTimeout(() => {
      if (canvasRef.current) sigPadRef.current = new SignaturePad(canvasRef.current);
    }, 300);
  }

  async function sendSmsCode() {
    setLoading(true);
    await fetch("/api/send-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: form.phone })
    });
    setLoading(false);
    alert("SMS надіслано на " + form.phone);
  }

  async function handleSign(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!sigPadRef.current || sigPadRef.current.isEmpty()) {
      setSmsError("Будь ласка, поставте підпис"); return;
    }
    if (!smsCode || smsCode.length < 4) {
      setSmsError("Введіть код з SMS"); return;
    }
    setLoading(true);

    const verifyRes = await fetch("/api/verify-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: form.phone, code: smsCode, courierId })
    });
    const verifyData = await verifyRes.json();
    if (!verifyData.success) {
      setSmsError("Невірний код. Спробуйте ще раз");
      setLoading(false);
      return;
    }

    const signatureDataUrl = sigPadRef.current.toDataURL("image/png");
    const finalPrice = customPrice || form.weeklyPrice;
    const totalWeeklyPrice = parseInt(finalPrice) + getBatteryWeeklyPrice(form.batteries);
    const signRes = await fetch("/api/sign-contract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        courierName: form.fullName,
        courierPhone: form.phone,
        courierEmail: form.email,
        taxId: form.taxId,
        passport: form.passport,
        address: form.address,
        city: form.city,
        weeklyPrice: String(totalWeeklyPrice),
        scooterModel: form.scooterModel,
        batteryTypes: form.batteries,
        signatureDataUrl,
        courierId,
      })
    });
    const signData = await signRes.json();
    setLoading(false);

    if (!signData.success) {
      setSmsError(signData.error || "Помилка підписання. Спробуйте ще раз");
      return;
    }

    setContractPdfUrl(signData.pdfUrl || null);
    setSigned(true);
  }

  const botUsername = process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || "powerdrive_scooter_bot";

  const inp = "w-full rounded-xl border border-slate-200 px-4 py-3 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 text-slate-900";
  const lbl = "block text-sm font-medium text-slate-700 mb-1";

  const FileUpload = ({ label, file, onChange }: {
    label: string; file: File | null; onChange: (f: File) => void;
  }) => (
    <div>
      <label className={lbl}>{label} *</label>
      <label className={`flex flex-col items-center justify-center w-full h-28 border-2 border-dashed rounded-xl cursor-pointer transition-all ${file ? "border-green-400 bg-green-50" : "border-blue-200 bg-slate-50 hover:bg-blue-50"}`}>
        <input type="file" accept="image/*,.pdf" className="hidden" onChange={e => e.target.files?.[0] && onChange(e.target.files[0])} />
        {file ? (
          <div className="text-center px-2">
            <div className="text-xl mb-1">✅</div>
            <p className="text-xs text-green-700 font-medium truncate max-w-xs">{file.name}</p>
            <p className="text-xs text-green-500">Натисніть щоб змінити</p>
          </div>
        ) : (
          <div className="text-center">
            <div className="text-2xl mb-1">📎</div>
            <p className="text-xs text-slate-500">Натисніть щоб завантажити фото або PDF</p>
          </div>
        )}
      </label>
    </div>
  );

  if (signed) return (
    <div className="min-h-screen bg-blue-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl p-8 text-center shadow-lg max-w-md w-full">
        <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4 text-3xl">✓</div>
        <h1 className="text-2xl font-bold text-slate-900">Договір підписано!</h1>
        <p className="text-slate-500 mt-2 mb-4">
          Копію договору надіслано на ваш email. Наступний крок — відкрийте Telegram-бота й натисніть «Start»:
          там ви оплатите оренду (онлайн чи готівкою), побачите історію оплат та договір.
        </p>
        <a
          href={`https://t.me/${botUsername}?start=${courierId}`}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full inline-flex items-center justify-center gap-2 bg-blue-500 text-white rounded-xl py-4 text-lg font-bold hover:bg-blue-600 transition-colors"
        >
          <span>💬</span>
          <span>Відкрити Telegram-бота</span>
        </a>
        <p className="text-xs text-slate-400 mt-3">
          Оплата доступна лише після підключення бота.
        </p>
        {contractPdfUrl && (
          <a href={contractPdfUrl} target="_blank" rel="noopener noreferrer" className="inline-block mt-5 text-sm text-blue-600 underline">
            📄 Завантажити договір PDF
          </a>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-gradient-to-b from-blue-50 to-white px-4 py-8">
      <div className="max-w-md mx-auto">

        <div className="flex items-center justify-center mb-8 gap-2">
          {[1,2,3].map(s => (
            <div key={s} className="flex items-center">
              <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold transition-all ${step >= s ? "bg-blue-600 text-white" : "bg-slate-200 text-slate-400"}`}>{s}</div>
              {s < 3 && <div className={`w-12 h-1 mx-1 rounded ${step > s ? "bg-blue-600" : "bg-slate-200"}`}/>}
            </div>
          ))}
        </div>

        {step === 1 && (
          <form onSubmit={handleStep1} className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
            <h1 className="text-2xl font-bold text-slate-900 text-center">Реєстрація</h1>
            <p className="text-slate-500 text-center text-sm">Крок 1 з 3 — Основні дані</p>
            <div><label className={lbl}>ПІБ *</label>
              <input type="text" required value={form.fullName} onChange={e=>set("fullName",e.target.value)} className={inp} placeholder="Іванов Іван Іванович"/>
            </div>
            <div><label className={lbl}>Номер телефону *</label>
              <input type="tel" required value={form.phone} onChange={e=>set("phone",e.target.value)} className={inp} placeholder="+380501234567"/>
            </div>
            <div><label className={lbl}>Email *</label>
              <input type="email" required value={form.email} onChange={e=>set("email",e.target.value)} className={inp} placeholder="email@example.com"/>
              <p className="text-xs text-slate-400 mt-1">Надішлемо на нього копію договору.</p>
            </div>

            <div className="border-t border-slate-100 pt-4 space-y-3">
              <label className="flex items-start gap-3 cursor-pointer group">
                <input
                  type="checkbox"
                  checked={consentPd}
                  onChange={e => setConsentPd(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <span className="text-sm text-slate-600">
                  Я даю згоду на обробку моїх персональних даних відповідно до{" "}
                  <a href={PRIVACY_URL} target="_blank" className="text-blue-600 underline hover:text-blue-700">
                    Політики конфіденційності
                  </a>{" "}
                  згідно із Законом України «Про захист персональних даних» *
                </span>
              </label>

              <label className="flex items-start gap-3 cursor-pointer group">
                <input
                  type="checkbox"
                  checked={consentContract}
                  onChange={e => setConsentContract(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <span className="text-sm text-slate-600">
                  Я ознайомився з{" "}
                  <a href={CONTRACT_URL} target="_blank" className="text-blue-600 underline hover:text-blue-700">
                    умовами договору прокату
                  </a>{" "}
                  та погоджуюсь з ними *
                </span>
              </label>
              <p className="text-xs text-slate-400 pt-1">
                <a href="/terms-and-conditions" target="_blank" className="underline hover:text-slate-600">Умови надання послуг</a>
                {" · "}
                <a href="/refund-policy" target="_blank" className="underline hover:text-slate-600">Повернення коштів</a>
                {" · "}
                <a href="/contacts" target="_blank" className="underline hover:text-slate-600">Контакти</a>
              </p>
            </div>

            {error && <p className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</p>}
            <button type="submit" disabled={loading} className="w-full bg-blue-600 text-white rounded-xl py-3.5 font-semibold hover:bg-blue-700 disabled:opacity-60">
              {loading ? "Збереження..." : "Далі →"}
            </button>
          </form>
        )}

        {step === 2 && (
          <form onSubmit={handleStep2} className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
            <h1 className="text-2xl font-bold text-slate-900 text-center">Документи</h1>
            <p className="text-slate-500 text-center text-sm">Крок 2 з 3 — Дані та фото</p>
            <div><label className={lbl}>Місто *</label>
              <select required value={form.city} onChange={e=>set("city",e.target.value)} className={inp}>
                {["Луцьк","Рівне","Львів"].map(c=><option key={c}>{c}</option>)}
              </select>
            </div>
            <div><label className={lbl}>Адреса проживання *</label>
              <input type="text" required value={form.address} onChange={e=>set("address",e.target.value)} className={inp} placeholder="Волинська обл., м. Луцьк, вул. Шевченка, 1, кв. 10"/>
            </div>
            <div><label className={lbl}>РНОКПП *</label>
              <input type="text" required maxLength={10} value={form.taxId} onChange={e=>set("taxId",e.target.value.replace(/\D/g,"").slice(0,10))} className={inp} placeholder="1234567890"/>
            </div>
            <div><label className={lbl}>Серія та номер паспорту *</label>
              <input type="text" required value={form.passport} onChange={e=>set("passport",e.target.value)} className={inp} placeholder="АА 123456"/>
            </div>
            <div className="border-t border-slate-100 pt-4 space-y-3">
              <div><label className={lbl}>Вартість на тиждень *</label>
                <select value={form.weeklyPrice} onChange={e=>set("weeklyPrice",e.target.value)} className={inp}>
                  <option value="1750">1750 грн</option>
                  <option value="2100">2100 грн</option>
                  <option value="2400">2400 грн</option>
                  <option value="2800">2800 грн</option>
                  <option value="">інше</option>
                </select>
                {form.weeklyPrice === "" && (
                  <input type="number" min="1000" max="10000" value={customPrice} onChange={e=>setCustomPrice(e.target.value)} className={`${inp} mt-2`} placeholder="Введіть суму"/>
                )}
              </div>
              <div><label className={lbl}>Модель скутера *</label>
                <select value={form.scooterModel} onChange={e=>set("scooterModel",e.target.value)} className={inp}>
                  {SCOOTER_MODELS.map(m=><option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className={lbl}>Оренда акумулятора (необов&apos;язково)</label>
                <div className="space-y-2">
                  {BATTERY_OPTIONS.map(b => (
                    <label
                      key={b.id}
                      className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 cursor-pointer transition-all ${form.batteries.includes(b.id) ? "border-blue-400 bg-blue-50" : "border-slate-200 hover:bg-slate-50"}`}
                    >
                      <span className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          checked={form.batteries.includes(b.id)}
                          onChange={() => toggleBattery(b.id)}
                          className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                        <span className="text-slate-700 text-sm">{b.label}</span>
                      </span>
                      <span className="text-slate-500 text-sm shrink-0">+{b.weeklyPrice} грн/тиж</span>
                    </label>
                  ))}
                </div>
                {form.batteries.length > 0 && (
                  <p className="text-xs text-slate-400 mt-2">
                    Тариф зі скутером і акумулятором: {(parseInt(customPrice || form.weeklyPrice || "0") || 0) + getBatteryWeeklyPrice(form.batteries)} грн/тиж
                  </p>
                )}
              </div>
            </div>
            <div className="border-t border-slate-100 pt-4">
              <p className="text-sm font-medium text-slate-700 mb-3">📎 Фото документів</p>
              <div className="space-y-3">
                <FileUpload label="Фото паспорту ID" file={passportFile} onChange={setPassportFile}/>
                <FileUpload label="Витяг про місце проживання" file={propyskaFile} onChange={setPropyskaFile}/>
                <FileUpload label="Картка платника податків (РНОКПП)" file={rnokppFile} onChange={setRnokppFile}/>
              </div>
            </div>
            {error && <p className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</p>}
            <div className="flex gap-3">
              <button type="button" onClick={()=>setStep(1)} className="flex-1 border border-slate-200 text-slate-600 rounded-xl py-3 font-medium hover:bg-slate-50">← Назад</button>
              <button type="submit" disabled={loading} className="flex-grow bg-blue-600 text-white rounded-xl py-3 font-semibold hover:bg-blue-700 disabled:opacity-60">
                {loading ? "Завантаження..." : "Далі →"}
              </button>
            </div>
          </form>
        )}

        {step === 3 && (
          <form onSubmit={handleSign} className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
            <h1 className="text-2xl font-bold text-slate-900 text-center">Підписання договору</h1>
            <p className="text-slate-500 text-center text-sm">Крок 3 з 3 — Підпис</p>
            <div>
              <p className="text-sm font-medium text-slate-700 mb-2">Ознайомтесь з договором:</p>
              <iframe src={CONTRACT_URL} className="w-full h-80 rounded-xl border border-slate-200" title="Договір прокату"/>
              <p className="mt-2 text-xs text-slate-500">Наймач: <strong>{form.fullName}</strong> | РНОКПП: <strong>{form.taxId}</strong> | Паспорт: <strong>{form.passport}</strong></p>
            </div>
            <div>
              <label className={lbl}>Ваш підпис *</label>
              <canvas ref={canvasRef} width={370} height={150} className="w-full border-2 border-dashed border-blue-200 rounded-xl bg-slate-50 touch-none"/>
              <button type="button" onClick={()=>sigPadRef.current?.clear()} className="text-xs text-slate-400 mt-1 hover:text-slate-600">Очистити підпис</button>
            </div>
            <div>
              <label className={lbl}>SMS підтвердження</label>
              <div className="flex gap-2">
                <input type="text" maxLength={6} value={smsCode} onChange={e=>setSmsCode(e.target.value.replace(/\D/g,""))} className={inp} placeholder="6-значний код"/>
                <button type="button" onClick={sendSmsCode} disabled={loading} className="px-4 py-3 bg-slate-100 text-slate-700 rounded-xl text-sm font-medium hover:bg-slate-200 whitespace-nowrap">Отримати SMS</button>
              </div>
            </div>
            {smsError && <p className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">{smsError}</p>}
            <div className="flex gap-3">
              <button type="button" onClick={()=>setStep(2)} className="flex-1 border border-slate-200 text-slate-600 rounded-xl py-3 font-medium hover:bg-slate-50">← Назад</button>
              <button type="submit" disabled={loading} className="flex-grow bg-blue-600 text-white rounded-xl py-3 font-semibold hover:bg-blue-700 disabled:opacity-60">
                {loading ? "Підписання..." : "Підписати договір ✓"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
