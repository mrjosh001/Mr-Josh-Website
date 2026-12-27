import { createClient } from '@supabase/supabase-js';
import { debitWallet, refundWalletDebit } from '../lib/wallet.js';
import { WALLET_USD_RATE } from '../lib/wallet-rate.js';
import { rateLimit, applyRateLimitHeaders } from '../lib/rateLimit.js';
import { sendPushToUser, sendPushToAdmins } from '../lib/push.js';
import { quoteCoupon, redeemCoupon } from '../lib/coupons.js';
import { applyApiCors, handleOptions } from '../lib/secure.js';

/**
 * /api/owlet — MJ Boosters (JAP + CasperSMM + SMMKings + Peakerr).
 * Also serves Telegram Premium & Stars via SMMKings (source 'smmkings') through a separate Telegram catalog.
 * The two Telegram categories are excluded from the MJ Boosters storefront and its KING sync scope.
 * Docs: https://theowlet.com/api
 * Base: POST https://theowlet.com/api/v2
 *
 * Admin-only for interactive use. Cron may call ?action=sync with CRON_SECRET.
 *
 * Actions:
 *   balance  — Owlet wallet NGN balance
 *   services — live service list from Owlet
 *   sync     — pull services into booster_services (Supabase)
 *   status   — order status { order }
 *
 * Configured Exchange Rate: $1 = ₦1450 NGN
 * Markup random 35%–70% (or fixed via OWLET_MARKUP_PERCENT). Rate currency AUTO/USD/NGN via OWLET_RATE_CURRENCY.
 */

