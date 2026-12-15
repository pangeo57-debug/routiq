// ============================================================
// PAYMENTS — who owes what, counted in appointments
// ============================================================
// Every appointment ticked as done on Home adds one to what that client owes;
// a payment takes appointments off. With a price per appointment set on the
// client, the same is shown in euros. Kept on this device only.
//
//   rp_pay = { done: { 'YYYY-MM-DD|clientId|HH:MM': 1 }, paid: { clientId: [{ at, n, eur }] } }
const Payments = {
  KEY: 'rp_pay',
  load(){
    try{ const v = JSON.parse(localStorage.getItem(this.KEY) || 'null'); if(v && typeof v === 'object') return { done: v.done || {}, paid: v.paid || {} }; }catch(e){}
    return { done: {}, paid: {} };
  },
  save(v){ try{ localStorage.setItem(this.KEY, JSON.stringify(v)); }catch(e){} },
  key(date, sid, time){ return `${date}|${sid}|${time || ''}`; },

  isDone(date, sid, time){ return !!this.load().done[this.key(date, sid, time)]; },
  toggleDone(date, sid, time){
    const v = this.load(), k = this.key(date, sid, time);
    if(v.done[k]) delete v.done[k]; else v.done[k] = 1;
    this.save(v);
    try{ if(state.currentScreen === 'home') App.renderHome(); }catch(e){}
  },

  price(st){ const p = Number(st && st.price); return p > 0 ? p : 0; },
  doneCount(sid){ const v = this.load(); return Object.keys(v.done).filter(k => k.split('|')[1] === sid).length; },
  paidCount(sid){ return (this.load().paid[sid] || []).reduce((a, x) => a + (Number(x.n) || 0), 0); },
  owed(sid){ return Math.max(0, this.doneCount(sid) - this.paidCount(sid)); },

  eur(x){ x = Number(x) || 0; return x.toFixed(x % 1 ? 2 : 0).replace('.', ',') + ' €'; },
  paidEur(sid){ return (this.load().paid[sid] || []).reduce((a, x) => a + (Number(x.eur) || 0), 0); },
  // Paid so far and the last payments, in euros.
  historyHtml(sid){
    const list = (this.load().paid[sid] || []).slice(-5).reverse();
    if(!list.length) return '';
    const sum = this.paidEur(sid);
    return `<div style="font-size:12px;color:var(--text2);margin-top:2px">${esc(t('pay_paid_total'))}: ${sum ? this.eur(sum) : '—'}</div>` +
      list.map(x => `<div style="font-size:12px;color:var(--text3)">${esc(new Date(x.at).toLocaleDateString())} · ${esc(tf('pay_owes', { n: x.n }))}${Number(x.eur) ? ' · ' + this.eur(x.eur) : ''}</div>`).join('');
  },

  // "3 · 75 €", or '' when nothing is owed.
  owedText(st){
    const n = this.owed(st.id);
    if(!n) return '';
    const p = this.price(st);
    return tf('pay_owes', { n }) + (p ? ' · ' + this.eur(n * p) : '');
  },
  badgeHtml(st){
    const s = this.owedText(st);
    return s ? `<div class="wallet-owed" style="font-size:12px;font-weight:700;color:var(--orange,#c2410c);margin-top:4px">${esc(s)}</div>` : '';
  },
  // Payments live in their own place, not on the client cards: one bar above
  // the list (what is owed in all, or just "Payments"), which opens the list.
  totalHtml(){
    if(!(state.students || []).length) return '';
    let n = 0, eur = 0;
    for(const st of state.students || []){ const o = this.owed(st.id); n += o; eur += o * this.price(st); }
    return `<button class="card-sm" style="margin:0 16px 10px;display:flex;align-items:center;gap:8px;font-size:14px;width:calc(100% - 32px);text-align:left;cursor:pointer;font-family:inherit;color:inherit" data-click="Payments.openList">
      ${ico('flag', 14)}<span style="flex:1">${n ? esc(tf('pay_total', { n })) + (eur ? ` · <b>${this.eur(eur)}</b>` : '') : esc(t('pay_section'))}</span><span aria-hidden="true">›</span></button>`;
  },
  // Every client, those who owe first, each with what they owe and a button to record a payment.
  openList(){
    if(!Plans.need('payments')) return;
    document.getElementById('pay-list-overlay')?.remove();
    const rows = (state.students || []).map(st => ({ st, n: this.owed(st.id) })).sort((a, b) => b.n - a.n || String(a.st.name).localeCompare(String(b.st.name)));
    const ov = document.createElement('div');
    ov.className = 'confirm-overlay open'; ov.id = 'pay-list-overlay';
    ov.innerHTML = `<div class="confirm-box" style="max-width:440px;max-height:85vh;overflow-y:auto">
      <div class="confirm-title">${esc(t('pay_section'))}</div>
      ${rows.map(r => `<div style="display:flex;align-items:center;gap:8px;padding:10px 0;border-top:1px solid var(--border)">
        <span style="flex:1"><b>${esc(r.st.name || '')}</b><br><span style="font-size:13px;color:${r.n ? 'var(--text)' : 'var(--text3)'}">${esc(this.owedText(r.st) || (this.price(r.st) ? t('pay_owes_zero') : t('pay_nothing_short')))}${this.price(r.st) ? ' · ' + esc(tf('pay_per', { eur: this.eur(this.price(r.st)) })) : ''}</span>${this.historyHtml(r.st.id)}</span>
        <button class="btn btn-secondary" style="padding:8px 12px" data-click="UI.remove|Payments.openPay" data-args="${jsaa(['pay-list-overlay'], [jss(r.st.id)])}">${esc(t('pay_save'))}</button>
      </div>`).join('')}
      <div class="confirm-actions" style="margin-top:8px"><button class="btn btn-secondary" style="flex:1" data-click="UI.remove" data-args="${jsa('pay-list-overlay')}">${esc(t('notify_close'))}</button></div>
    </div>`;
    document.body.appendChild(ov);
  },

  // Record a payment: how many appointments it covers (all owed, by default).
  showEuros(v, perLesson){ const el = document.getElementById('pay-eur'); if(el) el.textContent = perLesson ? (Math.max(0, Number(v) || 0) * perLesson).toFixed(perLesson % 1 ? 2 : 0) + ' €' : ''; },
  payFromForm(sid){ const n = document.getElementById('pay-n'); this.pay(sid, n ? n.value : 0); UI.remove('pay-overlay'); Toast.show(t('pay_saved'), 'success'); App.renderStudents(); },
  pay(sid, n){
    n = Math.max(0, Math.round(Number(n) || 0));
    if(!n) return;
    const st = (state.students || []).find(s => s.id === sid);
    const v = this.load();
    (v.paid[sid] = v.paid[sid] || []).push({ at: new Date().toISOString(), n, eur: n * this.price(st) });
    this.save(v);
  },
  openPay(sid){
    if(!Plans.need('payments')) return;
    const st = (state.students || []).find(s => s.id === sid);
    if(!st) return;
    const owed = this.owed(sid), p = this.price(st);
    document.getElementById('pay-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'confirm-overlay open'; ov.id = 'pay-overlay';
    ov.innerHTML = `<div class="confirm-box" style="max-width:380px">
      <div class="confirm-title">${esc(tf('pay_title', { name: st.name || '' }))}</div>
      <div class="confirm-text">${esc(owed ? tf('pay_owes_long', { n: owed }) : t('pay_nothing_owed'))}</div>
      <label for="pay-n" style="font-size:13px">${esc(t('pay_how_many'))}</label>
      <input type="number" id="pay-n" inputmode="numeric" min="1" max="200" value="${owed || 1}"
        data-input="Payments.showEuros" data-input-args="${jsa(UI_VALUE, p)}">
      <div id="pay-eur" style="font-size:22px;font-weight:800;margin:8px 0 4px">${p ? ((owed || 1) * p).toFixed(p % 1 ? 2 : 0) + ' €' : ''}</div>
      <div class="confirm-actions">
        <button class="btn btn-secondary" style="flex:1" data-click="UI.remove" data-args="${jsa('pay-overlay')}">${esc(t('btn_cancel'))}</button>
        <button class="btn btn-primary" style="flex:1" data-click="Payments.payFromForm" data-args="${jsa(jss(sid))}">${esc(t('pay_save'))}</button>
      </div></div>`;
    document.body.appendChild(ov);
  },
};
