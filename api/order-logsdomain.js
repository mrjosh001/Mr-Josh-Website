import { createClient } from '@supabase/supabase-js';
import { debitWallet, refundWalletDebit } from '../lib/wallet.js';
import { sendPushToUser, sendPushToAdmins } from '../lib/push.js';
import { quoteCoupon, redeemCoupon } from '../lib/coupons.js';
import { applyApiCors, handleOptions, requireUser, requireAdminOrCron, requireCron } from '../lib/secure.js';
import { formatCredentials } from '../lib/formatCredentials.js';
import { claimLogPurchaseCooldown } from '../lib/logPurchaseProtection.js';
import { handleBulkmailProxyAction } from '../lib/bulkmailProxy.js';
import { sendEmailWithFallback } from '../lib/email-provider.js';
import { readSupplierStock } from '../lib/supplierStock.js';

/**
 * /api/order-logsdomain
 * GET  ?action=sync            → Logs Domain catalog sync
 * GET  ?action=bulkmail_sync   → BulkMail catalog sync
 * GET  ?action=accszone_sync   → AccsZone catalog sync (hidden until admin enables)
 * POST                         → buy Logs Domain product
 *
 * Env: LOGSDOMAIN_API_KEY, BULKMAIL_API_KEY, ACCSZONE_API_KEY,
 *      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const LD_BASE = 'https://logsdomain.com/api/v1';
const LD_KEY = process.env.LOGSDOMAIN_API_KEY;
const BM_BASE = 'https://bulkmail.shop/api/v2';
const BM_KEY = process.env.BULKMAIL_API_KEY || process.env.BULK_MAIL_API_KEY || '';
const AZ_BASE = 'https://accszone.com/api/v1';
const AZ_KEY = process.env.ACCSZONE_API_KEY || process.env.ACCS_ZONE_API_KEY || '';

function categoryIdFromKey(productKey) {
  if (!productKey) return null;
  const m = String(productKey).match(/^ld_(\d+)$/i);
  if (m) return parseInt(m[1], 10);
  const n = parseInt(productKey, 10);
  return Number.isFinite(n) ? n : null;
}


function stripHtml(html) {
  if (!html) return '';
  return String(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function applyLdMarkup(p) {
  const base = Number(p) || 0;
  const finalPrice = Math.ceil(base * (1 + (50 + Math.random() * 50) / 100));
  return Math.max(Math.ceil(finalPrice / 50) * 50, 500);
}

function readLdStock(item) {
  // Logs Domain's documented inventory field is available_quantity. Prefer it
  // over generic quantity/count fields, which may describe order limits rather
  // than sellable inventory.
  const payload = item && item.data && !Array.isArray(item.data) ? item.data : item;
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'available_quantity')) {
    const raw = payload.available_quantity;
    const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/,/g, '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }
  return readSupplierStock(payload);
}

async function handleLdSync(req, res) {
  try {
    if (!LD_KEY) return res.status(503).json({ success: false, message: 'LOGSDOMAIN_API_KEY not configured' });
    const all = [];
    let page = 1;
    let catalogueComplete = false;
    for (;;) {
      const r = await fetch(LD_BASE + '/logs/categories?per_page=100&page=' + page, {
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + LD_KEY },
        cache: 'no-store'
      });
      if (!r.ok) {
        const text = await r.text();
        return res.status(r.status).json({ success: false, message: 'Logs Domain categories ' + r.status + ': ' + text.slice(0, 300) });
      }
      const json = await r.json();
      const batch = Array.isArray(json.data) ? json.data : (json.data && json.data.data);
      if (!Array.isArray(batch)) {
        return res.status(502).json({ success: false, message: 'Logs Domain returned an unreadable catalogue page. Existing product availability was left unchanged.' });
      }
      if (!batch.length) {
        catalogueComplete = true;
        break;
      }
      all.push.apply(all, batch);
      const last = Number((json.meta && (json.meta.last_page || json.meta.total_pages)) || (json.data && json.data.last_page) || 0);
      if ((last > 0 && page >= last) || batch.length < 100) {
        catalogueComplete = true;
        break;
      }
      page += 1;
      if (page > 50) {
        return res.status(502).json({ success: false, message: 'Logs Domain catalogue exceeded the safe pagination limit. Existing product availability was left unchanged.' });
      }
    }
    if (!catalogueComplete || !all.length) {
      return res.status(502).json({ success: false, message: 'Logs Domain catalogue was not fully verified. Existing product availability was left unchanged.' });
    }

    let totalNew = 0, totalUpdated = 0, writeErrors = 0;
    const errorSamples = [];
    const now = new Date().toISOString();

    for (const item of all) {
      const id = item.id ?? item.category_id;
      if (id == null) continue;
      const productKey = 'ld_' + id;
      const name = String(item.name || item.title || ('Logs Domain #' + id)).trim();
      const description = stripHtml(item.description || '') || null;
      const stock = readLdStock(item);
      const supplierPrice = Number(item.price ?? item.unit_price ?? item.cost ?? 0) || 0;
      const sell = applyLdMarkup(supplierPrice);

      const { data: existing, error: existingError } = await supabase
        .from('products')
        .select('product_key, admin_hidden, description, display_description, price_manual')
        .eq('product_key', productKey)
        .maybeSingle();

      if (existingError) {
        console.error('[logsdomain sync] existing-product lookup failed', productKey, existingError.message);
        return res.status(500).json({
          success: false,
          message: 'Could not verify existing product visibility settings. Catalogue sync stopped.'
        });
      }

      if (existing) {
        // Refresh supplier name and description while keeping MJ HUB price/category
        // and any deliberate custom display-description override.
        const patch = {
          name,
          description,
          supplier_price: supplierPrice,
          stock_quantity: stock,
          source: 'logsdomain',
          updated_at: now
        };
        const previousDescription = String(existing.description || '').trim();
        const previousDisplayDescription = String(existing.display_description || '').trim();
        // Logs Domain products are stock-backed. Preserve deliberate display overrides;
        // only refresh the customer description when it still mirrors the supplier text.
        if (!previousDisplayDescription || previousDisplayDescription === previousDescription) {
          patch.display_description = description;
        }
        if (stock <= 0) patch.is_available = false;
        else if (existing.admin_hidden) { /* stay hidden */ }
        else patch.is_available = true;
        const { error } = await supabase.from('products').update(patch).eq('product_key', productKey);
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else totalUpdated++;
      } else {
        const { error } = await supabase.from('products').insert({
          product_key: productKey,
          name,
          price: sell,
          supplier_price: supplierPrice,
          stock_quantity: stock,
          is_available: stock > 0,
          source: 'logsdomain',
          description,
          display_description: description,
          updated_at: now
        });
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else totalNew++;
      }
    }

    let staleProductsMarkedUnavailable = 0;
    // Only reconcile removed supplier products after every catalogue page was
    // read and every current supplier product was written successfully. This
    // prevents a partial sync or transient DB error from hiding valid products.
    if (writeErrors === 0) {
      const existingLogProducts = [];
      for (let offset = 0; ; offset += 1000) {
        const { data: rows, error: existingLogsError } = await supabase.from('products').select('product_key')
          .eq('source', 'logsdomain').range(offset, offset + 999);
        if (existingLogsError) return res.status(500).json({ success: false, message: 'Catalogue refreshed, but removed-product reconciliation failed. Existing visibility was left unchanged.' });
        existingLogProducts.push(...(rows || []));
        if (!rows || rows.length < 1000) break;
      }
      const supplierKeys = new Set(all.map((item) => {
        const id = item && (item.id ?? item.category_id);
        return id == null ? null : 'ld_' + id;
      }).filter(Boolean));
      const staleKeys = (existingLogProducts || [])
        .map((item) => item.product_key)
        .filter((key) => key && !supplierKeys.has(key));
      for (const staleKey of staleKeys) {
        const { error } = await supabase.from('products').update({
          stock_quantity: 0,
          is_available: false,
          updated_at: now
        }).eq('product_key', staleKey).eq('source', 'logsdomain');
        if (error) {
          writeErrors++;
          if (errorSamples.length < 3) errorSamples.push(error.message);
        } else {
          staleProductsMarkedUnavailable++;
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Logs Domain sync complete',
      synced: all.length,
      new_products: totalNew,
      updated_products: totalUpdated,
      stale_products_marked_unavailable: staleProductsMarkedUnavailable,
      write_errors: writeErrors,
      error_samples: errorSamples
    });
  } catch (err) {
    console.error('[logsdomain sync]', err);
    return res.status(500).json({ success: false, message: err.message || 'Logs Domain sync failed' });
  }
}

async function bmFetch(path, opts) {
  opts = opts || {};
  try {
    const res = await fetch(BM_BASE + path, {
      method: opts.method || 'GET',
      headers: {
        'X-API-Key': BM_KEY,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'MJ-HUB/1.0 (+https://app.mjhub.store)'
      },
      cache: 'no-store',
      body: opts.body != null ? JSON.stringify(opts.body) : undefined
    });
    const rawBody = await res.text();
    let data = {};
    try { data = rawBody ? JSON.parse(rawBody) : {}; } catch (_) { data = { raw_response: rawBody.slice(0, 1000) }; }
    return { ok: res.ok, status: res.status, data, rawBody };
  } catch (e) {
    return { ok: false, status: 502, data: { error: e.message || 'Network request failed' }, networkError: true };
  }
}

// Some BulkMail catalogue items are not available through GET /products/{id}
// even though they are present in the paginated catalogue. Fall back to the
// canonical catalogue response before treating a listed product as missing.
function bmCatalogueProducts(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const queue = [root, root.data, root.result, root.catalogue, root.catalog];
  const seen = new Set();
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      if (node.some((item) => item && typeof item === 'object' && (item.id != null || item.product_id != null || item.productId != null))) return node;
      continue;
    }
    for (const key of ['products', 'items', 'results', 'records', 'data']) {
      if (node[key] != null) queue.push(node[key]);
    }
  }
  return [];
}

