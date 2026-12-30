import { createClient } from '@supabase/supabase-js';
import { debitWallet, refundWalletDebit } from '../lib/wallet.js';
import { formatCredentials, joinRawLogDetails } from '../lib/formatCredentials.js';
import { claimLogPurchaseCooldown } from '../lib/logPurchaseProtection.js';
import { readSupplierStock } from '../lib/supplierStock.js';
import { sendPushToUser, sendPushToAdmins } from '../lib/push.js';
import { quoteCoupon, redeemCoupon } from '../lib/coupons.js';
import { applyApiCors, handleOptions, requireAdminOrCron } from '../lib/secure.js';

/**
 * /api/sujan — everything for the Sujan Department supplier, one file.
 *
 * GET  /api/sujan   → sync catalog into Supabase products (was products-sujan.js, admin button)
 * POST /api/sujan   → buy a product / deliver credentials (was order-sujan.js)
 *
 * SYNC: name + description always refresh from Sujan (IDs get reused).
 * STICKY: selling price, category, admin_hidden.
 * ORDER: live name check blocks buy when supplier retitled the id.
 * LIVE ON THE STOREFRONT: is_available now follows real stock (stock > 0),
 * the same convention as Fadded and Logs Domain — Sujan products can appear
 * on index.html / mj-logs.html as soon as they sync in with stock. (Earlier
 * versions of this file force-hid every Sujan product regardless of stock;
 * that gate has been removed.)
 *
 * Docs only say:
 *  - GET /reseller/v1/products → "list all active catalog products" (exact
 *    field names, and whether stock is included in the list vs. only via the
 *    separate /reseller/v1/products/{id}/stock endpoint, aren't documented)
 *  - POST /reseller/v1/orders → "credentials delivered atomically" (no
 *    documented response schema)
 * Both sides below read several likely field names defensively. Worth
 * spot-checking against real responses once SUJAN_API_KEY is set, and before
 * ever pointing real customer traffic at the order side.
 *
 * Env: SUJAN_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

const BASE = 'https://api.sujandepartment.com';
const SUJAN_KEY = process.env.SUJAN_API_KEY;

/** Refund only the exact debit that funded this order. */
async function refundWallet(userId, debitId) {
  const refund = await refundWalletDebit(supabase, userId, debitId);
  if (!refund.ok) throw new Error(refund.error || refund.message || 'Exact wallet refund failed');
  return refund;
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// ===========================================================================
// SYNC (was products-sujan.js) — unchanged
// ===========================================================================

function stripHtml(html) {
  if (!html) return '';
  let text = String(html);
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  text = text.replace(/<br\s*\/?>/gi, ' ').replace(/<\/(div|p|li)>/gi, ' ');
  text = text.replace(/<[^>]*>/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

/** Match Fadded/Logs Domain-style markup: 50–100%, rounded up to nearest 50 */
function applyRandomMarkup(supplierPrice) {
  const percent = 50 + Math.random() * 50;
  const finalPrice = Math.ceil(Number(supplierPrice) * (1 + percent / 100));
  return Math.ceil(finalPrice / 50) * 50;
}

// Kept in sync with api/products.js (Fadded) and api/products-logsdomain.js —
// all three suppliers must sort a given kind of product into the SAME
// category name, or the storefront ends up with duplicate near-identical
// categories (e.g. "SOCIAL NETWORKS ACCOUNTS" from one supplier and
// products silently falling to "OTHER" from another for the exact same
// kind of item). If you add a rule here, add it to the other two as well.
/** Normalize for product-title comparison */
function sujanNormName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when listed title and live supplier title look like different products.
 * Allows minor renames; blocks Facebook→Instagram style swaps on the same id.
 */
function sujanNamesMismatch(listed, live) {
  const a = sujanNormName(listed);
  const b = sujanNormName(live);
  if (!a || !b) return false;
  if (a === b) return false;
  if (a.includes(b) || b.includes(a)) return false;
  const ta = new Set(a.split(' ').filter((t) => t.length > 2));
  const tb = new Set(b.split(' ').filter((t) => t.length > 2));
  if (!ta.size || !tb.size) return false;
  let inter = 0;
  for (const tok of ta) if (tb.has(tok)) inter++;
  const union = ta.size + tb.size - inter;
  // Less than 30% token overlap → treat as different product
  return union > 0 && inter / union < 0.3;
}

function categorize(name) {

  const n = (name || '').toUpperCase();
  if (n.includes('PROXY')) return '9PROXY (IPS)';
  if (n.includes('VPN') && n.includes('PHONE')) return 'PREMIUM VPN FOR PHONE';
  if (n.includes('VPN')) return 'PREMIUM VPN FOR PC';
  if (n.includes('CHATGPT') || n.includes('CHAT GPT') || n.includes('DEEPSEEK') || n.includes('DEEP SEEK') || n.includes('AI ACCOUNT')) return 'AI';
  if (n.includes('ONLYFANS') || n.includes('ONLY FANS')) return 'SOCIAL NETWORKS ACCOUNTS';
  if (n.includes('INSTAGRAM') && n.includes('FOLLOWER')) return 'INSTAGRAM / HIGH FOLLOWERS';
  if (n.includes('INSTAGRAM')) return 'ALL COUNTRIES INSTAGRAM';
  if (n.includes('TIKTOK') || n.includes('TITKOK') || n.includes('TIK TOK')) {
    if (n.includes('FOLLOWER')) return 'TIKTOK/HIGH FOLLOWERS';
    return 'ALL COUNTRIES TIKTOK';
  }
  if (n.includes('DATING')) return 'DATING SITES';
  const isFacebookStyle = n.includes('FACEBOOK') || n.includes('MARKETPLACE') || n.includes('2FA') || n.includes('FRIENDS') || n.includes('PROFILE & COVER') || n.includes('REGISTERED FROM');
  if (isFacebookStyle) {
    if (n.includes('RANDOM')) return 'RANDOM COUNTRY FACEBOOK';
    if (n.includes('0-5') || n.includes('0-30') || n.includes('MARKETPLACE + 2FA') || (n.includes('MARKETPLACE') && !n.includes('30+'))) {
      return 'COUNTRIES FACEBOOK (0-5 FRIENDS)';
    }
    return 'COUNTRIES FACEBOOK (30+ FRIENDS)';
  }
  if (n.includes('TWITTER') || n.includes(' X ') || n.startsWith('X ')) return 'X / TWITTER';
  if (n.includes('REDDIT')) return 'REDDIT';
  if (n.includes('SNAPCHAT')) return 'SNAPCHAT';
  if (n.includes('LINKEDIN')) return 'LINKEDIN';
  if (n.includes('GMAIL') || n.includes('HOTMAIL') || n.includes('GMX') || n.includes('MAIL.RU') || n.includes('TEXPLUS')) return 'MAILS';
  if (n.includes('NETFLIX') || n.includes('DISNEY') || n.includes('PRIME VIDEO') || n.includes('APPLE MUSIC')) return 'STREAMING SITE';
  if (n.includes('STEAM')) return 'GAME ACCOUNTS';
  if (n.includes('GOOGLE VOICE') || n.includes('TEXT FREE') || n.includes('TALKATONE')) return 'TEXTING APP';
  if (n.includes('TWITCH') || n.includes('DISCORD') || n.includes('PINTEREST') || n.includes('QUORA') || n.includes('CANVA')) return 'SOCIAL NETWORKS ACCOUNTS';
  return 'OTHER';
}

async function handleSync(req, res) {
  if (!process.env.SUJAN_API_KEY) {
    return res.status(500).json({ success: false, message: 'Missing SUJAN_API_KEY' });
  }

  const products = [];
  let catalogSyncComplete = false;
  for (let page = 1; page <= 50; page++) {
    const apiRes = await fetch(`${BASE}/reseller/v1/products?page=${page}&per_page=100`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${process.env.SUJAN_API_KEY}`, Accept: 'application/json' }
    });
    if (!apiRes.ok) {
      const errorText = await apiRes.text();
      return res.status(apiRes.status).json({ success: false, message: `Sujan Department API error on page ${page}: ${apiRes.status}`, details: errorText, catalog_sync_complete: false });
    }
    const json = await apiRes.json();
    const batch = Array.isArray(json) ? json : (json.data || json.products || json.data?.data || []);
    if (!Array.isArray(batch)) return res.status(502).json({ success: false, message: 'Unexpected Sujan catalogue response; availability unchanged.', catalog_sync_complete: false });
    if (!batch.length) { catalogSyncComplete = true; break; }
    products.push(...batch);
    if (batch.length < 100) { catalogSyncComplete = true; break; }
  }
  if (!catalogSyncComplete || !products.length) {
    return res.status(502).json({ success: false, message: 'Sujan catalogue sync was incomplete or empty. Existing availability was left unchanged.', synced: products.length, catalog_sync_complete: false });
  }
  // Sujan's docs don't list exact field names (see file header). Log the
  // very first raw product object once per sync so the real field names
  // are visible in Vercel logs — if `price`/`unit_price`/`cost` below are
  // all wrong guesses, every product silently prices at ₦0 with no error
  // anywhere, which is exactly the kind of thing that's otherwise
  // invisible until someone notices the storefront numbers looking wrong.
  if (products.length > 0) {
    console.log('[sujan sync] raw first product (for field-name verification):', JSON.stringify(products[0]));
  }

  let newCount = 0;
  let updatedCount = 0;
  let zeroPriceCount = 0;
  let writeErrors = 0;

  for (const item of products) {
    const id = item.id ?? item.product_id ?? item.productId;
    if (id == null) continue;

    const productKey = `sj_${id}`;
    const name = item.name || item.title || `Product ${id}`;
    const cleanDescription = stripHtml(item.description || '');
    // Confirmed via the debug log below: Sujan's real field is price_minor,
    // in minor currency units (kobo) — e.g. "120000" = ₦1,200.00. The
    // earlier price/unit_price/cost guesses never matched, so every
    // product synced at ₦0. Guesses kept as a fallback only in case some
    // product lacks price_minor.
    const supplierPrice = Number(
      item.price_minor != null ? Number(item.price_minor) / 100 : (item.price ?? item.unit_price ?? item.cost ?? 0)
    ) || 0;
    if (supplierPrice === 0) zeroPriceCount++;
    // Confirmed via the debug log below: Sujan's real field is
    // available_stock, not stock/in_stock/available_quantity/quantity.
    const stock = readSupplierStock(item);

    const { data: existing, error: lookupError } = await supabase
      .from('products')
      .select('product_key, admin_hidden, name, description, display_description')
      .eq('product_key', productKey)
      .maybeSingle();
    if (lookupError) {
      writeErrors++;
      console.error('[sujan sync] product lookup failed', productKey, lookupError.message);
      continue;
    }

    if (existing) {
      // EXISTING: always refresh NAME + DESCRIPTION from supplier.
      // Sujan reuses product IDs when they swap catalog items — sticky names
      // caused customers to buy one title and receive a different product.
      // STILL sticky: selling price, category, admin_hidden.
      updatedCount++;
      const patch = {
        supplier_price: supplierPrice,
        stock_quantity: stock,
        source: 'sujandepartment',
        name, // critical — must match what supplier will deliver for this id
        description: cleanDescription,
        updated_at: new Date().toISOString()
      };
      // Keep admin custom display_description if they changed it; otherwise track supplier
      const prevDesc = String(existing.description || '').trim();
      const prevDisplay = String(existing.display_description || '').trim();
      if (!prevDisplay || prevDisplay === prevDesc) {
        patch.display_description = cleanDescription;
      }
      if (stock <= 0) patch.is_available = false;
      else if (existing.admin_hidden) { /* admin hid — stay hidden */ }
      else patch.is_available = true;
      const { error } = await supabase
        .from('products')
        .update(patch)
        .eq('product_key', productKey);

      if (error) {
        writeErrors++;
        console.error(`Sujan Department update ${productKey}:`, error.message);
      }
    } else {
      // NEW: always OTHER so admin can sort. Existing rows keep their category.
      const { error } = await supabase
        .from('products')
        .insert({
          product_key: productKey,
          name,
          description: cleanDescription,
          display_description: cleanDescription,
          supplier_price: supplierPrice,
          price: applyRandomMarkup(supplierPrice),
          stock_quantity: stock,
          is_available: stock > 0,
          category: 'OTHER',
          source: 'sujandepartment',
          updated_at: new Date().toISOString()
        });

      if (error) {
        writeErrors++;
        console.error(`Sujan Department insert ${productKey}:`, error.message);
      } else {
        newCount++;
      }
    }
  }

  if (writeErrors > 0) return res.status(500).json({ success: false, message: 'Sujan catalogue writes were incomplete. Removed-product reconciliation was skipped to protect live products.', synced: products.length, new_products: newCount, updated_products: updatedCount, write_errors: writeErrors });

  // Reconcile only after a complete, non-empty supplier catalogue response and successful writes.
  const liveProductKeys = new Set(products.map((item) => {
    const id = item.id ?? item.product_id ?? item.productId;
    return id == null ? null : `sj_${id}`;
  }).filter(Boolean));
  const existingSujanProducts = [];
  for (let offset = 0; ; offset += 1000) {
    const { data: rows, error: existingSujanError } = await supabase.from('products').select('product_key')
      .eq('source', 'sujandepartment').range(offset, offset + 999);
    if (existingSujanError) return res.status(500).json({ success: false, message: 'Catalogue synced, but removed-product reconciliation failed; existing availability was not changed.', synced: products.length, new_products: newCount, updated_products: updatedCount });
    existingSujanProducts.push(...(rows || []));
    if (!rows || rows.length < 1000) break;
  }
  let deactivatedCount = 0;
  const removedKeys = (existingSujanProducts || []).map((row) => row.product_key).filter((key) => key && !liveProductKeys.has(key));
  for (const productKey of removedKeys) {
    const { error } = await supabase.from('products').update({ is_available: false, stock_quantity: 0, updated_at: new Date().toISOString() }).eq('product_key', productKey).eq('source', 'sujandepartment');
    if (error) return res.status(500).json({ success: false, message: 'Sujan catalogue synced, but a removed product could not be disabled.', deactivated_removed_products: deactivatedCount });
    else deactivatedCount++;
  }
  return res.status(200).json({
    success: true,
    synced: products.length,
    deactivated_removed_products: deactivatedCount,
    new_products: newCount,
    updated_products: updatedCount,
    zero_price_count: zeroPriceCount,
    in_stock_from_api: products.filter((p) => readSupplierStock(p) > 0).length,
    source: 'sujandepartment'
  });
}

// ===========================================================================
// ORDER (was order-sujan.js) — unchanged
// ===========================================================================

function productIdFromKey(productKey) {
  if (!productKey) return null;
  const m = String(productKey).match(/^sj_(\d+)$/i);
  if (m) return parseInt(m[1], 10);
  const n = parseInt(productKey, 10);
  return Number.isFinite(n) ? n : null;
}

function buildDetailsFromObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj === 'string') return obj;
  const email = String(obj.email || obj.mail || obj.Email || '').trim();
  const username = String(obj.username || obj.user || obj.account || '').trim();
  const login = String(obj.login || obj.Login || '').trim();
  const password = String(obj.password || obj.pass || obj.pwd || obj.Password || '').trim();
  const emailPassword = String(obj.email_password || obj.emailPassword || '').trim();
  const token = String(obj.token || obj['2fa'] || obj.otp || '').trim();
  let details = String(obj.details || obj.credentials || obj.credential || obj.log || obj.content || '').trim();
  if (!details) {
    const lines = [];
    const idEmail = email || (login.includes('@') ? login : '');
    const idUser = username || (login && !login.includes('@') ? login : '');
    if (idEmail) lines.push('Email: ' + idEmail);
    if (idUser && idUser !== idEmail) lines.push('Username: ' + idUser);
    if (password) lines.push('Password: ' + password);
    if (emailPassword) lines.push('Email Password: ' + emailPassword);
    if (token) lines.push('2FA / Token: ' + token);
    details = lines.join('\n');
  } else if (password && !/password/i.test(details)) {
    details = details + '\nPassword: ' + password;
  }
  if (!details) {
    try { details = JSON.stringify(obj); } catch (_) { details = ''; }
  }
  return details;
}

function extractItems(orderData) {
  const d = orderData?.data ?? orderData;
  if (Array.isArray(d?.items)) {
    return d.items.map((i) => ({
      details: buildDetailsFromObject(i) || String(i.details || i.credentials || i.credential || JSON.stringify(i)),
      ref: String(i.id || i.serial || i.product_detail_id || '')
    }));
  }
  if (Array.isArray(d)) {
    return d.map((i, idx) => ({
      details: typeof i === 'string' ? i : buildDetailsFromObject(i),
      ref: String((i && (i.id || i.serial)) || idx + 1)
    }));
  }
  if (d?.credentials) {
    return [{ details: typeof d.credentials === 'string' ? d.credentials : buildDetailsFromObject(d.credentials) || JSON.stringify(d.credentials), ref: '' }];
  }
  if (d && typeof d === 'object') {
    const built = buildDetailsFromObject(d);
    return [{ details: built || JSON.stringify(d), ref: '' }];
  }
  return [{ details: 'Delivered — see order for details', ref: '' }];
}


async function requireAuthUser(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || token.includes('service_role')) {
    return { error: { status: 401, message: 'Not signed in' } };
  }
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) {
    return { error: { status: 401, message: 'Invalid or expired session' } };
  }
  return { user };
}


async function insertLogOrder(row) {
  // Prefer storing supplier raw for admin; fall back if column not migrated yet
  let { error } = await supabase.from('orders').insert(row);
  if (error && /login_credentials_raw|schema cache|column/i.test(error.message || '')) {
    const { login_credentials_raw, ...rest } = row;
    ({ error } = await supabase.from('orders').insert(rest));
  }
  return error;
}

async function handleOrder(req, res) {
  // IDOR protection: never trust body.user_id — bind to JWT only
  const auth = await requireAuthUser(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ success: false, message: auth.error.message });
  }
  const user_id = auth.user.id;

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const coupon_code = body.coupon_code || body.code || null;
  const {
    product_key,
    quantity = 1,
    external_order_id
  } = body;

  if (!product_key) {
    return res.status(400).json({ success: false, message: 'product_key is required' });
  }

  if (!SUJAN_KEY) {
    return res.status(500).json({ success: false, message: 'SUJAN_API_KEY not configured' });
  }

  const productId = productIdFromKey(product_key);
  if (!productId) {
    return res.status(400).json({
      success: false,
      message: 'Invalid Sujan Department product_key (expected sj_123)'
    });
  }

  const qty = Math.max(1, Math.min(10, parseInt(quantity, 10) || 1));
  let originalBalance = 0;
  let total = 0;
  let productName = '';
  let customerId = null;
  let deducted = false;
  let supplierAccepted = false;
  let supplierOutcomeUnknown = false;
  let walletDebitId = null;
  let debitResult = null;
    if (external_order_id) {
      const existing = await findExistingLogOrder(user_id, external_order_id);
      if (existing) {
        const { data: balRow } = await supabase.from('profiles').select('balance, balance_usd').eq('id', user_id).maybeSingle();
        return res.status(200).json({
          success: true,
          replayed: true,
          message: 'Order already completed',
          data: {
            order_id: existing.order_id,
            login_credentials: existing.login_credentials,
            items: existing.login_credentials ? [{ details: existing.login_credentials }] : [],
            quantity: existing.quantity,
            new_balance: Number(balRow?.balance || 0)
          }
        });
      }
    }


  try {
    // 1. Product from DB
    const { data: product, error: prodErr } = await supabase
      .from('products')
      .select('id, product_key, name, price, stock_quantity, source, display_description, description')
      .eq('product_key', product_key)
      .single();

    if (prodErr || !product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    // Live identity check — Sujan may have retitled this product_id since last sync.
    // If the supplier name no longer matches what we listed, refuse the buy so the
    // customer is not charged for a different product.
    try {
      const verifyRes = await fetch(`${BASE}/reseller/v1/products/${productId}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${SUJAN_KEY}`,
          Accept: 'application/json'
        }
      });
      if (verifyRes.ok) {
        const liveJson = await verifyRes.json().catch(() => ({}));
        const liveObj = liveJson?.data || liveJson?.product || liveJson;
        const liveName = String(
          (liveObj && (liveObj.name || liveObj.title)) || ''
        ).trim();
        const liveDesc = stripHtml(
          (liveObj && (liveObj.description || '')) || ''
        );
        if (liveName) {
          const listed = String(product.name || '').trim();
          if (sujanNamesMismatch(listed, liveName)) {
            // Refresh DB so the storefront shows the real title next load
            await supabase
              .from('products')
              .update({
                name: liveName,
                description: liveDesc || product.description,
                updated_at: new Date().toISOString()
              })
              .eq('product_key', product_key);
            console.warn(
              '[sujan] blocked buy — name mismatch',
              product_key,
              'listed=',
              listed,
              'live=',
              liveName
            );
            return res.status(409).json({
              success: false,
              message:
                'This product was updated by the supplier. Please refresh the page and try again.',
              code: 'PRODUCT_CHANGED'
            });
          }
          // Soft drift (same product, minor rename) — keep DB in sync
          if (listed && liveName && listed !== liveName) {
            await supabase
              .from('products')
              .update({
                name: liveName,
                description: liveDesc || product.description,
                updated_at: new Date().toISOString()
              })
              .eq('product_key', product_key);
            product.name = liveName;
          }
        }
      }
    } catch (verifyErr) {
      console.warn('[sujan] live product verify failed', verifyErr?.message || verifyErr);
      // Non-fatal — proceed with DB listing if supplier verify is down
    }

    total = Number(product.price) * qty;
    productName = product.name;


    let couponQuote = null;
    let couponDiscount = 0;
    if (coupon_code) {
      couponQuote = await quoteCoupon(supabase, {
        code: coupon_code,
        userId: user_id,
        subtotal: total,
        appliesTo: 'logs'
      });
      if (!couponQuote.ok) {
        return res.status(400).json({ success: false, message: couponQuote.message || 'Invalid coupon code' });
      }
      couponDiscount = Number(couponQuote.discount || 0);
      total = Number(couponQuote.finalTotal);
    }

    // 2. User balance
    let { data: profile, error: profErr } = await supabase
      .from('profiles')
      .select('balance, balance_usd, customer_id')
      .eq('id', user_id)
      .maybeSingle();

    if (profErr || !profile) {
      const email = auth.user.email || null;
      const name =
        auth.user.user_metadata?.full_name ||
        auth.user.user_metadata?.name ||
        (email ? String(email).split('@')[0] : 'User');
      const customer_id = 'MJ' + String(Date.now()).slice(-8) + Math.random().toString(36).slice(2, 5).toUpperCase();
      const { error: upErr } = await supabase.from('profiles').upsert({
        id: user_id,
        email,
        full_name: name,
        customer_id,
        balance: 0,
        balance_usd: 0,
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' });
      if (upErr) {
        console.error('[sujan] profile upsert', upErr.message || profErr?.message);
        return res.status(400).json({ success: false, message: 'User profile not found' });
      }
      const again = await supabase
        .from('profiles')
        .select('balance, balance_usd, customer_id')
        .eq('id', user_id)
        .maybeSingle();
      profile = again.data;
      if (!profile) {
        return res.status(400).json({ success: false, message: 'User profile not found' });
      }
    }
    originalBalance = Number(profile.balance || 0);
    customerId = profile.customer_id;

    if (!(total > 0)) {
      return res.status(400).json({ success: false, message: 'This product has no price set yet' });
    }

    const cooldown = await claimLogPurchaseCooldown(supabase, user_id, product_key, 10);
    if (cooldown.unavailable) return res.status(503).json({ success: false, message: 'Purchase protection is temporarily unavailable. Please try again shortly.' });
    if (cooldown.blocked) return res.status(429).json({ success: false, code: 'DUPLICATE_PURCHASE_COOLDOWN', message: 'You just submitted this product. Wait 10 seconds before trying again.' });

    // 3. Central atomic debit: NGN first, USD for the remainder.
    debitResult = await debitWallet(supabase, user_id, total);
    if (!debitResult.ok) {
      return res.status(402).json({
        success: false,
        message: debitResult.message || 'Insufficient combined wallet balance.',
        required: total,
        balance_ngn: debitResult.balance_ngn,
        balance_usd: debitResult.balance_usd
      });
    }
    walletDebitId = debitResult.wallet_debit_id;
    const newBalance = debitResult.balance_ngn;
    const newBalanceUsd = debitResult.balance_usd;
    deducted = true;

    // 4. Call Sujan Department
    const orderRef = external_order_id || `MJ-SJ-${String(user_id).slice(0, 8)}-${Date.now()}`;
    supplierOutcomeUnknown = true;
    const supplierRes = await fetch(`${BASE}/reseller/v1/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUJAN_KEY}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ product_id: productId, quantity: qty })
    });

    const orderData = await supplierRes.json().catch(() => ({}));

    // 5. Supplier failed → refund
    if (!supplierRes.ok || orderData.success === false) {
      // Supplier explicitly rejected the order. This is the only post-request
      // outcome that is considered safe for an automatic refund.
      if (supplierRes.status >= 400 && supplierRes.status < 500 && orderData.success === false) {
        supplierOutcomeUnknown = false;
      }
      const refund = await refundWallet(user_id, walletDebitId);

      await supabase.from('transactions').insert({
        user_id,
        customer_id: customerId,
        type: 'purchase_failed',
        category: productName,
        title: productName,
        subtitle: `Failed: ${orderData.message || orderData.code || 'Supplier error'}`,
        amount: `₦${total.toLocaleString()}`,
        amount_ngn: debitResult.ngn_debited,
        amount_usd: debitResult.usd_debited,
        external_reference: String(walletDebitId),
        status: 'failed',
        notes: JSON.stringify(orderData)
      });

      await supabase.from('transactions').insert({
        user_id,
        customer_id: customerId,
        type: 'refund',
        category: productName,
        title: 'Automatic Refund',
        subtitle: 'Sujan Department order failed – balance restored',
        amount: `₦${total.toLocaleString()}`,
        amount_ngn: refund.ngn_restored,
        amount_usd: refund.usd_restored,
        external_reference: String(walletDebitId),
        status: 'refunded'
      });

      return res.status(400).json({
        success: false,
        code: orderData.code || 'SUPPLIER_ERROR',
        message: orderData.message || 'Order failed at supplier. Your balance has been refunded.'
      });
    }

    // Supplier has confirmed fulfilment. Never auto-refund after this point.
    supplierAccepted = true;
    supplierOutcomeUnknown = false;

    // 6. Success → save orders
    const items = extractItems(orderData);
    const supplierOrderId = orderData.data?.order_id || orderData.order_id || orderRef;
    const detailsText = items.map((i) => i.details).filter(Boolean).join('\n\n');
    const reviewRequired = !items.length || !detailsText;
    const rawSupplierPayload = joinRawLogDetails(items) || (items.length ? detailsText : JSON.stringify(orderData.data || orderData));

    console.log('[sujan order] fulfilling', {
      order_id: supplierOrderId,
      product_key,
      product_id: productId,
      product_name: productName,
      supplier_response_raw: orderData
    });

    // ONE row for the full qty — numbered logs under one order_id
    const formatHint = product.display_description || product.description || productName || '';
    // Format each credential independently. Do not call the broken packed
    // multi-log formatter; preserve raw supplier text if a formatter fails.
    const formattedItems = (items || []).map((item) => {
      const raw = String(item.details || '').trim();
      let formatted = raw;
      try { formatted = formatCredentials(raw, formatHint) || raw; }
      catch (formatError) {
        console.error('[sujan order] individual credential formatting failed; raw preserved', formatError?.message || formatError);
      }
      return { ...item, formattedDetails: formatted };
    }).filter((item) => item.formattedDetails);
    const combinedCreds = formattedItems.map((item) => item.formattedDetails).join('\\n\\n') || detailsText || null;
    const combinedRaw = rawSupplierPayload || detailsText || null;
    const insertErr = await insertLogOrder({
      order_id: String(orderRef),
      user_id,
      product_id: product.id,
      product_code: product_key,
      product_name: productName,
      product_type: 'log',
      description: [((product.display_description || product.description || '').trim() || null), reviewRequired ? 'ADMIN REVIEW REQUIRED: supplier confirmed success but returned no usable credential items.' : null].filter(Boolean).join('\n') || null,
      quantity: items.length || qty,
      amount: total,
      wallet_debit_id: walletDebitId,
      status: 'completed',
      login_credentials: reviewRequired ? 'Purchase completed. Delivery is pending admin review. Do not purchase again.' : combinedCreds,
      login_credentials_raw: combinedRaw,
      supplier_ref: items.map((it) => it.ref).filter(Boolean).join(', ') || String(supplierOrderId),
      guide_url: 'https://t.me/mj_hub_tg'
    });
    if (insertErr) {
      console.error('[sujan order] supplier fulfilled but order persistence failed:', insertErr.message, {
        order_id: String(orderRef), supplier_order_id: String(supplierOrderId), wallet_debit_id: String(walletDebitId)
      });
      throw new Error('Supplier fulfilled the order, but MJ HUB could not save the credentials. Reconciliation required.');
    }

    await supabase.from('transactions').insert({
      user_id,
      customer_id: customerId,
      type: 'log',
      category: 'log',
      title: productName,
      subtitle: `Qty: ${qty} · Sujan Department`,
      amount: `₦${total.toLocaleString()}`,
      amount_ngn: debitResult.ngn_debited,
      amount_usd: debitResult.usd_debited,
      external_reference: String(walletDebitId),
      status: 'completed',
      product_details: detailsText,
      supplier_order: orderData.data || orderData
    });

    await supabase
      .from('products')
      .update({
        stock_quantity: Math.max(0, (product.stock_quantity || 0) - qty),
        is_available: (product.stock_quantity || 0) - qty > 0
      })
      .eq('product_key', product_key);

    if (couponQuote && couponQuote.ok && couponQuote.coupon) {
      try {
        await redeemCoupon(supabase, {
          couponId: couponQuote.coupon.id,
          userId: user_id,
          orderRef: (typeof orderRef !== 'undefined' && orderRef) || (typeof supplierOrderId !== 'undefined' ? supplierOrderId : null),
          amountSaved: couponDiscount || 0
        });
      } catch (_) {}
    }

    try {
      await sendPushToUser(supabase, user_id, {
        title: 'Order completed',
        body: 'Your log order is ready. Open My Orders to view details.',
        url: '/my-orders.html',
        type: 'purchase'
      });
    } catch (_) {}
    try {
      await sendPushToAdmins(supabase, {
        title: 'New log order',
        body: String(customerId || 'Customer') + ' bought ' + (productName || 'log') + (qty ? (' ×' + qty) : '') + ' · ₦' + Number(total || 0).toLocaleString(),
        url: '/admin.html',
        type: 'admin_sale'
      });
    } catch (_) {}

    if (reviewRequired) {
      try { await sendPushToAdmins(supabase, { title: 'Log purchase needs review', body: productName + ' supplier purchase succeeded but returned no usable items. Ref: ' + supplierOrderId, url: '/admin.html', type: 'admin_review' }); } catch (_) {}
      return res.status(200).json({ success: true, completed: true, delivery_pending_review: true, message: 'Your purchase was successful. Delivery is being checked by MJ HUB. Do not purchase again.', order_id: supplierOrderId, wallet_debit_id: walletDebitId, total_amount: total, new_balance: newBalance, new_balance_usd: newBalanceUsd });
    }
    return res.status(200).json({
      success: true,
      message: 'Order fulfilled successfully',
      data: {
        items: formattedItems.map((i) => ({ details: i.formattedDetails, ref: i.ref })),
        login_credentials: combinedCreds || null,
        total_amount: total,
        new_balance: newBalance,
        new_balance_usd: newBalanceUsd,
        wallet_debit_id: walletDebitId,
        order_id: orderRef,
        supplier_order_id: supplierOrderId,
        source: 'sujandepartment'
      }
    });
  } catch (err) {
    console.error('sujan order error:', err);

    if (deducted && !supplierAccepted && !supplierOutcomeUnknown) {
      try {
        const refund = await refundWallet(user_id, walletDebitId);

        await supabase.from('transactions').insert({
          user_id,
          customer_id: customerId,
          type: 'refund',
          category: productName || 'Unknown',
          title: 'Automatic Refund',
          subtitle: `System error – ${err.message}`,
          amount: `₦${total.toLocaleString()}`,
          amount_ngn: refund.ngn_restored,
          amount_usd: refund.usd_restored,
          external_reference: String(walletDebitId),
          status: 'refunded',
          notes: err.message
        });
      } catch (refundErr) {
        console.error('CRITICAL: Auto-refund failed', refundErr);
      }
    }

    return res.status(supplierAccepted || supplierOutcomeUnknown ? 202 : 500).json({
      success: false,
      pending: supplierAccepted || supplierOutcomeUnknown,
      message: supplierAccepted
        ? 'The supplier fulfilled your order, but MJ HUB is reconciling delivery. Do not purchase again. Contact support with reference ' + String(walletDebitId || 'pending') + '. Your balance has not been refunded.'
        : supplierOutcomeUnknown
          ? 'The supplier response could not be confirmed. Do not purchase again. Contact support with reference ' + String(walletDebitId || 'pending') + '. Your balance has not been refunded yet.'
          : deducted
            ? 'Something went wrong. Your balance has been refunded.'
            : 'Something went wrong. Please try again.'
    });
  }
}