const OWLET_URL = (process.env.OWLET_API_URL || 'https://theowlet.com/api/v2').replace(/\/$/, '');
const OWLET_KEY = String(process.env.OWLET_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
// Customer store uses JAP (JustAnotherPanel) — same Perfect Panel v2 API shape
const JAP_URL = (process.env.JAP_API_URL || 'https://justanotherpanel.com/api/v2').replace(/\/$/, '');
const JAP_KEY = String(process.env.JAP_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
// CasperSMM — same Perfect Panel v2 shape (https://caspersmm.com/api/v2)
const CASPER_URL = (process.env.CASPER_API_URL || 'https://caspersmm.com/api/v2').replace(/\/$/, '');
const CASPER_KEY = String(process.env.CASPER_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
// SMMKings — Telegram and general booster services (same Perfect Panel v2 shape)
const SMMKINGS_URL = (process.env.SMMKINGS_API_URL || 'https://smmkings.com/api/v2').replace(/\/$/, '');
const SMMKINGS_KEY = String(process.env.SMMKINGS_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
// Peakerr — standard SMM panel v2 API.
const PEAKERR_URL = (process.env.PEAKERR_API_URL || 'https://peakerr.com/api/v2').replace(/\/$/, '');
const PEAKERR_KEY = String(process.env.PEAKERR_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
const TELEGRAM_SOURCE = 'smmkings';
/**
 * The dedicated Telegram shop supports these two SMMKings categories:
 *   "Buy Telegram Premium to any @user"  -> premium (fixed price, quantity 1)
 *   "Buy Telegram Stars to any @user"    -> stars   (price per 1k, quantity = stars)
 * All other SMMKings categories are routed to the regular MJ Boosters catalog.
 */
function telegramKind(s) {
  const cat = String((s && s.category) || '');
  if (/telegram\s+premium\s+to\s+any/i.test(cat)) return 'premium';
  if (/telegram\s+stars\s+to\s+any/i.test(cat)) return 'stars';
  return null;
}
function telegramMonths(name) {
  const n = String(name || '');
  let m = n.match(/(\d+)\s*(?:months?|mos?)\b/i);
  if (m) return Number(m[1]);
  m = n.match(/(\d+)\s*(?:years?|yrs?)\b/i);
  if (m) return Number(m[1]) * 12;
  return null;
}
/**
 * Always produce https://t.me/username, whatever the user sent:
 *   john_doe | @john_doe | t.me/john_doe | http://t.me/john_doe/ | https://t.me/john_doe?start=x
 * Returns '' when the input is not a valid Telegram username.
 */
function normalizeTelegramLink(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  u = u.replace(/^https?:\/\//i, '').replace(/^www\./i, '');   // drop protocol
  u = u.replace(/^(t\.me|telegram\.me|telegram\.dog)\//i, ''); // drop domain
  u = u.replace(/^@/, '');                                     // drop @
  u = u.split(/[/?#]/)[0];                                     // drop /extra, ?start=, #
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(u)) return '';      // valid Telegram username
  return 'https://t.me/' + u;
}
/** Default source when unspecified (legacy). Customer catalog includes JAP, Casper, and KING. */
const STORE_SOURCE = 'jap';
const CUSTOMER_SOURCES = ['jap', 'casper', 'smmkings', 'peakerr'];

// Reuse the complete pooled catalogue between paginated requests on a warm
// serverless instance. Without this, every scroll batch downloads every
// supplier's full catalogue and rebuilds category counts from scratch.
const BOOSTER_CATALOG_CACHE_TTL_MS = 300000;
const boosterCatalogCache = {
  categories: { expiresAt: 0, promise: null },
  services: { expiresAt: 0, promise: null }
};
async function cachedBoosterRows(kind, loader) {
  const entry = boosterCatalogCache[kind];
  if (entry.promise && Date.now() < entry.expiresAt) return entry.promise;
  entry.expiresAt = Date.now() + BOOSTER_CATALOG_CACHE_TTL_MS;
  entry.promise = loader().catch(error => {
    entry.expiresAt = 0;
    entry.promise = null;
    throw error;
  });
  return entry.promise;
}
const BOOSTER_PLATFORM_KEYS = {
  instagram: ['instagram', 'insta'],
  tiktok: ['tiktok', 'tik tok', 'tik-tok'],
  x: ['twitter', '(x)', 'tweet views', 'tweet likes', 'x followers', 'x views', 'x (twitter)', 'twitter (x)'],
  youtube: ['youtube', 'youtuber'],
  facebook: ['facebook'],
  telegram: ['telegram'],
  website: ['website', 'web traffic', 'website traffic', 'traffic from', 'seo traffic', 'hit traffic', 'referrer'],
  spotify: ['spotify'],
  whatsapp: ['whatsapp', 'whats app'],
  snapchat: ['snapchat', 'snap chat', 'spotlight'],
  google: ['google maps', 'google reviews', 'google my business', 'gmb', 'google'],
  twitch: ['twitch'], discord: ['discord'], linkedin: ['linkedin'], threads: ['threads'],
  reddit: ['reddit'], pinterest: ['pinterest'], soundcloud: ['soundcloud'], rumble: ['rumble'],
  kick: ['kick.com', 'kick live', 'kick followers', 'kick views'], vk: ['vkontakte', 'vk.com', 'vk likes', 'vk followers', 'vk groups'],
  likee: ['likee'], tumblr: ['tumblr'], quora: ['quora'], onlyfans: ['onlyfans', 'only fans']
};
function detectedBoosterPlatforms(value) {
  const normalized = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  return Object.keys(BOOSTER_PLATFORM_KEYS).filter(id => (BOOSTER_PLATFORM_KEYS[id] || []).some(key => {
    const token = String(key).toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    return token && (' ' + normalized + ' ').includes(' ' + token + ' ');
  }));
}
function boosterServicePlatform(service) {
  const byName = detectedBoosterPlatforms(service && service.name);
  const byCategory = detectedBoosterPlatforms(service && service.category);
  if (byName.length === 1) return byName[0];
  if (byCategory.length === 1) return byCategory[0];
  const shared = byName.filter(id => byCategory.includes(id));
  return shared.length === 1 ? shared[0] : null;
}

// Collapse supplier-specific category labels into a shared customer category.
// Marketing tags, emojis, speed claims and country qualifiers do not create
// separate categories. Service intent (e.g. Live Likes vs Comment Likes) does.
function boosterCategoryGroupKey(category) {
  const raw = String(category || '').toLowerCase()
    .replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  const platforms = detectedBoosterPlatforms(raw);
  if (platforms.length !== 1) return null;

  let context = '';
  if (/\bstory\b/.test(raw)) context = 'story';
  else if (/\blive\b|\blivestream\b/.test(raw)) context = 'live';
  else if (/\bcomment\s+likes?\b|\blikes?\s+on\s+comment\b/.test(raw)) context = 'comment';

  const actionRules = [
    ['likes', /\blikes?\b/],
    ['followers', /\bfollowers?\b/],
    ['views', /\bviews?\b/],
    ['comments', /\bcomments?\b/],
    ['shares', /\bshares?\b/],
    ['subscribers', /\bsubscribers?\b/],
    ['members', /\bmembers?\b/],
    ['saves', /\bsaves?\b/],
    ['streams', /\bstreams?\b/],
    ['reactions', /\breactions?\b/],
    ['votes', /\bvotes?\b/],
    ['clicks', /\bclicks?\b/]
  ];
  let actions = actionRules.filter(([, re]) => re.test(raw)).map(([name]) => name);
  if (context === 'comment' && actions.includes('comments')) {
    actions = actions.filter(name => name !== 'comments');
  }
  if (!actions.length) return null;
  return platforms[0] + '|' + context + '|' + actions.join('+');
}

function boosterServiceCategoryKey(service) {
  // A clearly identified service title is the most precise source for both
  // platform and action. Supplier categories can be broad, stale, or wrong
  // (e.g. Twitter Followers filed under Instagram Likes).
  const nameKey = boosterCategoryGroupKey(service && service.name);
  const categoryKey = boosterCategoryGroupKey(service && service.category);
  return nameKey || categoryKey;
}
function boosterServiceCategoryLabel(service) {
  const key = boosterServiceCategoryKey(service);
  if (!key) return String(service && service.category || 'Other').trim() || 'Other';
  const [platform, context, actionList] = key.split('|');
  const platformLabel = platform === 'x' ? 'X' : platform.charAt(0).toUpperCase() + platform.slice(1);
  const contextLabel = context ? context.charAt(0).toUpperCase() + context.slice(1) + ' ' : '';
  const actionLabels = actionList.split('+').map(action => action.charAt(0).toUpperCase() + action.slice(1)).join(' + ');
  return platformLabel + ' ' + contextLabel + actionLabels;
}
function searchTokenMatches(token, haystack) {
  const aliases = {
    twitter: ['twitter', 'x'],
    x: ['twitter', 'x'],
    insta: ['instagram', 'insta'],
    tik: ['tiktok', 'tik tok', 'tik-tok'],
    tiktok: ['tiktok', 'tik tok', 'tik-tok']
  };
  const choices = aliases[token] || [token];
  return choices.some(value => value === 'x' ? /(^|[^a-z0-9])x([^a-z0-9]|$)/.test(haystack) : haystack.includes(value));
}

function boosterCategoryGroupLabel(category) {
  const key = boosterCategoryGroupKey(category);
  if (!key) return String(category || 'Other').trim() || 'Other';
  const [platform, context, actionList] = key.split('|');
  const platformLabel = platform === 'x' ? 'X' : platform.charAt(0).toUpperCase() + platform.slice(1);
  const contextLabel = context ? context.charAt(0).toUpperCase() + context.slice(1) + ' ' : '';
  const actionLabels = actionList.split('+').map(action =>
    action.charAt(0).toUpperCase() + action.slice(1)
  ).join(' + ');
  return platformLabel + ' ' + contextLabel + actionLabels;
}

function boosterCategoryMatches(selectedCategory, supplierCategory) {
  const selectedKey = boosterCategoryGroupKey(selectedCategory);
  const supplierKey = boosterCategoryGroupKey(supplierCategory);
  if (selectedKey && supplierKey) return selectedKey === supplierKey;
  const normalize = value => String(value || '').toLowerCase()
    .replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  return normalize(selectedCategory) === normalize(supplierCategory);
}
function normalizePanelSource(src) {
  const s = String(src || '').toLowerCase().trim();
  if (s === 'owlet') return 'owlet';
  if (s === 'smmkings' || s === 'smmking') return 'smmkings';
  if (s === 'peakerr' || s === 'peakerr.com') return 'peakerr';
  if (s === 'casper' || s === 'caspersmm') return 'casper';
  if (s === 'jap' || s === 'justanotherpanel') return 'jap';
  return 'jap';
}
function isCustomerSource(src) {
  return CUSTOMER_SOURCES.includes(normalizePanelSource(src));
}
/** JAP rates are USD. $1 → ₦1450, matching the wallet conversion rate. */
const USD_TO_NGN = WALLET_USD_RATE;
/** Flat ₦ buffer added on top of converted cost before markup. */
const COST_BUFFER_NGN = Math.max(0, Number(process.env.BOOSTER_COST_BUFFER_NGN) || 1000);

function panelCreds(source) {
  const s = normalizePanelSource(source);
  if (s === 'owlet') return { url: OWLET_URL, key: OWLET_KEY, label: 'Owlet' };
  if (s === 'smmkings') return { url: SMMKINGS_URL, key: SMMKINGS_KEY, label: 'SMMKings' };
  if (s === 'peakerr') return { url: PEAKERR_URL, key: PEAKERR_KEY, label: 'Peakerr' };
  if (s === 'casper') return { url: CASPER_URL, key: CASPER_KEY, label: 'Casper' };
  return { url: JAP_URL, key: JAP_KEY, label: 'JAP' };
}
/** No booster service / order is sold below this (NGN). Override with OWLET_MIN_SELL_NGN */
const MIN_SELL_PRICE_NGN = Math.max(0, Number(process.env.OWLET_MIN_SELL_NGN) || 200);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

async function notifyUserPush(userId, title, body, url, type) {
  if (!userId) return;
  try {
    await sendPushToUser(supabase, userId, {
      title: String(title || 'MJ HUB').slice(0, 80),
      body: String(body || '').slice(0, 180),
      url: url || '/dashboard.html',
      type: String(type || 'activity').slice(0, 40)
    });
  } catch (e) { console.warn('[push]', e?.message || e); }
}


/**
 * Markup 50%–80% random per service (system prices).
 * Override with OWLET_MARKUP_PERCENT for a fixed % (0–200).
 */
function getMarkupPercent() {
  const env = Number(process.env.OWLET_MARKUP_PERCENT);
  if (Number.isFinite(env) && env >= 0 && env <= 200) return env;
  return Math.floor(Math.random() * (80 - 50 + 1)) + 50;
}

/** JAP prices are always USD — never treat rate as NGN. */
function getRateCurrency() {
  return 'USD';
}

/**
 * Supplier cost in ₦: rate_usd × 1500
 */
function costNgnFromRate(rate) {
  const r = Number(rate) || 0;
  if (r <= 0) return 0;
  return r * USD_TO_NGN;
}

/**
 * Never sell below MIN_SELL_PRICE_NGN (₦200).
 * If a calculated price is under the floor, lift it into a stable band
 * ₦200–₦349 so cheap services don't all display as exactly ₦200.
 * Uses serviceId (when provided) so the same service always gets the same price.
 */
function floorSellNgn(n, serviceId) {
  const v = Math.ceil(Number(n) || 0);
  if (v >= MIN_SELL_PRICE_NGN) return v;
  const seed = String(serviceId != null ? serviceId : v);
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  // 200 + 0..149 → 200–349
  return MIN_SELL_PRICE_NGN + (h % 150);
}

/**
 * Selling rate per 1k (₦):
 *   (rate_usd × 1500 + ₦1000) × (1 + markup%)
 * markup default random 50–80%
 */
function sellPriceNgnFromRate(rate, markupPercent, serviceId) {
  const cost = costNgnFromRate(rate); // $ × 1500
  const base = cost + COST_BUFFER_NGN; // + ₦1000
  const markup = markupPercent ?? getMarkupPercent();
  const raw = Math.ceil(base * (1 + markup / 100));
  return floorSellNgn(raw, serviceId != null ? serviceId : rate);
}

/**
 * Telegram supplier rates use different units:
 *   premium: USD for ONE subscription (3/6/12 months)
 *   stars:   USD per 1,000 Stars
 * Do not divide Premium rates by 1,000.
 */
function telegramSellNgn(rate, kind) {
  const usd = Number(rate) || 0;
  if (usd <= 0) return 0;
  const base = usd * USD_TO_NGN + COST_BUFFER_NGN;
  return Math.ceil(base * (1 + getMarkupPercent() / 100));
}

function supplierUsdFromRate(rate) {
  const r = Number(rate) || 0;
  if (r <= 0) return 0;
  // JAP rate is always USD
  return Math.round(r * 10000) / 10000;
}

// Back-compat names used across handlers
function getRandomMarkup() { return getMarkupPercent(); }
function sellPriceNgn(rate, markupPercent) { return sellPriceNgnFromRate(rate, markupPercent); }
function sellPriceNgnFromUsd(rate, markupPercent) { return sellPriceNgnFromRate(rate, markupPercent); }
function supplierUsd(rate) { return supplierUsdFromRate(rate); }
function sellPriceUsd(rate, markupPercent) {
  const sellNgn = sellPriceNgnFromRate(rate, markupPercent);
  return Math.round((sellNgn / USD_TO_NGN) * 10000) / 10000;
}

async function requireUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Please sign in' };
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return { ok: false, status: 401, message: 'Session expired — sign in again' };
  return { ok: true, user };
}

async function requireAdmin(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Missing admin session' };

  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return { ok: false, status: 401, message: 'Invalid session' };

  const { data: profile } = await supabase
    .from('profiles')
    .select('is_admin')
    .eq('id', user.id)
    .maybeSingle();

  const isAdmin = profile && (profile.is_admin === true || profile.is_admin === 'true' || profile.is_admin === 1);
  if (!isAdmin) return { ok: false, status: 403, message: 'Admin privileges required' };
  return { ok: true, adminId: user.id };
}

/**
 * Perfect Panel v2 call. Default source = jap (customer store).
 * Pass source 'owlet' only for legacy order status if needed.
 */
async function owletCall(params, timeoutMs = 12000, source = STORE_SOURCE) {
  const { url, key, label } = panelCreds(source);
  if (!key) {
    return { ok: false, status: 500, json: { error: label + ' API key not configured' } };
  }
  const body = new URLSearchParams({ key, ...params });
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: body.toString(),
      signal: ac ? ac.signal : undefined
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status || 502, json: { error: 'Invalid JSON from ' + label, raw: text.slice(0, 300) } };
    }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? (label + ' timeout') : (e.message || (label + ' request failed'));
    return { ok: false, status: 504, json: { error: msg } };
  } finally {
    if (timer) clearTimeout(timer);
  }
}


/**
 * Shared JAP/Casper Perfect Panel status normalizer.
 * Handles flat, array, nested order, and order-ID keyed responses.
 * Never infers supplier status from remaining quantity alone.
 */
function extractPanelOrderStatus(payload, orderId) {
  if (!payload || typeof payload !== 'object') return null;
  const id = String(orderId || '');
  const candidates = [];
  if (id && payload[id] && typeof payload[id] === 'object') candidates.push(payload[id]);
  if (Array.isArray(payload)) candidates.push(...payload.filter(x => x && typeof x === 'object'));
  if (payload.order && typeof payload.order === 'object') candidates.push(payload.order);
  if (payload.data && typeof payload.data === 'object') {
    if (Array.isArray(payload.data)) candidates.push(...payload.data.filter(x => x && typeof x === 'object'));
    else {
      if (id && payload.data[id] && typeof payload.data[id] === 'object') candidates.push(payload.data[id]);
      candidates.push(payload.data);
    }
  }
  candidates.push(payload);
  const row = candidates.find(x => !x.error && (
    x.status != null || x.Status != null || x.remains != null || x.Remains != null ||
    x.start_count != null || x.startCount != null
  ));
  if (!row) return null;
  const pick = (...keys) => {
    for (const key of keys) if (row[key] != null && row[key] !== '') return row[key];
    return null;
  };
  return {
    status: pick('status', 'Status', 'state') ,
    start_count: pick('start_count', 'startCount', 'start', 'Start_count', 'startcount'),
    remains: pick('remains', 'Remains', 'remain', 'remaining', 'left'),
    charge: pick('charge', 'Charge'),
    currency: pick('currency', 'Currency'),
    raw: row
  };
}

async function handleBalance(req, res) {
  const balSrc = normalizePanelSource(req.query?.provider || 'jap');
  const { ok, status, json } = await owletCall({ action: 'balance' }, 12000, balSrc);
  if (!ok || json?.error) {
    return res.status(status || 502).json({
      success: false,
      message: 'Could not load booster balance right now'
    });
  }
  return res.status(200).json({
    success: true,
    balance: json.balance,
    currency: json.currency || 'USD',
    raw: json
  });
}

async function handleServices(req, res) {
  const serviceSource = normalizePanelSource(req.query?.provider || 'jap');
  const { ok, status, json } = await owletCall({ action: 'services' }, 12000, serviceSource);
  if (!ok || json?.error || !Array.isArray(json)) {
    return res.status(status || 502).json({
      success: false,
      message: 'Could not load booster services right now',
      raw: json
    });
  }
  const data = json.map(s => {
    const randomMarkup = getRandomMarkup();
    return {
      service_id: String(s.service),
      name: s.name,
      type: s.type,
      category: s.category,
      supplier_rate_ngn: Number(s.rate) || 0,
      supplier_rate_usd: supplierUsd(s.rate),
      rate_usd: sellPriceUsd(s.rate, randomMarkup),
      rate_ngn: sellPriceNgn(s.rate, randomMarkup),
      min: Number(s.min) || 0,
      max: Number(s.max) || 0,
      refill: !!s.refill,
      cancel: !!s.cancel
    };
  });
  return res.status(200).json({ success: true, count: data.length, data });
}

async function handleSync(req, res) {
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  let provider = normalizePanelSource(req.query?.provider || body.provider || 'jap');
  if (provider === 'owlet') provider = 'jap'; // customer sync targets jap|casper|smmkings only
  const SYNC_SOURCE = provider;
  const syncScope = String(req.query?.scope || body.scope || '').toLowerCase() === 'boosters' ? 'boosters' : 'telegram';
  const IS_SMMKINGS_SYNC = SYNC_SOURCE === TELEGRAM_SOURCE;
  const IS_TG_SYNC = IS_SMMKINGS_SYNC && syncScope !== 'boosters';
  const IS_KING_BOOSTER_SYNC = IS_SMMKINGS_SYNC && syncScope === 'boosters';
  const JOB_SOURCE = IS_KING_BOOSTER_SYNC ? 'smmkings_boosters' : SYNC_SOURCE;
  const TIME_BUDGET_MS = 250000;
  const BATCH = 80;
  const startedAt = Date.now();

  const forceRestart = !!(body.restart || req.query?.restart === '1');

  let job = null;
  {
    const { data, error } = await supabase.from('sync_jobs').select('*').eq('source', JOB_SOURCE).maybeSingle();
    if (error && !/does not exist|relation/i.test(error.message || '')) {
      console.warn('[owlet sync] sync_jobs read:', error.message);
    }
    job = data;
  }

  if (forceRestart || !job || job.status === 'completed') {
    job = {
      source: JOB_SOURCE,
      status: 'running',
      cursor_index: 0,
      items_seen: 0,
      new_count: 0,
      updated_count: 0,
      errors: [],
      updated_at: new Date().toISOString()
    };
  }

  const { ok, status, json } = await owletCall({ action: 'services' }, 12000, SYNC_SOURCE);
  if (!ok || json?.error || !Array.isArray(json)) {
    return res.status(status || 502).json({
      success: false,
      message: 'Could not sync ' + SYNC_SOURCE + ' services right now. Check API key.'
    });
  }

  // Keep the existing Telegram sync separate from the new non-Telegram KING Boosters sync.
  const services = IS_TG_SYNC ? json.filter((s) => telegramKind(s))
    : IS_KING_BOOSTER_SYNC ? json.filter((s) => !telegramKind(s)) : json;
  if (IS_SMMKINGS_SYNC && !services.length) {
    return res.status(200).json({
      success: false,
      message: IS_TG_SYNC
        ? 'No Telegram Premium or Stars services were found in the SMMKings catalog.'
        : 'No non-Telegram SMMKings services were found. No existing services were changed.'
    });
  }
  let cursor = Number(job.cursor_index) || 0;
  if (cursor >= services.length) cursor = 0;

  const { data: existing, error: exErr } = await supabase
    .from('booster_services')
    .select('service_id, category, price_ngn, price_source, is_available')
    .eq('source', SYNC_SOURCE);

  if (exErr) {
    return res.status(500).json({
      success: false,
      message: 'booster_services table error: ' + exErr.message + ' — run booster_services.sql in Supabase first'
    });
  }
  const map = new Map((existing || []).map(r => [String(r.service_id), r]));

  let upserted = 0;
  let errors = Array.isArray(job.errors) ? job.errors.slice(0, 20) : [];
  let ranOutOfTime = false;

  while (cursor < services.length) {
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      ranOutOfTime = true;
      break;
    }

    const slice = services.slice(cursor, cursor + BATCH);
    const now = new Date().toISOString();
    const rows = slice.map(s => {
      const serviceId = String(s.service);
      const rateRaw = Number(s.rate) || 0;
      const supplierUsdVal = supplierUsdFromRate(rateRaw);
      const tgKind = IS_TG_SYNC ? telegramKind(s) : null;

      const prev = map.get(serviceId);
      const manual = prev && prev.price_source === 'manual';
      let listed;
      if (tgKind) {
        // Any existing positive Telegram retail price is authoritative. Older admin
        // price-edit flows did not always set price_source='manual', so do not
        // overwrite an existing price based only on that metadata flag.
        const prevPrice = prev ? Math.ceil(Number(prev.price_ngn) || 0) : 0;
        listed = prevPrice > 0 ? prevPrice : telegramSellNgn(rateRaw, tgKind);
      } else {
        const defaultNgn = sellPriceNgnFromRate(rateRaw, null, serviceId);
        // Manual admin prices kept, but never below site minimum ₦200
        listed = manual ? floorSellNgn(prev.price_ngn, serviceId) : floorSellNgn(defaultNgn, serviceId);
      }
      return {
        source: SYNC_SOURCE,
        service_id: serviceId,
        name: s.name || serviceId,
        category: s.category || 'Other',
        service_type: s.type || 'Default',
        supplier_rate_usd: supplierUsdVal,
        price_ngn: listed,
        price_source: manual ? 'manual' : 'system',
        min_quantity: Number(s.min) || 0,
        max_quantity: Number(s.max) || 0,
        refill: !!s.refill,
        cancel: !!s.cancel,
        is_available: IS_SMMKINGS_SYNC && prev ? prev.is_available !== false : true,
        updated_at: now
      };
    });

    let { error } = await supabase
      .from('booster_services')
      .upsert(rows, { onConflict: 'source,service_id' });

    if (error && /price_source/i.test(error.message || '')) {
      const slim = rows.map(({ price_source, ...rest }) => rest);
      ({ error } = await supabase.from('booster_services').upsert(slim, { onConflict: 'source,service_id' }));
    }

    if (error) {
      errors.push(`batch@${cursor}: ${error.message}`);
    } else {
      upserted += rows.length;
    }

    cursor += slice.length;
  }

  const done = cursor >= services.length && !ranOutOfTime;

  // Retire stale rows only within the catalog scope being synced. The Telegram sync
  // must never hide non-Telegram SMMKings services, and vice versa.
  let hiddenStray = 0;
  if (IS_SMMKINGS_SYNC && done) {
    try {
      const keep = new Set(services.map((s) => String(s.service)));
      const staleIds = (existing || [])
        .filter(row => (IS_TG_SYNC ? !!telegramKind(row) : !telegramKind(row)))
        .map(row => String(row.service_id))
        .filter(id => id && !keep.has(id) && /^[A-Za-z0-9_-]+$/.test(id));
      for (let i = 0; i < staleIds.length; i += 200) {
        const { data: hidden, error: hideError } = await supabase
          .from('booster_services')
          .update({ is_available: false, updated_at: new Date().toISOString() })
          .eq('source', TELEGRAM_SOURCE)
          .in('service_id', staleIds.slice(i, i + 200))
          .select('id');
        if (hideError) throw hideError;
        hiddenStray += Array.isArray(hidden) ? hidden.length : 0;
      }
    } catch (e) {
      console.warn('[owlet sync] hide stale smmkings rows failed', e?.message || e);
    }
  }

  const jobFields = {
    source: JOB_SOURCE,
    status: done ? 'completed' : 'running',
    cursor_index: done ? 0 : cursor,
    items_seen: services.length,
    new_count: (Number(job.new_count) || 0) + upserted,
    updated_count: upserted,
    errors: errors.slice(0, 20),
    updated_at: new Date().toISOString()
  };

  try {
    await supabase.from('sync_jobs').upsert(jobFields, { onConflict: 'source' });
  } catch (e) {
    console.warn('[owlet sync] sync_jobs write failed', e?.message || e);
  }

  return res.status(200).json({
    success: true,
    done,
    message: done
      ? (IS_TG_SYNC
          ? `smmkings Telegram sync complete — ${services.length} Premium + Stars services`
          : IS_KING_BOOSTER_SYNC
            ? `KING Boosters sync complete — ${services.length} non-Telegram services`
            : `${SYNC_SOURCE} sync complete — ${services.length} services`)
      : `${IS_KING_BOOSTER_SYNC ? 'KING Boosters' : SYNC_SOURCE} sync progress ${cursor}/${services.length} — run Sync again to continue`,
    provider: SYNC_SOURCE,
    scope: IS_KING_BOOSTER_SYNC ? 'boosters' : (IS_TG_SYNC ? 'telegram' : 'all'),
    total: services.length,
    cursor,
    upserted_this_run: upserted,
    hidden_other_services: hiddenStray,
    rate_currency_mode: getRateCurrency(),
    markup_range: '50%–80% (random per service)',
    cost_buffer_ngn: COST_BUFFER_NGN,
    usd_to_ngn: USD_TO_NGN,
    errors: errors.slice(0, 5)
  });
}

async function handleList(req, res) {
  const qRaw = (req.query?.q || '').toString().trim();
  const q = qRaw.toLowerCase();
  const tokens = q.split(/[^a-z0-9]+/).filter(t => t.length > 0);
  const category = (req.query?.category || '').toString().trim();
  const hideUnavailable = String(req.query?.hide_unavailable || '1') !== '0';
  const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
  const pageSize = Math.min(200, Math.max(20, parseInt(req.query?.page_size || '100', 10) || 100));

  // When searching, pull a wide set first so we match across the whole catalog
  // (old code paginated first, then filtered — so "Non Drop FB" never found
  // services that lived on later pages).
  let query = supabase
    .from('booster_services')
    .select(
      'id,source,service_id,name,category,service_type,supplier_rate_usd,price_ngn,price_source,min_quantity,max_quantity,refill,cancel,is_available,updated_at',
      { count: 'exact' }
    )
    .eq('source', (normalizePanelSource(req.query?.provider || 'jap')))
    .order('category', { ascending: true })
    .order('name', { ascending: true });

  if (hideUnavailable) query = query.neq('is_available', false);
  if (category) query = query.eq('category', category);

  // Broad DB pre-filter: any token in name/category/service_id
  if (tokens.length) {
    const orParts = [];
    for (const t of tokens.slice(0, 6)) {
      const safe = t.replace(/[%_,]/g, '');
      if (!safe) continue;
      orParts.push(`name.ilike.%${safe}%`);
      orParts.push(`category.ilike.%${safe}%`);
      orParts.push(`service_id.eq.${safe}`);
    }
    if (orParts.length) query = query.or(orParts.join(','));
  }

  // Cap fetch when searching; normal browse still pages at DB level
  if (tokens.length) {
    query = query.limit(5000);
  } else {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    query = query.range(from, to);
  }

  const listSrc = normalizePanelSource(req.query?.provider || 'jap');
  const listScope = String(req.query?.scope || '').toLowerCase();
  if (listSrc === TELEGRAM_SOURCE) {
    if (listScope === 'boosters') {
      query = query.not('category', 'ilike', '%telegram premium to any%')
        .not('category', 'ilike', '%telegram stars to any%');
    } else {
      query = query.or('category.ilike.%telegram premium to any%,category.ilike.%telegram stars to any%');
    }
  }

  const { data, error, count } = await query;
  if (error) {
    return res.status(500).json({
      success: false,
      message: error.message + ( /permission|rls|policy/i.test(error.message)
        ? ' — run the RLS SQL for booster_services'
        : '')
    });
  }

  let rows = data || [];

  // Token AND: every word must appear somewhere in name, category, or id
  if (tokens.length) {
    rows = rows.filter(s => {
      const hay = `${s.name || ''} ${s.category || ''} ${s.service_id || ''}`.toLowerCase();
      return tokens.every(t => hay.includes(t));
    });
    // Prefer stronger matches (more tokens hit in name) then alphabetical
    rows.sort((a, b) => {
      const an = (a.name || '').toLowerCase();
      const bn = (b.name || '').toLowerCase();
      const as = tokens.reduce((n, t) => n + (an.includes(t) ? 1 : 0), 0);
      const bs = tokens.reduce((n, t) => n + (bn.includes(t) ? 1 : 0), 0);
      if (bs !== as) return bs - as;
      return an.localeCompare(bn);
    });
  }

  const totalMatched = tokens.length ? rows.length : (count ?? rows.length);
  if (tokens.length) {
    const from = (page - 1) * pageSize;
    rows = rows.slice(from, from + pageSize);
  }

  const { data: catRows } = await supabase
    .from('booster_services')
    .select('category')
    .eq('source', listSrc)
    .limit(5000);
  const scopedCategories = listSrc === TELEGRAM_SOURCE
    ? (catRows || []).filter(r => listScope === 'boosters' ? !telegramKind(r) : !!telegramKind(r))
    : (catRows || []);
  const categories = [...new Set(scopedCategories.map(r => r.category).filter(Boolean))].sort();
  if (listSrc === TELEGRAM_SOURCE) {
    rows = rows.filter(r => listScope === 'boosters' ? !telegramKind(r) : !!telegramKind(r));
  }

  rows = rows.map(s => ({
    ...s,
    price_ngn: floorSellNgn(s.price_ngn, s.service_id)
  }));

  return res.status(200).json({
    success: true,
    data: rows,
    page,
    page_size: pageSize,
    total: totalMatched,
    categories
  });
}

async function handleStatus(req, res) {
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const order = body.order || req.query?.order;
  if (!order) return res.status(400).json({ success: false, message: 'order is required' });

  let src = STORE_SOURCE;
  try {
    const { data: row } = await supabase
      .from('booster_orders')
      .select('source')
      .eq('supplier_order_id', String(order))
      .maybeSingle();
    if (row && row.source) src = normalizePanelSource(row.source);
  } catch (_) {}

  const { ok, status, json } = await owletCall({ action: 'status', order: String(order) }, 12000, src);
  if (!ok || json?.error) {
    return res.status(status || 502).json({
      success: false,
      message: json?.error || json?.message || 'Could not fetch order status'
    });
  }
  return res.status(200).json({ success: true, data: json });
}



async function handleEnableAllJap(req, res) {
  // Admin: unhide all non-Telegram booster services from JAP, Casper, and KING.
  const { data, error, count } = await supabase
    .from('booster_services')
    .update({ is_available: true, updated_at: new Date().toISOString() })
    .in('source', CUSTOMER_SOURCES)
    .not('category', 'ilike', '%telegram premium to any%')
    .not('category', 'ilike', '%telegram stars to any%')
    .select('id', { count: 'exact' });

  if (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
  const n = Array.isArray(data) ? data.length : (count || 0);
  return res.status(200).json({
    success: true,
    message: n
      ? ('Turned on ' + n + ' booster services for customers')
      : 'No booster services in DB yet — run a supplier sync first',
    enabled: n
  });
}


/** Pull every available category+source row (paginate — never truncate supplier catalog). */
async function fetchAllCategoryRows() {
  return cachedBoosterRows('categories', async () => {
  // Category discovery must cover the same complete supplier catalogue as
  // service search. A fixed 20,000-row limit silently hid newer categories.
  const pageSize = 1000;
  const perSource = await Promise.all(CUSTOMER_SOURCES.map(async (src) => {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase
        .from('booster_services')
        .select('name, category, source')
        .eq('source', src)
        .order('id', { ascending: true })
        .or('is_available.eq.true,is_available.is.null')
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const batch = Array.isArray(data) ? data : [];
      rows.push(...batch);
      if (batch.length < pageSize) break;
    }
    return rows;
  }));
  return perSource.flat();

  });
}

/** Read the complete customer catalogue in bounded pages, per supplier.
 * Supabase/PostgREST may cap a single response at 1,000 rows. Never use a
 * single large limit for cross-supplier filtering because that truncates
 * later services before platform/category/search filters are applied.
 */
async function fetchAllCustomerServiceRows() {
  return cachedBoosterRows('services', async () => {
  const pageSize = 1000;
  const perSource = await Promise.all(CUSTOMER_SOURCES.map(async (src) => {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase
        .from('booster_services')
        .select('id,service_id,name,category,service_type,supplier_rate_usd,price_ngn,min_quantity,max_quantity,refill,cancel,is_available,source')
        .eq('source', src)
        .order('id', { ascending: true })
        .or('is_available.eq.true,is_available.is.null')
        .not('category', 'ilike', '%telegram premium to any%')
        .not('category', 'ilike', '%telegram stars to any%')
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const batch = Array.isArray(data) ? data : [];
      rows.push(...batch);
      if (batch.length < pageSize) break;
    }
    return rows;
  }));
  return perSource.flat();

  });
}

/** Fetch only likely matches from Supabase before applying canonical platform/category rules. */
async function fetchCatalogCandidateRows({ category, platform, tokens }) {
  const terms = [];
  const selectedKey = boosterCategoryGroupKey(category);
  if (platform && platform !== 'all' && platform !== 'other') {
    const aliases = BOOSTER_PLATFORM_KEYS[platform] || [platform];
    terms.push(aliases.map(x => String(x).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean));
  }
  if (selectedKey) {
    const [, context, actions] = selectedKey.split('|');
    if (context) terms.push([context]);
    for (const action of actions.split('+')) terms.push([action]);
  }
  for (const token of (tokens || [])) {
    const safe = String(token).toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (safe.length >= 2 && !terms.some(group => group.includes(safe))) terms.push([safe]);
  }
  const groups = terms.filter(group => group.length);
  const pageSize = 500;
  const perSource = await Promise.all(CUSTOMER_SOURCES.map(async source => {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
      let query = supabase.from('booster_services')
        .select('id,service_id,name,category,service_type,supplier_rate_usd,price_ngn,min_quantity,max_quantity,refill,cancel,is_available,source')
        .eq('source', source)
        .or('is_available.eq.true,is_available.is.null')
        .not('category', 'ilike', '%telegram premium to any%')
        .not('category', 'ilike', '%telegram stars to any%')
        .order('id', { ascending: true })
        .range(offset, offset + pageSize - 1);
      for (const group of groups) {
        const clauses = group.flatMap(term => [
          'name.ilike.%' + term + '%',
          'category.ilike.%' + term + '%'
        ]);
        query = query.or(clauses.join(','));
      }
      const { data, error } = await query;
      if (error) throw error;
      const batch = Array.isArray(data) ? data : [];
      rows.push(...batch);
      if (batch.length < pageSize) break;
    }
    return rows;
  }));
  return perSource.flat();
}

async function handleCatalog(req, res) {
  // Public to signed-in users — categories + optional services
  const category = (req.query?.category || '').toString().trim();
  const q = (req.query?.q || '').toString().trim().toLowerCase();
  const platform = (req.query?.platform || '').toString().trim().toLowerCase();
  const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(12, parseInt(req.query?.page_size || '48', 10) || 48));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  // Category metadata is needed only for the initial browse screen.
  let categories = [];
  let catRows = [];
  if (!category && !q && (!platform || platform === 'all')) {
    try {
      catRows = await fetchAllCategoryRows();
    } catch (e) {
      return res.status(500).json({ success: false, message: e.message || 'Could not load categories' });
    }
    catRows = (catRows || []).filter(r => !telegramKind(r));
    const categoryGroups = new Map();
    for (const row of catRows) {
      const rawCategory = String(row.category || '').trim();
      const groupKey = boosterServiceCategoryKey(row) || (rawCategory ? ('raw|' + rawCategory.toLowerCase()) : null);
      if (!groupKey) continue;
      if (!categoryGroups.has(groupKey)) {
        categoryGroups.set(groupKey, { name: boosterServiceCategoryLabel(row), count: 0, sources: new Set() });
      }
      const group = categoryGroups.get(groupKey);
      group.count += 1;
      const source = String(row.source || '').toLowerCase();
      if (CUSTOMER_SOURCES.includes(source)) group.sources.add(source);
    }
    categories = Array.from(categoryGroups.values())
      .map(group => ({ name: group.name, count: group.count, sources: Array.from(group.sources).sort() }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  if (!category && !q && (!platform || platform === 'all')) {
    return res.status(200).json({
      success: true,
      mode: 'categories',
      categories,
      total_services: catRows.length,
      total_categories: categories.length
    });
  }

  const tokens = q.split(/[^a-z0-9]+/).filter(t => t.length > 0);

  let rows = [];
  if (tokens.length || platform || category) {
    try {
      rows = await fetchCatalogCandidateRows({ category, platform, tokens });
    } catch (e) {
      return res.status(500).json({ success: false, message: e.message || 'Could not load services' });
    }
  } else {
    const { data, error, count } = await supabase
      .from('booster_services')
      .select('id,service_id,name,category,service_type,supplier_rate_usd,price_ngn,min_quantity,max_quantity,refill,cancel,is_available,source', { count: 'exact' })
      .in('source', CUSTOMER_SOURCES)
      .not('category', 'ilike', '%telegram premium to any%')
      .not('category', 'ilike', '%telegram stars to any%')
      .or('is_available.eq.true,is_available.is.null')
      .order('price_ngn', { ascending: true })
      .range(from, to);
    if (error) return res.status(500).json({ success: false, message: error.message });
    rows = data || [];
    rows = rows.filter(s => !telegramKind(s)).map(s => ({
      ...s,
      price_ngn: floorSellNgn(s.price_ngn, s.service_id)
    }));
    return res.status(200).json({
      success: true,
      mode: 'services',
      category: category || null,
      categories,
      data: rows,
      page,
      page_size: pageSize,
      total: count ?? rows.length
    });
  }

  rows = rows.filter(s => !telegramKind(s)).sort((a, b) => Number(a.price_ngn || 0) - Number(b.price_ngn || 0) || String(a.source || '').localeCompare(String(b.source || '')) || String(a.service_id || '').localeCompare(String(b.service_id || ''), undefined, { numeric: true }));

  if (tokens.length) {
    rows = rows.filter(s => {
      const hay = `${s.name || ''} ${s.category || ''} ${s.service_id || ''}`.toLowerCase();
      return tokens.every(t => searchTokenMatches(t, hay));
    });
  }
  if (platform) {
    rows = rows.filter(s => platform === 'other'
      ? !boosterServicePlatform(s)
      : boosterServicePlatform(s) === platform);
  }
  if (category) {
    rows = rows.filter(s => {
      const serviceKey = boosterServiceCategoryKey(s);
      const selectedKey = boosterCategoryGroupKey(category);
      if (serviceKey && selectedKey) return serviceKey === selectedKey;
      return boosterCategoryMatches(category, s.category);
    });
  }

  if (tokens.length || platform || category) {
    const totalMatched = rows.length;
    rows = rows.slice(from, from + pageSize);
    rows = rows.map(s => ({
      ...s,
      price_ngn: floorSellNgn(s.price_ngn, s.service_id)
    }));
    return res.status(200).json({
      success: true,
      mode: 'services',
      category: category || null,
      categories,
      data: rows,
      page,
      page_size: pageSize,
      total: totalMatched
    });
  }

  // Enforce ₦200 floor on every service shown to users (old DB rows included)
  rows = rows.map(s => ({
    ...s,
    price_ngn: floorSellNgn(s.price_ngn, s.service_id)
  }));

  return res.status(200).json({
    success: true,
    mode: 'services',
    category: category || null,
    categories,
    data: rows,
    page,
    page_size: pageSize,
    total: count ?? rows.length
  });
}

/**
 * Telegram shop catalog (SMMKings). Returns ONLY the two supported categories:
 *   "Buy Telegram Premium to any @user" -> premium[]  (fixed price per subscription)
 *   "Buy Telegram Stars to any @user"   -> stars[]    (price per 1k stars)
 */
async function handleTelegramShop(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });

  const { data, error } = await supabase
    .from('booster_services')
    .select('service_id,name,category,price_ngn,min_quantity,max_quantity,is_available')
    .eq('source', TELEGRAM_SOURCE)
    .limit(2000);
  if (error) {
    return res.status(500).json({ success: false, message: 'Could not load Telegram packages' });
  }

  const out = { premium: [], stars: [] };
  for (const s of (data || [])) {
    if (s.is_available === false) continue;
    const price = Math.ceil(Number(s.price_ngn) || 0);
    if (price <= 0) continue;
    const kind = telegramKind(s);
    if (!kind) continue;
    if (kind === 'premium') {
      out.premium.push({
        service_id: String(s.service_id),
        name: s.name,
        months: telegramMonths(s.name),
        min_quantity: 1,
        max_quantity: 1,
        price_ngn: price,
        pricing: 'fixed',
        kind: 'premium'
      });
    } else if (kind === 'stars') {
      out.stars.push({
        service_id: String(s.service_id),
        name: 'Telegram Stars',
        min_quantity: Math.max(1, Number(s.min_quantity) || 1),
        max_quantity: Math.max(50, Number(s.max_quantity) || 1000000),
        price_ngn: price,
        pricing: 'per_1k',
        kind: 'stars'
      });
    }
  }
  out.premium.sort((a, b) => (a.months ?? 999) - (b.months ?? 999) || a.price_ngn - b.price_ngn);
  out.stars.sort((a, b) => a.price_ngn - b.price_ngn);
  return res.status(200).json({ success: true, data: out });
}

let owletServiceCache = { at: 0, list: [] };

const panelServiceCaches = {};
async function loadPanelServicesLive(source = STORE_SOURCE) {
  const src = normalizePanelSource(source);
  const now = Date.now();
  const cached = panelServiceCaches[src] || { at: 0, list: [] };
  if (cached.list.length && now - cached.at < 10 * 60 * 1000) return cached.list;
  const live = await owletCall({ action: 'services' }, 25000, src);
  if (!live.ok || live.json?.error || !Array.isArray(live.json)) {
    const reason = String(live.json?.error || live.json?.message || (src.toUpperCase() + ' service catalogue is unavailable'));
    throw new Error(reason);
  }
  const list = live.json;
  if (list.length) panelServiceCaches[src] = { at: now, list };
  return list;
}
async function loadOwletServicesLive() {
  return loadPanelServicesLive(STORE_SOURCE);
}

async function resolveOwletServiceId(storedId, name, source = STORE_SOURCE) {
  const id = String(storedId || '').trim();
  const list = await loadPanelServicesLive(source);
  if (!list.length) return id;
  if (list.some((s) => String(s.service) === id)) return id;
  const want = String(name || '').trim().toLowerCase();
  if (want) {
    const exact = list.find((s) => String(s.name || '').trim().toLowerCase() === want);
    if (exact) return String(exact.service);
  }
  // Never send an obsolete service ID, or a fuzzy name match that may select
  // a different package. A stale catalogue entry must fail closed.
  return null;
}


function japCustomFieldsForService(service){
  const descriptor=(String(service?.service_type||'')+' '+String(service?.name||'')).toLowerCase(),fields=[];
  const add=(key,label,required=true)=>fields.push({key,label,required});
  if(/subscription/.test(descriptor)){add('username','username');add('min','minimum quantity');add('max','maximum quantity');add('posts','posts per cycle');add('delay','delay');add('expiry','expiry',false);}
  if(/comment likes|likes.*comments?/.test(descriptor))add('username','username');
  if(/drip.?feed/.test(descriptor)){add('runs','runs');add('interval','interval');}
  if(/custom.?comments?|comments?.?custom/.test(descriptor)||(/\bcustom\b/.test(descriptor)&&/comment/.test(descriptor)))add('comments','custom comments');
  if(/custom list mentions|custom usernames|usernames list/.test(descriptor))add('usernames','usernames');
  if(/mentions with hashtags|hashtags list/.test(descriptor))add('hashtags','hashtags');
  if(/\bkeywords?\b/.test(descriptor))add('keywords','keywords');
  if(/mentions? hashtag|hashtag to scrape|hashtag service/.test(descriptor))add('hashtag','hashtag');
  if(/media likers|likers from media/.test(descriptor))add('media','media URL');
  if(/poll comment replies|poll replies|answer number/.test(descriptor))add('answer_number','poll answer number');
  if(!fields.some(f=>f.key==='username')&&/\busername\b/.test(descriptor)&&!/usernames|custom username/.test(descriptor))add('username','username');
  return fields;
}
function japCustomFieldForService(service){return japCustomFieldsForService(service).find(f=>f.key==='comments')||japCustomFieldsForService(service)[0]||null;}

const boosterRecommendationRankCache = new Map();

async function handleRecommendations(req, res) {
  // Recommendations must never be served from an HTTP/CDN cache. The final
  // availability check below also protects against the in-memory catalogue cache.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const category = String(req.query?.category || '').trim();
  const platform = String(req.query?.platform || '').trim().toLowerCase();
  if (!category || !platform || platform === 'all') {
    return res.status(200).json({ success: true, data: [] });
  }

  const selectedKey = boosterCategoryGroupKey(category);
  const rankCacheKey = platform + '|' + selectedKey;
  const cachedRank = boosterRecommendationRankCache.get(rankCacheKey);
  let ranked = cachedRank && cachedRank.expiresAt > Date.now() ? cachedRank.data : null;

  if (!ranked) {
    const selectedKey = boosterCategoryGroupKey(category);
    let serviceRows = [];
    try {
      // Use the complete available customer catalogue. The previous candidate
      // lookup combined several text-search clauses before canonical matching,
      // which could omit valid services whose names/categories use different wording.
      serviceRows = await fetchAllCustomerServiceRows();
    } catch (serviceError) {
      console.error('[booster recommendations] service lookup failed', serviceError.message);
      return res.status(500).json({ success: false, message: 'Recommendations are temporarily unavailable.' });
    }
  
    const candidates = (serviceRows || []).filter(service => {
      if (telegramKind(service) || boosterServicePlatform(service) !== platform) return false;
      const serviceKey = boosterServiceCategoryKey(service);
      return selectedKey && serviceKey
        ? serviceKey === selectedKey
        : boosterCategoryMatches(category, service.category);
    });
    if (!candidates.length) return res.status(200).json({ success: true, data: [] });
  
    // Match history by BOTH supplier and service ID. IDs can overlap between panels.
    const candidatesBySource = new Map();
    for (const service of candidates) {
      const source = String(service.source || '').trim().toLowerCase();
      if (!CUSTOMER_SOURCES.includes(source)) continue;
      if (!candidatesBySource.has(source)) candidatesBySource.set(source, new Set());
      candidatesBySource.get(source).add(String(service.service_id));
    }
  
    const now = Date.now();
    const stats = new Map();
    const pageSize = 1000;
    const idBatchSize = 150;
  
    // Recommendation ranking uses a rolling 60-day window. Scanning lifetime
    // order history on every cold serverless instance made this endpoint slow.
    // Keep pagination within the bounded window so high-volume categories remain accurate.
    for (const [source, idSet] of candidatesBySource.entries()) {
      const ids = [...idSet];
      for (let batchStart = 0; batchStart < ids.length; batchStart += idBatchSize) {
        const idBatch = ids.slice(batchStart, batchStart + idBatchSize);
        for (let offset = 0; ; offset += pageSize) {
          const { data: orders, error: orderError } = await supabase
            .from('booster_orders')
            .select('source,service_id,created_at,refund_ngn')
            .eq('source', source)
            .in('service_id', idBatch)
            .ilike('status', 'completed')
            .gte('created_at', new Date(now - 60 * 24 * 60 * 60 * 1000).toISOString())
            .order('created_at', { ascending: false })
            .range(offset, offset + pageSize - 1);
  
          if (orderError) {
            console.error('[booster recommendations] order stats lookup failed', orderError.message);
            return res.status(500).json({ success: false, message: 'Recommendations are temporarily unavailable.' });
          }
  
          const batch = Array.isArray(orders) ? orders : [];
          for (const order of batch) {
            if (Number(order.refund_ngn || 0) > 0) continue;
            const key = source + '|' + String(order.service_id || '');
            const createdAt = Date.parse(order.created_at || '');
            const entry = stats.get(key) || { completed: 0, recent60: 0, recent14: 0, latest: 0 };
            entry.completed += 1;
            if (Number.isFinite(createdAt)) {
              entry.latest = Math.max(entry.latest, createdAt);
              const age = now - createdAt;
              if (age <= 60 * 24 * 60 * 60 * 1000) entry.recent60 += 1;
              if (age <= 14 * 24 * 60 * 60 * 1000) entry.recent14 += 1;
            }
            stats.set(key, entry);
          }
  
          if (batch.length < pageSize) break;
        }
      }
    }
  
    // Build category-level evidence across suppliers and closely related service
    // variants. A candidate still needs at least one completed, non-refunded
    // order of its own; category evidence can then lift it when related variants
    // demonstrate repeat demand. Exact-service evidence remains weighted higher.
    const categoryStats = new Map();
    for (const service of candidates) {
      const exactKey = String(service.source || '').trim().toLowerCase() + '|' + String(service.service_id);
      const metric = stats.get(exactKey);
      const groupKey = boosterServiceCategoryKey(service);
      if (!metric || !groupKey) continue;
      const group = categoryStats.get(groupKey) || { completed: 0, recent60: 0, recent14: 0, latest: 0 };
      group.completed += metric.completed;
      group.recent60 += metric.recent60;
      group.recent14 += metric.recent14;
      group.latest = Math.max(group.latest, metric.latest);
      categoryStats.set(groupKey, group);
    }
  
    ranked = candidates
      .map(service => {
        const key = String(service.source || '').trim().toLowerCase() + '|' + String(service.service_id);
        const metric = stats.get(key);
        const group = categoryStats.get(boosterServiceCategoryKey(service));
        // Never recommend an unproven individual package. If it has at least one
        // completed order, allow related variants in the same canonical
        // platform/action category to contribute toward the two-order threshold.
        if (!metric || metric.completed < 1 || (!group || group.completed < 2)) return null;
        const exactQualified = metric.completed >= 2;
        const score =
          metric.completed * 2 +
          group.completed * 0.35 +
          metric.recent60 * 0.75 +
          metric.recent14 * 1.25 +
          group.recent60 * 0.15 +
          group.recent14 * 0.25;
        return { service, metric, group, exactQualified, score };
      })
      .filter(Boolean)
      .sort((a, b) =>
        Number(b.exactQualified) - Number(a.exactQualified) ||
        b.score - a.score ||
        b.metric.completed - a.metric.completed ||
        b.metric.latest - a.metric.latest ||
        String(a.service.name || '').localeCompare(String(b.service.name || ''))
      )
      .map(item => ({
        ...item.service,
        price_ngn: floorSellNgn(item.service.price_ngn, item.service.service_id)
      }));
  
      // Cache only the ranking inputs. Live availability is still checked below
    // on every request, so hidden or disabled services are never served stale.
    if (boosterRecommendationRankCache.size > 100) {
      const oldestKey = boosterRecommendationRankCache.keys().next().value;
      if (oldestKey) boosterRecommendationRankCache.delete(oldestKey);
    }
    boosterRecommendationRankCache.set(rankCacheKey, { data: ranked, expiresAt: Date.now() + 5 * 60 * 1000 });
  }

  // Check candidates in ranked batches and stop once four live services are
  // confirmed. This avoids a large availability query for every ranked item.
  const currentlyAvailable = [];
  for (let start = 0; start < ranked.length && currentlyAvailable.length < 4; start += 40) {
    const batch = ranked.slice(start, start + 40);
    const bySource = new Map();
    for (const item of batch) {
      const source = String(item.source || '').trim().toLowerCase();
      if (!CUSTOMER_SOURCES.includes(source)) continue;
      if (!bySource.has(source)) bySource.set(source, []);
      bySource.get(source).push(String(item.service_id));
    }
    const available = new Set();
    for (const [source, ids] of bySource.entries()) {
      const { data: rows, error } = await supabase
        .from('booster_services')
        .select('source,service_id')
        .eq('source', source)
        .in('service_id', ids)
        .or('is_available.eq.true,is_available.is.null');
      if (error) {
        console.error('[booster recommendations] live availability check failed', error.message);
        return res.status(500).json({ success: false, message: 'Recommendations are temporarily unavailable.' });
      }
      for (const row of (rows || [])) {
        available.add(String(row.source || '').trim().toLowerCase() + '|' + String(row.service_id));
      }
    }
    for (const item of batch) {
      const key = String(item.source || '').trim().toLowerCase() + '|' + String(item.service_id);
      if (available.has(key)) currentlyAvailable.push(item);
      if (currentlyAvailable.length === 4) break;
    }
  }
  return res.status(200).json({ success: true, data: currentlyAvailable });
}

async function handleServiceQuote(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });
  const serviceId = String(req.query?.service_id || '').trim();
  const source = normalizePanelSource(req.query?.source || '');
  if (!serviceId || !isCustomerSource(source)) return res.status(400).json({ success: false, message: 'Invalid booster service.' });
  const { data, error } = await supabase.from('booster_services')
    .select('service_id,name,source,price_ngn,min_quantity,max_quantity,is_available')
    .eq('service_id', serviceId).eq('source', source).maybeSingle();
  if (error || !data) return res.status(404).json({ success: false, message: 'This service is no longer available.' });
  if (data.is_available === false) return res.status(409).json({ success: false, message: 'This service is temporarily unavailable.' });
  const price = floorSellNgn(data.price_ngn, data.service_id);
  if (!(price > 0)) return res.status(409).json({ success: false, message: 'Current service pricing is unavailable.' });
  const maxQuantity = Math.max(1, Number(data.max_quantity) || 1000000);
  let minQuantity = Math.max(200, Number(data.min_quantity) || 1);
  if (minQuantity > maxQuantity) minQuantity = maxQuantity;
  return res.status(200).json({ success: true, data: {
    service_id: String(data.service_id), source: data.source, name: data.name,
    price_ngn: price, min_quantity: minQuantity, max_quantity: maxQuantity
  }});
}

