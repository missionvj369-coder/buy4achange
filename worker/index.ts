/**
 * Buy4AChange — Production Cloudflare Worker (Edge API + D1 + Open-Source Payment Gateway)
 * Serves full eCommerce storefront, 8 UGT India National Missions, Admin Portal API,
 * and Juspay Hyperswitch + NPCI Direct UPI Payment Gateway on Cloudflare Edge.
 */

export interface Env {
  BUY4ACHANGE_DB: D1Database;
  ASSETS?: Fetcher;
  ENVIRONMENT?: string;
  ADMIN_TOKEN_SECRET?: string;
  HYPERSWITCH_BASE_URL?: string;
  HYPERSWITCH_API_KEY?: string;
  HYPERSWITCH_PUBLISHABLE_KEY?: string;
  HYPERSWITCH_PROFILE_ID?: string;
  HYPERSWITCH_WEBHOOK_HASH_KEY?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  MERCHANT_UPI_VPA?: string;
  MERCHANT_NAME?: string;
}

type GatewayMode = 'direct_upi' | 'razorpay' | 'hyperswitch_sandbox' | 'hyperswitch_live';

interface PaymentGatewayConfig {
  mode: GatewayMode;
  hyperswitch_base_url: string;
  hyperswitch_api_key: string;
  hyperswitch_publishable_key: string;
  hyperswitch_profile_id: string;
  hyperswitch_webhook_hash_key: string;
  razorpay_key_id: string;
  razorpay_key_secret: string;
  razorpay_webhook_secret: string;
  merchant_upi_vpa: string;
  merchant_name: string;
  currency: string;
  enable_card: boolean;
  enable_upi: boolean;
  enable_netbanking: boolean;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Webhook-Signature-512, X-Razorpay-Signature',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}

// --- WebCrypto Helpers (SHA-256 & HMAC-SHA256 / HMAC-SHA512) ---

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', enc);
  return toHex(hash);
}

async function hmacHex(algo: 'SHA-256' | 'SHA-512', secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: algo },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return toHex(sig);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getTokenSecret(env: Env): string {
  return env.ADMIN_TOKEN_SECRET || 'BUY4ACHANGE_UGT_EDGE_JWT_SECRET_2026_V1';
}

async function createAdminToken(user: { id: string; email: string; name: string; role: string }, env: Env): Promise<string> {
  const payload = btoa(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      role: user.role,
      exp: Date.now() + 24 * 60 * 60 * 1000,
    })
  );
  const sig = await hmacHex('SHA-256', getTokenSecret(env), payload);
  return `${payload}.${sig}`;
}

async function verifyAdminToken(request: Request, env: Env): Promise<{ sub: string; email: string; role: string } | null> {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = await hmacHex('SHA-256', getTokenSecret(env), payloadB64);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(atob(payloadB64));
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

// --- Payment Gateway Helpers ---

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return `••••${secret.slice(-6)}`;
}

function getHyperswitchSdkUrl(cfg: PaymentGatewayConfig): string {
  if (cfg.mode === 'hyperswitch_live' && !cfg.hyperswitch_base_url.includes('sandbox')) {
    return 'https://checkout.hyperswitch.io/v0/HyperLoader.js';
  }
  return 'https://beta.hyperswitch.io/v1/HyperLoader.js';
}

function isHyperswitchConfigured(cfg: PaymentGatewayConfig): boolean {
  return (
    (cfg.mode === 'hyperswitch_sandbox' || cfg.mode === 'hyperswitch_live') &&
    Boolean(cfg.hyperswitch_base_url) &&
    Boolean(cfg.hyperswitch_api_key) &&
    Boolean(cfg.hyperswitch_publishable_key)
  );
}

function isRazorpayConfigured(cfg: PaymentGatewayConfig): boolean {
  return (
    cfg.mode === 'razorpay' &&
    Boolean(cfg.razorpay_key_id) &&
    Boolean(cfg.razorpay_key_secret)
  );
}

function razorpayAuthHeader(keyId: string, keySecret: string): string {
  return `Basic ${btoa(`${keyId}:${keySecret}`)}`;
}