function bulkmailAvailability(product) {
  const negativeStatuses = new Set(['inactive', 'disabled', 'unavailable', 'out_of_stock', 'out-of-stock', 'sold_out', 'sold-out', 'discontinued', 'deleted', 'paused', 'not_available']);
  const positiveStatuses = new Set(['active', 'available', 'in_stock', 'in-stock', 'enabled', 'published']);
  const falseValues = new Set([false, 0, '0', 'false', 'no', 'off']);
  const trueValues = new Set([true, 1, '1', 'true', 'yes', 'on']);
  const statusKeys = new Set(['status', 'availability_status', 'product_status', 'state']);
  const flagKeys = new Set(['is_available', 'available', 'active', 'is_active', 'enabled', 'is_enabled', 'in_stock', 'instock', 'can_purchase', 'purchasable']);
  const seen = new Set();
  let explicitlyUnavailable = false;
  let explicitlyAvailable = false;
  const visit = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const [rawKey, value] of Object.entries(node)) {
      const key = String(rawKey).toLowerCase();
      if (statusKeys.has(key) && typeof value === 'string') {
        const status = value.trim().toLowerCase().replace(/[\\s]+/g, '_');
        if (negativeStatuses.has(status)) explicitlyUnavailable = true;
        if (positiveStatuses.has(status)) explicitlyAvailable = true;
      }
      if (flagKeys.has(key)) {
        if (falseValues.has(value)) explicitlyUnavailable = true;
        if (trueValues.has(value)) explicitlyAvailable = true;
      }
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(product);
  return explicitlyUnavailable ? false : (explicitlyAvailable ? true : null);
}

function bulkmailStock(product) {
  const supplierAvailability = bulkmailAvailability(product);
  return supplierAvailability === false ? 0 : readSupplierStock(product);
}

function bmCatalogueLastPage(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const queue = [root, root.meta, root.pagination, root.data, root.data && root.data.meta, root.data && root.data.pagination];
  const seen = new Set();
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const value = Number(node.total_pages || node.last_page || node.lastPage || node.last_page_number || 0);
    if (value > 0) return value;
    for (const key of ['meta', 'pagination', 'data']) if (node[key] && typeof node[key] === 'object') queue.push(node[key]);
  }
  return 0;
}

async function bmFindProductInCatalog(productId) {
  const targetId = String(productId);
  for (let page = 1; page <= 50; page++) {
    const response = await bmFetch('/products?page=' + page + '&per_page=100');
    if (!response.ok || !response.data || response.data.success === false) {
      return { ok: false, status: response.status || 502, product: null };
    }
    const batch = bmCatalogueProducts(response.data);
    const found = batch.find((item) =>
      item && String(item.id ?? item.product_id ?? item.productId ?? '') === targetId
    );
    if (found) return { ok: true, status: 200, product: found };
    const lastPage = bmCatalogueLastPage(response.data);
    if (!batch.length) return { ok: false, status: 502, product: null, reason: 'unrecognized_catalogue_response' };
    if (lastPage > 0) {
      if (page >= lastPage) break;
    } else if (batch.length < 100) {
      break;
    }
  }
  return { ok: true, status: 404, product: null };
}

function bmSellPriceNgn(usd) {
  const rate = 1450;
  const supplierNgn = Number(usd || 0) * rate;
  return Math.ceil(Math.max(supplierNgn * 1.7, supplierNgn + 500, 1000) / 50) * 50;
}

const BM_TIKTOK_CATEGORY = 'ALL COUNTRIES TIKTOK';

// These two BulkMail mailbox products have approved retail prices and belong in Mails.
// Visibility follows live supplier stock: positive stock = visible, zero stock = hidden.
const BM_MAIL_PRODUCTS = {
  bm_904: { price: 1000 },
  bm_1333: { price: 2000 }
};

function isBulkmailTikTokProduct(name) {
  const value = String(name || '').trim();
  return /tiktok/i.test(value) && !/^(gmail|hotmail|outlook)\b/i.test(value);
}

function bulkmailIsMadeToOrder(product) {
  const seen = new Set();
  const visit = (value, key) => {
    if (value == null) return false;
    if (typeof value === 'string') {
      return /made\\s*[-_]?\\s*to\\s*[-_]?\\s*order/i.test(value) &&
        /stock|availability|fulfil|fulfill|delivery|processing|status|type/i.test(String(key || ''));
    }
    if (typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    return Object.keys(value).some((childKey) => visit(value[childKey], childKey));
  };
  return visit(product, '');
}

function cleanBulkmailText(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/<[^>]*>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function bulkmailTikTokPrice(usd) {
  // Higher-cost supplier stock is the premium tier; the lower-cost tier is standard.
  return Number(usd || 0) > 0.1 ? 2500 : 2000;
}

// These specific BulkMail products are approved for automatic stock-based visibility.
// A positive supplier stock count makes them visible; zero stock hides them.
// All other BulkMail products retain the existing admin-controlled visibility rules.
const BM_STOCK_VISIBILITY_KEYS = new Set([
  'bm_477', 'bm_956', 'bm_957',
  'bm_1018', 'bm_954', 'bm_149', 'bm_148', 'bm_1028', 'bm_162',
  'bm_953', 'bm_147', 'bm_159', 'bm_156', 'bm_173', 'bm_165',
  'bm_749', 'bm_142', 'bm_1023', 'bm_1022', 'bm_166', 'bm_150',
  'bm_145', 'bm_952', 'bm_172', 'bm_153', 'bm_176', 'bm_168',
  'bm_955', 'bm_144', 'bm_1020', 'bm_163', 'bm_160', 'bm_170',
  'bm_146', 'bm_155', 'bm_161', 'bm_152', 'bm_164', 'bm_167',
  'bm_154', 'bm_1025', 'bm_1026', 'bm_171', 'bm_143', 'bm_175',
  'bm_1024', 'bm_1019', 'bm_1029', 'bm_1027', 'bm_169', 'bm_1021',
  'bm_157', 'bm_174', 'bm_151', 'bm_158'
]);

async function handleBulkmailSync(req, res) {
  try {
    if (!BM_KEY) return res.status(503).json({ success: false, message: 'BULKMAIL_API_KEY not configured' });
    const all = [];
    let page = 1;
    let catalogueComplete = false;
    for (;;) {
      const g = await bmFetch('/products?page=' + page + '&per_page=100');
      if (!g.ok || !g.data || g.data.success === false) {
        return res.status(g.status || 502).json({ success: false, message: (g.data && (g.data.error || g.data.message)) || 'BulkMail products failed. Existing availability was left unchanged.' });
      }
      const batch = bmCatalogueProducts(g.data);
      if (!batch.length) {
        if (page === 1) {
          console.error('[bulkmail sync] unrecognized catalogue response', {
            http_status: g.status,
            top_level_keys: Object.keys(g.data || {}).slice(0, 25),
            data_type: Array.isArray(g.data && g.data.data) ? 'array' : typeof (g.data && g.data.data)
          });
          return res.status(502).json({ success: false, message: 'Supplier catalogue response could not be read. Existing product availability was left unchanged.' });
        }
        catalogueComplete = true;
        break;
      }
      all.push.apply(all, batch);
      const lastPage = bmCatalogueLastPage(g.data);
      if (lastPage > 0 && page >= lastPage) { catalogueComplete = true; break; }
      if (lastPage === 0 && batch.length < 100) { catalogueComplete = true; break; }
      page += 1;
      if (page > 50) {
        return res.status(502).json({ success: false, message: 'BulkMail catalogue exceeded the safe pagination limit. Existing availability was left unchanged.' });
      }
    }
    if (!catalogueComplete || !all.length) {
      return res.status(502).json({ success: false, message: 'BulkMail catalogue was not fully verified. Existing availability was left unchanged.' });
    }

    let totalNew = 0, totalUpdated = 0, writeErrors = 0;
    const errorSamples = [];
    const now = new Date().toISOString();

    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      if (p.id == null) continue;
      const productKey = 'bm_' + p.id;
      const usd = Number(p.price || 0) || 0;
      // Use the shared parser for available_stock and nested stock payloads too.
      const stockQty = bulkmailStock(p);
      const name = String(p.name || p.sku || ('BulkMail #' + p.id)).trim();
      const isTikTok = isBulkmailTikTokProduct(name);
      const mailProduct = BM_MAIL_PRODUCTS[productKey] || null;
      const sell = isTikTok ? bulkmailTikTokPrice(usd) : (mailProduct ? mailProduct.price : bmSellPriceNgn(usd));
      const supplierDescription = cleanBulkmailText(p.description || '') || '';
      const madeToOrder = bulkmailIsMadeToOrder(p);
      const fulfilmentMarker = 'Fulfilment: Made to order (manual supplier processing)';
      const description = [supplierDescription, madeToOrder ? fulfilmentMarker : ''].filter(Boolean).join('\\n') || null;

      const { data: existing, error: existingError } = await supabase.from('products').select('product_key, admin_hidden, price_manual, description, display_description').eq('product_key', productKey).maybeSingle();
      if (existingError) return res.status(500).json({ success: false, message: 'Could not verify existing product settings. Catalogue sync stopped.' });
      if (existing) {
        // TikTok listings follow the supplier's exact stock on every sync.
        const patch = {
          name,
          description,
          supplier_price: usd,
          stock_quantity: stockQty,
          source: 'bulkmail',
          updated_at: now
        };
        const previousDescription = String(existing.description || '').trim();
        const previousDisplayDescription = String(existing.display_description || '').trim();
        if (!previousDisplayDescription || previousDisplayDescription === previousDescription) {
          patch.display_description = description;
        }
        if (madeToOrder) {
          patch.is_available = existing.admin_hidden !== true;
        } else if (isTikTok) {
          patch.category = BM_TIKTOK_CATEGORY;
          patch.price = sell;
          patch.is_available = stockQty > 0 && existing.admin_hidden !== true;
        } else if (mailProduct) {
          patch.category = 'MAILS';
          if (existing.price_manual !== true) patch.price = mailProduct.price;
          patch.is_available = stockQty > 0 && existing.admin_hidden !== true;
        } else if (existing.admin_hidden) {
          // Preserve admin visibility decisions for every non-TikTok BulkMail product.
        } else if (BM_STOCK_VISIBILITY_KEYS.has(productKey)) {
          patch.is_available = stockQty > 0;
        } else if (stockQty <= 0) patch.is_available = false;
        else patch.is_available = true;
        const { error } = await supabase.from('products').update(patch).eq('product_key', productKey);
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); } else totalUpdated++;
      } else {
        const { error } = await supabase.from('products').insert({
          product_key: productKey, name: name, price: sell, supplier_price: usd, stock_quantity: stockQty,
          is_available: madeToOrder || (isTikTok ? stockQty > 0 : (mailProduct ? stockQty > 0 : (BM_STOCK_VISIBILITY_KEYS.has(productKey) && stockQty > 0))),
          admin_hidden: madeToOrder ? false : (isTikTok ? stockQty <= 0 : (mailProduct ? stockQty <= 0 : !BM_STOCK_VISIBILITY_KEYS.has(productKey))),
          category: isTikTok ? BM_TIKTOK_CATEGORY : (mailProduct ? 'MAILS' : 'BulkMail'), source: 'bulkmail',
          description: description, display_description: description, updated_at: now
        });
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); } else totalNew++;
      }
    }
    // Reconcile all numeric BulkMail product IDs after every catalogue write succeeds.
    // Exclude proxy keys (bm_proxy_*) and custom/manual keys.
    let missingDisabled = 0;
    if (writeErrors === 0) {
      const supplierIds = new Set(all.map((item) => String(item.id ?? item.product_id ?? item.productId ?? '')).filter(Boolean));
      const managedProducts = [];
      for (let offset = 0; ; offset += 1000) {
        const { data: rows, error: managedError } = await supabase.from('products').select('product_key')
          .eq('source', 'bulkmail').range(offset, offset + 999);
        if (managedError) return res.status(500).json({ success: false, message: 'Catalogue synced, but missing-product reconciliation could not verify local products.' });
        managedProducts.push(...(rows || []));
        if (!rows || rows.length < 1000) break;
      }
      for (const local of managedProducts) {
        const key = String(local.product_key || '');
        if (!/^bm_\\d+$/i.test(key) || supplierIds.has(key.slice(3))) continue;
        const { error } = await supabase.from('products').update({ stock_quantity: 0, is_available: false, updated_at: now })
          .eq('product_key', key).eq('source', 'bulkmail');
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else missingDisabled++;
      }
    }

    return res.status(200).json({ success: true, message: 'BulkMail sync complete', synced: all.length, missing_products_disabled: missingDisabled, new_products: totalNew, updated_products: totalUpdated, write_errors: writeErrors, error_samples: errorSamples });
  } catch (err) {
    console.error('[bulkmail sync]', err);
    return res.status(500).json({ success: false, message: err.message || 'BulkMail sync failed' });
  }
}