async function handleCouponQuote(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const subtotal = Number(body.subtotal || 0);
  const quote = await quoteCoupon(supabase, {
    code: body.coupon_code || body.code,
    userId: userGate.user.id,
    subtotal,
    appliesTo: 'boosters'
  });
  if (!quote.ok) return res.status(400).json({ success: false, message: quote.message || 'Coupon could not be applied.' });
  return res.status(200).json({
    success: true,
    code: quote.code,
    discount: quote.discount,
    subtotal: quote.subtotal,
    final_total: quote.finalTotal
  });
}

async function handleOrder(req, res) {
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const serviceId = String(body.service_id || body.service || '').trim();
  let link = String(body.link || '').trim();
  let quantity = Math.max(1, parseInt(body.quantity, 10) || 0);

  if (!serviceId || !quantity) {
    return res.status(400).json({ success: false, message: 'Please select a service and enter a valid quantity.' });
  }
  if (!/^https?:\/\//i.test(link) && !link.includes('.') && !link.startsWith('@')) {
    // allow @handles and bare domains/usernames common for SMM
  }

  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });
  const user = userGate.user;

  // Prefer explicit source from client (avoids jap/casper service_id collisions)
  const requestedSource = body.source ? normalizePanelSource(body.source) : null;
  const requestedSmmkings = requestedSource === TELEGRAM_SOURCE;
  let svcQuery = supabase
    .from('booster_services')
    .select('*')
    .eq('service_id', serviceId);
  if (requestedSmmkings) {
    svcQuery = svcQuery.eq('source', TELEGRAM_SOURCE);
  } else if (requestedSource && isCustomerSource(requestedSource)) {
    svcQuery = svcQuery.eq('source', requestedSource);
  } else {
    svcQuery = svcQuery.in('source', CUSTOMER_SOURCES);
  }
  const { data: svcRows, error: sErr } = await svcQuery.limit(5);
  const service = Array.isArray(svcRows)
    ? (svcRows.find(r => r.is_available !== false) || svcRows[0])
    : null;

  // Every SMMKings Telegram category is part of the Telegram Shop. Only
  // Premium and Stars have fixed/dedicated pricing and username normalization.
  const tgKind = requestedSmmkings && service ? telegramKind(service) : null;
  const isTg = !!tgKind;
  if (sErr || !service) {
    return res.status(404).json({ success: false, message: 'Service not found or unavailable' });
  }

  // Telegram: always send the supplier https://t.me/username (any input format is normalized)
  if (isTg) {
    link = normalizeTelegramLink(link);
    if (!link) {
      return res.status(400).json({ success: false, message: 'Enter a valid Telegram username (e.g. @username)' });
    }
  }

  if (service.is_available === false) {
    return res.status(400).json({ success: false, message: 'This service is temporarily unavailable' });
  }

  const orderSource = normalizePanelSource(service.source || STORE_SOURCE);
  if (!isCustomerSource(orderSource)) {
    return res.status(400).json({ success: false, message: 'This package is unavailable.' });
  }
  // Telegram has no service-specific fields (the "subscription" regex must not trigger on Premium)
  const customFields=isTg?[]:japCustomFieldsForService(service),customValues={};
  for(const field of customFields){const value=String(body[field.key]||'').trim();if(field.required&&!value)return res.status(400).json({success:false,message:'Please enter '+field.label+' before placing this order.'});if(value)customValues[field.key]=value;}
  if(!link&&customValues.username)link=customValues.username;
  if(!link)return res.status(400).json({success:false,message:'Please enter the profile or content link.'});
  if(Object.prototype.hasOwnProperty.call(customValues,'comments')){quantity=String(customValues.comments).split(/\r?\n/).map(line=>line.trim()).filter(Boolean).length;if(quantity<1)return res.status(400).json({success:false,message:'Enter at least one non-empty comment.'});}
  if(customValues.answer_number&&!/^\d+$/.test(customValues.answer_number))return res.status(400).json({success:false,message:'Enter a valid poll answer number.'});
  for(const key of ['min','max','posts','delay','runs','interval'])if(customValues[key]&&(!/^\d+$/.test(customValues[key])||Number(customValues[key])<1))return res.status(400).json({success:false,message:'Check the '+key+' value and try again.'});
  if(customValues.min&&customValues.max&&Number(customValues.min)>Number(customValues.max))return res.status(400).json({success:false,message:'Minimum quantity cannot exceed maximum quantity.'});
  // Telegram Premium is always exactly one subscription
  if (tgKind === 'premium') quantity = 1;
  const supplierMin=Number(service.min_quantity)||1;let maxQ=Number(service.max_quantity)||1000000;if(maxQ<1)maxQ=1000000;
  const isCustomCommentsOrder=Object.prototype.hasOwnProperty.call(customValues,'comments');
  let minQ=(isCustomCommentsOrder||isTg)?Math.max(1,supplierMin):Math.max(200,supplierMin);if(minQ>maxQ)minQ=maxQ;
  if(quantity<minQ||quantity>maxQ)return res.status(400).json({success:false,message:'Quantity must be between '+minQ.toLocaleString()+' and '+maxQ.toLocaleString()});

  // price_ngn is selling rate per 1000 units (SMM standard)
  // Listed rate never below ₦200 even if DB still has old cheap rows
  const ratePer1k = floorSellNgn(service.price_ngn, service.service_id);
  if (ratePer1k <= 0) {
    return res.status(400).json({ success: false, message: 'Service price not configured' });
  }
  // The comment-order flag was calculated above and is reused for pricing.
  const perUnitNgn = Math.max(MIN_SELL_PRICE_NGN, Math.ceil(ratePer1k / 1000));
  const dripRuns = Math.max(1, parseInt(customValues.runs, 10) || 1);
  // Telegram Premium: price_ngn is the price of one subscription (not per 1k)
  const subtotalNgn = tgKind === 'premium'
    ? Math.max(MIN_SELL_PRICE_NGN, Math.ceil(Number(service.price_ngn) || 0))
    : isCustomCommentsOrder
      ? perUnitNgn * quantity
      : Math.max(MIN_SELL_PRICE_NGN, Math.ceil((ratePer1k / 1000) * quantity * dripRuns));
  if (subtotalNgn < 1) {
    return res.status(400).json({ success: false, message: 'Order total too low' });
  }
  let couponQuote = null;
  let couponDiscount = 0;
  const couponCode = String(body.coupon_code || '').trim();
  if (couponCode) {
    couponQuote = await quoteCoupon(supabase, {
      code: couponCode,
      userId: user.id,
      subtotal: subtotalNgn,
      appliesTo: 'boosters'
    });
    if (!couponQuote.ok) {
      return res.status(400).json({ success: false, message: couponQuote.message || 'Coupon could not be applied.' });
    }
    couponDiscount = Math.min(subtotalNgn, Number(couponQuote.discount) || 0);
  }
  // Never submit a free supplier order. A coupon must leave at least ₦1 payable.
  const totalNgn = Math.max(0, subtotalNgn - couponDiscount);
  if (totalNgn < 1) {
    return res.status(400).json({ success: false, message: 'This coupon cannot reduce a booster order to zero.' });
  }

  // Validate the selected supplier's live catalogue BEFORE charging the wallet.
  // This prevents stale JAP/Casper service IDs from causing a debit/refund cycle.
  let liveServiceId;
  try {
    liveServiceId = await resolveOwletServiceId(serviceId, service.name, orderSource);
  } catch (e) {
    console.error('[booster order] supplier catalogue unavailable', { source: orderSource, reason: String(e?.message || e).slice(0, 240) });
    return res.status(503).json({
      success: false,
      message: 'This boost supplier is temporarily unavailable. Your wallet has not been charged. Please try again shortly.'
    });
  }
  if (!liveServiceId) {
    await supabase.from('booster_services')
      .update({ is_available: false, updated_at: new Date().toISOString() })
      .eq('source', orderSource)
      .eq('service_id', serviceId);
    return res.status(409).json({
      success: false,
      message: 'This package has changed at the supplier and is temporarily unavailable. Your wallet has not been charged. Please choose another package.'
    });
  }

  const { data: profile, error: pErr } = await supabase
    .from('profiles')
    .select('id, balance, balance_usd, customer_id')
    .eq('id', user.id)
    .maybeSingle();

  if (pErr || !profile) {
    return res.status(400).json({ success: false, message: 'Could not load your profile' });
  }

  const debit = await debitWallet(supabase, user.id, totalNgn);
  if (!debit.ok) {
    return res.status(402).json({
      success: false,
      message: debit.message || 'Insufficient combined wallet balance.',
      required: totalNgn,
      balance_ngn: debit.balance_ngn,
      balance_usd: debit.balance_usd
    });
  }
  const originalBalance = Number(profile.balance || 0);
  const originalBalanceUsd = Number(profile.balance_usd || 0);
  const newBalance = debit.balance_ngn;
  const newBalanceUsd = debit.balance_usd;
  const walletDebitId = debit.wallet_debit_id;

  async function restoreWallet() {
    const refund = await refundWalletDebit(supabase, user.id, walletDebitId);
    if (!refund.ok) {
      console.error('[booster order] exact wallet refund failed', {
        userId: user.id, debitId: walletDebitId, error: refund.error || refund.message
      });
      return false;
    }
    return true;
  }

  // Submit only the service ID validated against this supplier's live catalogue.
  const supplierPayload = { action: 'add', service: liveServiceId, link, quantity: String(quantity) };
  // Forward only recognized service-specific fields to the order provider.
  for (const field of customFields) if (customValues[field.key]) supplierPayload[field.key] = customValues[field.key];
  const { ok, status, json } = await owletCall(supplierPayload, 25000, orderSource);

  if (!ok || json?.error || !json?.order) {
    await restoreWallet();
    const rawErr = String(json?.error || json?.message || '');
    console.error('[booster order] provider rejected order', { serviceId, source: orderSource, reason: rawErr.slice(0, 300) });
    const errMsg = /active order.*this link|active order with this link|wait until order.*completed/i.test(rawErr)
      ? "You can't place another similar order using the same link. Please wait until your first order is completed. Your balance was restored."
      : /not enough funds on balance|insufficient.*balance/i.test(rawErr)
        ? 'Sorry, your order couldn’t be completed due to insufficient funds. Your full payment has been refunded. Please contact our support team for assistance.'
        : /incorrect service|service.*not found|invalid service/i.test(rawErr)
          ? 'This package is temporarily unavailable. Your balance was restored.'
          : 'We could not place this order right now. Your balance was restored. Please try again or choose another package.';
    return res.status(502).json({ success: false, message: errMsg });
  }

  const supplierOrderId = String(json.order);
  if (couponQuote && couponDiscount > 0) {
    await redeemCoupon(supabase, {
      couponId: couponQuote.coupon.id,
      userId: user.id,
      orderRef: supplierOrderId,
      amountSaved: couponDiscount
    });
  }
  const nowIso = new Date().toISOString();
  // Snapshot the supplier catalogue cost at purchase time. Rates are USD per
  // 1,000 units, except Telegram Premium which is priced per subscription.
  const supplierRateUsd = Number(service.supplier_rate_usd || 0);
  const supplierCostQuantity = isCustomCommentsOrder ? quantity : quantity * dripRuns;
  const supplierCostUsd = supplierRateUsd > 0
    ? (tgKind === 'premium' ? supplierRateUsd : supplierRateUsd * supplierCostQuantity / 1000)
    : null;
  const orderRow = {
    user_id: user.id,
    customer_id: profile.customer_id || null,
    source: orderSource,
    supplier_order_id: supplierOrderId,
    service_id: liveServiceId,
    service_name: service.name,
    category: service.category || null,
    link,
    quantity,
    charge_usd: null,
    price_ngn: totalNgn,
    wallet_debit_id: walletDebitId,
    rate_per_1k: ratePer1k,
    status: 'Pending',
    start_count: null,
    remains: null,
    raw: {
      ...(json && typeof json === 'object' ? json : {}),
      _mj_supplier_cost_usd: supplierCostUsd,
      _mj_supplier_rate_usd: supplierRateUsd > 0 ? supplierRateUsd : null,
      _mj_supplier_cost_currency: 'USD',
      _mj_supplier_cost_basis: tgKind === 'premium' ? 'per_subscription' : 'per_1000',
      _mj_coupon_code: couponQuote ? couponQuote.code : null,
      _mj_coupon_discount_ngn: couponDiscount,
      _mj_coupon_subtotal_ngn: subtotalNgn
    },
    created_at: nowIso,
    updated_at: nowIso
  };

  // MUST persist — history depends on this. Retry with fewer columns if schema is thin.
  let saved = null;
  let saveErrMsg = null;
  {
    let ins = await supabase
      .from('booster_orders')
      .insert(orderRow)
      .select('id, supplier_order_id, service_name, quantity, price_ngn, status, link, created_at, user_id, customer_id')
      .maybeSingle();

    if (ins.error && /category.*column|column.*category/i.test(ins.error.message || '')) {
      // Existing booster_orders schema does not expose category. Retry without that
      // optional field before falling back to a reduced legacy row.
      const compatibleRow = { ...orderRow };
      delete compatibleRow.category;
      ins = await supabase
        .from('booster_orders')
        .insert(compatibleRow)
        .select('id, supplier_order_id, service_name, quantity, price_ngn, status, link, created_at, user_id, customer_id')
        .maybeSingle();
    }

    if (ins.error) {
      console.error('[owlet order] booster_orders insert failed; retrying with compatible columns:', ins.error.message);
      const minimal = {
        user_id: user.id,
        customer_id: profile.customer_id || null,
        source: orderSource,
        supplier_order_id: supplierOrderId,
        service_id: serviceId,
        service_name: service.name,
        link,
        quantity,
        price_ngn: totalNgn,
        wallet_debit_id: walletDebitId,
        status: 'Pending',
        created_at: nowIso
      };
      ins = await supabase
        .from('booster_orders')
        .insert(minimal)
        .select('id, supplier_order_id, service_name, quantity, price_ngn, status, link, created_at, user_id, customer_id')
        .maybeSingle();
      if (ins.error) {
        saveErrMsg = ins.error.message;
        console.error('[owlet order] minimal insert also failed:', ins.error.message);
      } else {
        saved = ins.data;
      }
    } else {
      saved = ins.data;
    }
  }

  // If DB save failed after supplier accepted, still return success but flag it —
  // do NOT refund (supplier already charged). Admin can reconcile via supplier_order_id.
  try {
    await supabase.from('transactions').insert({
      user_id: user.id,
      customer_id: profile.customer_id || null,
      type: isTg ? 'telegram' : 'booster',
      category: isTg ? 'telegram' : 'booster',
      title: service.name || (isTg ? 'MJ Telegram' : 'MJ Booster'),
      subtitle: `${quantity.toLocaleString()} · ${link.slice(0, 60)}`,
      amount: `₦${totalNgn.toLocaleString()}`,
      amount_ngn: debit.ngn_debited,
      amount_usd: debit.usd_debited,
      external_reference: String(walletDebitId),
      status: 'completed',
      created_at: nowIso
    });
  } catch (e) {
    console.warn('[owlet order] transactions insert:', e?.message || e);
  }

  // Best-effort status pull
  let statusData = null;
  try {
    const st = await owletCall({ action: 'status', order: supplierOrderId }, 12000, orderSource);
    if (st.ok && st.json && !st.json.error) {
      statusData = st.json;
      if (saved?.id || supplierOrderId) {
        await supabase.from('booster_orders').update({
          status: st.json.status || 'Pending',
          start_count: st.json.start_count != null ? String(st.json.start_count) : null,
          remains: st.json.remains != null ? String(st.json.remains) : null,
          charge_usd: st.json.charge ? Number(st.json.charge) : null,
          updated_at: new Date().toISOString()
        }).eq('supplier_order_id', supplierOrderId);
      }
    }
  } catch (_) {}

  if (saveErrMsg) {
    return res.status(200).json({
      success: true,
      message: 'Boost order placed. History may take a moment to appear.',
      warning: saveErrMsg,
      order: { supplier_order_id: supplierOrderId, service_name: service.name, quantity, price_ngn: totalNgn, status: 'Pending', link },
      supplier_order_id: supplierOrderId,
      new_balance: newBalance,
      new_balance_usd: newBalanceUsd,
      ngn_debited: debit.ngn_debited,
      usd_debited: debit.usd_debited,
      status: statusData,
      history_saved: false
    });
  }

  await notifyUserPush(
    userGate.user.id,
    isTg ? 'Telegram order placed' : 'Boost order placed',
    (service?.name || 'Order') + ' is processing.',
    isTg ? '/telegram.html' : '/mj-boosters.html',
    isTg ? 'telegram' : 'booster'
  );
  try {
    const cust = (userGate.profile && userGate.profile.customer_id) || userGate.user.id.slice(0, 8);
    await sendPushToAdmins(supabase, {
      title: isTg ? 'New Telegram order' : 'New boost order',
      body: String(cust) + ' · ' + (service?.name || 'order') + (quantity ? (' ×' + quantity) : '') + ' · ₦' + Number(totalNgn || 0).toLocaleString(),
      url: '/admin.html',
      type: 'admin_sale'
    });
  } catch (_) {}
  return res.status(200).json({
    success: true,
    message: 'Boost order placed successfully',
    order: saved || orderRow,
    supplier_order_id: supplierOrderId,
    new_balance: newBalance,
    new_balance_usd: newBalanceUsd,
    ngn_debited: debit.ngn_debited,
    usd_debited: debit.usd_debited,
    status: statusData,
    history_saved: true
  });
}

