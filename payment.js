// /payment/ page: starts a Zoho Payments session (via /api/pay/start) and opens Zoho's secure checkout window over the page.
// Card and bank numbers are typed into Zoho's window only; nothing sensitive is handled or stored here.
(() => {
  const form = document.getElementById('pay-form');
  if (!form) return;
  const err = document.getElementById('pay-error');
  const btn = form.querySelector('button[type=submit]');
  const btnHTML = btn.innerHTML;
  const done = document.getElementById('pay-done');
  const fallback = form.dataset.fallback;
  const money = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let zp = null, zpKey = '';

  const showError = (msg, withLink) => {
    err.hidden = false;
    err.innerHTML = '';
    err.append(msg);
    if (withLink && fallback) {
      const a = document.createElement('a');
      a.href = fallback; a.rel = 'noopener'; a.textContent = 'Use our backup payment page instead';
      err.append(' ', a, '.');
    }
  };
  const busy = (on, label) => { btn.disabled = on; btn.innerHTML = on ? (label || 'Opening secure checkout…') : btnHTML; };
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async r => ({ ok: r.ok, d: await r.json().catch(() => ({})) }));

  const amountInput = form.elements.amount;
  amountInput.addEventListener('blur', () => {
    const n = Number(amountInput.value.replace(/[$,\s]/g, ''));
    if (n > 0) amountInput.value = n.toFixed(2);
  });

  const showDone = (line, rows) => {
    done.querySelector('[data-done-line]').textContent = line;
    const dl = done.querySelector('[data-done-specs]');
    dl.innerHTML = '';
    for (const [k, v] of rows.filter(r => r[1])) {
      const div = document.createElement('div'); const dt = document.createElement('dt'); const dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = v; div.append(dt, dd); dl.append(div);
    }
    form.hidden = true;
    done.hidden = false;
    done.focus();
  };

  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.hidden = true;
    const f = form.elements;
    for (const el of [f.name, f.email, f.invoice, f.amount]) el.removeAttribute('aria-invalid');
    const amount = Number(f.amount.value.replace(/[$,\s]/g, ''));
    const bad = [];
    if (!f.name.value.trim()) bad.push(f.name);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.value.trim())) bad.push(f.email);
    if (!f.invoice.value.trim()) bad.push(f.invoice);
    if (!(amount >= 1 && amount <= 50000)) bad.push(f.amount);
    if (bad.length) {
      bad.forEach(el => el.setAttribute('aria-invalid', 'true'));
      bad[0].focus();
      return showError(bad[0] === f.amount ? 'Please enter the amount from your invoice, between $1 and $50,000.' : 'Please fill in the fields marked *.');
    }
    if (typeof window.ZPayments !== 'function') return showError('The secure checkout didn’t load.', true);
    busy(true);
    let start;
    try {
      start = await post('/api/pay/start', { name: f.name.value, email: f.email.value, phone: f.phone.value, invoice: f.invoice.value, amount });
    } catch {
      busy(false);
      return showError('We couldn’t reach the payment service.', true);
    }
    const s = start.d;
    if (!start.ok || !s.session) { busy(false); return showError(s.error || 'We couldn’t start the payment.', true); }

    if (!zp || zpKey !== s.key) { zp = new window.ZPayments({ account_id: s.account, domain: 'US', otherOptions: { api_key: s.key } }); zpKey = s.key; }
    const invoice = f.invoice.value.trim();
    try {
      const phone = f.phone.value.trim();
      const result = await zp.requestPaymentMethod({
        amount: s.amount, transaction_type: 'payment', currency_code: 'USD', currency_symbol: '$',
        payments_session_id: s.session, business: 'BandRigs', description: s.description, invoice_number: invoice,
        address: { name: f.name.value.trim(), email: f.email.value.trim(), ...(phone ? { phone } : {}) },
      });
      busy(true, 'Confirming…');
      const c = await post('/api/pay/confirm', { session: s.session, payment_id: result && result.payment_id, signature: result && result.signature }).catch(() => ({ d: {} }));
      const st = c.d.status || '';
      const isBank = /ach/i.test(c.d.method || '') || /pending|progress|initiated/i.test(st);
      if (/failed|blocked/i.test(st)) {
        busy(false);
        return showError('The payment didn’t go through, and you weren’t charged. Please check the details and try again, or call us.');
      }
      showDone(isBank ? 'Your bank transfer is on its way. It takes about 3 to 5 business days to clear.' : 'Your payment went through.',
        [['Amount', money(c.d.amount || s.amount)], ['Invoice', invoice], ['Reference', (result && result.payment_id) || c.d.reference || '']]);
    } catch (ex) {
      busy(false);
      if (ex && ex.code === 'widget_closed') return;
      showError('The payment didn’t go through, and you weren’t charged. Please check the details and try again, or call us.');
    } finally {
      try { await zp.close(); } catch {}
    }
  });
})();
