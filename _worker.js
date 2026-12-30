// Cloudflare Pages advanced-mode worker for bandrigs.com.
// Serves the static site as usual and adds one endpoint: POST /api/pay/start, which starts a
// HelcimPay.js checkout session with the HELCIM_API_TOKEN secret (set in Cloudflare, never in this repo).
// Card and bank details are entered in Helcim's own secure window and never reach this worker.
const ALLOWED = /^https:\/\/(bandrigs\.com|www\.bandrigs\.com|([a-z0-9-]+\.)?bandrigs\.pages\.dev)$/;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

async function startCheckout(request, env) {
  const origin = request.headers.get('origin') || '';
  if (!ALLOWED.test(origin)) return json({ error: 'Not allowed.' }, 403);
  if (!env.HELCIM_API_TOKEN) return json({ error: 'Online payment isn’t set up yet.' }, 503);
  let b;
  try { b = await request.json(); } catch { return json({ error: 'Bad request.' }, 400); }
  const name = clean(b.name, 80), email = clean(b.email, 120), phone = clean(b.phone, 20), invoice = clean(b.invoice, 40);
  const amount = Math.round(Number(String(b.amount ?? '').replace(/[$,\s]/g, '')) * 100) / 100;
  if (!name || !invoice) return json({ error: 'Please fill in your name and invoice number.' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Please enter a valid email.' }, 400);
  if (!(amount >= 1 && amount <= 50000)) return json({ error: 'Please enter an amount between $1 and $50,000.' }, 400);

  const billing = { name, email };
  if (phone) billing.phone = phone;
  const payload = {
    paymentType: 'purchase', amount, currency: 'USD',
    paymentMethod: 'cc-ach', hasConvenienceFee: 0,
    confirmationScreen: false,
    customStyling: { appearance: 'dark', brandColor: '8EC5FF', cornerRadius: 'rectangular', ctaButtonText: 'pay' },
    customerRequest: { contactName: name, ...(phone ? { cellPhone: phone } : {}), billingAddress: billing },
    invoiceRequest: { notes: `Website payment toward BandRigs invoice ${invoice}`, lineItems: [{ description: `Payment toward invoice ${invoice}`, quantity: 1, price: amount, total: amount }] },
  };
  const token = String(env.HELCIM_API_TOKEN).trim();
  const init = body => fetch('https://api.helcim.com/v2/helcim-pay/initialize', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'api-token': token },
    body: JSON.stringify(body),
  }).then(async r => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }));
  // Full request first (customer + invoice record). If Helcim rejects the extras, fall back to a plain
  // checkout so the customer can still pay.
  let res = await init(payload);
  const firstErr = res.ok && res.data.checkoutToken ? null : res;
  if (firstErr) {
    const { customerRequest, invoiceRequest, ...plain } = payload;
    res = await init(plain);
  }
  if (!res.ok || !res.data.checkoutToken) {
    const detail = [firstErr, res].filter(Boolean).map(r => r.status + ' ' + JSON.stringify(r.data.errors || r.data).slice(0, 300)).join(' | ');
    console.log('helcim initialize failed', res.status, detail);
    return json({ error: 'We couldn’t start the payment. Please try again, or call us.', status: res.status, detail }, 502);
  }
  const data = res.data;
  if (firstErr) console.log('helcim full payload rejected, used plain checkout', firstErr.status, JSON.stringify(firstErr.data).slice(0, 300));
  // secretToken stays here; the browser only needs the checkoutToken to open Helcim's window.
  return json({ checkoutToken: data.checkoutToken });
}