// If Owlet's own status for an order flips to Canceled/Refunded/Failed
// *after* it was already accepted (discovered here, during a later status
// poll — not via the customer manually cancelling, which is handled
// separately in handleCancel), the customer's wallet was never being
// credited back — only the status text updated. This is the fix: refund
// automatically the first time we observe that transition, and never
// again for the same order (guarded by only firing when the OLD status
// wasn't already terminal, so re-polling an already-refunded order is a
// no-op instead of a double-refund).
/**
 * Credit the user when Owlet cancels/fails OR ends as Partial.
 * Partial: refund only the undelivered share (remains / quantity * price_ngn),
 * matching supplier behaviour. Idempotent via refund_ngn on the order row.
 */
async function refundIfSupplierFailed(order, oldStatus, newStatus) {
  const newS = String(newStatus || '');
  // Idempotency is enforced by refund_ngn plus the order-keyed database credit ledger.
  // Do not block supplier-approved refunds just because the local status was already terminal.
  const alreadyRefunded = Number(order.refund_ngn) > 0;
  if (alreadyRefunded) return 0;

  const isFailed = /canceled|cancelled|refunded|failed/i.test(newS);
  const isPartial = /partial/i.test(newS);
  if (!isFailed && !isPartial) return 0;
  if (!order.user_id || !(Number(order.price_ngn) > 0)) return 0;

  const qty = Math.max(0, Number(order.quantity) || 0);
  const price = Number(order.price_ngn) || 0;
  let remains = order.remains != null && order.remains !== '' ? Number(order.remains) : NaN;
  if (Number.isNaN(remains) && isPartial && qty > 0) {
    if (order.delivered != null) remains = Math.max(0, qty - Number(order.delivered));
  }

  let refunded = 0;
  let subtitle = '';
  if (isPartial && qty > 0) {
    // Partial = closed: pay only for delivered units; refund the rest of wallet charge
    if (Number.isNaN(remains)) {
      console.warn('[owlet refund] Partial without remains, skip auto refund', order.supplier_order_id);
      return 0;
    }
    remains = Math.min(qty, Math.max(0, remains));
    const delivered = Math.max(0, qty - remains);
    if (remains <= 0) {
      // Fully delivered under partial label — nothing to refund
      return 0;
    }
    // Exact share of what was NOT delivered
    refunded = Math.round((remains / qty) * price);
    if (refunded < 1 && remains > 0 && price > 0) refunded = 1;
    if (refunded > price) refunded = price;
    // Never refund more than undelivered share (guard float edge)
    const maxUndeliveredShare = price - Math.floor((delivered / qty) * price);
    if (maxUndeliveredShare >= 0 && refunded > maxUndeliveredShare + 1) refunded = Math.max(0, maxUndeliveredShare);
    subtitle = `Order #${order.supplier_order_id} partial · ${delivered.toLocaleString()}/${qty.toLocaleString()} delivered · ${remains.toLocaleString()} left · ₦${refunded.toLocaleString()} refunded`;
  } else if (isFailed) {
    refunded = price;
    subtitle = `Order #${order.supplier_order_id} cancelled · full balance restored`;
  } else if (isPartial) {
    console.warn('[owlet refund] Partial without remains, skip auto refund', order.supplier_order_id);
    return 0;
  }

  if (!(refunded > 0)) return 0;

  // Atomic, order-keyed refund credit. This does not depend on a recent wallet_debits timestamp.
  const { data: creditResult, error: creditErr } = await supabase.rpc('credit_booster_order_refund', {
    p_order_id: order.id,
    p_amount: refunded,
    p_reason: isPartial ? 'supplier_partial_refund' : 'supplier_cancel_or_failure_refund'
  });
  if (creditErr) {
    console.error('[booster refund] atomic credit failed', creditErr.message);
    return 0;
  }
  if (!creditResult || creditResult.credited !== true) {
    // Idempotency ledger already contains this order. Never create a second wallet credit.
    return 0;
  }

  // The database RPC credits the exact debit, updates the order, and writes
  // the refund transaction atomically. Do not repeat those writes here.

  order.refund_ngn = refunded;
  return refunded;
}

