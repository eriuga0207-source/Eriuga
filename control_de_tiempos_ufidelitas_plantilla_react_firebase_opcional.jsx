import React, { useEffect, useMemo, useState } from "react";

/**
 * UFidelitas — Control de Tiempos (Single-file React)
 * - Soporta login por Nombre + PIN (definido por el admin)
 * - Estados: Productivo, Break mañana, Almuerzo, Break tarde, Deslogueo (salida)
 * - Reglas de horario (SIN tolerancia):
 *   L-V: login máximo 08:00:00, salida 18:00:00
 *   Sábados: jornada de 3 horas (8–11 o 9–12) con selector
 * - Reglas de breaks (L–V): 1h de Almuerzo + 15m Break mañana + 15m Break tarde = 1h 30m (01:30)
 *   Sábado: 0m de breaks (por defecto; configurable)
 * - Dashboard: totales del día por persona + indicadores de Tardía/Exceso/Exceso de Breaks
 * - Persistencia:
 *   a) Firestore (si define firebaseConfig)
 *   b) LocalStorage como demo (funciona sin backend para pruebas)
 * - Colores corporativos Fidélitas: Azul #000f9f, Amarillo #ffd600, Cyan #00b2e3, Magenta #e31d93, Morado #510c76
 */

// =====================
// CONFIGURACIÓN BÁSICA
// =====================

// Personal pre-cargado (puede editarlo o cargar desde backend)
const TEAM = [
  { id: "marco", nombre: "Marco Bermudez", gerente: "Eric Ugalde" },
  { id: "josue", nombre: "Josue Aleman", gerente: "Eric Ugalde" },
  { id: "anyoleth", nombre: "Anyoleth Villalobos", gerente: "Eric Ugalde" },
  { id: "kirian", nombre: "Kirian Cubillo", gerente: "Esteban Sanchez" },
];

// Defina PINs temporales por usuario (cámbielos en Firebase en producción)
const USER_PINS: Record<string, string> = {
  marco: "1234",
  josue: "2345",
  anyoleth: "3456",
  kirian: "4567",
};

// Colores de marca (Tailwind inline styles)
const brand = {
  blue: "#000f9f",
  yellow: "#ffd600",
  cyan: "#00b2e3",
  magenta: "#e31d93",
  purple: "#510c76",
};

// =====================
// CONSTANTES DE NEGOCIO
// =====================
const CR_TZ = "America/Costa_Rica";
const WEEKDAY_START = { h: 8, m: 0, s: 0 };
const WEEKDAY_END = { h: 18, m: 0, s: 0 };
const WEEKDAY_ALLOWED_BREAK_MS = (60 + 15 + 15) * 60 * 1000; // 1h + 15m + 15m = 90m
const WEEKDAY_EXPECTED_TOTAL_MS = (WEEKDAY_END.h - WEEKDAY_START.h) * 3600 * 1000; // 10h
const WEEKDAY_EXPECTED_PRODUCTIVE_MS = WEEKDAY_EXPECTED_TOTAL_MS - WEEKDAY_ALLOWED_BREAK_MS; // 8h30m
const SATURDAY_DURATION_MS = 3 * 3600 * 1000; // 3h
const SATURDAY_ALLOWED_BREAK_MS = 0; // por defecto

// =====================
// UTILIDADES FECHA/HORA
// =====================
function nowCR(): Date {
  return new Date();
}

function formatTimeCR(d: Date | string | number) {
  const dt = typeof d === "string" || typeof d === "number" ? new Date(d) : d;
  return dt.toLocaleTimeString("es-CR", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: CR_TZ });
}

function formatDateCR(d: Date | string | number) {
  const dt = typeof d === "string" || typeof d === "number" ? new Date(d) : d;
  return dt.toLocaleDateString("es-CR", { timeZone: CR_TZ });
}

function isSaturday(d: Date) {
  return d.getDay() === 6; // 6 = Saturday
}

function isWeekday(d: Date) {
  const day = d.getDay();
  return day >= 1 && day <= 5; // Mon-Fri
}

