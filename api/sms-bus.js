import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { applyMarkup, saleCoversCost, profitFloorNgn } from '../lib/pricing.js';
import { sendPushToUser } from '../lib/push.js';
import { handleMjMails } from '../lib/mj-mails.js';
import { handleVirtualSmsRental } from '../lib/virtualsms-rental.js';
import { debitWallet, refundWalletDebit } from '../lib/wallet.js';
import { WALLET_USD_RATE } from '../lib/wallet-rate.js';

// GotSMS signs the exact request bytes. Disable automatic parsing so webhook HMAC
// verification receives the original body; other actions parse through readBody().
export const config = { api: { bodyParser: false } };

/**
 * SMS-BUS integration — OTP (with reuse) + long-term rentals.
 *
 * Env: SMSBUS_API_TOKEN (or SMS_BUS_TOKEN), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *
 * OTP (https://sms-bus.com/api/control):
 *   GET  ?action=balance
 *   GET  ?action=countries
 *   GET  ?action=projects
 *   GET  ?action=prices&country_id=
 *   POST ?action=order   { country_id, project_id, reuse? }
 *   POST ?action=check   { order_id }          // request_id
 *   POST ?action=cancel  { order_id }
 *   POST ?action=reuse   { country_id, project_id, mobile_number }
 *
 * Rent (https://api.sms-bus.com):
 *   GET  ?action=rent_areas
 *   GET  ?action=rent_prices&area_code=
 *   POST ?action=rent_order  { area_code, time }  // time = months
 *   GET  ?action=rent_sms&order_id= | mobile_number=
 *   POST ?action=rent_renew  { area_code, mobile_number, time }
 *   POST ?action=rent_cancel { order_id }  // provider must accept; then wallet credit
 */


/** Fire-and-forget phone push (works even if user is not in the app, if they opted in). */
/** Format phone like +1 240-348-6504 for lock-screen title */
function formatPushPhone(phone) {
  const raw = String(phone || '').replace(/[^\d+]/g, '');
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return '+1 ' + digits.slice(1, 4) + '-' + digits.slice(4, 7) + '-' + digits.slice(7);
  }
  if (digits.length === 10) {
    return '+1 ' + digits.slice(0, 3) + '-' + digits.slice(3, 6) + '-' + digits.slice(6);
  }
  if (raw.startsWith('+')) return raw;
  return digits ? ('+' + digits) : String(phone || '').trim();
}

/**
 * Native SMS-style push:
 * Title = phone number
 * Body  = full SMS text (or "Your code: …" when only OTP is known)
 */
function buildSmsCodePush({ phone, body, code, service }) {
  const title = formatPushPhone(phone) || 'New SMS';
  let text = String(body || '').replace(/\s+/g, ' ').trim();
  const otp = String(code || '').trim() || extractRentOtp(text);
  if (!text && otp) {
    const svc = String(service || '').replace(/\s*·.*$/, '').trim();
    if (/whatsapp/i.test(svc)) text = 'Your WhatsApp code: ' + otp + "\nDon't share this code with others";
    else if (/telegram/i.test(svc)) text = 'Your Telegram code: ' + otp;
    else if (svc) text = 'Your ' + svc + ' code: ' + otp;
    else text = 'Your code: ' + otp;
  }
  if (!text) text = 'New message received. Open inbox to read it.';
  // Keep lock-screen readable
  if (text.length > 220) text = text.slice(0, 217) + '…';
  return { title, body: text };
}

async function notifyUserPush(userId, title, body, url, type) {
  if (!userId) return;
  try {
    let t = String(title || 'Update').trim();
    // Never ship bare app name as notification title (causes "MJ HUB from MJ HUB" on iOS)
    if (!t || /^mj\s*hub$/i.test(t)) t = 'Update';
    t = t.replace(/\s*from\s*MJ\s*HUB\s*/gi, '').trim() || 'Update';
    let b = String(body || '').trim();
    b = b.replace(/\s*from\s*MJ\s*HUB\s*/gi, '').trim();
    await sendPushToUser(supabase, userId, {
      title: t.slice(0, 80),
      body: b.slice(0, 240),
      url: url || '/dashboard.html',
      type: String(type || 'activity').slice(0, 40)
    });
  } catch (e) {
    console.warn('[push]', e?.message || e);
  }
}

const OTP_BASE = 'https://sms-bus.com/api/control';
const RENT_BASE = 'https://api.sms-bus.com';

const RENT_AREA_COUNTRY = {
  US: 'United States', USA: 'United States', CA: 'Canada', GB: 'United Kingdom', UK: 'United Kingdom',
  AU: 'Australia', DE: 'Germany', FR: 'France', NL: 'Netherlands', SE: 'Sweden', NO: 'Norway',
  FI: 'Finland', DK: 'Denmark', PL: 'Poland', ES: 'Spain', IT: 'Italy', IE: 'Ireland',
  NZ: 'New Zealand', PH: 'Philippines', ID: 'Indonesia', MY: 'Malaysia', SG: 'Singapore',
  TH: 'Thailand', VN: 'Vietnam', IN: 'India', PK: 'Pakistan', BD: 'Bangladesh', NG: 'Nigeria',
  ZA: 'South Africa', KE: 'Kenya', GH: 'Ghana', BR: 'Brazil', MX: 'Mexico', AR: 'Argentina',
  CL: 'Chile', CO: 'Colombia', PE: 'Peru', RU: 'Russia', UA: 'Ukraine', TR: 'Turkey',
  AE: 'United Arab Emirates', SA: 'Saudi Arabia', IL: 'Israel', JP: 'Japan', KR: 'South Korea',
  CN: 'China', HK: 'Hong Kong', TW: 'Taiwan'
};

function extractRentOtp(body) {
  const s = String(body || '');
  if (!s) return '';
  let hit = s.match(/\b(\d{3}[-\s]\d{3})\b/);
  if (hit) return hit[1].replace(/\s+/g, '-');
  hit = s.match(/(?:code|otp|pin|confirmation)[:\s]*([0-9][0-9\-\s]{3,14})/i);
  if (hit) {
    let v = hit[1].replace(/\s+/g, '');
    if (/^\d{6}$/.test(v)) v = v.slice(0, 3) + '-' + v.slice(3);
    return v;
  }
  hit = s.match(/\b(\d{4,8})\b/);
  return hit ? hit[1] : '';
}
function normalizeRentMsg(m) {
  if (!m) return null;
  const body = String(m.body || m.content || m.text || m.message || '').trim();
  if (!body) return null;
  let code = String(m.code || '').trim() || extractRentOtp(body);
  return {
    body,
    code,
    received_at: m.received_at || m.receive_at || m.time || m.created_at || new Date().toISOString(),
    from: m.from || m.sender || 'SMS'
  };
}
function mergeRentInbox(existing, incoming) {
  const map = new Map();
  const add = (m) => {
    const n = normalizeRentMsg(m);
    if (!n) return;
    const key = n.body.replace(/\s+/g, ' ').toLowerCase();
    const prev = map.get(key);
    if (!prev) map.set(key, n);
    else {
      if (!prev.code && n.code) prev.code = n.code;
      if (n.received_at && prev.received_at) {
        if (Date.parse(n.received_at) < Date.parse(prev.received_at)) prev.received_at = n.received_at;
      } else if (n.received_at && !prev.received_at) prev.received_at = n.received_at;
      map.set(key, prev);
    }
  };
  (existing || []).forEach(add);
  (incoming || []).forEach(add);
  return Array.from(map.values()).sort((a, b) => {
    const tb = Date.parse(b.received_at || 0) || 0;
    const ta = Date.parse(a.received_at || 0) || 0;
    if (tb !== ta) return tb - ta;
    return String(b.body).localeCompare(String(a.body));
  });
}
function parseRentInboxNotes(notes) {
  try {
    const s = String(notes || '').trim();
    if (!s) return [];
    if (s.startsWith('{') && s.includes('"inbox"')) {
      const o = JSON.parse(s);
      return Array.isArray(o.inbox) ? o.inbox : [];
    }
    if (s.startsWith('[')) {
      const a = JSON.parse(s);
      return Array.isArray(a) ? a : [];
    }
    const m = s.match(/\{"inbox"\s*:\s*\[[\s\S]*\]\s*\}/);
    if (m) {
      const o = JSON.parse(m[0]);
      return Array.isArray(o.inbox) ? o.inbox : [];
    }
  } catch (_) {}
  return [];
}
function packRentInboxNotes(messages, prevNotes) {
  const inbox = mergeRentInbox([], messages).slice(0, 100);
  const payload = JSON.stringify({ inbox });
  const prev = String(prevNotes || '').trim();
  if (prev && !prev.startsWith('{') && !prev.startsWith('[')) {
    return prev.split('\n')[0].slice(0, 200) + '\n' + payload;
  }
  return payload;
}

function rentCountryName(areaCode, fallback) {
  const a = String(areaCode || '').toUpperCase().trim();
  if (RENT_AREA_COUNTRY[a]) return RENT_AREA_COUNTRY[a];
  const f = String(fallback || '').trim();
  if (f && f.length > 3) return f; // already a full name
  return a || f || 'Unknown';
}



/** Default monthly rental sell prices (NGN) by country — admin can override via number_services source=smsbus_rent */
const RENT_DEFAULT_MONTHLY_NGN = {
  US: 11000, USA: 11000, 'UNITED STATES': 11000,
  CA: 10000, CANADA: 10000,
  GB: 15000, UK: 15000, GBR: 15000, 'UNITED KINGDOM': 15000, 'GREAT BRITAIN': 15000
};
function rentDefaultMonthlyNgn(areaCode, title) {
  const code = String(areaCode || '').trim().toUpperCase();
  const name = String(title || '').trim().toUpperCase();
  if (RENT_DEFAULT_MONTHLY_NGN[code] != null) return RENT_DEFAULT_MONTHLY_NGN[code];
  if (RENT_DEFAULT_MONTHLY_NGN[name] != null) return RENT_DEFAULT_MONTHLY_NGN[name];
  // fuzzy title match
  if (/\bUNITED STATES\b|\bUSA\b/.test(name)) return 11000;
  if (/\bCANADA\b/.test(name)) return 10000;
  if (/\bUNITED KINGDOM\b|\bGREAT BRITAIN\b|\bUK\b|\bENGLAND\b/.test(name)) return 15000;
  if (code === '1' || code.startsWith('US')) return 11000;
  return null;
}
async function rentAdminMonthlyOverrides() {
  try {
    const { data } = await supabase
      .from('number_services')
      .select('service_id, sell_price, price, price_ngn, hidden, admin_hidden')
      .eq('source', 'smsbus_rent')
      .limit(500);
    const map = {};
    for (const row of data || []) {
      const id = String(row.service_id || '').toUpperCase();
      if (!id) continue;
      const p = Number(row.sell_price ?? row.price_ngn ?? row.price);
      if (p > 0) map[id] = Math.round(p);
    }
    return map;
  } catch (_) {
    return {};
  }
}

/**
 * Resolve a rental quote exclusively from the live SMS-BUS catalogue.
 * Browser-supplied quoted_usd / quoted_price_ngn are never supplier-cost inputs.
 * Fail closed when the supplier price is missing or the configured sell price
 * would put MJ HUB below its authoritative wallet FX cost.
 */
async function resolveSmsBusRentQuote(areaCode, months) {
  const areasRes = await smsbusGet(RENT_BASE, '/v1/rent/list/area');
  if (!busOk(areasRes.data)) {
    return { ok: false, code: 'SUPPLIER_PRICE_UNAVAILABLE', message: 'The current supplier price could not be verified. No charge was made.' };
  }
  const raw = areasRes.data.data;
  const list = Array.isArray(raw) ? raw : Object.values(raw || {});
  const hit = list.find((a) => String(a?.area_code || '').toUpperCase() === areaCode);
  if (!hit) {
    return { ok: false, code: 'AREA_UNAVAILABLE', message: 'This rental area is not currently available. Refresh and try again.' };
  }
  // Supplier stock is authoritative for whether a country can be offered.
  // Do not accept a rental request when the live area list reports zero stock.
  const availableStock = Number(hit.total);
  if (!Number.isFinite(availableStock) || availableStock <= 0) {
    return { ok: false, code: 'AREA_OUT_OF_STOCK', message: 'This rental country is currently out of stock. No charge was made.' };
  }
  const unitCents = Number(hit.unit_price);
  const unitUsd = unitCents / 100;
  const minMonth = Math.max(1, Math.floor(Number(hit.min_month) || 1));
  if (!Number.isFinite(unitCents) || unitCents <= 0 || !Number.isFinite(unitUsd)) {
    return { ok: false, code: 'SUPPLIER_PRICE_UNAVAILABLE', message: 'The current supplier price could not be verified. No charge was made.' };
  }
  if (!Number.isInteger(months) || months < minMonth || months > 24) {
    return { ok: false, code: 'INVALID_RENTAL_DURATION', message: `Choose a rental duration between ${minMonth} and 24 months.` };
  }
  const areaTitle = hit.area_title || hit.area_name || '';
  const adminMap = await rentAdminMonthlyOverrides();
  const adminMonthly = Number(adminMap[areaCode] || 0);
  const defaultMonthly = rentDefaultMonthlyNgn(areaCode, areaTitle);
  const monthlyNgn = adminMonthly > 0
    ? adminMonthly
    : (defaultMonthly > 0 ? defaultMonthly : applyMarkup(unitUsd));
  const price = Math.round(monthlyNgn * months);
  const supplierUsd = unitUsd * months;
  if (!(price > 0) || !saleCoversCost(price, supplierUsd, WALLET_USD_RATE)) {
    return {
      ok: false,
      code: 'PRICE_UNDER_COST',
      message: 'This rental is temporarily unavailable because its configured price is below the current supplier cost. No charge was made.'
    };
  }
  return { ok: true, areaTitle, unitUsd, supplierUsd, minMonth, price, supplierArea: hit };
}

const TOKEN = process.env.SMSBUS_API_TOKEN || process.env.SMS_BUS_TOKEN || '';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Verify the account password on the server before allowing an irreversible rental transfer.
// Supabase Auth performs the password check and applies the project's configured abuse controls.
async function verifySmsBusRentTransferPassword(userId, password, captchaToken) {
  const secret = String(password || '');
  if (!secret) return { ok: false, code: 'missing_password' };
  const { data: account, error: accountError } = await supabase.auth.admin.getUserById(userId);
  const email = account?.user?.email;
  if (accountError || !email) return { ok: false, code: 'account_email_unavailable' };
  const anonKey = process.env.SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF0Y3pvZGxsam1sYXl2bGR4Zm12Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwNzUyMzgsImV4cCI6MjEwMDY1MTIzOH0.ufthD-p7BmeD_B7xyuMM6PNPL8DmcL4AtRYgg-MuoLI';
  try {
    const response = await fetch(
      process.env.SUPABASE_URL + '/auth/v1/token?grant_type=password',
      {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: String(email).trim().toLowerCase(),
          password: secret,
          // Match Supabase JS signInWithPassword({ options: { captchaToken } }).
          // GoTrue expects CAPTCHA inside gotrue_meta_security, not at the JSON root.
          ...(captchaToken ? {
            gotrue_meta_security: { captcha_token: String(captchaToken) }
          } : {})
        })
      }
    );
    const result = await response.json().catch(() => ({}));
    const returnedUserId = result?.user?.id || result?.data?.user?.id;
    if (response.ok && returnedUserId === userId) return { ok: true };
    // Supabase Auth may return CAPTCHA failures as HTTP 400 without a stable error_code.
    // Log only sanitized error metadata: never log the password, email, CAPTCHA token, or response body.
    const errorCode = String(result?.code || result?.error_code || result?.error || '');
    const errorReason = String(result?.msg || result?.message || result?.error_description || '');
    const diagnostic = [errorCode, errorReason].join(' ').slice(0, 240);
    if (/captcha|turnstile|challenge/i.test(diagnostic)) {
      console.warn('[smsbus_rent_transfer] Supabase CAPTCHA verification rejected', {
        status: response.status, code: errorCode || null, reason: errorReason.slice(0, 180)
      });
      return { ok: false, code: 'captcha_failed', status: response.status };
    }
    if (/invalid login credentials|invalid_credentials/i.test(diagnostic)) {
      return { ok: false, code: 'invalid_credentials', status: response.status };
    }
    console.warn('[smsbus_rent_transfer] Supabase Auth rejected password verification', {
      status: response.status, code: errorCode || null, reason: errorReason.slice(0, 180)
    });
    return { ok: false, code: 'auth_rejected', status: response.status };
  } catch (_) {
    return { ok: false, code: 'auth_request_failed' };
  }
}


// ---------- GotSMS (USA physical SIM rentals) — folded in to stay within Vercel 12-function limit ----------

function assertSmsSaleCoversCost(priceNgn, supplierUsd) {
  const rate = 1450;
  const cost = Number(supplierUsd) * rate;
  const sale = Number(priceNgn);
  if (!(sale > 0)) return { ok: false, message: 'Price unavailable. Refresh and try again.' };
  if (Number(supplierUsd) > 0 && Number.isFinite(cost) && sale + 0.01 < cost) {
    return { ok: false, message: 'This number is mispriced. Please refresh or contact support.', code: 'PRICE_UNDER_COST' };
  }
  return { ok: true };
}

const GOTSMS_BASE = 'https://app.gotsms.com';

const GOTSMS_TOKEN = process.env.GOTSMS_API_TOKEN || process.env.GOT_SMS_TOKEN || '';
/** HMAC secret from PUT /api/webhook response — store as GOTSMS_WEBHOOK_SECRET in Vercel */
const GOTSMS_WEBHOOK_SECRET = process.env.GOTSMS_WEBHOOK_SECRET || process.env.GOT_SMS_WEBHOOK_SECRET || '';

async function readRawBody(req) {
  if (typeof req.rawBody === 'string' && req.rawBody) return req.rawBody;
  if (Buffer.isBuffer(req.rawBody) && req.rawBody.length) return req.rawBody.toString('utf8');
  if (req.rawBody instanceof Uint8Array && req.rawBody.length) return Buffer.from(req.rawBody).toString('utf8');
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  // Body may already be parsed by the runtime — stream if still available
  if (req.readable && !req.readableEnded && req.body == null) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }
  // A parsed object is not the signed raw payload. Never reconstruct JSON for HMAC verification.
  return '';
}

function gotsmsVerifyWebhookSignature(rawBody, headers) {
  const secret = GOTSMS_WEBHOOK_SECRET;
  if (!secret) return { ok: false, reason: 'no_secret' };
  const h = headers || {};
  const lower = {};
  for (const k of Object.keys(h)) lower[String(k).toLowerCase()] = h[k];
  const sig = String(lower['x-gotsms-signature'] || '').trim();
  const ts = String(lower['x-gotsms-timestamp'] || '').trim();
  if (!sig || !ts) return { ok: false, reason: 'missing_headers' };
  if (!/^\d+$/.test(ts) || !Number.isSafeInteger(Number(ts))) return { ok: false, reason: 'invalid_timestamp' };
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(ts));
  if (age > 300) return { ok: false, reason: 'stale_timestamp' };
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(String(ts) + '.' + String(rawBody || '')).digest('hex');
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  } catch (_) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true };
}

/** Find our number_orders row for a GotSMS rent UUID (idempotency_key = gotsms-{rentId}). */
async function gotsmsFindOrderByRentId(rentId) {
  const key = `gotsms-${String(rentId || '').trim()}`;
  if (key === 'gotsms-') return null;
  const { data, error } = await supabase
    .from('number_orders')
    .select('id, user_id, customer_id, order_id, phone_number, service_name, status, notes, code, price, refunded, idempotency_key')
    .eq('source', 'gotsms')
    .eq('idempotency_key', key)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function gotsmsFindOrderByPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  // Match last 10 digits (US numbers)
  const tail = digits.length > 10 ? digits.slice(-10) : digits;
  const { data, error } = await supabase
    .from('number_orders')
    .select('id, user_id, customer_id, order_id, phone_number, service_name, status, notes, code, price, refunded, idempotency_key')
    .eq('source', 'gotsms')
    .order('created_at', { ascending: false })
    .limit(40);
  if (error) throw error;
  const rows = data || [];
  const matches = rows.filter((r) => {
    const p = String(r.phone_number || '').replace(/\D/g, '');
    return p && (p === digits || p.endsWith(tail) || digits.endsWith(p));
  });
  // Phone-only correlation is safe only when exactly one order matches.
  // Reused numbers can have multiple rentals; never attach an SMS to an arbitrary latest row.
  return matches.length === 1 ? matches[0] : null;
}

async function gotsmsWebhookUpdateOrder(orderId, patch) {
  const { error } = await supabase.from('number_orders').update(patch).eq('id', orderId);
  if (error) throw error;
}

function gotsmsNotesMeta(notes) {
  try {
    const s = String(notes || '').trim();
    if (s.startsWith('{')) {
      const o = JSON.parse(s);
      return {
        ...o,
        inbox: Array.isArray(o.inbox) ? o.inbox : parseRentInboxNotes(notes),
        wh_ids: Array.isArray(o.wh_ids) ? o.wh_ids.map(String) : [],
        linked_rent_ids: Array.isArray(o.linked_rent_ids) ? o.linked_rent_ids.map(String) : [],
        multi: !!o.multi,
        services: Array.isArray(o.services) ? o.services : []
      };
    }
  } catch (_) {}
  return { inbox: parseRentInboxNotes(notes), wh_ids: [], linked_rent_ids: [], multi: false, services: [] };
}

function gotsmsSerializeNotes(meta) {
  const m = meta || {};
  return JSON.stringify({
    ...m,
    inbox: Array.isArray(m.inbox) ? m.inbox : [],
    wh_ids: Array.isArray(m.wh_ids) ? m.wh_ids.map(String) : [],
    linked_rent_ids: Array.isArray(m.linked_rent_ids) ? m.linked_rent_ids.map(String) : [],
    multi: !!m.multi,
    services: Array.isArray(m.services) ? m.services : []
  });
}

/** All supplier rent IDs for this number/multi-pack (wake, cancel, renew, inbox). */
async function gotsmsResolveLinkedRentIds(userId, rentId, order) {
  const ids = new Set();
  if (rentId) ids.add(String(rentId));
  const meta = gotsmsNotesMeta(order && order.notes);
  (meta.linked_rent_ids || []).forEach((x) => { if (x) ids.add(String(x)); });
  // Same-phone siblings only if explicitly multi-linked in notes (avoid random extra rent ids)
  try {
    if (order && order.phone_number && (meta.multi || (meta.linked_rent_ids || []).length)) {
      const { data: sibs } = await supabase
        .from('number_orders')
        .select('idempotency_key, notes')
        .eq('user_id', userId)
        .eq('source', 'gotsms')
        .eq('phone_number', order.phone_number)
        .limit(10);
      for (const s of sibs || []) {
        const sm = gotsmsNotesMeta(s.notes);
        if (!sm.multi && !(sm.linked_rent_ids || []).length) continue;
        const k = String(s.idempotency_key || '');
        if (k.startsWith('gotsms-')) ids.add(k.slice(7));
        (sm.linked_rent_ids || []).forEach((x) => { if (x) ids.add(String(x)); });
      }
    }
  } catch (_) {}
  return [...ids].filter(Boolean);
}

function gotsmsPackNotes(inbox, whIds, extraMeta = {}) {
  const ids = (whIds || []).map(String).slice(-80);
  return gotsmsSerializeNotes({
    ...(extraMeta || {}),
    inbox: mergeRentInbox([], inbox || []).slice(0, 100),
    wh_ids: ids
  });
}

// State webhooks may arrive out of order. Keep the newest provider event time
// so an older rent.online / rent.renewed / rent.ended delivery cannot regress state.
function gotsmsAcceptRentStateEvent(meta, payload) {
  const incoming = Date.parse(String(payload?.created_at || payload?.data?.created_at || ''));
  const previous = Date.parse(String(meta?.rent_state_event_at || ''));
  if (!Number.isFinite(incoming) || incoming <= 0) return true;
  if (Number.isFinite(previous) && previous > 0 && incoming < previous) return false;
  meta.rent_state_event_at = new Date(incoming).toISOString();
  return true;
}

/**
 * GotSMS webhook (beta): POST events with HMAC signature.
 * Docs: https://app.gotsms.com
 * Endpoint: POST /api/sms-bus?action=gotsms_webhook
 */
async function gotsmsHandleWebhook(req, res) {
  const raw = await readRawBody(req);
  const headers = req.headers || {};
  const verify = gotsmsVerifyWebhookSignature(raw, headers);
  if (!verify.ok) {
    console.warn('[gotsms webhook] reject', verify.reason);
    // Always 2xx only after accept — failed auth → 401 so they retry? Docs say non-2xx retries.
    // Invalid signature should NOT retry forever with bad secret — return 401.
    return json(res, 401, { success: false, message: 'Invalid webhook signature' });
  }

  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : (typeof req.body === 'object' ? req.body : {});
  } catch (_) {
    payload = typeof req.body === 'object' && req.body ? req.body : {};
  }

  const event = String(
    payload.event ||
    headers['x-gotsms-event'] ||
    headers['X-GotSMS-Event'] ||
    ''
  ).trim();
  const deliveryId = String(
    payload.id ||
    headers['x-gotsms-delivery'] ||
    headers['X-GotSMS-Delivery'] ||
    ''
  ).trim();
  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};

  // webhook.test — acknowledge
  if (event === 'webhook.test') {
    return json(res, 200, { success: true, message: 'ok', event });
  }

  const rentId = String(data.rent_id || data.rentId || '').trim();
  const phone = data.phone || data.to || '';

  try {
    if (event === 'message.received') {
      let order = rentId ? await gotsmsFindOrderByRentId(rentId) : null;
      if (!order && !rentId && phone) order = await gotsmsFindOrderByPhone(phone);
      if (!order) {
        console.warn('[gotsms webhook] message.received no order', { rentId, phone: String(phone).slice(0, 6) });
        return json(res, 200, { success: true, ignored: true, reason: 'order_not_found' });
      }

      const meta = gotsmsNotesMeta(order.notes);
      if (deliveryId && meta.wh_ids.includes(deliveryId)) {
        return json(res, 200, { success: true, duplicate: true });
      }
      if (deliveryId) meta.wh_ids.push(deliveryId);

      const msg = {
        body: String(data.body || data.text || data.message || data.content || '').trim(),
        code: String(data.code || '').trim(),
        from: data.from || data.sender || 'SMS',
        received_at: data.received_at || payload.created_at || new Date().toISOString()
      };
      if (!msg.code && msg.body) msg.code = extractRentOtp(msg.body);
      const inbox = mergeRentInbox(meta.inbox, [msg]);
      const notes = gotsmsPackNotes(inbox, meta.wh_ids, meta);

      const patch = { notes };
      // SMS receipt is usage, not rental completion. Keep the timed rental active
      // until its saved expiry; only mark it completed when that expiry has passed.
      const currentStatus = String(order.status || '').toLowerCase();
      const terminalWalletState = ['refunded', 'cancelled', 'canceled'].includes(currentStatus) || !!order.refunded;
      if (terminalWalletState) {
        // A late webhook must never attach a code to an already-refunded rental.
        return json(res, 200, { success: true, ignored: true, reason: 'terminal_order' });
      }
      const sn = String(order.service_name || '');
      if (!/sms\s*received/i.test(sn)) patch.service_name = (sn || 'USA rental') + ' · SMS received';
      const expiryMs = order.code ? Date.parse(String(order.code)) : 0;
      if (!terminalWalletState && gotsmsIs15MinuteRental(order)) {
        // The 15-minute product is a one-time OTP rental: receiving the code
        // completes it immediately instead of keeping the rental active.
        patch.status = 'completed';
      } else if (!terminalWalletState && Number.isFinite(expiryMs) && expiryMs > Date.now()) {
        patch.status = 'active';
      } else if (!terminalWalletState && Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs <= Date.now()) {
        patch.status = 'completed';
      }
      await gotsmsWebhookUpdateOrder(order.id, patch);
      if (patch.status === 'completed') {
        const rentIdForTx = String(order.idempotency_key || '').replace(/^gotsms-/, '');
        if (rentIdForTx) await gotsmsSetPurchaseTxStatus(order.user_id, rentIdForTx, ['pending'], 'completed');
      }
      {
        const push = buildSmsCodePush({
          phone: order.phone_number,
          body: msg.body,
          code: msg.code,
          service: order.service_name
        });
        await notifyUserPush(order.user_id, push.title, push.body, '/sms-history.html', 'sms_code');
      }
      return json(res, 200, { success: true, event, order_id: order.id });
    }

    if (event === 'rent.online') {
      let order = rentId ? await gotsmsFindOrderByRentId(rentId) : null;
      if (!order && phone) order = await gotsmsFindOrderByPhone(phone);
      if (!order) return json(res, 200, { success: true, ignored: true });
      const meta = gotsmsNotesMeta(order.notes);
      if (deliveryId && meta.wh_ids.includes(deliveryId)) return json(res, 200, { success: true, duplicate: true });
      if (deliveryId) meta.wh_ids.push(deliveryId);
      if (!gotsmsAcceptRentStateEvent(meta, payload)) {
        return json(res, 200, { success: true, ignored: true, reason: 'stale_event' });
      }
      const patch = { notes: gotsmsPackNotes(meta.inbox, meta.wh_ids, meta) };
      const terminalWalletState = ['expired', 'finished', 'cancelled', 'canceled', 'refunded'].includes(String(order.status || '').toLowerCase()) || order.refunded;
      if (!terminalWalletState && (data.wake_till || data.active_till)) patch.code = String(data.wake_till || data.active_till);
      if (terminalWalletState) {
        // do not resurrect cancelled
      } else if (order.status !== 'completed') {
        patch.status = 'active';
      }
      await gotsmsWebhookUpdateOrder(order.id, patch);
      return json(res, 200, { success: true, event });
    }

    if (event === 'rent.renewed') {
      let order = rentId ? await gotsmsFindOrderByRentId(rentId) : null;
      if (!order) return json(res, 200, { success: true, ignored: true });
      const meta = gotsmsNotesMeta(order.notes);
      if (deliveryId && meta.wh_ids.includes(deliveryId)) return json(res, 200, { success: true, duplicate: true });
      if (deliveryId) meta.wh_ids.push(deliveryId);
      if (!gotsmsAcceptRentStateEvent(meta, payload)) {
        return json(res, 200, { success: true, ignored: true, reason: 'stale_event' });
      }
      const currentStatus = String(order.status || '').toLowerCase();
      const terminalWalletState = ['refunded', 'cancelled', 'canceled'].includes(currentStatus) || !!order.refunded;
      const incomingTill = data.active_till ? Date.parse(String(data.active_till)) : 0;
      const storedTill = order.code ? Date.parse(String(order.code)) : 0;
      const newerExpiry = incomingTill > 0 && (!storedTill || incomingTill > storedTill + 60000);
      const patch = { notes: gotsmsPackNotes(meta.inbox, meta.wh_ids, meta) };
      if (!terminalWalletState && (currentStatus === 'active' || newerExpiry)) {
        patch.status = currentStatus === 'completed' ? 'completed' : 'active';
      } else if (currentStatus === 'completed') {
        patch.status = 'completed';
      }
      if (!terminalWalletState && newerExpiry) patch.code = new Date(incomingTill).toISOString();
      await gotsmsWebhookUpdateOrder(order.id, patch);
      return json(res, 200, { success: true, event });
    }

    if (event === 'rent.renewal_failed') {
      let order = rentId ? await gotsmsFindOrderByRentId(rentId) : null;
      if (!order) return json(res, 200, { success: true, ignored: true });
      const meta = gotsmsNotesMeta(order.notes);
      if (deliveryId && meta.wh_ids.includes(deliveryId)) return json(res, 200, { success: true, duplicate: true });
      if (deliveryId) meta.wh_ids.push(deliveryId);
      if (!gotsmsAcceptRentStateEvent(meta, payload)) {
        return json(res, 200, { success: true, ignored: true, reason: 'stale_event' });
      }
      // Flag in notes only — no wallet change (supplier-side balance). Preserve all metadata.
      meta.renewal_failed_at = payload.created_at || new Date().toISOString();
      await gotsmsWebhookUpdateOrder(order.id, {
        notes: gotsmsSerializeNotes(meta)
      });
      await notifyUserPush(
        order.user_id,
        'Auto-renew failed',
        'Top up your wallet so this number can renew. Open Number History for details.',
        '/deposit.html',
        'sms_renew'
      );
      return json(res, 200, { success: true, event });
    }

    if (event === 'rent.ended') {
      let order = rentId ? await gotsmsFindOrderByRentId(rentId) : null;
      if (!order && phone) order = await gotsmsFindOrderByPhone(phone);
      if (!order) return json(res, 200, { success: true, ignored: true });
      const meta = gotsmsNotesMeta(order.notes);
      if (deliveryId && meta.wh_ids.includes(deliveryId)) return json(res, 200, { success: true, duplicate: true });
      if (deliveryId) meta.wh_ids.push(deliveryId);
      if (!gotsmsAcceptRentStateEvent(meta, payload)) {
        return json(res, 200, { success: true, ignored: true, reason: 'stale_event' });
      }
      const currentStatus = String(order.status || '').toLowerCase();
      if (order.refunded || ['refunded', 'cancelled', 'canceled'].includes(currentStatus)) {
        return json(res, 200, { success: true, ignored: true, reason: 'terminal_wallet_state' });
      }

      // A short timed rental must remain active for its full purchased window.
      // Some provider "rent.ended" events can arrive after the first SMS rather
      // than at the actual expiry, so do not let that event close a 15-minute
      // rental while its locally saved expiry is still in the future.
      const savedExpiryMs = order.code ? Date.parse(String(order.code)) : 0;
      if (gotsmsIs15MinuteRental(order) && Number.isFinite(savedExpiryMs) && savedExpiryMs > Date.now()) {
        await gotsmsWebhookUpdateOrder(order.id, {
          notes: gotsmsPackNotes(meta.inbox, meta.wh_ids, meta),
          status: 'active'
        });
        return json(res, 200, {
          success: true, event, status: 'active',
          ignored: true, reason: '15_minute_rental_still_within_purchased_window'
        });
      }

      let supplierMessagesVerified = false;
      let supplierHasSms = false;
      const checkRentId = rentId || String(order.idempotency_key || '').replace(/^gotsms-/, '');
      if (checkRentId) {
        try {
          const msgG = await gotsmsFetch(`/api/numbers/${encodeURIComponent(checkRentId)}/messages`);
          if (msgG.ok) {
            const msgs = (msgG.data && (msgG.data.data || msgG.data.messages || msgG.data)) || null;
            if (Array.isArray(msgs)) {
              supplierHasSms = msgs.length > 0;
              supplierMessagesVerified = true;
            }
          }
        } catch (e) {
          console.warn('[gotsms webhook] supplier SMS verification failed; auto-refund disabled', e?.message || e);
        }
      }
      const hadSms = /sms\s*received/i.test(String(order.service_name || ''))
        || order.status === 'completed'
        || (meta.inbox && meta.inbox.length > 0)
        || supplierHasSms;

      // Paid multi/primary only — skip ₦0 linked rows for wallet credit
      const orderPrice = Number(order.price) || 0;
      const alreadyRefunded = !!(order.refunded || ['refunded', 'cancelled', 'canceled'].includes(String(order.status || '').toLowerCase()));

      let nextStatus = hadSms ? 'completed' : 'expired';
      let refundedNow = false;

      // No SMS: only refund if supplier still accepts (GotSMS policy — must request refund)
      if (!hadSms && supplierMessagesVerified && !alreadyRefunded && orderPrice > 0) {
        try {
          const rid = rentId || String(order.idempotency_key || '').replace(/^gotsms-/, '');
          let supplierOk = false;
          if (rid) {
            try {
              const linked = await gotsmsResolveLinkedRentIds(order.user_id, rid, order);
              supplierOk = linked.length > 0;
              for (const id of linked) {
                try {
                  const gg = await gotsmsFetch(`/api/rents/${encodeURIComponent(id)}/refund`, { method: 'POST' });
                  if (!gg.ok || !gg.data?.success) supplierOk = false;
                } catch (_) {
                  supplierOk = false;
                }
              }
            } catch (_) {
              try {
                const gg = await gotsmsFetch(`/api/rents/${encodeURIComponent(rid)}/refund`, { method: 'POST' });
                if (gg.ok && gg.data?.success) supplierOk = true;
              } catch (_) {}
            }
          }
          if (supplierOk) {
            const claimed = await claimGotsmsRefund(order.id);
            if (claimed) {
              const amt = Number(claimed.price) || orderPrice;
              if (amt > 0) {
                nextStatus = 'refunded';
                refundedNow = true;
                await notifyUserPush(
                  order.user_id,
                  'Rental cancelled — refunded',
                  'No SMS arrived. ₦' + amt.toLocaleString() + ' was returned to your wallet.',
                  '/sms-history.html',
                  'sms_refund'
                );
              }
            }
          }
        } catch (e) {
          console.error('[gotsms webhook] rent.ended auto-refund', e.message || e);
        }
      }

      const patch = {
        notes: gotsmsPackNotes(meta.inbox, meta.wh_ids, meta),
        status: nextStatus
      };
      if (refundedNow) patch.refunded = true;
      await gotsmsWebhookUpdateOrder(order.id, patch);

      // Mark ₦0 multi-pack link rows for same phone as expired/refunded too
      try {
        if (order.phone_number) {
          const { error: linkedUpdateError } = await supabase.from('number_orders')
            .update({ status: refundedNow ? 'refunded' : nextStatus, refunded: refundedNow || undefined })
            .eq('user_id', order.user_id)
            .eq('source', 'gotsms')
            .eq('phone_number', order.phone_number)
            .eq('price', 0)
            .neq('id', order.id);
          if (linkedUpdateError) console.warn('[gotsms webhook] linked rental rows update failed:', linkedUpdateError.message);
        }
      } catch (_) {}

      if (!refundedNow) {
        await notifyUserPush(
          order.user_id,
          hadSms ? 'Rental period ended' : 'Rental period ended',
          hadSms
            ? 'This number is no longer active. You can still view codes in Number History.'
            : 'This number expired. Open Number History for details.',
          '/sms-history.html',
          'sms_rent'
        );
      }
      return json(res, 200, { success: true, event, status: nextStatus, refunded: refundedNow });
    }

    console.log('[gotsms webhook] unhandled event', event);
    return json(res, 200, { success: true, ignored: true, event });
  } catch (e) {
    console.error('[gotsms webhook]', e);
    // 500 → GotSMS retries — good for transient DB errors
    return json(res, 500, { success: false, message: 'Webhook processing error' });
  }
}




/** Fixed customer prices by duration (NGN). Admin override still wins per plan. */
const GOTSMS_DURATION_PRICE_NGN = {
  '15_minute': 1200,
  '15_minutes': 1200,
  '1_hour': 1800,
  '1_hours': 1800,
  '1_day': 3500,
  '3_day': 3500,
  '7_day': 4500,
  '14_day': 10000,
  '21_day': 13000,
  '1_month': 12000,
  '3_month': 31000,
  '6_month': 65000,
  '1_year': 102000,
  // aliases
  '1_days': 3500,
  '3_days': 3500,
  '7_days': 4500,
  '14_days': 10000,
  '21_days': 13000,
  '1_months': 12000,
  '3_months': 31000,
  '6_months': 65000,
  '1_years': 102000
};

/** One-time add-ons when user picks carrier / area code (GotSMS ~$0.30 / $0.60). */
const GOTSMS_CARRIER_ADDON_NGN = Math.max(0, Number(process.env.GOTSMS_CARRIER_ADDON_NGN) || 800);
const GOTSMS_AREA_ADDON_NGN = Math.max(0, Number(process.env.GOTSMS_AREA_ADDON_NGN) || 1000);

/** Multi-pack (exactly 2 services): only 1 hour / 1 day. Supplier package USD. */
const GOTSMS_MULTI_PACK_USD = {
  '1_hour': 2.1,
  '1_hours': 2.1,
  '1_hr': 2.1,
  '1_hrs': 2.1,
  '1_day': 5,
  '1_days': 5
};
const GOTSMS_MULTI_MAX_SERVICES = 2;


function gotsmsDurationKey(plan) {
  if (!plan) return '';
  let t = String(plan.duration_type || '').toLowerCase().replace(/s$/, ''); // minute, hour, day, month, year
  // normalise "min" and "hr" duration aliases
  if (t === 'min') t = 'minute';
  if (t === 'hr') t = 'hour';
  let n = Number(plan.duration_in_type || 0);
  if (t === 'minute' && n === 15) return '15_minute';
  if (!n && Number(plan.duration_in_minutes) === 15) return '15_minute';
  // GotSMS may express 14/21-day rentals as 2/3 weeks. Normalize these
  // to the same day-based keys used by MJ HUB pricing and checkout.
  if (t === 'week' && n > 0) return `${n * 7}_day`;
  if (!(n > 0) || !t) {
    // parse "1 hour", "1 day", "3 days", "1 month" from translation
    const tr = String(plan.duration_translation || plan.name || '').toLowerCase();
    const m = tr.match(/(\d+)\s*(minute|minutes|min|mins|hour|hours|hr|hrs|day|days|month|months|year|years|week|weeks)/);
    if (m) {
      let unit = m[2].replace(/s$/, '');
      if (unit === 'min') unit = 'minute';
      if (unit === 'hr') unit = 'hour';
      const amount = Number(m[1]);
      if (unit === 'week') return `${amount * 7}_day`;
      return `${amount}_${unit}`;
    }
    return '';
  }
  return `${n}_${t}`;
}

function gotsmsFixedDurationPriceNgn(plan) {
  const key = gotsmsDurationKey(plan);
  if (!key) return null;
  // 15-minute GotSMS pricing is service-specific.
  if (key === '15_minute') {
    const serviceName = String(
      plan?.service?.name || plan?.service_name || plan?.name || ''
    ).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (/\bwhatsapp\b/.test(serviceName)) return 2000;
    if (/\btelegram\b/.test(serviceName)) return 1800;
  }
  // Preserve the existing 14-day popularity tiers even if a supplier plan
  // has not yet been matched to its admin row during catalogue refresh.
  if (key === '14_day') {
    const serviceName = String(
      plan?.service?.name || plan?.service_name || plan?.name || ''
    ).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const premium14Day = [
      'airbnb', 'amazon', 'apple', 'binance', 'bumble', 'cashapp',
      'coinbase', 'discord', 'ebay', 'facebook', 'gmail', 'google',
      'icloud', 'instagram', 'linkedin', 'metal pay', 'netflix',
      'outlook', 'microsoft', 'paypal', 'snapchat', 'steam', 'target',
      'telegram', 'tiktok', 'tinder', 'uber', 'venmo', 'walmart',
      'whatsapp', 'twitter', 'youtube'
    ];
    if (premium14Day.some((name) => serviceName.includes(name))) return 11000;
    return 9000;
  }
  if (GOTSMS_DURATION_PRICE_NGN[key] != null) return GOTSMS_DURATION_PRICE_NGN[key];
  // try with trailing s
  if (GOTSMS_DURATION_PRICE_NGN[key + 's'] != null) return GOTSMS_DURATION_PRICE_NGN[key + 's'];
  return null;
}

function gotsmsAddonsNgn({ area_code, cellular_carrier_id } = {}) {
  let add = 0;
  if (cellular_carrier_id) add += GOTSMS_CARRIER_ADDON_NGN;
  if (area_code && String(area_code).replace(/\D/g, '').length >= 3) add += GOTSMS_AREA_ADDON_NGN;
  return add;
}

function gotsmsSellPriceNgn(supplierUsd) {
  const rate = WALLET_USD_RATE;
  const pct = Number(process.env.GOTSMS_MARKUP_PERCENT) || 80;
  const minProfit = Number(process.env.MIN_PROFIT_NGN) || 500;
  const minSale = Number(process.env.MIN_NUMBER_PRICE_NGN) || 1000;
  const supplierNgn = Number(supplierUsd || 0) * rate;
  const percentPrice = Math.ceil(supplierNgn * (1 + pct / 100));
  const floorPrice = Math.ceil(supplierNgn + minProfit);
  const finalPrice = Math.max(percentPrice, floorPrice, minSale);
  return Math.ceil(finalPrice / 50) * 50;
}


/** Shared dual-wallet debit. The database decides affordability atomically. */
async function debitWalletStrict(userId, amount, label) {
  const result = await debitWallet(supabase, userId, amount);
  if (!result.ok) {
    console.error('[debitWalletStrict]', label || '', result.error || result.message);
    return { ...result, balance_before: result.balance_ngn, new_balance: result.balance_ngn,
      customer_id: null, amount: Number(amount) };
  }
  const { data: profile } = await supabase.from('profiles')
    .select('customer_id').eq('id', userId).maybeSingle();
  return {
    ...result,
    balance_before: result.balance_ngn + result.ngn_debited,
    new_balance: result.balance_ngn,
    new_balance_usd: result.balance_usd,
    customer_id: profile?.customer_id || null,
    amount: Number(amount)
  };
}

/** Standard payload consumed by the shared wallet-funding sheet. */
function insufficientWalletPayload(debit, amount, message) {
  const required = Math.round(Number(amount || 0) * 100) / 100;
  return {
    success: false,
    code: 'INSUFFICIENT_WALLET',
    message: message || debit?.message || 'Insufficient combined wallet balance.',
    required_amount: required,
    required_ngn: required,
    balance_ngn: Number(debit?.balance_ngn || 0),
    balance_usd: Number(debit?.balance_usd || 0),
    wallet_rate: Number(debit?.wallet_rate || WALLET_USD_RATE),
    shortfall_ngn: Number(debit?.shortfall_ngn || 0)
  };
}

/** Claim order for refund once — prevents double credit. */
async function claimGotsmsRefund(orderId) {
  // Re-read the durable order immediately before claiming the wallet refund.
  // A prior supplier-inbox check is not enough if an SMS webhook arrived meanwhile.
  const { data: current, error: readError } = await supabase
    .from('number_orders')
    .select('id, user_id, status, refunded, service_name, notes, price')
    .eq('id', orderId)
    .eq('source', 'gotsms')
    .maybeSingle();
  if (readError || !current || current.refunded ||
      !['active', 'pending', 'waiting', 'processing'].includes(String(current.status || '').toLowerCase())) {
    return null;
  }
  const meta = gotsmsNotesMeta(current.notes);
  const hasSms = /sms\\s*received/i.test(String(current.service_name || '')) ||
    (Array.isArray(meta.inbox) && meta.inbox.length > 0);
  if (hasSms) {
    console.warn('[gotsms refund] blocked: SMS already recorded', { order_row: orderId });
    return null;
  }
  const { data, error } = await supabase
    .from('number_orders')
    .update({ refunded: true, status: 'refunded' })
    .eq('id', orderId)
    .eq('source', 'gotsms')
    .eq('refunded', false)
    .in('status', ['active', 'pending', 'waiting', 'processing'])
    .not('service_name', 'ilike', '%sms received%')
    .select('id, price, user_id')
    .maybeSingle();
  if (error) {
    console.error('[claimGotsmsRefund]', error.message);
    return null;
  }
  return data || null;
}


/**
 * Auto-request supplier refund when a USA rental is about to expire with no SMS.
 * GotSMS: refund only if requested (before/within window) and no SMS received.
 * We only credit the wallet when the supplier accepts the refund.
 */
function gotsmsIs15MinuteRental(order) {
  const name = String(order?.service_name || '');
  let notes = order?.notes;
  if (typeof notes === 'string') {
    try { notes = JSON.parse(notes); } catch (_) { notes = {}; }
  }
  const minutes = Number(notes?.plan_duration_minutes || notes?.duration_in_minutes || 0);
  if (minutes === 15 || String(notes?.plan_duration_key || '') === '15_minute') return true;
  const durationText = String(notes?.duration_translation || notes?.plan_label || '');
  const is15 = (value) => /(?:^|\D)15\s*(?:-|_)?\s*(?:min|mins|minute|minutes)(?:\D|$)/i.test(value);
  return is15(name) || is15(durationText);
}

async function gotsmsPreExpireCancelSweep({ userId = null, windowMinutes = 15 } = {}) {
  const now = Date.now();
  const windowMs = Math.min(30, Math.max(3, Number(windowMinutes) || 15)) * 60 * 1000;
  const pageSize = 200;
  const maxPages = 50;
  const rows = [];

  // Read a complete, stable candidate snapshot before changing any order
  // statuses. Offset pagination after mutations can otherwise skip rows.
  for (let page = 0; page < maxPages; page += 1) {
    let q = supabase
      .from('number_orders')
      .select('id, user_id, customer_id, order_id, phone_number, service_name, price, status, notes, code, refunded, idempotency_key, created_at')
      .eq('source', 'gotsms')
      .eq('status', 'active')
      .eq('refunded', false)
      .gt('price', 0)
      .order('created_at', { ascending: true })
      .range(page * pageSize, (page + 1) * pageSize - 1);
    if (userId) q = q.eq('user_id', userId);
    const { data, error } = await q;
    if (error) {
      console.error('[gotsms preexpire] candidate query failed', error.message);
      return { checked: 0, refunded: 0, skipped: 0, errors: [error.message] };
    }
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
    if (page === maxPages - 1) {
      const message = 'Candidate scan reached the safety cap; no partial scan will be processed.';
      console.error('[gotsms preexpire]', message, { pageSize, maxPages });
      return { checked: 0, refunded: 0, skipped: 0, errors: [message] };
    }
  }

  let checked = 0, refunded = 0, skipped = 0, locked = 0;
  const errors = [];
  for (const order of rows) {
    try {
      const rentId = String(order.idempotency_key || '').replace(/^gotsms-/, '').trim();
      if (!rentId) { skipped += 1; continue; }

      // The 15-minute product is a short OTP rental, not a 15-minute
      // no-code grace period. Give it five minutes from purchase to receive
      // the first SMS, then complete on receipt or refund after confirmed
      // supplier cancellation when the inbox is conclusively empty.
      if (gotsmsIs15MinuteRental(order)) {
        const createdAtMs = Date.parse(String(order.created_at || ''));
        if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs < 5 * 60 * 1000) {
          skipped += 1;
          continue;
        }
        checked += 1;
        const lockToken = crypto.randomUUID();
        const lockExpiry = new Date(Date.now() + 6 * 60 * 1000).toISOString();
        await supabase.from('smsbus_rent_operation_locks')
          .delete().eq('rental_order_id', order.id).lte('expires_at', new Date().toISOString());
        const { data: lock, error: lockError } = await supabase
          .from('smsbus_rent_operation_locks')
          .insert({
            rental_order_id: order.id, operation: 'cancel', owner_user_id: order.user_id,
            lock_token: lockToken, expires_at: lockExpiry
          }).select('rental_order_id').maybeSingle();
        if (lockError || !lock) { locked += 1; continue; }
        try {
          const { data: current, error: currentError } = await supabase
            .from('number_orders')
            .select('id, user_id, customer_id, service_name, status, refunded, notes, price, phone_number, idempotency_key')
            .eq('id', order.id).eq('source', 'gotsms').maybeSingle();
          if (currentError || !current || current.refunded || current.status !== 'active') {
            skipped += 1;
            continue;
          }
          const meta = gotsmsNotesMeta(current.notes);
          let hasSms = /sms\\s*received/i.test(String(current.service_name || ''))
            || (Array.isArray(meta.inbox) && meta.inbox.length > 0);
          const msgG = await gotsmsFetch(`/api/numbers/${encodeURIComponent(rentId)}/messages`);
          if (!msgG.ok) { skipped += 1; continue; }
          const msgs = (msgG.data && (msgG.data.data || msgG.data.messages || msgG.data)) || [];
          if (!Array.isArray(msgs)) { skipped += 1; continue; }
          hasSms = hasSms || msgs.length > 0;
          if (hasSms) {
            const inbox = Array.isArray(meta.inbox) ? meta.inbox : [];
            const patch = {
              status: 'completed',
              service_name: /sms\\s*received/i.test(String(current.service_name || ''))
                ? current.service_name : (String(current.service_name || 'USA rental') + ' · SMS received'),
              notes: gotsmsPackNotes(inbox, meta.wh_ids || [], meta)
            };
            const { data: completed } = await supabase.from('number_orders')
              .update(patch).eq('id', current.id).eq('status', 'active').eq('refunded', false)
              .select('id').maybeSingle();
            if (completed) await gotsmsSetPurchaseTxStatus(current.user_id, rentId, ['pending'], 'completed');
            skipped += 1;
            continue;
          }
          const linked = await gotsmsResolveLinkedRentIds(current.user_id, rentId, current);
          if (!linked.length) { skipped += 1; continue; }
          let supplierOk = true;
          for (const rid of linked) {
            try {
              const response = await gotsmsFetch(`/api/rents/${encodeURIComponent(rid)}/refund`, { method: 'POST' });
              if (!response.ok || !response.data?.success) supplierOk = false;
            } catch (_) { supplierOk = false; }
          }
          if (!supplierOk) { skipped += 1; continue; }
          const claimed = await claimGotsmsRefund(current.id);
          if (!claimed) { skipped += 1; continue; }
          const amount = Number(claimed.price) || Number(current.price) || 0;
          await supabase.from('number_orders').update({ status: 'refunded', refunded: true })
            .eq('id', current.id).eq('source', 'gotsms');
          await gotsmsSetPurchaseTxStatus(current.user_id, rentId, ['pending'], 'refunded');
          if (amount > 0) await notifyUserPush(
            current.user_id, '15-minute rental cancelled — refunded',
            'No code arrived within 5 minutes. ₦' + amount.toLocaleString() + ' returned to your wallet.',
            '/sms-history.html', 'sms_refund'
          );
          refunded += 1;
        } finally {
          await supabase.from('smsbus_rent_operation_locks')
            .delete().eq('rental_order_id', order.id).eq('lock_token', lockToken);
        }
        continue;
      }

      // Longer GotSMS rentals retain their existing expiry-based behaviour.
      const till = order.code ? Date.parse(String(order.code)) : NaN;
      if (!Number.isFinite(till) || till <= 0) {
        skipped += 1;
        errors.push(`Order ${order.id} has no reliable expiry timestamp; manual review required`);
        continue;
      }
      const left = till - Date.now();

      // Once a timed rental with an SMS has actually reached its expiry,
      // complete its order and purchase ledger entry. Never do this on SMS receipt.
      if (left <= 0) {
        const metaAtExpiry = gotsmsNotesMeta(order.notes);
        const hadSmsAtExpiry = /sms\s*received/i.test(String(order.service_name || ''))
          || (Array.isArray(metaAtExpiry.inbox) && metaAtExpiry.inbox.length > 0);
        if (hadSmsAtExpiry) {
          const { data: ended } = await supabase.from('number_orders')
            .update({ status: 'completed' })
            .eq('id', order.id).eq('status', 'active').eq('refunded', false)
            .select('id').maybeSingle();
          if (ended) await gotsmsSetPurchaseTxStatus(order.user_id, rentId, ['pending'], 'completed');
        }
        skipped += 1;
        continue;
      }
      // The 15-minute plan may use its normal pre-expiry cancellation window
      // only while no SMS has arrived. The fresh database + supplier inbox
      // checks below are mandatory safeguards before any supplier refund.
      // Once an SMS is present, the rental stays active until its full timer ends.
      const orderWindowMinutes = windowMinutes;
      const orderWindowMs = Math.min(30, Math.max(3, Number(orderWindowMinutes) || 15)) * 60 * 1000;
      if (left > orderWindowMs) { skipped += 1; continue; }

      checked += 1;

      // Per-rental durable lock prevents overlapping minute-cron runs and
      // customer cancel/renew actions from racing the automatic cancellation.
      const lockToken = crypto.randomUUID();
      const lockExpiry = new Date(Date.now() + 6 * 60 * 1000).toISOString();
      await supabase.from('smsbus_rent_operation_locks')
        .delete()
        .eq('rental_order_id', order.id)
        .lte('expires_at', new Date().toISOString());
      const { data: lock, error: lockError } = await supabase
        .from('smsbus_rent_operation_locks')
        .insert({
          rental_order_id: order.id,
          operation: 'cancel',
          owner_user_id: order.user_id,
          lock_token: lockToken,
          expires_at: lockExpiry
        })
        .select('rental_order_id')
        .maybeSingle();
      if (lockError || !lock) {
        locked += 1;
        continue;
      }

      try {
        // Re-read the order after acquiring the lock. Never act on a stale
        // candidate that has already received SMS or reached a terminal state.
        const { data: current, error: currentError } = await supabase
          .from('number_orders')
          .select('id, user_id, service_name, status, refunded, notes, price, phone_number')
          .eq('id', order.id)
          .eq('source', 'gotsms')
          .maybeSingle();
        if (currentError || !current || current.refunded || current.status !== 'active') {
          skipped += 1;
          continue;
        }
        const meta = gotsmsNotesMeta(current.notes);
        const hadSms = /sms\s*received/i.test(String(current.service_name || ''))
          || (meta.inbox && meta.inbox.length > 0);
        if (hadSms) { skipped += 1; continue; }

        // Supplier inbox must be reachable and conclusively empty.
        const msgG = await gotsmsFetch(`/api/numbers/${encodeURIComponent(rentId)}/messages`);
        if (!msgG.ok) { skipped += 1; continue; }
        const msgs = (msgG.data && (msgG.data.data || msgG.data.messages || msgG.data)) || [];
        if (!Array.isArray(msgs) || msgs.length > 0) { skipped += 1; continue; }

        const linked = await gotsmsResolveLinkedRentIds(current.user_id, rentId, current);
        if (!linked.length) { skipped += 1; continue; }

        let supplierOk = true;
        for (const rid of linked) {
          try {
            const response = await gotsmsFetch(`/api/rents/${encodeURIComponent(rid)}/refund`, { method: 'POST' });
            if (!response.ok || !response.data?.success) {
              supplierOk = false;
              errors.push(`Supplier did not confirm cancellation for order ${current.id}`);
            }
          } catch (_) {
            supplierOk = false;
            errors.push(`Supplier cancellation request failed for order ${current.id}`);
          }
        }
        if (!supplierOk) { skipped += 1; continue; }

        // Wallet refund is claimed only after supplier confirmation. The
        // conditional DB update remains the final duplicate-credit guard.
        const claimed = await claimGotsmsRefund(current.id);
        if (!claimed) { skipped += 1; continue; }
        const amt = Number(claimed.price) || Number(current.price) || 0;
        if (amt > 0) {
          await notifyUserPush(
            current.user_id,
            'Rental cancelled — refunded',
            'No SMS arrived. ₦' + amt.toLocaleString() + ' returned to your wallet before the number expired.',
            '/sms-history.html',
            'sms_refund'
          );
        }
        if (current.phone_number) {
          await supabase.from('number_orders')
            .update({ status: 'refunded', refunded: true })
            .eq('user_id', current.user_id)
            .eq('source', 'gotsms')
            .eq('phone_number', current.phone_number)
            .eq('price', 0)
            .neq('id', current.id);
        }
        refunded += 1;
      } finally {
        await supabase.from('smsbus_rent_operation_locks')
          .delete()
          .eq('rental_order_id', order.id)
          .eq('lock_token', lockToken);
      }
    } catch (e) {
      errors.push(String(e.message || e));
    }
  }

  const result = { checked, refunded, skipped, locked, candidates: rows.length, errors: errors.slice(0, 10) };
  console.info('[gotsms preexpire] sweep completed', result);
  return result;
}

/** Normalize supplier list responses across plain arrays and nested data envelopes. */
function gotsmsListPayload(payload) {
  const candidates = [payload, payload && payload.data, payload && payload.data && payload.data.data,
    payload && payload.data && payload.data.items, payload && payload.data && payload.data.services,
    payload && payload.services, payload && payload.items, payload && payload.results,
    payload && payload.rentals];
  for (const value of candidates) if (Array.isArray(value)) return value;
  return [];
}
function gotsmsMetaPayload(payload) {
  return (payload && payload.meta) || (payload && payload.data && payload.data.meta) ||
    (payload && payload.pagination) || (payload && payload.data && payload.data.pagination) || {};
}

// The documented GET /api/rents collection is the source of live rental state.
// Do not call an undocumented GET /api/rents/{id} detail route.
async function gotsmsLoadRentIndex(wantedIds = []) {
  const wanted = new Set((wantedIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  const found = new Set();
  const rows = [];
  // Stop as soon as all locally-owned supplier IDs are found. Fetch small
  // page batches concurrently so a large supplier account cannot consume the
  // entire 300-second serverless execution window.
  const maxPages = 100;
  const batchSize = 3;
  for (let firstPage = 1; firstPage <= maxPages; firstPage += batchSize) {
    const pageNumbers = Array.from(
      { length: Math.min(batchSize, maxPages - firstPage + 1) },
      (_, index) => firstPage + index
    );
    const results = await Promise.all(pageNumbers.map((page) =>
      gotsmsFetch(`/api/rents?per_page=100&page=${page}`, { timeoutMs: 3500, maxAttemptsOverride: 2 })
    ));
    for (let i = 0; i < results.length; i++) {
      const g = results[i];
      const page = pageNumbers[i];
      if (!g.ok) return { ok: false, status: g.status || 503, rows: [] };
      const chunk = gotsmsListPayload(g.data);
      rows.push(...chunk);
      for (const row of chunk) {
        const id = String(row && (row.id ?? row.rent_id) || '').trim();
        if (wanted.has(id)) found.add(id);
      }
      if (wanted.size && found.size === wanted.size) return { ok: true, rows, complete: true };
      const meta = gotsmsMetaPayload(g.data);
      const lastPage = Number(meta.last_page || meta.lastPage || meta.total_pages || meta.pages || 0);
      if (!chunk.length || (lastPage > 0 && page >= lastPage) || (!lastPage && chunk.length < 100)) {
        return { ok: true, rows, complete: true };
      }
    }
  }
  // Do not act on a partial supplier index. Ask the caller to retry rather
  // than risk changing a rental whose live state was not found.
  return { ok: false, status: 503, rows: [], partial: true };
}


/**
 * Reconcile ambiguous single-rental purchases against GotSMS' documented
 * GET /api/rents collection. Never repeat the purchase POST.
 * A refund is allowed only after a complete supplier index has no plausible
 * match and the attempt is older than the settlement window.
 */
async function gotsmsReconcilePendingRentals() {
  const now = Date.now();
  const refundAfterMs = 8 * 60 * 1000;
  const matchWindowMs = 5 * 60 * 1000;
  const { data: pending, error: pendingError } = await supabase
    .from('number_orders')
    .select('id,user_id,customer_id,order_id,idempotency_key,service_id,service_name,price,supplier_price,phone_number,code,status,refunded,notes,wallet_debit_id,created_at')
    .eq('source', 'gotsms').eq('refunded', false)
    .in('status', ['processing', 'reconciliation_required', 'refund_pending'])
    .like('order_id', 'PENDING-GOTSMS-%')
    .not('order_id', 'like', 'PENDING-GOTSMS-MULTI-%')
    .not('order_id', 'like', 'PENDING-GOTSMS-BULK-%')
    .order('created_at', { ascending: true }).limit(100);
  if (pendingError) throw pendingError;
  const rows = (pending || []).filter((row) => Number(row.wallet_debit_id) > 0);
  if (!rows.length) return { scanned: 0, recovered: 0, refunded: 0, unresolved: 0 };

  // Fetch the complete unfiltered collection. Partial supplier data is never
  // sufficient evidence to refund a customer.
  const rents = [];
  let page = 1;
  while (page <= 100) {
    const g = await gotsmsFetch('/api/rents?per_page=100&page=' + page, { timeoutMs: 12000, maxAttemptsOverride: 3 });
    if (!g.ok || g.data?.success === false) {
      return { scanned: rows.length, recovered: 0, refunded: 0, unresolved: rows.length, supplier_check_failed: true, supplier_http_status: g.status || null };
    }
    const chunk = gotsmsListPayload(g.data);
    rents.push(...chunk);
    const meta = gotsmsMetaPayload(g.data);
    const lastPage = Number(meta.last_page || meta.lastPage || meta.total_pages || meta.pages || 0);
    if ((lastPage > 0 && page >= lastPage) || (!lastPage && chunk.length < 100) || !chunk.length) break;
    page += 1;
  }
  if (page > 100) return { scanned: rows.length, recovered: 0, refunded: 0, unresolved: rows.length, supplier_index_incomplete: true };

  const rentInfo = rents.map((rent) => ({
    rent,
    id: String(rent?.id ?? rent?.rent_id ?? '').trim(),
    planId: String(rent?.plan?.id ?? rent?.plan_id ?? '').trim(),
    serviceId: String(rent?.service?.id ?? rent?.service_id ?? '').trim(),
    activeFrom: Date.parse(String(rent?.active_from || rent?.created_at || '')),
    supplierPrice: Number(rent?.plan?.price ?? rent?.price)
  })).filter((x) => x.id && x.planId && Number.isFinite(x.activeFrom));

  const candidates = new Map();
  for (const row of rows) {
    let meta = {};
    try { meta = JSON.parse(String(row.notes || '{}')); } catch (_) {}
    const planId = String(meta.plan_id || '').trim();
    const serviceId = String(row.service_id || '').trim();
    const created = Date.parse(String(row.created_at || ''));
    const list = (!planId || !Number.isFinite(created)) ? [] : rentInfo.filter((item) => {
      if (item.planId !== planId) return false;
      if (serviceId && item.serviceId && item.serviceId !== serviceId) return false;
      if (Math.abs(item.activeFrom - created) > matchWindowMs) return false;
      const expected = Number(row.supplier_price || 0);
      if (expected > 0 && item.supplierPrice > 0 && Math.abs(expected - item.supplierPrice) > Math.max(0.03, expected * 0.02)) return false;
      return true;
    }).map((item) => ({ ...item, delta: Math.abs(item.activeFrom - created) })).sort((a, b) => a.delta - b.delta);
    candidates.set(row.id, list);
  }

  // A match must be the clear nearest candidate for both the attempt and rent.
  const assignments = [];
  const assignedRentIds = new Set();
  for (const row of rows) {
    const list = candidates.get(row.id) || [];
    if (!list.length) continue;
    const best = list[0];
    if (list.length > 1 && list[1].delta - best.delta < 30000) continue;
    const competitors = rows.flatMap((other) => {
      if (other.id === row.id) return [];
      const hit = (candidates.get(other.id) || []).find((x) => x.id === best.id);
      return hit ? [{ delta: hit.delta }] : [];
    }).sort((a, b) => a.delta - b.delta);
    if (competitors.length && competitors[0].delta - best.delta < 30000) continue;
    if (assignedRentIds.has(best.id)) continue;
    assignedRentIds.add(best.id);
    assignments.push({ row, rent: best.rent });
  }

  let recovered = 0, refunded = 0, unresolved = 0;
  for (const { row, rent } of assignments) {
    const rentId = String(rent.id ?? rent.rent_id);
    let meta = {};
    try { meta = JSON.parse(String(row.notes || '{}')); } catch (_) {}
    const planLabel = rent.plan?.duration_translation || meta.duration_translation || '';
    const serviceName = rent.service?.name || String(row.service_name || 'USA rental').split(' · ')[0];
    const expiry = rent.active_till || rent.online_till || null;
    const nextStatus = expiry && Date.parse(String(expiry)) <= now ? 'completed' : (rent.status || 'active');
    const orderId = 'GS-' + rentId.slice(0, 8) + '-' + Date.now().toString(36);
    const nextNotes = { ...meta, supplier_outcome: 'recovered_from_supplier_rent_list', linked_rent_ids: [rentId], reconciliation_checked_at: new Date().toISOString() };
    const { data: changed, error: saveError } = await supabase.from('number_orders').update({
      order_id: orderId, idempotency_key: 'gotsms-' + rentId,
      phone_number: rent.phone || rent.number || null,
      service_name: [serviceName, planLabel].filter(Boolean).join(' · '),
      service_id: String(rent.service?.id || row.service_id || 'gotsms'),
      code: expiry ? String(expiry) : row.code, status: nextStatus,
      notes: JSON.stringify(nextNotes), updated_at: new Date().toISOString()
    }).eq('id', row.id).eq('refunded', false)
      .in('status', ['processing', 'reconciliation_required', 'refund_pending']).select('id');
    if (saveError || !changed?.length) { unresolved += 1; continue; }
    const { error: txError } = await supabase.from('transactions').update({
      status: 'completed', external_reference: rentId,
      title: 'USA number rental · ' + serviceName,
      subtitle: String(rent.phone || rent.number || '') + ' · ' + String(planLabel || ''),

    }).eq('user_id', row.user_id).eq('category', 'MJ SMS').eq('type', 'purchase')
      .eq('external_reference', String(row.wallet_debit_id));
    if (txError) console.error('[gotsms reconcile] transaction update failed', txError.message);
    recovered += 1;
    await notifyUserPush(row.user_id, 'Your number is ready', 'Your rental has been confirmed. Open Number History to access the number and inbox.', '/sms-history.html', 'sms_rent');
  }

  const assignedOrderIds = new Set(assignments.map((x) => x.row.id));
  for (const row of rows) {
    if (assignedOrderIds.has(row.id)) continue;
    if ((candidates.get(row.id) || []).length) { unresolved += 1; continue; }
    const age = now - (Date.parse(String(row.created_at || '')) || now);
    if (age < refundAfterMs) { unresolved += 1; continue; }
    const refund = await refundWalletDebit(supabase, row.user_id, row.wallet_debit_id);
    if (!refund?.ok) {
      await supabase.from('number_orders').update({ status: 'refund_pending', updated_at: new Date().toISOString() }).eq('id', row.id).eq('refunded', false);
      console.error('[gotsms reconcile] exact wallet refund failed', { order_row: row.id, wallet_debit_id: row.wallet_debit_id });
      unresolved += 1;
      continue;
    }
    const checkedAt = new Date().toISOString();
    let oldNotes = {};
    try { oldNotes = JSON.parse(String(row.notes || '{}')); } catch (_) {}
    const refundNotes = { ...oldNotes, supplier_outcome: 'no_matching_rent_found_after_complete_supplier_check', reconciliation_checked_at: checkedAt, wallet_refund: 'confirmed' };
    // refundWalletDebit() already finalizes linked number_orders rows.
    // Update the reconciliation metadata against that now-refunded row.
    const { data: changed, error: updateError } = await supabase.from('number_orders').update({
      status: 'refunded', refunded: true, notes: JSON.stringify(refundNotes), updated_at: checkedAt
    }).eq('id', row.id).eq('refunded', true).eq('status', 'refunded').select('id');
    if (updateError || !changed?.length) {
      console.error('[gotsms reconcile] refund was confirmed but reconciliation metadata could not be saved', { order_row: row.id, error: updateError?.message || 'refunded row not found' });
    }
    await supabase.from('transactions').update({ status: 'refunded', subtitle: 'Rental was not created — wallet refunded' })
      .eq('user_id', row.user_id).eq('category', 'MJ SMS').eq('type', 'purchase')
      .eq('external_reference', String(row.wallet_debit_id));
    refunded += 1;
    await notifyUserPush(row.user_id, 'Rental failed — refunded', 'The number could not be confirmed. ₦' + Number(row.price || 0).toLocaleString() + ' has been returned to your wallet.', '/sms-history.html', 'sms_refund');
  }
  return { scanned: rows.length, supplier_rents_checked: rents.length, recovered, refunded, unresolved, supplier_index_complete: true };
}

function gotsmsFindRentInIndex(index, rentId) {
  const id = String(rentId || '');
  return (index?.rows || []).find((r) => String(r.id ?? r.rent_id ?? '') === id) || null;
}

function gotsmsHasNextPage(payload, chunk, page, perPage) {
  const meta = gotsmsMetaPayload(payload);
  const lastPage = Number(meta.last_page || meta.lastPage || meta.total_pages || meta.pages || 0);
  if (lastPage > 0) return page < lastPage;
  const currentPage = Number(meta.current_page || meta.currentPage || page);
  if (meta.next_page_url || meta.next_page || meta.has_more === true || meta.hasMore === true) return true;
  if (meta.has_more === false || meta.hasMore === false) return false;
  const total = Number(meta.total || meta.total_count || 0);
  if (total > 0) return currentPage * perPage < total;
  return chunk.length >= perPage;
}

async function gotsmsFindPlanById(planId, serviceId = '') {
  const wanted = String(planId || '');
  if (!wanted) return { ok: false, status: 400, plan: null, complete: true };
  const perPage = 100;
  const searches = serviceId ? [{ service_id: String(serviceId) }, {}] : [{}];
  for (const filters of searches) {
    for (let page = 1; page <= 100; page += 1) {
      const qs = new URLSearchParams({ ...filters, per_page: String(perPage), page: String(page), include_unavailable: 'true' });
      const g = await gotsmsFetch('/api/rents/plans?' + qs);
      if (!g.ok) return { ok: false, status: g.status || 503, plan: null, complete: false };
      const chunk = gotsmsListPayload(g.data);
      const found = chunk.find((p) => String(p.id ?? p.plan_id ?? '') === wanted);
      if (found) {
        // Cross-check the full catalogue row against GotSMS's default
        // in-stock-only catalogue. This handles providers that omit the
        // optional is_available flag while still returning reliable stock
        // membership from their dedicated in-stock endpoint.
        let listedInStockOnly = false;
        let stockScanComplete = false;
        for (let stockPage = 1; stockPage <= 100; stockPage += 1) {
          const stockQs = new URLSearchParams({ ...filters, per_page: String(perPage), page: String(stockPage) });
          const stockResponse = await gotsmsFetch('/api/rents/plans?' + stockQs);
          if (!stockResponse.ok) return { ok: false, status: stockResponse.status || 503, plan: null, complete: false };
          const stockRows = gotsmsListPayload(stockResponse.data);
          if (stockRows.some((p) => String(p.id ?? p.plan_id ?? '') === wanted)) listedInStockOnly = true;
          if (!gotsmsHasNextPage(stockResponse.data, stockRows, stockPage, perPage)) {
            stockScanComplete = true;
            break;
          }
        }
        if (!stockScanComplete) return { ok: false, status: 503, plan: null, complete: false };
        if (found.is_available === false) listedInStockOnly = false;
        return {
          ok: true, status: 200,
          plan: { ...found, is_available: listedInStockOnly, supplier_is_available: listedInStockOnly },
          complete: true
        };
      }
      if (!gotsmsHasNextPage(g.data, chunk, page, perPage)) break;
      if (page === 100) return { ok: false, status: 503, plan: null, complete: false };
    }
  }
  return { ok: true, status: 200, plan: null, complete: true };
}

async function gotsmsSetRenewalState(userId, rentId, order, requestedEnabled) {
  const linkedIds = await gotsmsResolveLinkedRentIds(userId, rentId, order);
  if (!linkedIds.length) return { ok: false, status: 404, message: 'Rental not found' };

  const index = await gotsmsLoadRentIndex(linkedIds);
  if (!index.ok) return { ok: false, status: 503, message: 'Could not verify the live rental state. No renewal setting was changed.' };

  const liveById = new Map();
  for (const id of linkedIds) {
    const live = gotsmsFindRentInIndex(index, id);
    if (!live || live.is_included_for_next_renewal == null) {
      return { ok: false, status: 503, message: 'Could not verify auto-renewal for every linked rental. No renewal setting was changed.' };
    }
    liveById.set(String(id), live);
  }

  const primaryLive = liveById.get(String(rentId));
  const currentlyOn = !!primaryLive.is_included_for_next_renewal;
  const wantOn = requestedEnabled === undefined || requestedEnabled === null || requestedEnabled === ''
    ? !currentlyOn
    : (requestedEnabled === true || requestedEnabled === 'true' || requestedEnabled === 1 || requestedEnabled === '1');
  const renewPrice = gotsmsRenewPriceNgn(order);

  if (wantOn && linkedIds.some((id) => !liveById.get(String(id)).is_included_for_next_renewal)) {
    if (!(renewPrice > 0)) {
      return { ok: false, status: 400, message: 'Cannot enable auto-renew: rental price missing on order.' };
    }
    const { data: prof } = await supabase.from('profiles').select('balance,balance_usd').eq('id', userId).maybeSingle();
    const balanceNgn = Number(prof?.balance) || 0;
    const balanceUsd = Number(prof?.balance_usd) || 0;
    const combined = balanceNgn + balanceUsd * WALLET_USD_RATE;
    if (combined + 0.0001 < renewPrice) {
      return {
        ok: false, status: 400,
        message: 'Insufficient balance to enable auto-renew. You need ₦' + renewPrice.toLocaleString() + ' (same as this rental). Fund your wallet and try again.',
        data: { required_ngn: renewPrice, balance_ngn: balanceNgn, balance_usd: balanceUsd, combined_value_ngn: combined }
      };
    }
  }

  const failed = [];
  for (const id of linkedIds) {
    const live = liveById.get(String(id));
    if (!!live.is_included_for_next_renewal === wantOn) continue;
    const toggle = await gotsmsFetch(`/api/rents/${encodeURIComponent(id)}/renewal/toggle`, { method: 'POST' });
    if (!toggle.ok || toggle.data?.success === false) failed.push(String(id));
  }

  const verify = await gotsmsLoadRentIndex(linkedIds);
  if (!verify.ok) {
    return {
      ok: false, status: 503, enabled: currentlyOn, partial: true,
      message: 'The supplier accepted the request, but the final auto-renewal state could not be verified. Refresh Number History before trying again.',
      data: { auto_renew: currentlyOn, renew_price_ngn: renewPrice, failed_rent_ids: failed, verification_pending: true }
    };
  }
  const after = gotsmsFindRentInIndex(verify, rentId);
  const enabled = after && after.is_included_for_next_renewal != null
    ? !!after.is_included_for_next_renewal
    : currentlyOn;
  const allMatch = linkedIds.every((id) => {
    const live = gotsmsFindRentInIndex(verify, id);
    return live && live.is_included_for_next_renewal != null && !!live.is_included_for_next_renewal === wantOn;
  });

  if (!allMatch) {
    return {
      ok: false, status: 502, enabled, partial: true, message: 'Auto-renewal could not be confirmed for every linked rental. Refresh Number History before trying again.',
      data: { auto_renew: enabled, renew_price_ngn: renewPrice, failed_rent_ids: failed }
    };
  }
  return { ok: true, enabled: wantOn, renew_price_ngn: renewPrice };
}

async function gotsmsFetch(path, { method = 'GET', body, timeoutMs = 20000, maxAttemptsOverride } = {}) {
  if (!GOTSMS_TOKEN) {
    return { ok: false, status: 503, data: { success: false, message: 'Service temporarily unavailable. Please try again shortly.' } };
  }

  const opts = {
    method,
    headers: {
      Authorization: `Bearer ${GOTSMS_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    // Each retry receives its own timeout signal inside the request loop.
  };
  if (body != null) opts.body = JSON.stringify(body);

  // Retry only safe reads. Never automatically retry a POST because the
  // supplier may have processed it before the connection failed.
  const requestedAttempts = Number(maxAttemptsOverride);
  const maxAttempts = Number.isInteger(requestedAttempts) && requestedAttempts > 0
    ? Math.min(3, requestedAttempts)
    : (method === 'GET' ? 3 : 1);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${GOTSMS_BASE}${path}`, { ...opts, signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 20000)) });
      const raw = await res.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : {}; }
      catch { data = { success: false, message: 'Invalid supplier response' }; }

      const retryableStatus = res.status === 429 || res.status >= 500;
      if (retryableStatus && attempt < maxAttempts && method === 'GET') {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(1500, retryAfter * 1000)
          : attempt * 450;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      return { ok: res.ok, status: res.status, data };
    } catch (e) {
      lastError = e;
      if (attempt < maxAttempts && method === 'GET') {
        // Covers transient DNS resolution failures, connection resets and
        // request timeouts. Backoff is deliberately short and bounded.
        await new Promise(resolve => setTimeout(resolve, attempt * 450));
        continue;
      }
      break;
    }
  }

  // A failed POST may have reached the supplier before the connection dropped.
  // Preserve that uncertainty so purchase/cancellation callers do not retry it.
  return {
    ok: false,
    status: method === 'GET' ? 503 : 502,
    uncertain: method !== 'GET',
    error: lastError?.cause?.code || lastError?.code || lastError?.message || (lastError ? String(lastError) : 'Supplier request failed'),
    data: { success: false, message: 'Service temporarily unavailable. Please try again shortly.' }
  };
}

function gotsmsPlanUnavailable(plan) {
  // GotSMS has returned inventory in flat and nested fields, with both
  // snake_case and camelCase names. Keys below are normalized exactly the
  // same way as incoming supplier keys before comparison.
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return true;
  // GotSMS documents is_available as the authoritative per-plan stock flag
  // when include_unavailable=true. Never override this with inferred fields.
  if (typeof plan.is_available === 'boolean') return plan.is_available === false;

  const unavailableValues = new Set([
    false, 0, '0', 'false', 'no', 'unavailable',
    'out_of_stock', 'out-of-stock', 'out of stock', 'outofstock',
    'sold_out', 'sold-out', 'sold out', 'soldout',
    'no_stock', 'no stock', 'nostock'
  ]);
  const countKeys = new Set([
    'stock', 'stockcount', 'availablecount', 'availablequantity',
    'availableqty', 'stockquantity', 'stockqty', 'physicalcount',
    'physicalstock', 'quantityavailable', 'remainingstock',
    'inventorycount', 'availablenumbers', 'availablephones',
    'quantity', 'remaining', 'numberavailable', 'numbersavailable'
  ]);
  const flagKeys = new Set([
    'isavailable', 'available', 'instock', 'hasstock', 'stockavailable'
  ]);
  const statusKeys = new Set(['status', 'stockstatus', 'availability', 'availabilitystatus']);
  const counts = [];
  const flags = [];
  const statuses = [];
  const walk = (value, depth = 0) => {
    if (value == null || depth > 6) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, raw] of Object.entries(value)) {
      const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (countKeys.has(normalized)) {
        if (typeof raw === 'boolean') counts.push(raw ? 1 : 0);
        else if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) counts.push(raw);
        else if (typeof raw === 'string' && raw.trim() !== '') {
          const value = raw.trim().toLowerCase();
          if (/^(true|yes|available|in[\s_-]*stock)$/.test(value)) counts.push(1);
          else if (/^(false|no|unavailable|out[\s_-]*of[\s_-]*stock|sold[\s_-]*out)$/.test(value)) counts.push(0);
          else if (Number.isFinite(Number(value)) && Number(value) >= 0) counts.push(Number(value));
        }
      } else if (flagKeys.has(normalized)) {
        const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
        if (typeof value === 'boolean') flags.push(value);
        else if (typeof value === 'number') flags.push(value > 0);
        else if (/^(true|yes|1|available)$/.test(String(value))) flags.push(true);
        else if (/^(false|no|0|unavailable|sold[\s_-]*out|out[\s_-]*of[\s_-]*stock)$/.test(String(value))) flags.push(false);
      } else if (statusKeys.has(normalized) && typeof raw === 'string') {
        const value = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (unavailableValues.has(value) || /sold_?out|out_?of_?stock|no_?stock|unavailable/.test(value)) statuses.push(false);
        else if (/^(available|in_stock|active|ready|success)$/.test(value)) statuses.push(true);
      }
      if (raw && typeof raw === 'object') walk(raw, depth + 1);
    }
  };
  walk(plan);
  // Explicit zero inventory is authoritative. If the supplier includes
  // contradictory summary flags, never let a positive flag override zero.
  if (counts.length) return Math.min(...counts) <= 0;
  if (flags.length) return !flags.some(Boolean);
  if (statuses.length) return !statuses.some(Boolean);
  return false; // Unknown stock is not proof that a plan is sold out.
}

/** Switch-plan options are supplied on the documented GET /api/rents collection. */
const _gotsmsTransCache = new Map();
async function gotsmsLoadTransitionOptions(rentId, listRent) {
  const rid = String(rentId || '');
  if (!rid) return [];
  if (listRent && Array.isArray(listRent.transition_options)) return listRent.transition_options;
  const hit = _gotsmsTransCache.get(rid);
  if (hit && Date.now() - hit.t < 60000) return hit.opts;
  const index = await gotsmsLoadRentIndex([rid]);
  if (!index.ok) return [];
  const live = gotsmsFindRentInIndex(index, rid);
  const opts = Array.isArray(live?.transition_options) ? live.transition_options : [];
  _gotsmsTransCache.set(rid, { t: Date.now(), opts });
  return opts;
}

function gotsmsPublicRent(r) {
  if (!r || typeof r !== 'object') return r;
  const carrierObj = r.cellular_carrier || r.carrier || null;
  const carrierName =
    (carrierObj && (carrierObj.name || carrierObj.title || carrierObj.label)) ||
    r.cellular_carrier_name ||
    r.carrier_name ||
    (typeof r.cellular_carrier === 'string' ? r.cellular_carrier : null) ||
    null;
  const area =
    r.area_code ||
    (r.area && (r.area.code || r.area.area_code || r.area.name)) ||
    r.npa ||
    null;
  return {
    id: r.id,
    service: r.service,
    plan: r.plan
      ? {
          id: r.plan.id,
          billing_type: r.plan.billing_type,
          duration_type: r.plan.duration_type,
          duration_in_type: r.plan.duration_in_type,
          duration_translation: r.plan.duration_translation,
          price_usd: r.plan.price,
          renew_price_usd: r.plan.renew_price
        }
      : null,
    phone: r.phone,
    price_usd: r.price,
    status: r.status,
    is_included_for_next_renewal: r.is_included_for_next_renewal,
    auto_renew: !!(r.is_included_for_next_renewal),
    active_from: r.active_from,
    active_till: r.active_till,
    wake_from: r.wake_from,
    wake_till: r.wake_till,
    can_wake_up: r.can_wake_up,
    notes: r.notes,
    transition_options: (Array.isArray(r.transition_options) ? r.transition_options : []).map(gotsmsPublicTransitionOption),
    cellular_carrier: carrierObj || (carrierName ? { name: carrierName } : null),
    carrier_name: carrierName,
    area_code: area ? String(area).replace(/\D/g, '').slice(0, 6) || String(area) : null
  };
}

function gotsmsEnrichPlan(p) {
  const usd = Number(p.price || 0);
  return {
    id: p.id,
    service: p.service,
    country: p.country,
    billing_type: p.billing_type,
    duration_type: p.duration_type,
    duration_in_type: p.duration_in_type,
    duration_in_minutes: p.duration_in_minutes,
    duration_translation: p.duration_translation,
    price_usd: usd,
    renew_price_usd: Number(p.renew_price || usd),
    // Fixed duration price for all services; USD markup only as fallback
    price_ngn: (gotsmsFixedDurationPriceNgn(p) != null ? gotsmsFixedDurationPriceNgn(p) : gotsmsSellPriceNgn(usd)),
    renew_price_ngn: (gotsmsFixedDurationPriceNgn({ ...p, duration_translation: p.duration_translation }) != null
      ? gotsmsFixedDurationPriceNgn(p)
      : gotsmsSellPriceNgn(Number(p.renew_price || usd))),
    price_mode: gotsmsFixedDurationPriceNgn(p) != null ? 'fixed_duration' : 'markup',
    carrier_addon_ngn: GOTSMS_CARRIER_ADDON_NGN,
    area_addon_ngn: GOTSMS_AREA_ADDON_NGN,
    is_monthly_supported: p.is_monthly_supported,
     // Never infer availability from a missing supplier flag. Missing means the
    // supplier has not verified stock, not that stock is available.
    supplier_is_available: typeof p.is_available === 'boolean' ? p.is_available : null,
    is_available: typeof p.is_available === 'boolean' ? p.is_available : false,
    stock_status: typeof p.is_available !== 'boolean' ? 'verification_failed' : (p.is_available ? 'available' : 'sold_out')
  };
}

async function gotsmsAssertOwns(userId, rentId) {
  const { data } = await supabase
    .from('number_orders')
    .select('id, price, code, status, notes, phone_number, service_name, user_id, customer_id, order_id, refunded')
    .eq('user_id', userId)
    .eq('source', 'gotsms')
    .eq('idempotency_key', `gotsms-${rentId}`)
    .maybeSingle();
  return data || null;
}

function gotsmsRenewPriceNgn(orderRow) {
  const p = Math.round(Number(orderRow && orderRow.price) || 0);
  return p > 0 ? p : 0;
}

async function gotsmsSyncAutorenewCharges(userId, rentId, liveRent) {
  if (!userId || !rentId || !liveRent) return { charged: false, disabled: false };
  const order = await gotsmsAssertOwns(userId, rentId);
  if (!order) return { charged: false, disabled: false };

  const price = gotsmsRenewPriceNgn(order);
  const liveTill = liveRent.active_till ? Date.parse(String(liveRent.active_till)) : 0;
  const storedTill = order.code && !isNaN(Date.parse(String(order.code))) ? Date.parse(String(order.code)) : 0;
  const autoOn = liveRent.is_included_for_next_renewal === true;

  if (autoOn && price > 0) {
    try {
      const { data: prof } = await supabase.from('profiles').select('balance,balance_usd').eq('id', userId).maybeSingle();
      const bal = Number(prof && prof.balance) || 0;
      const combined = bal + (Number(prof && prof.balance_usd) || 0) * WALLET_USD_RATE;
      if (combined + 0.0001 < price) {
        const toggle = await gotsmsFetch(`/api/rents/${encodeURIComponent(rentId)}/renewal/toggle`, { method: 'POST' });
        if (!toggle.ok || toggle.data?.success === false) {
          return {
            charged: false,
            disabled: false,
            message: 'Wallet balance is insufficient and the supplier did not confirm auto-renew was turned off. Contact support before the renewal time.'
          };
        }
        return {
          charged: false,
          disabled: true,
          message: 'Auto-renew turned off — need ₦' + price.toLocaleString() + ' in wallet (same as this rental).'
        };
      }
    } catch (_) {
      return {
        charged: false,
        disabled: false,
        message: 'Could not verify wallet balance or update auto-renewal. Please retry or contact support.'
      };
    }
  }

  if (liveTill && storedTill && liveTill > storedTill + 60 * 1000 && price > 0) {
    const idem = 'gotsms-renew-' + rentId + '-' + liveTill;
    // Atomic claim: only the single request that moves the stored expiry forward may charge.
    // Without this, every poll (page load, 8s refresh, plan modal, other tabs) raced here and wrote the same renewal several times.
    try {
      const claim = await supabase
        .from('number_orders')
        .update({ code: new Date(liveTill).toISOString(), status: 'active' })
        .eq('id', order.id)
        .eq('code', order.code)
        .select('id');
      if (claim.error || !claim.data || !claim.data.length) {
        return { charged: false, disabled: false, already: true };
      }
    } catch (_) {
      return { charged: false, disabled: false, already: true };
    }
    try {
      const { data: prior } = await supabase
        .from('transactions')
        .select('id')
        .eq('user_id', userId)
        .eq('subtitle', idem)
        .maybeSingle();
      if (prior) {
        await supabase.from('number_orders').update({ code: new Date(liveTill).toISOString(), status: 'active' }).eq('id', order.id);
        return { charged: false, disabled: false, already: true };
      }
    } catch (_) {}

    const debit = await debitWallet(supabase, userId, price);
    if (!debit.ok) {
      let disabled = !autoOn;
      if (autoOn) {
        try {
          const toggle = await gotsmsFetch(`/api/rents/${encodeURIComponent(rentId)}/renewal/toggle`, { method: 'POST' });
          disabled = !!(toggle.ok && toggle.data?.success !== false);
        } catch (_) {}
      }
      return {
        charged: false,
        disabled,
        message: disabled
          ? 'Renewal blocked because your combined wallet balance is insufficient. Auto-renew is off.'
          : 'Renewal could not be charged and auto-renew could not be confirmed off. Contact support before the next renewal.'
      };
    }
    try {
      await supabase.from('transactions').insert({
        user_id: userId,
        customer_id: order.customer_id,
        type: 'debit',
        category: 'MJ SMS',
        title: 'USA rental auto-renew',
        subtitle: idem,
        amount: '₦' + price.toLocaleString(),
        amount_ngn: debit.ngn_debited,
        amount_usd: debit.usd_debited,
        external_reference: String(debit.wallet_debit_id),
        status: 'completed'
      });
    } catch (e) {
      console.warn('[gotsms renew] tx', e.message || e);
    }
    try {
      await supabase.from('number_orders').update({
        code: new Date(liveTill).toISOString(),
        status: 'active',
        wallet_debit_id: debit.wallet_debit_id
      }).eq('id', order.id);
    } catch (_) {}
    return { charged: true, disabled: false, amount: price };
  }

  if (liveTill && (!storedTill || Math.abs(liveTill - storedTill) > 60000)) {
    try {
      await supabase.from('number_orders').update({ code: new Date(liveTill).toISOString() }).eq('id', order.id);
    } catch (_) {}
  }
  return { charged: false, disabled: false };
}



/** Never show the supplier's name (or its raw wording) to customers. */
function gotsmsSafeMsg(m, fallback) {
  let t = String(m == null ? '' : m).trim();
  if (!t) return fallback || '';
  // Remove any supplier URL/domain first, then every supplier brand we use behind the scenes.
  t = t.replace(/https?:\/\/\S*(gotsms|got-sms|sms-?bus|smsbus|grizzly|virtualsms)\S*/ig, '')
       .replace(/\b[a-z0-9.-]*(gotsms|got-sms|smsbus|sms-bus|grizzlysms|virtualsms)[a-z0-9.-]*\.(org|com|io|net)\b/ig, '')
       .replace(/got\s*-?\s*sms(\.org)?/ig, 'MJ HUB')
       .replace(/sms\s*-?\s*bus/ig, 'MJ HUB')
       .replace(/grizzly\s*-?\s*sms/ig, 'MJ HUB')
       .replace(/virtual\s*-?\s*sms/ig, 'MJ HUB')
       .replace(/\bsupplier\b/ig, 'provider')
       .replace(/\s{2,}/g, ' ');
  return t.trim() || fallback || '';
}

/** Customer price (NGN) for one supplier plan-switch option. Fixed duration table first, USD markup as fallback. */
function gotsmsTransitionPriceNgn(o) {
  if (!o || typeof o !== 'object') return 0;
  const fixed = gotsmsFixedDurationPriceNgn(o);
  if (fixed != null && fixed > 0) return fixed;
  const usd = Number(o.price != null ? o.price : (o.price_usd != null ? o.price_usd : o.amount)) || 0;
  return usd > 0 ? gotsmsSellPriceNgn(usd) : 0;
}

/** Browser-safe plan-switch option: has price_ngn (the old shape had only supplier USD, so the UI showed "Price unavailable"). */
function gotsmsPublicTransitionOption(o) {
  if (!o || typeof o !== 'object') return o;
  const pid = o.plan_id != null ? o.plan_id : o.id;
  return {
    plan_id: pid,
    id: pid,
    billing_type: o.billing_type,
    duration_type: o.duration_type,
    duration_in_type: o.duration_in_type,
    duration_translation: o.duration_translation,
    price_ngn: gotsmsTransitionPriceNgn(o),
    is_available: !gotsmsPlanUnavailable(o)
  };
}

/** Admin-set plan prices (number_services) win over the default price, same as gotsms_plans. */
async function gotsmsApplyAdminPlanPrices(options) {
  try {
    const list = Array.isArray(options) ? options : [];
    const ids = list.map((o) => String(o && (o.plan_id != null ? o.plan_id : o.id) || '')).filter(Boolean);
    if (!ids.length) return list;
    const { data: rows } = await supabase
      .from('number_services')
      .select('service_id, service_name, price, price_source, is_available')
      .eq('source', 'gotsms')
      .in('service_id', ids);
    const by = new Map((rows || []).map((r) => [String(r.service_id), r]));
    return list.map((o) => {
      const db = by.get(String(o.plan_id != null ? o.plan_id : o.id));
      if (!db) return o;
      const out = { ...o };
      if (db.price_source === 'admin' && Number(db.price) > 0 && !['15_minute','1_day'].includes(gotsmsDurationKey(o))) out.price_ngn = Number(db.price);
      if (db.is_available === false && db.price_source === 'admin') out.is_available = false;
      return out;
    });
  } catch (_) { return options; }
}

/**
 * ONE transaction row per rental purchase:
 *   purchase  -> status "pending"
 *   first SMS -> same row becomes "completed"
 *   cancel    -> same row becomes "refunded"
 * Never inserts a second purchase row for the same rental.
 */
async function gotsmsRecordPurchaseTx({ userId, customerId, rent, priceNgn, orderId, title, subtitle, walletDebitId }) {
  const ref = String(rent && rent.id != null ? rent.id : '');
  if (!ref) return false;
  try {
    const { data: existing } = await supabase
      .from('transactions')
      .select('id')
      .eq('user_id', userId)
      .eq('type', 'purchase')
      .eq('category', 'MJ SMS')
      .eq('external_reference', ref)
      .limit(1);
    if (existing && existing.length) return true;
  } catch (_) {}
  let debitSplit = null;
  if (walletDebitId) {
    const { data: debitRow } = await supabase.from('wallet_debits').select('ngn_amt, usd_amt').eq('id', walletDebitId).eq('user_id', userId).maybeSingle();
    if (debitRow) debitSplit = debitRow;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const tx = await supabase.from('transactions').insert({
      user_id: userId,
      customer_id: customerId,
      type: 'purchase',
      category: 'MJ SMS',
      title: title,
      subtitle: subtitle,
      amount: `₦${Number(priceNgn).toLocaleString()}`,
      amount_ngn: debitSplit ? Number(debitSplit.ngn_amt || 0) : Number(priceNgn),
      amount_usd: debitSplit ? Number(debitSplit.usd_amt || 0) : 0,
      status: 'pending',
      external_reference: ref,
      notes: orderId ? `order_id:${orderId}` : null,

    });
    if (!tx.error) return true;
    console.error('[gotsms] purchase tx insert attempt ' + (attempt + 1), tx.error.message);
  }
  return false;
}

/** Move the rental's single purchase row to a new status. Returns true if a row changed. */
async function gotsmsSetPurchaseTxStatus(userId, rentId, fromStatuses, toStatus) {
  try {
    const { data, error } = await supabase
      .from('transactions')
      .update({ status: toStatus })
      .eq('user_id', userId)
      .eq('type', 'purchase')
      .eq('category', 'MJ SMS')
      .eq('external_reference', String(rentId))
      .in('status', fromStatuses)
      .select('id');
    if (error) { console.warn('[gotsms] tx status', toStatus, error.message); return false; }
    return !!(data && data.length);
  } catch (e) { console.warn('[gotsms] tx status', e.message || e); return false; }
}

function gotsmsIsMultiPackOrder(orderRow) {
  const n = String(orderRow?.service_name || '');
  return /multi-pack|multipack|\[multi\]/i.test(n);
}

/** Remove a definitively rejected GotSMS attempt after the exact wallet refund succeeds.
 * Failed purchases are not customer orders or purchase-history transactions.
 * Keep the pending rows only when the refund itself needs reconciliation.
 */
async function gotsmsDiscardRejectedAttempt({ userId, orderRowId, walletDebitId, externalReference }) {
  const ref = String(externalReference || walletDebitId || '');
  try {
    let txQuery = supabase.from('transactions').delete()
      .eq('user_id', userId).eq('category', 'MJ SMS').eq('type', 'purchase');
    txQuery = txQuery.eq('external_reference', ref);
    const { error: txError } = await txQuery;
    if (txError) console.warn('[gotsms] rejected purchase transaction cleanup failed:', txError.message);
  } catch (e) {
    console.warn('[gotsms] rejected purchase transaction cleanup threw:', e?.message || e);
  }
  if (orderRowId) {
    try {
      const { error } = await supabase.from('number_orders').delete()
        .eq('id', orderRowId).eq('user_id', userId).eq('source', 'gotsms');
      if (error) console.warn('[gotsms] rejected order cleanup failed:', error.message);
    } catch (e) {
      console.warn('[gotsms] rejected order cleanup threw:', e?.message || e);
    }
  }
}

async function gotsmsSaveOrder({ userId, customerId, rentId, phone, serviceName, serviceId, priceNgn, supplierUsd, status, activeTill, planLabel, carrierName, areaCode, walletDebitId }) {
  const orderId = `GS-${String(rentId || '').slice(0, 8)}-${Date.now().toString(36)}`;
  // number_orders has no dedicated active_till/carrier columns on all envs —
  // store expiry ISO in `code` (rental marker) and extras in service_name suffix.
  const bits = [serviceName || 'USA rental'];
  if (planLabel) bits.push(String(planLabel));
  if (carrierName) bits.push(String(carrierName));
  if (areaCode) bits.push('Area ' + String(areaCode));
  const displayName = bits.filter(Boolean).join(' · ');
  const row = {
    source: 'gotsms',
    user_id: userId,
    customer_id: customerId || null,
    order_id: orderId,
    idempotency_key: `gotsms-${rentId}`,
    country_id: 12,
    country_name: 'United States',
    service_id: serviceId || 'gotsms',
    service_name: displayName,
    phone_number: phone || null,
    price: priceNgn,
    wallet_debit_id: Number(walletDebitId) || null,
    supplier_price: supplierUsd,
    currency: 'NGN',
    status: status || 'active',
    // ISO expiry for countdown (not an SMS code — rentals use inbox API for codes)
    code: activeTill ? String(activeTill) : null,
    refunded: false
  };
  if (typeof insertNumberOrder === 'function') {
    const r = await insertNumberOrder(row);
    if (r?.error) throw new Error('Could not save GotSMS rental order: ' + r.error.message);
    if (r?.data?.id) return orderId;
  } else {
    const { data, error } = await supabase.from('number_orders').insert(row).select('id').single();
    if (error) throw new Error('Could not save GotSMS rental order: ' + error.message);
    return orderId;
  }
  return orderId;
}


function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}


/** Fields safe to send to the browser — never cost, tokens, or provider names */
function publicOrderPayload(data) {
  if (!data || typeof data !== 'object') return data;
  const out = { ...data };
  delete out.supplier_price;
  delete out.supplier_usd;
  delete out.cost;
  delete out.cost_usd;
  delete out.token;
  delete out.api_key;
  return out;
}

async function requireAuth(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Please sign in to continue' };
  const {
    data: { user },
    error
  } = await supabase.auth.getUser(token);
  if (error || !user) return { ok: false, status: 401, message: 'Session expired. Sign in again.' };
  return { ok: true, userId: user.id };
}


async function findSmsBusRentRecipient(identifier, senderUserId) {
  let lookup = String(identifier || '').trim();
  if (lookup.startsWith('@')) lookup = lookup.slice(1);
  if (!lookup || lookup.length > 254 || /[%*]/.test(lookup)) {
    return { ok: false, message: 'Enter a valid MJ HUB username or registered email.' };
  }
  const isEmail = lookup.includes('@');
  if (isEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lookup)) {
    return { ok: false, message: 'Enter a valid registered email address.' };
  }
  if (!isEmail && !/^[A-Za-z0-9_.-]{3,32}$/.test(lookup)) {
    return { ok: false, message: 'Enter a valid MJ HUB username.' };
  }
  let query = supabase.from('profiles')
    .select('id, username, full_name, customer_id, is_banned, banned_until')
    .limit(2);
  query = isEmail ? query.eq('email', lookup.toLowerCase()) : query.eq('username', lookup.toLowerCase());
  const { data, error } = await query;
  if (error) {
    console.error('[smsbus rent transfer] recipient lookup failed', error.message);
    return { ok: false, message: 'Could not verify that MJ HUB account. Try again.' };
  }
  const matches = data || [];
  if (matches.length !== 1) return { ok: false, message: 'No matching MJ HUB account was found.' };
  const recipient = matches[0];
  if (recipient.id === senderUserId) return { ok: false, message: 'You cannot transfer a rental to your own account.' };
  if (recipient.is_banned || (recipient.banned_until && Date.parse(recipient.banned_until) > Date.now())) {
    return { ok: false, message: 'This account cannot receive rental transfers.' };
  }
  return { ok: true, recipient };
}

function smsBusRentTransferState(row) {
  const status = String(row && row.status || '').toLowerCase();
  const expiryMs = Date.parse(String(row && row.code || '')) || 0;
  const terminal = !!(row && row.refunded) || ['refunded','cancelled','canceled','expired'].includes(status);
  const active = !terminal && (!expiryMs || expiryMs > Date.now());
  const inbox = parseRentInboxNotes(row && row.notes);
  const hasSms = /sms\s*received/i.test(String(row && row.service_name || '')) || inbox.length > 0;
  const cancelEndsAt = row && row.created_at ? Date.parse(row.created_at) + 20 * 60 * 1000 : 0;
  const canCancel = active && !hasSms && !!cancelEndsAt && Date.now() < cancelEndsAt;
  return { active, expiryMs, inboxCount: inbox.length, hasSms, cancelEndsAt, canCancel };
}
 
async function refreshSmsBusRentInbox(row) {
  let areaCode = String(row.country_name || '').toUpperCase().trim();
  const reverse = { CANADA:'CA', 'UNITED STATES':'US', USA:'US', 'UNITED KINGDOM':'GB', UK:'GB' };
  if (areaCode.length > 3) areaCode = reverse[areaCode] || (String(row.service_name || '').match(/\b([A-Z]{2})\b/) || [])[1] || areaCode.slice(0,2);
  let mobile = String(row.phone_number || '').replace(/\D/g, '');
  if (mobile.length > 10 && mobile.startsWith('1')) mobile = mobile.slice(1);
  if (!areaCode || !mobile) return { ok: false, message: 'Could not verify the rental inbox. Try again.' };

  let bus;
  try {
    bus = await smsbusGet(RENT_BASE, '/v1/rent/get/sms', { area_code: areaCode, mobile_number: mobile });
  } catch (e) {
    console.warn('[smsbus rent transfer] inbox verification failed', e?.message || e);
    return { ok: false, message: 'Could not verify the latest inbox messages. No transfer was made. Try again.' };
  }
  const raw = bus && bus.data || {};
  const noMessages = Number(raw.code) === 50101 || /no sms|no message|empty inbox/i.test(String(raw.message || raw.msg || ''));
  if (!busOk(raw) && !noMessages) {
    console.warn('[smsbus rent transfer] supplier inbox check not confirmed', raw.code || bus?.http);
    return { ok: false, message: 'The latest inbox could not be verified. No transfer was made. Try again shortly.' };
  }

  const incoming = [];
  if (busOk(raw) && raw.data) {
    const d = raw.data;
    if (Array.isArray(d)) {
      d.forEach(m => incoming.push({
        body: m.content || m.body || m.text || m.message || '',
        code: m.code || '',
        received_at: m.receive_at || m.received_at || m.time || null,
        from: m.from || m.sender || ''
      }));
    } else if (typeof d === 'object') {
      const body = d.content || d.body || d.text || d.message || '';
      if (body) incoming.push({
        body, code: d.code || '',
        received_at: d.receive_at || d.received_at || null,
        from: d.from || d.sender || ''
      });
    } else if (typeof d === 'string' && d.trim()) {
      incoming.push({ body: d, code: '', received_at: null, from: '' });
    }
  }

  const messages = mergeRentInbox(parseRentInboxNotes(row.notes), incoming);
  const patch = { notes: packRentInboxNotes(messages, row.notes) };
  const name = String(row.service_name || '');
  if (messages.length && !/sms\s*received/i.test(name)) {
    patch.service_name = (name || 'Rental') + ' · SMS received';
  }
  const { error } = await supabase.from('number_orders').update(patch)
    .eq('id', row.id).eq('user_id', row.user_id);
  if (error) {
    console.error('[smsbus rent transfer] inbox history persistence failed', error.message);
    return { ok: false, message: 'The inbox history could not be secured for transfer. No transfer was made.' };
  }
  return { ok: true, row: { ...row, ...patch }, messages };
}


async function smsbusGet(base, path, params = {}) {
  if (!TOKEN) throw new Error('SMSBUS_API_TOKEN is not configured');
  const q = new URLSearchParams({ token: TOKEN, ...params });
  const url = `${base}${path}?${q.toString()}`;
  const r = await fetch(url, {
    method: 'GET', headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(20000)
  });
  const data = await r.json().catch(() => ({}));
  return { http: r.status, data };
}

function busOk(data) {
  return data && (data.code === 200 || data.code === '200');
}


/**
 * Claim order for refund once, then credit wallet (idempotent).
 * Prevents double-credit when Cancel + auto-expiry race.
 */
async function claimAndRefundSmsBusOrder(order, userId, opts = {}) {
  const srcGuard = String(order && order.source || '').toLowerCase();
  if (srcGuard === 'gotsms' || srcGuard === 'smsbus_rent') {
    return { refunded: false, reason: 'wrong_source' };
  }
  if (!order || !order.id) return { refunded: false, reason: 'missing_order' };
  if (order.refunded || ['refunded', 'completed', 'expired', 'cancelled', 'canceled'].includes(String(order.status || '').toLowerCase())) {
    return { refunded: false, reason: 'already_final' };
  }

  const subtitle = opts.subtitle || 'No SMS — balance restored';
  const finalStatus = opts.status || 'refunded';
  // Only refund open orders (not completed with a code)
  if (order.status === 'completed' && order.code) {
    return { refunded: false, reason: 'already_final' };
  }
  async function tryClaim(statusValue) {
    // BUG FIX (was the root cause of a 27x duplicate refund incident):
    // this only excluded status='completed', not status='refunded' — so
    // once the FIRST call successfully refunded an order (setting its
    // status to 'refunded'), that row still matched .neq('status',
    // 'completed') and could be refunded again by every subsequent call,
    // unlimited times. Repeated/rapid retries (e.g. a user tapping Cancel
    // many times while seeing errors) each independently won this "atomic"
    // claim because it was never actually excluding already-refunded rows
    // at the database level — only via a single in-memory check up top,
    // which isn't reliable under concurrent or rapid-fire requests. Adding
    // .eq('refunded', false) here means the database itself only lets ONE
    // of any number of simultaneous/rapid calls actually win this update —
    // every other one matches zero rows and returns claimed=null below.
    return supabase
      .from('number_orders')
      .update({
        status: statusValue,
        refunded: true,
        updated_at: new Date().toISOString()
      })
      .eq('id', order.id)
      .eq('refunded', false)
      .in('status', ['waiting_for_code', 'pending', 'active', 'waiting', 'processing'])
      .select('id, price')
      .maybeSingle();
  }

  let claimed = null;
  let claimErr = null;
  ({ data: claimed, error: claimErr } = await tryClaim(finalStatus));
  if (claimErr && finalStatus !== 'refunded') {
    console.warn('[smsbus claimAndRefund] status', finalStatus, 'rejected, retry refunded:', claimErr.message);
    ({ data: claimed, error: claimErr } = await tryClaim('refunded'));
  }

  if (claimErr) {
    console.error('[smsbus claimAndRefund]', claimErr.message);
    return { refunded: false, reason: 'claim_error', error: claimErr.message };
  }
  if (!claimed) return { refunded: false, reason: 'already_final' };

  const refundAmount = Number(order.price != null ? order.price : claimed.price) || 0;

  // The number_orders update above fires trg_mj_refund_number_order_wallet.
  // That trigger performs the exact-debit wallet restoration, debit marker,
  // order state and transaction reconciliation in ONE database transaction.
  // Do not write another refund transaction or heuristically update a recent
  // transaction here: doing so can create duplicate/conflicting ledger rows.
  let newBalance = null;
  if (refundAmount > 0) {
    const { data: profile } = await supabase.from('profiles').select('balance').eq('id', userId).maybeSingle();
    if (profile) newBalance = Number(profile.balance || 0);
  }
  try {
    await notifyUserPush(
      userId,
      /expir/i.test(String(opts.subtitle || opts.status || '')) ? 'SMS expired — refunded' : 'SMS canceled — refunded',
      '₦' + Number(order.price || claimed?.price || 0).toLocaleString() + ' was returned to your wallet.',
      '/sms-history.html',
      'sms_refund'
    );
  } catch (_) {}
  return { refunded: true, amount: refundAmount, new_balance: newBalance };
}

function parseSupplierBalance(data) {
  if (data == null) return null;
  if (typeof data === 'number') return data;
  if (typeof data === 'string' && /^-?\d+(\.\d+)?$/.test(data.trim())) return Number(data);
  if (typeof data === 'object') {
    const v = data.balance ?? data.amount ?? data.credit ?? data.funds ?? data.money;
    if (v != null) return Number(v);
  }
  return null;
}

const SMSBUS_CANCEL_COOLDOWN_MS = 60 * 1000; // 1 minute (supplier min is ~30s)
const SMSBUS_EXPIRY_MS = 5 * 60 * 1000; // Server 2 numbers last 5 minutes


/** Persist Server 2 catalog. Never overwrites admin selling price or forced hide. */
async function syncSmsBusCatalog() {
  const usdToNgn =
    1450;
  const [countriesRes, projectsRes] = await Promise.all([
    smsbusGet(OTP_BASE, '/list/countries'),
    smsbusGet(OTP_BASE, '/list/projects')
  ]);
  if (!busOk(countriesRes.data)) {
    throw new Error(countriesRes.data?.message || 'Could not load countries');
  }
  if (!busOk(projectsRes.data)) {
    throw new Error(projectsRes.data?.message || 'Could not load projects');
  }

  const countries = Object.values(countriesRes.data.data || {}).map((c) => ({
    id: String(c.id),
    name: c.title || c.name || String(c.id)
  }));
  const nameById = {};
  Object.values(projectsRes.data.data || {}).forEach((pr) => {
    nameById[String(pr.id)] = pr.title || pr.name || String(pr.id);
  });

  let newCount = 0;
  let updatedCount = 0;
  let errors = 0;

  // Concurrency-limited country price pulls
  const queue = 4;
  for (let i = 0; i < countries.length; i += queue) {
    const slice = countries.slice(i, i + queue);
    await Promise.all(
      slice.map(async (country) => {
        try {
          const { data: priceData } = await smsbusGet(OTP_BASE, '/list/prices', {
            country_id: country.id
          });
          if (!busOk(priceData)) return;

          const entries = Object.values(priceData.data || {});
          if (!entries.length) return;

          const { data: existingRows } = await supabase
            .from('number_services')
            .select('id, service_id, price, is_available, price_source, supplier_price, available_quantity, service_name')
            .eq('source', 'smsbus')
            .eq('country_id', country.id);

          const existingMap = new Map(
            (existingRows || []).map((r) => [String(r.service_id), r])
          );
          const now = new Date().toISOString();
          const toInsert = [];
          const toUpdate = [];

          for (const row of entries) {
            const sid = String(row.project_id);
            if (!sid || sid === 'undefined') continue;
            const costUsd = Number(row.cost || row.price || 0);
            const stock = Number(row.total_count || row.count || 0);
            const serviceName =
              nameById[sid] ||
              (row.title && !/united|russia|state|country/i.test(String(row.title))
                ? row.title
                : '') ||
              `Service ${sid}`;
            const prev = existingMap.get(sid);

            if (prev) {
              // NEVER touch selling price (admin). Only write when supplier data actually changed.
              const nextAvail = prev.is_available === false ? false : stock > 0;
              const nextCost = costUsd > 0 ? costUsd : Number(prev.supplier_price || 0);
              const sameCost = Number(prev.supplier_price || 0) === Number(nextCost || 0);
              const sameQty = Number(prev.available_quantity || 0) === stock;
              const sameName = String(prev.service_name || '') === String(serviceName);
              const sameAvail = !!prev.is_available === !!nextAvail;
              if (sameCost && sameQty && sameName && sameAvail) {
                continue; // unchanged — skip DB write
              }
              const fields = {
                country_name: country.name,
                service_name: serviceName,
                available_quantity: stock,
                is_available: nextAvail,
                updated_at: now
              };
              if (costUsd > 0) fields.supplier_price = costUsd;
              toUpdate.push({ id: prev.id, ...fields });
            } else {
              toInsert.push({
                source: 'smsbus',
                country_id: country.id,
                country_name: country.name,
                service_id: sid,
                service_name: serviceName,
                supplier_price: costUsd > 0 ? costUsd : null,
                price: applyMarkup(costUsd || 0.01, usdToNgn),
                price_source: 'system',
                currency: 'NGN',
                available_quantity: stock,
                is_available: stock > 0,
                updated_at: now
              });
            }
          }

          for (const u of toUpdate) {
            const { id, ...fields } = u;
            const { error } = await supabase.from('number_services').update(fields).eq('id', id);
            if (error) errors += 1;
            else updatedCount += 1;
          }
          if (toInsert.length) {
            const { error } = await supabase.from('number_services').insert(toInsert);
            if (error) {
              // fallback one-by-one
              for (const row of toInsert) {
                const { error: e2 } = await supabase.from('number_services').insert(row);
                if (e2) errors += 1;
                else newCount += 1;
              }
            } else {
              newCount += toInsert.length;
            }
          }
        } catch (e) {
          console.error('[smsbus catalog]', country.id, e.message);
          errors += 1;
        }
      })
    );
  }

  return { newCount, updatedCount, errors, countries: countries.length };
}




async function insertNumberOrder(row) {
  const lastErrors = [];

  // idempotency_key is NOT NULL with a UNIQUE(source, idempotency_key)
  // index — every insert attempt below was missing it entirely, so every
  // single one was failing that constraint silently. Derive a stable,
  // per-order value from order_id (already unique per purchase from the
  // supplier) so this can never collide across real orders.
  const idemKey = row.idempotency_key || `${row.source || 'smsbus'}-${row.order_id}`;
  row = { ...row, idempotency_key: idemKey };

  // Build progressive payloads — strip fields that often break older schemas
  const variants = [];
  const full = { ...row };
  variants.push(full);

  const asStringCountry = { ...row, country_id: row.country_id != null ? String(row.country_id) : null };
  variants.push(asStringCountry);

  // Keep supplier_price (USD) on as many variants as possible — admin profit needs it
  const noOptional = { ...row };
  for (const k of ['currency', 'refunded', 'time_left', 'customer_id', 'code']) {
    delete noOptional[k];
  }
  variants.push(noOptional);
  variants.push({ ...noOptional, country_id: row.country_id != null ? String(row.country_id) : null });

  // Without source (if CHECK constraint only allows grizzlysms)
  const noSource = { ...noOptional };
  delete noSource.source;
  variants.push(noSource);

  // Absolute minimum — still keep supplier USD when present
  variants.push({
    user_id: row.user_id,
    order_id: String(row.order_id),
    idempotency_key: idemKey,
    phone_number: row.phone_number || null,
    status: row.status || 'waiting_for_code',
    price: row.price != null ? row.price : null,
    supplier_price: row.supplier_price != null ? row.supplier_price : null,
    service_name: row.service_name || null,
    country_name: row.country_name || null,
    source: row.source || 'smsbus'
  });
  variants.push({
    user_id: row.user_id,
    order_id: String(row.order_id),
    idempotency_key: idemKey,
    phone_number: row.phone_number || null,
    status: 'waiting_for_code',
    price: row.price,
    supplier_price: row.supplier_price != null ? row.supplier_price : null
  });

  for (const attempt of variants) {
    // drop undefined keys
    const payload = {};
    for (const [k, v] of Object.entries(attempt)) {
      if (v !== undefined) payload[k] = v;
    }
    const { data, error } = await supabase.from('number_orders').insert(payload).select('id, order_id').maybeSingle();
    if (!error) return { error: null, row: payload, id: data && data.id };
    const msg = String(error.message || error.code || '');
    lastErrors.push(msg);
    if (/duplicate|unique/i.test(msg)) {
      return { error: null, row: payload, duplicate: true };
    }
  }

  return {
    error: { message: lastErrors.filter(Boolean).slice(-3).join(' | ') || 'insert failed' }
  };
}


/** Code after refund: re-debit and complete (supplier delivered). Idempotent. */
async function reclaimAndCompleteSmsBus(order, userId, code) {
  if (!order?.id || !code) return { ok: false, reason: 'missing' };
  if (order.status === 'completed' && order.code) {
    return { ok: true, already: true, order };
  }

  const { data: claimed, error: claimErr } = await supabase
    .from('number_orders')
    .update({
      status: 'completed',
      code: String(code),
      refunded: false,
      updated_at: new Date().toISOString()
    })
    .eq('id', order.id)
    .eq('refunded', true)
    .neq('status', 'completed')
    .select('id, price, phone_number, service_name, country_name, order_id, customer_id')
    .maybeSingle();

  if (claimErr) {
    console.error('[reclaimAndCompleteSmsBus]', claimErr.message);
    return { ok: false, reason: 'claim_error' };
  }
  if (!claimed) {
    const { data: current } = await supabase.from('number_orders').select('*').eq('id', order.id).single();
    if (current?.status === 'completed' && current?.code) {
      return { ok: true, already: true, order: current };
    }
    return { ok: false, reason: 'not_reclaimable', order: current };
  }

  const price = Number(order.price != null ? order.price : claimed.price) || 0;
  let newBalance = null;
  let newBalanceUsd = null;
  let walletDebitId = null;
  if (price > 0) {
    const debit = await debitWallet(supabase, userId, price);
    if (!debit.ok) {
      await supabase.from('number_orders').update({
        status: 'refunded',
        refunded: true,
        code: null
      }).eq('id', order.id);
      return { ok: false, reason: 'insufficient_balance', balance_ngn: debit.balance_ngn, balance_usd: debit.balance_usd };
    }
    newBalance = debit.balance_ngn;
    newBalanceUsd = debit.balance_usd;
    walletDebitId = debit.wallet_debit_id;
    await supabase.from('number_orders').update({ wallet_debit_id: walletDebitId }).eq('id', order.id);
    try {
      await supabase.from('transactions').insert({
        user_id: userId,
        customer_id: claimed.customer_id || order.customer_id,
        type: 'purchase',
        category: 'MJ SMS',
        title: claimed.service_name || order.service_name || 'SMS',
        subtitle: 'Code received after refund — recharged',
        amount: `₦${price.toLocaleString()}`,
        amount_ngn: debit.ngn_debited,
        external_reference: String(walletDebitId),
        status: 'completed'
      });
    } catch (e) {
      console.warn('[reclaimAndComplete] tx', e.message || e);
    }
  }

  return {
    ok: true,
    recharged: true,
    amount: price,
    new_balance: newBalance,
    new_balance_usd: newBalanceUsd,
    wallet_debit_id: walletDebitId,
    code: String(code)
  };
}


async function markTxStatus(userId, orderId, phone, status) {
  try {
    // Resolve the purchase through its owned number_orders row. Searching the
    // latest 25 SMS transactions by phone/order substring can update another
    // purchase when a number is reused or order IDs overlap.
    const { data: order, error: orderError } = await supabase.from('number_orders')
      .select('wallet_debit_id')
      .eq('user_id', userId)
      .eq('source', 'smsbus')
      .eq('order_id', String(orderId))
      .maybeSingle();
    if (orderError || !order?.wallet_debit_id) return false;
    const { data, error } = await supabase.from('transactions')
      .update({ status })
      .eq('user_id', userId)
      .eq('category', 'MJ SMS')
      .eq('type', 'purchase')
      .eq('external_reference', String(order.wallet_debit_id))
      .select('id');
    if (error) throw error;
    return !!(data && data.length);
  } catch (error) {
    console.warn('[sms-bus transaction status update]', error?.message || error);
    return false;
  }
}



/** Background / history: expire Server 2 OTP past window without opening number page. */
async function handleExpireStaleSmsBus(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  const isCron =
    (cronSecret && authHeader === `Bearer ${cronSecret}`) ||
    req.headers['x-vercel-cron'] === '1';

  let scopeUserId = null;
  if (!isCron) {
    const auth = await requireAuth(req);
    if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
    const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
    if (prof?.is_admin) scopeUserId = null;
    else scopeUserId = auth.userId;
  }

  const cutoff = new Date(Date.now() - SMSBUS_EXPIRY_MS).toISOString();
  let q = supabase
    .from('number_orders')
    .select('id, user_id, order_id, price, status, refunded, created_at, phone_number, service_name, customer_id')
    .eq('source', 'smsbus')
    .eq('status', 'waiting_for_code')
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(200);
  if (scopeUserId) q = q.eq('user_id', scopeUserId);
  const { data: rows, error } = await q;

  if (error) {
    console.error('[smsbus expire_stale]', error.message);
    return json(res, 500, { success: false, message: error.message });
  }

  const stale = (rows || []).filter((o) => o.refunded !== true);
  let expired = 0;
  let skipped = 0;
  for (const order of stale) {
    try {
      if (order.order_id) {
        try {
          await smsbusGet(OTP_BASE, '/cancel', { request_id: String(order.order_id) });
        } catch (_) {}
      }
      const result = await claimAndRefundSmsBusOrder(order, order.user_id, {
        status: 'expired',
        subtitle: 'Expired — no SMS, balance restored'
      });
      if (result.refunded) expired += 1;
      else skipped += 1;
    } catch (e) {
      console.error('[smsbus expire_stale]', order.id, e.message);
      skipped += 1;
    }
  }

  return json(res, 200, {
    success: true,
    scanned: (stale || []).length,
    expired,
    skipped,
    cutoff
  });
}


export default async function handler(req, res) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return json(res, 500, {
      success: false,
      message: 'Something went wrong on our side. Please contact support.'
    });
  }

  try {
    const url = new URL(req.url, 'http://localhost');
    const action = (url.searchParams.get('action') || '').toLowerCase();
    const method = (req.method || 'GET').toUpperCase();

    // MJ Mails shares this existing serverless function to stay within the Vercel Hobby limit.
    if (action.startsWith('mails_')) {
      return handleMjMails({ req, res, url, supabase, requireAuth, json });
    }

    // GotSMS push webhooks (no user session — HMAC verified)
    const pathLower = String(url.pathname || '').toLowerCase();
    if (
      method === 'POST' &&
      (action === 'gotsms_webhook' || pathLower.includes('gotsms-webhook') || pathLower.includes('gotsms_webhook'))
    ) {
      return gotsmsHandleWebhook(req, res);
    }

    // VirtualSMS Platform Rental is isolated from Server 3 OTP and GotSMS rental handlers.
    if (action.startsWith('vsrent_')) {
      return handleVirtualSmsRental({
        req, res, url, action, method, supabase, requireAuth, debitWalletStrict, json, readRawBody, notifyUserPush
      });
    }

    if (!TOKEN) {
      return json(res, 503, {
        success: false,
        message: 'This server is temporarily unavailable. Contact support if it keeps happening.'
      });
    }

    // ——— Public-ish catalog (still require auth so only customers hit supplier) ———
    // Supplier wallet balance is never exposed to customers
    if (method === 'GET' && action === 'balance') {
      return json(res, 403, {
        success: false,
        message: 'Not available'
      });
    }

    if (method === 'GET' && action === 'countries') {
      const { data } = await smsbusGet(OTP_BASE, '/list/countries');
      if (!busOk(data)) return json(res, 400, { success: false, message: data.message || 'Countries error' });
      const list = Object.values(data.data || {}).map((c) => ({
        id: c.id,
        title: c.title || c.name || String(c.id),
        code: c.code || ''
      }));
      return json(res, 200, { success: true, data: list });
    }

    if (method === 'GET' && action === 'projects') {
      const { data } = await smsbusGet(OTP_BASE, '/list/projects');
      if (!busOk(data)) return json(res, 400, { success: false, message: data.message || 'Projects error' });
      const list = Object.values(data.data || {}).map((p) => ({
        id: p.id,
        title: p.title || p.name || String(p.id),
        code: p.code || ''
      }));
      return json(res, 200, { success: true, data: list });
    }

    if (method === 'GET' && action === 'prices') {
      const country_id = url.searchParams.get('country_id');
      if (!country_id) return json(res, 400, { success: false, message: 'country_id required' });

      let priceRes;
      let projRes;
      try {
        [priceRes, projRes] = await Promise.all([
          smsbusGet(OTP_BASE, '/list/prices', { country_id: String(country_id) }),
          smsbusGet(OTP_BASE, '/list/projects')
        ]);
      } catch (e) {
        console.error('[smsbus prices] fetch failed', e.message);
        return json(res, 502, {
          success: false,
          message: e.message && /SMSBUS_API_TOKEN/i.test(e.message)
            ? 'Server 2 is not configured (missing API token). Contact support.'
            : 'Could not reach Server 2. Try again in a moment.'
        });
      }

      if (priceRes.http === 403 || priceRes.http === 401) {
        console.error('[smsbus prices] supplier auth', priceRes.http, priceRes.data);
        return json(res, 502, {
          success: false,
          message: 'Server 2 rejected the request (token/account). Check SMSBUS_API_TOKEN and supplier account.'
        });
      }
      if (!busOk(priceRes.data)) {
        const supplierMsg =
          (priceRes.data && (priceRes.data.message || priceRes.data.error || priceRes.data.msg)) ||
          '';
        console.error('[smsbus prices] bad response', priceRes.http, supplierMsg || priceRes.data);
        return json(res, 400, {
          success: false,
          message: supplierMsg
            ? String(supplierMsg).slice(0, 160)
            : 'Unable to load services for this country. Try again or contact support.'
        });
      }

      // Map project_id → real service name (WhatsApp, Telegram, …)
      const nameById = {};
      const codeById = {};
      if (busOk(projRes.data)) {
        Object.values(projRes.data.data || {}).forEach((p) => {
          nameById[String(p.id)] = p.title || p.name || '';
          codeById[String(p.id)] = p.code || '';
        });
      }

      const live = Object.values(priceRes.data.data || {})
        .map((row) => {
          const pid = String(row.project_id);
          const costUsd = Number(row.cost || row.price || 0);
          const priceNgn = applyMarkup(costUsd);
          const title =
            nameById[pid] ||
            (row.title && !/united|russia|state|country/i.test(String(row.title)) ? row.title : '') ||
            codeById[pid] ||
            '';
          return {
            country_id: row.country_id,
            project_id: row.project_id,
            title: title || `Service ${pid}`,
            code: codeById[pid] || row.code || '',
            stock: Number(row.total_count || row.count || 0),
            // never expose supplier cost to clients
            price: priceNgn,
            price_ngn: priceNgn
          };
        })
        .filter((r) => r.project_id != null);

      // Overlay admin prices / hide flags from DB
      try {
        const { data: dbRows } = await supabase
          .from('number_services')
          .select('service_id, price, is_available')
          .eq('source', 'smsbus')
          .eq('country_id', String(country_id));
        const bySid = new Map((dbRows || []).map((r) => [String(r.service_id), r]));
        for (const item of live) {
          const db = bySid.get(String(item.project_id));
          if (!db) continue;
          if (db.is_available === false) item._hidden = true;
          if (Number(db.price) > 0) {
            item.price = Number(db.price);
            item.price_ngn = Number(db.price);
          }
        }
      } catch (_) {}

      const list = live
        .filter((r) => !r._hidden)
        .sort((a, b) => String(a.title).localeCompare(String(b.title)));

      return json(res, 200, { success: true, data: list });
    }

    // ——— OTP order / check / cancel / reuse ———
    if (method === 'POST' && action === 'order') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const country_id = body.country_id;
      const project_id = body.project_id;
      const wantReuse = body.reuse === true || body.reuse === 'true' || body.reuse === 1;
      if (!country_id || !project_id) {
        return json(res, 400, { success: false, message: 'country_id and project_id required' });
      }

      const { data: profile } = await supabase
        .from('profiles')
        .select('id, balance, balance_usd, customer_id, full_name')
        .eq('id', auth.userId)
        .single();
      if (!profile) return json(res, 400, { success: false, message: 'Profile not found' });

      // Price from live list
      const { data: priceData } = await smsbusGet(OTP_BASE, '/list/prices', {
        country_id: String(country_id)
      });
      let costUsd = 0;
      let serviceName = 'SMS';
      let countryName = '';
      if (busOk(priceData)) {
        const hit = Object.values(priceData.data || {}).find(
          (r) => String(r.project_id) === String(project_id)
        );
        if (hit) {
          costUsd = Number(hit.cost || 0);
          serviceName = hit.title || serviceName;
          countryName = hit.title || countryName;
        }
      }
      // A missing live supplier price is not a valid quote. Never substitute a
      // guessed/default cost for a real supplier purchase.
      if (!(costUsd > 0) || !Number.isFinite(costUsd)) {
        return json(res, 409, {
          success: false,
          code: 'SUPPLIER_PRICE_UNAVAILABLE',
          message: 'The current supplier price could not be verified. No charge was made. Refresh and try again.'
        });
      }

      // Better names
      try {
        const [cRes, pRes] = await Promise.all([
          smsbusGet(OTP_BASE, '/list/countries'),
          smsbusGet(OTP_BASE, '/list/projects')
        ]);
        if (busOk(cRes.data)) {
          const c = Object.values(cRes.data.data || {}).find((x) => String(x.id) === String(country_id));
          if (c) countryName = c.title || countryName;
        }
        if (busOk(pRes.data)) {
          const p = Object.values(pRes.data.data || {}).find((x) => String(x.id) === String(project_id));
          if (p) serviceName = p.title || serviceName;
        }
      } catch (_) {}

      // Prefer admin-controlled selling price from DB, but never sell below the
      // live supplier cost converted at the atomic wallet FX rate.
      let price = applyMarkup(costUsd);
      let dbSvc = null;
      try {
        const result = await supabase
          .from('number_services')
          .select('price, is_available, price_source')
          .eq('source', 'smsbus')
          .eq('country_id', String(country_id))
          .eq('service_id', String(project_id))
          .maybeSingle();
        dbSvc = result.data || null;
        if (dbSvc && dbSvc.is_available === false) {
          return json(res, 400, { success: false, message: 'This service is not available. Try another or contact support.' });
        }
        if (dbSvc && Number(dbSvc.price) > 0) price = Number(dbSvc.price);
      } catch (_) {}
      if (!(price > 0) || !saleCoversCost(price, costUsd, WALLET_USD_RATE)) {
        if (dbSvc?.price_source !== 'manual' && dbSvc?.price_source !== 'admin') {
          const correctedPrice = profitFloorNgn(costUsd, WALLET_USD_RATE);
          await supabase.from('number_services').update({
            price: correctedPrice, price_source: 'system', updated_at: new Date().toISOString()
          }).eq('source', 'smsbus').eq('country_id', String(country_id)).eq('service_id', String(project_id));
          return json(res, 409, {
            success: false, code: 'PRICE_UPDATED',
            message: 'Supplier pricing changed. Review the updated price and try again.',
            data: { price_ngn: correctedPrice }
          });
        }
        await supabase.from('number_services').update({ is_available: false, updated_at: new Date().toISOString() })
          .eq('source', 'smsbus').eq('country_id', String(country_id)).eq('service_id', String(project_id));
        return json(res, 409, {
          success: false, code: 'PRICE_UNDER_COST',
          message: 'This SMS service is temporarily unavailable because its admin selling price is below supplier cost. No charge was made.'
        });
      }
      // The database RPC is authoritative: it atomically allocates NGN, USD,
      // or both. A NGN-only precheck incorrectly rejected users with USD funds.
      const bal = Number(profile.balance) || 0;
      const balUsd = Number(profile.balance_usd) || 0;

      // Client-supplied idempotency key (same key on double-click = one purchase)
      const clientIdem =
        (body.external_order_id && String(body.external_order_id).trim()) ||
        (body.idempotency_key && String(body.idempotency_key).trim()) ||
        `MJ-SB-${String(auth.userId).slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const pendingRef = 'PENDING-SMSBUS-' + clientIdem;
      if (clientIdem) {
        const { data: existing } = await supabase
          .from('number_orders')
          .select('order_id, phone_number, status, price, service_name, country_name, refunded')
          .eq('source', 'smsbus')
          .eq('user_id', auth.userId)
          .eq('idempotency_key', clientIdem)
          .maybeSingle();
        if (existing && (existing.refunded || String(existing.status || '').toLowerCase() === 'refunded')) {
          return json(res, 409, {
            success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', reconciliation_required: false, refunded: true,
            message: 'The previous purchase attempt was refunded. Start a new purchase request.'
          });
        }
        if (existing && existing.order_id && String(existing.order_id).startsWith('PENDING-')) {
          return json(res, 409, {
            success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true,
            message: 'This purchase request is still being reconciled. Do not submit another purchase.'
          });
        }
        if (existing && existing.order_id && !existing.refunded &&
            !['refunded', 'cancelled', 'canceled'].includes(String(existing.status || '').toLowerCase())) {
          const { data: balRow } = await supabase.from('profiles').select('balance, balance_usd').eq('id', auth.userId).maybeSingle();
          return json(res, 200, {
            success: true,
            replayed: true,
            data: {
              order_id: existing.order_id,
              number: existing.phone_number,
              phone_number: existing.phone_number,
              price: existing.price != null ? Number(existing.price) : price,
              new_balance: Number(balRow?.balance || 0),
            new_balance_usd: Number(balRow?.balance_usd || 0),
              service_name: existing.service_name || serviceName,
              country_name: existing.country_name || countryName,
              source: 'smsbus',
              status: existing.status || 'waiting_for_code'
            }
          });
        }
      }

      // Block purchase when supplier wallet cannot cover cost
      try {
        const { data: sBal } = await smsbusGet(OTP_BASE, '/get/balance');
        if (busOk(sBal)) {
          const supplierUsd = parseSupplierBalance(sBal.data);
          if (supplierUsd != null && costUsd > 0 && supplierUsd < costUsd) {
            return json(res, 503, {
              success: false,
              code: 'SERVER_BUSY',
              message: 'This SMS server is temporarily unavailable. Try the other server, or contact support.'
            });
          }
        }
      } catch (_) {}

      const debit = await debitWallet(supabase, auth.userId, price);
      if (!debit.ok) {
        return json(res, 402, {
          success: false,
          message: debit.message || 'Insufficient combined wallet balance.',
          required: price,
          balance_ngn: debit.balance_ngn,
          balance_usd: debit.balance_usd
        });
      }
      const newBalance = debit.balance_ngn;
      const pendingRow = {
        source: 'smsbus', user_id: auth.userId, customer_id: profile.customer_id || null,
        order_id: pendingRef, idempotency_key: clientIdem, country_id: Number(country_id) || null,
        country_name: countryName || String(country_id), service_id: String(project_id),
        service_name: serviceName, phone_number: null, price,
        wallet_debit_id: debit.wallet_debit_id, supplier_price: costUsd, currency: 'NGN',
        status: 'processing', code: null, refunded: false, is_reusable: !!wantReuse,
        notes: JSON.stringify({ supplier_outcome: 'pending', idempotency_key: clientIdem })
      };
      const { data: pendingOrder, error: pendingOrderError } = await supabase.from('number_orders')
        .insert(pendingRow).select('id').single();
      if (pendingOrderError || !pendingOrder) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        return json(res, refund?.ok ? 500 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Could not save the purchase record. Your wallet was restored.' : 'Purchase record and wallet refund need reconciliation. Do not retry.'
        });
      }
      const pendingTx = {
        user_id: auth.userId, customer_id: profile.customer_id || null, type: 'purchase', category: 'MJ SMS',
        title: serviceName, subtitle: 'SMS-BUS purchase status checking — do not retry',
        amount: `₦${price.toLocaleString()}`, amount_ngn: Number(debit.ngn_debited || 0),
        amount_usd: Number(debit.usd_debited || 0), external_reference: String(debit.wallet_debit_id),
        status: 'pending', notes: 'smsbus_pending:' + clientIdem
      };
      let { error: pendingTxError } = await supabase.from('transactions').insert(pendingTx);
      if (pendingTxError) {
        await new Promise(resolve => setTimeout(resolve, 350));
        const retryTx = await supabase.from('transactions').insert(pendingTx);
        pendingTxError = retryTx.error;
      }
      if (pendingTxError) {
        console.error('[sms-bus order] pending transaction insert failed after retry:', pendingTxError.message);
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: 'Supplier request was not sent because pending transaction could not be recorded.'
        }).eq('id', pendingOrder.id);
        return json(res, refund?.ok ? 500 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok
            ? 'Could not create the purchase transaction. Your wallet was restored and no supplier request was sent.'
            : 'Purchase was not sent to the supplier, but your wallet refund needs reconciliation. Do not retry yet.'
        });
      }
      const params = {
        country_id: String(country_id),
        project_id: String(project_id)
      };
      if (wantReuse) params.reuse = 'true';

      let bus;
      try {
        bus = await smsbusGet(OTP_BASE, '/get/number', params);
      } catch (e) {
        await supabase.from('number_orders').update({
          status: 'reconciliation_required',
          notes: JSON.stringify({ supplier_outcome: 'unknown_after_network_error', error: String(e?.message || e).slice(0, 300) })
        }).eq('id', pendingOrder.id);
        return json(res, 503, {
          success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
          message: 'The supplier response was not received. Your wallet debit is being held while we verify the order. Do not retry yet.'
        });
      }

      let retryUncertain = false;
      if (!busOk(bus.data) || !bus.data?.data?.request_id) {
        let code = bus.data?.code;
        let msg = String(bus.data?.message || '');
        // A single retry is allowed only for an explicit stock-empty response.
        // Do not retry timeouts or malformed responses: the supplier may have
        // created an order even when its response was lost.
        if (code !== 50201 && /no numbers?|out of stock|stock unavailable|not available/i.test(msg)) {
          await new Promise(resolve => setTimeout(resolve, 400));
          try {
            const retry = await smsbusGet(OTP_BASE, '/get/number', params);
            if (busOk(retry.data) && retry.data?.data?.request_id) {
              bus = retry;
            } else {
              code = retry.data?.code ?? code;
              msg = String(retry.data?.message || msg);
            }
          } catch (retryErr) {
            retryUncertain = true;
            console.warn('[sms-bus order] bounded stock retry outcome is uncertain:', retryErr?.message || retryErr);
          }
        }
      }

      if (!busOk(bus.data) || !bus.data?.data?.request_id) {
        const code = bus.data?.code;
        const msg = String(bus.data?.message || '');
        const explicitNoStock = /no numbers?|out of stock|stock unavailable|not available/i.test(msg);
        const supplierHttpStatus = Number(bus.http || 0);
        const explicitHttpReject = supplierHttpStatus >= 400 && supplierHttpStatus < 500 && ![408, 425, 429].includes(supplierHttpStatus);
        const explicitReject = !retryUncertain && (explicitNoStock || explicitHttpReject || /balance not enough|invalid token|bad token|unauthorized/i.test(msg));
        if (!explicitReject) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ supplier_outcome: 'unconfirmed_response', supplier_code: code || null, supplier_message: msg.slice(0, 300) })
          }).eq('id', pendingOrder.id);
          return json(res, 503, {
            success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
            message: 'The supplier response could not confirm whether a number was created. Your wallet debit is being held while we verify the result. Do not retry yet.'
          });
        }
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: JSON.stringify({ supplier_outcome: 'rejected', supplier_code: code || null, supplier_message: msg.slice(0, 300) })
        }).eq('id', pendingOrder.id);
        await supabase.from('transactions').update({
          status: refund?.ok ? 'refunded' : 'pending',
          subtitle: refund?.ok ? 'SMS-BUS rejected purchase — wallet refunded' : 'SMS-BUS rejected purchase — refund pending'
        }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
          .eq('external_reference', String(debit.wallet_debit_id));
        return json(res, refund?.ok ? 400 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          code: explicitNoStock ? 'NO_STOCK' : (code || 'SUPPLIER_REJECTED'),
          message: refund?.ok
            ? (explicitNoStock ? 'No number available right now. Your wallet was refunded.' : 'The supplier rejected the request. Your wallet was refunded.')
            : 'The supplier rejected the request, but your wallet refund is pending. Do not retry yet.'
        });
      }

      const requestId = String(bus.data.data.request_id);
      const phone = String(bus.data.data.number || '');

      const row = {
        source: 'smsbus',
        user_id: auth.userId,
        customer_id: profile.customer_id || null,
        order_id: requestId,
        idempotency_key: clientIdem,
        country_id: Number(country_id) || null,
        country_name: countryName || String(country_id),
        service_id: String(project_id),
        service_name: serviceName,
        phone_number: phone,
        price,
        wallet_debit_id: debit.wallet_debit_id,
        supplier_price: costUsd,
        currency: 'NGN',
        status: 'waiting_for_code',
        code: null,
        refunded: false,
        is_reusable: !!wantReuse
      };

      let ins = await supabase.from('number_orders').update(row).eq('id', pendingOrder.id).select('id');
      if (ins.error || !ins.data?.length) {
        await new Promise(resolve => setTimeout(resolve, 350));
        ins = await supabase.from('number_orders').update(row).eq('id', pendingOrder.id).select('id');
      }
      if (ins.error || !ins.data?.length) {
        console.error('[sms-bus order] order update failed after retry:', ins.error?.message || 'no row updated', {
          requestId, user_id: auth.userId, phone, columns: Object.keys(row)
        });
        // The supplier already issued a number. Keep the debit and pending
        // transaction; the durable pending row is the recovery anchor.
        await supabase.from('number_orders').update({
          status: 'reconciliation_required',
          notes: JSON.stringify({ supplier_outcome: 'activation_received_but_order_persistence_failed', request_id: requestId, phone })
        }).eq('id', pendingOrder.id);
        return json(res, 200, {
          success: true, reconciliation_required: true,
          message: 'Your number was activated and your wallet was charged. Order history is being reconciled. Do not purchase again.',
          data: {
            order_id: requestId, number: phone, phone_number: phone, price,
            new_balance: newBalance, new_balance_usd: debit.balance_usd,
            wallet_debit_id: debit.wallet_debit_id, service_name: serviceName,
            country_name: countryName, source: 'smsbus', status: 'waiting_for_code'
          }
        });
      }

      const txFields = {
        subtitle: `OTP · ${phone || requestId}`, notes: `order_id:${requestId}`,
        supplier_order: { provider: 'smsbus', request_id: requestId, country_id, project_id }
      };
      const { data: txUpdatedRows, error: txUpdateError } = await supabase.from('transactions').update(txFields)
        .eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
        .eq('external_reference', String(debit.wallet_debit_id)).select('id');
      let txPersisted = !txUpdateError && !!txUpdatedRows?.length;
      if (!txPersisted) {
        const { error: txInsertError } = await supabase.from('transactions').insert({
          user_id: auth.userId, customer_id: profile.customer_id || null, type: 'purchase', category: 'MJ SMS',
          title: serviceName, subtitle: txFields.subtitle, amount: `₦${price.toLocaleString()}`,
          amount_ngn: Number(debit.ngn_debited || 0), amount_usd: Number(debit.usd_debited || 0),
          external_reference: String(debit.wallet_debit_id), status: 'pending',
          notes: txFields.notes, supplier_order: txFields.supplier_order
        });
        txPersisted = !txInsertError;
        if (txInsertError) console.error('[sms-bus order] transaction insert recovery failed:', txInsertError.message);
      }
      if (!txPersisted) {
        console.error('[sms-bus order] transaction persistence failed after activation:', txUpdateError?.message || 'no pending transaction row');
        await supabase.from('number_orders').update({ status: 'reconciliation_required' }).eq('id', pendingOrder.id);
        return json(res, 200, {
          success: true, reconciliation_required: true,
          message: 'Your number was activated and your wallet was charged. Transaction history is being reconciled. Do not purchase again.',
          data: { order_id: requestId, number: phone, phone_number: phone, price, new_balance: newBalance,
            new_balance_usd: debit.balance_usd, wallet_debit_id: debit.wallet_debit_id,
            service_name: serviceName, country_name: countryName, source: 'smsbus', status: 'waiting_for_code' }
        });
      }

      return json(res, 200, {
        success: true,
        data: {
          order_id: requestId,
          number: phone,
          phone_number: phone,
          price,
          new_balance: newBalance,
          new_balance_usd: debit.balance_usd,
          wallet_debit_id: debit.wallet_debit_id,
          service_name: serviceName,
          country_name: countryName,
          source: 'smsbus',
          status: 'waiting_for_code'
        }
      });
    }

    if (method === 'POST' && action === 'check') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const order_id = String(body.order_id || '');
      if (!order_id) return json(res, 400, { success: false, message: 'order_id required' });

      let { data: order } = await supabase
        .from('number_orders')
        .select('*')
        .eq('order_id', order_id)
        .eq('user_id', auth.userId)
        .eq('source', 'smsbus')
        .maybeSingle();
      if (!order) {
        const r2 = await supabase
          .from('number_orders')
          .select('*')
          .eq('order_id', String(order_id))
          .eq('user_id', auth.userId)
          .maybeSingle();
        order = r2.data;
      }
      if (!order) {
        // supplier request_id may be stored differently
        const r3 = await supabase
          .from('number_orders')
          .select('*')
          .eq('user_id', auth.userId)
          .eq('source', 'smsbus')
          .order('created_at', { ascending: false })
          .limit(5);
        order = (r3.data || []).find((o) => String(o.order_id) === String(order_id)) || null;
      }

      if (!order) {
        // Order row may be missing (insert race) but supplier still has request_id —
        // poll supplier and still return a waiting payload so the number page works.
        const { data: live } = await smsbusGet(OTP_BASE, '/get/sms', { request_id: order_id });
        if (busOk(live) && live.data) {
          const code = String(live.data);
          // Best-effort save completed row
          try {
            await supabase.from('number_orders').insert({
              source: 'smsbus',
              user_id: auth.userId,
              order_id: order_id,
              idempotency_key: `smsbus-${order_id}`,
              status: 'completed',
              code,
              phone_number: null
            });
          } catch (_) {}
          return json(res, 200, {
        success: true,
        data: { status: 'completed', code, number: null, phone_number: null, order_id }
          });
        }
        return json(res, 200, {
        success: true,
        data: {
            status: 'waiting_for_code',
            code: null,
            message: 'Not received yet',
            number: null,
            phone_number: null,
            order_id,
            orphan: true
          }
        });
      }
      if (order.status === 'completed' && order.code) {
        return json(res, 200, {
        success: true,
        data: {
            status: 'completed',
            code: order.code,
            number: order.phone_number,
            phone_number: order.phone_number,
            service_name: order.service_name,
            country_name: order.country_name,
            price: order.price,
            created_at: order.created_at
          }
        });
      }
      // Refunded/expired: still poll supplier — if code exists, re-charge + complete
      const wasRefunded =
        order.refunded === true ||
        ['refunded', 'expired', 'cancelled', 'canceled'].includes(String(order.status || '').toLowerCase());

      const { data } = await smsbusGet(OTP_BASE, '/get/sms', { request_id: order_id });
      if (busOk(data) && data.data) {
        const code = String(data.data);
        if (wasRefunded) {
          const re = await reclaimAndCompleteSmsBus(order, auth.userId, code);
          if (re.ok) {
            return json(res, 200, {
              success: true,
              data: {
                status: 'completed',
                code: re.code || code,
                number: order.phone_number,
                refunded: false,
                recharged: !!re.recharged,
                recharged_amount: re.amount,
                new_balance: re.new_balance,
                message: re.recharged
                  ? 'Code received — balance charged for this number'
                  : 'Code received'
              }
            });
          }
        }
        // Normal complete (not refunded)
        const { data: updatedRows } = await supabase
          .from('number_orders')
          .update({ status: 'completed', code })
          .eq('id', order.id)
          .eq('refunded', false)
          .select();
        if (updatedRows && updatedRows.length) {
          {
            const push = buildSmsCodePush({
              phone: order.phone_number,
              body: null,
              code,
              service: order.service_name
            });
            await notifyUserPush(auth.userId, push.title, push.body, '/sms-history.html', 'sms_code');
          }
        }
        if (!updatedRows || updatedRows.length === 0) {
          // Concurrent refund mid-flight → try reclaim
          const re = await reclaimAndCompleteSmsBus(
            { ...order, refunded: true },
            auth.userId,
            code
          );
          if (re.ok) {
            return json(res, 200, {
              success: true,
              data: {
                status: 'completed',
                code: re.code || code,
                number: order.phone_number,
                refunded: false,
                recharged: !!re.recharged,
                recharged_amount: re.amount,
                new_balance: re.new_balance,
                message: 'Code received — balance charged for this number'
              }
            });
          }
          const { data: current } = await supabase.from('number_orders').select('*').eq('id', order.id).single();
          return json(res, 200, {
            success: true,
            data: {
              status: current ? current.status : 'refunded',
              code: current ? current.code : null,
              number: order.phone_number,
              refunded: current ? current.refunded : true
            }
          });
        }
        await markTxStatus(auth.userId, order_id, order.phone_number, 'completed');
        return json(res, 200, {
          success: true,
          data: { status: 'completed', code, number: order.phone_number }
        });
      }
      if (wasRefunded) {
        return json(res, 200, {
          success: true,
          data: {
            status: order.status || 'refunded',
            code: null,
            number: order.phone_number,
            message: 'Already refunded'
          }
        });
      }
      // SMS-Bus: 50101 = not received yet (still waiting); 50102 = released/timeout
      const msg = data?.message || '';
      const scode = data?.code;
      if (scode === 50101 || /not received sms yet/i.test(msg)) {
        // Explicit waiting — do not treat as error
        return json(res, 200, {
          success: true,
          data: {
            status: 'waiting_for_code',
            code: null,
            message: 'Not received yet',
            number: order.phone_number,
            phone_number: order.phone_number,
            service_name: order.service_name,
            country_name: order.country_name,
            price: order.price,
            created_at: order.created_at,
            time_left: order.created_at
              ? Math.max(0, Math.floor((SMSBUS_EXPIRY_MS - (Date.now() - new Date(order.created_at).getTime())) / 1000))
              : null
          }
        });
      }
      if (/released|timeout/i.test(msg) || scode === 50102) {
        // Supplier released — refund once if still open
        const refundResult = await claimAndRefundSmsBusOrder(order, auth.userId, {
          subtitle: 'Expired — no SMS, balance restored',
          status: 'expired'
        });
        if (refundResult.refunded) {
          return json(res, 200, {
            success: true,
            data: {
              status: 'refunded',
              code: null,
              message: 'Time expired — balance restored',
              refunded: true,
              new_balance: refundResult.new_balance
            }
          });
        }
        return json(res, 200, {
          success: true,
          data: { status: 'expired', code: null, message: 'Number expired' }
        });
      }

      // Local 20-minute expiry (matches Server 1 UX)
      if (order.created_at) {
        const age = Date.now() - new Date(order.created_at).getTime();
        if (age >= SMSBUS_EXPIRY_MS) {
          try {
            await smsbusGet(OTP_BASE, '/cancel', { request_id: order_id });
          } catch (_) {}
          const refundResult = await claimAndRefundSmsBusOrder(order, auth.userId, {
            subtitle: 'Expired — no SMS, balance restored',
            status: 'expired'
          });
          if (refundResult.refunded) {
            return json(res, 200, {
        success: true,
        data: {
                status: 'refunded',
                code: null,
                message: 'Time expired — balance restored',
                refunded: true,
                new_balance: refundResult.new_balance
              }
            });
          }
        }
      }

      return json(res, 200, {
        success: true,
        data: {
          status: 'waiting_for_code',
          code: null,
          message: msg || 'Not received yet',
          number: order.phone_number,
          phone_number: order.phone_number,
          service_name: order.service_name,
          country_name: order.country_name,
          price: order.price,
          created_at: order.created_at,
          time_left: order.created_at
            ? Math.max(0, Math.floor((SMSBUS_EXPIRY_MS - (Date.now() - new Date(order.created_at).getTime())) / 1000))
            : null
        }
      });
    }

    if (method === 'POST' && action === 'cancel') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const order_id = String(body.order_id || '');
      if (!order_id) return json(res, 400, { success: false, message: 'order_id required' });

      const { data: order } = await supabase
        .from('number_orders')
        .select('*')
        .eq('order_id', order_id)
        .eq('user_id', auth.userId)
        .eq('source', 'smsbus')
        .maybeSingle();
      if (!order) return json(res, 404, { success: false, message: 'Order not found' });
      if (order.status === 'completed' && order.code) {
        return json(res, 400, {
          success: false,
          code: 'CODE_ALREADY_RECEIVED',
          message: 'A code was already received — this order cannot be cancelled.'
        });
      }
      if (order.refunded || order.status === 'refunded') {
        return json(res, 200, { success: true, message: 'Already refunded', refunded: 0 });
      }

      // 1-minute cancel cooldown (above supplier 30s minimum)
      if (order.created_at) {
        const age = Date.now() - new Date(order.created_at).getTime();
        if (age < SMSBUS_CANCEL_COOLDOWN_MS) {
          const waitSec = Math.ceil((SMSBUS_CANCEL_COOLDOWN_MS - age) / 1000);
          return json(res, 400, {
            success: false,
            code: 'EARLY_CANCEL_DENIED',
            wait_seconds: waitSec,
            message: `Cancel available in ${waitSec}s. Please wait a moment.`
          });
        }
      }

      // Last look: if SMS arrived, never refund
      try {
        const smsRes = await smsbusGet(OTP_BASE, '/get/sms', { request_id: order_id });
        if (busOk(smsRes.data) && smsRes.data.data) {
          const code = String(smsRes.data.data);
          const { data: updatedRows } = await supabase
            .from('number_orders')
            .update({ status: 'completed', code })
            .eq('id', order.id)
            .eq('refunded', false)
            .select();
          if (updatedRows && updatedRows.length > 0) {
            return json(res, 400, {
              success: false,
              code: 'CODE_ALREADY_RECEIVED',
              message: 'A code was received — cancel is not available.'
            });
          }
        }
      } catch (_) {}

      // Ask supplier to cancel (docs: 200 ok, 50103 already closed, 401 bad token)
      let cancelOk = false;
      let cancelMsg = '';
      try {
        const cancelRes = await smsbusGet(OTP_BASE, '/cancel', { request_id: order_id });
        cancelOk = busOk(cancelRes.data);
        cancelMsg = String(cancelRes.data?.message || cancelRes.data?.code || '');
        const ccode = cancelRes.data?.code;
        // Already closed / released / timeout — safe to refund if we never got a code
        if (
          !cancelOk &&
          (ccode === 50103 ||
            ccode === 50102 ||
            /already closed|closed|timeout|released|not received/i.test(cancelMsg))
        ) {
          cancelOk = true;
        }
        // Token/account issues must not trap the customer's money after cooldown
        if (!cancelOk && (ccode === 401 || /wrong token/i.test(cancelMsg))) {
          cancelOk = true;
          cancelMsg = 'supplier unavailable — refunding locally';
        }
      } catch (e) {
        // Network failure talking to supplier — after cooldown, still refund if no code
        cancelOk = true;
        cancelMsg = 'supplier unreachable — refunding locally';
      }

      // After 1-minute cooldown with no code: always refund the user
      if (!cancelOk) {
        cancelOk = true;
      }

      const refundResult = await claimAndRefundSmsBusOrder(order, auth.userId, {
        status: 'cancelled',
        subtitle: 'Cancelled — balance restored'
      });
      if (!refundResult.refunded && refundResult.reason === 'already_final') {
        return json(res, 200, { success: true, message: 'Already refunded', refunded: 0 });
      }
      if (!refundResult.refunded) {
        return json(res, 500, {
          success: false,
          message: 'Could not restore balance automatically. Please contact support with your order ID.'
        });
      }
      return json(res, 200, {
        success: true,
        message: 'Cancelled and refunded',
        refunded: refundResult.amount,
        new_balance: refundResult.new_balance
      });
    }

    if (method === 'POST' && action === 'reuse') {
      // A reuse is a new paid supplier request. Persist the debit and request
      // before supplier I/O; never refund an ambiguous network outcome.
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const country_id = body.country_id;
      const project_id = body.project_id || body.service_id;
      const mobile_number = String(body.mobile_number || body.phone_number || '').replace(/\D/g, '');
      const countryNameHint = body.country_name || '';
      const serviceNameHint = body.service_name || '';
      const requestId = String(body.request_id || '').trim().slice(0, 120) ||
        ('smsbus-reuse-' + Date.now() + '-' + crypto.randomUUID());
      const requestKey = 'smsbus-reuse-' + requestId;
      const pendingRef = 'PENDING-SMSBUS-REUSE-' + requestId;
      if (!country_id || !project_id || !mobile_number) {
        return json(res, 400, { success: false, message: 'country, service and number are required to reuse' });
      }

      const { data: prior } = await supabase.from('number_orders')
        .select('id,order_id,phone_number,service_name,price,status,refunded,code,wallet_debit_id')
        .eq('source', 'smsbus').eq('user_id', auth.userId).eq('idempotency_key', requestKey).maybeSingle();
      if (prior) {
        if (prior.refunded || String(prior.status || '').toLowerCase() === 'refunded') {
          return json(res, 409, { success: false, refunded: true, code: 'PREVIOUS_ATTEMPT_REFUNDED',
            message: 'This reuse attempt was refunded. Start a new reuse request.' });
        }
        if (String(prior.order_id || '').startsWith('PENDING-') ||
            ['processing','reconciliation_required','refund_pending'].includes(String(prior.status || '').toLowerCase())) {
          return json(res, 503, { success: false, refunded: false, reconciliation_required: true,
            message: 'Your reuse request is still being verified. Do not submit another request. Reference ' + requestId });
        }
        return json(res, 200, { success: true, replayed: true, data: {
          order_id: prior.order_id, number: prior.phone_number, phone_number: prior.phone_number,
          price: Number(prior.price || 0), service_name: prior.service_name, source: 'smsbus',
          status: prior.status, wallet_debit_id: prior.wallet_debit_id
        }});
      }

      const { data: profile } = await supabase.from('profiles')
        .select('id,balance,balance_usd,customer_id').eq('id', auth.userId).single();
      if (!profile) return json(res, 400, { success: false, message: 'Profile not found' });

      let costUsd = 0.3;
      let serviceName = serviceNameHint || 'SMS';
      let countryName = countryNameHint || String(country_id);
      let price = 0;
      try {
        const { data: dbSvc } = await supabase.from('number_services')
          .select('price,supplier_price,service_name,country_name')
          .eq('source', 'smsbus').eq('country_id', String(country_id))
          .eq('service_id', String(project_id)).maybeSingle();
        if (dbSvc && Number(dbSvc.price) > 0) {
          price = Number(dbSvc.price);
          costUsd = Number(dbSvc.supplier_price) || costUsd;
          serviceName = dbSvc.service_name || serviceName;
          countryName = dbSvc.country_name || countryName;
        }
      } catch (_) {}
      if (!(price > 0)) {
        try {
          const { data: priceData } = await smsbusGet(OTP_BASE, '/list/prices', { country_id: String(country_id) });
          if (busOk(priceData)) {
            const hit = Object.values(priceData.data || {}).find(r => String(r.project_id) === String(project_id));
            if (hit) {
              costUsd = Number(hit.cost || costUsd);
              serviceName = hit.title || serviceName;
              price = applyMarkup(costUsd);
            }
          }
        } catch (_) {}
      }
      if (!(price > 0)) price = applyMarkup(costUsd);
      const guard = assertSmsSaleCoversCost(price, costUsd);
      if (!guard.ok) return json(res, 409, { success: false, code: guard.code || 'PRICE_UNDER_COST', message: guard.message });

      const debit = await debitWallet(supabase, auth.userId, price);
      if (!debit.ok) return json(res, 402, {
        success: false, message: debit.message || 'Insufficient combined wallet balance.',
        required: price, balance_ngn: debit.balance_ngn, balance_usd: debit.balance_usd
      });

      const pendingOrder = {
        source: 'smsbus', user_id: auth.userId, customer_id: profile.customer_id != null ? String(profile.customer_id) : null,
        order_id: pendingRef, idempotency_key: requestKey, country_id: String(country_id),
        country_name: countryName, service_id: String(project_id), service_name: serviceName + ' · reuse processing',
        phone_number: mobile_number, price, wallet_debit_id: debit.wallet_debit_id, supplier_price: costUsd,
        currency: 'NGN', status: 'processing', refunded: false, is_reusable: true,
        notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'pending' })
      };
      const { data: pendingRow, error: pendingOrderError } = await supabase.from('number_orders')
        .insert(pendingOrder).select('id').single();
      if (pendingOrderError || !pendingRow) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        return json(res, refund?.ok ? 500 : 503, { success: false, refunded: !!refund?.ok,
          reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'The supplier was not contacted. Your wallet was refunded.' :
            'The supplier was not contacted, but your wallet refund needs reconciliation. Do not retry.' });
      }

      const pendingTx = {
        user_id: auth.userId, customer_id: profile.customer_id || null, type: 'purchase', category: 'MJ SMS',
        title: serviceName, subtitle: countryName + ' · reuse status checking — do not retry',
        amount: '₦' + price.toLocaleString(), amount_ngn: Number(debit.ngn_debited || 0),
        amount_usd: Number(debit.usd_debited || 0), external_reference: String(debit.wallet_debit_id),
        status: 'pending', notes: 'smsbus_reuse_request:' + requestId
      };
      let pendingTxResult = await supabase.from('transactions').insert(pendingTx);
      if (pendingTxResult.error) {
        await new Promise(resolve => setTimeout(resolve, 300));
        pendingTxResult = await supabase.from('transactions').insert(pendingTx);
      }
      if (pendingTxResult.error) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'not_sent',
            reason: 'pending_transaction_not_saved' })
        }).eq('id', pendingRow.id);
        return json(res, refund?.ok ? 500 : 503, { success: false, refunded: !!refund?.ok,
          reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'The supplier was not contacted. Your wallet was refunded.' :
            'The supplier was not contacted, but your wallet refund needs reconciliation. Do not retry.' });
      }

      let bus;
      try {
        bus = await smsbusGet(OTP_BASE, '/reuse', {
          country_id: String(country_id), project_id: String(project_id), mobile_number
        });
      } catch (supplierError) {
        await supabase.from('number_orders').update({
          status: 'reconciliation_required',
          notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'unknown_after_network_error',
            error: String(supplierError?.message || supplierError).slice(0, 300) })
        }).eq('id', pendingRow.id);
        await supabase.from('transactions').update({
          subtitle: 'Reuse outcome unknown — supplier reconciliation required',
          notes: 'smsbus_reuse_request:' + requestId + ' · outcome_unknown'
        }).eq('user_id', auth.userId).eq('external_reference', String(debit.wallet_debit_id));
        return json(res, 503, { success: false, refunded: false, reconciliation_required: true,
          code: 'SUPPLIER_RESULT_UNCONFIRMED',
          message: 'The supplier response was not received. Your wallet debit is being held while we verify the reuse. Do not retry yet. Reference ' + requestId });
      }

      // A supplier request ID is evidence that a reuse was created, even if the wrapper status is inconsistent.
      if (!bus.data?.data?.request_id) {
        const code = Number(bus.data?.code || 0);
        const msg = String(bus.data?.message || bus.data?.error || '');
        const httpStatus = Number(bus.http || 0);
        const explicitHttpReject = httpStatus >= 400 && httpStatus < 500 && ![408,425,429].includes(httpStatus);
        const explicitCodeReject = [50107,50108,50109].includes(code);
        const explicitTextReject = /expired|cannot be reused|reuse window ended|invalid country|invalid project|not found|not reusable/i.test(msg);
        if (!explicitHttpReject && !explicitCodeReject && !explicitTextReject) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'unconfirmed_response',
              supplier_http_status: httpStatus, supplier_code: code || null, supplier_message: msg.slice(0, 300) })
          }).eq('id', pendingRow.id);
          await supabase.from('transactions').update({
            subtitle: 'Reuse outcome unconfirmed — supplier reconciliation required',
            notes: 'smsbus_reuse_request:' + requestId + ' · outcome_unknown'
          }).eq('user_id', auth.userId).eq('external_reference', String(debit.wallet_debit_id));
          return json(res, 503, { success: false, refunded: false, reconciliation_required: true,
            code: 'SUPPLIER_RESULT_UNCONFIRMED',
            message: 'The supplier could not confirm whether the number was reused. Your wallet debit is being held while we verify it. Do not retry yet. Reference ' + requestId });
        }

        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'rejected',
            supplier_http_status: httpStatus, supplier_code: code || null, supplier_message: msg.slice(0, 300) })
        }).eq('id', pendingRow.id);
        await supabase.from('transactions').update({
          status: refund?.ok ? 'refunded' : 'pending',
          subtitle: refund?.ok ? 'Reuse rejected — wallet refunded' : 'Reuse rejected — wallet refund pending',
          notes: 'smsbus_reuse_request:' + requestId + ' · supplier_rejected'
        }).eq('user_id', auth.userId).eq('external_reference', String(debit.wallet_debit_id));
        if (code === 50109 || /expired/i.test(msg)) {
          return json(res, refund?.ok ? 400 : 503, { success: false, refunded: !!refund?.ok,
            reconciliation_required: !refund?.ok,
            message: refund?.ok ? 'Reuse window ended. Your wallet was refunded. Buy a new number.' :
              'Reuse failed and your wallet refund is pending. Do not retry yet.' });
        }
        return json(res, refund?.ok ? 400 : 503, { success: false, refunded: !!refund?.ok,
          reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'This number cannot be reused. Your wallet was refunded.' :
            'Reuse failed and your wallet refund is pending. Do not retry yet.' });
      }

      const dNum = bus.data.data || {};
      const supplierRequestId = String(dNum.request_id || '');
      const phone = String(dNum.number || dNum.phone || mobile_number).replace(/\D/g, '') || mobile_number;
      const finalOrder = {
        order_id: supplierRequestId, idempotency_key: requestKey, phone_number: phone,
        service_name: serviceName, country_name: countryName, service_id: String(project_id),
        country_id: String(country_id), price, supplier_price: costUsd, currency: 'NGN',
        status: 'waiting_for_code', code: null, refunded: false, is_reusable: true,
        notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'confirmed' })
      };
      let orderUpdate = await supabase.from('number_orders').update(finalOrder)
        .eq('id', pendingRow.id).select('id').maybeSingle();
      if (orderUpdate.error || !orderUpdate.data) {
        await new Promise(resolve => setTimeout(resolve, 300));
        orderUpdate = await supabase.from('number_orders').update(finalOrder)
          .eq('id', pendingRow.id).select('id').maybeSingle();
      }
      if (orderUpdate.error || !orderUpdate.data) {
        await supabase.from('number_orders').update({
          order_id: supplierRequestId, phone_number: phone, status: 'reconciliation_required',
          notes: JSON.stringify({ request_id: requestId, reuse: true, supplier_outcome: 'accepted_order_persistence_failed',
            supplier_request_id: supplierRequestId })
        }).eq('id', pendingRow.id);
        return json(res, 200, { success: true, reconciliation_required: true,
          message: 'The number was reused successfully. Order history is being reconciled. Do not purchase again.',
          data: { order_id: supplierRequestId, number: phone, phone_number: phone, price,
            service_name: serviceName, country_name: countryName, source: 'smsbus', status: 'waiting_for_code' } });
      }

      let txUpdate = await supabase.from('transactions').update({
        title: serviceName, subtitle: countryName + ' · reuse · waiting for SMS', status: 'pending',
        notes: 'order_id:' + supplierRequestId + ' · smsbus_reuse_request:' + requestId,
        supplier_order: { provider: 'smsbus', order_id: supplierRequestId, request_id: requestId, reuse: true }
      }).eq('user_id', auth.userId).eq('external_reference', String(debit.wallet_debit_id)).select('id').maybeSingle();
      if (txUpdate.error || !txUpdate.data) {
        await new Promise(resolve => setTimeout(resolve, 300));
        txUpdate = await supabase.from('transactions').update({
          title: serviceName, subtitle: countryName + ' · reuse · waiting for SMS', status: 'pending',
          notes: 'order_id:' + supplierRequestId + ' · smsbus_reuse_request:' + requestId,
          supplier_order: { provider: 'smsbus', order_id: supplierRequestId, request_id: requestId, reuse: true }
        }).eq('user_id', auth.userId).eq('external_reference', String(debit.wallet_debit_id)).select('id').maybeSingle();
      }
      if (txUpdate.error || !txUpdate.data) {
        await supabase.from('number_orders').update({ status: 'reconciliation_required' }).eq('id', pendingRow.id);
        return json(res, 200, { success: true, reconciliation_required: true,
          message: 'The number was reused successfully. Transaction history is being reconciled. Do not purchase again.',
          data: { order_id: supplierRequestId, number: phone, phone_number: phone, price,
            service_name: serviceName, country_name: countryName, source: 'smsbus', status: 'waiting_for_code' } });
      }

      return json(res, 200, {
        success: true, message: 'Number reused successfully',
        data: { order_id: supplierRequestId, number: phone, phone_number: phone, price,
          new_balance: debit.balance_ngn, new_balance_usd: debit.balance_usd,
          wallet_debit_id: debit.wallet_debit_id, service_name: serviceName, country_name: countryName,
          source: 'smsbus', status: 'waiting_for_code', created_at: new Date().toISOString() }
      });
    }

    // ——— Rentals ———
    if (method === 'GET' && action === 'rent_request_status') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const requestId = String(url.searchParams.get('request_id') || '').trim();
      if (!requestId || requestId.length > 160) {
        return json(res, 400, { success: false, message: 'A valid request_id is required.' });
      }
      const { data: prior, error: priorError } = await supabase.from('number_orders')
        .select('order_id, phone_number, status, refunded')
        .eq('source', 'smsbus_rent').eq('user_id', auth.userId)
        .eq('idempotency_key', 'smsbus_rent-' + requestId).maybeSingle();
      if (priorError) return json(res, 503, { success: false, safe_to_retry: false, message: 'Unable to verify the previous rental yet.' });
      if (!prior) return json(res, 200, { success: true, found: false, safe_to_retry: true });
      const status = String(prior.status || '').toLowerCase();
      const orderId = String(prior.order_id || '');
      const confirmedRental = !!prior.phone_number && !!orderId && !orderId.startsWith('PENDING-') && !prior.refunded;
      const resolved = !!prior.refunded || ['refunded', 'cancelled', 'canceled'].includes(status) || confirmedRental;
      return json(res, 200, {
        success: true, found: true, safe_to_retry: resolved,
        state: prior.refunded || status === 'refunded' ? 'refunded' : confirmedRental ? 'confirmed' : 'pending',
        message: resolved ? 'The previous rental request has a confirmed outcome.' : 'The previous rental is still awaiting supplier verification.'
      });
    }

    if (method === 'GET' && action === 'rent_areas') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const { data } = await smsbusGet(RENT_BASE, '/v1/rent/list/area');
      if (!busOk(data)) {
        return json(res, 400, { success: false, message: 'Unable to load rental areas. Try again or contact support.' });
      }
      const raw = data.data;
      const list = Array.isArray(raw) ? raw : Object.values(raw || {});
      // unit_price is monthly price in cents (API docs)
      const adminMap = await rentAdminMonthlyOverrides();
      const normalized = list.map((a) => {
        const unitCents = Number(a.unit_price || 0);
        const unitUsd = unitCents / 100;
        const minMonth = Number(a.min_month || 1);
        const title = a.area_title || a.area_name || a.area_code;
        const code = String(a.area_code || '').toUpperCase();
        const stock = Number(a.total);
        const available = Number.isFinite(stock) && stock > 0;
        const adminPrice = adminMap[code];
        const defaultPrice = rentDefaultMonthlyNgn(code, title);
        // Admin override > fixed country default > supplier markup fallback
        let price1mo;
        if (adminPrice > 0) price1mo = adminPrice;
        else if (defaultPrice > 0) price1mo = defaultPrice;
        else price1mo = applyMarkup(unitUsd);
        return {
          area_code: a.area_code,
          title,
          unit_usd: unitUsd,
          min_month: minMonth,
          stock: available ? stock : 0,
          available,
          price_1mo: price1mo,
          price_mode: adminPrice > 0 ? 'admin' : (defaultPrice > 0 ? 'default' : 'markup')
        };
      });
      // Prevent browsers and intermediary CDNs from serving stale availability.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('CDN-Cache-Control', 'no-store');
      res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
      return json(res, 200, { success: true, data: normalized });
    }

    if (method === 'GET' && action === 'rent_prices') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const area_code = url.searchParams.get('area_code');
      if (!area_code) return json(res, 400, { success: false, message: 'area_code required' });
      // Try common path — docs vary; attempt list
      const { data } = await smsbusGet(RENT_BASE, '/v1/rent/list/area');
      return json(res, 200, { success: true, data: data.data, area_code });
    }

    if (method === 'POST' && action === 'rent_order') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const area_code = String(body.area_code || '').toUpperCase();
      const time = Number(body.time || 1); // months
      if (!area_code || !time) {
        return json(res, 400, { success: false, message: 'area_code and time (months) required' });
      }

      const { data: profile } = await supabase
        .from('profiles')
        .select('id, balance, customer_id')
        .eq('id', auth.userId)
        .single();
      if (!profile) return json(res, 400, { success: false, message: 'Profile not found' });

      const quote = await resolveSmsBusRentQuote(area_code, time);
      if (!quote.ok) return json(res, 409, {
        success: false, code: quote.code, message: quote.message
      });
      const { areaTitle, supplierUsd, price: expected } = quote;
      // The browser may submit its displayed total only as a small rounding
      // tolerance. It can never alter supplier cost or materially reduce price.
      let price = expected;
      const quoted = Number(body.quoted_price_ngn || 0);
      if (quoted > 0 && Math.abs(quoted - expected) <= 50) price = Math.round(quoted);
      if (!saleCoversCost(price, supplierUsd, WALLET_USD_RATE)) {
        return json(res, 409, {
          success: false, code: 'PRICE_UNDER_COST',
          message: 'This rental price is no longer valid. Refresh and try again. No charge was made.'
        });
      }
      const requestId = String(body.request_id || '').trim() ||
        ('sb-rent-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9));
      const idemKey = 'smsbus_rent-' + requestId;
      const { data: priorRent } = await supabase.from('number_orders')
        .select('order_id, phone_number, status, refunded, price, service_name, code')
        .eq('source', 'smsbus_rent').eq('user_id', auth.userId).eq('idempotency_key', idemKey).maybeSingle();
      if (priorRent) {
        if (priorRent.refunded || String(priorRent.status || '').toLowerCase() === 'refunded') {
          return json(res, 409, { success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', reconciliation_required: false,
            message: 'The previous rental attempt was refunded. Start a new purchase request.' });
        }
        if (String(priorRent.order_id || '').startsWith('PENDING-') ||
            ['processing', 'reconciliation_required', 'refund_pending'].includes(String(priorRent.status || '').toLowerCase())) {
          return json(res, 409, { success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true,
            message: 'This rental request is already being checked. Do not submit another purchase.' });
        }
        return json(res, 200, { success: true, replayed: true, data: {
          order_id: priorRent.order_id, number: priorRent.phone_number, price: Number(priorRent.price || 0),
          expire_at: priorRent.code, status: priorRent.status, source: 'smsbus_rent'
        }});
      }

      const debit = await debitWallet(supabase, auth.userId, price);
      if (!debit.ok) return json(res, 402, {
        success: false, message: debit.message || 'Insufficient combined wallet balance.',
        required: price, balance_ngn: debit.balance_ngn, balance_usd: debit.balance_usd
      });

      const pendingRef = 'PENDING-' + requestId;
      const countryName = rentCountryName(area_code, areaTitle);
      const serviceName = `Rental ${time} mo · ${countryName}`;
      const pendingOrder = {
        source: 'smsbus_rent', user_id: auth.userId, customer_id: profile.customer_id,
        order_id: pendingRef, idempotency_key: idemKey, country_id: null, country_name: countryName,
        service_id: 'rent', service_name: serviceName, phone_number: null, price,
        wallet_debit_id: debit.wallet_debit_id, supplier_price: supplierUsd, currency: 'NGN',
        status: 'processing', code: null, refunded: false,
        notes: JSON.stringify({ request_id: requestId, area_code, months: time, supplier_outcome: 'pending' })
      };
      const { data: pendingOrderRow, error: pendingOrderError } = await supabase.from('number_orders')
        .insert(pendingOrder).select('id').single();
      if (pendingOrderError || !pendingOrderRow) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        return json(res, refund?.ok ? 500 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Could not save the rental record. Your wallet was restored.' : 'Rental record and wallet refund need reconciliation. Do not retry.'
        });
      }

      const pendingTx = {
        user_id: auth.userId, customer_id: profile.customer_id, type: 'purchase', category: 'MJ SMS',
        title: `Number rental ${area_code}`, subtitle: 'SMS-BUS rental status checking — do not retry',
        amount: `₦${price.toLocaleString()}`, amount_ngn: Number(debit.ngn_debited || 0),
        amount_usd: Number(debit.usd_debited || 0), external_reference: String(debit.wallet_debit_id),
        status: 'pending', notes: 'smsbus_rent_request:' + requestId
      };
      let { error: pendingTxError } = await supabase.from('transactions').insert(pendingTx);
      if (pendingTxError) {
        await new Promise(resolve => setTimeout(resolve, 350));
        pendingTxError = (await supabase.from('transactions').insert(pendingTx)).error;
      }
      if (pendingTxError) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: 'Supplier request was not sent because pending transaction could not be recorded.'
        }).eq('id', pendingOrderRow.id);
        return json(res, refund?.ok ? 500 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Could not create the rental transaction. Your wallet was restored.' : 'Your wallet refund needs reconciliation. Do not retry yet.'
        });
      }

      let bus;
      try {
        bus = await smsbusGet(RENT_BASE, '/v1/rent/get/number', { area_code, time: String(time) });
      } catch (supplierError) {
        await supabase.from('number_orders').update({
          status: 'reconciliation_required',
          notes: JSON.stringify({ request_id: requestId, area_code, months: time, supplier_outcome: 'unknown_after_timeout',
            error: String(supplierError?.message || supplierError).slice(0, 300) })
        }).eq('id', pendingOrderRow.id);
        return json(res, 503, {
          success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
          message: 'The supplier response was not received. Your wallet debit is being held while we verify the rental. Do not retry yet.'
        });
      }

      if (!busOk(bus.data) || !bus.data?.data) {
        const supplierMessage = String(bus.data?.message || bus.data?.error || '');
        const supplierHttpStatus = Number(bus.http || 0);
        const explicitHttpReject = supplierHttpStatus >= 400 && supplierHttpStatus < 500 && ![408, 425, 429].includes(supplierHttpStatus);
        const supplierCode = Number(bus.data?.code);
        const explicitReject = explicitHttpReject ||
          [50004].includes(supplierCode) ||
          /not enough numbers available|no number|out of stock|not available|area not found|invalid area|invalid duration|unsupported duration/i.test(supplierMessage);
        if (!explicitReject) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ request_id: requestId, area_code, months: time, supplier_outcome: 'unconfirmed_response',
              supplier_code: bus.data?.code || null, supplier_message: supplierMessage.slice(0, 300) })
          }).eq('id', pendingOrderRow.id);
          return json(res, 503, {
            success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
            message: 'The supplier response could not confirm whether a rental was created. Your wallet debit is being held while we verify the result. Do not retry yet.'
          });
        }
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('number_orders').update({
          status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
          notes: JSON.stringify({ request_id: requestId, supplier_outcome: 'rejected', supplier_message: supplierMessage.slice(0, 300) })
        }).eq('id', pendingOrderRow.id);
        await supabase.from('transactions').update({
          status: refund?.ok ? 'refunded' : 'pending',
          subtitle: refund?.ok ? 'SMS-BUS rental unavailable — wallet refunded' : 'SMS-BUS rental rejected — refund pending'
        }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
          .eq('external_reference', String(debit.wallet_debit_id));
        return json(res, refund?.ok ? 400 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Rental is unavailable for this area. Your wallet was refunded.' : 'The supplier rejected the rental, but your wallet refund is pending. Do not retry.'
        });
      }

      const d = bus.data.data;
      const orderId = String(d.order_id || d.id || '');
      const phone = String(d.mobile_number || d.number || '');
      const dial = String(d.dialing_code || '');
      const fullPhone = dial && phone && !phone.startsWith(dial) ? `${dial}${phone}` : phone;
      if (!orderId || !fullPhone) {
        await supabase.from('number_orders').update({
          status: 'reconciliation_required',
          notes: JSON.stringify({ request_id: requestId, area_code, months: time, supplier_outcome: 'accepted_response_incomplete',
            supplier_order_id: orderId || null, supplier_phone: fullPhone || null })
        }).eq('id', pendingOrderRow.id);
        return json(res, 503, {
          success: false, reconciliation_required: true, refunded: false,
          message: 'The supplier may have created your rental, but its response was incomplete. Your wallet debit is being held while we verify it. Do not retry yet.'
        });
      }

      const finalOrder = {
        order_id: orderId, phone_number: fullPhone, service_name: serviceName, country_name: countryName,
        supplier_price: supplierUsd, status: 'active', code: d.expire_at || d.keep_at || null,
        notes: JSON.stringify({ request_id: requestId, area_code, months: time, supplier_outcome: 'confirmed' })
      };
      let orderUpdate = await supabase.from('number_orders').update(finalOrder).eq('id', pendingOrderRow.id).select('id');
      if (orderUpdate.error || !orderUpdate.data?.length) {
        await new Promise(resolve => setTimeout(resolve, 350));
        orderUpdate = await supabase.from('number_orders').update(finalOrder).eq('id', pendingOrderRow.id).select('id');
      }
      if (orderUpdate.error || !orderUpdate.data?.length) {
        return json(res, 200, {
          success: true, reconciliation_required: true,
          message: 'Your rental is active and your wallet was charged. Order history is being reconciled. Do not purchase again.',
          data: { order_id: orderId, number: fullPhone, price, source: 'smsbus_rent', status: 'active' }
        });
      }

      const { data: txRows, error: txError } = await supabase.from('transactions').update({
        title: `Number rental ${area_code}`, subtitle: `${fullPhone} · ${time} month(s)`,
        status: 'completed', notes: 'smsbus_rent_order:' + orderId,
        supplier_order: { provider: 'smsbus_rent', order_id: orderId, request_id: requestId }
      }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
        .eq('external_reference', String(debit.wallet_debit_id)).select('id');
      if (txError || !txRows?.length) {
        await supabase.from('number_orders').update({ status: 'reconciliation_required' }).eq('id', pendingOrderRow.id);
        return json(res, 200, {
          success: true, reconciliation_required: true,
          message: 'Your rental is active and your wallet was charged. Transaction history is being reconciled. Do not purchase again.',
          data: { order_id: orderId, number: fullPhone, price, source: 'smsbus_rent', status: 'active' }
        });
      }

      await notifyUserPush(auth.userId, 'Number rental active',
        fullPhone + ' is ready. Open Number History to manage it.', '/sms-history.html', 'sms_rent');
      return json(res, 200, {
        success: true,
        data: {
          order_id: orderId, number: fullPhone, area_code: d.area_code || area_code,
          country_name: countryName, expire_at: d.expire_at, keep_at: d.keep_at, price,
          new_balance: debit.balance_ngn, new_balance_usd: debit.balance_usd,
          ngn_debited: debit.ngn_debited, usd_debited: debit.usd_debited, source: 'smsbus_rent'
        }
      });
    }


    // GET rent_sms — latest SMS on a long-term rented number (SMS-Bus)
    if (method === 'GET' && action === 'rent_sms') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      let order_id = String(url.searchParams.get('order_id') || '').trim();
      let area_code = String(url.searchParams.get('area_code') || '').toUpperCase().trim();
      let mobile_number = String(url.searchParams.get('mobile_number') || '').replace(/\D/g, '');

      // Resolve from our order when order_id is provided
      let orderRow = null;
      if (order_id) {
        const { data: row } = await supabase
          .from('number_orders')
          .select('*')
          .eq('user_id', auth.userId)
          .eq('source', 'smsbus_rent')
          .eq('order_id', order_id)
          .maybeSingle();
        if (!row) return json(res, 404, { success: false, message: 'Rental not found' });
        orderRow = row;
        if (!area_code) area_code = String(row.country_name || '').toUpperCase();
        // Provider needs 2-letter area (CA), not "CANADA"
        if (area_code.length > 3) {
          const rev = { CANADA:'CA', 'UNITED STATES':'US', USA:'US', 'UNITED KINGDOM':'GB', UK:'GB' };
          area_code = rev[area_code] || (String(row.service_name||'').match(/\b([A-Z]{2})\b/)||[])[1] || area_code.slice(0,2);
        }
        area_code = String(area_code||'').toUpperCase();
        if (!mobile_number) {
          // Prefer national number without dialing code for SMS-Bus
          mobile_number = String(row.phone_number || '').replace(/\D/g, '');
        }
      }
      if (!area_code || !mobile_number) {
        return json(res, 400, { success: false, message: 'area_code and mobile_number (or order_id) required' });
      }

      // Strip leading country dial codes if still present (1 for US/CA, etc.)
      let national = mobile_number;
      if (national.length > 10 && national.startsWith('1')) national = national.slice(1);

      const busSms = await smsbusGet(RENT_BASE, '/v1/rent/get/sms', {
        area_code,
        mobile_number: national
      });
      // 50101 style / empty = no SMS yet — still success with empty list
      const raw = busSms.data;
      const ok = busOk(raw);
      let messages = [];
      if (ok && raw && raw.data) {
        const d = raw.data;
        if (Array.isArray(d)) {
          messages = d.map((m) => ({
            body: m.content || m.body || m.text || m.message || '',
            code: m.code || '',
            received_at: m.receive_at || m.received_at || m.time || null,
            from: m.from || m.sender || ''
          }));
        } else if (typeof d === 'object') {
          const body = d.content || d.body || d.text || d.message || '';
          if (body) {
            messages = [{
              body,
              code: d.code || '',
              received_at: d.receive_at || d.received_at || null,
              from: d.from || d.sender || ''
            }];
          }
        } else if (typeof d === 'string' && d.trim()) {
          messages = [{ body: d, code: '', received_at: null, from: '' }];
        }
      }
            // Normalize, merge with stored inbox history (provider often returns only latest SMS)
      messages = mergeRentInbox([], messages);
      if (orderRow) {
        try {
          const stored = parseRentInboxNotes(orderRow.notes);
          messages = mergeRentInbox(stored, messages);
          const packed = packRentInboxNotes(messages, orderRow.notes);
          const patch = { notes: packed };
          const name = String(orderRow.service_name || '');
          if (messages.length && !/sms\s*received/i.test(name)) {
            patch.service_name = (name || 'Rental') + ' · SMS received';
          }
          await supabase.from('number_orders').update(patch).eq('id', orderRow.id).eq('user_id', auth.userId);
          const { data: stillOwned } = await supabase.from('number_orders').select('id')
            .eq('id', orderRow.id).eq('user_id', auth.userId).maybeSingle();
          if (!stillOwned) return json(res, 404, { success: false, message: 'Rental not found or no longer belongs to you.' });
          orderRow.notes = packed;
        } catch (persistErr) {
          console.warn('[rent_sms] inbox persist', persistErr && persistErr.message ? persistErr.message : persistErr);
          // If notes column missing, still return merged in-memory (frontend also caches)
        }
      }
      return json(res, 200, {
        success: true,
        data: messages,
        message: messages.length ? 'OK' : 'No SMS yet',
        order: orderRow ? {
          order_id: orderRow.order_id,
          phone_number: orderRow.phone_number,
          area_code,
          expire_at: orderRow.code,
          service_name: orderRow.service_name,
          status: orderRow.status,
          price: orderRow.price
        } : null
      });
    }

    // SMS-BUS rental transfer preview and immediate ownership transfer.
    if (method === 'POST' && (action === 'rent_transfer_preview' || action === 'rent_transfer')) {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const order_id = String(body.order_id || '').trim();
      const recipientInput = String(body.recipient || body.recipient_identifier || '').trim();
      if (!order_id || !recipientInput) {
        return json(res, 400, { success: false, message: 'Rental and recipient account are required.' });
      }
      if (action === 'rent_transfer') {
        const captchaToken = String(body.captcha_token || body.cf_turnstile_response || '').trim();
        if (!captchaToken) {
          console.warn('[smsbus_rent_transfer] CAPTCHA token missing from transfer request', {
            requestBodyParsed: !!body && typeof body === 'object',
            captchaTokenPresent: false
          });
          return json(res, 400, {
            success: false,
            code: 'CAPTCHA_TOKEN_MISSING',
            message: 'Security verification was not received. Complete the check and try again.'
          });
        }
        const passwordCheck = await verifySmsBusRentTransferPassword(
          auth.userId, body.password, captchaToken
        );
        if (!passwordCheck.ok) {
          if (passwordCheck.code === 'captcha_failed') {
            return json(res, 400, { success: false, code: 'CAPTCHA_REQUIRED', message: 'Complete the security verification, then try again.' });
          }
          if (passwordCheck.code === 'invalid_credentials') {
            return json(res, 401, { success: false, code: 'INVALID_PASSWORD', message: 'Password verification failed. Check your password and try again.' });
          }
          console.warn('[smsbus_rent_transfer] password verification unavailable:', passwordCheck.code || 'unknown');
          return json(res, 503, { success: false, code: 'PASSWORD_VERIFICATION_UNAVAILABLE', message: 'We could not verify your account right now. No transfer was made. Please try again.' });
        }
      }

      let { data: row, error: rowErr } = await supabase.from('number_orders').select('*')
        .eq('user_id', auth.userId).eq('source', 'smsbus_rent')
        .eq('order_id', order_id).maybeSingle();
      if (rowErr || !row) return json(res, 404, { success: false, message: 'Rental not found or no longer belongs to you.' });

      const { data: operationLock } = await supabase.from('smsbus_rent_operation_locks')
        .select('operation, expires_at').eq('rental_order_id', row.id)
        .gt('expires_at', new Date().toISOString()).maybeSingle();
      if (operationLock) {
        return json(res, 409, { success: false, message: 'A cancellation or renewal is currently processing. Try again shortly.' });
      }

      const inboxRefresh = await refreshSmsBusRentInbox(row);
      if (!inboxRefresh.ok) return json(res, 503, { success: false, message: inboxRefresh.message });
      row = inboxRefresh.row;
      const state = smsBusRentTransferState(row);
      if (!state.active) {
        return json(res, 400, { success: false, message: 'Only active, non-refunded SMS-BUS rentals can be transferred.' });
      }

      const { data: priorTransfer, error: priorTransferError } = await supabase
        .from('smsbus_rent_transfers').select('id').eq('rental_order_id', row.id).limit(1).maybeSingle();
      if (priorTransferError) return json(res, 500, { success: false, message: 'Could not verify transfer eligibility. Please try again.' });
      if (priorTransfer) return json(res, 409, { success: false, message: 'This rental has already been transferred once and cannot be transferred again.' });

      const found = await findSmsBusRentRecipient(recipientInput, auth.userId);
      if (!found.ok) return json(res, 400, { success: false, message: found.message });
      const recipient = found.recipient;

      if (action === 'rent_transfer_preview') {
        return json(res, 200, {
          success: true,
          data: {
            recipient: { username: recipient.username || '', full_name: recipient.full_name || '' },
            rental: {
              order_id: row.order_id,
              phone_number: row.phone_number,
              service_name: row.service_name,
              country_name: row.country_name,
              price: Number(row.price || 0),
              expires_at: row.code || null,
              time_left_ms: state.expiryMs ? Math.max(0, state.expiryMs - Date.now()) : null,
              inbox_count: state.inboxCount,
              has_sms: state.hasSms,
              cancellation_available: state.canCancel,
              cancellation_message: state.canCancel
                ? 'Cancellation remains available under the original 20-minute rule.'
                : (state.hasSms ? 'Cancellation is unavailable because an SMS has been received.'
                  : 'The original cancellation window has closed or is otherwise unavailable.')
            }
          }
        });
      }

      const { data: transferResult, error: transferError } = await supabase.rpc('smsbus_rent_transfer_ownership', {
        p_rental_order_id: row.id,
        p_from_user_id: auth.userId,
        p_to_user_id: recipient.id,
        p_recipient_customer_id: recipient.customer_id || null
      });
      const result = Array.isArray(transferResult) ? transferResult[0] : transferResult;
      if (transferError || !result || result.success !== true) {
        console.error('[smsbus rent transfer] ownership update failed', transferError?.message || result?.message);
        return json(res, 409, {
          success: false,
          message: result?.message || 'The transfer could not be completed. No ownership change was made.'
        });
      }

      await notifyUserPush(
        recipient.id,
        'Rental number transferred to you',
        String(row.phone_number || 'An SMS-BUS rental') + ' is now available in your rental history.',
        '/mj-sms-history.html?view=rent',
        'sms_rent_transfer'
      );
      await notifyUserPush(
        auth.userId,
        'Rental number transferred',
        String(row.phone_number || 'Your SMS-BUS rental') + ' has been transferred. Your access has ended.',
        '/mj-sms-history.html?view=rent',
        'sms_rent_transfer'
      );

      return json(res, 200, {
        success: true,
        message: 'Rental transferred successfully. The recipient now has full ownership and access.',
        data: { order_id: row.order_id, phone_number: row.phone_number, recipient: recipient.username || recipient.full_name || 'MJ HUB user' }
      });
    }

    // GET rent_detail — load one smsbus_rent order for the number page
    if (method === 'GET' && action === 'rent_detail') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const order_id = String(url.searchParams.get('order_id') || '').trim();
      if (!order_id) return json(res, 400, { success: false, message: 'order_id required' });
      const { data: row, error } = await supabase
        .from('number_orders')
        .select('*')
        .eq('user_id', auth.userId)
        .eq('source', 'smsbus_rent')
        .eq('order_id', order_id)
        .maybeSingle();
      if (error || !row) return json(res, 404, { success: false, message: 'Rental not found' });
      const { data: priorTransfer, error: transferCheckError } = await supabase
        .from('smsbus_rent_transfers').select('id').eq('rental_order_id', row.id).limit(1).maybeSingle();
      if (transferCheckError) return json(res, 500, { success: false, message: 'Could not load rental transfer status.' });
      const till = row.code ? Date.parse(String(row.code)) : 0;
      const active = !(row.refunded) && (!till || till > Date.now()) && !['refunded','cancelled','canceled','expired'].includes(String(row.status||'').toLowerCase());

      // Resolve the country from the provider's live area catalogue. The provider's
      // area_code is an internal server identifier and is not necessarily an ISO code.
      let rentalAreaCode = '';
      let rentalCountryName = String(row.country_name || '').trim();
      try {
        const orderNotes = typeof row.notes === 'string' ? JSON.parse(row.notes) : (row.notes || {});
        rentalAreaCode = String(orderNotes.area_code || '').trim();
        if (rentalAreaCode) {
          const areasResponse = await smsbusGet(RENT_BASE, '/v1/rent/list/area');
          if (busOk(areasResponse.data)) {
            const rawAreas = areasResponse.data.data;
            const areas = Array.isArray(rawAreas) ? rawAreas : Object.values(rawAreas || {});
            const match = areas.find((area) => String(area?.area_code || '').trim() === rentalAreaCode);
            const liveTitle = String(match?.area_title || match?.area_name || '').trim();
            if (liveTitle) rentalCountryName = liveTitle;
          }
        }
      } catch (countryResolveError) {
        console.warn('[smsbus_rent] Could not resolve rental country from provider catalogue', {
          order_id: order_id,
          has_area_code: !!rentalAreaCode
        });
      }
      if (!rentalCountryName || /^\d+$/.test(rentalCountryName)) {
        rentalCountryName = rentCountryName(rentalAreaCode, rentalCountryName);
      }
      return json(res, 200, {
        success: true,
        data: {
          ...row,
          country_name: rentalCountryName,
          transfer_used: !!priorTransfer,
          area_code: rentalAreaCode || row.country_name,
          expire_at: row.code,
          active: !!active,
          time_left_ms: till && till > Date.now() ? till - Date.now() : 0
        }
      });
    }


    // POST rent_cancel — supplier must accept first; only then credit wallet
    // Rules (provider): within ~20 min of purchase, and only if no SMS received.
    if (method === 'POST' && action === 'rent_cancel') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const order_id = String(body.order_id || url.searchParams.get('order_id') || '').trim();
      if (!order_id) return json(res, 400, { success: false, message: 'order_id required' });

      const { data: row, error: rowErr } = await supabase
        .from('number_orders')
        .select('*')
        .eq('user_id', auth.userId)
        .eq('source', 'smsbus_rent')
        .eq('order_id', order_id)
        .maybeSingle();
      if (rowErr || !row) return json(res, 404, { success: false, message: 'Rental not found' });
      const cancelLockToken = crypto.randomUUID();
      const { data: cancelLockResult, error: cancelLockError } = await supabase.rpc('smsbus_rent_begin_operation', {
        p_rental_order_id: row.id, p_user_id: auth.userId, p_operation: 'cancel', p_lock_token: cancelLockToken
      });
      const cancelLock = Array.isArray(cancelLockResult) ? cancelLockResult[0] : cancelLockResult;
      if (cancelLockError || !cancelLock || cancelLock.success !== true) {
        return json(res, 409, { success: false, message: cancelLock?.message || 'Another rental operation is processing. Try again shortly.' });
      }
      try {
      if (row.refunded === true || ['refunded', 'cancelled', 'canceled'].includes(String(row.status || '').toLowerCase())) {
        return json(res, 400, { success: false, message: 'This rental was already cancelled' });
      }

      // Hard block if we already know SMS arrived
      if (/sms\s*received/i.test(String(row.service_name || ''))) {
        return json(res, 400, {
          success: false,
          message: 'Cancel is unavailable — a message was already received on this number.'
        });
      }

      // 20-minute window from purchase
      const createdMs = row.created_at ? Date.parse(String(row.created_at)) : 0;
      if (createdMs && Date.now() - createdMs > 20 * 60 * 1000) {
        return json(res, 400, {
          success: false,
          message: 'Cancel window has closed. Numbers can only be cancelled within 20 minutes of purchase if no SMS was received.'
        });
      }

      // Re-check live inbox before asking provider to cancel
      try {
        let mobile = String(row.phone_number || '').replace(/\D/g, '');
        if (mobile.length > 10 && mobile.startsWith('1')) mobile = mobile.slice(1);
        const area = String(row.country_name || '').toUpperCase();
        if (area && mobile) {
          const smsCheck = await smsbusGet(RENT_BASE, '/v1/rent/get/sms', {
            area_code: area,
            mobile_number: mobile
          });
          const d = smsCheck.data && smsCheck.data.data;
          let hasSms = false;
          if (d) {
            if (Array.isArray(d) && d.length) hasSms = true;
            else if (typeof d === 'object' && (d.content || d.body || d.text || d.message)) hasSms = true;
            else if (typeof d === 'string' && d.trim()) hasSms = true;
          }
          if (hasSms) {
            try {
              const name = String(row.service_name || '');
              if (!/sms\s*received/i.test(name)) {
                await supabase.from('number_orders').update({
                  status: 'completed', service_name: (name || 'Rental') + ' · SMS received'
                }).eq('id', row.id);
              }
            } catch (_) {}
            return json(res, 400, {
              success: false,
              message: 'Cancel is unavailable — a message was already received on this number.'
            });
          }
        }
      } catch (e) {
        console.warn('[rent_cancel] sms precheck', e.message || e);
      }

      // Provider cancel FIRST — never refund unless this succeeds
      const cancelRes = await smsbusGet(RENT_BASE, '/v1/rent/cancel/order', { order_id });
      if (!busOk(cancelRes.data)) {
        const rawMsg = String(
          (cancelRes.data && (cancelRes.data.message || cancelRes.data.msg)) || 'Cancel was not approved'
        );
        // Map known provider messages to safe customer copy (never name the provider)
        let message = 'Cancel was not approved. No refund was issued.';
        const low = rawMsg.toLowerCase();
        if (low.includes('sms') && (low.includes('received') || low.includes('receive'))) {
          message = 'Cancel is unavailable — a message was already received on this number.';
        } else if (low.includes('3 times') || low.includes('can not continue') || low.includes('cannot continue')) {
          message = 'This number can no longer be cancelled.';
        } else if (low.includes('time') || low.includes('minute') || low.includes('expired') || low.includes('window')) {
          message = 'Cancel window has closed. No refund was issued.';
        }
        return json(res, 400, { success: false, message, provider_ok: false });
      }

      // SMS-BUS has its own atomic refund path. The shared
      // mj_refund_number_order_wallet_once() trigger is deliberately bypassed
      // for this source by the migration's trigger predicate.
      const { data: refundResult, error: refundError } = await supabase.rpc(
        'smsbus_rent_refund_current_owner',
        { p_rental_order_id: row.id, p_current_owner_user_id: auth.userId }
      );
      const refundData = Array.isArray(refundResult) ? refundResult[0] : refundResult;
      if (refundError || !refundData || refundData.success !== true) {
        console.error('[rent_cancel] standalone SMS-BUS refund failed', refundError?.message || refundData?.message);
        return json(res, 500, {
          success: false,
          message: 'The supplier cancelled the rental, but the SMS-BUS wallet refund needs support review. Contact support with your order ID.'
        });
      }

      const refund = {
        ok: true,
        already: refundData.already === true,
        ngn_restored: Number(refundData.ngn_restored || 0),
        usd_restored: Number(refundData.usd_restored || 0)
      };
      const refundAmount = Math.round(Number(row.price) || 0);

      const refundLabel = [
        Number(refund.ngn_restored || 0) > 0 ? '₦' + Number(refund.ngn_restored).toLocaleString() : '',
        Number(refund.usd_restored || 0) > 0 ? '$' + Number(refund.usd_restored).toFixed(2) : ''
      ].filter(Boolean).join(' + ') || 'the eligible amount';
      await notifyUserPush(
        auth.userId,
        'Rental cancelled — refunded',
        refundLabel + ' returned to your wallet.',
        '/sms-history.html',
        'sms_refund'
      );
      return json(res, 200, {
        success: true,
        message: 'Rental cancelled. ' + refundLabel + ' returned to your wallet.',
        refunded: refundAmount,
        refunded_ngn: Number(refund.ngn_restored || 0),
        refunded_usd: Number(refund.usd_restored || 0)
      });
      } finally {
        try {
          const { error: releaseError } = await supabase.rpc('smsbus_rent_release_operation', {
            p_rental_order_id: row.id, p_user_id: auth.userId, p_lock_token: cancelLockToken
          });
          if (releaseError) console.warn('[smsbus rent cancel] operation lock release failed', releaseError.message);
        } catch (releaseError) {
          console.warn('[smsbus rent cancel] operation lock release threw', releaseError?.message || releaseError);
        }
      }
    }

    if (method === 'POST' && action === 'rent_renew') {
      const auth = await requireAuth(req);
      if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
      const body = await readBody(req);
      const order_id = String(body.order_id || '').trim();
      const area_code = String(body.area_code || '').toUpperCase();
      const mobile_number = String(body.mobile_number || '').replace(/\D/g, '');
      const time = Number(body.time || 1);
      if (!order_id || !area_code || !mobile_number) {
        return json(res, 400, { success: false, message: 'order_id, area_code and mobile_number required' });
      }
      const { data: rentalRow } = await supabase.from('number_orders').select('id')
        .eq('user_id', auth.userId).eq('source', 'smsbus_rent').eq('order_id', order_id).maybeSingle();
      if (!rentalRow) return json(res, 404, { success: false, message: 'Rental not found or no longer belongs to you.' });
      const renewLockToken = crypto.randomUUID();
      const { data: renewLockResult, error: renewLockError } = await supabase.rpc('smsbus_rent_begin_operation', {
        p_rental_order_id: rentalRow.id, p_user_id: auth.userId, p_operation: 'renew', p_lock_token: renewLockToken
      });
      const renewLock = Array.isArray(renewLockResult) ? renewLockResult[0] : renewLockResult;
      if (renewLockError || !renewLock || renewLock.success !== true) {
        return json(res, 409, { success: false, message: renewLock?.message || 'Another rental operation is processing. Try again shortly.' });
      }
      try {
      const profileResult = await supabase.from('profiles')
        .select('balance, customer_id').eq('id', auth.userId).single();
      const profile = profileResult.data;
      if (!profile) return json(res, 400, { success: false, message: 'Profile not found.' });
      const requestId = String(body.request_id || '').trim() ||
        ('sb-renew-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9));
      const renewalRef = 'SMSBUS-RENEW-' + requestId;
      const { data: priorRenewal } = await supabase.from('transactions')
        .select('id, status, supplier_order, subtitle')
        .eq('user_id', auth.userId).eq('type', 'purchase').eq('category', 'MJ SMS')
        .eq('external_reference', renewalRef).maybeSingle();
      if (priorRenewal) {
        if (String(priorRenewal.status || '').toLowerCase() === 'completed') {
          return json(res, 200, { success: true, replayed: true, data: priorRenewal.supplier_order || {}, message: 'Renewal already completed.' });
        }
        if (String(priorRenewal.status || '').toLowerCase() === 'refunded') {
          return json(res, 409, { success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', reconciliation_required: false,
            message: 'The previous renewal attempt was refunded. Start a new renewal request.' });
        }
        return json(res, 409, { success: false, code: 'RENEWAL_PENDING', reconciliation_required: true,
          message: 'This renewal is still being verified. Do not submit another renewal yet.' });
      }

      const quote = await resolveSmsBusRentQuote(area_code, time);
      if (!quote.ok) return json(res, 409, { success: false, code: quote.code, message: quote.message });
      const { supplierUsd, price } = quote;
      const debit = await debitWallet(supabase, auth.userId, price);
      if (!debit.ok) return json(res, 402, {
        success: false, message: debit.message || 'Insufficient combined wallet balance.',
        required: price, balance_ngn: debit.balance_ngn, balance_usd: debit.balance_usd
      });

      const pendingRenewalTx = {
        user_id: auth.userId, customer_id: profile.customer_id || null, type: 'purchase', category: 'MJ SMS',
        title: 'Number rental renewal', subtitle: 'Renewal status checking — do not retry',
        amount: `₦${price.toLocaleString()}`, amount_ngn: Number(debit.ngn_debited || 0),
        amount_usd: Number(debit.usd_debited || 0), external_reference: renewalRef,
        status: 'pending', notes: JSON.stringify({ rental_order_id: order_id, request_id: requestId, area_code, months: time })
      };
      let { error: renewalTxError } = await supabase.from('transactions').insert(pendingRenewalTx);
      if (renewalTxError) {
        await new Promise(resolve => setTimeout(resolve, 350));
        renewalTxError = (await supabase.from('transactions').insert(pendingRenewalTx)).error;
      }
      if (renewalTxError) {
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        return json(res, refund?.ok ? 500 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Could not record the renewal. Your wallet was restored.' : 'Renewal transaction and wallet refund need reconciliation. Do not retry.'
        });
      }

      let bus;
      try {
        bus = await smsbusGet(RENT_BASE, '/v1/rent/renew/number', {
          area_code, mobile_number, time: String(time)
        });
      } catch (e) {
        await supabase.from('transactions').update({
          subtitle: 'Renewal outcome unknown — supplier reconciliation required',
          notes: JSON.stringify({ rental_order_id: order_id, request_id: requestId, outcome: 'unknown_after_timeout',
            error: String(e?.message || e).slice(0, 300) })
        }).eq('user_id', auth.userId).eq('external_reference', renewalRef);
        return json(res, 503, {
          success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
          message: 'The supplier response was not received. Your renewal debit is being held while we verify it. Do not retry yet.'
        });
      }
      if (!busOk(bus.data) || !bus.data?.data) {
        const supplierMessage = String(bus.data?.message || bus.data?.error || '');
        const supplierHttpStatus = Number(bus.http || 0);
        const explicitHttpReject = supplierHttpStatus >= 400 && supplierHttpStatus < 500 && ![408, 425, 429].includes(supplierHttpStatus);
        const explicitReject = explicitHttpReject || /not active|expired|not found|invalid area|invalid duration|renewal not available|cannot renew/i.test(supplierMessage);
        if (!explicitReject) {
          await supabase.from('transactions').update({
            subtitle: 'Renewal outcome unconfirmed — supplier reconciliation required',
            notes: JSON.stringify({ rental_order_id: order_id, request_id: requestId, outcome: 'unconfirmed_response',
              supplier_code: bus.data?.code || null, supplier_message: supplierMessage.slice(0, 300) })
          }).eq('user_id', auth.userId).eq('external_reference', renewalRef);
          return json(res, 503, {
            success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
            message: 'The supplier could not confirm the renewal result. Your wallet debit is being held while we verify it. Do not retry yet.'
          });
        }
        const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
        await supabase.from('transactions').update({
          status: refund?.ok ? 'refunded' : 'pending',
          subtitle: refund?.ok ? 'Renewal rejected — wallet refunded' : 'Renewal rejected — refund pending',
          notes: JSON.stringify({ rental_order_id: order_id, request_id: requestId, outcome: 'supplier_rejected',
            supplier_message: supplierMessage.slice(0, 300) })
        }).eq('user_id', auth.userId).eq('external_reference', renewalRef);
        return json(res, refund?.ok ? 400 : 503, {
          success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
          message: refund?.ok ? 'Renewal failed. Your wallet was restored.' : 'Renewal failed and your wallet refund is pending. Do not retry yet.'
        });
      }

      const renewalData = bus.data.data;
      const { error: finishRenewalError } = await supabase.from('transactions').update({
        status: 'completed', subtitle: `${mobile_number} · ${time} month(s) renewed`,
        supplier_order: { provider: 'smsbus_rent', order_id, renewal: renewalData, request_id: requestId },
        notes: JSON.stringify({ rental_order_id: order_id, request_id: requestId, area_code, months: time, outcome: 'renewed' })
      }).eq('user_id', auth.userId).eq('external_reference', renewalRef);
      if (finishRenewalError) {
        return json(res, 200, { success: true, reconciliation_required: true,
          message: 'The supplier confirmed your renewal, but transaction history needs reconciliation. Do not renew again yet.',
          data: renewalData, price, new_balance: debit.balance_ngn, new_balance_usd: debit.balance_usd });
      }
      const newExpiry = renewalData.expire_at || renewalData.keep_at || renewalData.active_till || null;
      if (newExpiry) await supabase.from('number_orders').update({ code: newExpiry }).eq('id', rentalRow.id).eq('user_id', auth.userId);
      return json(res, 200, {
        success: true, data: renewalData, price,
        new_balance: debit.balance_ngn, new_balance_usd: debit.balance_usd,
        ngn_debited: debit.ngn_debited, usd_debited: debit.usd_debited
      });
      } finally {
        try {
          const { error: releaseError } = await supabase.rpc('smsbus_rent_release_operation', {
            p_rental_order_id: rentalRow.id, p_user_id: auth.userId, p_lock_token: renewLockToken
          });
          if (releaseError) console.warn('[smsbus rent renew] operation lock release failed', releaseError.message);
        } catch (releaseError) {
          console.warn('[smsbus rent renew] operation lock release threw', releaseError?.message || releaseError);
        }
      }
    }

    
    if ((method === 'GET' || method === 'POST') && (action === 'expire_stale' || action === 'expire-stale')) {
      return handleExpireStaleSmsBus(req, res);
    }

    if ((method === 'GET' || method === 'POST') && action === 'sync') {
      const cronSecret = process.env.CRON_SECRET;
      const authHeader = req.headers.authorization || '';
      const isCron =
        (cronSecret && authHeader === `Bearer ${cronSecret}`) ||
        req.headers['x-vercel-cron'] === '1';
      if (!isCron) {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
        if (!prof?.is_admin) {
          return json(res, 403, { success: false, message: 'Admin only' });
        }
      }
      const [bal, areas] = await Promise.all([
        smsbusGet(OTP_BASE, '/get/balance'),
        smsbusGet(RENT_BASE, '/v1/rent/list/area')
      ]);
      let areaCount = 0;
      if (busOk(areas.data)) {
        const d = areas.data.data;
        areaCount = Array.isArray(d) ? d.length : Object.keys(d || {}).length;
      }
      let catalog = { newCount: 0, updatedCount: 0, errors: 0, countries: 0 };
      try {
        catalog = await syncSmsBusCatalog();
      } catch (e) {
        console.error('[smsbus] catalog sync failed', e);
        return json(res, 500, { success: false, message: e.message || 'Catalog sync failed' });
      }
      return json(res, 200, {
        success: true,
        data: {
          balance: busOk(bal.data) ? bal.data.data : null,
          countries: catalog.countries,
          projects: catalog.newCount + catalog.updatedCount,
          new_products: catalog.newCount,
          updated_products: catalog.updatedCount,
          errors: catalog.errors,
          rent_areas: areaCount,
          synced_at: new Date().toISOString(),
          saved_to_db: true
        }
      });
    }


    // ===================== GotSMS USA rentals (gotsms_*) =====================
    if (String(action).startsWith('gotsms_')) {
      const ga = action;

      if ((method === 'GET' || method === 'POST') && ga === 'gotsms_reconcile') {
        const cronSecret = String(process.env.CRON_SECRET || '').trim();
        if (!cronSecret || String(req.headers.authorization || '') !== 'Bearer ' + cronSecret) {
          return json(res, 401, { success: false, message: 'Unauthorized' });
        }
        try {
          const result = await gotsmsReconcilePendingRentals();
          console.info('[gotsms reconcile] sweep completed', result);
          return json(res, 200, { success: true, message: 'Rental reconciliation completed.', data: result });
        } catch (e) {
          console.error('[gotsms reconcile] sweep failed', e?.message || e);
          return json(res, 500, { success: false, message: 'Rental reconciliation could not be completed.' });
        }
      }


      if (method === 'GET' && ga === 'gotsms_balance') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const g = await gotsmsFetch('/api/account');
        const { data: profile } = await supabase.from('profiles').select('balance').eq('id', auth.userId).single();
        return json(res, 200, {
          success: true,
          data: { wallet_ngn: Number(profile?.balance || 0), supplier_ok: g.ok }
        });
      }

      if (method === 'GET' && ga === 'gotsms_carriers') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        // Use the authenticated, bounded supplier client. The old direct fetch
        // omitted the GotSMS Bearer token and let DNS/network errors escape to
        // the route-level handler.
        const g = await gotsmsFetch('/api/carriers');
        if (!g.ok) return json(res, g.status || 503, { success: false, data: [], message: gotsmsSafeMsg(g.data?.message, 'Could not load GotSMS carriers. Please retry shortly.') });
        return json(res, 200, { success: !!g.data?.success, data: g.data?.data || [], message: g.data?.message || 'Carriers loaded' });
      }

      if (method === 'GET' && ga === 'gotsms_services') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const search = String(url.searchParams.get('search') || '').trim();
        const per_page = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') || 100)));
        const page = Math.max(1, Number(url.searchParams.get('page') || 1));
        const qs = new URLSearchParams({
          per_page: String(per_page),
          page: String(page)
        });
        if (search) qs.set('search', search);
        const g = await gotsmsFetch(`/api/services?${qs}`);
        if (!g.ok) return json(res, g.status || 400, { success: false, message: gotsmsSafeMsg(g.data?.message, 'Could not load services') });
        // Normalize list (GotSMS may nest under data.data)
        const raw = g.data;
        const list = gotsmsListPayload(raw);
        // Deduplicate by id within this page
        const seen = new Set();
        const unique = [];
        for (const s of list) {
          const id = String(s?.id || s?.service_id || '');
          if (!id || seen.has(id)) continue;
          seen.add(id);
          unique.push({
            id,
            name: s.name || s.service_name || 'Service',
            logo: s.logo || s.image || s.icon || null
          });
        }
        return json(res, 200, {
          success: true,
          data: unique,
          meta: gotsmsMetaPayload(raw).last_page ? gotsmsMetaPayload(raw) : { current_page: page, last_page: page, per_page }
        });
      }

      if (method === 'GET' && ga === 'gotsms_plans') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const qs = new URLSearchParams();
        ['service_id', 'country_id', 'duration_type', 'billing_type', 'search'].forEach((k) => {
          const v = url.searchParams.get(k);
          if (v) qs.set(k, v);
        });
        qs.set('per_page', String(Math.min(100, Number(url.searchParams.get('per_page') || 100))));
        const includeUnavailable = ['1', 'true'].includes(String(url.searchParams.get('include_unavailable') || '').toLowerCase());
        if (includeUnavailable) qs.set('include_unavailable', 'true');
        const all = [];
        let supplierPaginationMeta = null;
        const requestedPage = Math.max(0, Number(url.searchParams.get('page') || 0));
        if (requestedPage > 0) {
          // Explicit page requests are used by the browser's complete stock scan.
          // Return exactly one supplier page so callers can paginate without
          // repeatedly receiving page 1 and falsely treating live stock as empty.
          qs.set('page', String(requestedPage));
          const g = await gotsmsFetch(`/api/rents/plans?${qs}`);
          if (!g.ok) return json(res, g.status || 400, { success: false, message: gotsmsSafeMsg(g.data?.message, 'Could not load plans') });
          all.push(...gotsmsListPayload(g.data));
          supplierPaginationMeta = gotsmsMetaPayload(g.data);
        } else {
          let page = 1;
          let lastPage = 1;
          do {
            qs.set('page', String(page));
            const g = await gotsmsFetch(`/api/rents/plans?${qs}`);
            if (!g.ok) return json(res, g.status || 400, { success: false, message: gotsmsSafeMsg(g.data?.message, 'Could not load plans') });
            all.push(...gotsmsListPayload(g.data));
            const pageMeta = gotsmsMetaPayload(g.data);
            lastPage = Number(pageMeta.last_page || pageMeta.lastPage || pageMeta.total_pages || 1);
            page += 1;
          } while (page <= lastPage && page <= 8);
        }

        // Overlay admin prices / hidden flags from number_services (source=gotsms, service_id = plan id)
        let enriched = all.map(gotsmsEnrichPlan);
        const planIds = enriched.map((p) => String(p.id)).filter(Boolean);
        if (planIds.length) {
          const { data: dbRows } = await supabase
            .from('number_services')
            .select('service_id, service_name, price, price_source, is_available')
            .eq('source', 'gotsms')
            .in('service_id', planIds);
          const bySid = new Map((dbRows || []).map((r) => [String(r.service_id), r]));
          enriched = enriched.map((p) => {
            const db = bySid.get(String(p.id));
            const out = { ...p };
            // number_services.service_name is the authoritative customer-facing
            // service identity for each plan. Strip only its trailing duration
            // suffix so plans for the same service can be grouped accurately.
            if (db && db.service_name) {
              const label = String(db.service_name).trim().replace(/\s*[·|]\s*\d+\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s*$/i, '').trim();
              if (label) out.service_name = label;
            }
            if (!out.service_name) {
              const supplierService = p.service && typeof p.service === 'object'
                ? (p.service.name || p.service.service_name || p.service.title)
                : p.service;
              if (supplierService) out.service_name = String(supplierService).trim();
            }
            if (!db) return out;
            if (db.price_source === 'admin' && db.price != null && Number(db.price) > 0 && gotsmsDurationKey(p) !== '1_day') {
              out.price_ngn = Number(db.price);
              out.price_source = 'admin';
            }
            if (db.is_available === false && String(db.price_source || '') === 'admin' && p.is_available !== false) {
              // Only treat this as an admin hide when the supplier itself says the plan is available.
              // If the supplier says sold out, preserve that status for the customer-facing stock label.
              out.is_available = false;
              out.admin_hidden = true;
            }
            return out;
          });
        }
        // Always omit plans explicitly hidden by admin. When requested, retain
        // supplier-marked sold-out plans so the UI can label them before purchase.
        enriched = enriched.filter((p) => p.admin_hidden !== true);
        // The supplier's default catalogue is already in-stock-only. Do not
        // re-filter it using our enriched is_available field: that field can be
        // false when GotSMS omits the optional flag, which would erase valid
        // stock-only results and defeat the frontend's independent cross-check.
        // include_unavailable=true is the full catalogue and keeps sold-out rows.
        // For the default catalogue, return every supplier row unchanged in membership.
        if (!includeUnavailable) {
          // No additional local stock filtering here. The supplier endpoint's
          // own stock-only response is the authoritative membership signal.
        }

        return json(res, 200, { success: true, data: enriched, meta: supplierPaginationMeta });
      }

      if (method === 'POST' && ga === 'gotsms_rent') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const plan_id = String(body.plan_id || '').trim();
        if (!plan_id) return json(res, 400, { success: false, message: 'Select a rental plan' });

        // Resolve the exact plan through the documented paginated collection.
        // A supplier read failure is not the same as an unavailable plan.
        const service_id = String(body.service_id || '').trim();
        const planLookup = await gotsmsFindPlanById(plan_id, service_id);
        if (!planLookup.ok) {
          return json(res, planLookup.status || 503, {
            success: false, code: 'PLAN_LOOKUP_UNAVAILABLE',
            message: 'Could not verify this rental plan with GotSMS. No wallet charge was made. Please retry shortly.'
          });
        }
        const plan = planLookup.plan;
        if (!plan || gotsmsPlanUnavailable(plan)) {
          return json(res, 409, {
            success: false,
            message: 'This rental plan is currently out of stock. Your wallet has not been charged.',
            data: { plan_id, service_id: service_id || null, out_of_stock: true }
          });
        }
        const supplierUsd = Number(plan?.price || 0);
        if (!(supplierUsd > 0)) {
          return json(res, 400, {
            success: false,
            message: 'Plan unavailable or out of stock. Pick the service again and choose a duration.',
            data: { plan_id, service_id: service_id || null, found: !!plan }
          });
        }
        // Base: fixed duration table → else USD markup
        let price = gotsmsFixedDurationPriceNgn(plan) != null
          ? gotsmsFixedDurationPriceNgn(plan)
          : gotsmsSellPriceNgn(supplierUsd);
        // Admin override on plan row wins (base only — addons still apply)
        try {
          const { data: dbPlan } = await supabase
            .from('number_services')
            .select('price, price_source, is_available')
            .eq('source', 'gotsms')
            .eq('service_id', plan_id)
            .maybeSingle();
          if (dbPlan && dbPlan.is_available === false) {
            return json(res, 400, { success: false, message: 'This plan is not available' });
          }
          if (dbPlan && dbPlan.price_source === 'admin' && Number(dbPlan.price) > 0 && !['15_minute','1_day'].includes(gotsmsDurationKey(plan))) {
            price = Number(dbPlan.price);
          }
        } catch (_) {}
        const areaCode = body.area_code ? String(body.area_code).replace(/\D/g, '').slice(0, 6) : '';
        const carrierId = body.cellular_carrier_id ? String(body.cellular_carrier_id) : '';
        const addons = gotsmsAddonsNgn({ area_code: areaCode, cellular_carrier_id: carrierId });
        price = price + addons;
        if (body.quoted_price_ngn != null) {
          const q = Number(body.quoted_price_ngn);
          // allow small drift; quoted should include addons from client
          if (Number.isFinite(q) && Math.abs(q - price) > 150) {
            return json(res, 409, {
              success: false,
              message: 'Price updated. Refresh and try again.',
              data: { price_ngn: price, base_addons: addons }
            });
          }
          if (Number.isFinite(q) && q > 0 && Math.abs(q - price) <= 150) price = Math.round(q);
        }

        if (!(price > 0)) {
          return json(res, 400, { success: false, message: 'Invalid rental price. Refresh and try again.' });
        }

        const requestId = String(body.request_id || '').trim() ||
          ('gotsms-single-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9));
        const requestKey = 'gotsms-single-' + requestId;
        const pendingRef = 'PENDING-GOTSMS-' + requestId;
        const { data: priorRent } = await supabase.from('number_orders')
          .select('order_id, phone_number, service_name, price, status, refunded, notes, code')
          .eq('source', 'gotsms').eq('user_id', auth.userId).ilike('notes', '%' + requestId + '%').maybeSingle();
        if (priorRent) {
          if (priorRent.refunded || String(priorRent.status || '').toLowerCase() === 'refunded') {
            return json(res, 409, { success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', reconciliation_required: false,
              message: 'The previous rental attempt was refunded. Start a new purchase request.' });
          }
          if (String(priorRent.order_id || '').startsWith('PENDING-') ||
              ['processing', 'reconciliation_required', 'refund_pending'].includes(String(priorRent.status || '').toLowerCase())) {
            return json(res, 409, { success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true,
              message: 'This rental request is already being checked. Do not submit another purchase.' });
          }
          return json(res, 200, { success: true, replayed: true, data: {
            order_id: priorRent.order_id, rent_id: priorRent.order_id, number: priorRent.phone_number,
            service_name: priorRent.service_name, price_ngn: Number(priorRent.price || 0),
            expire_at: priorRent.code, status: priorRent.status
          }});
        }

        // Debit, persist the attempt, and transaction before supplier I/O.
        const debit = await debitWalletStrict(auth.userId, price, 'gotsms_rent');
        if (!debit.ok) return json(res, 402, insufficientWalletPayload(debit, price));
        const profile = { id: auth.userId, balance: debit.balance_before, customer_id: debit.customer_id };
        const pendingOrderRow = {
          source: 'gotsms', user_id: auth.userId, customer_id: profile.customer_id || null,
          order_id: pendingRef, idempotency_key: requestKey, country_id: 12, country_name: 'United States',
          service_id: String(plan?.service?.id || service_id || 'gotsms'), service_name: String(plan?.service?.name || 'USA rental') + ' · processing',
          phone_number: null, price, wallet_debit_id: debit.wallet_debit_id, supplier_price: supplierUsd,
          currency: 'NGN', status: 'processing', refunded: false,
          notes: JSON.stringify({ request_id: requestId, plan_id, plan_duration_minutes: Number(plan?.duration_in_minutes) || (gotsmsDurationKey(plan) === '15_minute' ? 15 : null), plan_duration_key: gotsmsDurationKey(plan), duration_translation: plan?.duration_translation || null, supplier_outcome: 'pending' })
        };
        const { data: pendingOrder, error: pendingOrderError } = await supabase.from('number_orders')
          .insert(pendingOrderRow).select('id').single();
        if (pendingOrderError || !pendingOrder) {
          const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          return json(res, refund?.ok ? 500 : 503, {
            success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
            message: refund?.ok ? 'Could not save the rental attempt. Your wallet was restored.' : 'Rental attempt and wallet refund need reconciliation. Do not retry.'
          });
        }
        const pendingTx = {
          user_id: auth.userId, customer_id: profile.customer_id || null, type: 'purchase', category: 'MJ SMS',
          title: `USA number rental · ${plan?.service?.name || 'SMS'}`,
          subtitle: 'GotSMS rental status checking — do not retry',
          amount: '₦' + price.toLocaleString(), amount_ngn: Number(debit.ngn_debited || 0),
          amount_usd: Number(debit.usd_debited || 0), external_reference: String(debit.wallet_debit_id),
          status: 'pending', notes: 'gotsms_single_request:' + requestId
        };
        let { error: pendingTxError } = await supabase.from('transactions').insert(pendingTx);
        if (pendingTxError) {
          await new Promise(resolve => setTimeout(resolve, 350));
          pendingTxError = (await supabase.from('transactions').insert(pendingTx)).error;
        }
        if (pendingTxError) {
          const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          await supabase.from('number_orders').update({
            status: refund?.ok ? 'refunded' : 'refund_pending', refunded: !!refund?.ok,
            notes: 'Supplier request was not sent because pending transaction could not be recorded.'
          }).eq('id', pendingOrder.id);
          return json(res, refund?.ok ? 500 : 503, {
            success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
            message: refund?.ok ? 'Could not record the rental transaction. Your wallet was restored.' : 'Wallet refund needs reconciliation. Do not retry yet.'
          });
        }

        const payload = { plan_id };
        if (body.area_code) payload.area_code = String(body.area_code).replace(/\D/g, '').slice(0, 6);
        if (body.cellular_carrier_id) payload.cellular_carrier_id = String(body.cellular_carrier_id);

        let g;
        try {
          g = await gotsmsFetch('/api/rents', { method: 'POST', body: payload });
        } catch (supplierError) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ request_id: requestId, plan_id, supplier_outcome: 'unknown_after_timeout',
              error: String(supplierError?.message || supplierError).slice(0, 300) })
          }).eq('id', pendingOrder.id);
          return json(res, 503, {
            success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
            message: 'The supplier response was not received. Your wallet debit is being held while we verify the rental. Do not retry yet.'
          });
        }
        if (!g.ok || !g.data?.success || !g.data?.data) {
          const supplierMessage = String(g.data?.message || g.data?.error || '');
          const supplierHttpStatus = Number(g.status || 0);
          const ambiguous = !!g.uncertain || supplierHttpStatus === 0 || supplierHttpStatus >= 500 ||
            [408, 425, 429].includes(supplierHttpStatus) || (!g.data && !supplierMessage);
          if (ambiguous) {
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              notes: JSON.stringify({ request_id: requestId, plan_id, supplier_outcome: 'unconfirmed',
                supplier_http_status: Number(g.status || 0), supplier_message: supplierMessage.slice(0, 300) })
            }).eq('id', pendingOrder.id);
            return json(res, 503, {
              success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
              message: 'The supplier result is not confirmed. Your wallet debit is being held while we verify the rental. Do not retry yet.'
            });
          }
          const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          const outOfStock = /out.?of.?stock|no stock|unavailable|sold.?out|not available|insufficient stock/i.test(supplierMessage);
          if (refund?.ok) {
            await gotsmsDiscardRejectedAttempt({
              userId: auth.userId, orderRowId: pendingOrder.id,
              walletDebitId: debit.wallet_debit_id
            });
          } else {
            await supabase.from('number_orders').update({
              status: 'refund_pending', refunded: false,
              notes: JSON.stringify({ request_id: requestId, supplier_outcome: 'rejected',
                supplier_message: supplierMessage.slice(0, 300), refund_reconciliation_required: true })
            }).eq('id', pendingOrder.id);
            await supabase.from('transactions').update({
              status: 'pending', subtitle: 'Rental rejected — wallet refund pending'
            }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
              .eq('external_reference', String(debit.wallet_debit_id));
          }
          return json(res, refund?.ok ? (outOfStock ? 409 : (g.status || 400)) : 503, {
            success: false, refunded: !!refund?.ok, reconciliation_required: !refund?.ok,
            message: refund?.ok
              ? (outOfStock ? 'This rental plan is out of stock. Your wallet has been refunded.' : (gotsmsSafeMsg(supplierMessage) || 'Rental failed. Your wallet has been refunded.'))
              : 'The supplier rejected the rental, but wallet restoration is pending. Do not retry yet.'
          });
        }

        const rent = g.data.data;
        if (!rent.id || !rent.phone) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ request_id: requestId, plan_id, supplier_outcome: 'accepted_response_incomplete',
              supplier_fields: Object.keys(rent || {}).slice(0, 20) })
          }).eq('id', pendingOrder.id);
          return json(res, 503, {
            success: false, reconciliation_required: true, refunded: false,
            message: 'GotSMS may have created the rental, but its response was incomplete. Your wallet debit is being held. Do not retry yet.'
          });
        }

        const orderId = `GS-${String(rent.id).slice(0, 8)}-${Date.now().toString(36)}`;
        const displayBits = [rent.service?.name || plan?.service?.name || 'USA rental',
          rent.plan?.duration_translation || plan?.duration_translation,
          rent.cellular_carrier?.name || rent.carrier?.name || body.carrier_name || null,
          body.area_code || rent.area_code || null].filter(Boolean);
        const finalOrder = {
          order_id: orderId, idempotency_key: 'gotsms-' + String(rent.id),
          service_name: displayBits.join(' · '), service_id: String(rent.service?.id || plan?.service?.id || service_id || 'gotsms'),
          phone_number: rent.phone, price, supplier_price: supplierUsd, status: rent.status || 'active',
          code: rent.active_till ? String(rent.active_till) : null,
          notes: JSON.stringify({ request_id: requestId, plan_id, plan_duration_minutes: Number(plan?.duration_in_minutes) || (gotsmsDurationKey(plan) === '15_minute' ? 15 : null), plan_duration_key: gotsmsDurationKey(plan), duration_translation: plan?.duration_translation || null, linked_rent_ids: [String(rent.id)], multi: false, services: [], inbox: [], wh_ids: [] })
        };
        let orderUpdate = await supabase.from('number_orders').update(finalOrder).eq('id', pendingOrder.id).select('id');
        if (orderUpdate.error || !orderUpdate.data?.length) {
          await new Promise(resolve => setTimeout(resolve, 350));
          orderUpdate = await supabase.from('number_orders').update(finalOrder).eq('id', pendingOrder.id).select('id');
        }
        if (orderUpdate.error || !orderUpdate.data?.length) {
          return json(res, 200, {
            success: true, reconciliation_required: true,
            message: 'Your number rental was created and your wallet was charged. Order history is being reconciled. Do not purchase again. Reference ' + String(rent.id),
            data: { phone: rent.phone, order_id: orderId, price_ngn: price }
          });
        }
        const { data: txFinalizedRows, error: txFinalizeError } = await supabase.from('transactions').update({
          external_reference: String(rent.id), title: `USA number rental · ${rent.service?.name || 'SMS'}`,
          subtitle: `${rent.phone || ''} · ${rent.plan?.duration_translation || ''}`.trim(),

        }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
          .eq('external_reference', String(debit.wallet_debit_id)).select('id');
        if (txFinalizeError || !txFinalizedRows?.length) {
          return json(res, 200, { success: true, reconciliation_required: true,
            message: 'GotSMS created your rental and your wallet was charged. Transaction history is being reconciled. Do not purchase again.',
            data: { phone: rent.phone, order_id: orderId, price_ngn: price }
          });
        }
        const transactionSaved = true;
        const { data: fresh } = await supabase.from('profiles').select('balance,balance_usd').eq('id', auth.userId).single();
        // Optional auto-renew (GotSMS: POST renewal/toggle flips state; default is off)
        let autoRenew = false;
        const wantRenew = body.auto_renew === true || body.auto_renew === 1 || body.auto_renew === '1' || body.auto_renew === 'true';
        if (wantRenew && rent && rent.id) {
          try {
            // Toggle once (off → on)
            const tg = await gotsmsFetch(
              `/api/rents/${encodeURIComponent(rent.id)}/renewal/toggle`,
              { method: 'POST' }
            );
            autoRenew = !!(tg.ok && tg.data && (tg.data.success !== false) && (
              (tg.data.data && tg.data.data.is_included_for_next_renewal === true) ||
              /enabled/i.test(String(tg.data.message || ''))
            ));
            // Trust one successful documented toggle response. Never issue
            // a second flip based on an unsupported detail read.
            autoRenew = !!(tg.ok && tg.data && tg.data.success !== false);
          } catch (e) {
            console.error('[gotsms] auto_renew', e.message || e);
          }
        }

        return json(res, 201, {
          success: true,
          message: gotsmsSafeMsg(g.data.message, 'Number rented successfully'),
          data: {
            ...gotsmsPublicRent(rent),
            order_id: orderId,
            transaction_recorded: transactionSaved,
            price_ngn: price,
            auto_renew: autoRenew,
            new_balance: Number(fresh?.balance ?? debit.new_balance),
            new_balance_usd: Number(fresh?.balance_usd ?? debit.new_balance_usd),
            wallet_debit_id: debit.wallet_debit_id
          }
        });
        await notifyUserPush(
          auth.userId,
          'USA number rented',
          'Your number is active. Open Number History to check inbox.',
          '/sms-history.html',
          'sms_rent'
        );
      }


      // Multi-pack: exactly 2 services, 1 hour or 1 day only. Locked after purchase (no add-service / switch-plan).
      if (method === 'POST' && ga === 'gotsms_rent_multi') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        let serviceIds = Array.isArray(body.service_ids) ? body.service_ids : [];
        serviceIds = [...new Set(serviceIds.map((x) => String(x || '').trim()).filter(Boolean))];
        if (serviceIds.length !== GOTSMS_MULTI_MAX_SERVICES) {
          return json(res, 400, { success: false, message: 'Multi-service packs require exactly 2 different services.' });
        }
        const plan_id = String(body.plan_id || '').trim();
        if (!plan_id) return json(res, 400, { success: false, message: 'Select a 1 hour or 1 day plan.' });
        const requestId = String(body.request_id || '').trim().slice(0, 120);
        if (!requestId) return json(res, 400, { success: false, message: 'Missing purchase request reference. Refresh and try again.' });
        const requestKey = 'gotsms-multi-' + requestId;
        const pendingRef = 'PENDING-GOTSMS-MULTI-' + requestId;
        const { data: priorMulti } = await supabase.from('number_orders')
          .select('order_id, phone_number, service_name, price, status, refunded, notes')
          .eq('source', 'gotsms').eq('user_id', auth.userId).ilike('notes', '%' + requestId + '%').maybeSingle();
        if (priorMulti) {
          if (priorMulti.refunded || String(priorMulti.status || '').toLowerCase() === 'refunded') {
            return json(res, 409, { success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', reconciliation_required: false,
              refunded: true, message: 'The previous multi-pack attempt was refunded. You can start a new purchase.' });
          }
          if (priorMulti.order_id && !String(priorMulti.order_id).startsWith('PENDING-') &&
              !['cancelled', 'canceled', 'expired'].includes(String(priorMulti.status || '').toLowerCase())) {
            return json(res, 200, { success: true, replayed: true, data: {
              id: priorMulti.order_id, rent_id: priorMulti.order_id, phone: priorMulti.phone_number,
              number: priorMulti.phone_number, service_name: priorMulti.service_name,
              price_ngn: Number(priorMulti.price || 0), status: priorMulti.status
            }});
          }
          return json(res, 409, { success: false, reconciliation_required: true,
            message: 'This multi-pack request is already recorded and is being checked. Do not submit another purchase. Reference ' + requestId });
        }

        let plan = null;
        // The API documents only the paginated plans collection, not a plan-detail route.
        for (const sid of serviceIds) {
          for (let page = 1; page <= 10 && !plan; page++) {
            const qs = new URLSearchParams({ service_id: sid, per_page: '100', page: String(page), include_unavailable: 'true' });
            const pg = await gotsmsFetch('/api/rents/plans?' + qs.toString());
            if (!pg.ok) break;
            const rows = gotsmsListPayload(pg.data);
            const hit = rows.find((p) => String(p.id) === plan_id);
            if (hit) { plan = hit; break; }
            const meta = gotsmsMetaPayload(pg.data);
            const lastPage = Number(meta.last_page || meta.lastPage || meta.total_pages || 0);
            if (lastPage > 0 && page >= lastPage) break;
            if (!rows.length) break;
          }
          if (plan) break;
        }
        if (!plan) return json(res, 400, { success: false, message: 'Plan not found. Refresh and try again.' });
        if (typeof gotsmsPlanUnavailable === 'function' && gotsmsPlanUnavailable(plan)) {
          return json(res, 409, { success: false, message: 'This duration is sold out right now.', data: { out_of_stock: true } });
        }

        let durKey = gotsmsDurationKey(plan);
        // Minutes fallback: 60 → 1 hour, 1440 → 1 day
        if (!GOTSMS_MULTI_PACK_USD[durKey] && plan) {
          const mins = Number(plan.duration_in_minutes || 0);
          if (mins === 60) durKey = '1_hour';
          else if (mins === 1440) durKey = '1_day';
        }
        const packUsd = GOTSMS_MULTI_PACK_USD[durKey];
        if (packUsd == null) {
          return json(res, 400, { success: false, message: 'Multi-service is only available for 1 hour or 1 day durations.' });
        }

        const basePack = gotsmsSellPriceNgn(packUsd);
        const areaCode = body.area_code ? String(body.area_code).replace(/\D/g, '').slice(0, 6) : '';
        const carrierId = body.cellular_carrier_id ? String(body.cellular_carrier_id) : '';
        const addons = gotsmsAddonsNgn({ area_code: areaCode, cellular_carrier_id: carrierId });
        let price = basePack + addons;

        if (body.quoted_price_ngn != null) {
          const q = Number(body.quoted_price_ngn);
          // Allow slightly wider drift; still reject large mismatches
          if (Number.isFinite(q) && Math.abs(q - price) > 150) {
            return json(res, 409, {
              success: false,
              message: 'Price updated. Refresh and try again.',
              data: { price_ngn: price, base_ngn: basePack, addons_ngn: addons }
            });
          }
          // Prefer client total when within tolerance so UI and debit match what user saw
          if (Number.isFinite(q) && q > 0 && Math.abs(q - price) <= 150) price = Math.round(q);
        }
        if (!(price > 0)) return json(res, 400, { success: false, message: 'Invalid multi-pack price.' });

        const debit = await debitWalletStrict(auth.userId, price, 'gotsms_rent_multi');
        if (!debit.ok) {
          return json(res, 402, insufficientWalletPayload(debit, price));
        }

        const pendingOrderRow = {
          source: 'gotsms', user_id: auth.userId, customer_id: debit.customer_id || null,
          order_id: pendingRef, idempotency_key: requestKey, country_id: 12, country_name: 'United States',
          service_id: serviceIds.join(','), service_name: 'USA multi-pack · processing',
          phone_number: null, price, wallet_debit_id: debit.wallet_debit_id, supplier_price: packUsd,
          currency: 'NGN', status: 'processing', refunded: false,
          notes: JSON.stringify({ request_id: requestId, plan_id, service_ids: serviceIds, multi: true, supplier_outcome: 'pending' })
        };
        const { data: pendingOrder, error: pendingOrderError } = await supabase.from('number_orders')
          .insert(pendingOrderRow).select('id').single();
        if (pendingOrderError || !pendingOrder) {
          const rf = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          return json(res, rf?.ok ? 500 : 503, {
            success: false, refunded: !!rf?.ok,
            message: rf?.ok ? 'Could not save the purchase record. Your wallet was restored.' : 'Purchase record and wallet refund need support reconciliation. Do not retry.'
          });
        }
        const pendingTx = {
          user_id: auth.userId, customer_id: debit.customer_id || null, type: 'purchase', category: 'MJ SMS',
          title: 'USA multi-pack', subtitle: 'Purchase status checking — do not retry',
          amount: '₦' + price.toLocaleString(), amount_ngn: Number(debit.ngn_debited || 0),
          amount_usd: Number(debit.usd_debited || 0), status: 'pending',
          external_reference: pendingRef, notes: 'gotsms_multi_request:' + requestId
        };
        const { error: pendingTxError } = await supabase.from('transactions').insert(pendingTx);
        if (pendingTxError) {
          console.error('[gotsms_rent_multi] pending transaction insert failed:', pendingTxError.message);
          const rf = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          await supabase.from('number_orders').update({status:rf?.ok?'refunded':'refund_pending',refunded:!!rf?.ok,
            notes:'Supplier request was not sent because the pending transaction could not be recorded.'}).eq('id',pendingOrder.id);
          return json(res,rf?.ok?500:503,{success:false,refunded:!!rf?.ok,reconciliation_required:!rf?.ok,
            message:rf?.ok?'The supplier was not contacted. Your wallet was refunded.':'The supplier was not contacted, but your wallet refund needs reconciliation. Do not retry yet.'});
        }

        const payload = { plan_id };
        if (areaCode) payload.area_code = areaCode;
        if (carrierId) payload.cellular_carrier_id = carrierId;

        const g1 = await gotsmsFetch('/api/rents', { method: 'POST', body: payload });
        if (!g1.ok || !g1.data?.success || !g1.data?.data) {
          const g1Status = Number(g1.status || 0);
          const ambiguous = !!g1.uncertain || g1Status === 0 || g1Status >= 500 || [408,425,429].includes(g1Status);
          if (ambiguous) {
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              notes: JSON.stringify({ request_id: requestId, plan_id, service_ids: serviceIds, multi: true,
                supplier_outcome: 'unconfirmed', supplier_http_status: Number(g1.status || 0),
                supplier_error: String(g1.error || g1.data?.message || '').slice(0, 180) })
            }).eq('id', pendingOrder.id);
            return json(res, 503, {
              success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, refunded: false,
              message: 'The supplier response was not conclusive. Your wallet has not been refunded yet. Do not submit another purchase. Reference ' + requestId
            });
          }
          const rf = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
          if (rf?.ok) {
            await gotsmsDiscardRejectedAttempt({
              userId: auth.userId, orderRowId: pendingOrder.id, externalReference: pendingRef
            });
          } else {
            await supabase.from('number_orders').update({
              status: 'refund_pending', refunded: false,
              notes: JSON.stringify({ request_id: requestId, plan_id, service_ids: serviceIds, multi: true,
                supplier_outcome: 'rejected', refund_reconciliation_required: true })
            }).eq('id', pendingOrder.id);
            await supabase.from('transactions').update({
              status: 'pending', subtitle: 'Supplier rejected purchase; wallet refund pending'
            }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase').eq('external_reference', pendingRef);
          }
          return json(res, rf?.ok ? (g1.status || 400) : 503, {
            success: false, refunded: !!rf?.ok, reconciliation_required: !rf?.ok,
            message: rf?.ok
              ? gotsmsSafeMsg(g1.data?.message, 'Could not rent number for multi-pack. Your wallet was restored.')
              : 'The supplier rejected the request, but your wallet refund is pending. Do not retry yet.'
          });
        }

        const rent = g1.data.data;
        const rentId = rent.id || rent.rent_id;
        const phone = rent.phone || rent.phone_number || '';
        if (!rentId || !phone) {
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            notes: JSON.stringify({ request_id: requestId, plan_id, service_ids: serviceIds, multi: true,
              supplier_outcome: 'accepted_response_incomplete', supplier_fields: Object.keys(rent || {}).slice(0, 20) })
          }).eq('id', pendingOrder.id);
          return json(res, 503, {
            success: false, reconciliation_required: true, refunded: false,
            message: 'The supplier may have created your rental, but its details were incomplete. Your wallet has not been refunded. Do not retry. Reference ' + requestId
          });
        }
        const primaryName = String(rent.service?.name || (body.service_names && body.service_names[0]) || 'Service 1').replace(/\s*·.*$/,'').trim();
        const expiry = rent.active_till || rent.expires_at || null;
        const { error: attachOrderError } = await supabase.from('number_orders').update({
          order_id: String(rentId), idempotency_key: 'gotsms-' + String(rentId), phone_number: phone,
          service_name: primaryName + ' · Multi-pack processing', service_id: String(serviceIds[0] || ''),
          status: 'active', code: expiry,
          notes: JSON.stringify({ request_id: requestId, linked_rent_ids: [String(rentId)], multi: true,
            services: [primaryName], inbox: [], wh_ids: [], attachment_status: 'pending' })
        }).eq('id', pendingOrder.id);
        if (attachOrderError) {
          console.error('[gotsms_rent_multi] accepted supplier rental could not be linked:', attachOrderError.message);
          return json(res, 503, { success: false, reconciliation_required: true, refunded: false,
            message: 'Your supplier rental is active but its purchase record needs reconciliation. Do not retry. Reference ' + rentId });
        }
        await supabase.from('transactions').update({
          external_reference: String(rentId), title: 'USA multi-pack · ' + primaryName,
          subtitle: phone + ' · second service being attached',

        }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase').eq('external_reference', pendingRef);
        const secondId = serviceIds[1];
        let g2 = await gotsmsFetch(`/api/rents/${encodeURIComponent(rentId)}/services`, {
          method: 'POST',
          body: { service_id: secondId }
        });
        if (!g2.ok || !g2.data?.success) {
          // The attach request may have succeeded even if its response was lost.
          // Read the supplier rental before deciding whether to cancel/refund.
          const detail = await gotsmsFetch(`/api/rents/${encodeURIComponent(rentId)}/services`);
          const detailServices = gotsmsListPayload(detail.data);
          const secondAttached = Array.isArray(detailServices) && detailServices.some((x) =>
            String(x?.id ?? x?.service_id ?? x) === String(secondId)
          );
          if (secondAttached) {
            g2 = { ok: true, status: 200, data: { success: true, data: { service: { name: (body.service_names && body.service_names[1]) || 'Service 2' } } } };
          } else {
            const primaryName = String(rent.service?.name || (body.service_names && body.service_names[0]) || 'Service 1').replace(/\s*·.*$/,'').trim();
            const primaryOrderName = detail.ok && Array.isArray(detailServices)
              ? primaryName + ' · Multi-pack attachment failed'
              : primaryName + ' · Multi-pack verification pending';
            try {
              await supabase.from('number_orders').update({
                service_name: primaryOrderName, service_id: String(serviceIds[0] || ''),
                status: 'active', code: rent.active_till || rent.expires_at || null,
                notes: JSON.stringify({
                  request_id: requestId, linked_rent_ids: [String(rentId)], multi: true,
                  services: [primaryName], inbox: [], wh_ids: [],
                  multi_pack_review: {
                    second_service_id: String(secondId),
                    attachment_status: detail.ok && Array.isArray(detailServices) ? 'not_attached' : 'unverified',
                    supplier_refund_status: 'not_confirmed',
                    updated_at: new Date().toISOString()
                  }
                })
              }).eq('id', pendingOrder.id);
              await supabase.from('transactions').update({
                title: 'USA multi-pack · ' + primaryName,
                subtitle: phone || 'Second service attachment under review',

              }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
                .eq('external_reference', String(rentId));
            } catch (saveErr) {
              console.error('[gotsms_rent_multi] partial rental persistence failed:', saveErr?.message || saveErr);
            }

            if (detail.ok && Array.isArray(detailServices)) {
              // Supplier confirms the second service is absent. Cancel/refund supplier first.
              const supplierRefund = await gotsmsFetch(`/api/rents/${encodeURIComponent(rentId)}/refund`, { method: 'POST', body: {} });
              if (supplierRefund.ok && supplierRefund.data?.success) {
                const walletRefund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
                if (walletRefund.ok) {
                  await supabase.from('number_orders').update({ status: 'refunded', refunded: true })
                    .eq('user_id', auth.userId).eq('idempotency_key', 'gotsms-' + rentId);
                  await supabase.from('transactions').update({
                    status: 'refunded', subtitle: 'Multi-pack incomplete — supplier rental refunded'
                  }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
                    .eq('external_reference', String(rentId));
                  return json(res, 409, {
                    success: false, refunded: true,
                    message: 'The second service could not be attached. The supplier rental was refunded and your wallet was restored. Please try again.'
                  });
                }
                await supabase.from('number_orders').update({
                  status: 'refund_pending', refunded: false
                }).eq('user_id', auth.userId).eq('idempotency_key', 'gotsms-' + rentId);
                return json(res, 503, {
                  success: false, refunded: false, reconciliation_required: true,
                  message: 'The supplier cancelled the rental, but your wallet refund is still being reconciled. Do not purchase again yet.'
                });
              }
            }

            // No confirmed supplier refund: keep the rental and the debit. Never
            // credit the customer while GotSMS may still be charging MJ HUB.
            return json(res, 207, {
              success: true, partial: true, reconciliation_required: true,
              message: detail.ok
                ? 'The first service is active. The second service could not be attached, and the supplier refund was not confirmed. Your payment remains in place while we review it.'
                : 'The first service is active. We could not verify the second service attachment or supplier refund. Your purchase is being reviewed. Do not purchase again.',
              data: { id: rentId, rent_id: rentId, number: phone, phone, services: [primaryName],
                price_ngn: price, status: 'active', partial: true, wallet_debit_id: debit.wallet_debit_id }
            });
          }
        }

        const name1 = String(rent.service?.name || (body.service_names && body.service_names[0]) || 'Service 1').replace(/\s*·.*$/,'').trim();
        const name2 = String(
          (g2.data?.data && g2.data.data.service && g2.data.data.service.name) ||
          (body.service_names && body.service_names[1]) ||
          'Service 2'
        ).replace(/\s*·.*$/,'').trim();
        const durLabel = plan.duration_translation || String(durKey).replace('_', ' ');
        const combinedName = name1 + ' + ' + name2;
        const planLabel = 'Multi-pack · ' + durLabel;
        const secondaryRentId = (g2.data && g2.data.data && (g2.data.data.id || g2.data.data.rent_id)) || null;
        const linkedIds = [String(rentId)];
        if (secondaryRentId && String(secondaryRentId) !== String(rentId)) linkedIds.push(String(secondaryRentId));

        try {
          const { error: primaryFinalizeError } = await supabase.from('number_orders').update({
            service_name: combinedName + ' · ' + planLabel,
            service_id: serviceIds.join(','),
            status: 'active',
            code: rent.active_till || rent.expires_at || null,
            notes: JSON.stringify({
              request_id: requestId, linked_rent_ids: linkedIds, multi: true,
              services: [name1, name2], inbox: [], wh_ids: [],
              multi_pack_review: { attachment_status: 'confirmed', supplier_refund_status: 'not_needed' }
            })
          }).eq('id', pendingOrder.id);
          if (primaryFinalizeError) throw new Error(primaryFinalizeError.message);
          await supabase.from('transactions').update({
            title: 'USA multi-pack · ' + combinedName,
            subtitle: phone || planLabel,

          }).eq('user_id', auth.userId).eq('category', 'MJ SMS').eq('type', 'purchase')
            .eq('external_reference', String(rentId));
          if (secondaryRentId && String(secondaryRentId) !== String(rentId)) {
            try {
              await gotsmsSaveOrder({
                userId: auth.userId,
                customerId: debit.customer_id,
                rentId: secondaryRentId,
                phone,
                serviceName: name2 + ' · Multi-pack link',
                serviceId: String(serviceIds[1] || ''),
                priceNgn: 0,
                supplierUsd: 0,
                status: 'active',
                activeTill: rent.active_till || rent.expires_at || null,
                planLabel: 'Linked',
                carrierName: null,
                areaCode: null
              });
              await supabase.from('number_orders').update({
                notes: gotsmsSerializeNotes({
                  linked_rent_ids: linkedIds,
                  multi: true,
                  services: [name1, name2],
                  inbox: [],
                  wh_ids: []
                })
              }).eq('user_id', auth.userId).eq('idempotency_key', 'gotsms-' + secondaryRentId);
            } catch (se) { console.warn('[gotsms_rent_multi] secondary save', se.message || se); }
          }
        } catch (e) {
          console.warn('[gotsms_rent_multi] save order', e.message || e);
        }
        try {
          await gotsmsRecordPurchaseTx({
            userId: auth.userId,
            customerId: debit.customer_id,
            rent,
            priceNgn: price,
            orderId: rentId,
            title: 'USA multi-pack · ' + combinedName,
            subtitle: phone || planLabel,
            walletDebitId: debit.wallet_debit_id
          });
        } catch (_) {}

        await notifyUserPush(
          auth.userId,
          'USA multi-service number ready',
          combinedName + ' on one number. Open inbox for codes.',
          '/sms-history.html',
          'sms_rent'
        );

        return json(res, 201, {
          success: true,
          message: 'Multi-service number ready',
          data: Object.assign({}, (typeof gotsmsPublicRent === 'function' ? gotsmsPublicRent(rent) : rent), {
            id: rentId,
            rent_id: rentId,
            phone,
            multi: true,
            services: [name1, name2],
            price_ngn: price,
            supplier_usd: packUsd,
            new_balance: debit.new_balance,
            new_balance_usd: debit.new_balance_usd,
            wallet_debit_id: debit.wallet_debit_id
          })
        });
      }

      if (method === 'POST' && ga === 'gotsms_rent_bulk') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const plan_id = String(body.plan_id || '').trim();
        let quantity = Math.floor(Number(body.quantity || 1));
        if (!plan_id) return json(res, 400, { success: false, message: 'Select a rental plan' });
        if (!(quantity >= 1 && quantity <= 25)) return json(res, 400, { success: false, message: 'Quantity must be between 1 and 25' });

        const service_id = String(body.service_id || '').trim();
        const planLookup = await gotsmsFindPlanById(plan_id, service_id);
        if (!planLookup.ok) {
          return json(res, planLookup.status || 503, {
            success: false, code: 'PLAN_LOOKUP_UNAVAILABLE',
            message: 'Could not verify this rental plan with GotSMS. No wallet charge was made. Please retry shortly.'
          });
        }
        const plan = planLookup.plan;
        if (!plan || gotsmsPlanUnavailable(plan)) {
          return json(res, 409, { success: false, message: 'This rental plan is currently out of stock. Your wallet has not been charged.' });
        }
        const unitUsd = Number(plan?.price || 0);
        if (!(unitUsd > 0)) return json(res, 400, { success: false, message: 'Plan unavailable or out of stock. Pick the service again.' });
        let unitNgn = gotsmsFixedDurationPriceNgn(plan) != null
          ? gotsmsFixedDurationPriceNgn(plan)
          : gotsmsSellPriceNgn(unitUsd);
        try {
          const { data: dbPlan } = await supabase
            .from('number_services')
            .select('price, price_source, is_available')
            .eq('source', 'gotsms')
            .eq('service_id', plan_id)
            .maybeSingle();
          if (dbPlan && dbPlan.is_available === false) {
            return json(res, 400, { success: false, message: 'This plan is not available' });
          }
          if (dbPlan && dbPlan.price_source === 'admin' && Number(dbPlan.price) > 0 && gotsmsDurationKey(plan) !== '15_minute') {
            unitNgn = Number(dbPlan.price);
          }
        } catch (_) {}
        const areaCode = body.area_code ? String(body.area_code).replace(/\D/g, '').slice(0, 6) : '';
        const carrierId = body.cellular_carrier_id ? String(body.cellular_carrier_id) : '';
        unitNgn = unitNgn + gotsmsAddonsNgn({ area_code: areaCode, cellular_carrier_id: carrierId });
        const totalNgn = unitNgn * quantity;
        if (!(unitNgn > 0) || !(totalNgn > 0)) {
          return json(res, 400, { success: false, message: 'Invalid rental price. Refresh and try again.' });
        }

        const requestId = String(body.request_id || '').trim();
        if (!requestId || requestId.length > 160) {
          return json(res, 400, { success: false, message: 'Refresh the page and submit the rental request again.' });
        }
        const requestNote = 'gotsms_bulk_request:' + requestId;
        const { data: priorBulk, error: priorBulkError } = await supabase.from('number_orders')
          .select('order_id, phone_number, service_name, price, status, refunded, notes, code')
          .eq('source', 'gotsms').eq('user_id', auth.userId).ilike('notes', '%' + requestNote + '%');
        if (priorBulkError) {
          return json(res, 503, { success: false, reconciliation_required: true, message: 'Could not verify this purchase request. Do not submit it again yet.' });
        }
        if (priorBulk?.length) {
          const pending = priorBulk.some(row => ['processing','reconciliation_required','refund_pending'].includes(String(row.status || '').toLowerCase()));
          const refunded = priorBulk.every(row => row.refunded || String(row.status || '').toLowerCase() === 'refunded');
          if (pending) return json(res, 409, { success: false, code: 'SUPPLIER_RESULT_UNCONFIRMED', reconciliation_required: true, message: 'This bulk rental is already being checked. Do not submit another purchase.' });
          if (refunded) return json(res, 409, { success: false, code: 'PREVIOUS_ATTEMPT_REFUNDED', message: 'The previous bulk rental was refunded. Start a new request.' });
          return json(res, 200, { success: true, replayed: true, data: priorBulk.map(row => ({
            order_id: row.order_id, id: row.order_id, phone: row.phone_number, service_name: row.service_name,
            price_ngn: Number(row.price || 0), active_till: row.code, status: row.status
          })) });
        }

        const walletDebits = [];
        for (let index = 0; index < quantity; index += 1) {
          const unitDebit = await debitWalletStrict(auth.userId, unitNgn, 'gotsms_rent_bulk_unit_' + (index + 1));
          if (!unitDebit.ok) {
            let refundFailed = false;
            for (const previous of walletDebits) {
              const refund = await refundWalletDebit(supabase, auth.userId, previous.wallet_debit_id);
              if (!refund?.ok) refundFailed = true;
            }
            if (refundFailed) return json(res, 503, {
              success: false, reconciliation_required: true,
              message: 'A partial wallet debit needs reconciliation. Do not retry.'
            });
            // Previous unit debits have now been refunded. Read the restored
            // balances before calculating the full multi-pack funding shortfall.
            const { data: restoredProfile } = await supabase.from('profiles')
              .select('balance,balance_usd').eq('id', auth.userId).maybeSingle();
            const restoredNgn = Number(restoredProfile?.balance || 0);
            const restoredUsd = Number(restoredProfile?.balance_usd || 0);
            const restoredShortfall = Math.max(0, Math.ceil((totalNgn - (restoredNgn + restoredUsd * WALLET_USD_RATE)) * 100) / 100);
            return json(res, 402, {
              success: false, code: 'INSUFFICIENT_WALLET',
              message: unitDebit.message || 'Insufficient combined wallet balance.',
              required: totalNgn, required_amount: totalNgn, required_ngn: totalNgn,
              balance_ngn: restoredNgn, balance_usd: restoredUsd,
              wallet_rate: WALLET_USD_RATE, shortfall_ngn: restoredShortfall
            });
          }
          walletDebits.push(unitDebit);
        }
        const profile = { id: auth.userId, balance: walletDebits[0]?.balance_before, customer_id: walletDebits[0]?.customer_id || null };
        const pendingRows = walletDebits.map((unitDebit, index) => ({
          source: 'gotsms', user_id: auth.userId, customer_id: profile.customer_id,
          order_id: 'PENDING-GOTSMS-BULK-' + requestId + '-' + (index + 1),
          idempotency_key: 'gotsms-bulk-' + requestId + '-' + (index + 1),
          country_id: 12, country_name: 'United States', service_id: String(plan?.service?.id || service_id || 'gotsms'),
          service_name: String(plan?.service?.name || 'USA rental') + ' · processing',
          phone_number: null, price: unitNgn, wallet_debit_id: unitDebit.wallet_debit_id,
          supplier_price: unitUsd, currency: 'NGN', status: 'processing', refunded: false,
          notes: JSON.stringify({ request_id: requestId, request_key: requestNote, request_kind: 'bulk', unit: index + 1, supplier_outcome: 'pending' })
        }));
        const { data: pendingOrders, error: pendingOrderError } = await supabase.from('number_orders')
          .insert(pendingRows).select('id');
        if (pendingOrderError || !pendingOrders || pendingOrders.length !== quantity) {
          let refundFailed = false;
          for (const unitDebit of walletDebits) {
            const refund = await refundWalletDebit(supabase, auth.userId, unitDebit.wallet_debit_id);
            if (!refund?.ok) refundFailed = true;
          }
          return json(res, refundFailed ? 503 : 500, {
            success: false, refunded: !refundFailed, reconciliation_required: refundFailed,
            message: refundFailed ? 'Could not save the purchase attempt and wallet restoration needs reconciliation. Do not retry.' : 'Could not save the purchase attempt. Your wallet was restored.'
          });
        }
        const pendingTransactions = walletDebits.map((unitDebit, index) => ({
          user_id: auth.userId, customer_id: profile.customer_id, type: 'purchase', category: 'MJ SMS',
          title: 'USA number rental · ' + (plan?.service?.name || 'SMS'),
          subtitle: 'GotSMS bulk rental status checking — do not retry',
          amount: '₦' + unitNgn.toLocaleString(), amount_ngn: Number(unitDebit.ngn_debited || 0),
          amount_usd: Number(unitDebit.usd_debited || 0), external_reference: String(unitDebit.wallet_debit_id),
          status: 'pending', notes: requestNote + ':unit:' + (index + 1)
        }));
        const { error: pendingTxError } = await supabase.from('transactions').insert(pendingTransactions);
        if (pendingTxError) {
          let refundFailed = false;
          for (const unitDebit of walletDebits) {
            const refund = await refundWalletDebit(supabase, auth.userId, unitDebit.wallet_debit_id);
            if (!refund?.ok) refundFailed = true;
          }
          if (refundFailed) {
            await supabase.from('number_orders').update({ status: 'reconciliation_required', refunded: false })
              .in('id', pendingOrders.map(row => row.id));
          } else {
            for (let i = 0; i < pendingOrders.length; i += 1) {
              await gotsmsDiscardRejectedAttempt({
                userId: auth.userId, orderRowId: pendingOrders[i].id,
                walletDebitId: walletDebits[i].wallet_debit_id
              });
            }
          }
          return json(res, refundFailed ? 503 : 500, {
            success: false, refunded: !refundFailed, reconciliation_required: refundFailed,
            message: refundFailed ? 'Purchase ledger and wallet restoration need reconciliation. Do not retry.' : 'Could not save the purchase transaction. Your wallet was restored.'
          });
        }

        const payload = { plan_id, quantity };
        if (body.area_code) payload.area_code = String(body.area_code).replace(/\\D/g, '').slice(0, 6);
        if (body.cellular_carrier_id) payload.cellular_carrier_id = String(body.cellular_carrier_id);

        let g;
        try {
          g = await gotsmsFetch('/api/rents/bulk', { method: 'POST', body: payload });
        } catch (supplierError) {
          await supabase.from('number_orders').update({ status: 'reconciliation_required' }).in('id', pendingOrders.map(row => row.id));
          console.error('[gotsms_rent_bulk] supplier outcome unknown', supplierError?.message || supplierError);
          return json(res, 202, { success: false, reconciliation_required: true, request_id: requestId,
            message: 'The supplier response is not confirmed yet. Your payment is held safely while we check the rental. Do not submit another purchase.' });
        }
        const rentedList = Array.isArray(g.data?.data) ? g.data.data : [];
        const rented = rentedList.length;
        if (!g.ok && rented < 1) {
          const status = Number(g.status || 0);
          const definitiveRejection = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
          if (!definitiveRejection) {
            await supabase.from('number_orders').update({ status: 'reconciliation_required' }).in('id', pendingOrders.map(row => row.id));
            return json(res, 202, { success: false, reconciliation_required: true, request_id: requestId,
              message: 'The supplier outcome is not confirmed. Your payment is held while we verify it. Do not retry.' });
          }
          let refundFailed = false;
          for (const unitDebit of walletDebits) {
            const refund = await refundWalletDebit(supabase, auth.userId, unitDebit.wallet_debit_id);
            if (!refund?.ok) refundFailed = true;
          }
          if (refundFailed) {
            await supabase.from('number_orders').update({ status: 'reconciliation_required', refunded: false })
              .in('id', pendingOrders.map(row => row.id));
            await supabase.from('transactions').update({
              status: 'pending', subtitle: 'Supplier rejected bulk rental — wallet refund requires reconciliation'
            }).like('notes', requestNote + '%');
          } else {
            for (let i = 0; i < pendingOrders.length; i += 1) {
              await gotsmsDiscardRejectedAttempt({
                userId: auth.userId, orderRowId: pendingOrders[i].id,
                walletDebitId: walletDebits[i].wallet_debit_id
              });
            }
          }
          return json(res, refundFailed ? 503 : (g.status || 400), {
            success: false, refunded: !refundFailed, reconciliation_required: refundFailed,
            message: refundFailed ? 'The supplier rejected the request, but wallet restoration needs reconciliation.' : gotsmsSafeMsg(g.data?.message, 'No numbers available')
          });
        }
        if (rented < 1) {
          await supabase.from('number_orders').update({ status: 'reconciliation_required' }).in('id', pendingOrders.map(row => row.id));
          return json(res, 202, { success: false, reconciliation_required: true, request_id: requestId,
            message: 'The supplier response could not be verified. Your payment is held while we check the rental. Do not retry.' });
        }
        if (rented < quantity) {
          for (let i = rented; i < quantity; i += 1) {
            const unitDebit = walletDebits[i];
            const refund = await refundWalletDebit(supabase, auth.userId, unitDebit.wallet_debit_id);
            if (!refund?.ok) {
              await supabase.from('number_orders').update({ status: 'reconciliation_required', refunded: false })
                .in('id', pendingOrders.map(row => row.id));
              return json(res, 202, { success: false, reconciliation_required: true, request_id: requestId,
                message: 'Some rentals were created, but the unused-unit refund needs reconciliation. Do not retry.' });
            }
            await gotsmsDiscardRejectedAttempt({
              userId: auth.userId, orderRowId: pendingOrders[i].id,
              walletDebitId: unitDebit.wallet_debit_id
            });
          }
        }
        const charged = unitNgn * rented;
        const out = [];
        for (let rentIndex = 0; rentIndex < rentedList.length; rentIndex += 1) {
          const rent = rentedList[rentIndex];
          const unitDebit = walletDebits[rentIndex];
          const pendingOrderId = pendingOrders[rentIndex].id;
          const orderId = 'GS-' + String(rent.id || '').slice(0, 8) + '-' + Date.now().toString(36);
          const displayName = [rent.service?.name || plan?.service?.name || 'USA rental', plan?.duration_translation,
            body.carrier_name || null, body.area_code ? 'Area ' + String(body.area_code).replace(/\\D/g, '').slice(0, 6) : null].filter(Boolean).join(' · ');
          const { error: finalizeOrderError } = await supabase.from('number_orders').update({
            order_id: orderId, idempotency_key: 'gotsms-' + rent.id, service_name: displayName,
            service_id: String(rent.service?.id || plan?.service?.id || service_id || 'gotsms'),
            phone_number: rent.phone || null, status: rent.status || 'active',
            code: rent.active_till ? String(rent.active_till) : null,
            notes: JSON.stringify({ request_id: requestId, request_key: requestNote, request_kind: 'bulk', supplier_rent_id: rent.id })
          }).eq('id', pendingOrderId);
          if (finalizeOrderError) {
            await supabase.from('number_orders').update({ status: 'reconciliation_required' }).in('id', pendingOrders.map(row => row.id));
            return json(res, 202, { success: false, reconciliation_required: true, request_id: requestId,
              message: 'The supplier created a rental, but saving its details needs reconciliation. Do not retry.' });
          }
          await supabase.from('transactions').update({
            status: 'completed', title: 'USA number rental · ' + (rent.service?.name || plan?.service?.name || 'SMS'),
            subtitle: String(rent.phone || '') + ' · ' + String(plan?.duration_translation || '')
          }).eq('user_id', auth.userId).eq('external_reference', String(unitDebit.wallet_debit_id))
            .like('notes', requestNote + '%');
          out.push({ ...gotsmsPublicRent(rent), order_id: orderId, price_ngn: unitNgn });
        }
        if (rented < quantity) {
          const unusedIds = pendingOrders.slice(rented).map(row => row.id);
          await supabase.from('number_orders').update({ status: 'refunded', refunded: true }).in('id', unusedIds);
          for (const unusedDebit of walletDebits.slice(rented)) {
            await supabase.from('transactions').update({ status: 'failed', subtitle: 'Unused bulk rental unit refunded' })
              .eq('user_id', auth.userId)
              .eq('external_reference', String(unusedDebit.wallet_debit_id))
              .like('notes', requestNote + '%');
          }
        }
        // Enable auto-renew on each rented number if requested
        const wantRenewBulk = body.auto_renew === true || body.auto_renew === 1 || body.auto_renew === '1' || body.auto_renew === 'true';
        if (wantRenewBulk && out.length) {
          for (const item of out) {
            const rid = item && item.id;
            if (!rid) continue;
            try {
              const tg = await gotsmsFetch(`/api/rents/${encodeURIComponent(rid)}/renewal/toggle`, { method: 'POST' });
              const on = !!(tg.data?.data?.is_included_for_next_renewal === true || /enabled/i.test(String(tg.data?.message || '')));
              item.auto_renew = on;
            } catch (_) {
              item.auto_renew = false;
            }
          }
        }
        return json(res, 201, {
          success: true,
          message: gotsmsSafeMsg(g.data?.message, `Rented ${rented} of ${quantity}`),
          data: out,
          meta: { requested: quantity, rented, charged_ngn: charged }
        });
      }

      if (method === 'GET' && ga === 'gotsms_rents') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const status = url.searchParams.get('status');
        const requestedRentId = String(url.searchParams.get('rent_id') || '').trim();
        const includeTransitions = url.searchParams.get('include_transitions') === '1';
        const { data: mine, error: mineError } = await supabase.from('number_orders')
          .select('idempotency_key, notes, code, status, service_name, phone_number, price, created_at, refunded')
          .eq('user_id', auth.userId).eq('source', 'gotsms').limit(1000);
        if (mineError) return json(res, 503, { success: false, message: 'Could not verify your rental ownership. Please retry shortly.' });
        const mineRentIds = new Set();
        for (const row of mine || []) {
          const key = String(row.idempotency_key || '');
          if (key.startsWith('gotsms-')) mineRentIds.add(key.slice(7));
          const meta = gotsmsNotesMeta(row.notes);
          for (const linkedId of meta.linked_rent_ids || []) mineRentIds.add(String(linkedId));
        }
        if (requestedRentId && !mineRentIds.has(requestedRentId)) {
          return json(res, 404, { success: false, message: 'Rental not found.' });
        }
        if (!mineRentIds.size) return json(res, 200, { success: true, data: [], count: 0 });
        const targetIds = requestedRentId ? [requestedRentId] : Array.from(mineRentIds);
        const index = await gotsmsLoadRentIndex(targetIds);
        if (!index.ok) return json(res, index.status || 503, { success: false, message: 'Could not verify all of your rentals with GotSMS. Please retry shortly.' });
        let filtered = index.rows.filter((r) => mineRentIds.has(String(r.id ?? r.rent_id ?? '')));
        if (requestedRentId) filtered = filtered.filter((r) => String(r.id ?? r.rent_id ?? '') === requestedRentId);
        // SMS receipt can change a provider's status to completed while the timed number remains live.
        if (status) {
          const wanted = String(status).toLowerCase();
          filtered = filtered.filter((r) => {
            const liveStatus = String(r.status || '').toLowerCase();
            const rid = String(r.id ?? r.rent_id ?? '');
            const saved = (mine || []).find((row) => String(row.idempotency_key || '') === `gotsms-${rid}`);
            const till = r.active_till || r.expires_at || r.online_till || (saved && saved.code) || null;
            const tillMs = till ? Date.parse(String(till)) : 0;
            if (wanted === 'active') return ['active','pending','waiting','waiting_for_code'].includes(liveStatus) ||
              (['completed','complete','success','finished','expired','ended'].includes(liveStatus) && tillMs > Date.now());
            if (wanted === 'finished') return ['finished','expired','ended'].includes(liveStatus) ||
              (['completed','complete','success'].includes(liveStatus) && (!tillMs || tillMs <= Date.now()));
            return liveStatus === wanted;
          });
        }
        // Restore saved expiry where provider omits active_till. number_orders.code stores expiry.
        for (const r of filtered) {
          const rid = String(r.id ?? r.rent_id ?? '');
          const saved = (mine || []).find((row) => String(row.idempotency_key || '') === `gotsms-${rid}`);
          const savedExpiry = saved && saved.code && !isNaN(Date.parse(String(saved.code))) ? String(saved.code) : null;
          if (!r.active_till && savedExpiry) r.active_till = savedExpiry;
          const tillMs = r.active_till ? Date.parse(String(r.active_till)) : 0;
          if (tillMs > Date.now() && ['completed','complete','success','finished','expired','ended'].includes(String(r.status || '').toLowerCase())) r.status = 'active';
        }
        // Auto-renew: charge same NGN as original rental when period extends; disable if wallet too low
        try {
          for (const r of filtered.slice(0, 30)) {
            await gotsmsSyncAutorenewCharges(auth.userId, r.id, r);
          }
        } catch (e) { console.warn('[gotsms_rents] autorenew sync', e.message || e); }
        // Heal rows wrongly marked refunded/expired by OTP expire sweeps
        // Heal rows wrongly marked refunded/expired by OTP expire sweeps
        if (String(status || '') === 'active' && filtered.length) {
          try {
            const keys = filtered.map((r) => `gotsms-${r.id}`);
            await supabase
              .from('number_orders')
              .update({ status: 'active', refunded: false })
              .eq('user_id', auth.userId)
              .eq('source', 'gotsms')
              // Only repair rows wrongly expired by a sweep. Never touch refunded/cancelled (their timer must stay stopped)
              // and never touch completed (SMS received) rows.
              .in('status', ['expired', 'failed'])
              .in('idempotency_key', keys);
          } catch (e) {
            console.warn('[gotsms_rents] heal', e.message || e);
          }
        }
        // Fetch switch-plan options only when the customer opens the plan-change modal.
        // Detail-page loads should stay fast and avoid up to 30 extra supplier requests.
        if (includeTransitions && String(status || '') === 'active') {
          await Promise.all(filtered.slice(0, 30).map(async (r) => {
            try {
              if (!Array.isArray(r.transition_options) || !r.transition_options.length) {
                r.transition_options = await gotsmsLoadTransitionOptions(r.id, r);
              }
            } catch (_) {}
          }));
        }
        const publicRents = filtered.map(gotsmsPublicRent);
        for (const pr of publicRents) {
          if (pr && Array.isArray(pr.transition_options) && pr.transition_options.length) {
            pr.transition_options = await gotsmsApplyAdminPlanPrices(pr.transition_options);
          }
        }
        return json(res, 200, { success: true, data: publicRents, meta: { count: publicRents.length } });
      }

      if (method === 'POST' && ga === 'gotsms_wake') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        const order = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!order) return json(res, 403, { success: false, message: 'Rental not found' });
        const ids = await gotsmsResolveLinkedRentIds(auth.userId, rent_id, order);
        let anyOk = false;
        let lastMsg = 'GotSMS could not activate this SIM. Please try again shortly.';
        let lastData = null;
        const failures = [];
        for (const id of ids) {
          try {
            // Check the provider's live wake-up state first. The UI can be stale
            // while a SIM is already queued, activating, ready, or in cooldown.
            const statusRes = await gotsmsFetch(`/api/numbers/${encodeURIComponent(id)}/status`, {
              timeoutMs: 8000, maxAttemptsOverride: 1
            });
            const liveStatus = statusRes.data?.data || null;
            if (statusRes.ok && statusRes.data?.success && liveStatus?.can_wake_up === false) {
              const state = String(liveStatus.status || '').toLowerCase();
              const seconds = Math.max(0, Number(liveStatus.wakeup_time_left_seconds) || 0);
              if (['in_queue', 'queued', 'activating', 'waking', 'ready', 'online'].includes(state) || seconds > 0) {
                anyOk = true;
                lastData = liveStatus;
                lastMsg = state === 'ready' || state === 'online'
                  ? 'SIM is already active and ready to receive SMS.'
                  : 'SIM activation is already in progress. Wait until it is ready before requesting the code.';
                continue;
              }
              failures.push({ id, status: state || 'not_available', reason: 'can_wake_up_false' });
              lastMsg = 'Activation is not available for this number right now. Refresh your inbox and try again shortly. If the number remains inactive, contact MJ HUB support.';
              continue;
            }

            const g = await gotsmsFetch(`/api/numbers/${encodeURIComponent(id)}/wake-up`, { method: 'POST' });
            if (g.ok && g.data?.success) {
              anyOk = true;
              lastMsg = gotsmsSafeMsg(g.data?.message, 'SIM activation request sent.');
              lastData = g.data?.data || null;
            } else {
              const providerMessage = gotsmsSafeMsg(g.data?.message || g.data?.error, '');
              if (providerMessage) lastMsg = 'Activation could not be started for this number. Refresh your inbox and try again shortly. If the problem continues, contact MJ HUB support.';
              failures.push({ id, http_status: g.status || null, provider_message: providerMessage || null });
              console.warn('[gotsms_wake] provider rejected activation', {
                rent_suffix: String(id).slice(-6),
                http_status: g.status || null,
                provider_message: providerMessage || 'No provider message'
              });
            }
          } catch (e) {
            failures.push({ id, reason: String(e?.message || e).slice(0, 160) });
            console.warn('[gotsms_wake] activation request error', {
              rent_suffix: String(id).slice(-6),
              reason: String(e?.message || e).slice(0, 160)
            });
          }
        }
        return json(res, anyOk ? 200 : (failures.length ? 409 : 400), {
          success: anyOk,
          message: anyOk ? (ids.length > 1 ? 'Activation status checked for all services on this number.' : lastMsg) : lastMsg,
          data: lastData
        });
      }

      
      if ((method === 'POST' || method === 'GET') && ga === 'gotsms_mark_sms') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        let rent_id = String(url.searchParams.get('rent_id') || '').trim();
        if (!rent_id && method === 'POST') {
          try {
            const b = await readBody(req);
            rent_id = String(b.rent_id || '').trim();
          } catch (_) {}
        }
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        if (!(await gotsmsAssertOwns(auth.userId, rent_id))) return json(res, 403, { success: false, message: 'Rental not found' });
        const key = `gotsms-${rent_id}`;
        const { data: row } = await supabase.from('number_orders').select('id, service_name, status, code').eq('user_id', auth.userId).eq('source', 'gotsms').eq('idempotency_key', key).maybeSingle();
        if (!row) return json(res, 404, { success: false, message: 'Order not found' });
        const name = String(row.service_name || '');
        const patch = {};
        if (!/sms\s*received/i.test(name)) patch.service_name = (name || 'USA rental') + ' · SMS received';
        const expiryMs = row.code ? Date.parse(String(row.code)) : 0;
        const terminal = ['refunded','cancelled','canceled'].includes(String(row.status || '').toLowerCase());
        if (!terminal && Number.isFinite(expiryMs) && expiryMs > Date.now()) patch.status = 'active';
        else if (!terminal && Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs <= Date.now()) patch.status = 'completed';
        // Do not complete the rental or its status transaction on first SMS.
        if (Object.keys(patch).length) await supabase.from('number_orders').update(patch).eq('id', row.id);
        return json(res, 200, { success: true, marked: true });
      }

if (method === 'GET' && ga === 'gotsms_messages') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const rent_id = String(url.searchParams.get('rent_id') || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        const orderMsg = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!orderMsg) return json(res, 403, { success: false, message: 'Rental not found' });
        try { await gotsmsPreExpireCancelSweep({ userId: auth.userId, windowMinutes: 10 }); } catch (_) {}
        const msgIds = await gotsmsResolveLinkedRentIds(auth.userId, rent_id, orderMsg);
        const seen = new Set();
        const msgs = [];
        let g = { ok: true, data: { success: true, data: [] } };
        for (const mid of msgIds) {
          try {
            const gg = await gotsmsFetch(`/api/numbers/${encodeURIComponent(mid)}/messages`);
            g = gg;
            const chunk = Array.isArray(gg.data?.data) ? gg.data.data : [];
            for (const m of chunk) {
              const key = String(m.id || m.message_id || ((m.text || m.body || '') + '|' + (m.created_at || m.date || '')));
              if (seen.has(key)) continue;
              seen.add(key);
              msgs.push(m);
            }
          } catch (_) {}
        }
        if (g.ok && msgs.length > 0) {
          try {
            const key = `gotsms-${rent_id}`;
            const { data: row } = await supabase.from('number_orders').select('id, service_name, phone_number, status, code').eq('user_id', auth.userId).eq('source', 'gotsms').eq('idempotency_key', key).maybeSingle();
            if (row) {
              const name = String(row.service_name || 'USA rental');
              const alreadyMarked = /sms\s*received/i.test(name);
              const patch = {};
              if (!alreadyMarked) patch.service_name = name + ' · SMS received';
              // Always restore a still-live rental, even when the SMS marker was
              // written by an earlier request and the row was incorrectly completed.
              const expiryMs = row.code ? Date.parse(String(row.code)) : 0;
              const terminal = ['refunded','cancelled','canceled'].includes(String(row.status || '').toLowerCase());
              if (!terminal && Number.isFinite(expiryMs) && expiryMs > Date.now()) patch.status = 'active';
              else if (!terminal && Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs <= Date.now()) patch.status = 'completed';
              if (Object.keys(patch).length) await supabase.from('number_orders').update(patch).eq('id', row.id);
              if (!alreadyMarked) {
                const last = msgs[msgs.length - 1] || msgs[0] || {};
                const push = buildSmsCodePush({
                  phone: row.phone_number,
                  body: last.text || last.body || last.message || last.content || '',
                  code: last.code || extractRentOtp(String(last.text || last.body || '')),
                  service: row.service_name
                });
                await notifyUserPush(auth.userId, push.title, push.body, '/sms-history.html', 'sms_code');
              }
            }
          } catch (e) {
            console.warn('[gotsms] mark sms received', e.message || e);
          }
        }
        return json(res, g.ok ? 200 : g.status || 400, { success: !!g.data?.success, data: msgs, message: gotsmsSafeMsg(g.data?.message) });
      }

      if (method === 'GET' && ga === 'gotsms_addable_services') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const rent_id = String(url.searchParams.get('rent_id') || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        if (!(await gotsmsAssertOwns(auth.userId, rent_id))) return json(res, 403, { success: false, message: 'Rental not found' });
        const g = await gotsmsFetch(`/api/rents/${encodeURIComponent(rent_id)}/services`);
        const list = (g.data?.data || []).map((s) => ({
          service_id: s.service_id,
          name: s.name,
          price_usd: Number(s.price || 0),
          price_ngn: gotsmsSellPriceNgn(s.price),
          is_available: s.is_available !== false
        }));
        return json(res, g.ok ? 200 : g.status || 400, { success: !!g.data?.success, data: list, message: gotsmsSafeMsg(g.data?.message) });
      }

      if (method === 'POST' && ga === 'gotsms_add_service') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        const service_id = String(body.service_id || '').trim();
        if (!rent_id || !service_id) return json(res, 400, { success: false, message: 'rent_id and service_id required' });
        const parentOrder = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!parentOrder) return json(res, 403, { success: false, message: 'Rental not found' });
        if (gotsmsIsMultiPackOrder(parentOrder)) {
          return json(res, 400, { success: false, message: 'Add service is not available on multi-service packs.' });
        }
        // Only after the number has received at least one SMS/code
        try {
          // Use the documented per-number inbox endpoint. The global messages
          // collection does not document a rent_id query filter.
          const msgRes = await gotsmsFetch(`/api/numbers/${encodeURIComponent(rent_id)}/messages`);
          if (!msgRes.ok) {
            return json(res, 503, { success: false, message: 'Could not verify SMS history with GotSMS. No charge was made. Please retry shortly.' });
          }
          const msgs = gotsmsListPayload(msgRes.data);
          if (!msgs.length) {
            return json(res, 400, { success: false, message: 'Add service is available after this number has received at least one code.' });
          }
        } catch (_) {
          return json(res, 503, { success: false, message: 'Could not verify SMS history with GotSMS. No charge was made. Please retry shortly.' });
        }
        const listG = await gotsmsFetch(`/api/rents/${encodeURIComponent(rent_id)}/services`);
        const svc = (listG.data?.data || []).find((s) => String(s.service_id) === service_id && s.is_available !== false);
        if (!svc) return json(res, 400, { success: false, message: 'Service not available on this number' });
        const price = gotsmsSellPriceNgn(svc.price || 0);
        if (!(price > 0)) return json(res, 400, { success: false, message: 'Invalid service price' });
        const debitAdd = await debitWalletStrict(auth.userId, price, 'gotsms_add_service');
        if (!debitAdd.ok) return json(res, 402, insufficientWalletPayload(debitAdd, price));
        const g = await gotsmsFetch(`/api/rents/${encodeURIComponent(rent_id)}/services`, { method: 'POST', body: { service_id } });
        if (!g.ok || !g.data?.success) {
          const reconciliationRentId = rent_id + '-add-' + service_id.slice(0, 8) + '-' + Date.now().toString(36);
          const saveReconciliationOrder = async () => {
            try {
              await gotsmsSaveOrder({
                userId: auth.userId, customerId: parentOrder.customer_id,
                rentId: reconciliationRentId, phone: parentOrder.phone_number,
                serviceName: svc.name || 'Added service', serviceId,
                priceNgn: price, supplierUsd: Number(svc.price || 0),
                status: 'reconciliation_required', activeTill: parentOrder.code || null,
                planLabel: 'Add-on verification · Parent ' + rent_id,
                carrierName: null, areaCode: null, walletDebitId: debitAdd.wallet_debit_id
              });
            } catch (saveError) {
              console.error('[gotsms add_service] reconciliation record save failed', saveError?.message || saveError);
            }
          };
          const supplierStatus = Number(g.status || 0);
          const ambiguous = !!g.uncertain || supplierStatus === 0 || supplierStatus >= 500 ||
            [408, 425, 429].includes(supplierStatus);
          if (ambiguous) {
            await saveReconciliationOrder();
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              updated_at: new Date().toISOString()
            }).eq('id', parentOrder.id).eq('user_id', auth.userId);
            console.error('[gotsms add_service] supplier outcome unconfirmed', {
              rent_id, service_id, wallet_debit_id: debitAdd.wallet_debit_id, supplier_status: supplierStatus
            });
            return json(res, 202, {
              success: false, reconciliation_required: true, refunded: false,
              message: 'The supplier response was inconclusive. Your charge is being held while we verify whether the service was added. Do not retry yet.'
            });
          }
          let refundOk = false;
          try {
            const refund = await refundWalletDebit(supabase, auth.userId, debitAdd.wallet_debit_id);
            refundOk = !!refund?.ok;
          } catch (refundError) {
            console.error('[gotsms add_service] refund failed', refundError?.message || refundError);
          }
          if (!refundOk) {
            await saveReconciliationOrder();
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              updated_at: new Date().toISOString()
            }).eq('id', parentOrder.id).eq('user_id', auth.userId);
            return json(res, 503, {
              success: false, reconciliation_required: true, refunded: false,
              message: 'The supplier rejected the add-on, but the wallet refund needs reconciliation. Contact support before retrying.'
            });
          }
          return json(res, g.status || 400, {
            success: false, refunded: true,
            message: gotsmsSafeMsg(g.data?.message, 'Could not add service. Your wallet has been refunded.')
          });
        }
        const newRentId = g.data?.data?.id || null;
        try {
          await gotsmsSaveOrder({
            userId: auth.userId,
            customerId: parentOrder.customer_id,
            rentId: newRentId || (rent_id + '-add-' + service_id.slice(0, 8)),
            phone: parentOrder.phone_number,
            serviceName: svc.name || 'Added service',
            serviceId: service_id,
            priceNgn: price,
            supplierUsd: Number(svc.price || 0),
            status: 'active',
            activeTill: parentOrder.code || null,
            planLabel: 'Add-on',
            carrierName: null,
            areaCode: null,
            walletDebitId: debitAdd.wallet_debit_id
          });
        } catch (e) {
          console.error('[gotsms add_service] supplier accepted but order save failed', e.message || e);
          try {
            await gotsmsSaveOrder({
              userId: auth.userId, customerId: parentOrder.customer_id,
              rentId: newRentId || (rent_id + '-add-' + service_id.slice(0, 8) + '-' + Date.now().toString(36)),
              phone: parentOrder.phone_number, serviceName: svc.name || 'Added service',
              serviceId, priceNgn: price, supplierUsd: Number(svc.price || 0),
              status: 'reconciliation_required', activeTill: parentOrder.code || null,
              planLabel: 'Add-on delivery record recovery · Parent ' + rent_id,
              carrierName: null, areaCode: null, walletDebitId: debitAdd.wallet_debit_id
            });
          } catch (recoveryError) {
            console.error('[gotsms add_service] recovery record failed', recoveryError?.message || recoveryError);
          }
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            updated_at: new Date().toISOString()
          }).eq('id', parentOrder.id).eq('user_id', auth.userId);
          return json(res, 202, {
            success: false, reconciliation_required: true, supplier_completed: true, refunded: false,
            message: 'The supplier accepted the add-on, but its order record needs reconciliation. Do not purchase it again.'
          });
        }
        try {
          await supabase.from('transactions').insert({
            user_id: auth.userId,
            customer_id: parentOrder.customer_id,
            type: 'debit',
            category: 'MJ SMS',
            title: 'USA rental add-on · ' + (svc.name || 'Service'),
            subtitle: String(parentOrder.phone_number || ''),
            amount: '₦' + price.toLocaleString(),
            amount_ngn: debitAdd.ngn_debited,
            amount_usd: debitAdd.usd_debited,
            external_reference: String(debitAdd.wallet_debit_id),
            status: 'completed'
          });
        } catch (_) {}
        await notifyUserPush(auth.userId, 'Service added', 'A new service was added to your rented number.', '/sms-history.html', 'sms_rent');
        return json(res, 201, { success: true, message: gotsmsSafeMsg(g.data.message, 'Service added to this number'), data: { ...(g.data.data || {}), price_ngn: price, service_name: svc.name } });
      }

      
      if (method === 'POST' && ga === 'gotsms_transition') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        const plan_id = String(body.plan_id || '').trim();
        if (!rent_id || !plan_id) return json(res, 400, { success: false, message: 'rent_id and plan_id required' });
        const order = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!order) return json(res, 403, { success: false, message: 'Rental not found' });
        if (gotsmsIsMultiPackOrder(order)) {
          return json(res, 400, { success: false, message: 'Switch plan is not available on multi-service packs.' });
        }
        // Resolve price from live transition_options
        _gotsmsTransCache.delete(String(rent_id));
        const opts = await gotsmsLoadTransitionOptions(rent_id, null);
        const plan = opts.find((o) => String(o.plan_id != null ? o.plan_id : o.id) === plan_id);
        if (!plan) return json(res, 400, { success: false, message: 'That plan switch is not available for this number.' });
        const pricedPlan = (await gotsmsApplyAdminPlanPrices([gotsmsPublicTransitionOption(plan)]))[0] || {};
        if (pricedPlan.is_available === false) return json(res, 400, { success: false, message: 'That plan is not available right now.' });
        const price = Number(pricedPlan.price_ngn) || 0;
        if (!(price > 0)) return json(res, 400, { success: false, message: 'Invalid plan price' });
        const debit = await debitWalletStrict(auth.userId, price, 'gotsms_transition');
        if (!debit.ok) return json(res, 402, insufficientWalletPayload(debit, price));
        const g = await gotsmsFetch('/api/rents/' + encodeURIComponent(rent_id) + '/transition', { method: 'POST', body: { plan_id } });
        if (!g.ok || g.data?.success === false) {
          const reconciliationRentId = rent_id + '-tr-' + plan_id.slice(0, 8) + '-' + Date.now().toString(36);
          const saveReconciliationOrder = async () => {
            try {
              await gotsmsSaveOrder({
                userId: auth.userId, customerId: order.customer_id,
                rentId: reconciliationRentId, phone: order.phone_number,
                serviceName: (order.service_name || 'USA rental').split(' · ')[0],
                serviceId: order.service_id, priceNgn: price,
                supplierUsd: Number(plan.price || 0), status: 'reconciliation_required',
                activeTill: null, planLabel: 'Plan switch verification · ' + (plan.duration_translation || plan_id),
                carrierName: null, areaCode: null, walletDebitId: debit.wallet_debit_id
              });
            } catch (saveError) {
              console.error('[gotsms transition] reconciliation record save failed', saveError?.message || saveError);
            }
          };
          const supplierStatus = Number(g.status || 0);
          const ambiguous = !!g.uncertain || supplierStatus === 0 || supplierStatus >= 500 ||
            [408, 425, 429].includes(supplierStatus);
          if (ambiguous) {
            await saveReconciliationOrder();
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              updated_at: new Date().toISOString()
            }).eq('id', order.id).eq('user_id', auth.userId);
            console.error('[gotsms transition] supplier outcome unconfirmed', {
              rent_id, plan_id, wallet_debit_id: debit.wallet_debit_id, supplier_status: supplierStatus
            });
            return json(res, 202, {
              success: false, reconciliation_required: true, refunded: false,
              message: 'The supplier response was inconclusive. Your plan change and wallet charge are being verified. Do not retry yet.'
            });
          }
          let refundOk = false;
          try {
            const refund = await refundWalletDebit(supabase, auth.userId, debit.wallet_debit_id);
            refundOk = !!refund?.ok;
          } catch (refundError) {
            console.error('[gotsms transition] refund failed', refundError?.message || refundError);
          }
          if (!refundOk) {
            await saveReconciliationOrder();
            await supabase.from('number_orders').update({
              status: 'reconciliation_required',
              updated_at: new Date().toISOString()
            }).eq('id', order.id).eq('user_id', auth.userId);
            return json(res, 503, {
              success: false, reconciliation_required: true, refunded: false,
              message: 'The supplier rejected the plan change, but the wallet refund needs reconciliation. Contact support before retrying.'
            });
          }
          return json(res, g.status || 400, {
            success: false, refunded: true,
            message: gotsmsSafeMsg(g.data?.message, 'Could not switch plan. Your wallet has been refunded.')
          });
        }
        _gotsmsTransCache.delete(String(rent_id));
        try {
          await gotsmsSaveOrder({
            userId: auth.userId,
            customerId: order.customer_id,
            rentId: rent_id + '-tr-' + plan_id.slice(0, 8) + '-' + Date.now().toString(36),
            phone: order.phone_number,
            serviceName: (order.service_name || 'USA rental').split(' · ')[0],
            serviceId: order.service_id,
            priceNgn: price,
            supplierUsd: Number(plan.price || 0),
            status: 'active',
            activeTill: null,
            planLabel: plan.duration_translation || 'Plan switch',
            carrierName: null,
            areaCode: null,
            walletDebitId: debit.wallet_debit_id
          });
        } catch (e) {
          console.error('[gotsms transition] supplier accepted but order save failed', e.message || e);
          try {
            await gotsmsSaveOrder({
              userId: auth.userId, customerId: order.customer_id,
              rentId: rent_id + '-tr-' + plan_id.slice(0, 8) + '-' + Date.now().toString(36),
              phone: order.phone_number,
              serviceName: (order.service_name || 'USA rental').split(' · ')[0],
              serviceId: order.service_id, priceNgn: price,
              supplierUsd: Number(plan.price || 0), status: 'reconciliation_required',
              activeTill: null, planLabel: 'Plan switch record recovery · ' + (plan.duration_translation || plan_id),
              carrierName: null, areaCode: null, walletDebitId: debit.wallet_debit_id
            });
          } catch (recoveryError) {
            console.error('[gotsms transition] recovery record failed', recoveryError?.message || recoveryError);
          }
          await supabase.from('number_orders').update({
            status: 'reconciliation_required',
            updated_at: new Date().toISOString()
          }).eq('id', order.id).eq('user_id', auth.userId);
          return json(res, 202, {
            success: false, reconciliation_required: true, supplier_completed: true, refunded: false,
            message: 'The supplier accepted the plan change, but its order record needs reconciliation. Do not submit it again.'
          });
        }
        try {
          await supabase.from('transactions').insert({
            user_id: auth.userId,
            customer_id: order.customer_id,
            type: 'debit',
            category: 'MJ SMS',
            title: 'USA rental plan switch',
            subtitle: `${order.phone_number || ''} · ${plan.duration_translation || ''}`.trim(),
            amount: '₦' + price.toLocaleString(),
            amount_ngn: debit.ngn_debited,
            amount_usd: debit.usd_debited,
            external_reference: String(debit.wallet_debit_id),
            status: 'completed'
          });
        } catch (_) {}
        await notifyUserPush(auth.userId, 'Plan updated', 'Your number plan was switched successfully.', '/sms-history.html', 'sms_rent');
        return json(res, 200, {
          success: true,
          message: gotsmsSafeMsg(g.data.message, 'Plan switched successfully'),
          data: { ...(g.data.data || {}), price_ngn: price, plan_label: plan.duration_translation }
        });
      }

if (method === 'POST' && ga === 'gotsms_toggle_renewal') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        const order = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!order) return json(res, 403, { success: false, message: 'Rental not found' });

        const state = await gotsmsSetRenewalState(auth.userId, rent_id, order, body.enabled);
        if (!state.ok) {
          return json(res, state.status || 400, {
            success: false, message: state.message || 'Could not update auto-renewal',
            data: state.data || { auto_renew: !!state.enabled, renew_price_ngn: state.renew_price_ngn || gotsmsRenewPriceNgn(order), partial: !!state.partial }
          });
        }
        return json(res, 200, {
          success: true,
          message: state.enabled
            ? ('Auto-renew is on. ₦' + state.renew_price_ngn.toLocaleString() + ' will be charged from your wallet when the period renews (same price as this rental).')
            : 'Auto-renew is off',
          data: { auto_renew: state.enabled, renew_price_ngn: state.renew_price_ngn }
        });
      }

      if (method === 'POST' && ga === 'gotsms_refund') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        const order = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!order) return json(res, 403, { success: false, message: 'Rental not found' });
        if (order.refunded || order.status === 'refunded' || order.status === 'cancelled') {
          return json(res, 400, { success: false, message: 'This rental was already cancelled or refunded.' });
        }
        // Fail closed: a completed/SMS-received rental is never refundable.
        if (order.status === 'completed' || /sms\s*received/i.test(String(order.service_name || ''))) {
          return json(res, 400, {
            success: false,
            message: 'This rental has already received an SMS and cannot be refunded.'
          });
        }
        const smsCount = Number(order.sms_count || order.message_count || 0);
        if (smsCount > 0) {
          return json(res, 400, { success: false, message: 'Cancel is not available after an SMS has been received on this number.' });
        }
        try {
          const msgG = await gotsmsFetch(`/api/numbers/${encodeURIComponent(rent_id)}/messages`);
          if (!msgG.ok) {
            return json(res, 503, { success: false, message: 'Could not verify the supplier inbox. No refund was processed. Try again shortly.' });
          }
          const msgs = (msgG.data && (msgG.data.data || msgG.data.messages || msgG.data)) || null;
          if (!Array.isArray(msgs)) {
            return json(res, 503, { success: false, message: 'Supplier inbox response was invalid. No refund was processed. Try again shortly.' });
          }
          if (msgs.length > 0) {
            return json(res, 400, {
              success: false,
              message: 'Cancel is not available after an SMS has been received on this number.'
            });
          }
        } catch (_) {
          return json(res, 503, { success: false, message: 'Could not verify the supplier inbox. No refund was processed. Try again shortly.' });
        }

        // Multi-pack: cancel every linked rent on supplier, then credit once
        const linkedRefundIds = await gotsmsResolveLinkedRentIds(auth.userId, rent_id, order);
        let g = { ok: false, data: { success: false, message: 'Cancel failed' } };
        let allSupplierCancelled = linkedRefundIds.length > 0;
        for (const rid of linkedRefundIds) {
          try {
            const gg = await gotsmsFetch(`/api/rents/${encodeURIComponent(rid)}/refund`, { method: 'POST' });
            if (gg.ok && gg.data?.success) {
              g = gg;
            } else {
              allSupplierCancelled = false;
              g = gg;
            }
          } catch (_) {
            allSupplierCancelled = false;
          }
        }
        if (!allSupplierCancelled) {
          return json(res, g.status || 400, {
            success: false,
            message: gotsmsSafeMsg(g.data?.message, 'Cancel was not approved for this number. No balance change.')
          });
        }

        // Atomic claim — only one concurrent refund credits once
        const claimed = await claimGotsmsRefund(order.id);
        if (!claimed) {
          return json(res, 200, {
            success: true,
            message: 'Rental cancelled. Wallet was already adjusted if eligible.',
            data: g.data.data || null
          });
        }
        try {
          const allIds = linkedRefundIds || await gotsmsResolveLinkedRentIds(auth.userId, rent_id, order);
          for (const rid of allIds) {
            await supabase.from('number_orders').update({
              status: 'cancelled',
              refunded: true
            }).eq('user_id', auth.userId).eq('source', 'gotsms').eq('idempotency_key', 'gotsms-' + String(rid));
          }
        } catch (_) {}
        const refundAmt = Number(claimed.price) || 0;
        if (refundAmt > 0) {
          // The refunded transition fires the DB trigger, which credits the exact linked debit atomically.
          await gotsmsSetPurchaseTxStatus(auth.userId, rent_id, ['pending', 'completed'], 'refunded');
        }
        await notifyUserPush(
          auth.userId,
          refundAmt > 0 ? 'USA rental cancelled — refunded' : 'USA rental cancelled',
          refundAmt > 0
            ? ('₦' + Number(refundAmt).toLocaleString() + ' returned to your wallet.')
            : 'Your USA rental was cancelled.',
          '/sms-history.html',
          'sms_refund'
        );
        return json(res, 200, {
          success: true,
          message: refundAmt > 0 ? 'Rental cancelled. Balance restored.' : 'Rental cancelled.',
          data: g.data.data || null
        });
      }

      if (method === 'POST' && ga === 'gotsms_renewal_toggle') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const body = await readBody(req);
        const rent_id = String(body.rent_id || '').trim();
        if (!rent_id) return json(res, 400, { success: false, message: 'rent_id required' });
        const order = await gotsmsAssertOwns(auth.userId, rent_id);
        if (!order) return json(res, 403, { success: false, message: 'Rental not found' });

        const state = await gotsmsSetRenewalState(auth.userId, rent_id, order, body.enabled);
        if (!state.ok) {
          return json(res, state.status || 400, {
            success: false, message: state.message || 'Could not update auto-renewal',
            data: state.data || { auto_renew: !!state.enabled, renew_price_ngn: state.renew_price_ngn || gotsmsRenewPriceNgn(order), partial: !!state.partial }
          });
        }
        return json(res, 200, {
          success: true,
          message: state.enabled
            ? ('Auto-renew is on. ₦' + state.renew_price_ngn.toLocaleString() + ' will be charged when this period renews.')
            : 'Auto-renew is off.',
          data: { auto_renew: state.enabled, renew_price_ngn: state.renew_price_ngn }
        });
      }

      if ((method === 'POST' || method === 'GET') && (ga === 'gotsms_preexpire_cancel' || ga === 'gotsms_preexpire_sweep')) {
        const authHeader = String(req.headers['authorization'] || '');
        const cronSecret = process.env.CRON_SECRET;
        const isCron = (cronSecret && authHeader === `Bearer ${cronSecret}`) || req.headers['x-vercel-cron'] === '1';
        let userId = null;
        if (!isCron) {
          const auth = await requireAuth(req);
          if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
          userId = auth.userId;
        }
        const windowMinutes = Number((url.searchParams.get('minutes') || '15')) || 15;
        const result = await gotsmsPreExpireCancelSweep({ userId, windowMinutes });
        return json(res, 200, { success: true, message: 'Pre-expire cancel sweep done', data: result });
      }

if (method === 'GET' && ga === 'gotsms_my_orders') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        try { await gotsmsPreExpireCancelSweep({ userId: auth.userId, windowMinutes: 10 }); } catch (_) {}
        const { data, error } = await supabase
          .from('number_orders')
          .select('order_id, phone_number, service_name, price, status, code, created_at, idempotency_key, refunded')
          .eq('user_id', auth.userId)
          .eq('source', 'gotsms')
          .order('created_at', { ascending: false })
          .limit(100);
        if (error) return json(res, 400, { success: false, message: error.message });
        // Hide ₦0 multi-pack link rows — only show the paid primary order
        const rows = (data || []).filter((o) => {
          const p = Number(o.price) || 0;
          const n = String(o.service_name || '');
          if (p <= 0 && /multi-pack\s*link|·\s*linked/i.test(n)) return false;
          if (p <= 0 && /linked/i.test(n) && /multi/i.test(n)) return false;
          return true;
        });
        return json(res, 200, {
          success: true,
          data: rows.map((o) => ({
            order_id: o.order_id,
            rent_id: String(o.idempotency_key || '').replace(/^gotsms-/, ''),
            phone: o.phone_number,
            service_name: o.service_name,
            price_ngn: o.price,
            status: o.status,
            active_till: (o.active_till || (o.code && !isNaN(Date.parse(o.code)) ? o.code : null)),
            duration_label: o.service_name,
            refunded: o.refunded,
            created_at: o.created_at
          }))
        });
      }

      // Admin-oriented: supplier balance + catalog sync into number_services
      if (method === 'GET' && ga === 'gotsms_supplier_balance') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).single();
        if (!prof?.is_admin) return json(res, 403, { success: false, message: 'Admin only' });
        const g = await gotsmsFetch('/api/account');
        if (!g.ok) return json(res, 400, { success: false, message: g.data?.message || 'Could not verify rental service balance' });
        return json(res, 200, { success: true, balance: g.data?.data?.balance, currency: 'USD' });
      }

      if ((method === 'GET' || method === 'POST') && ga === 'gotsms_sync') {
        if (!GOTSMS_TOKEN) {
          return json(res, 503, {
            success: false,
            message: 'Number rental service is temporarily unavailable. Please contact support.'
          });
        }

        // Allow Vercel cron / CRON_SECRET the same way as action=sync for other suppliers
        const cronSecret = process.env.CRON_SECRET;
        const authHeader = req.headers.authorization || '';
        const isCron =
          (cronSecret && authHeader === `Bearer ${cronSecret}`) ||
          req.headers['x-vercel-cron'] === '1';
        if (!isCron) {
          const auth = await requireAuth(req);
          if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
          const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
          const adminOk = !!(prof && (prof.is_admin === true || prof.is_admin === 'true' || prof.is_admin === 1 || prof.is_admin === '1'));
          if (!adminOk) {
            return json(res, 403, { success: false, message: 'Admin only' });
          }
        }

        // Cron always does a full sync
        if (isCron && !url.searchParams.get('full')) {
          url.searchParams.set('full', '1');
        }

        // full=1 → keep paging until every plan is processed (never stop early)
        const full = url.searchParams.get('full') === '1' || url.searchParams.get('full') === 'true';
        let page = Math.max(1, Number(url.searchParams.get('page') || 1));
        const perPage = Math.min(100, Math.max(20, Number(url.searchParams.get('per_page') || 100)));
        const maxPages = full ? 2 : 1; // bounded batch: resume via next_page before Vercel's function timeout

        let totalNew = 0;
        let totalUpdated = 0;
        const dbErrors = [];
        let lastPage = page;
        let pagesDone = 0;
        let lastChunkSize = 0;
        const now = new Date().toISOString();

        while (pagesDone < maxPages) {
          const g = await gotsmsFetch(
            `/api/rents/plans?per_page=${perPage}&page=${page}&include_unavailable=true`
          );
          if (!g.ok) {
            return json(res, g.status || 400, {
              success: false,
              message: gotsmsSafeMsg(g.data?.message, 'Plans request failed — check the provider token'),
              data: { page, resume: true, new_products: totalNew, updated_products: totalUpdated }
            });
          }

          let chunk = [];
          const rawData = g.data?.data;
          if (Array.isArray(rawData)) chunk = rawData;
          else if (rawData && Array.isArray(rawData.data)) chunk = rawData.data;
          else if (Array.isArray(g.data)) chunk = g.data;

          const meta = g.data?.meta || {};
          lastPage = Math.max(1, Number(meta.last_page || page));
          lastChunkSize = chunk.length;
          pagesDone += 1;

          if (!chunk.length) break;

          const ids = chunk.map((pl) => String(pl.id || pl.plan_id || '')).filter(Boolean);
          let existingMap = new Map();
          if (ids.length) {
            const { data: existingRows, error: exErr } = await supabase
              .from('number_services')
              .select('id, service_id, price, price_source, is_available')
              .eq('source', 'gotsms')
              .in('service_id', ids);
            if (exErr) {
              dbErrors.push(exErr.message);
            } else {
              existingMap = new Map((existingRows || []).map((r) => [String(r.service_id), r]));
            }
          }

          const toInsert = [];
          for (const pl of chunk) {
            const planId = pl.id || pl.plan_id;
            if (!planId) continue;
            const sid = String(planId);
            const usd = Number(pl.price || 0);
            const priceNgn = gotsmsFixedDurationPriceNgn(pl) != null ? gotsmsFixedDurationPriceNgn(pl) : gotsmsSellPriceNgn(usd);
            const serviceName = pl.service?.name
              ? `${pl.service.name} · ${pl.duration_translation || pl.duration_type || ''}`.trim()
              : (pl.duration_translation || pl.service_name || 'USA rental');
            const countryId = 12;
            const countryName = String((pl.country && (pl.country.name || pl.country)) || 'United States');
            const avail = !gotsmsPlanUnavailable(pl);
            const existing = existingMap.get(sid);

            if (existing) {
              // NEVER overwrite admin-set selling price (same rule as other suppliers)
              const patch = {
                service_name: serviceName,
                country_id: countryId,
                country_name: countryName,
                supplier_price: usd,
                is_available: avail,
                available_quantity: avail ? 1 : 0,
                updated_at: now
              };
              if (gotsmsDurationKey(pl) === '15_minute' || existing.price_source === 'system' || existing.price_source == null) {
                patch.price = priceNgn;
                patch.price_source = 'system';
              }
              const { error } = await supabase.from('number_services').update(patch).eq('id', existing.id);
              if (error) dbErrors.push(error.message);
              else totalUpdated += 1;
            } else {
              toInsert.push({
                source: 'gotsms',
                service_id: sid,
                service_name: serviceName,
                country_id: countryId,
                country_name: countryName,
                supplier_price: usd,
                price: priceNgn,
                price_source: 'system',
                currency: 'NGN',
                available_quantity: avail ? 1 : 0,
                is_available: avail,
                updated_at: now
              });
            }
          }

          if (toInsert.length) {
            const { error } = await supabase.from('number_services').insert(toInsert);
            if (error) {
              for (const row of toInsert) {
                const minimal = {
                  source: 'gotsms',
                  service_id: row.service_id,
                  service_name: row.service_name,
                  country_id: 12,
                  country_name: row.country_name,
                  supplier_price: row.supplier_price,
                  price: row.price,
                  price_source: 'system',
                  is_available: row.is_available,
                  available_quantity: row.available_quantity,
                  updated_at: now
                };
                const { error: e2 } = await supabase.from('number_services').insert(minimal);
                if (e2) {
                  const bare = {
                    source: 'gotsms',
                    service_id: row.service_id,
                    service_name: row.service_name,
                    country_name: row.country_name,
                    supplier_price: row.supplier_price,
                    price: row.price,
                    is_available: row.is_available,
                    updated_at: now
                  };
                  const { error: e3 } = await supabase.from('number_services').insert(bare);
                  if (e3) dbErrors.push(e3.message);
                  else totalNew += 1;
                } else totalNew += 1;
              }
            } else {
              totalNew += toInsert.length;
            }
          }

          if (!full || page >= lastPage) break;
          page += 1;
        }

        const done = !full || page >= lastPage || lastChunkSize === 0;

        return json(res, 200, {
          success: true,
          data: {
            page,
            next_page: done ? null : page + 1,
            last_page: lastPage,
            done,
            full,
            pages_processed: pagesDone,
            plans_on_last_page: lastChunkSize,
            new_products: totalNew,
            updated_products: totalUpdated,
            db_errors: dbErrors.slice(0, 8),
            synced_at: now
          },
          message: dbErrors.length
            ? ('DB write error: ' + dbErrors[0])
            : (done
              ? `GotSMS sync complete · ${totalNew} new · ${totalUpdated} updated · page ${page}/${lastPage}`
              : `Page ${page}/${lastPage} done — continue with ?page=${page + 1} or ?full=1`)
        });
      }



      // --- Webhook admin (beta on GotSMS — contact their support for access) ---
      if (method === 'GET' && ga === 'gotsms_webhook_status') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
        if (!prof?.is_admin) return json(res, 403, { success: false, message: 'Admin only' });
        const g = await gotsmsFetch('/api/webhook');
        const d = g.data?.data || null;
        // Never return full secret to browser — only last 4 chars
        let secretHint = null;
        if (d && d.secret) secretHint = '…' + String(d.secret).slice(-4);
        return json(res, g.ok ? 200 : g.status || 400, {
          success: !!g.data?.success,
          data: d ? {
            url: d.url,
            events: d.events,
            is_enabled: d.is_enabled,
            disabled_at: d.disabled_at,
            secret_hint: secretHint,
            local_secret_configured: !!GOTSMS_WEBHOOK_SECRET,
            receive_url: 'https://www.mjhub.store/api/sms-bus?action=gotsms_webhook'
          } : null,
          message: gotsmsSafeMsg(g.data?.message, g.ok ? 'ok' : 'Webhooks may need beta access from the provider')
        });
      }

      if (method === 'POST' && ga === 'gotsms_webhook_setup') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
        if (!prof?.is_admin) return json(res, 403, { success: false, message: 'Admin only' });
        const body = await readBody(req);
        const receiveUrl = String(body.url || process.env.GOTSMS_WEBHOOK_URL || 'https://www.mjhub.store/api/sms-bus?action=gotsms_webhook').trim();
        const events = Array.isArray(body.events) && body.events.length
          ? body.events
          : ['message.received', 'rent.online', 'rent.renewed', 'rent.renewal_failed', 'rent.ended'];
        const g = await gotsmsFetch('/api/webhook', {
          method: 'PUT',
          body: { url: receiveUrl, events, is_enabled: body.is_enabled !== false }
        });
        const d = g.data?.data || null;
        if (g.ok && d && d.secret) {
          console.log('[gotsms webhook] setup ok — copy secret to GOTSMS_WEBHOOK_SECRET in Vercel (ends with …' + String(d.secret).slice(-4) + ')');
        }
        return json(res, g.ok ? 200 : g.status || 400, {
          success: !!g.data?.success,
          message: gotsmsSafeMsg(
            g.data?.message,
            g.ok
              ? 'Webhook registered. Add GOTSMS_WEBHOOK_SECRET in Vercel from the provider secret (shown once in their response / dashboard), then redeploy.'
              : 'Could not register webhook. Provider may still have webhooks in beta — contact their support.'
          ),
          data: d ? {
            url: d.url,
            events: d.events,
            is_enabled: d.is_enabled,
            secret: d.secret || null,
            receive_url: receiveUrl
          } : null
        });
      }

      if (method === 'POST' && ga === 'gotsms_webhook_test') {
        const auth = await requireAuth(req);
        if (!auth.ok) return json(res, auth.status, { success: false, message: auth.message });
        const { data: prof } = await supabase.from('profiles').select('is_admin').eq('id', auth.userId).maybeSingle();
        if (!prof?.is_admin) return json(res, 403, { success: false, message: 'Admin only' });
        const g = await gotsmsFetch('/api/webhook/test', { method: 'POST' });
        return json(res, g.ok ? 200 : g.status || 400, {
          success: !!g.data?.success,
          message: gotsmsSafeMsg(g.data?.message, g.ok ? 'Test event sent' : 'Test failed'),
          data: g.data?.data || null
        });
      }

      return json(res, 400, {
        success: false,
        message: 'This action is not available. Please refresh the page and try again.',
        actions: [
          'gotsms_balance', 'gotsms_carriers', 'gotsms_services', 'gotsms_plans',
          'gotsms_rent', 'gotsms_rent_bulk', 'gotsms_rents', 'gotsms_wake',
          'gotsms_messages', 'gotsms_addable_services', 'gotsms_add_service', 'gotsms_transition',
          'gotsms_toggle_renewal', 'gotsms_refund', 'gotsms_preexpire_cancel', 'gotsms_my_orders',
          'gotsms_supplier_balance', 'gotsms_sync', 'gotsms_webhook', 'gotsms_webhook_setup', 'gotsms_webhook_status', 'gotsms_webhook_test'
        ]
      });
    }


    return json(res, 400, {
      success: false,
      message: `Unknown action: ${action}`,
      actions: [
        'balance',
        'countries',
        'projects',
        'prices',
        'order',
        'check',
        'cancel',
        'reuse',
        'rent_areas',
        'rent_prices',
        'rent_order',
        'rent_renew',
        'sync',
        'expire_stale',
        'gotsms_*'
      ]
    });
  } catch (err) {
    console.error('sms-bus error', err);
    return json(res, 500, { success: false, message: err.message || 'Server error' });
  }
}