async function handleMyOrders(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });

  try {
    const rl = rateLimit(req, { limit: 30, windowMs: 60_000, suffix: 'my_orders' });
    applyRateLimitHeaders(res, rl);
    if (!rl.ok) return res.status(rl.status).json({ success: false, message: rl.message });
  } catch (_) {}

  const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
  const pageSize = Math.min(50, Math.max(10, parseInt(req.query?.page_size || '20', 10) || 20));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  // Telegram history only needs a small, source-scoped result set. Avoid an
  // exact count and a full-row fetch here: the general order table can be large,
  // and this page does not need supplier/refund internals to render its cards.
  const telegramOnly = normalizePanelSource(req.query?.source || '') === TELEGRAM_SOURCE;
  let ordersQuery = supabase
    .from('booster_orders')
    .select(
      telegramOnly
        ? 'id,service_id,service_name,quantity,price_ngn,status,link,created_at,source,supplier_order_id'
        : '*',
      telegramOnly ? undefined : { count: 'exact' }
    )
    .eq('user_id', userGate.user.id);
  if (telegramOnly) ordersQuery = ordersQuery.eq('source', TELEGRAM_SOURCE);
  const { data, error, count } = await ordersQuery
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) {
    return res.status(500).json({
      success: false,
      message: error.message + (/relation|does not exist/i.test(error.message) ? ' — run booster_orders SQL' : '')
    });
  }

  // Live refresh: skip if ?live=0 (instant DB-only list). Default: few orders, short timeouts.
  let liveParam = (req.query && req.query.live) != null ? req.query.live : '';
  if (!liveParam && req.url) {
    try { liveParam = new URL(req.url, 'http://localhost').searchParams.get('live') || ''; } catch (_) {}
  }
  const skipLive = String(liveParam) === '0';
  // Include partial so we can finalize remains + auto-refund undelivered share
  const active = skipLive ? [] : (data || []).filter((o) => {
    const s = String(o.status || '').toLowerCase();
    const src = normalizePanelSource(o.source || 'jap');
    // Casper's supplier status/remains can change after local closure; refresh those too.
    if (src === 'casper') return true;
    const needsRefund = /partial/i.test(s) && !(Number(o.refund_ngn) > 0);
    return needsRefund || (
      /pending|progress|processing|awaiting|waiting/i.test(s)
      && !/completed|canceled|cancelled|refunded|failed/i.test(s)
    );
  }); // Batch API supports up to 100 IDs; page_size is capped at 50.

  // Use the shared JAP/Casper response normalizer for every dashboard.
  function pickStatusPayload(json, orderId) {
    return extractPanelOrderStatus(json, orderId);
  }
  function numField(j, ...keys) {
    for (const k of keys) {
      if (j[k] == null || j[k] === '') continue;
      const n = Number(j[k]);
      if (!Number.isNaN(n)) return n;
    }
    return null;
  }

  // Batch status (Perfect Panel): one request for many order IDs
  // Batch status per panel (JAP vs Casper) so IDs never hit the wrong API
  const batchMap = Object.create(null);
  if (active.length > 0) {
    const bySrc = {};
    for (const o of active) {
      const src = normalizePanelSource(o.source || 'jap');
      if (!bySrc[src]) bySrc[src] = [];
      if (o.supplier_order_id) bySrc[src].push(String(o.supplier_order_id));
    }
    await Promise.all(Object.keys(bySrc).map(async (src) => {
      const ids = bySrc[src];
      if (!ids.length) return;
      try {
        const batch = await owletCall({ action: 'status', orders: ids.join(',') }, 15000, src);
        if (batch.ok && batch.json && typeof batch.json === 'object' && !batch.json.error) {
          batchMap[src] = batch.json;
        }
      } catch (e) {
        console.warn('[owlet] batch status', src, e.message || e);
      }
    }));
  }

  for (const o of active) {
    if (!o.supplier_order_id) continue;
    try {
      const oSrc = normalizePanelSource(o.source || 'jap');
      let j = batchMap[oSrc] ? pickStatusPayload(batchMap[oSrc], o.supplier_order_id) : null;
      if (!j) {
        let st = await owletCall({ action: 'status', order: String(o.supplier_order_id) }, 8000, oSrc);
        if (!st.ok || !st.json || (st.json.error && !st.json.status)) {
          st = await owletCall({ action: 'status', orders: String(o.supplier_order_id) }, 8000, oSrc);
        }
        j = pickStatusPayload(st.json, o.supplier_order_id);
      }
      if (!j) continue;

      const oldStatus = o.status;
      const newStatus = j.status || o.status;
      o.status = newStatus;

      const startN = numField(j, 'start_count');
      const remainsN = numField(j, 'remains');
      if (startN != null) o.start_count = startN;
      if (remainsN != null) o.remains = remainsN;
      if (j.charge != null && j.charge !== '') o.charge = j.charge;
      if (j.currency) o.currency = j.currency;

      const qty = Number(o.quantity) || 0;
      if (o.remains != null && qty > 0) {
        o.delivered = Math.max(0, Math.min(qty, qty - Number(o.remains)));
      } else if (/completed/i.test(String(o.status || ''))) {
        o.delivered = qty;
        o.remains = 0;
      }

      const refunded = await refundIfSupplierFailed(o, oldStatus, o.status);

      // Persist core fields first (never block live response if optional cols missing)
      const core = {
        status: o.status,
        start_count: o.start_count,
        remains: o.remains,
        raw: j.raw || j,
        updated_at: new Date().toISOString()
      };
      let { error: upErr } = await supabase.from('booster_orders').update(core).eq('id', o.id);
      if (upErr) console.warn('[owlet my_orders] update core', upErr.message);
      // Notify once when order reaches a terminal success state
      try {
        const prev = String(oldStatus || '').toLowerCase();
        const now = String(o.status || '').toLowerCase();
        const wasDone = /completed|partial|canceled|cancelled|refunded/.test(prev);
        if (!wasDone && /completed/i.test(now)) {
          const isTgOrder = !!telegramKind({ category: o.category }) || /telegram\s+(premium|stars)/i.test(String(o.service_name || ''));
          await notifyUserPush(
            userGate.user.id,
            isTgOrder ? 'Telegram order completed' : 'Boost order completed',
            (o.service_name || 'Your order') + ' finished delivering.',
            isTgOrder ? '/telegram.html' : '/mj-boosters.html',
            isTgOrder ? 'telegram' : 'booster'
          );
        } else if (!wasDone && /partial/i.test(now)) {
          const isTgOrder = !!telegramKind({ category: o.category }) || /telegram\s+(premium|stars)/i.test(String(o.service_name || ''));
          await notifyUserPush(
            userGate.user.id,
            isTgOrder ? 'Telegram order partial' : 'Boost order partial',
            (o.service_name || 'Your order') + ' partially delivered. Check history for details.',
            isTgOrder ? '/telegram.html' : '/mj-boosters.html',
            isTgOrder ? 'telegram' : 'booster'
          );
        } else if (!wasDone && /cancel/i.test(now) && refunded > 0) {
          const isTgOrder = !!telegramKind({ category: o.category }) || /telegram\s+(premium|stars)/i.test(String(o.service_name || ''));
          await notifyUserPush(
            userGate.user.id,
            isTgOrder ? 'Telegram order refunded' : 'Boost order refunded',
            '₦' + Number(refunded).toLocaleString() + ' returned to your wallet.',
            isTgOrder ? '/telegram.html' : '/mj-boosters.html',
            isTgOrder ? 'telegram' : 'booster'
          );
        }
      } catch (_) {}

      if (refunded > 0 || o.delivered != null) {
        const extra = {};
        if (refunded > 0) extra.refund_ngn = refunded;
        if (o.delivered != null) extra.delivered = o.delivered;
        if (Object.keys(extra).length) {
          const { error: exErr } = await supabase.from('booster_orders').update(extra).eq('id', o.id);
          if (exErr) console.warn('[owlet my_orders] update extra', exErr.message);
        }
      }

      if (refunded) {
        o.auto_refunded = refunded;
        o.refund_ngn = refunded;
      }
      o.live = true;
      o.synced_at = new Date().toISOString();
      o.progress_pct = qty > 0 && o.delivered != null
        ? Math.round((Number(o.delivered) / qty) * 100)
        : (/completed/i.test(String(o.status)) ? 100 : null);
    } catch (e) {
      console.warn('[owlet my_orders] status refresh', e.message || e);
    }
  }

  // Attach sticky cancel/refill from service catalog (panel flags) so UI
  // only shows buttons when the provider actually supports them.
  const rows = data || [];
  try {
    // Telegram history has no cancel/refill controls; skip the extra catalog
    // lookup that is only used by the general booster orders interface.
    if (telegramOnly) {
      // No service capability lookup is required for Premium & Stars cards.
    } else {
    const pairs = [];
    const seen = new Set();
    for (const o of rows) {
      const sid = String(o.service_id || '').trim();
      const src = String(o.source || STORE_SOURCE || 'jap').toLowerCase();
      if (!sid) continue;
      const k = src + '|' + sid;
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push({ sid, src });
    }
    const flagMap = {};
    if (pairs.length) {
      // Fetch in one query per source for speed
      const bySrc = {};
      for (const p of pairs) {
        if (!bySrc[p.src]) bySrc[p.src] = [];
        bySrc[p.src].push(p.sid);
      }
      for (const [src, ids] of Object.entries(bySrc)) {
        const { data: svcs } = await supabase
          .from('booster_services')
          .select('service_id, source, cancel, refill')
          .eq('source', src)
          .in('service_id', ids);
        for (const s of (svcs || [])) {
          flagMap[String(s.source || src).toLowerCase() + '|' + String(s.service_id)] = {
            cancel: s.cancel === true || s.cancel === 1 || s.cancel === '1',
            refill: s.refill === true || s.refill === 1 || s.refill === '1'
          };
        }
      }
    }
    for (const o of rows) {
      const sid = String(o.service_id || '').trim();
      const src = String(o.source || STORE_SOURCE || 'jap').toLowerCase();
      const flags = flagMap[src + '|' + sid] || {};
      const st = String(o.status || '').toLowerCase();
      const qty = Math.max(0, Number(o.quantity) || 0);
      let remains = o.remains != null && o.remains !== '' ? Number(o.remains) : NaN;
      const deliveredStarted = !Number.isNaN(remains) && qty > 0 && remains < qty;
      // Cancel: service allows + order still open + nothing delivered yet
      o.service_cancel = !!flags.cancel;
      o.cancel_allowed = !!flags.cancel
        && !/completed|partial|cancel|refund|fail|error/i.test(st)
        && /pending|awaiting|waiting|progress|processing/i.test(st)
        && !deliveredStarted;
      // Refill: service allows + order completed only (not partial / not in progress)
      o.service_refill = !!flags.refill;
      o.refill_allowed = !!flags.refill && /completed|success|done/i.test(st)
        && !/partial|cancel|fail|error/i.test(st);
    }
    }
  } catch (e) {
    console.warn('[owlet my_orders] cancel/refill flags', e.message || e);
  }

  return res.status(200).json({
    success: true,
    data: data || [],
    page,
    page_size: pageSize,
    total: count || 0,
    live_refreshed: active.length
  });
}