function validateLuhn(cardNumber: string): boolean {
  const digits = cardNumber.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = parseInt(digits[i], 10);
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function validateUpiVpa(vpa: string): boolean {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(vpa.trim());
}

function buildUpiPaymentUri(params: {
  vpa: string;
  merchantName: string;
  amount: number;
  transactionRef: string;
  note: string;
  currency?: string;
}): string {
  const qs = new URLSearchParams({
    pa: params.vpa,
    pn: params.merchantName,
    tr: params.transactionRef,
    tn: params.note.slice(0, 60),
    am: params.amount.toFixed(2),
    cu: params.currency || 'INR',
  });
  return `upi://pay?${qs.toString()}`;
}

async function getGatewayConfig(env: Env): Promise<PaymentGatewayConfig> {
  const { results } = await env.BUY4ACHANGE_DB.prepare('SELECT key, value FROM gateway_settings').all();
  const map: Record<string, string> = {};
  for (const r of (results as any[]) || []) {
    map[r.key] = r.value;
  }

  return {
    mode: (map.mode as GatewayMode) || 'direct_upi',
    hyperswitch_base_url: map.hyperswitch_base_url ?? env.HYPERSWITCH_BASE_URL ?? 'https://sandbox.hyperswitch.io',
    hyperswitch_api_key: map.hyperswitch_api_key ?? env.HYPERSWITCH_API_KEY ?? '',
    hyperswitch_publishable_key: map.hyperswitch_publishable_key ?? env.HYPERSWITCH_PUBLISHABLE_KEY ?? '',
    hyperswitch_profile_id: map.hyperswitch_profile_id ?? env.HYPERSWITCH_PROFILE_ID ?? '',
    hyperswitch_webhook_hash_key: map.hyperswitch_webhook_hash_key ?? env.HYPERSWITCH_WEBHOOK_HASH_KEY ?? '',
    razorpay_key_id: map.razorpay_key_id ?? env.RAZORPAY_KEY_ID ?? '',
    razorpay_key_secret: map.razorpay_key_secret ?? env.RAZORPAY_KEY_SECRET ?? '',
    razorpay_webhook_secret: map.razorpay_webhook_secret ?? env.RAZORPAY_WEBHOOK_SECRET ?? '',
    merchant_upi_vpa: map.merchant_upi_vpa ?? env.MERCHANT_UPI_VPA ?? 'ugtindia@upi',
    merchant_name: map.merchant_name ?? env.MERCHANT_NAME ?? 'Buy4AChange UGT India',
    currency: map.currency ?? 'INR',
    enable_card: map.enable_card !== undefined ? map.enable_card === 'true' : true,
    enable_upi: map.enable_upi !== undefined ? map.enable_upi === 'true' : true,
    enable_netbanking: map.enable_netbanking !== undefined ? map.enable_netbanking === 'true' : true,
  };
}

async function saveGatewayConfig(env: Env, updates: Partial<PaymentGatewayConfig>): Promise<PaymentGatewayConfig> {
  const current = await getGatewayConfig(env);
  const merged: PaymentGatewayConfig = {
    ...current,
    ...updates,
    hyperswitch_api_key:
      updates.hyperswitch_api_key && !updates.hyperswitch_api_key.startsWith('••••')
        ? updates.hyperswitch_api_key.trim()
        : updates.hyperswitch_api_key === ''
        ? ''
        : current.hyperswitch_api_key,
    hyperswitch_webhook_hash_key:
      updates.hyperswitch_webhook_hash_key && !updates.hyperswitch_webhook_hash_key.startsWith('••••')
        ? updates.hyperswitch_webhook_hash_key.trim()
        : updates.hyperswitch_webhook_hash_key === ''
        ? ''
        : current.hyperswitch_webhook_hash_key,
    razorpay_key_secret:
      updates.razorpay_key_secret && !updates.razorpay_key_secret.startsWith('••••')
        ? updates.razorpay_key_secret.trim()
        : updates.razorpay_key_secret === ''
        ? ''
        : current.razorpay_key_secret,
    razorpay_webhook_secret:
      updates.razorpay_webhook_secret && !updates.razorpay_webhook_secret.startsWith('••••')
        ? updates.razorpay_webhook_secret.trim()
        : updates.razorpay_webhook_secret === ''
        ? ''
        : current.razorpay_webhook_secret,
  };

  const pairs: [string, string][] = [
    ['mode', merged.mode],
    ['hyperswitch_base_url', merged.hyperswitch_base_url.trim().replace(/\/+$/, '')],
    ['hyperswitch_api_key', merged.hyperswitch_api_key],
    ['hyperswitch_publishable_key', merged.hyperswitch_publishable_key.trim()],
    ['hyperswitch_profile_id', merged.hyperswitch_profile_id.trim()],
    ['hyperswitch_webhook_hash_key', merged.hyperswitch_webhook_hash_key],
    ['razorpay_key_id', (merged.razorpay_key_id || '').trim()],
    ['razorpay_key_secret', merged.razorpay_key_secret],
    ['razorpay_webhook_secret', merged.razorpay_webhook_secret],
    ['merchant_upi_vpa', merged.merchant_upi_vpa.trim()],
    ['merchant_name', merged.merchant_name.trim()],
    ['currency', merged.currency.trim() || 'INR'],
    ['enable_card', String(Boolean(merged.enable_card))],
    ['enable_upi', String(Boolean(merged.enable_upi))],
    ['enable_netbanking', String(Boolean(merged.enable_netbanking))],
  ];

  const stmts = pairs.map(([k, v]) =>
    env.BUY4ACHANGE_DB.prepare('INSERT OR REPLACE INTO gateway_settings (key, value) VALUES (?, ?)').bind(k, v)
  );
  await env.BUY4ACHANGE_DB.batch(stmts);
  return getGatewayConfig(env);
}

async function getOrderWithItems(env: Env, id: string) {
  const order: any = await env.BUY4ACHANGE_DB.prepare(
    'SELECT o.*, c.title as cause_title FROM orders o LEFT JOIN causes c ON o.cause_id = c.id WHERE o.id = ? OR o.order_number = ?'
  )
    .bind(id, id)
    .first();
  if (!order) return null;
  const { results: items } = await env.BUY4ACHANGE_DB.prepare(
    'SELECT oi.*, c.title as cause_title FROM order_items oi LEFT JOIN causes c ON oi.cause_id = c.id WHERE oi.order_id = ?'
  )
    .bind(order.id)
    .all();
  order.items = items || [];
  return order;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // Serve static frontend assets for non-API routes
    if (!pathname.startsWith('/api')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Buy4AChange Edge API is running', { status: 200 });
    }

    try {
      // ============================================================
      // PUBLIC ENDPOINTS
      // ============================================================

      if (pathname === '/api/health') {
        const cfg = await getGatewayConfig(env);
        return json({
          status: 'online',
          app: 'Buy4AChange Production API',
          version: '2.1.0',
          runtime: 'Cloudflare Workers (Global Edge)',
          database: 'Cloudflare D1',
          network: 'UGT India (ugtindia.space) · 8 National Missions',
          paymentMode: cfg.mode,
          timestamp: new Date().toISOString(),
        });
      }

      // Causes
      if (pathname === '/api/causes' && request.method === 'GET') {
        const { results } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT * FROM causes ORDER BY raised_amount DESC'
        ).all();
        return json(results || []);
      }

      const causeMatch = pathname.match(/^\/api\/causes\/([^/]+)$/);
      if (causeMatch && request.method === 'GET') {
        const id = decodeURIComponent(causeMatch[1]);
        const cause = await env.BUY4ACHANGE_DB.prepare(
          'SELECT * FROM causes WHERE id = ? OR slug = ?'
        )
          .bind(id, id)
          .first();
        if (!cause) return json({ error: 'Mission not found' }, 404);
        return json(cause);
      }

      // Lazy-ensure Seller Marketplace & Certificate columns exist on D1
      const ensureMarketplaceSchema = async () => {
        try {
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS sellers (
              id TEXT PRIMARY KEY,
              store_name TEXT NOT NULL,
              owner_name TEXT NOT NULL,
              email TEXT UNIQUE NOT NULL,
              password_hash TEXT NOT NULL,
              phone TEXT DEFAULT '',
              business_type TEXT DEFAULT 'Manufacturer',
              registration_no TEXT DEFAULT '',
              city TEXT DEFAULT '',
              state TEXT DEFAULT '',
              pincode TEXT DEFAULT '',
              upi_payout_id TEXT DEFAULT '',
              bank_details TEXT DEFAULT '',
              story TEXT DEFAULT '',
              status TEXT DEFAULT 'pending_approval',
              admin_notes TEXT DEFAULT '',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS product_reviews (
              id TEXT PRIMARY KEY,
              product_id TEXT NOT NULL,
              order_number TEXT NOT NULL,
              reviewer_name TEXT NOT NULL,
              reviewer_email TEXT NOT NULL,
              rating INTEGER NOT NULL,
              comment TEXT DEFAULT '',
              verified_purchase INTEGER DEFAULT 1,
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS bulk_inquiries (
              id TEXT PRIMARY KEY, org_name TEXT NOT NULL, org_type TEXT DEFAULT 'Corporate CSR',
              contact_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL,
              state TEXT DEFAULT '', city TEXT DEFAULT '', estimated_budget REAL DEFAULT 0,
              cause_id TEXT DEFAULT 'cause-everyday-essentials', requirements TEXT DEFAULT '',
              status TEXT DEFAULT 'new', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS subscriptions (
              id TEXT PRIMARY KEY, subscriber_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL,
              plan_name TEXT NOT NULL, frequency TEXT DEFAULT 'Monthly', monthly_budget REAL DEFAULT 999,
              cause_id TEXT DEFAULT 'cause-everyday-essentials', delivery_address TEXT DEFAULT '',
              state TEXT DEFAULT '', pincode TEXT DEFAULT '', status TEXT DEFAULT 'active',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS field_audits (
              id TEXT PRIMARY KEY, auditor_name TEXT NOT NULL, auditor_phone TEXT DEFAULT '',
              audit_type TEXT DEFAULT 'Manufacturer Factory Inspection', subject_name TEXT NOT NULL,
              state TEXT NOT NULL, district TEXT DEFAULT '', latitude REAL, longitude REAL,
              zero_chemical_pass INTEGER DEFAULT 1, hygiene_pass INTEGER DEFAULT 1,
              fair_wage_pass INTEGER DEFAULT 1, impact_verified INTEGER DEFAULT 1,
              photo_url TEXT DEFAULT '', notes TEXT DEFAULT '', verification_status TEXT DEFAULT 'pending',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS users (
              id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
              password_hash TEXT NOT NULL, phone TEXT DEFAULT '', shipping_address TEXT DEFAULT '',
              city TEXT DEFAULT '', state TEXT DEFAULT '', pincode TEXT DEFAULT '',
              upi_payout_id TEXT DEFAULT '', referral_code TEXT UNIQUE NOT NULL,
              referred_by_code TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS referral_earnings (
              id TEXT PRIMARY KEY, referrer_user_id TEXT NOT NULL, order_id TEXT NOT NULL,
              order_number TEXT NOT NULL, buyer_name TEXT DEFAULT '', order_subtotal REAL DEFAULT 0,
              commission_pct REAL DEFAULT 5, commission_amount REAL DEFAULT 0,
              status TEXT DEFAULT 'pending', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
          await env.BUY4ACHANGE_DB.prepare(`
            CREATE TABLE IF NOT EXISTS referral_payouts (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL, user_name TEXT DEFAULT '',
              user_email TEXT DEFAULT '', upi_id TEXT DEFAULT '', amount REAL NOT NULL,
              payout_type TEXT DEFAULT 'upi_withdraw', cause_id TEXT DEFAULT '',
              status TEXT DEFAULT 'requested', payout_utr TEXT DEFAULT '',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
          `).run();
        } catch {}
        const migrations = [
          "ALTER TABLE products ADD COLUMN seller_id TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN seller_name TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN approval_status TEXT DEFAULT 'approved'",
          "ALTER TABLE products ADD COLUMN quality_cert_url TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN quality_cert_name TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN zero_chemical_cert_url TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN zero_chemical_cert_name TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN approval_notes TEXT DEFAULT ''",
          "ALTER TABLE products ADD COLUMN origin_state TEXT DEFAULT ''",
          "ALTER TABLE orders ADD COLUMN user_id TEXT DEFAULT ''",
          "ALTER TABLE orders ADD COLUMN referred_by_code TEXT DEFAULT ''",
          "ALTER TABLE orders ADD COLUMN referrer_user_id TEXT DEFAULT ''",
          "ALTER TABLE orders ADD COLUMN referral_commission_pct REAL DEFAULT 0",
          "ALTER TABLE orders ADD COLUMN referral_commission_amount REAL DEFAULT 0",
        ];
        for (const sql of migrations) {
          try {
            await env.BUY4ACHANGE_DB.prepare(sql).run();
          } catch {}
        }
      };

      // Products (Public — NEVER returns digital_html_content; ONLY returns approved products!)
      const PUBLIC_PRODUCT_COLS = `
        p.id, p.name, p.slug, p.description, p.price, p.compare_at_price,
        p.category, COALESCE(p.subcategory, '') as subcategory,
        COALESCE(p.product_type, 'physical') as product_type,
        COALESCE(p.digital_access_note, '') as digital_access_note,
        CASE WHEN COALESCE(p.digital_html_content, '') != '' THEN 1 ELSE 0 END as has_digital_content,
        p.image_url, p.stock, p.is_featured, p.cause_id, p.cause_allocation_pct,
        p.cause_impact_text, p.rating, p.reviews_count, p.badge, p.created_at,
        COALESCE(p.seller_id, '') as seller_id,
        COALESCE(p.seller_name, '') as seller_name,
        COALESCE(p.approval_status, 'approved') as approval_status,
        COALESCE(p.quality_cert_url, '') as quality_cert_url,
        COALESCE(p.quality_cert_name, '') as quality_cert_name,
        COALESCE(p.zero_chemical_cert_url, '') as zero_chemical_cert_url,
        COALESCE(p.zero_chemical_cert_name, '') as zero_chemical_cert_name,
        COALESCE(p.origin_state, '') as origin_state,
        c.title as cause_title, c.category as cause_category
      `;

      if (pathname === '/api/products' && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const category = searchParams.get('category');
        const search = searchParams.get('search');

        let query = `
          SELECT ${PUBLIC_PRODUCT_COLS}
          FROM products p
          LEFT JOIN causes c ON p.cause_id = c.id
          WHERE COALESCE(p.approval_status, 'approved') = 'approved'
        `;
        const params: any[] = [];

        if (category && category !== 'All') {
          query += ' AND p.category = ?';
          params.push(category);
        }
        if (search && search.trim() !== '') {
          query += ' AND (p.name LIKE ? OR p.description LIKE ? OR p.category LIKE ? OR p.subcategory LIKE ?)';
          const term = `%${search.trim()}%`;
          params.push(term, term, term, term);
        }
        query += ' ORDER BY p.created_at DESC, p.rowid DESC';

        const stmt = env.BUY4ACHANGE_DB.prepare(query);
        const { results } = params.length ? await stmt.bind(...params).all() : await stmt.all();
        return json(results || []);
      }

      const prodMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
      if (prodMatch && request.method === 'GET') {
        const id = decodeURIComponent(prodMatch[1]);
        const prod = await env.BUY4ACHANGE_DB.prepare(
          `SELECT ${PUBLIC_PRODUCT_COLS} FROM products p LEFT JOIN causes c ON p.cause_id = c.id WHERE p.id = ? OR p.slug = ?`
        )
          .bind(id, id)
          .first();
        if (!prod) return json({ error: 'Product not found' }, 404);
        return json(prod);
      }

      // ============================================================
      // OPEN-SOURCE PAYMENT GATEWAY ENDPOINTS
      // ============================================================

      if (pathname === '/api/payment/config/public' && request.method === 'GET') {
        const cfg = await getGatewayConfig(env);
        const hyperswitchActive = isHyperswitchConfigured(cfg);
        const razorpayActive = isRazorpayConfigured(cfg);
        return json({
          mode: cfg.mode,
          hyperswitchActive,
          hyperswitchReady: hyperswitchActive,
          razorpayActive,
          razorpayKeyId: razorpayActive ? cfg.razorpay_key_id : null,
          publishableKey: hyperswitchActive ? cfg.hyperswitch_publishable_key : null,
          backendUrl: hyperswitchActive ? cfg.hyperswitch_base_url : null,
          sdkUrl: hyperswitchActive ? getHyperswitchSdkUrl(cfg) : null,
          merchantUpiVpa: cfg.merchant_upi_vpa,
          merchantName: cfg.merchant_name,
          currency: cfg.currency,
          methods: {
            card: cfg.enable_card,
            upi: cfg.enable_upi,
            netbanking: cfg.enable_netbanking,
          },
        });
      }

      if (pathname === '/api/payment/create-intent' && request.method === 'POST') {
        const body: any = await request.json();
        const numericAmount = parseFloat(body.amount);
        if (!numericAmount || numericAmount <= 0) {
          return json({ error: 'Invalid transaction amount' }, 400);
        }

        const cfg = await getGatewayConfig(env);
        const orderRef = `B4C_${Date.now()}_${Math.floor(Math.random() * 900 + 100)}`;

        // 1. NATIVE RAZORPAY ORDER CREATION (0% UPI MDR + Instant Cryptographic Auto-Confirm)
        if (isRazorpayConfigured(cfg)) {
          const rzpPayload = {
            amount: Math.round(numericAmount * 100),
            currency: (body.currency || cfg.currency || 'INR').toUpperCase(),
            receipt: orderRef,
            notes: {
              store: 'Buy4AChange',
              network: 'UGT India (ugtindia.space)',
              cause_id: String(body.causeId || 'general'),
              customer_name: String(body.customerName || ''),
              customer_email: String(body.customerEmail || ''),
            },
          };

          const rzpResp = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: razorpayAuthHeader(cfg.razorpay_key_id, cfg.razorpay_key_secret),
            },
            body: JSON.stringify(rzpPayload),
          });
          const rzpOrder: any = await rzpResp.json().catch(() => ({}));
          if (!rzpResp.ok || !rzpOrder?.id) {
            return json(
              {
                error:
                  rzpOrder?.error?.description ||
                  rzpOrder?.error?.reason ||
                  `Razorpay order creation failed (HTTP ${rzpResp.status})`,
              },
              502
            );
          }

          await env.BUY4ACHANGE_DB.prepare(
            `INSERT INTO payment_transactions (id, order_id, amount, currency, gateway, transaction_ref, status, method_details, webhook_payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              rzpOrder.id,
              orderRef,
              numericAmount,
              rzpPayload.currency,
              cfg.razorpay_key_id.startsWith('rzp_live_') ? 'RAZORPAY_LIVE' : 'RAZORPAY_TEST',
              orderRef,
              'created',
              JSON.stringify({ provider: 'razorpay', keyId: cfg.razorpay_key_id }),
              ''
            )
            .run();

          return json({
            success: true,
            provider: 'razorpay',
            paymentId: rzpOrder.id,
            razorpayOrderId: rzpOrder.id,
            razorpayKeyId: cfg.razorpay_key_id,
            amount: numericAmount,
            amountPaise: rzpPayload.amount,
            currency: rzpPayload.currency,
            merchantName: cfg.merchant_name || 'Buy4AChange UGT India',
            transactionRef: orderRef,
          });
        }

        if (isHyperswitchConfigured(cfg)) {
          const baseUrl = cfg.hyperswitch_base_url.replace(/\/+$/, '');
          const hsPayload: Record<string, any> = {
            amount: Math.round(numericAmount * 100),
            currency: (body.currency || cfg.currency || 'INR').toUpperCase(),
            confirm: false,
            capture_method: 'automatic',
            authentication_type: 'three_ds',
            description: body.description || 'Buy4AChange Conscious Commerce Order',
            email: body.customerEmail || 'customer@buy4achange.org',
            name: body.customerName || 'Buy4AChange Supporter',
            metadata: {
              store: 'Buy4AChange',
              network: 'UGT India (ugtindia.space)',
              cause_id: body.causeId || 'general',
              order_ref: orderRef,
            },
          };
          if (cfg.hyperswitch_profile_id) {
            hsPayload.profile_id = cfg.hyperswitch_profile_id;
          }

          const hsResp = await fetch(`${baseUrl}/payments`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'api-key': cfg.hyperswitch_api_key,
            },
            body: JSON.stringify(hsPayload),
          });
          const hsData: any = await hsResp.json().catch(() => ({}));
          if (!hsResp.ok) {
            return json(
              { error: hsData?.error?.message || hsData?.message || `Hyperswitch HTTP ${hsResp.status}` },
              502
            );
          }

          await env.BUY4ACHANGE_DB.prepare(
            `INSERT INTO payment_transactions (id, order_id, amount, currency, gateway, transaction_ref, status, method_details, webhook_payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              hsData.payment_id,
              orderRef,
              numericAmount,
              hsPayload.currency,
              cfg.mode === 'hyperswitch_live' ? 'HYPERSWITCH_LIVE' : 'HYPERSWITCH_SANDBOX',
              orderRef,
              hsData.status || 'requires_payment_method',
              JSON.stringify({ provider: 'juspay/hyperswitch', endpoint: baseUrl }),
              ''
            )
            .run();

          return json({
            success: true,
            provider: 'hyperswitch',
            paymentId: hsData.payment_id,
            clientSecret: hsData.client_secret,
            status: hsData.status,
            amount: numericAmount,
            currency: hsPayload.currency,
            publishableKey: cfg.hyperswitch_publishable_key,
            backendUrl: baseUrl,
            sdkUrl: getHyperswitchSdkUrl(cfg),
            transactionRef: orderRef,
          });
        }

        // Direct NPCI UPI + Local Checkout Intent
        const intentId = `pi_b4c_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const upiUri = buildUpiPaymentUri({
          vpa: cfg.merchant_upi_vpa,
          merchantName: cfg.merchant_name,
          amount: numericAmount,
          transactionRef: orderRef,
          note: body.description || 'Buy4AChange UGT Mission Order',
          currency: body.currency || cfg.currency,
        });

        return json({
          success: true,
          provider: 'direct_upi',
          paymentId: intentId,
          transactionRef: orderRef,
          amount: numericAmount,
          currency: body.currency || cfg.currency,
          upiUri,
          merchantUpiVpa: cfg.merchant_upi_vpa,
          merchantName: cfg.merchant_name,
        });
      }

      if (pathname === '/api/payment/confirm' && request.method === 'POST') {
        const body: any = await request.json();
        const cfg = await getGatewayConfig(env);

        // NATIVE RAZORPAY CRYPTOGRAPHIC SIGNATURE AUTO-VERIFICATION (HMAC-SHA256)
        if (body.provider === 'razorpay' || (body.razorpay_order_id && body.razorpay_payment_id && body.razorpay_signature)) {
          if (!isRazorpayConfigured(cfg)) {
            return json({ error: 'Razorpay gateway is not active' }, 400);
          }
          const rzpOrderId = String(body.razorpay_order_id || '').trim();
          const rzpPaymentId = String(body.razorpay_payment_id || '').trim();
          const rzpSignature = String(body.razorpay_signature || '').trim();
          if (!rzpOrderId || !rzpPaymentId || !rzpSignature) {
            return json({ error: 'Missing Razorpay verification parameters.' }, 400);
          }

          const expectedSig = await hmacHex('SHA-256', cfg.razorpay_key_secret, `${rzpOrderId}|${rzpPaymentId}`);
          if (!timingSafeEqualStr(rzpSignature, expectedSig)) {
            return json({ error: 'Razorpay payment signature verification failed.' }, 401);
          }

          // Fetch live payment details from Razorpay to record actual method (upi/card/netbanking)
          let methodLabel = 'Razorpay (Auto-Verified)';
          let rawDetails: any = { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId };
          try {
            const pResp = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(rzpPaymentId)}`, {
              headers: { Authorization: razorpayAuthHeader(cfg.razorpay_key_id, cfg.razorpay_key_secret) },
            });
            if (pResp.ok) {
              const pData: any = await pResp.json();
              rawDetails = pData;
              if (pData?.method) {
                methodLabel = `Razorpay ${String(pData.method).toUpperCase()} (Auto-Verified)`;
              }
            }
          } catch {}

          await env.BUY4ACHANGE_DB.prepare(
            'UPDATE payment_transactions SET status = ?, transaction_ref = ?, method_details = ?, webhook_payload = ? WHERE id = ?'
          )
            .bind('succeeded', rzpPaymentId, JSON.stringify({ method: methodLabel, paymentId: rzpPaymentId }), JSON.stringify(rawDetails), rzpOrderId)
            .run();

          const txRow: any = await env.BUY4ACHANGE_DB.prepare('SELECT amount, currency FROM payment_transactions WHERE id = ?')
            .bind(rzpOrderId)
            .first();

          return json({
            success: true,
            transactionId: rzpOrderId,
            transactionRef: rzpPaymentId,
            amount: Number(txRow?.amount || (rawDetails?.amount ? rawDetails.amount / 100 : 0)),
            currency: txRow?.currency || cfg.currency || 'INR',
            status: 'paid',
            gateway: cfg.razorpay_key_id.startsWith('rzp_live_') ? 'RAZORPAY_LIVE' : 'RAZORPAY_TEST',
            paymentMethod: methodLabel,
            timestamp: new Date().toISOString(),
          });
        }

        const { paymentId } = body;
        if (!paymentId) return json({ error: 'paymentId is required' }, 400);

        if (!isHyperswitchConfigured(cfg)) {
          return json({ error: 'Hyperswitch gateway is not active' }, 400);
        }

        const baseUrl = cfg.hyperswitch_base_url.replace(/\/+$/, '');
        const resp = await fetch(`${baseUrl}/payments/${encodeURIComponent(paymentId)}`, {
          headers: { 'api-key': cfg.hyperswitch_api_key, 'Content-Type': 'application/json' },
        });
        const payment: any = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          return json({ error: payment?.error?.message || `Verification failed (HTTP ${resp.status})` }, 502);
        }

        await env.BUY4ACHANGE_DB.prepare(
          'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
        )
          .bind(payment.status || 'unknown', JSON.stringify(payment), paymentId)
          .run();

        const succeeded =
          payment.status === 'succeeded' ||
          payment.status === 'processing' ||
          payment.status === 'requires_capture';

        if (!succeeded) {
          return json({ success: false, status: payment.status, error: payment.error_message || 'Payment not completed' }, 402);
        }

        return json({
          success: true,
          transactionId: payment.payment_id,
          transactionRef: payment.merchant_order_reference_id || payment.payment_id,
          amount: (payment.amount || 0) / 100,
          currency: payment.currency || cfg.currency,
          status: 'paid',
          gateway: cfg.mode === 'hyperswitch_live' ? 'HYPERSWITCH_LIVE' : 'HYPERSWITCH_SANDBOX',
          paymentMethod: payment.payment_method || 'Hyperswitch Checkout',
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === '/api/payment/process' && request.method === 'POST') {
        const body: any = await request.json();
        const {
          amount,
          currency = 'INR',
          method,
          upiId,
          utrNumber,
          orderDetails,
        } = body;

        const numericAmount = parseFloat(amount);
        if (!numericAmount || numericAmount <= 0) {
          return json({ error: 'Invalid transaction amount' }, 400);
        }

        const cfg = await getGatewayConfig(env);

        // NEVER fake-approve Card or NetBanking without a real live payment processor (Hyperswitch)
        if (method === 'card' || method === 'netbanking') {
          return json(
            {
              error:
                'Card and NetBanking require a live payment gateway (Hyperswitch) configured in Admin → Payment Gateway. Please pay via Direct UPI and submit your 12-digit UTR reference.',
            },
            400
          );
        }

        if (method !== 'upi') {
          return json({ error: 'Unsupported payment method. Please use Direct UPI.' }, 400);
        }

        const cleanUtr = String(utrNumber || '').replace(/\s+/g, '');
        if (!/^\d{12}$/.test(cleanUtr)) {
          return json(
            {
              error:
                'Please complete your UPI payment first and enter the exact 12-digit UTR / Reference Number from your UPI app receipt.',
            },
            400
          );
        }

        if (upiId && !validateUpiVpa(upiId)) {
          return json({ error: 'Please enter a valid UPI ID (e.g. name@okhdfcbank).' }, 400);
        }

        const utrRef = `UTR_${cleanUtr}`;
        const dup = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id FROM payment_transactions WHERE transaction_ref = ?'
        )
          .bind(utrRef)
          .first();
        if (dup) {
          return json(
            { error: 'This 12-digit UTR reference number has already been submitted for an order.' },
            409
          );
        }

        const transactionId = `upi_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO payment_transactions (id, order_id, amount, currency, gateway, transaction_ref, status, method_details, webhook_payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            transactionId,
            orderDetails?.orderNumber || 'PENDING',
            numericAmount,
            currency,
            'NPCI_DIRECT_UPI',
            utrRef,
            'pending_verification',
            JSON.stringify({
              method: 'upi',
              upiId: upiId || undefined,
              utrNumber: cleanUtr,
              merchantVpa: cfg.merchant_upi_vpa,
              timestamp: new Date().toISOString(),
            }),
            JSON.stringify({ event: 'upi.utr_submitted', transactionId, utrNumber: cleanUtr, amount: numericAmount })
          )
          .run();

        return json({
          success: true,
          transactionId,
          transactionRef: utrRef,
          utrNumber: cleanUtr,
          amount: numericAmount,
          currency,
          status: 'pending_verification',
          gateway: 'NPCI_DIRECT_UPI',
          paymentMethod: `Direct UPI (UTR: ${cleanUtr})`,
          timestamp: new Date().toISOString(),
        });
      }

      if (pathname === '/api/payment/webhook/razorpay' && request.method === 'POST') {
        const rawBody = await request.text();
        const cfg = await getGatewayConfig(env);
        const signature = request.headers.get('x-razorpay-signature') || '';

        if (cfg.razorpay_webhook_secret) {
          const expected = await hmacHex('SHA-256', cfg.razorpay_webhook_secret, rawBody);
          if (!timingSafeEqualStr(signature.trim(), expected)) {
            return json({ error: 'Invalid Razorpay webhook signature' }, 401);
          }
        }

        const event: any = JSON.parse(rawBody || '{}');
        const eventType = String(event?.event || 'unknown');
        const paymentObj = event?.payload?.payment?.entity;
        const rzpOrderId = paymentObj?.order_id;
        const rzpPaymentId = paymentObj?.id;

        if (rzpOrderId) {
          if (eventType === 'payment.captured' || eventType === 'order.paid') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, transaction_ref = ?, webhook_payload = ? WHERE id = ?'
            ).bind('succeeded', rzpPaymentId || rzpOrderId, rawBody, rzpOrderId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ?, order_status = CASE WHEN order_status = ? THEN ? ELSE order_status END WHERE payment_id = ? OR payment_id = ?'
            ).bind('paid', 'Pending Payment Verification', 'Confirmed', rzpOrderId, rzpPaymentId || rzpOrderId).run();
          } else if (eventType === 'payment.failed') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
            ).bind('failed', rawBody, rzpOrderId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ? WHERE payment_id = ?'
            ).bind('failed', rzpOrderId).run();
          } else if (eventType === 'refund.processed') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
            ).bind('refunded', rawBody, rzpOrderId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ? WHERE payment_id = ?'
            ).bind('refunded', rzpOrderId).run();
          }
        }

        return json({ received: true, eventType });
      }

      if (pathname === '/api/payment/webhook/hyperswitch' && request.method === 'POST') {
        const rawBody = await request.text();
        const cfg = await getGatewayConfig(env);
        const signature = request.headers.get('x-webhook-signature-512') || '';

        if (cfg.hyperswitch_webhook_hash_key) {
          const expected = await hmacHex('SHA-512', cfg.hyperswitch_webhook_hash_key, rawBody);
          if (!timingSafeEqualStr(signature.trim(), expected)) {
            return json({ error: 'Invalid webhook signature' }, 401);
          }
        }

        const event: any = JSON.parse(rawBody || '{}');
        const eventType = event?.event_type || event?.type || 'unknown';
        const paymentId = event?.content?.object?.payment_id || event?.data?.payment_id;

        if (paymentId) {
          if (eventType === 'payment_succeeded') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
            ).bind('succeeded', rawBody, paymentId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ? WHERE payment_id = ?'
            ).bind('paid', paymentId).run();
          } else if (eventType === 'payment_failed') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
            ).bind('failed', rawBody, paymentId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ? WHERE payment_id = ?'
            ).bind('failed', paymentId).run();
          } else if (eventType === 'refund_succeeded') {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE payment_transactions SET status = ?, webhook_payload = ? WHERE id = ?'
            ).bind('refunded', rawBody, paymentId).run();
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET payment_status = ? WHERE payment_id = ?'
            ).bind('refunded', paymentId).run();
          }
        }

        return json({ received: true, eventType });
      }

      // ============================================================
      // CHECKOUT & CREATE ORDER
      // ============================================================

      if (pathname === '/api/orders' && request.method === 'POST') {
        const body: any = await request.json();
        const items = body.items || [];
        if (!items.length) return json({ error: 'Order must contain at least one item' }, 400);

        // STRICT SERVER-SIDE PAYMENT CHECK: Never trust client paymentStatus!
        const incomingPaymentId = String(body.paymentId || '').trim();
        if (!incomingPaymentId) {
          return json({ error: 'Payment transaction reference is required before creating an order.' }, 402);
        }
        const tx: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT * FROM payment_transactions WHERE id = ? OR transaction_ref = ?'
        )
          .bind(incomingPaymentId, incomingPaymentId)
          .first();
        if (!tx) {
          return json({ error: 'Payment record not found. Please complete payment first.' }, 402);
        }

        const verifiedPaymentStatus = tx.status === 'succeeded' ? 'paid' : 'pending_verification';
        const initialOrderStatus =
          verifiedPaymentStatus === 'paid' ? 'Confirmed' : 'Pending Payment Verification';

        const subtotal = items.reduce((sum: number, it: any) => sum + (parseFloat(it.price) || 0) * (parseInt(it.quantity) || 1), 0);
        const isDigitalOnly = items.every((it: any) => it.productType === 'digital');
        const shippingFee = isDigitalOnly || subtotal >= 1000 ? 0 : 70;
        const totalAmount = subtotal + shippingFee;

        const orderId = `ord-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
        const orderNumber = `B4C-${new Date().getFullYear()}-${Math.floor(Math.random() * 90000 + 10000)}`;
        const resolvedCauseId = body.causeId || items[0]?.causeId || 'cause-everyday-essentials';
        const donationAmount = parseFloat(body.causeDonationAmount) || Math.round(subtotal * 0.15);

        const statements: D1PreparedStatement[] = [
          env.BUY4ACHANGE_DB.prepare(`
            INSERT INTO orders (
              id, order_number, customer_name, customer_email, customer_phone,
              shipping_address, city, state, pincode, country,
              subtotal, shipping_fee, total_amount, cause_id, cause_donation_amount,
              cause_impact_delivered, payment_method, payment_status, payment_id,
              order_status, tracking_number, guardian_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            orderId,
            orderNumber,
            body.customerName || 'Customer',
            body.customerEmail || '',
            body.customerPhone || '',
            body.shippingAddress || '',
            body.city || '',
            body.state || '',
            body.pincode || '',
            body.country || 'India',
            subtotal,
            shippingFee,
            totalAmount,
            resolvedCauseId,
            donationAmount,
            body.causeImpactDelivered || 'Direct allocation to Living India Mission',
            body.paymentMethod || 'Direct UPI',
            verifiedPaymentStatus,
            tx.transaction_ref || incomingPaymentId,
            initialOrderStatus,
            '',
            ''
          ),
          env.BUY4ACHANGE_DB.prepare(
            'UPDATE payment_transactions SET order_id = ? WHERE id = ?'
          ).bind(orderNumber, tx.id),
        ];

        const causeDonations: Record<string, number> = {};

        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const itemPrice = parseFloat(it.price) || 0;
          const itemQty = parseInt(it.quantity) || 1;
          const itemTotal = itemPrice * itemQty;
          const itemCause = it.causeId || resolvedCauseId;
          const itemPct = parseFloat(it.causeAllocationPct) || 15.0;
          const itemContrib = (itemTotal * itemPct) / 100;

          causeDonations[itemCause] = (causeDonations[itemCause] || 0) + itemContrib;

          statements.push(
            env.BUY4ACHANGE_DB.prepare(`
              INSERT INTO order_items (
                id, order_id, product_id, product_name, price, quantity, total,
                cause_id, cause_allocation_pct, cause_contribution
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              `item-${orderId}-${idx + 1}`,
              orderId,
              it.productId || '',
              it.productName || 'Product',
              itemPrice,
              itemQty,
              itemTotal,
              itemCause,
              itemPct,
              itemContrib
            )
          );

          if (it.productId) {
            statements.push(
              env.BUY4ACHANGE_DB.prepare(
                'UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?'
              ).bind(itemQty, it.productId)
            );
          }
        }

        // ONLY increment live mission totals when payment is verified PAID
        if (verifiedPaymentStatus === 'paid') {
          for (const [cId, amt] of Object.entries(causeDonations)) {
            statements.push(
              env.BUY4ACHANGE_DB.prepare(
                'UPDATE causes SET raised_amount = raised_amount + ?, impact_count = impact_count + 1 WHERE id = ?'
              ).bind(amt, cId)
            );
          }
        }

        await env.BUY4ACHANGE_DB.batch(statements);
        const created = await getOrderWithItems(env, orderId);

        let digitalItems: any[] = [];
        if (verifiedPaymentStatus === 'paid') {
          const { results: digi } = await env.BUY4ACHANGE_DB.prepare(`
            SELECT
              p.id as product_id,
              p.name as product_name,
              COALESCE(p.subcategory, '') as subcategory,
              p.category,
              p.image_url,
              p.digital_html_content,
              COALESCE(p.digital_access_note, '') as digital_access_note,
              o.order_number,
              o.customer_email,
              o.created_at as purchased_at
            FROM orders o
            INNER JOIN order_items oi ON oi.order_id = o.id
            INNER JOIN products p ON p.id = oi.product_id
            WHERE o.id = ?
              AND o.payment_status = 'paid'
              AND COALESCE(p.product_type, 'physical') = 'digital'
          `).bind(orderId).all();
          digitalItems = (digi as any[]) || [];
        }

        return json({ ...created, digital_items: digitalItems }, 201);
      }

      // Post-Purchase Digital Unlock (ONLY verified PAID orders unlock HTML eProducts & eBooks)
      if (pathname === '/api/digital/unlock' && request.method === 'POST') {
        const body: any = await request.json();
        const orderNumber = String(body?.orderNumber || '').trim();
        const email = String(body?.email || '').trim();
        if (!orderNumber || !email) {
          return json({ error: 'Order number and purchase email are required.' }, 400);
        }

        const { results: unlocked } = await env.BUY4ACHANGE_DB.prepare(`
          SELECT
            p.id as product_id,
            p.name as product_name,
            COALESCE(p.subcategory, '') as subcategory,
            p.category,
            p.image_url,
            p.digital_html_content,
            COALESCE(p.digital_access_note, '') as digital_access_note,
            o.order_number,
            o.customer_email,
            o.created_at as purchased_at
          FROM orders o
          INNER JOIN order_items oi ON oi.order_id = o.id
          INNER JOIN products p ON p.id = oi.product_id
          WHERE o.payment_status = 'paid'
            AND UPPER(o.order_number) = UPPER(?)
            AND LOWER(o.customer_email) = LOWER(?)
            AND COALESCE(p.product_type, 'physical') = 'digital'
        `).bind(orderNumber, email).all();

        if (!unlocked || unlocked.length === 0) {
          return json({
            error: 'No paid eProducts or eBooks found for this order number and email.',
          }, 404);
        }

        return json({ success: true, items: unlocked });
      }

      // Self-Service Order Tracking (Order Number + Email)
      if (pathname === '/api/orders/track' && request.method === 'POST') {
        const body: any = await request.json();
        const orderNumber = String(body?.orderNumber || '').trim();
        const email = String(body?.email || '').trim();
        if (!orderNumber || !email) {
          return json({ error: 'Order number and checkout email are required.' }, 400);
        }
        const row: any = await env.BUY4ACHANGE_DB.prepare(
          `SELECT o.*, c.title as cause_title
           FROM orders o
           LEFT JOIN causes c ON o.cause_id = c.id
           WHERE UPPER(o.order_number) = UPPER(?) AND LOWER(o.customer_email) = LOWER(?)
           LIMIT 1`
        )
          .bind(orderNumber, email)
          .first();
        if (!row) {
          return json(
            { error: 'No order found matching that Order Number and Email. Please double-check both fields.' },
            404
          );
        }
        const { results: items } = await env.BUY4ACHANGE_DB.prepare(
          `SELECT oi.*, c.title as cause_title
           FROM order_items oi
           LEFT JOIN causes c ON oi.cause_id = c.id
           WHERE oi.order_id = ?`
        )
          .bind(row.id)
          .all();

        let digitalItems: any[] = [];
        if (row.payment_status === 'paid') {
          const { results: digi } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT p.id as product_id, p.name as product_name, COALESCE(p.subcategory, '') as subcategory,
                    p.category, p.image_url, p.digital_html_content,
                    COALESCE(p.digital_access_note, '') as digital_access_note,
                    o.order_number, o.customer_email, o.created_at as purchased_at
             FROM orders o
             INNER JOIN order_items oi ON oi.order_id = o.id
             INNER JOIN products p ON p.id = oi.product_id
             WHERE o.id = ? AND o.payment_status = 'paid' AND COALESCE(p.product_type, 'physical') = 'digital'`
          )
            .bind(row.id)
            .all();
          digitalItems = (digi as any[]) || [];
        }
        return json({ success: true, order: { ...row, items: items || [], digital_items: digitalItems } });
      }

      // Public Anonymized Living India Impact Transparency Ledger
      if (pathname === '/api/ledger/public' && request.method === 'GET') {
        const { results: rows } = await env.BUY4ACHANGE_DB.prepare(
          `SELECT o.order_number, o.customer_name, o.cause_id, COALESCE(c.title, 'Living India Mission') as cause_title,
                  o.cause_donation_amount, o.total_amount, o.payment_status, o.created_at
           FROM orders o
           LEFT JOIN causes c ON o.cause_id = c.id
           WHERE o.payment_status = 'paid'
           ORDER BY o.created_at DESC
           LIMIT 40`
        ).all();
        const { results: causes } = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM causes ORDER BY id ASC').all();
        const entries = ((rows as any[]) || []).map((r) => {
          const initials = String(r.customer_name || 'Supporter')
            .trim()
            .split(/\s+/)
            .map((p: string) => (p[0] ? p[0].toUpperCase() + '.' : ''))
            .join(' ')
            .slice(0, 8);
          return {
            order_number: r.order_number,
            supporter_initials: initials || 'S.',
            cause_id: r.cause_id,
            cause_title: r.cause_title,
            cause_donation_amount: r.cause_donation_amount,
            total_amount: r.total_amount,
            payment_status: r.payment_status,
            created_at: r.created_at,
          };
        });
        const totalRaised = ((causes as any[]) || []).reduce((s, c) => s + (c.raised_amount || 0), 0);
        return json({
          totalRaised: Math.round(totalRaised),
          verifiedContributionsCount: entries.length,
          causes: causes || [],
          entries,
        });
      }

      // Privacy-First Cookie-Free Analytics Collector
      if (pathname === '/api/analytics/event' && request.method === 'POST') {
        try {
          await env.BUY4ACHANGE_DB.prepare(
            `CREATE TABLE IF NOT EXISTS analytics_events (
              id TEXT PRIMARY KEY,
              event_type TEXT NOT NULL,
              target_id TEXT DEFAULT '',
              lang TEXT DEFAULT 'en',
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`
          ).run();
          const body: any = await request.json().catch(() => ({}));
          const id = `ev_${Date.now()}_${randomHex(4)}`;
          await env.BUY4ACHANGE_DB.prepare(
            'INSERT INTO analytics_events (id, event_type, target_id, lang) VALUES (?, ?, ?, ?)'
          )
            .bind(
              id,
              String(body?.eventType || 'page_view').slice(0, 40),
              String(body?.targetId || '').slice(0, 120),
              String(body?.lang || 'en').slice(0, 12)
            )
            .run();
        } catch {}
        return json({ ok: true });
      }

      // Safe Public Integrations Config
      if (pathname === '/api/integrations/public' && request.method === 'GET') {
        try {
          await env.BUY4ACHANGE_DB.prepare(
            'CREATE TABLE IF NOT EXISTS site_integrations (key TEXT PRIMARY KEY, value TEXT DEFAULT \'\')'
          ).run();
          const { results } = await env.BUY4ACHANGE_DB.prepare('SELECT key, value FROM site_integrations').all();
          const map: Record<string, string> = {};
          for (const r of (results as any[]) || []) map[r.key] = r.value;
          return json({
            umamiScriptUrl: map.umami_script_url || '',
            umamiWebsiteId: map.umami_website_id || '',
            chatwootBaseUrl: map.chatwoot_base_url || '',
            chatwootWebsiteToken: map.chatwoot_website_token || '',
            whatsappSupportNumber: map.whatsapp_support_number || '',
            supportEmail: map.support_email || 'support@ugtindia.space',
          });
        } catch {
          return json({
            umamiScriptUrl: '',
            umamiWebsiteId: '',
            chatwootBaseUrl: '',
            chatwootWebsiteToken: '',
            whatsappSupportNumber: '',
            supportEmail: 'support@ugtindia.space',
          });
        }
      }

      // Public Product Reviews & Verification
      const prodVerifyMatch = pathname.match(/^\/api\/products\/([^/]+)\/verify$/);
      if (prodVerifyMatch && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const id = decodeURIComponent(prodVerifyMatch[1]);
        const product: any = await env.BUY4ACHANGE_DB.prepare(
          `SELECT ${PUBLIC_PRODUCT_COLS} FROM products p LEFT JOIN causes c ON p.cause_id = c.id
           WHERE (p.id = ? OR p.slug = ?) AND COALESCE(p.approval_status, 'approved') = 'approved'`
        ).bind(id, id).first();
        if (!product) return json({ error: 'Verified product record not found' }, 404);
        const { results: reviews } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, product_id, order_number, reviewer_name, rating, comment, verified_purchase, created_at FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC'
        ).bind(product.id).all();
        return json({
          verified: true,
          product,
          certificates: {
            hasQualityCert: Boolean(product.quality_cert_url),
            qualityCertName: product.quality_cert_name || 'Quality Certificate',
            qualityCertUrl: product.quality_cert_url || '',
            hasZeroChemicalCert: Boolean(product.zero_chemical_cert_url),
            zeroChemicalCertName: product.zero_chemical_cert_name || 'Zero-Chemical Certificate',
            zeroChemicalCertUrl: product.zero_chemical_cert_url || '',
          },
          reviews: reviews || [],
        });
      }

      const prodRevMatch = pathname.match(/^\/api\/products\/([^/]+)\/reviews$/);
      if (prodRevMatch && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const id = decodeURIComponent(prodRevMatch[1]);
        const { results } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, product_id, order_number, reviewer_name, rating, comment, verified_purchase, created_at FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC'
        ).bind(id).all();
        return json(results || []);
      }

      if (prodRevMatch && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const productId = decodeURIComponent(prodRevMatch[1]);
        const body: any = await request.json().catch(() => ({}));
        const cleanOrder = String(body?.orderNumber || '').trim().toUpperCase();
        const cleanEmail = String(body?.email || '').trim().toLowerCase();
        const rating = Math.min(5, Math.max(1, Math.round(Number(body?.rating) || 5)));
        if (!cleanOrder || !cleanEmail) {
          return json({ error: 'Order number and checkout email are required.' }, 400);
        }
        const verifiedOrder: any = await env.BUY4ACHANGE_DB.prepare(
          `SELECT o.order_number, o.customer_name FROM orders o
           INNER JOIN order_items oi ON oi.order_id = o.id
           WHERE UPPER(o.order_number) = ? AND LOWER(o.customer_email) = ?
             AND o.payment_status = 'paid' AND oi.product_id = ? LIMIT 1`
        ).bind(cleanOrder, cleanEmail, productId).first();
        if (!verifiedOrder) {
          return json({ error: 'Only verified buyers with a PAID order for this exact product can submit a review.' }, 400);
        }
        const dup = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id FROM product_reviews WHERE product_id = ? AND UPPER(order_number) = ?'
        ).bind(productId, cleanOrder).first();
        if (dup) {
          return json({ error: 'You have already submitted a verified review for this product on this order.' }, 400);
        }
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO product_reviews (id, product_id, order_number, reviewer_name, reviewer_email, rating, comment, verified_purchase)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
        ).bind(
          `rev_${Date.now()}_${randomHex(3)}`,
          productId,
          cleanOrder,
          verifiedOrder.customer_name || 'Verified Buyer',
          cleanEmail,
          rating,
          String(body?.comment || '').trim().slice(0, 600)
        ).run();
        const agg: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT AVG(rating) as avg_rating, COUNT(*) as cnt FROM product_reviews WHERE product_id = ?'
        ).bind(productId).first();
        await env.BUY4ACHANGE_DB.prepare('UPDATE products SET rating = ?, reviews_count = ? WHERE id = ?')
          .bind(Math.round((agg?.avg_rating || rating) * 10) / 10, agg?.cnt || 1, productId)
          .run();
        const { results: reviews } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, product_id, order_number, reviewer_name, rating, comment, verified_purchase, created_at FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC'
        ).bind(productId).all();
        return json({ success: true, reviews: reviews || [] }, 201);
      }

      // ============================================================
      // PRO MANUFACTURER / SELLER PORTAL (CLOUDFLARE D1)
      // ============================================================
      const signSellerEdgeToken = async (seller: { id: string; email: string }) => {
        const payload = `seller:${seller.id}:${seller.email}:${Date.now()}`;
        const sig = await hmacSha256Hex('UGT_SELLER_SECRET_KEY_2026', payload);
        return btoa(`${payload}:${sig}`);
      };
      const verifySellerEdgeToken = async (tok: string) => {
        try {
          const parts = atob(tok).split(':');
          if (parts.length < 5 || parts[0] !== 'seller') return null;
          const [prefix, id, email, ts, sig] = parts;
          const expected = await hmacSha256Hex('UGT_SELLER_SECRET_KEY_2026', `${prefix}:${id}:${email}:${ts}`);
          if (!timingSafeEqualStr(sig, expected)) return null;
          return { id, email };
        } catch {
          return null;
        }
      };

      if (pathname === '/api/seller/register' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        if (!b.store_name || !b.owner_name || !b.email || !b.password || !b.phone) {
          return json({ error: 'Store name, owner name, email, phone, and password are required.' }, 400);
        }
        const cleanEmail = String(b.email).trim().toLowerCase();
        const dup = await env.BUY4ACHANGE_DB.prepare('SELECT id FROM sellers WHERE LOWER(email) = ?').bind(cleanEmail).first();
        if (dup) return json({ error: 'An account with this manufacturer email already exists.' }, 400);
        const id = `seller-${Date.now()}-${randomHex(3)}`;
        const pwdHash = await sha256Hex(String(b.password) + 'UGT_SECRET_SALT_2026');
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO sellers (
            id, store_name, owner_name, email, password_hash, phone,
            business_type, registration_no, city, state, pincode,
            upi_payout_id, bank_details, story, status, admin_notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', '')`
        ).bind(
          id, String(b.store_name).trim(), String(b.owner_name).trim(), cleanEmail, pwdHash, String(b.phone).trim(),
          b.business_type || 'Manufacturer', String(b.registration_no || '').trim(),
          String(b.city || '').trim(), String(b.state || '').trim(), String(b.pincode || '').trim(),
          String(b.upi_payout_id || '').trim(), String(b.bank_details || '').trim(), String(b.story || '').trim()
        ).run();
        const seller: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, store_name, owner_name, email, phone, business_type, registration_no, city, state, pincode, upi_payout_id, bank_details, story, status, admin_notes, created_at FROM sellers WHERE id = ?'
        ).bind(id).first();
        const token = await signSellerEdgeToken(seller);
        return json({ success: true, seller, token }, 201);
      }

      if (pathname === '/api/seller/login' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        const cleanEmail = String(b.email || '').trim().toLowerCase();
        const pwdHash = await sha256Hex(String(b.password || '') + 'UGT_SECRET_SALT_2026');
        const seller: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, store_name, owner_name, email, phone, business_type, registration_no, city, state, pincode, upi_payout_id, bank_details, story, status, admin_notes, created_at, password_hash FROM sellers WHERE LOWER(email) = ?'
        ).bind(cleanEmail).first();
        if (!seller || !timingSafeEqualStr(seller.password_hash, pwdHash)) {
          return json({ error: 'Invalid manufacturer email or password.' }, 401);
        }
        delete seller.password_hash;
        const token = await signSellerEdgeToken(seller);
        return json({ success: true, seller, token });
      }

      if (pathname.startsWith('/api/seller/')) {
        await ensureMarketplaceSchema();
        const authHdr = request.headers.get('Authorization') || '';
        const session = authHdr.startsWith('Bearer ') ? await verifySellerEdgeToken(authHdr.slice(7)) : null;
        if (!session) return json({ error: 'Manufacturer login required' }, 401);
        const seller: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, store_name, owner_name, email, phone, business_type, registration_no, city, state, pincode, upi_payout_id, bank_details, story, status, admin_notes, created_at FROM sellers WHERE id = ?'
        ).bind(session.id).first();
        if (!seller) return json({ error: 'Seller account not found' }, 401);

        if (pathname === '/api/seller/me' && request.method === 'GET') {
          const { results: prods } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT p.*, c.title as cause_title FROM products p LEFT JOIN causes c ON p.cause_id = c.id WHERE p.seller_id = ? ORDER BY p.created_at DESC'
          ).bind(seller.id).all();
          const { results: ordRows } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT o.id, o.order_number, o.customer_name, o.customer_phone, o.shipping_address, o.city, o.state, o.pincode,
                    o.payment_status, o.order_status, o.courier_name, o.tracking_number, o.created_at,
                    oi.id as item_id, oi.product_id, oi.product_name, oi.price, oi.quantity, oi.total,
                    oi.cause_allocation_pct, oi.cause_contribution, COALESCE(c.title, 'Living India Mission') as cause_title
             FROM order_items oi INNER JOIN products p ON p.id = oi.product_id
             INNER JOIN orders o ON o.id = oi.order_id LEFT JOIN causes c ON oi.cause_id = c.id
             WHERE p.seller_id = ? ORDER BY o.created_at DESC`
          ).bind(seller.id).all();
          let totalGross = 0, missionContribution = 0, platformFee = 0, netPayout = 0, verifiedOrdersCount = 0, pendingOrdersCount = 0;
          const orders = ((ordRows as any[]) || []).map((r) => {
            const g = Number(r.total || 0), m = Number(r.cause_contribution || 0), ops = Math.round(g * 0.05 * 100) / 100;
            const net = Math.max(0, Math.round((g - m - ops) * 100) / 100);
            if (r.payment_status === 'paid') { totalGross += g; missionContribution += m; platformFee += ops; netPayout += net; verifiedOrdersCount++; }
            else if (r.payment_status === 'pending_verification') pendingOrdersCount++;
            return { ...r, platform_fee: ops, seller_net_payout: net };
          });
          return json({
            seller,
            products: prods || [],
            orders,
            earnings: { totalGross: Math.round(totalGross), missionContribution: Math.round(missionContribution), platformFee: Math.round(platformFee), netPayout: Math.round(netPayout), verifiedOrdersCount, pendingOrdersCount },
          });
        }

        if (pathname === '/api/seller/products' && request.method === 'POST') {
          if (seller.status !== 'approved') {
            return json({ error: 'Your manufacturer store is pending UGT Admin approval.' }, 403);
          }
          const b: any = await request.json().catch(() => ({}));
          if (!b.name || !b.price || !b.category || !b.image_url) {
            return json({ error: 'Product title, price, category, and uploaded photo are required.' }, 400);
          }
          if (!b.quality_cert_url || !b.zero_chemical_cert_url) {
            return json({ error: 'Both Quality Certificate and Zero-Chemical Certificate uploads are mandatory.' }, 400);
          }
          const id = `prod-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`;
          const slug = String(b.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Math.floor(Math.random() * 900 + 100);
          const resolvedType = b.product_type === 'digital' ? 'digital' : 'physical';
          await env.BUY4ACHANGE_DB.prepare(
            `INSERT INTO products (
              id, name, slug, description, price, compare_at_price, category, subcategory, product_type,
              digital_html_content, digital_access_note, image_url, stock, is_featured, cause_id,
              cause_allocation_pct, cause_impact_text, rating, reviews_count, badge,
              seller_id, seller_name, approval_status, quality_cert_url, quality_cert_name,
              zero_chemical_cert_url, zero_chemical_cert_name, approval_notes, origin_state
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 0, 'Zero-Chemical Audited', ?, ?, 'pending_approval', ?, ?, ?, ?, '', ?)`
          ).bind(
            id, String(b.name).trim(), slug, String(b.description || '').trim(), parseFloat(b.price),
            b.compare_at_price ? parseFloat(b.compare_at_price) : null, String(b.category).trim(),
            b.subcategory || (resolvedType === 'digital' ? 'eBooks' : ''), resolvedType,
            resolvedType === 'digital' ? String(b.digital_html_content || '') : '',
            resolvedType === 'digital' ? String(b.digital_access_note || '') : '',
            String(b.image_url), parseInt(b.stock, 10) || 50, b.cause_id || 'cause-everyday-essentials',
            Math.max(10, parseFloat(b.cause_allocation_pct) || 15),
            String(b.cause_impact_text || `Crafted by ${seller.store_name}`),
            seller.id, seller.store_name, String(b.quality_cert_url), String(b.quality_cert_name || 'Quality Certificate'),
            String(b.zero_chemical_cert_url), String(b.zero_chemical_cert_name || 'Zero-Chemical Certificate'),
            String(b.origin_state || seller.state || 'India').trim()
          ).run();
          const created = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
          return json({ success: true, product: created }, 201);
        }

        const sellerProdDel = pathname.match(/^\/api\/seller\/products\/([^/]+)$/);
        if (sellerProdDel && request.method === 'DELETE') {
          const pid = decodeURIComponent(sellerProdDel[1]);
          const owned: any = await env.BUY4ACHANGE_DB.prepare('SELECT id FROM products WHERE id = ? AND seller_id = ?').bind(pid, seller.id).first();
          if (!owned) return json({ error: 'Product not found in your store.' }, 404);
          await env.BUY4ACHANGE_DB.batch([
            env.BUY4ACHANGE_DB.prepare('UPDATE order_items SET product_id = NULL WHERE product_id = ?').bind(pid),
            env.BUY4ACHANGE_DB.prepare('DELETE FROM products WHERE id = ?').bind(pid),
          ]);
          return json({ success: true });
        }

        const sellerDisp = pathname.match(/^\/api\/seller\/orders\/([^/]+)\/dispatch$/);
        if (sellerDisp && request.method === 'PATCH') {
          const oid = decodeURIComponent(sellerDisp[1]);
          const owns = await env.BUY4ACHANGE_DB.prepare(
            'SELECT oi.id FROM order_items oi INNER JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? AND p.seller_id = ? LIMIT 1'
          ).bind(oid, seller.id).first();
          if (!owns) return json({ error: 'Not authorized to dispatch this order.' }, 403);
          const b: any = await request.json().catch(() => ({}));
          try { await env.BUY4ACHANGE_DB.prepare("ALTER TABLE orders ADD COLUMN courier_name TEXT DEFAULT ''").run(); } catch {}
          await env.BUY4ACHANGE_DB.prepare('UPDATE orders SET courier_name = ?, tracking_number = ?, order_status = ? WHERE id = ?')
            .bind(String(b.courierName || '').trim(), String(b.trackingNumber || '').trim(), b.status || 'Shipped', oid)
            .run();
          return json({ success: true });
        }
      }

      // Stage 2 Public Endpoints: India Map, CSR Bulk, Subscriptions, Field Audits
      if (pathname === '/api/map/public' && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const { results: verifiedMakers } = await env.BUY4ACHANGE_DB.prepare(
          `SELECT id, store_name, business_type, city, state, pincode, story,
                  (SELECT COUNT(*) FROM products p WHERE p.seller_id = sellers.id AND COALESCE(p.approval_status, 'approved') = 'approved') as live_products
           FROM sellers WHERE status = 'approved' ORDER BY created_at DESC`
        ).all();
        const { results: verifiedAudits } = await env.BUY4ACHANGE_DB.prepare(
          `SELECT id, auditor_name, audit_type, subject_name, state, district, latitude, longitude,
                  zero_chemical_pass, hygiene_pass, fair_wage_pass, impact_verified, notes, created_at
           FROM field_audits WHERE verification_status = 'verified' ORDER BY created_at DESC LIMIT 50`
        ).all();
        const { results: causes } = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM causes ORDER BY id ASC').all();
        const subRow: any = await env.BUY4ACHANGE_DB.prepare("SELECT COUNT(*) as c FROM subscriptions WHERE status = 'active'").first();
        const bulkRow: any = await env.BUY4ACHANGE_DB.prepare('SELECT COUNT(*) as c FROM bulk_inquiries').first();
        return json({
          verifiedMakers: verifiedMakers || [],
          verifiedAudits: verifiedAudits || [],
          causes: causes || [],
          stats: {
            verifiedMakersCount: (verifiedMakers || []).length,
            verifiedAuditsCount: (verifiedAudits || []).length,
            activeSubscriptions: subRow?.c || 0,
            bulkInquiriesCount: bulkRow?.c || 0,
          },
        });
      }

      if (pathname === '/api/bulk-inquiries' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        if (!b.org_name || !b.contact_name || !b.email || !b.phone) {
          return json({ error: 'Organization name, contact person, email, and phone are required.' }, 400);
        }
        const id = `bulk_${Date.now()}_${randomHex(3)}`;
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO bulk_inquiries (id, org_name, org_type, contact_name, email, phone, state, city, estimated_budget, cause_id, requirements, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`
        ).bind(id, String(b.org_name).trim(), b.org_type || 'Corporate CSR', String(b.contact_name).trim(), String(b.email).trim().toLowerCase(), String(b.phone).trim(), String(b.state || '').trim(), String(b.city || '').trim(), Number(b.estimated_budget) || 0, b.cause_id || 'cause-everyday-essentials', String(b.requirements || '').trim()).run();
        const inquiry = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM bulk_inquiries WHERE id = ?').bind(id).first();
        return json({ success: true, inquiry }, 201);
      }

      if (pathname === '/api/subscriptions' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        if (!b.subscriber_name || !b.email || !b.phone || !b.plan_name) {
          return json({ error: 'Name, email, phone, and subscription plan are required.' }, 400);
        }
        const id = `sub_${Date.now()}_${randomHex(3)}`;
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO subscriptions (id, subscriber_name, email, phone, plan_name, frequency, monthly_budget, cause_id, delivery_address, state, pincode, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        ).bind(id, String(b.subscriber_name).trim(), String(b.email).trim().toLowerCase(), String(b.phone).trim(), String(b.plan_name).trim(), b.frequency || 'Monthly', Number(b.monthly_budget) || 999, b.cause_id || 'cause-everyday-essentials', String(b.delivery_address || '').trim(), String(b.state || '').trim(), String(b.pincode || '').trim()).run();
        const subscription = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM subscriptions WHERE id = ?').bind(id).first();
        return json({ success: true, subscription }, 201);
      }

      if (pathname === '/api/field-audits' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        if (!b.auditor_name || !b.subject_name || !b.state) {
          return json({ error: 'Auditor name, inspection subject, and state are required.' }, 400);
        }
        const id = `audit_${Date.now()}_${randomHex(3)}`;
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO field_audits (id, auditor_name, auditor_phone, audit_type, subject_name, state, district, latitude, longitude, zero_chemical_pass, hygiene_pass, fair_wage_pass, impact_verified, photo_url, notes, verification_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
        ).bind(id, String(b.auditor_name).trim(), String(b.auditor_phone || '').trim(), b.audit_type || 'Manufacturer Factory Inspection', String(b.subject_name).trim(), String(b.state).trim(), String(b.district || '').trim(), b.latitude ?? null, b.longitude ?? null, b.zero_chemical_pass === false ? 0 : 1, b.hygiene_pass === false ? 0 : 1, b.fair_wage_pass === false ? 0 : 1, b.impact_verified === false ? 0 : 1, String(b.photo_url || ''), String(b.notes || '').trim()).run();
        const audit = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM field_audits WHERE id = ?').bind(id).first();
        return json({ success: true, audit }, 201);
      }

      // Open-Source Member Accounts & Referral Income Engine (Cloudflare D1)
      const signMemberEdgeToken = async (user: { id: string; email: string }) => {
        const payload = `member:${user.id}:${user.email}:${Date.now()}`;
        const sig = await hmacSha256Hex('UGT_MEMBER_AUTH_SECRET_2026', payload);
        return btoa(`${payload}:${sig}`);
      };
      const verifyMemberEdgeToken = async (tok: string) => {
        try {
          const parts = atob(tok).split(':');
          if (parts.length < 5 || parts[0] !== 'member') return null;
          const [prefix, id, email, ts, sig] = parts;
          const expected = await hmacSha256Hex('UGT_MEMBER_AUTH_SECRET_2026', `${prefix}:${id}:${email}:${ts}`);
          if (!timingSafeEqualStr(sig, expected)) return null;
          return { id, email };
        } catch {
          return null;
        }
      };
      const getRefCfgEdge = async () => {
        try {
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            "SELECT key, value FROM site_integrations WHERE key IN ('referral_commission_pct', 'referral_min_payout')"
          ).all();
          const map: Record<string, string> = {};
          for (const r of (results as any[]) || []) map[r.key] = r.value;
          return {
            commissionPct: Math.min(25, Math.max(0, parseFloat(map.referral_commission_pct || '5') || 5)),
            minPayout: Math.max(10, parseFloat(map.referral_min_payout || '100') || 100),
          };
        } catch {
          return { commissionPct: 5, minPayout: 100 };
        }
      };
      const getMemberDashEdge = async (uid: string) => {
        const user: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, name, email, phone, shipping_address, city, state, pincode, upi_payout_id, referral_code, referred_by_code, created_at FROM users WHERE id = ?'
        ).bind(uid).first();
        if (!user) return null;
        const { results: orders } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT o.*, c.title as cause_title FROM orders o LEFT JOIN causes c ON o.cause_id = c.id WHERE o.user_id = ? OR LOWER(o.customer_email) = LOWER(?) ORDER BY o.created_at DESC'
        ).bind(user.id, user.email).all();
        const { results: digitalItems } = await env.BUY4ACHANGE_DB.prepare(
          `SELECT DISTINCT p.id as product_id, p.name as product_name, COALESCE(p.subcategory, '') as subcategory,
                  p.category, p.image_url, p.digital_html_content, COALESCE(p.digital_access_note, '') as digital_access_note,
                  o.order_number, o.customer_email, o.created_at as purchased_at
           FROM orders o INNER JOIN order_items oi ON oi.order_id = o.id INNER JOIN products p ON p.id = oi.product_id
           WHERE o.payment_status = 'paid' AND (o.user_id = ? OR LOWER(o.customer_email) = LOWER(?)) AND COALESCE(p.product_type, 'physical') = 'digital'`
        ).bind(user.id, user.email).all();
        const { results: earnings } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT * FROM referral_earnings WHERE referrer_user_id = ? ORDER BY created_at DESC'
        ).bind(user.id).all();
        const { results: payouts } = await env.BUY4ACHANGE_DB.prepare(
          'SELECT * FROM referral_payouts WHERE user_id = ? ORDER BY created_at DESC'
        ).bind(user.id).all();
        const cfg = await getRefCfgEdge();
        const eList = (earnings as any[]) || [];
        const pList = (payouts as any[]) || [];
        const pendingEarnings = eList.filter((e) => e.status === 'pending').reduce((s, e) => s + Number(e.commission_amount || 0), 0);
        const approvedEarnings = eList.filter((e) => ['approved', 'paid_out', 'donated'].includes(e.status)).reduce((s, e) => s + Number(e.commission_amount || 0), 0);
        const paidOutTotal = pList.filter((p) => p.payout_type === 'upi_withdraw' && p.status === 'paid').reduce((s, p) => s + Number(p.amount || 0), 0);
        const donatedTotal = pList.filter((p) => p.payout_type === 'donate_mission' && p.status === 'paid').reduce((s, p) => s + Number(p.amount || 0), 0);
        const reserved = pList.filter((p) => p.status === 'requested' || p.status === 'paid').reduce((s, p) => s + Number(p.amount || 0), 0);
        return {
          user,
          orders: orders || [],
          digitalItems: digitalItems || [],
          earnings: eList,
          payouts: pList,
          wallet: {
            commissionPct: cfg.commissionPct,
            minPayout: cfg.minPayout,
            pendingEarnings: Math.round(pendingEarnings * 100) / 100,
            approvedEarnings: Math.round(approvedEarnings * 100) / 100,
            paidOutTotal: Math.round(paidOutTotal * 100) / 100,
            donatedTotal: Math.round(donatedTotal * 100) / 100,
            availableBalance: Math.max(0, Math.round((approvedEarnings - reserved) * 100) / 100),
            totalReferralsCount: eList.filter((e) => e.status !== 'cancelled').length,
            networkMissionImpact: ((orders as any[]) || []).filter((o) => o.payment_status === 'paid').reduce((s, o) => s + Number(o.cause_donation_amount || 0), 0),
          },
        };
      };

      if (pathname === '/api/auth/register' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        if (!b.name || !b.email || !b.password) return json({ error: 'Name, email, and password are required.' }, 400);
        const cleanEmail = String(b.email).trim().toLowerCase();
        const dup = await env.BUY4ACHANGE_DB.prepare('SELECT id FROM users WHERE LOWER(email) = ?').bind(cleanEmail).first();
        if (dup) return json({ error: 'An account with this email already exists. Please sign in.' }, 400);
        const id = `usr-${Date.now()}-${randomHex(3)}`;
        const pwdHash = await sha256Hex(String(b.password) + 'UGT_SECRET_SALT_2026');
        const prefix = String(b.name).replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 3) || 'UGT';
        const refCode = `B4C-${prefix}${randomHex(2).toUpperCase()}`;
        await env.BUY4ACHANGE_DB.prepare(
          `INSERT INTO users (id, name, email, password_hash, phone, shipping_address, city, state, pincode, upi_payout_id, referral_code, referred_by_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(id, String(b.name).trim(), cleanEmail, pwdHash, String(b.phone || '').trim(), String(b.shipping_address || '').trim(), String(b.city || '').trim(), String(b.state || '').trim(), String(b.pincode || '').trim(), String(b.upi_payout_id || '').trim(), refCode, String(b.referred_by_code || '').trim().toUpperCase()).run();
        const user: any = await env.BUY4ACHANGE_DB.prepare('SELECT id, name, email, phone, shipping_address, city, state, pincode, upi_payout_id, referral_code, referred_by_code, created_at FROM users WHERE id = ?').bind(id).first();
        const token = await signMemberEdgeToken(user);
        return json({ success: true, user, token }, 201);
      }

      if (pathname === '/api/auth/login' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const b: any = await request.json().catch(() => ({}));
        const cleanEmail = String(b.email || '').trim().toLowerCase();
        const pwdHash = await sha256Hex(String(b.password || '') + 'UGT_SECRET_SALT_2026');
        const row: any = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?').bind(cleanEmail).first();
        if (!row || !timingSafeEqualStr(row.password_hash, pwdHash)) return json({ error: 'Invalid email or password.' }, 401);
        delete row.password_hash;
        const token = await signMemberEdgeToken(row);
        return json({ success: true, user: row, token });
      }

      const refLookup = pathname.match(/^\/api\/referrals\/lookup\/([^/]+)$/);
      if (refLookup && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const code = decodeURIComponent(refLookup[1]).trim().toUpperCase();
        const ref: any = await env.BUY4ACHANGE_DB.prepare('SELECT name, referral_code FROM users WHERE UPPER(referral_code) = ?').bind(code).first();
        const cfg = await getRefCfgEdge();
        if (!ref) return json({ valid: false, commissionPct: cfg.commissionPct }, 404);
        return json({ valid: true, referralCode: ref.referral_code, referrerName: String(ref.name).split(/\s+/)[0], commissionPct: cfg.commissionPct });
      }

      if (pathname === '/api/auth/me' && request.method === 'GET') {
        await ensureMarketplaceSchema();
        const ah = request.headers.get('Authorization') || '';
        const sess = ah.startsWith('Bearer ') ? await verifyMemberEdgeToken(ah.slice(7)) : null;
        if (!sess) return json({ error: 'Please sign in.' }, 401);
        const dash = await getMemberDashEdge(sess.id);
        return dash ? json(dash) : json({ error: 'Not found' }, 404);
      }

      if (pathname === '/api/auth/profile' && request.method === 'PUT') {
        await ensureMarketplaceSchema();
        const ah = request.headers.get('Authorization') || '';
        const sess = ah.startsWith('Bearer ') ? await verifyMemberEdgeToken(ah.slice(7)) : null;
        if (!sess) return json({ error: 'Please sign in.' }, 401);
        const b: any = await request.json().catch(() => ({}));
        await env.BUY4ACHANGE_DB.prepare(
          'UPDATE users SET name = ?, phone = ?, shipping_address = ?, city = ?, state = ?, pincode = ?, upi_payout_id = ? WHERE id = ?'
        ).bind(String(b.name || '').trim(), String(b.phone || '').trim(), String(b.shipping_address || '').trim(), String(b.city || '').trim(), String(b.state || '').trim(), String(b.pincode || '').trim(), String(b.upi_payout_id || '').trim(), sess.id).run();
        const user = await env.BUY4ACHANGE_DB.prepare('SELECT id, name, email, phone, shipping_address, city, state, pincode, upi_payout_id, referral_code, referred_by_code, created_at FROM users WHERE id = ?').bind(sess.id).first();
        return json({ success: true, user });
      }

      if (pathname === '/api/referrals/payout-request' && request.method === 'POST') {
        await ensureMarketplaceSchema();
        const ah = request.headers.get('Authorization') || '';
        const sess = ah.startsWith('Bearer ') ? await verifyMemberEdgeToken(ah.slice(7)) : null;
        if (!sess) return json({ error: 'Please sign in.' }, 401);
        const b: any = await request.json().catch(() => ({}));
        const dash = await getMemberDashEdge(sess.id);
        if (!dash) return json({ error: 'Account not found' }, 404);
        const amt = Math.round(Number(b.amount || 0) * 100) / 100;
        if (amt <= 0 || amt > dash.wallet.availableBalance) {
          return json({ error: `Insufficient available balance (Available: ₹${dash.wallet.availableBalance}).` }, 400);
        }
        const pid = `payreq_${Date.now()}_${randomHex(3)}`;
        if (b.payoutType === 'donate_mission') {
          if (amt < 10) return json({ error: 'Minimum mission donation is ₹10.' }, 400);
          const cId = b.causeId || 'cause-everyday-essentials';
          await env.BUY4ACHANGE_DB.batch([
            env.BUY4ACHANGE_DB.prepare(
              "INSERT INTO referral_payouts (id, user_id, user_name, user_email, upi_id, amount, payout_type, cause_id, status, payout_utr) VALUES (?, ?, ?, ?, '', ?, 'donate_mission', ?, 'paid', 'DIRECT_MISSION_CREDIT')"
            ).bind(pid, dash.user.id, dash.user.name, dash.user.email, amt, cId),
            env.BUY4ACHANGE_DB.prepare('UPDATE causes SET raised_amount = raised_amount + ?, impact_count = impact_count + 1 WHERE id = ?').bind(amt, cId),
          ]);
        } else {
          if (amt < dash.wallet.minPayout) return json({ error: `Minimum UPI withdrawal is ₹${dash.wallet.minPayout}.` }, 400);
          const upi = String(b.upiId || dash.user.upi_payout_id || '').trim();
          if (!upi.includes('@')) return json({ error: 'Valid UPI ID is required.' }, 400);
          await env.BUY4ACHANGE_DB.prepare(
            "INSERT INTO referral_payouts (id, user_id, user_name, user_email, upi_id, amount, payout_type, cause_id, status, payout_utr) VALUES (?, ?, ?, ?, ?, ?, 'upi_withdraw', '', 'requested', '')"
          ).bind(pid, dash.user.id, dash.user.name, dash.user.email, upi, amt).run();
        }
        const updated = await getMemberDashEdge(sess.id);
        return json({ success: true, ...updated }, 201);
      }

      // ============================================================
      // ADMIN AUTHENTICATION
      // ============================================================

      if (pathname === '/api/admin/login' && request.method === 'POST') {
        const body: any = await request.json();
        const { email, password } = body;
        if (!email || !password) return json({ error: 'Email and password are required' }, 400);

        const hash = await sha256Hex(password + 'UGT_SECRET_SALT_2026');
        const user: any = await env.BUY4ACHANGE_DB.prepare(
          'SELECT id, email, name, role, password_hash FROM admin_users WHERE email = ?'
        )
          .bind(email)
          .first();

        if (!user || !timingSafeEqualStr(user.password_hash, hash)) {
          return json({ error: 'Invalid admin credentials' }, 401);
        }

        const token = await createAdminToken(user, env);
        return json({
          success: true,
          token,
          user: { id: user.id, email: user.email, name: user.name, role: user.role },
        });
      }

      // ============================================================
      // PROTECTED ADMIN ENDPOINTS
      // ============================================================

      if (pathname.startsWith('/api/admin/')) {
        const admin = await verifyAdminToken(request, env);
        if (!admin) return json({ error: 'Admin authentication required' }, 401);

        if (pathname === '/api/admin/verify-session' && request.method === 'GET') {
          return json({ valid: true, user: admin });
        }

        if (pathname === '/api/admin/metrics' && request.method === 'GET') {
          const orderStats: any = await env.BUY4ACHANGE_DB.prepare(
            "SELECT COUNT(*) as count, COALESCE(SUM(total_amount),0) as total_revenue, COALESCE(SUM(cause_donation_amount),0) as total_raised FROM orders WHERE payment_status = 'paid'"
          ).first();
          const todayStats: any = await env.BUY4ACHANGE_DB.prepare(
            "SELECT COUNT(*) as count, COALESCE(SUM(total_amount),0) as today_revenue, COALESCE(SUM(cause_donation_amount),0) as today_raised FROM orders WHERE payment_status = 'paid' AND date(created_at) = date('now')"
          ).first();
          const prodCount: any = await env.BUY4ACHANGE_DB.prepare('SELECT COUNT(*) as count FROM products').first();
          const causeCount: any = await env.BUY4ACHANGE_DB.prepare('SELECT COUNT(*) as count FROM causes').first();

          return json({
            totalRevenue: orderStats?.total_revenue || 0,
            totalRaised: orderStats?.total_raised || 0,
            totalOrders: orderStats?.count || 0,
            todayOrdersCount: todayStats?.count || 0,
            todayRevenue: todayStats?.today_revenue || 0,
            todayRaised: todayStats?.today_raised || 0,
            totalProducts: prodCount?.count || 0,
            totalCauses: causeCount?.count || 0,
          });
        }

        if (pathname === '/api/admin/orders' && request.method === 'GET') {
          const filter = searchParams.get('filter') || 'all';
          let where = '';
          if (filter === 'today') where = "WHERE date(o.created_at) = date('now')";
          else if (filter === 'yesterday') where = "WHERE date(o.created_at) = date('now', '-1 day')";
          else if (filter === 'week') where = "WHERE date(o.created_at) >= date('now', '-7 days')";

          const { results: orders } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT o.*, c.title as cause_title FROM orders o LEFT JOIN causes c ON o.cause_id = c.id ${where} ORDER BY o.created_at DESC LIMIT 100`
          ).all();

          const { results: allItems } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT oi.*, c.title as cause_title FROM order_items oi LEFT JOIN causes c ON oi.cause_id = c.id'
          ).all();

          const itemsByOrder: Record<string, any[]> = {};
          for (const it of (allItems as any[]) || []) {
            if (!itemsByOrder[it.order_id]) itemsByOrder[it.order_id] = [];
            itemsByOrder[it.order_id].push(it);
          }

          const enriched = ((orders as any[]) || []).map((o) => ({
            ...o,
            items: itemsByOrder[o.id] || [],
          }));
          return json(enriched);
        }

        const orderStatusMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)\/status$/);
        if (orderStatusMatch && request.method === 'PATCH') {
          const id = decodeURIComponent(orderStatusMatch[1]);
          const body: any = await request.json();
          if (!body.status) return json({ error: 'Status is required' }, 400);

          if (body.trackingNumber !== undefined) {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET order_status = ?, tracking_number = ? WHERE id = ?'
            ).bind(body.status, body.trackingNumber, id).run();
          } else {
            await env.BUY4ACHANGE_DB.prepare(
              'UPDATE orders SET order_status = ? WHERE id = ?'
            ).bind(body.status, id).run();
          }
          const updated = await getOrderWithItems(env, id);
          if (!updated) return json({ error: 'Order not found' }, 404);
          return json(updated);
        }

        const verifyPayMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)\/verify-payment$/);
        if (verifyPayMatch && request.method === 'POST') {
          const id = decodeURIComponent(verifyPayMatch[1]);
          const body: any = await request.json().catch(() => ({}));
          const action = body?.action === 'reject' ? 'reject' : 'approve';

          const existing: any = await getOrderWithItems(env, id);
          if (!existing) return json({ error: 'Order not found' }, 404);

          if (action === 'approve') {
            if (existing.payment_status === 'paid') {
              return json({ success: true, order: existing });
            }
            const batch: D1PreparedStatement[] = [
              env.BUY4ACHANGE_DB.prepare(
                "UPDATE orders SET payment_status = 'paid', order_status = 'Confirmed' WHERE id = ?"
              ).bind(id),
            ];
            if (existing.payment_id) {
              batch.push(
                env.BUY4ACHANGE_DB.prepare(
                  "UPDATE payment_transactions SET status = 'succeeded', order_id = ? WHERE id = ? OR transaction_ref = ?"
                ).bind(existing.order_number, existing.payment_id, existing.payment_id)
              );
            }
            for (const it of existing.items || []) {
              const cId = it.cause_id || existing.cause_id;
              if (cId && it.cause_contribution) {
                batch.push(
                  env.BUY4ACHANGE_DB.prepare(
                    'UPDATE causes SET raised_amount = raised_amount + ?, impact_count = impact_count + 1 WHERE id = ?'
                  ).bind(it.cause_contribution, cId)
                );
              }
            }
            await env.BUY4ACHANGE_DB.batch(batch);
          } else {
            const batch: D1PreparedStatement[] = [
              env.BUY4ACHANGE_DB.prepare(
                "UPDATE orders SET payment_status = 'failed', order_status = 'Payment Rejected' WHERE id = ?"
              ).bind(id),
            ];
            if (existing.payment_id) {
              batch.push(
                env.BUY4ACHANGE_DB.prepare(
                  "UPDATE payment_transactions SET status = 'failed', order_id = ? WHERE id = ? OR transaction_ref = ?"
                ).bind(existing.order_number, existing.payment_id, existing.payment_id)
              );
            }
            await env.BUY4ACHANGE_DB.batch(batch);
          }

          const updated = await getOrderWithItems(env, id);
          return json({ success: true, order: updated });
        }

        const singleOrderMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)$/);
        if (singleOrderMatch && request.method === 'GET') {
          const order = await getOrderWithItems(env, decodeURIComponent(singleOrderMatch[1]));
          if (!order) return json({ error: 'Order not found' }, 404);
          return json(order);
        }

        // Admin Full Products List (includes digital_html_content for editing)
        if (pathname === '/api/admin/products' && request.method === 'GET') {
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT p.*, c.title as cause_title, c.category as cause_category FROM products p LEFT JOIN causes c ON p.cause_id = c.id ORDER BY p.created_at DESC, p.rowid DESC'
          ).all();
          return json(results || []);
        }

        // Products CRUD
        if (pathname === '/api/admin/products' && request.method === 'POST') {
          const b: any = await request.json();
          if (!b.name || b.price === undefined || b.price === '' || !b.category || !b.cause_id) {
            return json({ error: 'Missing required product fields (name, price, category, cause_id)' }, 400);
          }

          const resolvedType = b.product_type === 'digital' ? 'digital' : 'physical';
          if (resolvedType === 'digital' && !String(b.digital_html_content || '').trim()) {
            return json({ error: 'HTML code content is required for eProducts and eBooks.' }, 400);
          }

          const id = `prod-${Date.now()}`;
          const slug =
            b.slug ||
            String(b.name)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/(^-|-$)/g, '') +
              '-' +
              Math.floor(Math.random() * 900 + 100);

          await env.BUY4ACHANGE_DB.prepare(`
            INSERT INTO products (
              id, name, slug, description, price, compare_at_price, category,
              subcategory, product_type, digital_html_content, digital_access_note,
              image_url, stock, is_featured, cause_id, cause_allocation_pct,
              cause_impact_text, rating, reviews_count, badge
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
            .bind(
              id,
              b.name,
              slug,
              b.description || '',
              parseFloat(b.price),
              b.compare_at_price ? parseFloat(b.compare_at_price) : null,
              b.category,
              b.subcategory || (resolvedType === 'digital' ? 'eBooks' : ''),
              resolvedType,
              resolvedType === 'digital' ? String(b.digital_html_content || '') : '',
              resolvedType === 'digital'
                ? b.digital_access_note || 'Instant interactive HTML access unlocked immediately after purchase'
                : '',
              b.image_url || '',
              resolvedType === 'digital' ? parseInt(b.stock) || 9999 : parseInt(b.stock) || 50,
              b.is_featured ? 1 : 0,
              b.cause_id,
              parseFloat(b.cause_allocation_pct) || 15,
              b.cause_impact_text || 'Supports UGT India community development programs',
              0,
              0,
              b.badge || (resolvedType === 'digital' ? 'Instant Digital Unlock' : '')
            )
            .run();

          const created = await env.BUY4ACHANGE_DB.prepare(
            'SELECT p.*, c.title as cause_title, c.category as cause_category FROM products p LEFT JOIN causes c ON p.cause_id = c.id WHERE p.id = ?'
          ).bind(id).first();
          return json(created, 201);
        }

        // Reset all 8 missions to zero (live start)
        if (pathname === '/api/admin/missions/reset' && request.method === 'POST') {
          await env.BUY4ACHANGE_DB.prepare(
            'UPDATE causes SET raised_amount = 0, impact_count = 0'
          ).run();
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT * FROM causes ORDER BY id ASC'
          ).all();
          return json({ success: true, causes: results || [] });
        }

        const adminProdMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)$/);
        if (adminProdMatch && request.method === 'PUT') {
          const id = decodeURIComponent(adminProdMatch[1]);
          const b: any = await request.json();
          const existing: any = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
          if (!existing) return json({ error: 'Product not found' }, 404);

          const resolvedType = (b.product_type ?? existing.product_type) === 'digital' ? 'digital' : 'physical';

          await env.BUY4ACHANGE_DB.prepare(`
            UPDATE products SET
              name = ?, description = ?, price = ?, compare_at_price = ?, category = ?,
              subcategory = ?, product_type = ?, digital_html_content = ?, digital_access_note = ?,
              image_url = ?, stock = ?, cause_id = ?, cause_allocation_pct = ?,
              cause_impact_text = ?, badge = ?
            WHERE id = ?
          `)
            .bind(
              b.name ?? existing.name,
              b.description ?? existing.description,
              b.price !== undefined ? parseFloat(b.price) : existing.price,
              b.compare_at_price !== undefined && b.compare_at_price !== '' ? parseFloat(b.compare_at_price) : existing.compare_at_price,
              b.category ?? existing.category,
              b.subcategory ?? existing.subcategory ?? '',
              resolvedType,
              b.digital_html_content !== undefined ? b.digital_html_content : (existing.digital_html_content ?? ''),
              b.digital_access_note !== undefined ? b.digital_access_note : (existing.digital_access_note ?? ''),
              b.image_url ?? existing.image_url,
              b.stock !== undefined ? parseInt(b.stock) : existing.stock,
              b.cause_id ?? existing.cause_id,
              b.cause_allocation_pct !== undefined ? parseFloat(b.cause_allocation_pct) : existing.cause_allocation_pct,
              b.cause_impact_text ?? existing.cause_impact_text,
              b.badge ?? existing.badge,
              id
            )
            .run();

          const updated = await env.BUY4ACHANGE_DB.prepare(
            'SELECT p.*, c.title as cause_title, c.category as cause_category FROM products p LEFT JOIN causes c ON p.cause_id = c.id WHERE p.id = ?'
          ).bind(id).first();
          return json(updated);
        }

        if (adminProdMatch && request.method === 'DELETE') {
          const id = decodeURIComponent(adminProdMatch[1]);
          await env.BUY4ACHANGE_DB.batch([
            env.BUY4ACHANGE_DB.prepare('UPDATE order_items SET product_id = NULL WHERE product_id = ?').bind(id),
            env.BUY4ACHANGE_DB.prepare('DELETE FROM products WHERE id = ?').bind(id),
          ]);
          return json({ success: true, message: 'Product successfully removed' });
        }

        // Transactions
        if (pathname === '/api/admin/transactions' && request.method === 'GET') {
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT * FROM payment_transactions ORDER BY created_at DESC LIMIT 50'
          ).all();
          return json(results || []);
        }

        // Payment Gateway Configuration
        if (pathname === '/api/admin/payment-config' && request.method === 'GET') {
          const cfg = await getGatewayConfig(env);
          return json({
            ...cfg,
            has_api_key: Boolean(cfg.hyperswitch_api_key),
            has_webhook_hash_key: Boolean(cfg.hyperswitch_webhook_hash_key),
            has_razorpay_secret: Boolean(cfg.razorpay_key_secret),
            hyperswitch_api_key: maskSecret(cfg.hyperswitch_api_key),
            hyperswitch_webhook_hash_key: maskSecret(cfg.hyperswitch_webhook_hash_key),
            razorpay_key_secret: maskSecret(cfg.razorpay_key_secret),
            razorpay_webhook_secret: maskSecret(cfg.razorpay_webhook_secret),
            webhook_url: `${url.origin}/api/payment/webhook/hyperswitch`,
            razorpay_webhook_url: `${url.origin}/api/payment/webhook/razorpay`,
            hyperswitch_ready: isHyperswitchConfigured(cfg),
            razorpay_ready: isRazorpayConfigured(cfg),
          });
        }

        if (pathname === '/api/admin/payment-config' && request.method === 'PUT') {
          const body: any = await request.json();
          const saved = await saveGatewayConfig(env, body);
          return json({
            success: true,
            config: {
              ...saved,
              has_api_key: Boolean(saved.hyperswitch_api_key),
              has_webhook_hash_key: Boolean(saved.hyperswitch_webhook_hash_key),
              has_razorpay_secret: Boolean(saved.razorpay_key_secret),
              hyperswitch_api_key: maskSecret(saved.hyperswitch_api_key),
              hyperswitch_webhook_hash_key: maskSecret(saved.hyperswitch_webhook_hash_key),
              razorpay_key_secret: maskSecret(saved.razorpay_key_secret),
              razorpay_webhook_secret: maskSecret(saved.razorpay_webhook_secret),
              webhook_url: `${url.origin}/api/payment/webhook/hyperswitch`,
              razorpay_webhook_url: `${url.origin}/api/payment/webhook/razorpay`,
              hyperswitch_ready: isHyperswitchConfigured(saved),
              razorpay_ready: isRazorpayConfigured(saved),
            },
          });
        }

        if (pathname === '/api/admin/payment-config/test' && request.method === 'POST') {
          const current = await getGatewayConfig(env);
          const overrides: any = await request.json().catch(() => ({}));
          const cfg: PaymentGatewayConfig = {
            ...current,
            ...overrides,
            hyperswitch_api_key:
              overrides.hyperswitch_api_key && !overrides.hyperswitch_api_key.startsWith('••••')
                ? overrides.hyperswitch_api_key.trim()
                : current.hyperswitch_api_key,
            razorpay_key_secret:
              overrides.razorpay_key_secret && !overrides.razorpay_key_secret.startsWith('••••')
                ? overrides.razorpay_key_secret.trim()
                : current.razorpay_key_secret,
          };

          const startedAt = Date.now();
          if (cfg.mode === 'direct_upi') {
            const vpaOk = validateUpiVpa(cfg.merchant_upi_vpa);
            return json({
              ok: vpaOk,
              mode: cfg.mode,
              latencyMs: Date.now() - startedAt,
              endpoint: `upi://pay?pa=${cfg.merchant_upi_vpa}`,
              message: vpaOk
                ? `Direct UPI & Local Checkout is active and valid for ${cfg.merchant_upi_vpa}`
                : `Invalid Merchant UPI VPA "${cfg.merchant_upi_vpa}". Expected format like ugtindia@upi`,
            });
          }

          if (cfg.mode === 'razorpay') {
            if (!cfg.razorpay_key_id || !cfg.razorpay_key_secret) {
              return json({
                ok: false,
                mode: cfg.mode,
                latencyMs: 0,
                message: 'Razorpay Key ID (rzp_live_... or rzp_test_...) and Key Secret are required.',
              });
            }
            try {
              const resp = await fetch('https://api.razorpay.com/v1/orders?count=1', {
                headers: {
                  Authorization: razorpayAuthHeader(cfg.razorpay_key_id, cfg.razorpay_key_secret),
                },
              });
              const latencyMs = Date.now() - startedAt;
              if (resp.ok) {
                const envLabel = cfg.razorpay_key_id.startsWith('rzp_live_') ? 'LIVE Production' : 'TEST Mode';
                return json({
                  ok: true,
                  mode: cfg.mode,
                  statusCode: resp.status,
                  latencyMs,
                  endpoint: 'https://api.razorpay.com/v1/orders',
                  message: `Connected to Razorpay (${envLabel}) — API credentials authenticated (${latencyMs}ms). Auto-verified UPI, Cards & NetBanking ready!`,
                });
              }
              const errBody: any = await resp.json().catch(() => ({}));
              return json({
                ok: false,
                mode: cfg.mode,
                statusCode: resp.status,
                latencyMs,
                message: errBody?.error?.description || `Razorpay authentication failed (HTTP ${resp.status}). Check Key ID & Key Secret.`,
              });
            } catch (err: any) {
              return json({
                ok: false,
                mode: cfg.mode,
                latencyMs: Date.now() - startedAt,
                message: err?.message || 'Could not reach api.razorpay.com',
              });
            }
          }

          if (!cfg.hyperswitch_base_url || !cfg.hyperswitch_api_key) {
            return json({
              ok: false,
              mode: cfg.mode,
              latencyMs: 0,
              message: 'Hyperswitch Base URL and Secret API Key are required.',
            });
          }

          const baseUrl = cfg.hyperswitch_base_url.replace(/\/+$/, '');
          try {
            const resp = await fetch(`${baseUrl}/payments/list?limit=1`, {
              headers: { 'api-key': cfg.hyperswitch_api_key, 'Content-Type': 'application/json' },
            });
            const latencyMs = Date.now() - startedAt;
            if (resp.ok) {
              return json({
                ok: true,
                mode: cfg.mode,
                statusCode: resp.status,
                latencyMs,
                endpoint: baseUrl,
                message: `Connected to Juspay Hyperswitch (${baseUrl}) — API key authenticated (${latencyMs}ms).`,
              });
            }
            const errBody: any = await resp.json().catch(() => ({}));
            return json({
              ok: false,
              mode: cfg.mode,
              statusCode: resp.status,
              latencyMs,
              message: errBody?.error?.message || errBody?.message || `Hyperswitch returned HTTP ${resp.status}`,
            });
          } catch (err: any) {
            return json({
              ok: false,
              mode: cfg.mode,
              latencyMs: Date.now() - startedAt,
              message: `Could not reach ${baseUrl}: ${err?.message || 'Network error'}`,
            });
          }
        }

        // Admin Real Shipping Dispatch (Courier + AWB Tracking)
        const dispatchMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)\/dispatch$/);
        if (dispatchMatch && request.method === 'PATCH') {
          const orderId = decodeURIComponent(dispatchMatch[1]);
          const body: any = await request.json().catch(() => ({}));
          try {
            await env.BUY4ACHANGE_DB.prepare("ALTER TABLE orders ADD COLUMN courier_name TEXT DEFAULT ''").run();
          } catch {}
          const courierName = String(body?.courierName || '').trim();
          const trackingNumber = String(body?.trackingNumber || '').trim();
          const status = String(body?.status || (trackingNumber ? 'Shipped' : 'Processing'));
          await env.BUY4ACHANGE_DB.prepare(
            'UPDATE orders SET courier_name = ?, tracking_number = ?, order_status = ? WHERE id = ?'
          )
            .bind(courierName, trackingNumber, status, orderId)
            .run();
          const updated = await getOrderWithItems(env, orderId);
          return json({ success: true, order: updated });
        }

        // Admin Open-Source Integrations
        if (pathname === '/api/admin/integrations' && request.method === 'GET') {
          await env.BUY4ACHANGE_DB.prepare(
            "CREATE TABLE IF NOT EXISTS site_integrations (key TEXT PRIMARY KEY, value TEXT DEFAULT '')"
          ).run();
          const { results } = await env.BUY4ACHANGE_DB.prepare('SELECT key, value FROM site_integrations').all();
          const map: Record<string, string> = {};
          for (const r of (results as any[]) || []) map[r.key] = r.value;
          return json({
            umami_script_url: map.umami_script_url || '',
            umami_website_id: map.umami_website_id || '',
            chatwoot_base_url: map.chatwoot_base_url || '',
            chatwoot_website_token: map.chatwoot_website_token || '',
            whatsapp_support_number: map.whatsapp_support_number || '',
            support_email: map.support_email || 'support@ugtindia.space',
            karrio_api_url: map.karrio_api_url || '',
            karrio_api_key: maskSecret(map.karrio_api_key || ''),
            smtp_webhook_url: map.smtp_webhook_url || '',
            smtp_from_email: map.smtp_from_email || 'orders@ugtindia.space',
            r2_public_base_url: map.r2_public_base_url || '',
          });
        }

        if (pathname === '/api/admin/integrations' && request.method === 'PUT') {
          await env.BUY4ACHANGE_DB.prepare(
            "CREATE TABLE IF NOT EXISTS site_integrations (key TEXT PRIMARY KEY, value TEXT DEFAULT '')"
          ).run();
          const body: any = await request.json().catch(() => ({}));
          const keys = [
            'umami_script_url',
            'umami_website_id',
            'chatwoot_base_url',
            'chatwoot_website_token',
            'whatsapp_support_number',
            'support_email',
            'karrio_api_url',
            'karrio_api_key',
            'smtp_webhook_url',
            'smtp_from_email',
            'r2_public_base_url',
          ];
          const batch: D1PreparedStatement[] = [];
          for (const k of keys) {
            if (body[k] === undefined) continue;
            const val = String(body[k] ?? '').trim();
            if (k === 'karrio_api_key' && val.startsWith('••••')) continue;
            batch.push(
              env.BUY4ACHANGE_DB.prepare(
                'INSERT OR REPLACE INTO site_integrations (key, value) VALUES (?, ?)'
              ).bind(k, val)
            );
          }
          if (batch.length > 0) await env.BUY4ACHANGE_DB.batch(batch);
          return json({ success: true });
        }

        // Admin Cookie-Free Analytics Summary
        if (pathname === '/api/admin/analytics' && request.method === 'GET') {
          try {
            await env.BUY4ACHANGE_DB.prepare(
              `CREATE TABLE IF NOT EXISTS analytics_events (
                id TEXT PRIMARY KEY, event_type TEXT NOT NULL, target_id TEXT DEFAULT '',
                lang TEXT DEFAULT 'en', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
              )`
            ).run();
            const tot: any = await env.BUY4ACHANGE_DB.prepare('SELECT COUNT(*) as c FROM analytics_events').first();
            const pv: any = await env.BUY4ACHANGE_DB.prepare("SELECT COUNT(*) as c FROM analytics_events WHERE event_type = 'page_view'").first();
            const mr: any = await env.BUY4ACHANGE_DB.prepare("SELECT COUNT(*) as c FROM analytics_events WHERE event_type = 'mission_read'").first();
            const prv: any = await env.BUY4ACHANGE_DB.prepare("SELECT COUNT(*) as c FROM analytics_events WHERE event_type = 'product_view'").first();
            const pd: any = await env.BUY4ACHANGE_DB.prepare("SELECT COUNT(*) as c FROM analytics_events WHERE event_type = 'pdf_download'").first();
            const { results: topMissions } = await env.BUY4ACHANGE_DB.prepare(
              `SELECT target_id, COUNT(*) as count FROM analytics_events
               WHERE event_type = 'mission_read' AND target_id != ''
               GROUP BY target_id ORDER BY count DESC LIMIT 8`
            ).all();
            return json({
              totalEvents: tot?.c || 0,
              pageViews: pv?.c || 0,
              missionReads: mr?.c || 0,
              productViews: prv?.c || 0,
              pdfDownloads: pd?.c || 0,
              topMissions: topMissions || [],
              recentEmails: [],
            });
          } catch {
            return json({
              totalEvents: 0,
              pageViews: 0,
              missionReads: 0,
              productViews: 0,
              pdfDownloads: 0,
              topMissions: [],
              recentEmails: [],
            });
          }
        }

        // Admin Sellers Approval & Per-Product Dual-Certificate Audit
        if (pathname === '/api/admin/sellers' && request.method === 'GET') {
          await ensureMarketplaceSchema();
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT s.id, s.store_name, s.owner_name, s.email, s.phone, s.business_type, s.registration_no,
                    s.city, s.state, s.pincode, s.upi_payout_id, s.bank_details, s.story, s.status,
                    s.admin_notes, s.created_at,
                    (SELECT COUNT(*) FROM products p WHERE p.seller_id = s.id) as product_count,
                    (SELECT COUNT(*) FROM products p WHERE p.seller_id = s.id AND p.approval_status = 'pending_approval') as pending_product_count
             FROM sellers s
             ORDER BY CASE WHEN s.status = 'pending_approval' THEN 0 ELSE 1 END, s.created_at DESC`
          ).all();
          return json(results || []);
        }

        const sellerStatusMatch = pathname.match(/^\/api\/admin\/sellers\/([^/]+)\/status$/);
        if (sellerStatusMatch && request.method === 'PATCH') {
          await ensureMarketplaceSchema();
          const sid = decodeURIComponent(sellerStatusMatch[1]);
          const b: any = await request.json().catch(() => ({}));
          if (!['approved', 'rejected', 'suspended', 'pending_approval'].includes(b.status)) {
            return json({ error: 'Invalid seller status' }, 400);
          }
          await env.BUY4ACHANGE_DB.prepare('UPDATE sellers SET status = ?, admin_notes = ? WHERE id = ?')
            .bind(b.status, String(b.adminNotes || '').trim(), sid)
            .run();
          const updated = await env.BUY4ACHANGE_DB.prepare(
            'SELECT id, store_name, owner_name, email, phone, business_type, registration_no, city, state, pincode, upi_payout_id, bank_details, story, status, admin_notes, created_at FROM sellers WHERE id = ?'
          ).bind(sid).first();
          return json({ success: true, seller: updated });
        }

        const prodApproveMatch = pathname.match(/^\/api\/admin\/products\/([^/]+)\/approval$/);
        if (prodApproveMatch && request.method === 'PATCH') {
          await ensureMarketplaceSchema();
          const pid = decodeURIComponent(prodApproveMatch[1]);
          const b: any = await request.json().catch(() => ({}));
          if (!['approved', 'rejected', 'pending_approval'].includes(b.approvalStatus)) {
            return json({ error: 'Invalid approvalStatus' }, 400);
          }
          await env.BUY4ACHANGE_DB.prepare('UPDATE products SET approval_status = ?, approval_notes = ? WHERE id = ?')
            .bind(b.approvalStatus, String(b.approvalNotes || '').trim(), pid)
            .run();
          const updated = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM products WHERE id = ?').bind(pid).first();
          return json({ success: true, product: updated });
        }

        if (pathname === '/api/admin/exports/payouts.csv' && request.method === 'GET') {
          await ensureMarketplaceSchema();
          const { results } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT o.order_number, o.created_at, o.payment_status, o.order_status,
                    oi.product_name, oi.quantity, oi.total, oi.cause_contribution,
                    COALESCE(p.seller_name, 'UGT Direct') as seller_name,
                    COALESCE(c.title, 'Living India Mission') as cause_title
             FROM order_items oi INNER JOIN orders o ON o.id = oi.order_id
             LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN causes c ON oi.cause_id = c.id
             ORDER BY o.created_at DESC`
          ).all();
          const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
          const lines = [
            'Order Number,Date,Payment Status,Order Status,Manufacturer / Seller,Product,Qty,Gross INR,Mission Title,Mission Share INR,Platform Ops (5%) INR,Manufacturer Payout INR',
          ];
          for (const r of (results as any[]) || []) {
            const g = Number(r.total || 0), m = Number(r.cause_contribution || 0), ops = Math.round(g * 0.05 * 100) / 100;
            const net = Math.max(0, Math.round((g - m - ops) * 100) / 100);
            lines.push([esc(r.order_number), esc(r.created_at), esc(r.payment_status), esc(r.order_status), esc(r.seller_name), esc(r.product_name), r.quantity, g.toFixed(2), esc(r.cause_title), m.toFixed(2), ops.toFixed(2), net.toFixed(2)].join(','));
          }
          return new Response(lines.join('\n'), {
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="buy4achange-3way-payouts.csv"',
              ...CORS_HEADERS,
            },
          });
        }

        if (pathname === '/api/admin/exports/ondc-catalog.json' && request.method === 'GET') {
          await ensureMarketplaceSchema();
          const { results: prods } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT ${PUBLIC_PRODUCT_COLS} FROM products p LEFT JOIN causes c ON p.cause_id = c.id WHERE COALESCE(p.approval_status, 'approved') = 'approved'`
          ).all();
          return json({
            context: { domain: 'ONDC:RET10', country: 'IND', action: 'on_search', core_version: '1.2.0', timestamp: new Date().toISOString() },
            message: {
              catalog: {
                'bpp/descriptor': { name: 'Buy4AChange — Universal Guard Trust & UGT India' },
                'bpp/providers': [{ id: 'ugt-india-verified', items: prods || [] }],
              },
            },
          });
        }

        // Stage 2 Admin National Programs Console
        if (pathname === '/api/admin/national-programs' && request.method === 'GET') {
          await ensureMarketplaceSchema();
          const { results: bulkInquiries } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT b.*, c.title as cause_title FROM bulk_inquiries b LEFT JOIN causes c ON b.cause_id = c.id ORDER BY b.created_at DESC'
          ).all();
          const { results: subscriptions } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT s.*, c.title as cause_title FROM subscriptions s LEFT JOIN causes c ON s.cause_id = c.id ORDER BY s.created_at DESC'
          ).all();
          const { results: fieldAudits } = await env.BUY4ACHANGE_DB.prepare(
            'SELECT * FROM field_audits ORDER BY created_at DESC'
          ).all();
          return json({
            bulkInquiries: bulkInquiries || [],
            subscriptions: subscriptions || [],
            fieldAudits: fieldAudits || [],
          });
        }

        const bulkPatch = pathname.match(/^\/api\/admin\/bulk-inquiries\/([^/]+)$/);
        if (bulkPatch && request.method === 'PATCH') {
          const b: any = await request.json().catch(() => ({}));
          await env.BUY4ACHANGE_DB.prepare('UPDATE bulk_inquiries SET status = ? WHERE id = ?')
            .bind(b.status || 'quoted', decodeURIComponent(bulkPatch[1]))
            .run();
          return json({ success: true });
        }

        const subPatch = pathname.match(/^\/api\/admin\/subscriptions\/([^/]+)$/);
        if (subPatch && request.method === 'PATCH') {
          const b: any = await request.json().catch(() => ({}));
          await env.BUY4ACHANGE_DB.prepare('UPDATE subscriptions SET status = ? WHERE id = ?')
            .bind(b.status || 'active', decodeURIComponent(subPatch[1]))
            .run();
          return json({ success: true });
        }

        const audPatch = pathname.match(/^\/api\/admin\/field-audits\/([^/]+)$/);
        if (audPatch && request.method === 'PATCH') {
          const b: any = await request.json().catch(() => ({}));
          await env.BUY4ACHANGE_DB.prepare('UPDATE field_audits SET verification_status = ? WHERE id = ?')
            .bind(b.verificationStatus || 'verified', decodeURIComponent(audPatch[1]))
            .run();
          return json({ success: true });
        }

        // Admin Referrals & Payouts
        if (pathname === '/api/admin/referrals' && request.method === 'GET') {
          await ensureMarketplaceSchema();
          const config = await getRefCfgEdge();
          const { results: topReferrers } = await env.BUY4ACHANGE_DB.prepare(
            `SELECT u.id, u.name, u.email, u.referral_code, u.upi_payout_id, COUNT(re.id) as referrals_count,
                    COALESCE(SUM(CASE WHEN re.status != 'cancelled' THEN re.commission_amount ELSE 0 END), 0) as total_earned
             FROM users u LEFT JOIN referral_earnings re ON re.referrer_user_id = u.id
             GROUP BY u.id ORDER BY total_earned DESC LIMIT 50`
          ).all();
          const { results: payouts } = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM referral_payouts ORDER BY created_at DESC').all();
          const { results: recentEarnings } = await env.BUY4ACHANGE_DB.prepare('SELECT * FROM referral_earnings ORDER BY created_at DESC LIMIT 40').all();
          const uCount: any = await env.BUY4ACHANGE_DB.prepare('SELECT COUNT(*) as c FROM users').first();
          return json({ config, totalUsers: uCount?.c || 0, topReferrers: topReferrers || [], payouts: payouts || [], recentEarnings: recentEarnings || [] });
        }

        if (pathname === '/api/admin/referrals/config' && request.method === 'PUT') {
          const b: any = await request.json().catch(() => ({}));
          const pct = Math.min(25, Math.max(0, Number(b.commissionPct) || 5));
          const minP = Math.max(10, Number(b.minPayout) || 100);
          await env.BUY4ACHANGE_DB.batch([
            env.BUY4ACHANGE_DB.prepare("INSERT OR REPLACE INTO site_integrations (key, value) VALUES ('referral_commission_pct', ?)").bind(String(pct)),
            env.BUY4ACHANGE_DB.prepare("INSERT OR REPLACE INTO site_integrations (key, value) VALUES ('referral_min_payout', ?)").bind(String(minP)),
          ]);
          return json({ success: true, config: { commissionPct: pct, minPayout: minP } });
        }

        const refPayPatch = pathname.match(/^\/api\/admin\/referrals\/payouts\/([^/]+)$/);
        if (refPayPatch && request.method === 'PATCH') {
          const b: any = await request.json().catch(() => ({}));
          await env.BUY4ACHANGE_DB.prepare('UPDATE referral_payouts SET status = ?, payout_utr = ? WHERE id = ?')
            .bind(b.status || 'paid', String(b.payoutUtr || '').trim(), decodeURIComponent(refPayPatch[1]))
            .run();
          return json({ success: true });
        }
      }

      return json({ error: 'Endpoint not found' }, 404);
    } catch (err: any) {
      return json({ error: err?.message || 'Internal Server Error' }, 500);
    }
  },
};