function clampToHHMMSS(date: Date, hh: number, mm: number, ss: number) {
  const res = new Date(date);
  res.setHours(hh, mm, ss, 0);
  return res;
}

// Crea intervalos de tiempo a partir de eventos (estado -> timestamp)
function computeDurations(events: TimeEvent[]) {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  const segments: { kind: StatusKind; from: number; to: number }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const curr = sorted[i];
    const next = sorted[i + 1];
    if (next) segments.push({ kind: curr.kind, from: curr.ts, to: next.ts });
  }
  return segments;
}

function sumMs(segments: { kind: StatusKind; from: number; to: number }[], kinds: StatusKind[]) {
  return segments
    .filter((s) => kinds.includes(s.kind))
    .reduce((acc, s) => acc + Math.max(0, s.to - s.from), 0);
}

function msToHHMM(ms: number) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// =====================
// TIPOS
// =====================

type StatusKind =
  | "login"
  | "productive"
  | "break_am"
  | "lunch"
  | "break_pm"
  | "logout";

type TimeEvent = {
  userId: string;
  dateKey: string; // yyyy-mm-dd
  kind: StatusKind;
  ts: number; // epoch ms
  extra?: any;
};

// =====================
// HELPERS REGLAS (sin tolerancia)
// =====================
function isLateFor(dateRef: Date, loginTs: number | null, isWd: boolean, satSlot: "8-11" | "9-12"): boolean {
  if (!loginTs) return false;
  const loginDate = new Date(loginTs);
  if (isWd) return loginDate > clampToHHMMSS(dateRef, WEEKDAY_START.h, WEEKDAY_START.m, WEEKDAY_START.s);
  if (isSaturday(dateRef)) {
    const start = satSlot === "8-11" ? clampToHHMMSS(dateRef, 8, 0, 0) : clampToHHMMSS(dateRef, 9, 0, 0);
    return loginDate > start; // sin tolerancia
  }
  return false;
}

function isOverFor(dateRef: Date, logoutTs: number | null, isWd: boolean, satSlot: "8-11" | "9-12"): boolean {
  if (!logoutTs) return false;
  const outDate = new Date(logoutTs);
  if (isWd) return outDate > clampToHHMMSS(dateRef, WEEKDAY_END.h, WEEKDAY_END.m, WEEKDAY_END.s);
  if (isSaturday(dateRef)) {
    const end = satSlot === "8-11" ? clampToHHMMSS(dateRef, 11, 0, 0) : clampToHHMMSS(dateRef, 12, 0, 0);
    return outDate > end; // sin tolerancia
  }
  return false;
}

function breakOverMs(isWd: boolean, breakMs: number, satBreakAllowedMs = SATURDAY_ALLOWED_BREAK_MS) {
  const allowed = isWd ? WEEKDAY_ALLOWED_BREAK_MS : satBreakAllowedMs;
  return Math.max(0, breakMs - allowed);
}

// =====================
// PERSISTENCIA (Firebase opcional + LocalStorage fallback)
// =====================

// Si desea usar Firebase, pegue su configuración aquí:
const firebaseConfig /*: any*/ = null; // <-- Reemplace null por su objeto de config para habilitar Firebase

let dbApi: {
  pushEvent: (e: TimeEvent) => Promise<void>;
  watchToday: (cb: (events: TimeEvent[]) => void) => (() => void);
} | null = null;