async function handleAdminOrders(req, res) {
  const admin = await requireAdmin(req);
  if (!admin.ok) return res.status(admin.status).json({ success: false, message: admin.message });

  const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(10, parseInt(req.query?.page_size || '50', 10) || 50));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;
  const q = (req.query?.q || '').toString().trim();
  const statusFilter = String(req.query?.status_filter || 'all').trim().toLowerCase();

  let query = supabase
    .from('booster_orders')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(from, to);

  // Apply status buckets before count and pagination so filtered pages and totals are accurate.
  const statusPatterns = {
    completed: ['completed', 'success', 'done'],
    pending: ['pending', 'awaiting', 'waiting'],
    processing: ['processing', 'progress', 'in progress'],
    failed: ['failed', 'failure', 'error', 'cancel', 'refund']
  };
  if (statusFilter !== 'all') {
    const patterns = statusPatterns[statusFilter];
    if (!patterns) return res.status(400).json({ success: false, message: 'Invalid booster order status filter' });
    query = query.or(patterns.map(value => 'status.ilike.%' + value + '%').join(','));
  }

  // Optional panel filter, e.g. ?source=smmkings for the admin Telegram orders page.
  const srcFilter = (req.query?.source || '').toString().trim();
  if (srcFilter) query = query.eq('source', normalizePanelSource(srcFilter));

  // Telegram Orders is restricted to Premium and Stars, before pagination.
  if (String(req.query?.telegram_only || '') === '1') {
    query = query.or(
      'category.ilike.%telegram premium to any%,' +
      'category.ilike.%telegram stars to any%,' +
      'service_name.ilike.%telegram premium%,' +
      'service_name.ilike.%telegram stars%'
    );
  }

  if (q) {
    const safe = q.replace(/[%_,]/g, ' ').trim();
    const tokens = safe.toLowerCase().split(/\s+/).filter(t => t.length > 0).slice(0, 6);
    // Exact-ish match on supplier order id / customer id first (digits or MJ- codes)
    if (/^[0-9]+$/.test(safe) || /^MJ-/i.test(safe)) {
      query = query.or(
        `supplier_order_id.eq.${safe},` +
        `supplier_order_id.ilike.%${safe}%,` +
        `customer_id.ilike.%${safe}%,` +
        `id.eq.${safe}`
      );
    } else if (tokens.length) {
      const orParts = [];
      for (const t of tokens) {
        const s = t.replace(/[%_,]/g, '');
        if (!s) continue;
        orParts.push(`supplier_order_id.ilike.%${s}%`);
        orParts.push(`service_name.ilike.%${s}%`);
        orParts.push(`customer_id.ilike.%${s}%`);
        orParts.push(`link.ilike.%${s}%`);
      }
      if (orParts.length) query = query.or(orParts.join(','));
    } else {
      query = query.or(
        `supplier_order_id.ilike.%${safe}%,service_name.ilike.%${safe}%,customer_id.ilike.%${safe}%,link.ilike.%${safe}%`
      );
    }
  }

  const { data, error, count } = await query;
  if (error) {
    return res.status(500).json({ success: false, message: error.message });
  }

  // Multi-token AND filter so "FB non drop" doesn't return unrelated rows
  let rowsOut = data || [];
  if (q) {
    const tokens = q.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 0);
    if (tokens.length > 1) {
      rowsOut = rowsOut.filter(o => {
        const hay = `${o.supplier_order_id || ''} ${o.service_name || ''} ${o.customer_id || ''} ${o.link || ''}`.toLowerCase();
        return tokens.every(t => hay.includes(t));
      });
    }
  }


  // Same live-status-pull the customer's My Orders page already does —
  // the admin "Refresh" button previously only re-read whatever status
  // was already stored, which stayed stale forever unless a customer
  // happened to open their own order history in the meantime (the only
  // place this existed until now). Capped to this page's non-terminal
  // orders so Refresh stays fast instead of hammering Owlet for the
  // entire order history on every click.
  const pending = (rowsOut || []).filter(o =>
    /pending|progress|processing|in progress|awaiting|waiting/i.test(String(o.status || '')) &&
    !/completed|success|done|cancel|refund|fail|error|partial/i.test(String(o.status || ''))
  );
  for (const o of pending) {
    if (!o.supplier_order_id) continue;
    try {
      const src = normalizePanelSource(o.source || 'jap');
      const st = await owletCall({ action: 'status', order: String(o.supplier_order_id) }, 12000, src);
      if (!st.ok || !st.json || st.json.error) {
        console.warn('[owlet admin status] supplier request failed', { source: src, order: o.supplier_order_id, error: st.json?.error || st.status });
        continue;
      }
      const supplier = extractPanelOrderStatus(st.json, o.supplier_order_id);
      if (!supplier) {
        console.warn('[owlet admin status] unrecognized supplier payload', { source: src, order: o.supplier_order_id });
        continue;
      }
      const oldStatus = o.status;
      if (supplier.status != null) o.status = String(supplier.status);
      if (supplier.start_count != null && Number.isFinite(Number(supplier.start_count))) o.start_count = Number(supplier.start_count);
      if (supplier.remains != null && Number.isFinite(Number(supplier.remains))) o.remains = Number(supplier.remains);
      const refunded = await refundIfSupplierFailed(o, oldStatus, o.status);
      const update = {
        status: o.status,
        start_count: o.start_count,
        remains: o.remains,
        raw: supplier.raw || st.json,
        updated_at: new Date().toISOString()
      };
      const { error: updateError } = await supabase.from('booster_orders').update(update).eq('id', o.id);
      if (updateError) console.warn('[owlet admin status] database update failed', updateError.message);
      if (refunded) o.auto_refunded = refunded;
    } catch (e) {
      console.warn('[owlet admin status] refresh exception', e?.message || e);
    }
  }

  // Global delivery summary (units) for admin metrics
  let delivery_summary = null;
  try {
    const { data: sumRows } = await supabase
      .from('booster_orders')
      .select('status, quantity, remains')
      .order('created_at', { ascending: false })
      .limit(15000);
    let ordered = 0, delivered = 0, left = 0, open_orders = 0;
    for (const o of (sumRows || [])) {
      const qty = Math.max(0, Number(o.quantity) || 0);
      const st = String(o.status || '').toLowerCase();
      const isPartial = /partial/i.test(st);
      const isTerminal = /completed|success|done|cancel|fail|refund|error|partial/i.test(st);
      let remains = o.remains != null && o.remains !== '' ? Number(o.remains) : NaN;
      // Completed / cancelled: nothing left to deliver
      if (Number.isNaN(remains) && /completed|success|done|cancel|fail|refund|error/i.test(st)) remains = 0;
      // Partial = finished job: only the delivered share counts; remainder is NOT "left to deliver"
      if (isPartial) {
        if (Number.isNaN(remains)) remains = 0; // no remains data → count as fully settled for pipeline
        remains = Math.min(qty, Math.max(0, remains));
        const del = Math.max(0, qty - remains);
        ordered += qty;
        delivered += del;
        // left stays 0 for partials — undelivered was closed/refunded, not still in queue
        continue;
      }
      if (Number.isNaN(remains)) remains = isTerminal ? 0 : qty;
      remains = Math.min(qty, Math.max(0, remains));
      const del = Math.max(0, qty - remains);
      ordered += qty;
      delivered += del;
      left += remains;
      // Open = still actively delivering (not partial — partial is closed)
      if (/pending|progress|processing|in progress/i.test(st)) open_orders += 1;
    }
    delivery_summary = {
      ordered,
      delivered,
      left,
      open_orders,
      sampled: (sumRows || []).length
    };
  } catch (_) {}

  return res.status(200).json({
    success: true,
    data: rowsOut || [],
    total: count || 0,
    page,
    page_size: pageSize,
    delivery_summary
  });
}