function azSellPriceNgn(usd) {
  const rate = 1450;
  const supplierNgn = Number(usd || 0) * rate;
  return Math.ceil(Math.max(supplierNgn * 1.8, supplierNgn + 500, 1000) / 50) * 50;
}

async function azFetch(path) {
  if (!AZ_KEY) return { ok: false, status: 503, data: { message: 'ACCSZONE_API_KEY not configured' } };
  try {
    const res = await fetch(AZ_BASE + path, {
      method: 'GET',
      headers: { 'X-API-Key': AZ_KEY, Accept: 'application/json' }
    });
    const data = await res.json().catch(function () { return {}; });
    return { ok: res.ok, status: res.status, data: data };
  } catch (e) {
    return { ok: false, status: 502, data: { message: e.message || 'AccsZone fetch failed' } };
  }
}

async function handleAccszoneSync(req, res) {
  try {
    if (!AZ_KEY) return res.status(503).json({ success: false, message: 'ACCSZONE_API_KEY not configured' });
    const all = [];
    let page = 1;
    let catalogueComplete = false;
    for (;;) {
      const g = await azFetch('/listings?page=' + page + '&include=description');
      if (!g.ok || g.data.success === false) {
        const msg = (g.data && (g.data.message || g.data.error_code)) || ('HTTP ' + g.status);
        return res.status(g.status || 502).json({ success: false, message: 'AccsZone listings failed on page ' + page + ': ' + msg + '. Existing availability was left unchanged.' });
      }
      const batch = Array.isArray(g.data && g.data.data) ? g.data.data : null;
      if (!batch) return res.status(502).json({ success: false, message: 'AccsZone returned an unreadable catalogue page. Existing availability was left unchanged.' });
      if (!batch.length) { catalogueComplete = true; break; }
      all.push.apply(all, batch);
      const meta = (g.data && g.data.meta) || {};
      const lastPage = Number(meta.last_page || meta.total_pages || 0);
      if ((lastPage > 0 && page >= lastPage) || (lastPage <= 0 && batch.length < 100)) { catalogueComplete = true; break; }
      page += 1;
      if (page > 80) return res.status(502).json({ success: false, message: 'AccsZone catalogue exceeded the safe pagination limit. Existing availability was left unchanged.' });
      if (page % 25 === 0) await new Promise(function (r) { setTimeout(r, 2100); });
    }
    if (!catalogueComplete || !all.length) return res.status(502).json({ success: false, message: 'AccsZone catalogue was incomplete or empty. Existing availability was left unchanged.' });

    let totalNew = 0, totalUpdated = 0, writeErrors = 0;
    const errorSamples = [];
    const now = new Date().toISOString();

    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      const id = item.id != null ? item.id : item.ad_id;
      if (id == null) continue;
      const productKey = 'az_' + id;
      const usd = Number(item.price != null ? item.price : (item.unit_price != null ? item.unit_price : 0)) || 0;
      const stockQty = readSupplierStock(item);
      const sell = azSellPriceNgn(usd);
      const name = String(item.name || item.title || item.slug || ('AccsZone #' + id)).trim();
      const category = String(
        (item.category && (item.category.name || item.category.title)) ||
        item.category_name || item.subcategory_name || 'AccsZone'
      ).trim() || 'AccsZone';
      const description = stripHtml(item.description || item.short_description || '') || null;

      const { data: existing } = await supabase
        .from('products')
        .select('product_key, admin_hidden, is_available, description, display_description')
        .eq('product_key', productKey)
        .maybeSingle();

      if (existing) {
        // Refresh supplier name and description, but retain admin price/category,
        // visibility controls, and deliberate custom display-description overrides.
        const patch = {
          name,
          description,
          supplier_price: usd,
          stock_quantity: stockQty,
          source: 'accszone',
          updated_at: now
        };
        const previousDescription = String(existing.description || '').trim();
        const previousDisplayDescription = String(existing.display_description || '').trim();
        if (!previousDisplayDescription || previousDisplayDescription === previousDescription) {
          patch.display_description = description;
        }
        // AccsZone stays admin-gated: do not auto-show when stock returns unless admin enabled it.
        if (stockQty <= 0) patch.is_available = false;
        else if (existing.admin_hidden || existing.is_available === false) { /* stay hidden until admin enables */ }
        else patch.is_available = true;
        const { error } = await supabase.from('products').update(patch).eq('product_key', productKey);
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else totalUpdated++;
      } else {
        const { error } = await supabase.from('products').insert({
          product_key: productKey, name: name, price: sell, supplier_price: usd, stock_quantity: stockQty,
          is_available: false, category: category, source: 'accszone', description: description, display_description: description, updated_at: now
        });
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else totalNew++;
      }
    }

    let missingDisabled = 0;
    if (writeErrors === 0) {
      const liveKeys = new Set(all.map((item) => { const id = item.id != null ? item.id : item.ad_id; return id == null ? null : 'az_' + id; }).filter(Boolean));
      const localRows = [];
      for (let offset = 0; ; offset += 1000) {
        const { data: rows, error } = await supabase.from('products').select('product_key').eq('source', 'accszone').range(offset, offset + 999);
        if (error) return res.status(500).json({ success: false, message: 'AccsZone synced, but removed-product reconciliation failed. Existing visibility was left unchanged.' });
        localRows.push(...(rows || []));
        if (!rows || rows.length < 1000) break;
      }
      for (const row of localRows) {
        const key = String(row.product_key || '');
        if (!key || liveKeys.has(key)) continue;
        const { error } = await supabase.from('products').update({ stock_quantity: 0, is_available: false, updated_at: now }).eq('product_key', key).eq('source', 'accszone');
        if (error) { writeErrors++; if (errorSamples.length < 3) errorSamples.push(error.message); }
        else missingDisabled++;
      }
    }

    return res.status(200).json({
      success: true,
      message: 'AccsZone sync complete (products stay hidden until you enable them)',
      missing_products_disabled: missingDisabled,
      synced: all.length, new_products: totalNew, updated_products: totalUpdated,
      write_errors: writeErrors, error_samples: errorSamples
    });
  } catch (err) {
    console.error('[accszone sync]', err);
    return res.status(500).json({ success: false, message: err.message || 'AccsZone sync failed' });
  }
}


function isBulkmailManualDelivery(items, status) {
  const state = String(status || '').toLowerCase();
  const text = (Array.isArray(items) ? items : []).map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item.data === 'string') return item.data;
    if (item && typeof item.details === 'string') return item.details;
    return '';
  }).join(' ');
  return /manual|send.{0,30}admin|outside delivery hours|preparing your order|issuing your|delivery hours/i.test(text) ||
    /manual|pending_review|awaiting_delivery/.test(state);
}