if (firebaseConfig) {
  // Carga perezosa solo si hay config. URLs directas de gstatic (evitar reescrituras del bundler)
  const FIREBASE_APP_URL = "https://www.gstatic.com/firebasejs/10.13.2/firebase-app.js";
  const FIRESTORE_URL = "https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js";

  // @ts-ignore
  import(/* @vite-ignore */ FIREBASE_APP_URL).then(async (appMod: any) => {
    const { initializeApp } = appMod;
    // @ts-ignore
    const fsMod: any = await import(/* @vite-ignore */ FIRESTORE_URL);
    const { getFirestore, collection, addDoc, onSnapshot, query, where } = fsMod;

    const app = initializeApp(firebaseConfig);
    const db = getFirestore(app);

    dbApi = {
      async pushEvent(e: TimeEvent) {
        await addDoc(collection(db, "time_events"), e);
      },
      watchToday(cb) {
        const todayKey = new Date().toISOString().slice(0, 10);
        const q = query(collection(db, "time_events"), where("dateKey", "==", todayKey));
        const unsub = onSnapshot(q, (snap: any) => {
          const arr: TimeEvent[] = [];
          snap.forEach((d: any) => arr.push(d.data()));
          cb(arr);
        });
        return unsub;
      },
    };
  }).catch((err: any) => {
    console.error("Error cargando Firebase CDN:", err);
    // si falla la red, continuamos con LocalStorage
  });
}

// Fallback LocalStorage (demo local, no compartido)
const lsApi = {
  key: "ufide_time_events",
  pushEvent(e: TimeEvent) {
    const raw = localStorage.getItem(this.key);
    const arr: TimeEvent[] = raw ? JSON.parse(raw) : [];
    arr.push(e);
    localStorage.setItem(this.key, JSON.stringify(arr));
    return Promise.resolve();
  },
  watchToday(cb: (events: TimeEvent[]) => void) {
    const handler = () => {
      const raw = localStorage.getItem(this.key);
      const arr: TimeEvent[] = raw ? JSON.parse(raw) : [];
      const todayKey = new Date().toISOString().slice(0, 10);
      cb(arr.filter((e) => e.dateKey === todayKey));
    };
    handler();
    const iv = setInterval(handler, 1500);
    return () => clearInterval(iv);
  },
};

function getStore() {
  return dbApi ?? lsApi;
}