// ===========================================================================
// DISPATCHER
// ===========================================================================


/** Idempotency: same external_order_id for same user → return existing order, no second charge/delivery */
async function findExistingLogOrder(userId, orderRef) {
  if (!orderRef || !userId) return null;
  try {
    const { data } = await supabase
      .from('orders')
      .select('order_id, product_name, quantity, amount, status, login_credentials, supplier_ref, created_at')
      .eq('order_id', String(orderRef))
      .eq('user_id', userId)
      .maybeSingle();
    if (data && String(data.status || '').toLowerCase() !== 'failed') return data;
  } catch (_) {}
  return null;
}

export default async function handler(req, res) {
  applyApiCors(req, res, { methods: 'GET, POST, OPTIONS' });
  res.setHeader('Content-Type', 'application/json');

  if (handleOptions(req, res)) return;

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({
      success: false,
      message: 'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY'
    });
  }

  try {
    if (req.method === 'GET') {
      const gate = await requireAdminOrCron(req);
      if (gate.error) return res.status(gate.error.status).json({ success: false, message: gate.error.message });
      return await handleSync(req, res);
    }
    if (req.method === 'POST') return await handleOrder(req, res);
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  } catch (error) {
    console.error('sujan handler error:', error);
    return res.status(error.httpStatus || 500).json({
      success: false,
      message: error.message || 'Internal server error'
    });
  }
}