// Instant rig builder conversion (Ken, Dec 29 2026).
// Zoho CRM calls POST /api/zoho/rig-case (workflow "Convert rig builder case instantly", Cases on create, Tag = Rig Builder)
// with header X-Hook-Key = RIG_HOOK_KEY and form/JSON field case_id. Strangers can't use it: without the key it does nothing,
// and it only ever reads the case id it's given from Zoho itself.
// Same rules as the hourly run (sales/lead_helpers.py section RB + cleanup/crm_sync.py convert_lead):
//  - lead with the case email -> convert INTO the contact the form made (and its account), Deal stage "Rig Builder";
//    if that contact already has an open Deal, convert into the contact only and reuse that Deal (moves forward from
//    Converted Lead only).
//  - no lead -> the contact's open Deal (forward from Converted Lead only), or a new Account (band) + Deal in Rig Builder.
//  - rig note + case link + Highest "price the rig" task on the Deal; the case gets Deal_Name, which tells the hourly
//    run the case is done. Test emails are skipped. If anything fails, nothing is half-claimed: the hourly run retries.
const API = 'https://www.zohoapis.com';
const KEN = '7704797000000634001';
const CASE_URL = 'https://crm.zoho.com/crm/org947519096/tab/Cases/';
const DEAL_URL = 'https://crm.zoho.com/crm/org947519096/tab/Potentials/';
const SKIP_EM = new Set(['ken@mochalite.com', 'ken@myenchantedranch.com', 'sales@bandrigs.com']);
const json2 = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function zohoToken(env) {
  // Cache the access token (~1 hour) so bursts don't hit Zoho's refresh limit.
  const cache = caches.default, key = new Request('https://bandrigs.com/__zoho_token_cache');
  const hit = await cache.match(key);
  if (hit) return hit.text();
  const r = await fetch('https://accounts.zoho.com/oauth/v2/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: env.ZOHO_CLIENT_ID, client_secret: env.ZOHO_CLIENT_SECRET, refresh_token: env.ZOHO_REFRESH_TOKEN }),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Error('zoho token: ' + (d.error || r.status));
  await cache.put(key, new Response(d.access_token, { headers: { 'cache-control': 'max-age=3000' } }));
  return d.access_token;
}

function today(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d); // YYYY-MM-DD
}