async function handleBulkmailProductOrder(req, res, body) {
  let userAuth;
  try { userAuth = await requireUser(req); }
  catch (_) { return res.status(503).json({ success: false, message: 'Authentication service is temporarily unavailable' }); }
  if (userAuth.error) return res.status(userAuth.error.status).json({ success: false, message: userAuth.error.message });
  const userId = userAuth.user.id;
  if (body.user_id && String(body.user_id) !== String(userId)) {
    return res.status(403).json({ success: false, message: 'You cannot place an order for another account' });
  }
  if (!BM_KEY) return res.status(503).json({ success: false, message: 'BULKMAIL_API_KEY not configured' });

  const productKey = String(body.product_key || '');
  const productMatch = productKey.match(/^bm_(\d+)$/i);
  if (!productMatch) return res.status(400).json({ success: false, message: 'Invalid product selection' });
  const productId = Number(productMatch[1]);
  const quantity = Number(body.quantity || 1);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
    return res.status(400).json({ success: false, message: 'Quantity must be between 1 and 100' });
  }
  const orderRef = String(body.external_order_id || '').trim();
  if (!orderRef || orderRef.length > 100) {
    return res.status(400).json({ success: false, message: 'A valid order reference is required' });
  }

  let debitId = null;
  let debited = false;
  let supplierAccepted = false;
  let localOrderInserted = false;
  let total = 0;
  let product = null;
  let customerId = null;
  let couponQuote = null;
  let couponDiscount = 0;

  try {
    const { data: priorOrder, error: priorError } = await supabase.from('orders')
      .select('order_id, status, login_credentials, amount, supplier_ref')
      .eq('order_id', orderRef).eq('user_id', userId).maybeSingle();
    if (priorError) throw new Error('Could not verify this order reference. Please retry safely.');
    if (priorOrder) {
      if (priorOrder.status === 'completed') {
        return res.status(200).json({ success: true, idempotent: true, message: 'Order already completed',
          data: { order_id: orderRef, items: [{ details: priorOrder.login_credentials || '' }], total_amount: priorOrder.amount } });
      }
      if (['processing', 'pending', 'pending_review', 'refund_pending', 'reconciliation_required'].includes(String(priorOrder.status).toLowerCase())) {
        return res.status(202).json({ success: true, pending: true, code: 'ORDER_STILL_PROCESSING',
          message: 'This purchase is still being verified. Do not submit it again. Contact support if it remains pending.', order_id: orderRef });
      }
      if (String(priorOrder.status).toLowerCase() === 'failed') {
        return res.status(409).json({ success: false, code: 'ORDER_FAILED_RETRY_WITH_NEW_REFERENCE',
          message: 'The previous attempt failed and its wallet refund was completed. You can safely retry this purchase.' });
      }
      return res.status(409).json({ success: false, code: 'ORDER_REFERENCE_CONFLICT',
        message: 'This order reference is already associated with another purchase. Please reopen checkout before retrying.' });
    }

    const { data: localProduct, error: productError } = await supabase.from('products')
      .select('id, product_key, name, display_name, price, stock_quantity, source, is_available, admin_hidden, description, display_description')
      .eq('product_key', productKey).maybeSingle();
    if (productError || !localProduct || String(localProduct.source || '').toLowerCase() !== 'bulkmail') {
      return res.status(404).json({ success: false, message: 'This product is no longer available. Refresh the page and try again.' });
    }
    if (localProduct.is_available !== true || localProduct.admin_hidden === true) {
      return res.status(409).json({ success: false, message: 'This product is currently unavailable' });
    }

    // Verify live supplier stock before taking customer funds.
    let supplierProductResponse = await bmFetch('/products/' + productId);
    let supplierPayload = supplierProductResponse.data || {};
    let supplierProduct = supplierPayload.data || supplierPayload.product || null;
    if ((!supplierProductResponse.ok || !supplierProduct || supplierPayload.success === false) &&
        supplierProductResponse.status === 404) {
      const catalogueMatch = await bmFindProductInCatalog(productId);
      if (catalogueMatch.ok && catalogueMatch.product) {
        supplierProductResponse = { ok: true, status: 200, data: { success: true, data: catalogueMatch.product }, source: 'catalogue_fallback' };
        supplierPayload = supplierProductResponse.data;
        supplierProduct = catalogueMatch.product;
      } else if (catalogueMatch.ok && !catalogueMatch.product) {
        // A missing match is not proof of delisting unless the supplier catalogue
        // response has been positively recognized and fully traversed. Never
        // overwrite local stock/visibility from an uncertain lookup.
        console.warn('[bulkmail availability] product not found in recognized catalogue', {
          product_key: productKey,
          supplier_product_id: productId
        });
        return res.status(503).json({
          success: false,
          code: 'PRODUCT_AVAILABILITY_UNVERIFIED',
          message: 'We couldn’t verify this product’s availability right now. No funds were taken. Please try again shortly.'
        });
      } else {
        supplierProductResponse = { ...supplierProductResponse, catalogueLookupFailed: true };
      }
    }
    if (supplierProduct && typeof supplierProduct === 'object' && supplierProduct.data &&
        typeof supplierProduct.data === 'object' && !Array.isArray(supplierProduct.data)) {
      supplierProduct = supplierProduct.data;
    }
    if (!supplierProductResponse.ok || !supplierProduct || typeof supplierProduct !== 'object' ||
        supplierPayload.success === false) {
      console.error('[bulkmail availability] verification failed', {
        product_key: productKey,
        http_status: supplierProductResponse.status,
        network_error: Boolean(supplierProductResponse.networkError),
        catalogue_lookup_failed: Boolean(supplierProductResponse.catalogueLookupFailed),
        supplier_error: String(supplierPayload.error || supplierPayload.message || '').slice(0, 240),
        response_shape: Object.keys(supplierPayload).slice(0, 20)
      });
      return res.status(503).json({
        success: false,
        code: 'PRODUCT_AVAILABILITY_UNVERIFIED',
        message: 'We couldn’t verify this product’s availability right now. No funds were taken. Please try again shortly.'
      });
    }
    const stock = bulkmailStock(supplierProduct);
    if (bulkmailAvailability(supplierProduct) === false || stock < quantity) {
      console.info('[bulkmail availability] insufficient stock', {
        product_key: productKey,
        requested_quantity: quantity,
        available_quantity: stock
      });
      return res.status(409).json({
        success: false,
        code: 'INSUFFICIENT_STOCK',
        message: 'This product is currently unavailable in the selected quantity. Refresh the page and try again.'
      });
    }
    if (Array.isArray(supplierProduct.allowed_quantities) && supplierProduct.allowed_quantities.length &&
        !supplierProduct.allowed_quantities.map(Number).includes(quantity)) {
      return res.status(400).json({ success: false, message: 'Choose one of the supported pack quantities: ' + supplierProduct.allowed_quantities.join(', ') });
    }

    product = localProduct;
    const customerProductName = String(product.display_name || product.name || 'Product').trim();
    const { data: profile, error: profileError } = await supabase.from('profiles')
      .select('balance, balance_usd, customer_id, email, full_name').eq('id', userId).single();
    if (profileError || !profile) return res.status(400).json({ success: false, message: 'User profile not found' });
    customerId = profile.customer_id;
    total = Number(product.price || 0) * quantity;
    if (!(total > 0) || !Number.isFinite(total)) return res.status(400).json({ success: false, message: 'This product has no valid price set' });

    const couponCode = body.coupon_code || body.code || null;
    if (couponCode) {
      couponQuote = await quoteCoupon(supabase, { code: couponCode, userId, subtotal: total, appliesTo: 'logs' });
      if (!couponQuote.ok) return res.status(400).json({ success: false, message: couponQuote.message || 'Invalid coupon code' });
      couponDiscount = Number(couponQuote.discount || 0);
      total = Number(couponQuote.finalTotal);
    }

    const debit = await debitWallet(supabase, userId, total);
    if (!debit.ok) return res.status(402).json({
      success: false, message: debit.message || 'Insufficient combined wallet balance.',
      required: total, balance_ngn: debit.balance_ngn, balance_usd: debit.balance_usd
    });
    debitId = debit.wallet_debit_id;
    debited = true;

    const placeholder = {
      order_id: orderRef, user_id: userId, product_id: product.id, product_code: productKey,
      product_name: customerProductName, product_type: 'log', description: product.display_description || product.description || null,
      quantity, amount: total, wallet_debit_id: debitId, status: 'processing',
      login_credentials: 'BulkMail order is being processed. Do not purchase again.',
      login_credentials_raw: null, supplier_ref: null, guide_url: 'https://t.me/mj_hub_tg'
    };
    const { error: insertError } = await supabase.from('orders').insert(placeholder);
    if (insertError) throw new Error('Could not safely reserve this order. Your wallet will be refunded.');
    localOrderInserted = true;

    let supplierResponse;
    try {
      supplierResponse = await bmFetch('/orders', { method: 'POST', body: { product_id: productId, quantity } });
    } catch (supplierNetworkError) {
      supplierResponse = { ok: false, status: 502, networkError: true, data: {} };
    }

    const supplierData = supplierResponse.data || {};
    // A parsed, explicit supplier rejection is definitive even when the supplier
    // responds with HTTP 5xx. Only transport failures or 5xx responses without
    // an explicit rejection are ambiguous and require reconciliation.
    if (supplierResponse.networkError || (supplierResponse.status >= 500 && supplierData.success !== false)) {
      // Supplier may have accepted the request before the connection failed.
      // Keep the debit and mark pending review to prevent a duplicate supplier order.
      await supabase.from('orders').update({
        status: 'pending_review',
        login_credentials: 'Supplier response is being reconciled. Do not purchase again. Reference: ' + orderRef,
        login_credentials_raw: supplierResponse.rawBody != null ? supplierResponse.rawBody : null
      }).eq('order_id', orderRef).eq('user_id', userId);
      await supabase.from('transactions').insert({
        user_id: userId, customer_id: customerId, type: 'log', category: customerProductName,
        title: customerProductName, subtitle: 'BulkMail response requires reconciliation · ' + orderRef,
        amount: '₦' + total.toLocaleString('en-NG'), amount_ngn: total, status: 'pending',
        external_reference: orderRef, notes: 'BulkMail request outcome uncertain; manual reconciliation required.'
      });
      supplierAccepted = true;
      return res.status(202).json({ success: true, pending: true, message: 'Your purchase is being confirmed. Do not submit it again. Contact support with reference ' + orderRef, order_id: orderRef });
    }

    if (!supplierResponse.ok || supplierData.success !== true) {
      const reason = String(supplierData.error || supplierData.message || 'BulkMail rejected the order').slice(0, 250);
      const refund = await refundWalletDebit(supabase, userId, debitId);
      if (!refund.ok) {
        await supabase.from('orders').update({ status: 'refund_pending', login_credentials: 'Supplier rejected the order. Refund requires support review.' })
          .eq('order_id', orderRef).eq('user_id', userId);
        return res.status(202).json({ success: false, pending: true, message: 'Supplier rejected the order, but the refund needs support review. Reference: ' + orderRef });
      }
      await supabase.from('orders').update({
        status: 'failed',
        login_credentials: 'BulkMail rejected the order. Wallet refunded.',
        login_credentials_raw: supplierResponse.rawBody != null ? supplierResponse.rawBody : JSON.stringify(supplierData)
      }).eq('order_id', orderRef).eq('user_id', userId);
      return res.status(400).json({ success: false, message: reason + '. Your wallet has been refunded.' });
    }

    supplierAccepted = true;
    const supplierOrder = supplierData.data || {};
    const supplierOrderId = String(supplierOrder.order_id || supplierOrder.id || '');
    let items = Array.isArray(supplierOrder.items) ? supplierOrder.items : [];
    let status = String(supplierOrder.status || 'completed').toLowerCase();

    // BulkMail may return pending with partial/no lines. Retrieve the canonical order record once.
    if (supplierOrderId && (!items.length || status === 'pending')) {
      const detail = await bmFetch('/orders/' + encodeURIComponent(supplierOrderId));
      if (detail.ok && detail.data && detail.data.success !== false) {
        const full = detail.data.data || {};
        if (Array.isArray(full.items) && full.items.length) items = full.items;
        status = String(full.status || status).toLowerCase();
      }
    }

    const lines = items.map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item.data === 'string') return item.data.trim();
      if (item && typeof item.details === 'string') return item.details.trim();
      return '';
    }).filter(Boolean);
    const rawCredentials = lines.join('\n\n');
    const manualDelivery = isBulkmailManualDelivery(items, status);
    // Use the shared supplier formatter for completed BulkMail deliveries.
    // Keep the exact supplier payload separately for admin troubleshooting.
    let credentials = rawCredentials;
    if (!manualDelivery && /complete|success|delivered/.test(status) && lines.length >= quantity) {
      try { credentials = formatCredentials(rawCredentials, customerProductName) || rawCredentials; }
      catch (formatError) {
        console.error('[bulkmail purchase] credential formatter failed; raw preserved', formatError?.message || formatError);
      }
    }
    const completed = !manualDelivery && /complete|success|delivered/.test(status) && lines.length >= quantity;
    const finalStatus = completed ? 'completed' : 'pending_review';
    const receiptText = completed ? credentials :
      'Your order has been accepted. The supplier is preparing manual delivery. You will receive a notification when it is ready. No further payment is required. Do not purchase again.';

    // Never place supplier instructions, supplier references, or raw supplier payloads
    // in customer-readable credential fields while manual delivery is pending.
    const { error: orderUpdateError } = await supabase.from('orders').update({
      status: finalStatus,
      // Preserve the supplier's exact HTTP response body for admin review.
      // Customer APIs must continue stripping this field from their responses.
      login_credentials: receiptText,
      login_credentials_raw: supplierResponse.rawBody != null ? supplierResponse.rawBody : JSON.stringify(supplierData),
      supplier_ref: supplierOrderId || orderRef
    }).eq('order_id', orderRef).eq('user_id', userId);
    if (orderUpdateError) {
      console.error('[bulkmail purchase] local order update failed after supplier accepted', orderUpdateError.message, orderRef);
    }

    await supabase.from('transactions').insert({
      user_id: userId, customer_id: customerId, type: 'log', category: customerProductName,
      title: customerProductName, subtitle: 'Qty: ' + quantity + ' · BulkMail',
      amount: '₦' + total.toLocaleString('en-NG'), amount_ngn: total, status: completed ? 'completed' : 'pending',
      product_details: completed ? credentials : null, external_reference: orderRef
    });

    // Notify admins for every supplier-accepted BulkMail purchase, including
    // immediately delivered orders. Pending delivery is still a new purchase.
    try {
      await sendPushToAdmins(supabase, {
        title: 'New BulkMail purchase',
        body: customerProductName + ' ×' + quantity + ' · ₦' + Number(total).toLocaleString('en-NG') +
          (completed ? ' · Completed' : ' · Delivery pending') +
          ' · Customer: ' + String(customerId || userId) + ' · Ref: ' + orderRef,
        url: '/admin.html',
        type: 'admin_sale'
      });
    } catch (notificationError) {
      console.error('[bulkmail purchase] admin purchase notification failed', orderRef, notificationError?.message || notificationError);
    }

    if (completed) {
      await supabase.from('products').update({
        stock_quantity: Math.max(0, stock - quantity),
        is_available: stock - quantity > 0
      }).eq('product_key', productKey);
      if (couponQuote && couponQuote.ok && couponQuote.coupon) {
        try { await redeemCoupon(supabase, { couponId: couponQuote.coupon.id, userId, orderRef, amountSaved: couponDiscount || 0 }); } catch (_) {}
      }
      try { await sendPushToUser(supabase, userId, {
        title: 'BulkMail order completed', body: customerProductName + ' is ready. Open My Orders to view details.',
        url: '/my-orders.html', type: 'purchase'
      }); } catch (_) {}
      let completionEmail = String(profile.email || '').trim();
      if (!completionEmail) {
        try {
          const authUser = await supabase.auth.admin.getUserById(userId);
          completionEmail = String(authUser?.data?.user?.email || '').trim();
        } catch (_) {}
      }
      if (completionEmail) {
        try {
          await sendEmailWithFallback({
            from: process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ HUB <onboarding@resend.dev>',
            to: completionEmail,
            subject: 'Your MJ HUB order has been completed',
            html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2>Your order is ready</h2><p>Hello ' + escapeHtml(profile.full_name || 'there') + ',</p><p>Your order for <strong>' + escapeHtml(customerProductName) + '</strong> has been completed successfully.</p><p>Log in to MJ HUB and open <strong>My Orders</strong> to view your credentials.</p><p><a href="https://app.mjhub.store/my-orders.html">View My Orders</a></p><p style="color:#667085;font-size:13px">For security, credentials are not included in this email.</p><p>MJ HUB Support</p></div>',
            text: 'Your MJ HUB order for ' + customerProductName + ' has been completed. Log in and open My Orders to view your credentials: https://app.mjhub.store/my-orders.html'
          }, { context: 'bulkmail-order-completion' });
          await supabase.from('orders').update({ bulkmail_completion_email_sent_at: new Date().toISOString() })
            .eq('order_id', orderRef).eq('user_id', userId);
        } catch (emailError) {
          console.error('[bulkmail purchase] completion email failed', orderRef, emailError.message);
        }
      }
      return res.status(200).json({ success: true, message: 'Your order has been fulfilled successfully',
        data: { items: lines.map((details) => ({ details })), total_amount: total,
          new_balance: debit.balance_ngn, new_balance_usd: debit.balance_usd,
          wallet_debit_id: debitId, order_id: orderRef, supplier_order_id: supplierOrderId, source: 'bulkmail' } });
    }

    return res.status(202).json({ success: true, pending: true, delivery_pending_review: true,
      message: 'Your purchase was accepted and delivery is being confirmed. Do not purchase again.',
      order_id: orderRef, total_amount: total });
  } catch (error) {
    console.error('[bulkmail purchase]', error);
    if (debited && !supplierAccepted) {
      try {
        const refund = await refundWalletDebit(supabase, userId, debitId);
        if (!refund.ok) console.error('[bulkmail purchase] CRITICAL refund failure', refund);
        if (localOrderInserted) await supabase.from('orders').update({
          status: refund.ok ? 'failed' : 'refund_pending',
          login_credentials: refund.ok ? 'Purchase failed. Wallet refunded.' : 'Purchase failed; refund requires support review.'
        }).eq('order_id', orderRef).eq('user_id', userId);
      } catch (refundError) { console.error('[bulkmail purchase] CRITICAL refund exception', refundError); }
    }
    return res.status(supplierAccepted ? 202 : 500).json({
      success: false, pending: supplierAccepted,
      message: supplierAccepted ? 'Supplier accepted the order. Delivery is being reconciled. Do not purchase again. Reference: ' + orderRef
        : (debited ? 'Purchase failed. Your wallet refund is being processed.' : 'Purchase could not be completed. Please contact support if the issue continues.')
    });
  }
}