// =====================
// TESTS BÁSICOS (unitarios en runtime)
// =====================
function runSelfTests() {
  const results: { name: string; pass: boolean; detail?: string }[] = [];

  // Test 1: computeDurations y sumMs
  (function () {
    const base = 1_700_000_000_000; // epoch fijo
    const evs: TimeEvent[] = [
      { userId: "u", dateKey: "2025-10-16", kind: "login", ts: base },
      { userId: "u", dateKey: "2025-10-16", kind: "productive", ts: base + 1 * 60 * 1000 },
      { userId: "u", dateKey: "2025-10-16", kind: "break_am", ts: base + 31 * 60 * 1000 }, // 30 min productivo
      { userId: "u", dateKey: "2025-10-16", kind: "productive", ts: base + 41 * 60 * 1000 }, // 10 min break
      { userId: "u", dateKey: "2025-10-16", kind: "logout", ts: base + 71 * 60 * 1000 }, // 30 min productivo
    ];
    const segs = computeDurations(evs);
    const prod = sumMs(segs, ["productive"]);
    const brk = sumMs(segs, ["break_am", "lunch", "break_pm"]);
    const pass = prod === 60 * 60 * 1000 && brk === 10 * 60 * 1000;
    results.push({ name: "Durations/summary", pass, detail: `prod=${prod}, brk=${brk}` });
  })();

  // Test 2: msToHHMM
  (function () {
    const ms = (2 * 3600 + 5 * 60) * 1000; // 02:05
    results.push({ name: "msToHHMM", pass: msToHHMM(ms) === "02:05" });
  })();

  // Test 3: Flags de tardía L–V (sin tolerancia)
  (function () {
    const dateRef = new Date("2025-10-15T12:00:00Z"); // Miércoles
    const eight = new Date(dateRef); eight.setHours(8,0,0,0);
    const lateLogin = new Date(dateRef); lateLogin.setHours(8,0,1,0);
    const okLogin = new Date(dateRef); okLogin.setHours(8,0,0,0);
    const pass = isLateFor(dateRef, lateLogin.getTime(), true, "8-11") === true
      && isLateFor(dateRef, okLogin.getTime(), true, "8-11") === false
      && isLateFor(dateRef, eight.getTime(), true, "8-11") === false;
    results.push({ name: "Late flag weekday (no tolerance)", pass });
  })();

  // Test 4: Exceso Sábado (slot 8–11, sin tolerancia)
  (function () {
    const dateRef = new Date("2025-10-18T12:00:00Z"); // Sábado
    const end = new Date(dateRef); end.setHours(11,0,0,0);
    const over = new Date(dateRef); over.setHours(11,0,1,0);
    const ok = new Date(dateRef); ok.setHours(11,0,0,0);
    const pass = isOverFor(dateRef, over.getTime(), false, "8-11") === true
      && isOverFor(dateRef, ok.getTime(), false, "8-11") === false
      && isOverFor(dateRef, end.getTime(), false, "8-11") === false;
    results.push({ name: "Over flag saturday (no tolerance)", pass });
  })();

  // Test 5: Exceso de breaks L–V (allowed 01:30)
  (function () {
    const segs = [
      { kind: "break_am" as StatusKind, from: 0, to: 15 * 60 * 1000 },
      { kind: "lunch" as StatusKind, from: 20 * 60 * 1000, to: (20 + 60) * 60 * 1000 },
      { kind: "break_pm" as StatusKind, from: (20 + 65) * 60 * 1000, to: (20 + 80) * 60 * 1000 },
    ];
    const brk = sumMs(segs, ["break_am", "lunch", "break_pm"]);
    const over = breakOverMs(true, brk);
    const pass = brk === 90 * 60 * 1000 && over === 0; // 01:30 exacto no es exceso
    results.push({ name: "Break allowance weekday (exact)", pass });
  })();

  // Test 6: Exceso de breaks L–V (excedido)
  (function () {
    const segs = [
      { kind: "break_am" as StatusKind, from: 0, to: 20 * 60 * 1000 }, // 20m
      { kind: "lunch" as StatusKind, from: 30 * 60 * 1000, to: (30 + 60) * 60 * 1000 }, // 60m
      { kind: "break_pm" as StatusKind, from: (30 + 70) * 60 * 1000, to: (30 + 90) * 60 * 1000 }, // 20m
    ];
    const brk = sumMs(segs, ["break_am", "lunch", "break_pm"]); // 100m
    const over = breakOverMs(true, brk); // 10m exceso
    const pass = brk === 100 * 60 * 1000 && over === 10 * 60 * 1000;
    results.push({ name: "Break allowance weekday (over)", pass });
  })();

  return results;
}

