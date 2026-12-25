// Ken's digital business card (bandrigs.com/ken/).
// Links: /ken/?src=nfc (NFC card tap), /ken/?src=qr (printed QR), add &e=<event> per show, e.g. /ken/?src=qr&e=namm-2027.
// The form posts to Zoho CRM Leads web form "Business card" (tag Business Card, notifies Ken).
(() => {
  const q = new URLSearchParams(location.search);
  const clean = v => String(v || '').replace(/[^\w\s.-]/g, '').trim().slice(0, 60);
  let ctx = {};
  try { ctx = JSON.parse(sessionStorage.getItem('br_card') || '{}'); } catch {}
  if (q.get('e')) ctx.e = clean(q.get('e'));
  if (q.get('src')) ctx.src = clean(q.get('src')).toLowerCase();
  if (!ctx.src) ctx.src = 'link';
  try { sessionStorage.setItem('br_card', JSON.stringify(ctx)); } catch {}
  const eventName = ctx.e ? ctx.e.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '';
  const lab = document.querySelector('[data-event-label]');
  if (eventName && lab) { lab.textContent = eventName; lab.hidden = false; }

  const track = (name, extra = {}) => { const p = { card_source: ctx.src, card_event: ctx.e || 'none', ...extra };
    try { window.gtag && gtag('event', 'card_' + name, p); } catch {}
    try { window.fbq && name === 'lead' && fbq('track', 'Lead', { content_name: 'Business card' }); } catch {} };
  track('view');
  document.addEventListener('click', e => { const a = e.target.closest('[data-ev]'); if (a) track(a.dataset.ev); });

  const ZOHO = { url: 'https://crm.zoho.com/crm/WebToLeadForm', actionType: 'TGVhZHM=',
    xnQsjsdp: 'a5bd2e3992e8d072b8e4a99bc29c188c70dfded55023024e4b3c70308cc5d43f',
    xmIwtLD: '341a1081b8b115a138750e6ed601d75d2d209d6e9e2979733f9afa106ce93c7d2848dbc0f0120057c41b79b016c94f17' };
  const usPhone = v => { let n = String(v).replace(/\D/g, ''); if (n.length === 11 && n[0] === '1') n = n.slice(1); return n.length === 10 ? `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}` : String(v).trim(); };
  const properName = v => { const t = String(v).trim().replace(/\s+/g, ' '); const mixed = t !== t.toLowerCase() && t !== t.toUpperCase(); return t.replace(/[^\s\-']+/g, w => w[0].toUpperCase() + (mixed ? w.slice(1) : w.slice(1).toLowerCase())); };

  const form = document.querySelector('#card-form');
  if (!form) return;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    const err = document.querySelector('#card-error');
    form.querySelectorAll('[aria-invalid]').forEach(x => x.removeAttribute('aria-invalid'));
    const bad = !d.first.trim() ? 'first' : !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email.trim()) ? 'email' : '';
    if (bad) { err.textContent = bad === 'first' ? 'Please add your first name.' : 'Please add a valid email so I can follow up.'; err.hidden = false; form.elements[bad].setAttribute('aria-invalid', 'true'); form.elements[bad].focus(); return; }
    err.hidden = true;
    const first = properName(d.first), last = d.last.trim() ? properName(d.last) : '-';
    const how = { nfc: 'tapped the NFC card', qr: 'scanned the QR code', link: 'opened the card link' }[ctx.src] || ctx.src;
    const desc = ['Met Ken in person: ' + how + (eventName ? ' at ' + eventName : ''),
      'SMS consent: ' + (String(d.phone || '').replace(/\D/g, '').length >= 10 ? 'Yes, agreed by sending ' + new Date().toISOString() : 'No'), 'Page: ' + location.href].join('\n');
    const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const fd = new FormData();
      [['xnQsjsdp', ZOHO.xnQsjsdp], ['zc_gad', ''], ['xmIwtLD', ZOHO.xmIwtLD], ['actionType', ZOHO.actionType], ['returnURL', 'null'], ['aG9uZXlwb3Q', ''],
        ['Company', (d.band.trim() || (first + ' ' + (last === '-' ? '' : last)).trim()).slice(0, 200)], ['First Name', first.slice(0, 40)], ['Last Name', last.slice(0, 80)],
        ['Email', d.email.trim().slice(0, 100)], ['Phone', usPhone(d.phone || '').slice(0, 30)],
        ['Lead Source', eventName ? 'Trade Show' : '-None-'], ['Description', desc]].forEach(([k, v]) => fd.append(k, v));
      const res = await fetch(ZOHO.url, { method: 'POST', body: fd, cache: 'no-cache' });
      const out = (res.headers.get('Content-Type') || '').includes('application/json') ? await res.json() : null;
      if (!res.ok || (out && out.actionsubmit === 'error_msg')) throw new Error('zoho');
      track('lead');
      document.querySelector('[data-form-wrap]').hidden = true;
      document.querySelector('[data-done-title]').textContent = `Thanks, ${first.split(' ')[0]}. Talk soon.`;
      document.querySelector('[data-done]').hidden = false;
    } catch {
      err.innerHTML = 'That didn’t go through. Text me at <a href="sms:+18582323544">(858) 232-3544</a> instead.'; err.hidden = false;
      btn.disabled = false; btn.textContent = 'Send to Ken';
    }
  });
})();