async function convertCase(caseId, env) {
  const tok = await zohoToken(env);
  const api = async (method, path, body) => {
    const r = await fetch(API + path, { method, headers: { Authorization: 'Zoho-oauthtoken ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text();
    return t ? JSON.parse(t) : {};
  };
  const coql = async q => (await api('POST', '/crm/v6/coql', { select_query: q })).data || [];
  const first = r => (r.data || [])[0] || {};

  const c = first(await api('GET', `/crm/v6/Cases/${caseId}?fields=Subject,Email,Related_To,Deal_Name,Description,Tag,Created_Time`));
  if (!c.id) return { skip: 'case not found' };
  if (!(c.Tag || []).some(t => t.name === 'Rig Builder')) return { skip: 'not rig builder' };
  if (c.Deal_Name) return { skip: 'already on a deal' };
  const em = String(c.Email || '').trim().toLowerCase().replace(/'/g, '');
  if (!em || SKIP_EM.has(em)) return { skip: 'test or no email' };

  const summary = String(c.Description || '').split('Rig data (for Claude)')[0].trim().slice(0, 3000);
  const band = summary.startsWith('THE MONITOR RIG:') ? summary.split('\n')[0].split(':').slice(1).join(':').trim().slice(0, 100) : '';
  const link = CASE_URL + c.id;
  const noteTxt = `${c.Subject} sent in ${String(c.Created_Time || '').slice(0, 16).replace('T', ' ')}.\nCase: ${link}\n\n${summary}`;
  const conId = (c.Related_To || {}).id;
  let con = null;
  if (conId) con = first(await api('GET', `/crm/v6/Contacts/${conId}?fields=Full_Name,First_Name,Last_Name,Account_Name`));
  const openDeal = async () => {
    if (!conId) return null;
    const ds = (await api('GET', `/crm/v6/Contacts/${conId}/Deals?fields=Deal_Name,Stage`)).data || [];
    return ds.find(d => !String(d.Stage).startsWith('Closed')) || null;
  };

  const lead = (await coql(`select id, First_Name, Last_Name, Full_Name, Product, Lead_Status from Leads where Email = '${em}' order by Created_Time desc limit 1`))[0];
  let deal = await openDeal(), made = false, nm = '';
  if (lead) {
    nm = `${lead.First_Name || ''} ${lead.Last_Name || ''}`.trim();
    const row = { overwrite: true, notify_lead_owner: false, notify_new_entity_owner: false };
    if (conId) row.Contacts = { id: conId };
    if (con && con.Account_Name && con.Account_Name.id) row.Accounts = { id: con.Account_Name.id };
    if (!deal) {
      row.Deals = { Deal_Name: `${lead.Full_Name || nm || em} - ${lead.Product || 'BandRig'}`, Closing_Date: today(), Stage: 'Rig Builder', Pipeline: 'Standard' };
      row.move_attachments_to = { api_name: 'Deals' };
    }
    const res = first(await api('POST', `/crm/v6/Leads/${lead.id}/actions/convert`, { data: [row] }));
    if (res.status !== 'success') return { error: 'convert failed', detail: JSON.stringify(res).slice(0, 300) };
    if (!deal) { deal = { id: res.details.Deals.id, Deal_Name: row.Deals.Deal_Name, Stage: 'Rig Builder' }; made = true; }
    // The form's contact may hold only a first name, and the account may take it: use the lead's name and the band.
    const dd = first(await api('GET', `/crm/v6/Deals/${deal.id}?fields=Account_Name,Contact_Name`));
    const ac = dd.Account_Name || {}, cn = dd.Contact_Name || {};
    if (cn.id && lead.Last_Name && String(cn.name || '').trim() !== nm)
      await api('PUT', '/crm/v6/Contacts', { trigger: [], data: [{ id: cn.id, First_Name: lead.First_Name, Last_Name: lead.Last_Name }] });
    if (band && ac.id && ['', String(lead.First_Name || '').toLowerCase(), nm.toLowerCase(), em].includes(String(ac.name || '').trim().toLowerCase()))
      await api('PUT', '/crm/v6/Accounts', { trigger: [], data: [{ id: ac.id, Account_Name: band }] });
  } else if (!deal && conId) {
    let acc = con && con.Account_Name && con.Account_Name.id;
    if (!acc) {
      acc = (first(await api('POST', '/crm/v6/Accounts', { trigger: [], data: [{ Account_Name: band || (con && con.Full_Name) || em, Owner: { id: KEN } }] })).details || {}).id;
      if (acc) await api('PUT', '/crm/v6/Contacts', { trigger: [], data: [{ id: conId, Account_Name: { id: acc } }] });
    }
    deal = await openDeal(); // re-check right before creating (another run may have just made one)
    if (!deal) {
      const dn = `${(con && con.Full_Name) || em} - BandRig`;
      const id = (first(await api('POST', '/crm/v6/Deals', { data: [{ Deal_Name: dn, Stage: 'Rig Builder', Pipeline: 'Standard', Closing_Date: today(30), Contact_Name: { id: conId }, Owner: { id: KEN }, ...(acc ? { Account_Name: { id: acc } } : {}) }] })).details || {}).id;
      if (id) { deal = { id, Deal_Name: dn, Stage: 'Rig Builder' }; made = true; }
    }
  }
  if (!deal) return { error: 'no lead, contact or deal' };
  if (deal.Stage === 'Converted Lead') await api('PUT', '/crm/v6/Deals', { data: [{ id: deal.id, Stage: 'Rig Builder' }] });
  await api('PUT', '/crm/v6/Cases', { trigger: [], data: [{ id: c.id, Deal_Name: { id: deal.id } }] });
  const notes = (await api('GET', `/crm/v6/Deals/${deal.id}/Notes?fields=Note_Title`)).data || [];
  if (!notes.some(n => n.Note_Title === 'Rig builder sent in'))
    await api('POST', '/crm/v6/Notes', { data: [{ Parent_Id: { module: { api_name: 'Deals' }, id: deal.id }, Note_Title: 'Rig builder sent in', Note_Content: noteTxt }] });
  await api('POST', '/crm/v6/Notes', { data: [{ Parent_Id: { module: { api_name: 'Cases' }, id: c.id }, Note_Title: 'Linked deal', Note_Content: `Deal: ${DEAL_URL}${deal.id} (converted instantly)` }] });
  await api('POST', '/crm/v6/Tasks', { trigger: [], data: [{ Subject: `Rig builder in from ${nm || (con && con.Full_Name) || em}: price the rig`, Description: `Case: ${link}`, Due_Date: today(), Priority: 'Highest', Status: 'Not Started', Owner: { id: KEN }, What_Id: { id: deal.id }, $se_module: 'Deals', ...(conId ? { Who_Id: { id: conId } } : {}) }] });
  return { ok: true, deal: deal.id, made, lead: lead ? lead.id : null };
}

// Zoho doesn't always label its webhook body: accept JSON, a form, or the query string, whatever the content-type says.
async function readId(request, name) {
  const fromQuery = new URL(request.url).searchParams.get(name);
  if (fromQuery) return String(fromQuery).trim();
  const raw = await request.text().catch(() => '');
  try { const j = JSON.parse(raw); if (j && j[name] != null) return String(j[name]).trim(); } catch { /* not JSON */ }
  const f = new URLSearchParams(raw).get(name);
  if (f) return String(f).trim();
  console.log('readId: no ' + name + ' in body', (request.headers.get('content-type') || '') + ' ' + raw.slice(0, 200));
  return '';
}

async function rigCaseHook(request, env, ctx) {
  if (request.method !== 'POST') return json2({ error: 'Method not allowed.' }, 405);
  const key = request.headers.get('x-hook-key') || '';
  if (!env.RIG_HOOK_KEY || key.length < 20 || key !== env.RIG_HOOK_KEY) return json2({ error: 'Not allowed.' }, 403);
  const caseId = await readId(request, 'case_id');
  if (!/^\d{10,25}$/.test(caseId)) return json2({ error: 'Bad case id.' }, 400);
  const sync = new URL(request.url).searchParams.get('wait') === '1';
  const run = convertCase(caseId, env).then(r => { console.log('rig-case', caseId, JSON.stringify(r)); return r; }, e => { console.log('rig-case error', caseId, String(e)); return { error: String(e) }; });
  if (sync) return json2(await run);
  ctx.waitUntil(run); // answer Zoho right away, finish in the background
  return json2({ accepted: true });
}

// Quote marked Sent -> Deal stage Quoted (Ken, Dec 29 2026). Zoho Books workflow "Quote sent: move Deal to Quoted"
// (Quotes, when status becomes Sent) calls POST /api/zoho/quote-sent with header X-Hook-Key and estimate_id.
// Forward only: from Converted Lead, Rig Builder or Rig Plan Booked. The hourly crm_sync.py does the same as a backup.
const EARLY_STAGES = new Set(['Converted Lead', 'Rig Builder', 'Rig Plan Booked']);
async function quoteSent(estId, env) {
  const tok = await zohoToken(env);
  const h = { Authorization: 'Zoho-oauthtoken ' + tok, 'content-type': 'application/json' };
  const e = ((await (await fetch(`${API}/books/v3/estimates/${estId}?organization_id=948194936`, { headers: h })).json()).estimate) || {};
  if (!['sent', 'accepted', 'invoiced'].includes(e.status)) return { skip: 'status ' + e.status };
  if (!e.zcrm_potential_id) return { skip: 'no deal' };
  const d = (((await (await fetch(`${API}/crm/v6/Deals/${e.zcrm_potential_id}?fields=Stage`, { headers: h })).json()).data) || [])[0] || {};
  if (!EARLY_STAGES.has(d.Stage)) return { skip: 'deal stage ' + d.Stage };
  const r = await (await fetch(`${API}/crm/v6/Deals`, { method: 'PUT', headers: h, body: JSON.stringify({ data: [{ id: e.zcrm_potential_id, Stage: 'Quoted' }] }) })).json();
  return { ok: ((r.data || [])[0] || {}).status === 'success', deal: e.zcrm_potential_id, from: d.Stage };
}

async function quoteSentHook(request, env, ctx) {
  if (request.method !== 'POST') return json2({ error: 'Method not allowed.' }, 405);
  const key = request.headers.get('x-hook-key') || '';
  if (!env.RIG_HOOK_KEY || key.length < 20 || key !== env.RIG_HOOK_KEY) return json2({ error: 'Not allowed.' }, 403);
  const id = await readId(request, 'estimate_id');
  if (!/^\d{10,25}$/.test(id)) return json2({ error: 'Bad estimate id.' }, 400);
  const run = quoteSent(id, env).then(r => { console.log('quote-sent', id, JSON.stringify(r)); return r; }, e => { console.log('quote-sent error', id, String(e)); return { error: String(e) }; });
  ctx.waitUntil(run);
  return json2({ accepted: true });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/zoho/rig-case') return rigCaseHook(request, env, ctx);
    if (url.pathname === '/api/zoho/quote-sent') return quoteSentHook(request, env, ctx);
    if (url.pathname === '/api/pay/start') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      try { return await startCheckout(request, env); } catch (e) { console.log('pay start error', String(e)); return json({ error: 'Something went wrong. Please call us.' }, 500); }
    }
    if (url.pathname === '/assets/logo-wordmark.png') {
      // Brand logo for Zoho templates and emails: allow other sites to load it.
      const r = await env.ASSETS.fetch(request);
      const res = new Response(r.body, r);
      res.headers.set('access-control-allow-origin', '*');
      return res;
    }
    return env.ASSETS.fetch(request);
  },
};