// =====================
// COMPONENTE PRINCIPAL
// =====================
export default function App() {
  const [tab, setTab] = useState<"registro" | "dashboard">("registro");
  const [selectedId, setSelectedId] = useState<string>("");
  const [pin, setPin] = useState("");
  const [events, setEvents] = useState<TimeEvent[]>([]);
  const [satSlot, setSatSlot] = useState<"8-11" | "9-12">("8-11");

  const store = getStore();

  useEffect(() => {
    const unsub = store.watchToday(setEvents);
    return () => unsub && unsub();
  }, []);

  const selectedUser = useMemo(() => TEAM.find((t) => t.id === selectedId) ?? null, [selectedId]);

  const today = nowCR();
  const todayKey = new Date().toISOString().slice(0, 10);

  const todayUserEvents = useMemo(() => events.filter((e) => e.userId === selectedId), [events, selectedId]);
  const segments = useMemo(() => computeDurations(todayUserEvents), [todayUserEvents]);

  // Reglas y cálculos por día
  const startLimit = clampToHHMMSS(today, WEEKDAY_START.h, WEEKDAY_START.m, WEEKDAY_START.s);
  const endLimit = clampToHHMMSS(today, WEEKDAY_END.h, WEEKDAY_END.m, WEEKDAY_END.s);
  const isSat = isSaturday(today);
  const isWd = isWeekday(today);

  // Totales medidos
  const productiveMs = sumMs(segments, ["productive"]);
  const breakMs = sumMs(segments, ["break_am", "lunch", "break_pm"]);
  const totalTrackedMs = productiveMs + breakMs;

  // Flags individuales
  const lastEvent = todayUserEvents.sort((a, b) => b.ts - a.ts)[0];
  const isLoggedIn = !!lastEvent && lastEvent.kind !== "logout";

  const userLate = useMemo(() => {
    const login = todayUserEvents.find((e) => e.kind === "login");
    return isLateFor(today, login ? login.ts : null, isWd, satSlot);
  }, [todayUserEvents, isWd, satSlot]);

  const userOvertimeFlag = useMemo(() => {
    const logout = todayUserEvents.find((e) => e.kind === "logout");
    return isOverFor(today, logout ? logout.ts : null, isWd, satSlot);
  }, [todayUserEvents, isWd, satSlot]);

  const userBreakOverMs = useMemo(() => breakOverMs(isWd, breakMs), [isWd, breakMs]);

  async function push(kind: StatusKind, extra?: any) {
    if (!selectedUser) return alert("Seleccione un colaborador");
    if (USER_PINS[selectedUser.id] !== pin) return alert("PIN incorrecto");

    const ts = Date.now();
    const ev: TimeEvent = { userId: selectedUser.id, dateKey: todayKey, kind, ts, extra };
    await store.pushEvent(ev);
  }

  function StatusButton({ label, kind, disabled }: { label: string; kind: StatusKind; disabled?: boolean }) {
    return (
      <button
        onClick={() => push(kind)}
        disabled={disabled}
        className="px-4 py-2 rounded-2xl shadow font-medium border"
        style={{
          background: disabled ? "#f3f4f6" : brand.cyan,
          color: disabled ? "#9ca3af" : "#0b1220",
          borderColor: brand.blue,
        }}
      >
        {label}
      </button>
    );
  }

  // Computar tablero (hoy) para todos
  const board = useMemo(() => {
    const byUser: Record<string, TimeEvent[]> = {};
    for (const e of events) {
      byUser[e.userId] = byUser[e.userId] || [];
      byUser[e.userId].push(e);
    }
    return TEAM.map((u) => {
      const arr = (byUser[u.id] || []).sort((a, b) => a.ts - b.ts);
      const segs = computeDurations(arr);
      const prod = sumMs(segs, ["productive"]);
      const brk = sumMs(segs, ["break_am", "lunch", "break_pm"]);
      const total = prod + brk;
      const login = arr.find((e) => e.kind === "login");
      const logout = arr.find((e) => e.kind === "logout");

      const late = isLateFor(today, login ? login.ts : null, isWeekday(today), satSlot);
      const over = isOverFor(today, logout ? logout.ts : null, isWeekday(today), satSlot);
      const brkOver = breakOverMs(isWeekday(today), brk);

      return {
        user: u,
        prod,
        brk,
        total,
        late,
        over,
        brkOver,
        loggedIn: arr.length > 0 && (!logout || arr[arr.length - 1].kind !== "logout"),
        loginAt: login ? formatTimeCR(login.ts) : "—",
        logoutAt: logout ? formatTimeCR(logout.ts) : "—",
      };
    });
  }, [events, satSlot]);

  const tests = useMemo(() => runSelfTests(), []);

  // Esperados para UI
  const expectedBreakMs = isWd ? WEEKDAY_ALLOWED_BREAK_MS : SATURDAY_ALLOWED_BREAK_MS;
  const expectedProductiveMs = isWd ? WEEKDAY_EXPECTED_PRODUCTIVE_MS : SATURDAY_DURATION_MS - expectedBreakMs;
  const expectedTotalMs = isWd ? WEEKDAY_EXPECTED_TOTAL_MS : SATURDAY_DURATION_MS;

  return (
    <div className="min-h-screen" style={{ background: "#f8fafc" }}>
      {/* Header */}
      <header className="w-full sticky top-0 z-10 border-b" style={{ background: brand.blue, borderColor: brand.purple }}>
        <div className="max-w-6xl mx-auto flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <div className="w-3 h-8 rounded" style={{ background: brand.yellow }} />
            <h1 className="text-white text-xl font-semibold">UFidelitas — Control de Tiempos</h1>
          </div>
          <nav className="flex gap-2">
            <button
              onClick={() => setTab("registro")}
              className={`px-3 py-1.5 rounded-xl text-sm font-medium ${tab === "registro" ? "bg-white" : "bg-transparent"}`}
              style={{ color: tab === "registro" ? brand.blue : "#e5e7eb", border: `1px solid ${brand.yellow}` }}
            >
              Registro
            </button>
            <button
              onClick={() => setTab("dashboard")}
              className={`px-3 py-1.5 rounded-xl text-sm font-medium ${tab === "dashboard" ? "bg-white" : "bg-transparent"}`}
              style={{ color: tab === "dashboard" ? brand.blue : "#e5e7eb", border: `1px solid ${brand.yellow}` }}
            >
              Dashboard
            </button>
          </nav>
        </div>
      </header>

      {/* Content */}
      <main className="max-w-6xl mx-auto p-4">
        <div className="mb-3 text-sm" style={{ color: brand.purple }}>
          <b>Hoy:</b> {formatDateCR(today)} — <b>Zona horaria:</b> America/Costa_Rica
        </div>

        {tab === "registro" && (
          <section className="grid md:grid-cols-3 gap-4">
            {/* Panel de acceso */}
            <div className="md:col-span-1 p-4 rounded-2xl shadow border" style={{ borderColor: brand.blue, background: "white" }}>
              <h2 className="text-lg font-semibold mb-3" style={{ color: brand.blue }}>
                1) Identifícate
              </h2>

              <label className="text-sm block mb-1">Colaborador</label>
              <select
                className="w-full mb-3 p-2 rounded-xl border"
                style={{ borderColor: brand.cyan }}
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                <option value="">— Selecciona —</option>
                {TEAM.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nombre} ({p.gerente})
                  </option>
                ))}
              </select>

              <label className="text-sm block mb-1">PIN</label>
              <input
                type="password"
                className="w-full mb-3 p-2 rounded-xl border"
                style={{ borderColor: brand.cyan }}
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="****"
              />

              {isSat && (
                <div className="mb-3">
                  <label className="text-sm block mb-1">Horario sábado (3h)</label>
                  <div className="flex gap-2">
                    <label className="flex items-center gap-1 text-sm">
                      <input type="radio" checked={satSlot === "8-11"} onChange={() => setSatSlot("8-11")} /> 08:00–11:00
                    </label>
                    <label className="flex items-center gap-1 text-sm">
                      <input type="radio" checked={satSlot === "9-12"} onChange={() => setSatSlot("9-12")} /> 09:00–12:00
                    </label>
                  </div>
                </div>
              )}

              <div className="text-xs p-2 rounded-lg" style={{ background: "#f1f5f9", color: "#0b1220" }}>
                <b>Reglas:</b> L–V login ≤ 08:00 y salida ≤ 18:00. Breaks permitidos L–V: 01:30 (1h almuerzo + 15m + 15m). Sábado: 3h total, breaks 00:00.
              </div>
            </div>

            {/* Panel de acciones */}
            <div className="md:col-span-2 p-4 rounded-2xl shadow border" style={{ borderColor: brand.blue, background: "white" }}>
              <h2 className="text-lg font-semibold mb-3" style={{ color: brand.blue }}>
                2) Marca tus tiempos
              </h2>

              <div className="flex flex-wrap gap-2 mb-4">
                <StatusButton label="Entrar (Login)" kind="login" disabled={isLoggedIn} />
                <StatusButton label="Productivo" kind="productive" disabled={!isLoggedIn} />
                <StatusButton label="Break mañana" kind="break_am" disabled={!isLoggedIn} />
                <StatusButton label="Almuerzo" kind="lunch" disabled={!isLoggedIn} />
                <StatusButton label="Break tarde" kind="break_pm" disabled={!isLoggedIn} />
                <StatusButton label="Salir (Logout)" kind="logout" disabled={!isLoggedIn} />
              </div>

              <div className="rounded-xl border p-3 text-sm" style={{ borderColor: brand.cyan }}>
                <div className="font-semibold mb-2" style={{ color: brand.purple }}>
                  Estado actual
                </div>
                <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
                  <div className="p-2 rounded-lg" style={{ background: "#f8fafc", border: `1px solid ${brand.cyan}` }}>
                    <div className="text-gray-500">Login a las</div>
                    <div className="font-semibold">{todayUserEvents.find((e) => e.kind === "login") ? formatTimeCR(todayUserEvents.find((e) => e.kind === "login")!.ts) : "—"}</div>
                  </div>
                  <div className="p-2 rounded-lg" style={{ background: "#f8fafc", border: `1px solid ${brand.cyan}` }}>
                    <div className="text-gray-500">Logout a las</div>
                    <div className="font-semibold">{todayUserEvents.find((e) => e.kind === "logout") ? formatTimeCR(todayUserEvents.find((e) => e.kind === "logout")!.ts) : "—"}</div>
                  </div>
                  <div className="p-2 rounded-lg" style={{ background: "#f8fafc", border: `1px solid ${brand.cyan}` }}>
                    <div className="text-gray-500">Productivo</div>
                    <div className="font-semibold">{msToHHMM(productiveMs)}</div>
                  </div>
                  <div className="p-2 rounded-lg" style={{ background: "#f8fafc", border: `1px solid ${brand.cyan}` }}>
                    <div className="text-gray-500">Breaks</div>
                    <div className="font-semibold">{msToHHMM(breakMs)}</div>
                  </div>
                  <div className="p-2 rounded-lg" style={{ background: "#f8fafc", border: `1px solid ${brand.cyan}` }}>
                    <div className="text-gray-500">Esperado (P/B/T)</div>
                    <div className="font-semibold">
                      {msToHHMM(expectedProductiveMs)} / {msToHHMM(expectedBreakMs)} / {msToHHMM(expectedTotalMs)}
                    </div>
                  </div>
                </div>
                <div className="mt-2 text-xs flex flex-wrap gap-2 items-center">
                  {userLate && <span className="px-2 py-0.5 rounded-full" style={{ background: brand.magenta, color: "white" }}>Tardía</span>}
                  {userOvertimeFlag && <span className="px-2 py-0.5 rounded-full" style={{ background: brand.yellow, color: "#0b1220" }}>Exceso (Salida)</span>}
                  {userBreakOverMs > 0 && (
                    <span className="px-2 py-0.5 rounded-full" style={{ background: "#ef4444", color: "white" }}>
                      Exceso Breaks +{msToHHMM(userBreakOverMs)}
                    </span>
                  )}
                </div>

                {/* Historial de eventos del día */}
                <div className="mt-3">
                  <div className="text-sm font-semibold mb-1">Eventos de hoy</div>
                  <div className="text-xs max-h-40 overflow-auto border rounded-lg" style={{ borderColor: brand.cyan }}>
                    {(todayUserEvents.length === 0) && (
                      <div className="p-2 text-gray-500">Sin eventos aún.</div>
                    )}
                    {todayUserEvents.sort((a, b) => a.ts - b.ts).map((e, idx) => (
                      <div key={idx} className="p-2 border-b last:border-b-0" style={{ borderColor: "#e5e7eb" }}>
                        <b>{formatTimeCR(e.ts)}</b> — {labelForKind(e.kind)}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "dashboard" && (
          <section className="p-4 rounded-2xl shadow border" style={{ borderColor: brand.blue, background: "white" }}>
            <h2 className="text-lg font-semibold mb-3" style={{ color: brand.blue }}>Dashboard — Hoy</h2>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm border" style={{ borderColor: brand.cyan }}>
                <thead style={{ background: brand.yellow }}>
                  <tr>
                    <th className="p-2 text-left">Colaborador</th>
                    <th className="p-2 text-left">Gerente</th>
                    <th className="p-2">Login</th>
                    <th className="p-2">Logout</th>
                    <th className="p-2">Productivo</th>
                    <th className="p-2">Breaks</th>
                    <th className="p-2">Total</th>
                    <th className="p-2">Banderas</th>
                    <th className="p-2">Estado</th>
                  </tr>
                </thead>
                <tbody>
                  {board.map((row) => (
                    <tr key={row.user.id} className="border-t" style={{ borderColor: "#e5e7eb" }}>
                      <td className="p-2 font-medium" style={{ color: brand.blue }}>{row.user.nombre}</td>
                      <td className="p-2">{row.user.gerente}</td>
                      <td className="p-2 text-center">{row.loginAt}</td>
                      <td className="p-2 text-center">{row.logoutAt}</td>
                      <td className="p-2 text-center">{msToHHMM(row.prod)}</td>
                      <td className="p-2 text-center">{msToHHMM(row.brk)}</td>
                      <td className="p-2 text-center">{msToHHMM(row.total)}</td>
                      <td className="p-2 text-center">
                        {row.late && <span className="px-2 py-0.5 rounded-full mr-1" style={{ background: brand.magenta, color: "white" }}>Tardía</span>}
                        {row.over && <span className="px-2 py-0.5 rounded-full mr-1" style={{ background: brand.yellow, color: "#0b1220" }}>Exceso Salida</span>}
                        {row.brkOver > 0 && <span className="px-2 py-0.5 rounded-full" style={{ background: "#ef4444", color: "white" }}>Exceso Breaks +{msToHHMM(row.brkOver)}</span>}
                      </td>
                      <td className="p-2 text-center">
                        <span className={`px-2 py-0.5 rounded-full`} style={{ background: row.loggedIn ? brand.cyan : "#e5e7eb", color: row.loggedIn ? "#0b1220" : "#6b7280" }}>
                          {row.loggedIn ? "Conectado" : "Desconectado"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="text-xs mt-3">
              <b>Nota:</b> Los totales se calculan por transiciones de estado registradas durante el día. Reglas sin tolerancia.
            </div>

            {/* Panel de auto-tests */}
            <div className="mt-4 p-3 rounded-xl border" style={{ borderColor: brand.cyan, background: "#f9fafb" }}>
              <div className="font-semibold mb-2" style={{ color: brand.blue }}>Auto-tests</div>
              <ul className="list-disc ml-5 text-xs">
                {tests.map((t, i) => (
                  <li key={i}>
                    <b>{t.pass ? "✅" : "❌"} {t.name}</b> {t.detail ? `— ${t.detail}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        {/* Footer con ayuda */}
        <div className="mt-6 text-xs text-gray-600">
          <details>
            <summary className="cursor-pointer font-medium" style={{ color: brand.blue }}>Cómo desplegar y conectar Firebase (opcional)</summary>
            <ol className="list-decimal ml-5 mt-2 space-y-1">
              <li>Cree un proyecto en Firebase y habilite Firestore (o Realtime Database).</li>
              <li>Copie el <i>firebaseConfig</i> de su proyecto y reemplácelo en <code>firebaseConfig</code> (al inicio).</li>
              <li>En Firestore, la colección <code>time_events</code> se crea al primer guardado.</li>
              <li>Despliegue en Vercel/Netlify. Esta vista puede integrarse en Vite/Next.js.</li>
              <li>Para más seguridad: Google Sign-In limitado a <code>@ufidelitas.ac.cr</code>.</li>
            </ol>
          </details>
        </div>
      </main>
    </div>
  );
}

function labelForKind(k: StatusKind) {
  switch (k) {
    case "login":
      return "Login (entrada)";
    case "productive":
      return "Tiempo productivo";
    case "break_am":
      return "Break mañana";
    case "lunch":
      return "Almuerzo";
    case "break_pm":
      return "Break tarde";
    case "logout":
      return "Logout (salida)";
    default:
      return k;
  }
}