async function handleCancel(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const orderId = String(body.order || body.supplier_order_id || req.query?.order || '').trim();
  if (!orderId) return res.status(400).json({ success: false, message: 'order is required' });

  const { data: row, error: rowErr } = await supabase.from('booster_orders').select('*')
    .eq('supplier_order_id', orderId).eq('user_id', userGate.user.id).maybeSingle();
  if (rowErr) return res.status(500).json({ success: false, message: 'Could not load this order. Please try again.' });
  if (!row) return res.status(404).json({ success: false, message: 'Order not found' });

  const cancelSrc = normalizePanelSource(row.source || STORE_SOURCE);
  const oldStatus = String(row.status || 'Pending');

  function statusPayload(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.status != null || json.remains != null || json.start_count != null) return json;
    const keyed = json[String(orderId)];
    if (keyed && typeof keyed === 'object' && !keyed.error) return keyed;
    const keys = Object.keys(json).filter(k => /^\d+$/.test(k));
    if (keys.length === 1 && json[keys[0]] && !json[keys[0]].error) return json[keys[0]];
    return null;
  }

  async function readSupplierStatus() {
    let result = await owletCall({ action: 'status', order: orderId }, 12000, cancelSrc);
    let payload = statusPayload(result.json);
    if (!payload) {
      result = await owletCall({ action: 'status', orders: orderId }, 12000, cancelSrc);
      payload = statusPayload(result.json);
    }
    return payload;
  }

  async function persistSupplierStatus(payload) {
    const statusText = String(payload?.status || payload?.Status || '').trim();
    const remains = payload?.remains ?? payload?.Remains ?? row.remains;
    const startCount = payload?.start_count ?? payload?.startCount ?? row.start_count;
    const patch = { updated_at: new Date().toISOString() };
    if (statusText) patch.status = statusText;
    if (remains != null && remains !== '') patch.remains = Number(remains);
    if (startCount != null && startCount !== '') patch.start_count = Number(startCount);
    const { error } = await supabase.from('booster_orders').update(patch).eq('id', row.id);
    if (error) console.warn('[booster cancel] supplier status persist', error.message);
    Object.assign(row, patch);
    return String(patch.status || row.status || '').toLowerCase();
  }

  async function settleSupplierTerminal(payload) {
    const terminalStatus = await persistSupplierStatus(payload);
    const refunded = await refundIfSupplierFailed(row, oldStatus, row.status);
    if (refunded > 0) {
      try {
        await notifyUserPush(userGate.user.id, 'Booster order refunded',
          '₦' + Number(refunded).toLocaleString() + ' returned to your wallet.',
          '/mj-boosters-history.html', 'booster');
      } catch (_) {}
    }
    return res.status(200).json({
      success: true,
      message: refunded > 0
        ? 'Your order has been closed and ₦' + Number(refunded).toLocaleString() + ' returned to your MJ HUB wallet.'
        : (/partial/.test(terminalStatus)
          ? 'Your order was partially completed. Any eligible refund has been processed.'
          : 'Your order status has been updated.'),
      refunded: Number(refunded || row.refund_ngn) || 0,
      order_id: orderId,

    });
  }

  // Reconcile against supplier first. Local status can lag after a supplier-side refund.
  let supplier = null;
  try { supplier = await readSupplierStatus(); }
  catch (e) { console.warn('[booster cancel] initial supplier status', e?.message || e); }

  if (supplier) {
    const liveStatus = await persistSupplierStatus(supplier);
    if (/cancel|cancelled|canceled|refund|failed|partial/i.test(liveStatus)) return await settleSupplierTerminal(supplier);
    if (/completed|success|done/i.test(liveStatus)) {
      return res.status(409).json({ success: false, message: 'This order can no longer be canceled because processing has finished.' });
    }
  }

  const currentStatus = String(row.status || oldStatus).toLowerCase();
  if (/cancel|cancelled|canceled|refund|failed|partial/i.test(currentStatus)) {
    return res.status(409).json({
      success: false,
      message: 'This order is already marked closed locally. Refresh order status or contact support if the refund is missing.',

    });
  }
  if (!/pending|awaiting|waiting|progress|processing|in progress/i.test(currentStatus)) {
    return res.status(400).json({ success: false, message: 'Cancel is only available while the supplier order is still open.' });
  }

  const { data: serviceRow, error: serviceErr } = await supabase.from('booster_services').select('cancel')
    .eq('source', cancelSrc).eq('service_id', String(row.service_id || '')).maybeSingle();
  if (!serviceErr && serviceRow && !(serviceRow.cancel === true || serviceRow.cancel === 1 || serviceRow.cancel === '1')) {
    return res.status(400).json({ success: false, message: 'This supplier service does not support cancellation.' });
  }

  // Casper API: action=cancel, orders is a comma-separated ID list, response is an array.
  const cancelResult = await owletCall({ action: 'cancel', orders: orderId }, 12000, cancelSrc);
  const json = cancelResult.json;
  let accepted = false;
  let supplierError = '';
  if (Array.isArray(json)) {
    const hit = json.find(x => String(x?.order) === orderId) || (json.length === 1 ? json[0] : null);
    const value = hit?.cancel;
    accepted = value === 1 || value === '1' || value === true;
    if (!accepted) supplierError = String(value?.error || hit?.error || '');
  } else if (json && typeof json === 'object') {
    const value = json.cancel;
    accepted = value === 1 || value === '1' || value === true;
    if (!accepted) supplierError = String(value?.error || json.error || json.message || '');
  }

  if (!cancelResult.ok || !accepted) {
    let afterFailure = null;
    try { afterFailure = await readSupplierStatus(); } catch (_) {}
    if (afterFailure) {
      const afterStatus = await persistSupplierStatus(afterFailure);
      if (/cancel|cancelled|canceled|refund|failed|partial/i.test(afterStatus)) return await settleSupplierTerminal(afterFailure);
    }
    console.warn('[booster cancel] supplier rejected request', {
      source: cancelSrc, orderId, httpStatus: cancelResult.status,
      reason: String(supplierError || json?.error || json?.message || '').slice(0, 250)
    });
    // Keep supplier names, API errors, and internal status details out of customer responses.
    return res.status(409).json({
      success: false,
      message: 'We could not complete your cancellation right now. Your order status has been refreshed. Please try again shortly.'
    });
  }

  // Acceptance is not final settlement. Do not credit the user until supplier status is terminal.
  let afterCancel = null;
  try { afterCancel = await readSupplierStatus(); } catch (_) {}
  if (afterCancel) {
    const afterStatus = await persistSupplierStatus(afterCancel);
    if (/cancel|cancelled|canceled|refund|failed|partial/i.test(afterStatus)) return await settleSupplierTerminal(afterCancel);
    if (/completed|success|done/i.test(afterStatus)) {
      return res.status(409).json({
        success: false,
        message: 'This order was completed before the cancellation could be processed.',

      });
    }
  }

  return res.status(200).json({
    success: true,
    pending: true,
    message: 'Your cancellation request has been received. We are checking the order status. Any eligible refund will be added to your wallet once confirmed.',
    order_id: orderId,

  });
}

