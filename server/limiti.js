/**
 * Limiti per proteggere il credito di Claude.
 * - letture al giorno per invito (LIMITE_GIORNALIERO, predefinito 20)
 * - letture al giorno in tutto, fra tutti gli inviti (LIMITE_TOTALE_GIORNALIERO, predefinito 100)
 * - tentativi di codice sbagliati per indirizzo (10 ogni 10 minuti)
 *
 * Le letture contate si scrivono in un file (CONTATORE_FILE, predefinito data/letture.json), così un
 * riavvio del server non le azzera. Attenzione: sul piano gratuito di Render il disco si perde quando
 * il server si addormenta; lì il contatore regge solo con un Render Disk o con il piano Starter, e la
 * barriera vera resta il tetto di spesa mensile su console.anthropic.com.
 * I tentativi sbagliati restano in memoria: si azzerano al riavvio, ed è giusto così.
 */
import fs from 'fs';
import path from 'path';

const failures = new Map(); // ip -> [timestamp]

// Il giorno di Roma, non quello di Greenwich: il limite riparte a mezzanotte italiana
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function dailyLimit() {
  return positiveInt(process.env.LIMITE_GIORNALIERO, 20);
}

export function totalLimit() {
  return positiveInt(process.env.LIMITE_TOTALE_GIORNALIERO, 100);
}

function counterFile() {
  return process.env.CONTATORE_FILE || path.join(process.cwd(), 'data', 'letture.json');
}

/** Il contatore del giorno: { day, total, per: { nome: n } }. */
let state = null;

function emptyState() {
  return { day: today(), total: 0, per: {} };
}

/** Legge il file con prudenza: qualunque cosa strana vale come "nessuna lettura". */
export function parseCounter(text, day) {
  try {
    const raw = JSON.parse(text);
    if (!raw || raw.day !== day || typeof raw.per !== 'object' || raw.per === null) return null;
    const per = {};
    for (const [name, n] of Object.entries(raw.per)) {
      const v = Math.floor(Number(n));
      if (typeof name === 'string' && name.length <= 40 && Number.isFinite(v) && v > 0) per[name] = v;
    }
    const total = Math.max(Math.floor(Number(raw.total)) || 0, Object.values(per).reduce((a, b) => a + b, 0));
    return { day, total, per };
  } catch {
    return null;
  }
}

function current() {
  const d = today();
  if (!state) {
    let text = '';
    try {
      text = fs.readFileSync(counterFile(), 'utf8');
    } catch {
      /* primo avvio: nessun file */
    }
    state = parseCounter(text, d) || emptyState();
  }
  if (state.day !== d) state = emptyState();
  return state;
}

function persist() {
  const file = counterFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file); // tutto o niente: un file a metà non esiste mai
  } catch (err) {
    console.warn('Contatore delle letture non salvato su disco:', err?.code || err?.message || err);
  }
}

/** Prenota una lettura per questo invito. */
export function takeQuota(name) {
  const limit = dailyLimit();
  const s = current();
  const used = s.per[name] || 0;
  if (used >= limit) return { ok: false, limit, left: 0, reason: 'invito' };
  if (s.total >= totalLimit()) return { ok: false, limit, left: 0, reason: 'totale' };
  s.per[name] = used + 1;
  s.total += 1;
  persist();
  return { ok: true, limit, left: limit - used - 1 };
}

/** Restituisce la lettura se la chiamata a Claude non è andata a buon fine. */
export function giveBackQuota(name) {
  const s = current();
  if ((s.per[name] || 0) > 0) {
    s.per[name] -= 1;
    s.total = Math.max(0, s.total - 1);
    persist();
  }
}

export function quotaLeft(name) {
  const s = current();
  const byInvite = dailyLimit() - (s.per[name] || 0);
  const byTotal = totalLimit() - s.total;
  return Math.max(0, Math.min(byInvite, byTotal));
}

/** Per le prove: dimentica il contatore in memoria (al prossimo uso rilegge il file). */
export function _resetForTests() {
  state = null;
  failures.clear();
}

const WINDOW = 10 * 60 * 1000;
const MAX_FAILURES = 10;
const MAX_TRACKED = 5000;

export function tooManyFailures(ip) {
  const now = Date.now();
  const list = (failures.get(ip) || []).filter((t) => now - t < WINDOW);
  if (list.length) failures.set(ip, list);
  else failures.delete(ip);
  return list.length >= MAX_FAILURES;
}

export function recordFailure(ip) {
  const list = failures.get(ip) || [];
  list.push(Date.now());
  failures.set(ip, list.slice(-MAX_FAILURES));
  // indirizzi inventati non devono riempire la memoria
  if (failures.size > MAX_TRACKED) failures.delete(failures.keys().next().value);
}
