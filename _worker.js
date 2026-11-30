// Cloudflare Pages advanced-mode worker for bandrigs.com.
// Serves the static site as usual and adds the payment endpoints for /payment/ (Zoho Payments):
//   POST /api/pay/start    creates a Zoho Payments session for the amount and invoice the customer typed
//   POST /api/pay/confirm  checks the payment Zoho reports back and returns its status
//   GET  /api/zpay/connect + /api/zpay/oauth   one-time setup to get the OAuth refresh token (only while ZPAY_SETUP = 1)
// Settings live in Cloudflare (Settings > Variables and Secrets), never in this repo:
//   ZPAY_CLIENT_ID, ZPAY_CLIENT_SECRET, ZPAY_REFRESH_TOKEN (secrets, from the Zoho API console)
//   ZPAY_API_KEY (the widget key from Zoho Payments > Developer Space), ZPAY_SIGNING_KEY (secret, optional)
//   ZPAY_ACCOUNT_ID (defaults to the BandRigs account below)
// Card and bank details are typed into Zoho's own secure window and never reach this worker.
const ALLOWED = /^https:\/\/(bandrigs\.com|www\.bandrigs\.com|([a-z0-9-]+\.)?bandrigs\.pages\.dev)$/;
const DEFAULT_ACCOUNT = '948492674';
const ZPAY = 'https://payments.zoho.com/api/v1';
const ACCOUNTS = 'https://accounts.zoho.com';
const SCOPES = 'ZohoPay.payments.CREATE,ZohoPay.payments.READ';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const account = env => String(env.ZPAY_ACCOUNT_ID || DEFAULT_ACCOUNT).trim();
const ready = env => env.ZPAY_CLIENT_ID && env.ZPAY_CLIENT_SECRET && env.ZPAY_REFRESH_TOKEN && env.ZPAY_API_KEY;

// Access tokens last an hour. Zoho limits how often a refresh token may be used, so keep one per isolate.
let cached = { token: '', exp: 0 };
async function accessToken(env, force = false) {
  if (!force && cached.token && Date.now() < cached.exp) return cached.token;
  const body = new URLSearchParams({ refresh_token: env.ZPAY_REFRESH_TOKEN.trim(), client_id: env.ZPAY_CLIENT_ID.trim(), client_secret: env.ZPAY_CLIENT_SECRET.trim(), grant_type: 'refresh_token' });
  const r = await fetch(`${ACCOUNTS}/oauth/v2/token`, { method: 'POST', body });
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Error('zoho token refresh failed: ' + r.status + ' ' + JSON.stringify(d).slice(0, 200));
  cached = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 120000 };
  return cached.token;
}