async function handleRefill(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const orderId = String(body.order || body.supplier_order_id || req.query?.order || '').trim();
  if (!orderId) {
    return res.status(400).json({ success: false, message: 'order is required' });
  }

  const { data: row } = await supabase
    .from('booster_orders')
    .select('*')
    .eq('supplier_order_id', orderId)
    .eq('user_id', userGate.user.id)
    .maybeSingle();

  if (!row) {
    return res.status(404).json({ success: false, message: 'Order not found' });
  }

  const stRef = String(row.status || '').toLowerCase();
  if (!/completed|success|done/i.test(stRef) || /partial/i.test(stRef)) {
    return res.status(400).json({
      success: false,
      message: 'Refill is only available after the order is fully completed.'
    });
  }
  // Sticky: only if catalog says this service supports refill
  try {
    const { data: svcRow } = await supabase
      .from('booster_services')
      .select('refill')
      .eq('source', normalizePanelSource(row.source || STORE_SOURCE))
      .eq('service_id', String(row.service_id || ''))
      .maybeSingle();
    const refillOn = svcRow && (svcRow.refill === true || svcRow.refill === 1 || svcRow.refill === '1');
    if (svcRow && !refillOn) {
      return res.status(400).json({
        success: false,
        message: 'Refill is not available for this package.'
      });
    }
  } catch (_) {}

  const refillSrc = normalizePanelSource(row.source || STORE_SOURCE);
  const { ok, status, json } = await owletCall({ action: 'refill', order: orderId }, 12000, refillSrc);
  if (!ok || json?.error || (json?.refill && typeof json.refill === 'object' && json.refill.error)) {
    const msg = json?.error || json?.refill?.error || json?.message || 'Refill not available for this order';
    return res.status(status || 502).json({ success: false, message: msg });
  }

  const refillId = json?.refill != null ? String(json.refill) : null;
  try {
    const patch = {
      updated_at: new Date().toISOString(),
      raw: { ...(typeof row.raw === 'object' && row.raw ? row.raw : {}), last_refill_id: refillId, last_refill_at: new Date().toISOString() }
    };
    await supabase.from('booster_orders').update(patch).eq('id', row.id);
  } catch (_) {}

  return res.status(200).json({
    success: true,
    message: 'Refill requested',
    refill_id: refillId,
    order_id: orderId
  });
}

async function handleRefillStatus(req, res) {
  const userGate = await requireUser(req);
  if (!userGate.ok) return res.status(userGate.status).json({ success: false, message: userGate.message });

  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch { return {}; } })() : (req.body || {});
  const refillId = String(body.refill || req.query?.refill || '').trim();
  if (!refillId) {
    return res.status(400).json({ success: false, message: 'refill id is required' });
  }

  const refillSource = normalizePanelSource(body.source || req.query?.provider || 'jap');
  const { ok, status, json } = await owletCall({ action: 'refill_status', refill: refillId }, 12000, refillSource);
  if (!ok || json?.error) {
    return res.status(status || 502).json({
      success: false,
      message: json?.error || json?.message || 'Could not fetch refill status'
    });
  }
  return res.status(200).json({ success: true, data: json });
}


export default async function handler(req, res) {
  try {
  applyApiCors(req, res, { methods: 'GET, POST, OPTIONS' });
  res.setHeader('Content-Type', 'application/json');

  if (handleOptions(req, res)) return;

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ success: false, message: 'Missing Supabase env' });
  }

  let action = req.query?.action;
  if (!action && req.url) {
    try {
      action = new URL(req.url, 'http://localhost').searchParams.get('action');
    } catch { /* ignore */ }
  }
  if (!action && req.body) {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body;
      action = body?.action;
    } catch { /* ignore */ }
  }

  const authHeader = req.headers.authorization || '';
  const isCron =
    !!process.env.CRON_SECRET &&
    authHeader === `Bearer ${process.env.CRON_SECRET}`;

  if (action === 'sync' && isCron) {
    return handleSync(req, res);
  }

  // User-facing (any signed-in user)
  if (action === 'catalog') {
    const u = await requireUser(req);
    if (!u.ok) return res.status(u.status).json({ success: false, message: u.message });
    return handleCatalog(req, res);
  }
  if (action === 'telegram_shop') {
    return handleTelegramShop(req, res);
  }
  if (action === 'quote_coupon') {
    return handleCouponQuote(req, res);
  }
  if (action === 'order') {
    return handleOrder(req, res);
  }
  if (action === 'recommendations') {
    const u = await requireUser(req);
    if (!u.ok) return res.status(u.status).json({ success: false, message: u.message });
    return handleRecommendations(req, res);
  }
  if (action === 'service_quote') {
    return handleServiceQuote(req, res);
  }
  if (action === 'my_orders') {
    return handleMyOrders(req, res);
  }
  if (action === 'cancel') {
    return handleCancel(req, res);
  }
  if (action === 'refill') {
    return handleRefill(req, res);
  }
  if (action === 'refill_status') {
    return handleRefillStatus(req, res);
  }

  // Admin-only
  const admin = await requireAdmin(req);
  if (!admin.ok) return res.status(admin.status).json({ success: false, message: admin.message });

  if (action === 'balance') return handleBalance(req, res);
  if (action === 'services') return handleServices(req, res);
  if (action === 'sync') return handleSync(req, res);
  if (action === 'list') return handleList(req, res);
  if (action === 'status') return handleStatus(req, res);
  if (action === 'admin_orders') return handleAdminOrders(req, res);
  if (action === 'enable_all_jap') return handleEnableAllJap(req, res);

  return res.status(400).json({
    success: false,
    message: 'action required: catalog | telegram_shop | order | my_orders | cancel | refill | refill_status | balance | services | sync | list | status | admin_orders | enable_all_jap (sync?provider=jap|casper|smmkings|peakerr)'
  });
  } catch (err) {
    console.error('[owlet] handler error', err);
    return res.status(500).json({ success: false, message: err?.message || String(err) });
  }
}