async function handleBulkmailOrderPoll(req, res) {
  if (!BM_KEY) return res.status(503).json({ success: false, message: 'BULKMAIL_API_KEY not configured' });
  const now = new Date();
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - 50 * 1000).toISOString();
  const { data: pendingOrders, error: queryError } = await supabase.from('orders')
    .select('id, order_id, user_id, product_name, product_code, quantity, amount, wallet_debit_id, status, supplier_ref, bulkmail_last_polled_at, bulkmail_completion_email_sent_at')
    .like('product_code', 'bm_%')
    .in('status', ['pending', 'processing', 'pending_review', 'awaiting_delivery', 'completed'])
    .not('supplier_ref', 'is', null)
    .or('status.neq.completed,and(status.eq.completed,bulkmail_last_polled_at.not.is.null)')
    .order('created_at', { ascending: true })
    .limit(100);
  if (queryError) {
    console.error('[bulkmail poll] pending-order query failed', queryError.message);
    return res.status(500).json({ success: false, message: 'Could not load pending BulkMail orders' });
  }

  let checked = 0;
  let completed = 0;
  let emailSent = 0;
  let deferred = 0;
  const failures = [];

  for (const order of pendingOrders || []) {
    if (String(order.status || '').toLowerCase() === 'completed') {
      // Only retry notices for orders completed by this polling workflow; do not
      // send retroactive emails for historical completed orders.
      if (!order.bulkmail_last_polled_at) continue;
      if (!order.bulkmail_completion_email_sent_at) {
        const { data: profile } = await supabase.from('profiles')
          .select('email, full_name').eq('id', order.user_id).maybeSingle();
        let recipient = String(profile?.email || '').trim();
        if (!recipient) {
          try {
            const authUser = await supabase.auth.admin.getUserById(order.user_id);
            recipient = String(authUser?.data?.user?.email || '').trim();
          } catch (_) {}
        }
        if (recipient) {
          const productName = String(order.product_name || 'BulkMail purchase').trim();
          const customerOrderId = String(order.order_id || '').trim();
          const orderQuantity = Math.max(1, Number(order.quantity || 1));
          const completedAt = new Date().toISOString();
          const displayName = String(profile?.full_name || 'there').trim();
          try {
            await sendEmailWithFallback({
              from: process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ HUB <noreply@mjhub.store>',
              to: recipient,
              subject: 'Completed: ' + productName + ' | MJ HUB order ' + customerOrderId,
              html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2>Your order is ready</h2><p>Hello ' + escapeHtml(displayName) + ',</p><p>Your MJ HUB purchase has been completed successfully.</p><table style="width:100%;border-collapse:collapse;margin:18px 0"><tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Order ID</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + escapeHtml(customerOrderId) + '</strong></td></tr><tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Product</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + escapeHtml(productName) + '</strong></td></tr><tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Quantity</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + orderQuantity + '</strong></td></tr><tr><td style="padding:8px;color:#667085">Status</td><td style="padding:8px;text-align:right"><strong>Completed</strong></td></tr></table><p>Completed on: ' + escapeHtml(completedAt) + '</p><p>Log in to MJ HUB and open <strong>My Orders</strong> to view your delivery details.</p><p><a href="https://app.mjhub.store/my-orders.html" style="display:inline-block;padding:12px 18px;background:#155eef;color:#fff;text-decoration:none;border-radius:8px">View My Orders</a></p><p style="color:#667085;font-size:13px">For security, delivery details are available only inside your MJ HUB account.</p><p>MJ HUB Support</p></div>',
              text: 'Your MJ HUB order has been completed.\nOrder ID: ' + customerOrderId + '\nProduct: ' + productName + '\nQuantity: ' + orderQuantity + '\nStatus: Completed\nCompleted on: ' + completedAt + '\nView your delivery details in My Orders: https://app.mjhub.store/my-orders.html'
            }, { context: 'bulkmail-order-completion' });
            const { error: markError } = await supabase.from('orders')
              .update({ bulkmail_completion_email_sent_at: new Date().toISOString() })
              .eq('id', order.id).is('bulkmail_completion_email_sent_at', null);
            if (!markError) emailSent++;
          } catch (emailError) {
            console.error('[bulkmail poll] completion email retry failed', order.order_id, emailError.message);
            failures.push({ order_id: order.order_id, reason: 'completion_email_failed' });
          }
        }
      }
      continue;
    }
    const supplierOrderId = String(order.supplier_ref || '').trim();
    if (!supplierOrderId || supplierOrderId === String(order.order_id)) { deferred++; continue; }
    const lastPoll = order.bulkmail_last_polled_at ? new Date(order.bulkmail_last_polled_at).getTime() : 0;
    if (lastPoll && lastPoll > new Date(staleBefore).getTime()) { deferred++; continue; }

    // Claim this order for this polling run. A second overlapping run will see
    // the fresh timestamp and leave it alone.
    const claim = await supabase.from('orders')
      .update({ bulkmail_last_polled_at: nowIso })
      .eq('id', order.id)
      .in('status', ['pending', 'processing', 'pending_review', 'awaiting_delivery'])
      .or('bulkmail_last_polled_at.is.null,bulkmail_last_polled_at.lt.' + staleBefore)
      .select('id')
      .maybeSingle();
    if (claim.error || !claim.data) { deferred++; continue; }

    checked++;
    try {
      const detail = await bmFetch('/orders/' + encodeURIComponent(supplierOrderId));
      if (!detail.ok || !detail.data || detail.data.success === false) {
        failures.push({ order_id: order.order_id, reason: 'supplier_status_unavailable' });
        continue;
      }
      const supplierOrder = detail.data.data || {};
      const supplierStatus = String(supplierOrder.status || '').toLowerCase();
      const items = Array.isArray(supplierOrder.items) ? supplierOrder.items : [];
      const lines = items.map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item.data === 'string') return item.data.trim();
        if (item && typeof item.details === 'string') return item.details.trim();
        return '';
      }).filter(Boolean);
      const quantity = Math.max(1, Number(order.quantity || 1));
      const supplierCompleted = /complete|success|delivered/.test(supplierStatus);
      const supplierRejected = /reject|failed|cancelled|canceled|declined|denied|void|error/.test(supplierStatus);

      // A terminal supplier rejection must trigger an exact, idempotent wallet
      // refund. Claim the order by moving it out of the pollable states first,
      // so overlapping poll runs cannot refund or notify twice.
      if (supplierRejected) {
        const rejectionReason = String(supplierOrder.reason || supplierOrder.message || supplierOrder.error || ('Supplier status: ' + supplierStatus)).slice(0, 400);
        const { data: refundClaim, error: refundClaimError } = await supabase.from('orders')
          .update({
            status: 'refund_pending',
            login_credentials: 'Supplier rejected this order. Wallet refund is being processed.'
          })
          .eq('id', order.id)
          .in('status', ['pending', 'processing', 'pending_review', 'awaiting_delivery'])
          .select('id, order_id, user_id, wallet_debit_id')
          .maybeSingle();
        if (refundClaimError || !refundClaim) {
          deferred++;
          continue;
        }

        const refund = await refundWalletDebit(supabase, refundClaim.user_id, refundClaim.wallet_debit_id);
        if (!refund.ok) {
          console.error('[bulkmail poll] supplier rejected; exact refund failed', order.order_id, refund.error || refund.message);
          failures.push({ order_id: order.order_id, reason: 'refund_pending' });
          try {
            await sendPushToAdmins(supabase, {
              title: 'BulkMail refund requires attention',
              body: String(order.product_name || 'BulkMail order') + ' was rejected and the automatic refund failed. Ref: ' + order.order_id,
              url: '/admin.html',
              type: 'admin_review'
            });
          } catch (_) {}
          continue;
        }

        await supabase.from('orders').update({
          status: 'failed',
          login_credentials: 'Supplier rejected the order. Your wallet has been refunded.',
          login_credentials_raw: JSON.stringify({ supplier_status: supplierStatus, reason: rejectionReason })
        }).eq('id', order.id).eq('status', 'refund_pending');

        await supabase.from('transactions')
          .update({
            status: 'failed',
            subtitle: 'Supplier rejected the order. Wallet refunded.',
            notes: rejectionReason
          })
          .eq('external_reference', order.order_id)
          .eq('user_id', order.user_id);

        try {
          await sendPushToUser(supabase, order.user_id, {
            title: 'Order rejected and refunded',
            body: String(order.product_name || 'Your order') + ' was rejected by the supplier. Your wallet has been refunded.',
            url: '/my-orders.html',
            type: 'purchase'
          });
        } catch (pushError) {
          console.error('[bulkmail poll] refund push failed', order.order_id, pushError.message);
        }
        continue;
      }

      // Supplier's terminal success plus actual delivery lines is authoritative.
      // Product text/credential contents can contain "manual" and must not block
      // reconciliation after BulkMail has marked the order delivered.
      if (!supplierCompleted || lines.length < quantity) continue;

      const rawCredentials = lines.join('\n\n');
      let credentials = rawCredentials;
      try { credentials = formatCredentials(rawCredentials, order.product_name) || rawCredentials; }
      catch (formatError) {
        console.error('[bulkmail poll] credential formatter failed; raw preserved', formatError?.message || formatError);
      }
      const { data: updatedOrder, error: updateError } = await supabase.from('orders')
        .update({
          status: 'completed',
          login_credentials: credentials
        })
        .eq('id', order.id)
        .in('status', ['pending', 'processing', 'pending_review', 'awaiting_delivery'])
        .select('id, order_id, user_id, product_name, quantity')
        .maybeSingle();
      if (updateError || !updatedOrder) {
        failures.push({ order_id: order.order_id, reason: updateError?.message || 'order_completion_race' });
        continue;
      }
      completed++;

      await supabase.from('transactions')
        .update({ status: 'completed', product_details: credentials })
        .eq('external_reference', order.order_id)
        .eq('user_id', order.user_id);

      // Customer APIs expose login_credentials but continue stripping supplier_ref
      // and login_credentials_raw. The raw supplier payload is intentionally untouched.
      const { data: profile } = await supabase.from('profiles')
        .select('email, full_name')
        .eq('id', order.user_id)
        .maybeSingle();
      let recipient = String(profile?.email || '').trim();
      if (!recipient) {
        try {
          const authUser = await supabase.auth.admin.getUserById(order.user_id);
          recipient = String(authUser?.data?.user?.email || '').trim();
        } catch (_) {}
      }

      if (recipient && !order.bulkmail_completion_email_sent_at) {
        const displayName = String(profile?.full_name || 'there').trim();
        const customerOrderId = String(updatedOrder.order_id || order.order_id || '').trim();
        const customerProductName = String(updatedOrder.product_name || order.product_name || 'BulkMail purchase').trim();
        const orderQuantity = Math.max(1, Number(updatedOrder.quantity || order.quantity || 1));
        const completedAt = new Date().toISOString();
        const subject = 'Completed: ' + customerProductName + ' | MJ HUB order ' + customerOrderId;
        const html = '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6">' +
          '<h2 style="margin-bottom:8px">Your order is ready</h2>' +
          '<p>Hello ' + escapeHtml(displayName) + ',</p>' +
          '<p>Your MJ HUB purchase has been completed successfully.</p>' +
          '<table style="width:100%;border-collapse:collapse;margin:18px 0">' +
          '<tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Order ID</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + escapeHtml(customerOrderId) + '</strong></td></tr>' +
          '<tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Product</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + escapeHtml(customerProductName) + '</strong></td></tr>' +
          '<tr><td style="padding:8px;border-bottom:1px solid #eee;color:#667085">Quantity</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><strong>' + orderQuantity + '</strong></td></tr>' +
          '<tr><td style="padding:8px;color:#667085">Status</td><td style="padding:8px;text-align:right"><strong>Completed</strong></td></tr></table>' +
          '<p>Completed on: ' + escapeHtml(completedAt) + '</p>' +
          '<p>Log in to your MJ HUB account and open <strong>My Orders</strong> to view your delivery details.</p>' +
          '<p><a href="https://app.mjhub.store/my-orders.html" style="display:inline-block;padding:12px 18px;background:#155eef;color:#fff;text-decoration:none;border-radius:8px">View My Orders</a></p>' +
          '<p style="color:#667085;font-size:13px">For security, your delivery details are available only inside your MJ HUB account.</p>' +
          '<p>MJ HUB Support</p></div>';
        try {
          await sendEmailWithFallback({
            from: process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ HUB <noreply@mjhub.store>',
            to: recipient,
            subject,
            html,
            text: 'Your MJ HUB order has been completed.\nOrder ID: ' + customerOrderId + '\nProduct: ' + customerProductName + '\nQuantity: ' + orderQuantity + '\nStatus: Completed\nCompleted on: ' + completedAt + '\nView your delivery details in My Orders: https://app.mjhub.store/my-orders.html'
          }, { context: 'bulkmail-order-completion' });
          const { error: emailMarkError } = await supabase.from('orders')
            .update({ bulkmail_completion_email_sent_at: new Date().toISOString() })
            .eq('id', order.id)
            .is('bulkmail_completion_email_sent_at', null);
          if (!emailMarkError) emailSent++;
        } catch (emailError) {
          console.error('[bulkmail poll] completion email failed', order.order_id, emailError.message);
          failures.push({ order_id: order.order_id, reason: 'completion_email_failed' });
        }
      }

      try {
        await sendPushToUser(supabase, order.user_id, {
          title: 'Your order is completed',
          body: String(updatedOrder.product_name || order.product_name || 'Your product') + ' is ready. Open My Orders to view your credentials.',
          url: '/my-orders.html',
          type: 'purchase'
        });
      } catch (pushError) {
        console.error('[bulkmail poll] completion push failed', order.order_id, pushError.message);
      }
    } catch (error) {
      console.error('[bulkmail poll] order check failed', order.order_id, error.message);
      failures.push({ order_id: order.order_id, reason: 'poll_exception' });
    }
  }

  return res.status(200).json({
    success: true,
    checked,
    completed,
    emails_sent: emailSent,
    deferred,
    failures
  });
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