// Calls the Zoho Payments API, refreshing the token once if Zoho says it has expired.
async function zpay(env, method, path, body) {
  const sep = path.includes('?') ? '&' : '?';
  const go = async force => {
    const r = await fetch(`${ZPAY}${path}${sep}account_id=${encodeURIComponent(account(env))}`, {
      method,
      headers: { authorization: 'Zoho-oauthtoken ' + (await accessToken(env, force)), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
  };
  let res = await go(false);
  if (res.status === 401) res = await go(true);
  return res;
}

async function startPayment(request, env) {
  const origin = request.headers.get('origin') || '';
  if (!ALLOWED.test(origin)) return json({ error: 'Not allowed.' }, 403);
  if (!ready(env)) return json({ error: 'Online payment isn’t set up yet.' }, 503);
  let b;
  try { b = await request.json(); } catch { return json({ error: 'Bad request.' }, 400); }
  const name = clean(b.name, 80), email = clean(b.email, 120), phone = clean(b.phone, 20), invoice = clean(b.invoice, 40);
  const amount = Math.round(Number(String(b.amount ?? '').replace(/[$,\s]/g, '')) * 100) / 100;
  if (!name || !invoice) return json({ error: 'Please fill in your name and invoice number.' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Please enter a valid email.' }, 400);
  if (!(amount >= 1 && amount <= 50000)) return json({ error: 'Please enter an amount between $1 and $50,000.' }, 400);

  const description = `BandRigs payment toward invoice ${invoice}`;
  const meta = [['name', name], ['email', email], ['phone', phone]].filter(([, v]) => v).map(([key, value]) => ({ key, value }));
  const res = await zpay(env, 'POST', '/paymentsessions', {
    amount, currency: 'USD', description, invoice_number: invoice, reference_number: invoice,
    expires_in: 900, max_retry_count: 3, meta_data: meta,
  });
  const s = res.data.payments_session;
  if (!res.ok || !s || !s.payments_session_id) {
    console.log('zoho session failed', res.status, JSON.stringify(res.data).slice(0, 300));
    return json({ error: 'We couldn’t start the payment. Please try again, or call us.' }, 502);
  }
  // The API key is the widget's public key (it only opens Zoho's window); the OAuth secrets stay here.
  return json({ session: s.payments_session_id, account: account(env), key: String(env.ZPAY_API_KEY).trim(), amount: amount.toFixed(2), description });
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
}

async function confirmPayment(request, env) {
  const origin = request.headers.get('origin') || '';
  if (!ALLOWED.test(origin)) return json({ error: 'Not allowed.' }, 403);
  if (!ready(env)) return json({ error: 'Not set up.' }, 503);
  let b;
  try { b = await request.json(); } catch { return json({ error: 'Bad request.' }, 400); }
  const paymentId = clean(b.payment_id, 40).replace(/\D/g, ''), sessionId = clean(b.session, 40).replace(/\D/g, '');
  if (!sessionId) return json({ error: 'Bad request.' }, 400);
  if (paymentId && env.ZPAY_SIGNING_KEY && b.signature) {
    const want = await hmac(String(env.ZPAY_SIGNING_KEY).trim(), `${paymentId}|${sessionId}`);
    if (want !== String(b.signature).toLowerCase()) console.log('zoho signature mismatch', paymentId, sessionId);
  }
  // Ask Zoho directly rather than trusting the browser. ACH payments can still be in progress with no payment id yet.
  let p = null;
  if (paymentId) {
    const r = await zpay(env, 'GET', `/payments/${paymentId}`);
    p = r.data.payment || null;
  }
  if (!p) {
    const r = await zpay(env, 'GET', `/paymentsessions/${sessionId}`);
    const s = r.data.payments_session;
    if (!s) return json({ status: 'unknown' });
    const last = (s.payments || []).slice(-1)[0] || {};
    return json({ status: last.status || s.status || 'unknown', amount: s.amount, reference: last.payment_id || '' });
  }
  if (p.payments_session_id && String(p.payments_session_id) !== sessionId) return json({ status: 'unknown' });
  return json({ status: p.status, amount: p.amount, reference: p.payment_id, method: (p.payment_method && p.payment_method.type) || '' });
}

// One-time setup: Ken opens /api/zpay/connect, signs in to Zoho and approves, and this page shows the
// refresh token to paste into Cloudflare as ZPAY_REFRESH_TOKEN. Only works while ZPAY_SETUP is "1".
const page = (title, body) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><body style="font:16px/1.5 system-ui;max-width:640px;margin:40px auto;padding:0 16px">${body}</body>`, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });

function connect(request, env) {
  const url = new URL(request.url);
  const state = crypto.randomUUID();
  const auth = new URL(`${ACCOUNTS}/oauth/v2/org/auth`);
  auth.search = new URLSearchParams({ scope: SCOPES, client_id: env.ZPAY_CLIENT_ID.trim(), soid: 'zohopay.' + account(env), response_type: 'code', redirect_uri: `${url.origin}/api/zpay/oauth`, access_type: 'offline', prompt: 'consent', state }).toString();
  return new Response(null, { status: 302, headers: { location: auth.toString(), 'set-cookie': `zpay_state=${state}; Path=/api/zpay; HttpOnly; Secure; SameSite=Lax; Max-Age=3600`, 'cache-control': 'no-store' } });
}

async function oauthCallback(request, env) {
  const url = new URL(request.url);
  const cookie = (request.headers.get('cookie') || '').match(/(?:^|;\s*)zpay_state=([\w-]+)/);
  if (!cookie || cookie[1] !== url.searchParams.get('state')) return page('Setup', '<p>This link has expired. Open /api/zpay/connect again.</p>');
  const code = url.searchParams.get('code');
  if (!code) return page('Setup', `<p>Zoho didn’t send a code (${clean(url.searchParams.get('error'), 80)}).</p>`);
  const body = new URLSearchParams({ code, client_id: env.ZPAY_CLIENT_ID.trim(), client_secret: env.ZPAY_CLIENT_SECRET.trim(), redirect_uri: `${url.origin}/api/zpay/oauth`, grant_type: 'authorization_code' });
  const r = await fetch(`${ACCOUNTS}/oauth/v2/token`, { method: 'POST', body });
  const d = await r.json().catch(() => ({}));
  if (!d.refresh_token) return page('Setup', `<p>Zoho didn’t return a refresh token: ${clean(JSON.stringify(d), 200)}</p>`);
  return page('Zoho Payments connected', `<h1>Connected</h1><p>Copy this refresh token into Cloudflare as a <b>secret</b> named <code>ZPAY_REFRESH_TOKEN</code>, for both Production and Preview. Then delete <code>ZPAY_SETUP</code> and close this tab. It is shown only once.</p><textarea readonly rows="3" style="width:100%;font:14px monospace" onclick="this.select()">${clean(d.refresh_token, 200)}</textarea>`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/pay/start' || p === '/api/pay/confirm') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
        return await (p === '/api/pay/start' ? startPayment : confirmPayment)(request, env);
      }
      if (p === '/api/zpay/connect' || p === '/api/zpay/oauth') {
        if (env.ZPAY_SETUP !== '1' || !env.ZPAY_CLIENT_ID || !env.ZPAY_CLIENT_SECRET) return new Response('Not found', { status: 404 });
        return p === '/api/zpay/connect' ? connect(request, env) : await oauthCallback(request, env);
      }
    } catch (e) {
      console.log('api error', p, String(e));
      return json({ error: 'Something went wrong. Please call us.' }, 500);
    }
    return env.ASSETS.fetch(request);
  },
};
