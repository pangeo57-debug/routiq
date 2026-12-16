// ════════════════════════════════════════════════════════════════════════
// ACCOUNT — log in with email and password, and the data is kept on the
// server (encrypted there), so it is the same on every device and not lost
// with the phone.
//
// The password never leaves the device as typed: PBKDF2 (200,000 rounds,
// salted with the email) turns it into a hash first, and only that travels.
// The server encrypts the data with a key only it holds; a forgotten password
// is reset with a one-time code from the owner, and the data stays.
//
// Saving is automatic, a few seconds after a change. Two devices: each save
// says which version it changed; if the other device saved in between, the
// person chooses which copy stays. Nothing is overwritten silently.
// Test sets (demo data) are never uploaded.
// ════════════════════════════════════════════════════════════════════════
const Account = {
  KEY: 'rp_account',
  ROUNDS: 200000,
  DELAY: 4000,
  _dirty: false, _timer: null, _applying: false, _last: '', status: '',

  available(){ return !!aiBase() && typeof crypto !== 'undefined' && !!(crypto.subtle) && (this._enabled || !!this.get()); },
  // Shown only once the server says accounts are switched on.
  async probe(){
    const base = aiBase(); if(!base) return false;
    try{ const r = await fetch(base.replace(/\/$/, '') + '/health', { cache: 'no-store' }); const j = await r.json(); this._enabled = !!j.accounts; }catch(e){}
    return this._enabled;
  },
  // A random token per account that this device keeps even after logging out:
  // the server lets a device it knows keep trying when strangers have used up
  // the email's tries.
  DEV_KEY: 'rp_acct_devices',
  deviceToken(email){ try{ return (JSON.parse(localStorage.getItem(this.DEV_KEY) || '{}'))[String(email || '').trim().toLowerCase()] || ''; }catch(e){ return ''; } },
  _keepDevice(email, tok){
    if(!email || !/^[a-f0-9]{64}$/.test(tok || '')) return;
    try{ const m = JSON.parse(localStorage.getItem(this.DEV_KEY) || '{}'); m[String(email).trim().toLowerCase()] = tok; localStorage.setItem(this.DEV_KEY, JSON.stringify(m)); }catch(e){}
  },
  get(){ try{ return JSON.parse(localStorage.getItem(this.KEY) || 'null'); }catch(e){ return null; } },
  set(a){ try{ if(a) localStorage.setItem(this.KEY, JSON.stringify(a)); else localStorage.removeItem(this.KEY); }catch(e){} },
  isDemo(){ let st = null; try{ st = localStorage.getItem('rp_demo_stash'); }catch(e){} return !!((state.settings && state.settings.demoSet) || st); },

  async derive(email, password){
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('routepal-account:' + String(email).trim().toLowerCase()), iterations: this.ROUNDS }, k, 256);
    return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
  },

  async call(action, body){
    const base = aiBase(); if(!base) return { ok: false, status: 0, data: {} };
    const a = this.get(), h = { 'Content-Type': 'application/json' };
    if(a && a.token) h.Authorization = 'Bearer ' + a.token;
    try{
      // The current password, when the person just typed it to confirm a
      // sensitive change (kept in memory for a few minutes, never stored).
      const c = this._current && this._current.until > Date.now() ? this._current.pw : null;
      const send = c && a && a.token ? { ...(body || {}), current: c } : (body || {});
      const r = await fetch(base.replace(/\/$/, '') + '/account/' + action, { method: 'POST', headers: h, body: JSON.stringify(send) });
      const data = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, data };
    }catch(e){ return { ok: false, status: 0, data: {} }; }
  },

  // What is kept: the same as the backup file, minus this device's own keys
  // and the old code-based sync record.
  snapshot(){
    const settings = { ...state.settings };
    delete settings.sync; delete settings.hereApiKey;
    return JSON.stringify({ students: state.students || [], jobs: state.jobs || [], schedule: state.schedule || {}, coords: state.coords || {}, settings });
  },

  // How many times this password appears in known breaches (Have I Been Pwned,
  // k-anonymity): only the first 5 characters of its SHA-1 leave the phone,
  // the match is found here, and the reply is padded so its size says nothing.
  // Offline or slow: 0, the password is not refused for that.
  async leakedCount(password){
    try{
      const d = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password)));
      const hex = [...d].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctl && setTimeout(() => ctl.abort(), 4000);
      const res = await fetch('https://api.pwnedpasswords.com/range/' + hex.slice(0, 5), { headers: { 'Add-Padding': 'true' }, ...(ctl ? { signal: ctl.signal } : {}) });
      if(timer) clearTimeout(timer);
      if(!res.ok) return 0;
      const rest = hex.slice(5);
      for(const line of (await res.text()).split('\n')){
        const [suf, n] = line.trim().split(':');
        if(suf === rest) return Number(n) || 0;
      }
      return 0;
    }catch(e){ return 0; }
  },

  // ── Log in, sign up, out ────────────────────────────────────────────────
  async signup(email, password){
    const pw = await this.derive(email, password);
    const r = await this.call('signup', { email, pw });
    if(r.ok) await this._afterLogin(r.data, true);
    return r;
  },
  async login(email, password){
    const pw = await this.derive(email, password);
    const r = await this.call('login', { email, pw, device: this.deviceToken(email) });
    if(r.ok) await this._afterLogin(r.data, false);
    return r;
  },
  async reset(email, code, password){
    const pw = await this.derive(email, password);
    const r = await this.call('reset', { email, code, pw, device: this.deviceToken(email) });
    if(r.ok) await this._afterLogin(r.data, false);
    return r;
  },
  // Changing the password, Face ID, deleting: the server asks for the current
  // password unless the login was in the last few minutes.
  needsPassword(r){ return !!(r && r.status === 403 && r.data && r.data.error === 'confirm password'); },
  async confirmPassword(password){
    const a = this.get(); if(!a) return;
    this._current = { pw: await this.derive(a.email, password), until: Date.now() + 5 * 60000 };
  },
  async changePassword(password){
    const a = this.get(); if(!a) return { ok: false };
    return this.call('password', { pw: await this.derive(a.email, password) });
  },
  // ── Face ID / fingerprint (passkeys) ───────────────────────────────────
  passkeysSupported(){ return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!(navigator.credentials && navigator.credentials.create); },
  _b64u(buf){ const a = new Uint8Array(buf); let s = ''; for(const x of a) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  _unb64u(s){ return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)); },
  async addPasskey(label){
    if(!this.passkeysSupported()) return { ok: false, why: 'unsupported' };
    const o = await this.call('passkey-options'); if(!o.ok) return o;
    let cred;
    try{
      cred = await navigator.credentials.create({ publicKey: {
        challenge: this._unb64u(o.data.challenge),
        rp: { name: 'RoutePal', id: location.hostname },
        user: { id: new TextEncoder().encode(o.data.userId), name: o.data.email, displayName: o.data.email },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: (o.data.exclude || []).map(id => ({ type: 'public-key', id: this._unb64u(id) })),
        attestation: 'none', timeout: 120000,
      } });
    }catch(e){ return { ok: false, why: 'cancelled' }; }
    const res = cred && cred.response;
    if(!res || typeof res.getPublicKey !== 'function' || !res.getPublicKey()) return { ok: false, why: 'unsupported' };
    return this.call('passkey-add', { challenge: o.data.challenge, id: cred.id, clientDataJSON: this._b64u(res.clientDataJSON),
      authenticatorData: this._b64u(res.getAuthenticatorData()), publicKey: this._b64u(res.getPublicKey()), alg: res.getPublicKeyAlgorithm(), label: label || '' });
  },
  async loginPasskey(){
    if(!this.passkeysSupported()) return { ok: false, why: 'unsupported' };
    const o = await this.call('passkey-login-options'); if(!o.ok) return o;
    let cred;
    try{
      cred = await navigator.credentials.get({ publicKey: { challenge: this._unb64u(o.data.challenge), rpId: location.hostname, userVerification: 'required', timeout: 120000 } });
    }catch(e){ return { ok: false, why: 'cancelled' }; }
    const res = cred && cred.response; if(!res) return { ok: false, why: 'cancelled' };
    // Which account is not known yet; the server says, from the passkey.
    const r = await this.call('passkey-login', { challenge: o.data.challenge, id: cred.id, clientDataJSON: this._b64u(res.clientDataJSON),
      authenticatorData: this._b64u(res.authenticatorData), signature: this._b64u(res.signature),
      userHandle: res.userHandle ? this._b64u(res.userHandle) : undefined, device: this._anyDevice() });
    if(r.ok) await this._afterLogin(r.data, false);
    return r;
  },
  // The same account again, with Face ID: a fresh Face ID session for the
  // admin tools, without touching the data on this device.
  async reauthPasskey(){
    const a = this.get(); if(!a) return { ok: false };
    if(!this.passkeysSupported()) return { ok: false, why: 'unsupported' };
    const o = await this.call('passkey-login-options'); if(!o.ok) return o;
    let cred;
    try{ cred = await navigator.credentials.get({ publicKey: { challenge: this._unb64u(o.data.challenge), rpId: location.hostname, userVerification: 'required', timeout: 120000 } }); }
    catch(e){ return { ok: false, why: 'cancelled' }; }
    const res = cred && cred.response; if(!res) return { ok: false, why: 'cancelled' };
    const r = await this.call('passkey-login', { challenge: o.data.challenge, id: cred.id, clientDataJSON: this._b64u(res.clientDataJSON),
      authenticatorData: this._b64u(res.authenticatorData), signature: this._b64u(res.signature),
      userHandle: res.userHandle ? this._b64u(res.userHandle) : undefined, device: this.deviceToken(a.email) });
    if(!r.ok) return r;
    if(r.data.email !== a.email) return { ok: false, why: 'other' };
    this.set({ ...a, token: r.data.token, admin: !!r.data.admin });
    this._keepDevice(r.data.email, r.data.device);
    return r;
  },
  _anyDevice(){ try{ const m = JSON.parse(localStorage.getItem(this.DEV_KEY) || '{}'); return Object.values(m)[0] || ''; }catch(e){ return ''; } },
  async logoutAll(){
    const a = this.get(); if(!a) return { ok: false };
    return this.call('logout-all', { device: this.deviceToken(a.email) });
  },

  async logout(){
    if(this._dirty) await this.save();
    await this.call('logout');
    this.set(null); this._dirty = false; this._last = ''; this.status = '';
  },
  async deleteAccount(){
    const r = await this.call('delete');
    if(r.ok){ this.set(null); this._dirty = false; this._last = ''; }
    return r;
  },

  // After logging in: the account's data comes here, or this device's goes
  // up. When both have data, the person chooses.
  async _afterLogin(d, isNew){
    this.set({ email: d.email, token: d.token, version: d.version || 0, savedAt: d.updatedAt || null, admin: !!d.admin });
    this._keepDevice(d.email, d.device);
    const localHas = (state.students || []).length + (state.jobs || []).length > 0;
    if(!isNew && d.version > 0){
      if(!localHas || this.isDemo()) return this.loadAndApply();
      return new Promise((done) => {
        state.confirmCancel = () => { this.save(true).then(done); };
        App.confirm(t('acct_both_title'), t('acct_both_text'), () => { this.loadAndApply().then(done); }, t('acct_use_account'), false, t('acct_keep_device'));
      });
    }
    if(localHas && !this.isDemo()) return this.save(true);
  },

  async loadAndApply(){
    const r = await this.call('load');
    if(!r.ok){ this._failed(r); return false; }
    const a = this.get(); if(!a) return false;
    if(r.data.data){
      let data; try{ data = JSON.parse(r.data.data); }catch(e){ Toast.show(t('acct_bad_data'), 'error'); return false; }
      const problems = App.validateBackup(data);
      if(problems.length){ Toast.show(t('acct_bad_data'), 'error'); return false; }
      if(state.settings && state.settings.hereApiKey) data.settings = { ...(data.settings || {}), hereApiKey: state.settings.hereApiKey };
      this._applying = true;
      try{ App._applyBackup(data); } finally { this._applying = false; }
      this._last = this.snapshot();
      try{ App._rerenderAll && App._rerenderAll(); }catch(e){}
    }
    a.version = r.data.version; a.savedAt = r.data.updatedAt; this.set(a);
    this._dirty = false; this.status = 'saved'; this._paint();
    return true;
  },

  // ── Saving ──────────────────────────────────────────────────────────────
  touch(){
    if(this._applying || !this.get() || this.isDemo()) return;
    this._dirty = true; this.status = 'pending';
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.save(), this.DELAY);
  },
  async save(force){
    const a = this.get(); if(!a || this.isDemo()) return false;
    clearTimeout(this._timer);
    const data = this.snapshot();
    if(!force && data === this._last){ this._dirty = false; this.status = 'saved'; this._paint(); return true; }
    this.status = 'saving'; this._paint();
    const r = await this.call('save', { data, baseVersion: a.version, force: !!force, device: (typeof Sync !== 'undefined' && Sync.deviceId) ? Sync.deviceId() : '' });
    if(r.ok){
      const b = this.get(); if(!b) return false;
      b.version = r.data.version; b.savedAt = r.data.updatedAt; this.set(b);
      this._last = data; this._dirty = false; this.status = 'saved'; this._paint();
      return true;
    }
    if(r.status === 409) return this._conflict();
    this._failed(r);
    return false;
  },
  _conflict(){
    this.status = 'conflict'; this._paint();
    state.confirmCancel = () => this.save(true);
    App.confirm(t('acct_conflict_title'), t('acct_conflict_text'), () => this.loadAndApply(), t('acct_use_account'), false, t('acct_keep_device'));
    return false;
  },
  _failed(r){
    if(r.status === 401){ this.set(null); this.status = ''; Toast.show(t('acct_logged_out'), 'info', 6000); this._paint(); return; }
    if(r.status === 413){ this.status = 'error'; Toast.show(t('acct_too_large'), 'error', 8000); this._paint(); return; }
    this.status = 'offline'; this._paint();      // tried again when the phone is back online
  },

  // On opening the app and on coming back to it: another device may have saved.
  async checkRemote(){
    const a = this.get(); if(!a || this.isDemo()) return;
    if(this._dirty) return this.save();
    const r = await this.call('me');
    if(!r.ok){ if(r.status === 401) this._failed(r); return; }
    if(r.data.version > a.version){
      if(await this.loadAndApply()) Toast.show(t('acct_updated'), 'info', 4000);
    } else { a.admin = !!r.data.admin; this.set(a); }
  },

  start(){
    if(this._started) return; this._started = true;
    // Every save to this device's storage is also a change to keep.
    for(const fn of ['saveStudents', 'saveSchedule', 'saveCoords', 'saveJobs', 'saveSettings']){
      const orig = Storage[fn]; if(typeof orig !== 'function') continue;
      Storage[fn] = function(...args){ const out = orig.apply(this, args); try{ Account.touch(); }catch(e){} return out; };
    }
    try{
      window.addEventListener('online', () => { if(this._dirty) this.save(); });
      document.addEventListener('visibilitychange', () => {
        if(document.visibilityState === 'hidden'){ if(this._dirty) this.save(); }
        else this.checkRemote();
      });
    }catch(e){}
    if(this.get()) this._last = this.snapshot();
    this.probe();
    this.checkRemote();
  },

  // ── On screen: the account block in the profile sheet ────────────────────
  _paint(){ const el = document.getElementById('acct-status'); if(el) el.textContent = this.statusText(); },
  statusText(){
    const a = this.get(); if(!a) return '';
    if(this.isDemo()) return t('acct_st_demo');
    const s = this.status;
    if(s === 'saving' || s === 'pending') return t('acct_st_saving');
    if(s === 'offline') return t('acct_st_offline');
    if(s === 'conflict') return t('acct_st_conflict');
    if(s === 'error') return t('acct_st_error');
    if(a.savedAt){ const d = new Date(a.savedAt); return tf('acct_st_saved', { time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') }); }
    return '';
  },
  html(){
    if(!this.available()) return '';
    const a = this.get();
    if(a) return `<div class="acct-box">
      <div class="acct-title">${esc(t('acct_title'))}</div>
      <div class="profile-row"><span>${esc(a.email)}</span><b id="acct-status">${esc(this.statusText())}</b></div>
      <div class="acct-actions">
        <button type="button" class="btn btn-secondary" data-click="App.acctLogout">${esc(t('acct_logout'))}</button>
        <button type="button" class="photo-link" data-click="App.acctPassword">${esc(t('acct_change_pw'))}</button>
        ${this.passkeysSupported() ? `<button type="button" class="photo-link" data-click="App.acctPasskeys">${esc(t('acct_pk_title'))}</button>` : ''}
        <button type="button" class="photo-link" data-click="App.acctLogoutAll">${esc(t('acct_logout_all'))}</button>
        <button type="button" class="photo-link del" data-click="App.acctDelete">${esc(t('acct_delete'))}</button>
        ${a.admin ? `<button type="button" class="photo-link" data-click="App.acctAdmin">${esc(t('acct_admin'))}</button>` : ''}
      </div></div>`;
    return `<div class="acct-box">
      <div class="acct-title">${esc(t('acct_title'))}</div>
      <p class="acct-hint">${esc(t('acct_hint'))}</p>
      <input type="email" id="acct-email" autocomplete="username" placeholder="${esc(t('acct_email'))}">
      <input type="password" id="acct-pw" autocomplete="current-password" placeholder="${esc(t('acct_password'))}">
      <div id="acct-reset" hidden><input type="text" id="acct-code" autocomplete="one-time-code" maxlength="8" placeholder="${esc(t('acct_code'))}"><p class="acct-hint">${esc(t('acct_reset_hint'))}</p></div>
      <div id="acct-msg" class="acct-msg" role="status"></div>
      <div class="acct-actions">
        <button type="button" class="btn btn-primary" id="acct-go" data-click="App.acctSubmit" data-args="${jsa('login')}">${esc(t('acct_login'))}</button>
        <button type="button" class="btn btn-secondary" data-click="App.acctSubmit" data-args="${jsa('signup')}">${esc(t('acct_signup'))}</button>
      </div>
      ${this.passkeysSupported() ? `<button type="button" class="btn btn-secondary btn-full" data-click="App.acctPasskeyLogin">${esc(t('acct_pk_login'))}</button>` : ''}
      <button type="button" class="photo-link" data-click="App.acctForgot">${esc(t('acct_forgot'))}</button>
    </div>`;
  },
};
