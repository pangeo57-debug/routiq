// Plans: what each one unlocks. ONE place for the rules; every gate asks
// Plans.need(feature) and nothing else.
//
// There are no payments yet (they come last). Until then everyone is on
// 'beta', which unlocks everything, so no tester loses anything. Choosing a
// plan in Settings → Plan shows exactly what that plan would allow.
const Plans = {
  LIST: {
    free:  { clients: 10,       features: [] },
    basic: { clients: 30,       features: ['week', 'payments', 'pdf'] },
    pro:   { clients: Infinity, features: ['week', 'payments', 'pdf', 'groups', 'voice', 'testSets'] },
    beta:  { clients: Infinity, features: ['week', 'payments', 'pdf', 'groups', 'voice', 'testSets'] },
  },
  PRICE: { basic: '8,99 €', pro: '14,99 €' },
  current(){ const p = state.settings && state.settings.plan; return this.LIST[p] ? p : 'beta'; },
  maxClients(){ return this.LIST[this.current()].clients; },
  can(f){ return this.LIST[this.current()].features.includes(f); },
  // The smallest plan that has it.
  planFor(f){ return ['basic', 'pro'].find(p => this.LIST[p].features.includes(f)) || 'pro'; },
  canAddClient(){ return (state.students || []).length < this.maxClients(); },

  // true when allowed; otherwise says which plan unlocks it and returns false.
  need(f){
    if(f === 'client' ? this.canAddClient() : this.can(f)) return true;
    this.show(f);
    return false;
  },
  show(f){
    const plan = f === 'client' ? (this.current() === 'free' ? 'basic' : 'pro') : this.planFor(f);
    document.getElementById('plan-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'confirm-overlay open'; ov.id = 'plan-overlay';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
    const row = (p) => `<div style="display:flex;gap:8px;padding:8px 0;border-top:1px solid var(--border);${p === plan ? 'font-weight:700' : ''}">
      <span style="flex:1">${esc(t('plan_' + p))}${this.PRICE[p] ? ' · ' + esc(tf('plan_per_month', { eur: this.PRICE[p] })) : ''}</span>
      <span style="flex:2;font-size:13px;color:var(--text2)">${esc(t('plan_' + p + '_has'))}</span></div>`;
    ov.innerHTML = `<div class="confirm-box" style="max-width:420px">
      <div class="confirm-title">${esc(tf('plan_locked_title', { plan: t('plan_' + plan) }))}</div>
      <div class="confirm-text">${esc(t(f === 'client' ? 'plan_locked_clients' : 'plan_feat_' + f))}</div>
      ${['free', 'basic', 'pro'].map(row).join('')}
      <div class="settings-sub" style="margin-top:8px">${esc(t('plan_soon'))}</div>
      <div class="confirm-actions" style="margin-top:10px"><button class="btn btn-secondary" style="flex:1" onclick="document.getElementById('plan-overlay').remove()">${esc(t('notify_close'))}</button></div>
    </div>`;
    document.body.appendChild(ov);
  },
  set(p){
    if(!this.LIST[p]) return;
    state.settings.plan = p; Storage.saveSettings(state.settings);
    Toast.show(tf('plan_set', { plan: t('plan_' + p) }), 'success');
  },
};