export default async function handler(req, res) {
  applyApiCors(req, res, { methods: 'GET, POST, OPTIONS' });
  res.setHeader('Content-Type', 'application/json');
  if (handleOptions(req, res)) return;

  const q = Object.assign({}, req.query || {});
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    u.searchParams.forEach(function (v, k) { if (q[k] == null || q[k] === '') q[k] = v; });
  } catch (e) {}
  const action = String(q.action || '').toLowerCase();

  // Supabase pg_net cron is configured to POST; accept GET as well for safe manual checks.
  if ((req.method === 'GET' || req.method === 'POST') && action === 'bulkmail_poll') {
    const cronGate = requireCron(req);
    if (cronGate.error) return res.status(cronGate.error.status).json({ success: false, message: cronGate.error.message });
    return handleBulkmailOrderPoll(req, res);
  }

  // Residential Proxy routes share this existing serverless function to stay within Vercel Hobby's 12-function cap.
  if (req.method === 'GET' && action === 'bulkmail_proxy_variants') {
    return handleBulkmailProxyAction(req, res, 'variants');
  }
  if (req.method === 'GET' && action === 'bulkmail_proxy_refresh_order') {
    return handleBulkmailProxyAction(req, res, 'refresh_order');
  }
  if (req.method === 'GET' && action === 'bulkmail_proxy_sync') {
    return handleBulkmailProxyAction(req, res, 'sync');
  }
  if (req.method === 'GET' && action === 'bulkmail_proxy_admin_catalog') {
    return handleBulkmailProxyAction(req, res, 'admin_catalog');
  }

  // Catalog sync writes to the database and must be admin- or cron-authenticated.
  if (req.method === 'GET' || action === 'sync' || action === 'bulkmail_sync' || action === 'accszone_sync') {
    const gate = await requireAdminOrCron(req);
    if (gate.error) return res.status(gate.error.status).json({ success: false, message: gate.error.message });
    if (action === 'bulkmail_sync') return handleBulkmailSync(req, res);
    if (action === 'accszone_sync') return handleAccszoneSync(req, res);
    if (action === 'sync' || req.method === 'GET') return handleLdSync(req, res);
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  } catch (_) {
    return res.status(400).json({ success: false, message: 'Invalid JSON request body' });
  }

  const proxyAction = String(body.action || '').toLowerCase();
  // Ordinary BulkMail catalogue items use bm_<numeric id>; keep them out of Logs Domain validation.
  if (/^bm_\d+$/i.test(String(body.product_key || ''))) return handleBulkmailProductOrder(req, res, body);
  if (proxyAction === 'bulkmail_proxy_order') return handleBulkmailProxyAction(req, res, 'order', body);
  if (proxyAction === 'bulkmail_proxy_update_variant') return handleBulkmailProxyAction(req, res, 'update_variant', body);

  let auth;
  try {
    auth = await requireUser(req);
  } catch (_) {
    return res.status(503).json({ success: false, message: 'Authentication service is temporarily unavailable' });
  }
  if (auth.error) return res.status(auth.error.status).json({ success: false, message: auth.error.message });

  // The authenticated Supabase identity is authoritative. Never debit a body-supplied account.
  const user_id = auth.user.id;
  if (body.user_id && String(body.user_id) !== String(user_id)) {
    return res.status(403).json({ success: false, message: 'You cannot place an order for another account' });
  }

  const coupon_code = body.coupon_code || body.code || null;
  const {
    product_key,
    quantity = 1,
    external_order_id
  } = body;

  if (!product_key) {
    return res.status(400).json({ success: false, message: 'product_key is required' });
  }

  if (!LD_KEY) {
    return res.status(500).json({ success: false, message: 'LOGSDOMAIN_API_KEY not configured' });
  }

  const categoryId = categoryIdFromKey(product_key);
  if (!categoryId) {
    return res.status(400).json({
      success: false,
      message: 'Invalid Logs Domain product_key (expected ld_123)'
    });
  }

  const qty = Math.max(1, Math.min(100, parseInt(quantity, 10) || 1));
  let originalBalance = 0;
  let total = 0;
  let productName = '';
  let customerId = null;
  let deducted = false;
  let supplierAccepted = false;
  let walletDebitId = null;
  let debitResult = null;

  try {
    // 1. Product from DB
    const { data: product, error: prodErr } = await supabase
      .from('products')
      .select('id, product_key, name, price, stock_quantity, source')
      .eq('product_key', product_key)
      .single();

    if (prodErr || !product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    total = Number(product.price) * qty;
    productName = product.name;

    // Revalidate inventory against Logs Domain immediately before any wallet
    // debit. The catalogue sync is periodic, so its database quantity is only
    // a cache and must never be treated as live checkout authority.
    const liveCategoryResponse = await fetch(`${LD_BASE}/logs/categories/${categoryId}`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + LD_KEY },
      cache: 'no-store'
    });
    const liveCategoryPayload = await liveCategoryResponse.json().catch(() => ({}));
    if (!liveCategoryResponse.ok || liveCategoryPayload.success === false) {
      const unavailable = liveCategoryResponse.status === 404 ||
        String(liveCategoryPayload.code || '').toUpperCase() === 'LOG_CATEGORY_NOT_FOUND';
      if (unavailable) {
        await supabase.from('products').update({
          stock_quantity: 0, is_available: false, updated_at: new Date().toISOString()
        }).eq('product_key', product_key);
        return res.status(409).json({
          success: false, code: 'LOG_CATEGORY_NOT_FOUND',
          message: 'This log is no longer available from the supplier. It has been marked unavailable.'
        });
      }
      console.error('[order-logsdomain] live stock verification failed', {
        product_key, http_status: liveCategoryResponse.status,
        supplier_code: liveCategoryPayload.code || null
      });
      return res.status(503).json({
        success: false, code: 'LIVE_STOCK_CHECK_FAILED',
        message: 'We could not verify this log with the supplier. No money was deducted. Please try again shortly.'
      });
    }

    const liveCategory = liveCategoryPayload.data && !Array.isArray(liveCategoryPayload.data)
      ? liveCategoryPayload.data : liveCategoryPayload;
    if (!liveCategory || !Object.prototype.hasOwnProperty.call(liveCategory, 'available_quantity')) {
      console.error('[order-logsdomain] supplier stock field missing', {
        product_key, response_keys: Object.keys(liveCategory || {})
      });
      return res.status(503).json({
        success: false, code: 'LIVE_STOCK_UNVERIFIED',
        message: 'The supplier did not return a verifiable stock quantity. No money was deducted.'
      });
    }
    const liveStock = readLdStock(liveCategory);
    await supabase.from('products').update({
      stock_quantity: liveStock,
      is_available: liveStock > 0,
      updated_at: new Date().toISOString()
    }).eq('product_key', product_key);
    if (liveStock < qty) {
      return res.status(409).json({
        success: false, code: 'OUT_OF_STOCK',
        available_quantity: liveStock,
        message: liveStock > 0
          ? `Only ${liveStock} log(s) are currently available. Please reduce the quantity.`
          : 'This log is currently out of stock at the supplier.'
      });
    }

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

    // 2. Central atomic debit: NGN first, USD for the remainder.
    const { data: profile, error: profErr } = await supabase
      .from('profiles')
      .select('balance, balance_usd, customer_id')
      .eq('id', user_id)
      .single();
    if (profErr || !profile) {
      return res.status(400).json({ success: false, message: 'User profile not found' });
    }
    originalBalance = Number(profile.balance || 0);
    customerId = profile.customer_id;

    if (!(total > 0)) return res.status(400).json({ success: false, message: 'This product has no price set yet' });
    const cooldown = await claimLogPurchaseCooldown(supabase, user_id, product_key, 10);
    if (cooldown.unavailable) return res.status(503).json({ success: false, message: 'Purchase protection is temporarily unavailable. Please try again shortly.' });
    if (cooldown.blocked) return res.status(429).json({ success: false, code: 'DUPLICATE_PURCHASE_COOLDOWN', message: 'You just submitted this product. Wait 10 seconds before trying again.' });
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

    // 4. Call Logs Domain
    const orderRef = `MJ-LD-${String(user_id).slice(0, 8)}-${Date.now()}`;
    const idempotencyKey = external_order_id || orderRef;
    const supplierRes = await fetch(`${LD_BASE}/logs/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${LD_KEY}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        category_id: categoryId,
        quantity: qty,
        idempotency_key: idempotencyKey
      })
    });

    const orderData = await supplierRes.json().catch(() => ({}));

    // 5. Supplier definitively rejected the order → refund and do not create
    // a customer purchase/failed-order transaction. The exact-debit refund RPC
    // remains the financial audit record. Reconciliation records are reserved
    // for genuinely ambiguous supplier outcomes, not explicit rejections.
    if (!supplierRes.ok || orderData.success === false) {
      const supplierMessage = String(orderData.message || orderData.error || orderData.code || '').trim();
      const definitiveUnavailable =
        supplierRes.status === 404 ||
        /product.{0,40}(not found|not available|unavailable)|not available.{0,30}(api|supplier)|category.{0,30}(not found|unavailable)|out of stock|sold out/i.test(supplierMessage);

      if (definitiveUnavailable) {
        const { error: unavailableUpdateError } = await supabase.from('products').update({
          stock_quantity: 0,
          is_available: false,
          updated_at: new Date().toISOString()
        }).eq('product_key', product_key);
        if (unavailableUpdateError) {
          console.error('[order-logsdomain] failed to mark rejected product unavailable', {
            product_key, error: unavailableUpdateError.message
          });
        }
      }

      const refund = await refundWalletDebit(supabase, user_id, walletDebitId);
      if (!refund.ok) {
        console.error('[order-logsdomain] supplier rejection refund needs reconciliation', {
          product_key, wallet_debit_id: walletDebitId, supplier_status: supplierRes.status
        });
        return res.status(202).json({
          success: false,
          pending: true,
          reconciliation_required: true,
          code: 'REFUND_RECONCILIATION_REQUIRED',
          message: 'The supplier rejected this purchase, but the wallet refund needs reconciliation. Please do not purchase again.'
        });
      }

      deducted = false;
      return res.status(400).json({
        success: false,
        code: orderData.code || (definitiveUnavailable ? 'PRODUCT_UNAVAILABLE' : 'SUPPLIER_ERROR'),
        product_unavailable: definitiveUnavailable,
        message: supplierMessage || 'Order failed at supplier. Your balance has been refunded.'
      });
    }

    // Supplier confirmed success. No later local error may trigger a wallet refund.
    supplierAccepted = true;
    // 6. Success → save orders
    const items = Array.isArray(orderData.data?.items) ? orderData.data.items : [];
    const supplierOrderId = orderData.data?.order_id || null;
    const detailsText = items.map((i) => i.details).filter(Boolean).join('\n\n');
    const reviewRequired = !items.length || !detailsText;
    const rawSupplierPayload = items.length ? JSON.stringify(items) : JSON.stringify(orderData.data || orderData);

    // Traceability for the "wrong product delivered" class of bug: log exactly
    // which category_id we asked Logs Domain for, against which local product
    // name/key it was supposed to be, plus whatever raw item data they sent
    // back. If a customer ever again reports getting the wrong log for what
    // they bought, this line in the Vercel logs (search by order_id) shows
    // whether we asked the supplier for the right category_id or not.
    console.log('[order-logsdomain] fulfilling', {
      order_id: orderRef,
      product_key,
      category_id: categoryId,
      product_name: productName,
      supplier_items_raw: items
    });

    if (items.length) {
      for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        const item = items[itemIndex];
        const rawDetails = String(item.details || '').trim();
        const row = {
          order_id: orderRef,
          user_id,
          product_id: product.id,
          product_code: product_key,
          product_name: productName,
          product_type: 'log',
          description: (product.display_description || product.description || '').trim() || null,
          quantity: 1,
          amount: product.price,
          wallet_debit_id: itemIndex === 0 ? walletDebitId : null,
          status: 'completed',
          login_credentials: (() => { try { return formatCredentials(rawDetails, productName) || rawDetails; } catch (e) { console.error('[order-logsdomain] formatter failed; raw preserved', e?.message || e); return rawDetails; } })(),
          login_credentials_raw: rawDetails || rawSupplierPayload || null,
          supplier_ref: String(item.serial || ''),
          guide_url: 'https://t.me/mj_hub_tg'
        };
        let { error: insertErr } = await supabase.from('orders').insert(row);
        if (insertErr && /login_credentials_raw|schema cache|column/i.test(String(insertErr.message || ''))) {
          const { login_credentials_raw, ...rest } = row;
          ({ error: insertErr } = await supabase.from('orders').insert(rest));
        }
        if (insertErr) {
          console.error('[order-logsdomain] FAILED to save order row — customer was charged and delivered credentials, but this will not appear in My Orders / admin Orders:', insertErr.message, { order_id: orderRef, supplier_order_id: supplierOrderId, user_id, product_key });
        }
      }
    } else {
      // fallback single row if API returns no items array
      const rawDetails = String(detailsText || '').trim();
      const row = {
        order_id: orderRef,
        user_id,
        product_id: product.id,
        product_code: product_key,
        product_name: productName,
        product_type: 'log',
        description: [JSON.stringify(orderData.data || {}), 'ADMIN REVIEW REQUIRED: supplier confirmed success but returned no usable credential items.'].join('\n'),
        quantity: qty,
        amount: total,
        wallet_debit_id: walletDebitId,
        status: 'completed',
        login_credentials: (() => { try { return formatCredentials(rawDetails, productName) || rawDetails || 'Purchase completed. Delivery is pending admin review.'; } catch (e) { console.error('[order-logsdomain] formatter failed; raw preserved', e?.message || e); return rawDetails || 'Purchase completed. Delivery is pending admin review.'; } })(),
        login_credentials_raw: rawDetails || null,
        guide_url: 'https://t.me/mj_hub_tg'
      };
      let { error: insertErr } = await supabase.from('orders').insert(row);
      if (insertErr && /login_credentials_raw|schema cache|column/i.test(String(insertErr.message || ''))) {
        const { login_credentials_raw, ...rest } = row;
        ({ error: insertErr } = await supabase.from('orders').insert(rest));
      }
      if (insertErr) {
        console.error('[order-logsdomain] FAILED to save order row (fallback branch):', insertErr.message, { order_id: orderRef, supplier_order_id: supplierOrderId, user_id, product_key });
      }
    }

    await supabase.from('transactions').insert({
      user_id,
      customer_id: customerId,
      type: 'purchase',
      category: productName,
      title: productName,
      subtitle: `Qty: ${qty} · Logs Domain`,
      amount: `₦${total.toLocaleString()}`,
      amount_ngn: total,
      status: 'completed',
      product_details: detailsText,
      supplier_order: orderData.data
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
          orderRef: orderRef,
          amountSaved: couponDiscount || 0
        });
      } catch (_) {}
    }

    if (reviewRequired) {
      try { await sendPushToAdmins(supabase, { title: 'Log purchase needs review', body: productName + ' supplier purchase succeeded but returned no usable items. Ref: ' + orderRef, url: '/admin.html', type: 'admin_review' }); } catch (_) {}
      return res.status(200).json({ success: true, completed: true, delivery_pending_review: true, message: 'Your purchase was successful. Delivery is being checked by MJ HUB. Do not purchase again.', order_id: orderRef, supplier_order_id: supplierOrderId, wallet_debit_id: walletDebitId, total_amount: total, new_balance: newBalance, new_balance_usd: newBalanceUsd });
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

return res.status(200).json({
      success: true,
      message: 'Order fulfilled successfully',
      data: {
        items: items.length
          ? items.map((i) => ({ details: i.details, serial: i.serial }))
          : [{ details: detailsText || 'Order completed' }],
        total_amount: total,
        new_balance: newBalance,
        new_balance_usd: newBalanceUsd,
        wallet_debit_id: walletDebitId,
        order_id: orderRef,
        supplier_order_id: supplierOrderId,
        source: 'logsdomain'
      }
    });
  } catch (err) {
    console.error('order-logsdomain error:', err);

    if (deducted && !supplierAccepted) {
      try {
        const refund = await refundWalletDebit(supabase, user_id, walletDebitId);
        if (!refund.ok) throw new Error(refund.error || refund.message || 'Exact wallet refund failed');


        // Exact-debit RPC records the refund transaction atomically.
      } catch (refundErr) {
        console.error('CRITICAL: Auto-refund failed', refundErr);
      }
    }

    return res.status(supplierAccepted ? 202 : 500).json({
      success: false,
      pending: supplierAccepted,
      message: supplierAccepted
        ? 'The supplier purchase succeeded, but MJ HUB is reconciling delivery. Do not purchase again. Contact support with reference ' + String(walletDebitId || 'pending') + '.'
        : deducted
        ? 'Something went wrong. Your balance has been refunded.'
        : 'Something went wrong. Please try again.'
    });
  }
}
