// ============================================================
// APP
// ============================================================
const App = {
  _googleMapsLoadPromise: null,
  _googlePlacesSessionTokens: {},
  _googleMapsApiKey(){
    return String(window.ROUTEPAL_GOOGLE_MAPS_API_KEY ||
      (document.querySelector('meta[name="google-maps-api-key"]')?.content) || '').trim();
  },
  async _ensureGoogleMapsReady(){
    // With loading=async the script defines google.maps before importLibrary
    // is ready; wait for it rather than calling it too early.
    const ready = async () => {
      for(let i = 0; i < 100 && !(window.google && window.google.maps && typeof window.google.maps.importLibrary === 'function'); i++)
        await new Promise(r => setTimeout(r, 50));
    };
    if(window.google && window.google.maps){
      await ready();
      await window.google.maps.importLibrary('maps');
      await window.google.maps.importLibrary('places');
      return window.google.maps;
    }
    const key = this._googleMapsApiKey();
    if(!key) throw new Error('Google Maps API key not configured');
    if(!this._googleMapsLoadPromise){
      this._googleMapsLoadPromise = new Promise((resolve,reject)=>{
        const script = document.createElement('script');
        script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&libraries=places`;
        script.async = true;
        script.onload = resolve;
        script.onerror = ()=>reject(new Error('Google Maps failed to load'));
        document.head.appendChild(script);
      });
    }
    await this._googleMapsLoadPromise;
    await ready();
    await window.google.maps.importLibrary('maps');
    await window.google.maps.importLibrary('places');
    return window.google.maps;
  },
  _googleMapDarkStyle(){
    const dark = document.documentElement.dataset.theme === 'dark' ||
      (!document.documentElement.dataset.theme && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    return dark ? [
      { elementType:'geometry', stylers:[{color:'#1b1b1b'}] },
      { elementType:'labels.text.fill', stylers:[{color:'#a3a3a3'}] },
      { elementType:'labels.text.stroke', stylers:[{color:'#1b1b1b'}] },
      { featureType:'road', elementType:'geometry', stylers:[{color:'#303030'}] },
      { featureType:'water', elementType:'geometry', stylers:[{color:'#101010'}] }
    ] : null;
  },
  async _googleMapUpdate(el, options={}){
    if(!el) return null;
    let googleMaps;
    try{ googleMaps = await this._ensureGoogleMapsReady(); }catch(e){ console.warn('Google Maps unavailable:',e); return null; }
    if(!el.__google_map){
      const center = options.center || {lat:38.2466, lon:21.7346};
      el.__google_map = new googleMaps.Map(el,{
        center:{lat:center.lat,lng:center.lon ?? center.lng},
        zoom:options.zoom||13,
        disableDefaultUI:options.disableDefaultUI||false,
        zoomControl:options.zoomControl!==false,
        mapTypeControl:false,
        streetViewControl:false,
        fullscreenControl:false,
        // One finger scrolls the page, two move the map: on a phone the map
        // no longer swings around while the person scrolls past it.
        gestureHandling:options.gestureHandling||'cooperative',
        styles:this._googleMapDarkStyle()
      });
      el.__google_markers=[];
      el.__google_polyline=null;
    }else{
      el.__google_map.setOptions({styles:this._googleMapDarkStyle()});
      // Centre and zoom only when there is nothing to fit: doing both made the
      // map jump twice on every redraw.
      if(!(options.fitBounds && options.fitBounds.length > 1)){
        if(options.center) el.__google_map.setCenter({lat:options.center.lat,lng:options.center.lon ?? options.center.lng});
        if(options.zoom) el.__google_map.setZoom(options.zoom);
      }
    }
    const map=el.__google_map;
    (el.__google_markers||[]).forEach(marker=>marker.setMap(null));
    el.__google_markers=[];
    if(el.__google_polyline){ el.__google_polyline.setMap(null); el.__google_polyline=null; }
    for(const item of (options.markers||[])){
      const marker=new googleMaps.Marker({
        position:{lat:item.lat,lng:item.lon},
        map,
        draggable:!!item.draggable,
        label:item.label ? {text:String(item.label),color:item.labelColor||'#ffffff',fontWeight:'700'} : undefined,
        title:item.title||''
      });
      if(item.onDrag) marker.addListener('dragend',()=>item.onDrag(marker.getPosition()));
      if(item.onClick) marker.addListener('click',()=>item.onClick(marker.getPosition()));
      el.__google_markers.push(marker);
    }
    if(options.polyline?.length){
      el.__google_polyline=new googleMaps.Polyline({
        path:options.polyline.map(p=>({lat:p.lat,lng:p.lon ?? p.lng})),
        geodesic:true,
        strokeColor:options.polylineColor||this._accent(),
        strokeOpacity:options.polylineOpacity??0.85,
        strokeWeight:options.polylineWeight||4,
        map
      });
    }
    if(options.fitBounds && options.fitBounds.length === 1){
      const p=options.fitBounds[0]; map.setCenter({lat:p.lat,lng:p.lon ?? p.lng}); if(map.getZoom()<14) map.setZoom(15);
    }else if(options.fitBounds && options.fitBounds.length){
      const bounds=new googleMaps.LatLngBounds();
      options.fitBounds.forEach(p=>bounds.extend({lat:p.lat,lng:p.lon ?? p.lng}));
      map.fitBounds(bounds,{top:24,bottom:24,left:24,right:24});
    }
    googleMaps.event?.trigger(map,'resize');
    return map;
  },
  _googlePlacesSession(boxId){
    if(!window.google?.maps?.places?.AutocompleteSessionToken) return null;
    if(!this._googlePlacesSessionTokens[boxId]){
      this._googlePlacesSessionTokens[boxId]=new window.google.maps.places.AutocompleteSessionToken();
    }
    return this._googlePlacesSessionTokens[boxId];
  },
  async _googlePlacesAutocomplete(val, boxId){
    const googleMaps=await this._ensureGoogleMapsReady();
    // Near the person: their home, else their workplace, else Patras. A
    // tight bias (15 km) keeps the shop round the corner above the one with
    // the same name across the country; far places still appear if typed.
    // Where the person is right now comes first (asked once, when they start
    // typing an address), then home, then workplace.
    const near=[this._hereCoord, state.coords?.home, state.coords?.workplace].find(c=>Scheduler.validCoord(c));
    const home=near||{lat:38.2466,lon:21.7346};
    const sessionToken=this._googlePlacesSession(boxId);
    const request={
      input:String(val||'').trim(),
      sessionToken,
      includedRegionCodes:['gr'],
      // The JavaScript API wants {center:{lat,lng}, radius}; the REST shape
      // ({circle:{center:{latitude,…}}}) is rejected and no suggestion came back.
      locationBias:{center:{lat:home.lat,lng:home.lon},radius:15000},
      origin:{lat:home.lat,lng:home.lon}
    };
    const suggestions=await googleMaps.places?.AutocompleteSuggestion?.fetchAutocompleteSuggestions?.(request);
    if(suggestions && Array.isArray(suggestions.suggestions)){
      return suggestions.suggestions.map(s=>{
        const p=s.placePrediction;
        return p ? {
          name:p.text?.text||p.mainText?.text||String(val||''),
          poiName:p.mainText?.text||'',
          _matchText:p.text?.text||'',
          _googlePlaceId:p.placeId||p.place?.id||'',
          _google:true,
          _precise:true,
          lat:null,lon:null
        } : null;
      }).filter(Boolean);
    }
    return [];
  },
  async _googlePlacesPlaceDetails(placeId, boxId){
    if(!placeId) return null;
    const googleMaps=await this._ensureGoogleMapsReady();
    const place=new googleMaps.places.Place({id:placeId});
    await place.fetchFields({fields:['location','formattedAddress']});
    const location=place.location;
    const lat=location?.lat?.() ?? location?.lat;
    const lon=location?.lng?.() ?? location?.lng;
    if(!Scheduler.validCoord({lat,lon:lon})) return null;
    const result={lat,lon,formattedAddress:place.formattedAddress||'',placeId};
    this._googlePlacesSessionTokens[boxId]=null;
    return result;
  },
  // 24-hour times everywhere, typed: "9" → 09:00, "930" → 09:30, "17.30" → 17:30.
  // The phone's own picker followed its 12-hour setting (AM/PM) and could sit
  // under the map; a typed field does neither.
  normTime(v){
    const s = String(v || '').trim();
    if(!s) return '';
    let h, m;
    const sep = s.match(/^(\d{1,2})\s*[:.,h ]\s*(\d{1,2})$/);
    if(sep){ h = +sep[1]; m = +sep[2]; }
    else if(/^\d{1,4}$/.test(s)){ if(s.length <= 2){ h = +s; m = 0; } else { h = +s.slice(0, s.length - 2); m = +s.slice(-2); } }
    else return null;
    if(h > 24 || m > 59 || (h === 24 && m > 0)) return null;
    if(h === 24) h = 0;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  },
  _t24(){
    // Capture phase: the value is tidy before the field's own onchange reads it.
    const fix = (e) => {
      const el = e.target;
      if(!el || !el.hasAttribute || !el.hasAttribute('data-t24')) return;
      const v = this.normTime(el.value);
      if(v === null){ el.setAttribute('aria-invalid', 'true'); return; }
      el.removeAttribute('aria-invalid');
      if(v !== el.value) el.value = v;
    };
    document.addEventListener('change', fix, true);
    document.addEventListener('blur', fix, true);
    // A tap on a time opens the wheel, like the phone's own clock.
    document.addEventListener('focusin', (e) => {
      const el = e.target;
      if(el && el.hasAttribute && el.hasAttribute('data-t24') && !el.disabled){ el.blur(); this.timeWheel(el); }
    });
  },

  // A tap on the dimmed area behind a sheet closes it, like a tap on its X.
  // A form with unsaved changes asks first. An open client card folds back
  // when the tap lands anywhere outside it.
  _outsideTaps(){
    if(this._outsideInit) return; this._outsideInit = true;
    document.addEventListener('click', (e) => {
      const el = e.target;
      if(!el || !el.classList) return;
      if(el.classList.contains('overlay') && el.classList.contains('open') && !el.hasAttribute('data-click')){
        if(el.id === 'drawer-student-overlay'){
          if(this._formDirty){
            this.confirm(t('form_discard_title'), t('form_discard_text'), () => this.closeStudentDrawer(), t('form_discard_ok'), false, t('form_discard_stay'));
          } else this.closeStudentDrawer();
          return;
        }
        const x = el.querySelector('[data-click^="App.close"]');
        if(x) x.click();
        return;
      }
      if(state.currentScreen === 'students' && el.closest && !el.closest('.student-card') && !el.closest('.overlay') && !el.closest('.confirm-overlay'))
        document.querySelectorAll('.student-body.open').forEach(b => this.toggleStudent(b.id.replace(/^sb-/, '')));
    });
    // Anything typed into the client form marks it as changed.
    const mark = (e) => { if(e.target && e.target.closest && e.target.closest('#drawer-student-body')) this._formDirty = true; };
    document.addEventListener('input', mark); document.addEventListener('change', mark);
  },

  // iPhone-style wheels for hours and minutes: scroll to the time, tap Done.
  timeWheel(input){
    document.getElementById('tw-overlay')?.remove();
    const cur = this.normTime(input.value) || '09:00';
    const [h0, m0] = cur.split(':').map(Number);
    const col = (n, v0) => `<div class="tw-col" data-v="${v0}"><div class="tw-pad"></div>${Array.from({ length: n }, (_, i) => `<div class="tw-item">${String(i).padStart(2, '0')}</div>`).join('')}<div class="tw-pad"></div></div>`;
    const ov = document.createElement('div');
    ov.id = 'tw-overlay'; ov.className = 'tw-inline';
    ov.setAttribute('role', 'group');
    ov.innerHTML = `<div class="tw-sheet">
      <div class="tw-bar"><button class="tw-link" data-a="cancel">${esc(t('btn_cancel'))}</button>
        ${input.hasAttribute('data-t24-required') ? '<span></span>' : `<button class="tw-link" data-a="clear">${esc(t('time_clear'))}</button>`}
        <button class="tw-link tw-done" data-a="done">${esc(t('time_done'))}</button></div>
      <div class="tw-wheels"><div class="tw-band"></div>${col(24, h0)}<div class="tw-colon">:</div>${col(60, m0)}</div></div>`;
    // Small wheel inside the card, right under the field that was tapped.
    const anchor = input.closest('.form-row') || input.parentElement;
    anchor.insertAdjacentElement('afterend', ov);
    try{ ov.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }catch(e){}
    const cols = [...ov.querySelectorAll('.tw-col')];
    const H = 40;
    requestAnimationFrame(() => cols.forEach(c => { c.scrollTop = Number(c.dataset.v) * H; }));
    const val = () => cols.map(c => String(Math.max(0, Math.round(c.scrollTop / H))).padStart(2, '0')).join(':');
    const close = () => ov.remove();
    const set = (v) => { input.value = v; input.removeAttribute('aria-invalid');
      input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); };
    ov.addEventListener('click', (e) => {
      const a = e.target.dataset && e.target.dataset.a;
      if(a === 'cancel') return close();
      if(a === 'clear'){ set(''); return close(); }
      if(a === 'done'){ set(val()); return close(); }
    });
  },
  init(){
    try{ this._t24(); }catch(e){}
    try{ this._motionInstall(); }catch(e){}
    try{ this._outsideTaps(); }catch(e){}
    try{ setTimeout(() => this._checkBuild(false), 6000); }catch(e){}
    try{ setTimeout(() => Account.start(), 1500); }catch(e){}
    try {
      state.settings = Storage.loadSettings();
      state.students = Storage.loadStudents();
      state.schedule = Storage.loadSchedule();
      // Group names used to be stored with an emoji in front; the app no
      // longer uses them, so saved schedules lose it on load.
      for(const d of Object.keys(state.schedule || {}))
        for(const sl of (state.schedule[d] || []))
          if(typeof sl.studentName === 'string') sl.studentName = sl.studentName.replace(/^\u{1F465}\s*/u, '');
      state.coords   = Storage.loadCoords();
    state.jobs = Storage.loadJobs();
    state.savings = Storage.loadSavings();
    try{ Usage.ping('open'); }catch(e){}
    // A week that was being computed on the server when the app was left:
    // pick it up. runAndNotify finds the job by its input and does not start
    // a new one.
    try{ if(Remote.available() && Remote.hasPending()) setTimeout(() => { if(!state._schedulingInProgress) App.runAndNotify(); }, 800); }catch(e){}
    } catch(e) {
      localStorage.clear();
      state.settings = defaultSettings();
      state.students = [];
      state.schedule = {};
      state.coords = {};
    }

    // Backfill any settings field added after this user's data was last saved.
    // Settings are loaded verbatim from localStorage, and the scheduler reads
    // e.g. settings.dayHours[day] unguarded in a dozen places — a profile
    // saved by an older build (before dayHours/blockedSlots existed) crashed
    // App.init outright, leaving a blank app with no way to recover.
    const _defs = defaultSettings();
    for(const k in _defs){
      if(state.settings[k] === undefined || state.settings[k] === null) state.settings[k] = _defs[k];
    }
    if(!Array.isArray(state.settings.workDays)) state.settings.workDays = [1,2,3,4,5];
    if(!Array.isArray(state.settings.blockedSlots)) state.settings.blockedSlots = [];
    if(!state.settings.dayHours || typeof state.settings.dayHours !== 'object') state.settings.dayHours = _defs.dayHours;
    for(const d of state.settings.workDays){
      const dh = state.settings.dayHours[d];
      if(!dh || !dh.start || !dh.end) state.settings.dayHours[d] = (_defs.dayHours && _defs.dayHours[d]) || {start:'15:00', end:'22:00'};
    }
    if(!state.settings.language) state.settings.language = 'el';
    applyLanguageArrays();
    this.applyTheme();

    try { this._initSwipe(); } catch(e){}

    // First run: clean slate + onboarding
    if(!localStorage.getItem('rp_init_v24')){
      state.settings = defaultSettings();
      // Someone opening it in Munich should not meet Greek, nor send
      // WhatsApp messages to +30: the phone's own language and region decide
      // the first values. Both can be changed (welcome screen, Settings).
      Object.assign(state.settings, this.guessLocale(typeof navigator !== 'undefined' ? (navigator.languages || [navigator.language]) : []));
      applyLanguageArrays();
      Storage.saveSettings(state.settings);
      localStorage.setItem('rp_init_v24','1');
      // A first visit counts as a visit too (it returned before the call below).
      try { this.initAnalytics(); } catch(e){}
      this.showOnboarding();
      return;
    } else if(Object.keys(state.schedule).length===0 && state.students.length>0){
      this.runScheduler();
    }

    // Default schedule day = today or first work day
    const today = new Date().getDay();
    const todayISO = today===0?7:today;
    const workDays = state.settings.workDays.length ? state.settings.workDays : [1,2,3,4,5];
    state.scheduleDay = workDays.includes(todayISO) ? todayISO : (workDays[0]||1);
    state.routeDay = state.scheduleDay;

    try { this.updateNavLabels(); } catch(e){}
    try { this.syncScheduleFromClients(); } catch(e){ console.warn('name sync failed', e); }
    try { this.renderHome(); } catch(e){ console.error('renderHome failed',e); }
    try { this.registerSW(); } catch(e){}
    setTimeout(() => { this.refreshGoogleCoords().catch(() => {}); }, 3000);
    try { this.initAnalytics(); } catch(e){}
    setTimeout(() => { try{ this.maybeShowNews(); }catch(e){} }, 1500);
  },

  // ── What is new ────────────────────────────────────────────────────────
  // Once per release, to someone already using the app: a short list of what
  // changed, from a toast they can open or ignore. Settings has it too.
  NEWS_ID: '2026-11-25b',
  maybeShowNews(){
    let seen = null; try{ seen = localStorage.getItem('rp_news_seen'); }catch(e){}
    if(seen === this.NEWS_ID) return;
    try{ localStorage.setItem('rp_news_seen', this.NEWS_ID); }catch(e){}
    if(!seen && !(state.students || []).length) return;     // a new user has nothing to compare with
    Toast.show(t('news_toast'), 'info', 9000, { label: t('news_open'), run: () => this.openNews() });
  },
  openNews(){
    document.getElementById('news-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'confirm-overlay open'; ov.id = 'news-overlay';
    ov.innerHTML = `<div class="confirm-box" style="max-width:460px;max-height:85vh;overflow-y:auto">
      <div class="confirm-title">${esc(t('news_title'))}</div>
      ${String(t('news_list')).split('\n').filter(Boolean).map(x => `<div style="font-size:15px;padding:6px 0;border-top:1px solid var(--border)">${esc(x)}</div>`).join('')}
      <div class="confirm-actions" style="margin-top:8px"><button class="btn btn-primary" style="flex:1" data-click="UI.remove" data-args="${jsa('news-overlay')}">${esc(t('notify_close'))}</button></div>
    </div>`;
    document.body.appendChild(ov);
  },

  // Loads Cloudflare Web Analytics, but only when a token is configured — an
  // unconfigured build makes no third-party request at all. Deliberately
  // page-view only: no custom events, no identifiers, nothing derived from the
  // user's own data (see ANALYTICS_TOKEN above for why that boundary matters).
  initAnalytics(){
    if(!ANALYTICS_TOKEN) return;
    if(document.querySelector('script[data-cf-beacon]')) return; // already loaded
    const s = document.createElement('script');
    s.defer = true;
    s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    s.setAttribute('data-cf-beacon', JSON.stringify({ token: ANALYTICS_TOKEN }));
    document.head.appendChild(s);
  },

  // Clear map overlays when a screen is torn down. The Google Maps API script
  // and each container instance stay singleton; markers/polyline are replaced.
  destroyMaps(){
    document.querySelectorAll('.screen [id$="-map"]').forEach(el=>{
      if(el.__google_markers) el.__google_markers.forEach(marker=>marker.setMap(null));
      el.__google_markers=[];
      if(el.__google_polyline) el.__google_polyline.setMap(null);
      el.__google_polyline=null;
    });
  },

  // Bottom bar: Home · Day · + · Week · Clients. Day and Week are the
  // schedule screen in its two modes; settings open from the profile button.
  navMode(mode){
    const was = this._navKey(state.currentScreen);
    state.scheduleMode = mode === 'day' ? 'day' : 'week';
    this._navFrom = was; this.nav('schedule'); this._navFrom = null;
  },
  _navActive(screen){
    document.querySelectorAll('.nav-btn').forEach(b=>b.classList.remove('active'));
    const key = (screen === 'schedule' || screen === 'route')
      ? 'schedule-' + ((state.scheduleMode === 'day' || state.scheduleMode === 'errands') ? 'day' : 'week') : screen;
    const b = document.querySelector(`.nav-btn[data-screen="${key}"]`);
    if(b) b.classList.add('active');
    this._navInd(b);
  },
  // The soft pill behind the active tab glides to the tab pressed (a transition, so a quick
  // second tap turns it round half-way instead of waiting for the first move to end).
  _navInd(b){
    const nav = document.querySelector('nav');
    if(!nav || !nav.querySelector) return;
    let ind = nav.querySelector('.nav-ind');
    if(!ind){ ind = document.createElement('i'); ind.className = 'nav-ind'; ind.setAttribute('aria-hidden', 'true'); nav.insertBefore(ind, nav.firstChild); }
    if(!b){ ind.style.opacity = '0'; return; }
    const x = b.offsetLeft + b.offsetWidth / 2 - 28;
    if(!ind.style.transform) ind.classList.add('still');      // first placing: no glide from the left edge
    ind.style.transform = `translateX(${x}px)`; ind.style.opacity = '1';
    if(ind.classList.contains('still')) requestAnimationFrame(() => requestAnimationFrame(() => ind.classList.remove('still')));
  },
  // Two letters for a circle: the first LETTER of the first two words, so
  // "Άννα (παράδειγμα)" gives "ΆΠ", never "Ά(".
  _initials(name){
    const ws = String(name || '').split(/\s+/).map(w => (w.match(/\p{L}/u) || [''])[0]).filter(Boolean);
    return ws.slice(0, 2).join('').toUpperCase() || '?';
  },
  _profileBtn(){
    const name = ((state.settings && state.settings.teacherName) || '').trim();
    const ini = name ? this._initials(name) : '';
    const pic = state.settings && state.settings.profilePhoto;
    return `<button type="button" class="profile-btn${pic ? ' has-photo' : ''}" data-click="App.openProfile" aria-label="${esc(t('profile_title'))}" title="${esc(t('profile_title'))}">${pic ? `<img src="${esc(pic)}" alt="">` : ini ? esc(ini)
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg>'}</button>`;
  },
  // The person's own card, from the button at the top left of Home: who,
  // where from, which plan, and the way into the settings.
  openProfile(){
    const body = document.getElementById('fab-sheet-body');
    if(!body) return;
    const s = state.settings || {};
    const name = (s.teacherName || '').trim(), addr = (s.homeAddress || '').trim();
    const plan = (typeof Plans !== 'undefined') ? Plans.current() : '';
    body.innerHTML = `
      <div class="profile-sheet">
        <div class="profile-head">${this._profileBtn().replace('data-click="App.openProfile"', 'tabindex="-1" disabled')}
          <div style="min-width:0"><div class="profile-name">${esc(name || t('profile_no_name'))}</div>
          <div class="profile-sub">${esc(addr || t('profile_no_address'))}</div></div></div>
        <div class="profile-photo-actions">
          <button type="button" class="photo-link" data-click="UI.clickId" data-args="${jsa('pf-photo-file')}">${esc(t(s.profilePhoto ? 'photo_change' : 'photo_add'))}</button>
          ${s.profilePhoto ? `<button type="button" class="photo-link del" data-click="App._clearProfilePhoto">${esc(t('photo_remove'))}</button>` : ''}
          <input type="file" id="pf-photo-file" accept="image/*" hidden data-change="App._pickProfilePhoto" data-change-args="${jsa(UI_EL)}">
        </div>
        ${plan ? `<div class="profile-row"><span>${esc(t('profile_plan'))}</span><b>${esc(plan.charAt(0).toUpperCase() + plan.slice(1))}</b></div>` : ''}
        ${Account.html()}
        <button class="btn btn-primary" style="width:100%;margin-top:14px" data-click="App.fabSheetClose|App.nav" data-args="${jsaa([], ['settings'])}">${esc(t('nav_settings'))}</button>
        <p class="profile-hint">${esc(t('profile_edit'))}</p>
        ${APP_BUILD ? `<div class="profile-build" id="profile-build">${esc(t('build_label'))} ${esc(APP_BUILD)}</div>` : ''}
      </div>`;
    this._checkBuild(true);
    document.getElementById('fab-sheet-overlay')?.classList.add('open');
  },
  // ── Account (profile sheet) ─────────────────────────────────────────────
  async acctSubmit(mode){
    const v = (id) => (document.getElementById(id)?.value || '').trim();
    const email = v('acct-email'), pw = document.getElementById('acct-pw')?.value || '', code = v('acct-code');
    const msg = (k) => { const m = document.getElementById('acct-msg'); if(m) m.textContent = k ? t(k) : ''; };
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return msg('acct_need_email');
    const resetting = !document.getElementById('acct-reset')?.hidden && code;
    if((mode === 'signup' || resetting) && pw.length < 8) return msg('acct_short_pw');
    if(!pw) return msg('acct_need_pw');
    msg('acct_wait');
    if(mode === 'signup' || resetting){
      const n = await Account.leakedCount(pw);
      if(n > 0){ const m = document.getElementById('acct-msg'); if(m) m.textContent = tf('acct_leaked_pw', { n: n.toLocaleString(state.settings.language || 'el') }); return; }
    }
    const r = resetting ? await Account.reset(email, code, pw) : mode === 'signup' ? await Account.signup(email, pw) : await Account.login(email, pw);
    if(r.ok){
      if(mode === 'signup' && !resetting && await this._acctPkOffer()) return;
      Toast.show(t(mode === 'signup' && !resetting ? 'acct_created' : 'acct_in'), 'success', 5000);
      return this.openProfile();
    }
    msg(r.status === 401 ? (resetting ? 'acct_bad_code' : 'acct_wrong') : r.status === 409 ? 'acct_exists' : r.status === 429 ? 'acct_too_many' : r.status === 0 ? 'acct_offline' : 'acct_failed');
  },
  acctForgot(){
    const box = document.getElementById('acct-reset'); if(box) box.hidden = false;
    if(Account.passkeysSupported()){ const h = box && box.querySelector('.acct-hint'); if(h && !h.dataset.pk){ h.dataset.pk = 1; h.textContent += ' ' + t('acct_pk_forgot'); } }
    const go = document.getElementById('acct-go'); if(go) go.textContent = t('acct_reset_go');
    const pw = document.getElementById('acct-pw'); if(pw) pw.placeholder = t('acct_new_password');
  },
  async acctPasskeyLogin(){
    const m = document.getElementById('acct-msg'); if(m) m.textContent = t('acct_wait');
    const r = await Account.loginPasskey();
    if(r.ok){ Toast.show(t('acct_in'), 'success', 5000); return this.openProfile(); }
    if(m) m.textContent = t(r.why === 'unsupported' ? 'acct_pk_unsupported' : r.why === 'cancelled' ? 'acct_pk_failed' : r.status === 401 ? 'acct_pk_unknown' : r.status === 429 ? 'acct_too_many' : r.status === 0 ? 'acct_offline' : 'acct_pk_failed');
  },
  async acctPasskeys(){
    const box = document.querySelector('.acct-box'); if(!box) return;
    box.innerHTML = `<div class="acct-title">${esc(t('acct_pk_title'))}</div><p class="acct-hint">${esc(t('acct_pk_hint'))}</p>
      <div id="acct-pk-list" class="settings-sub">…</div><div id="acct-msg" class="acct-msg" role="status"></div>
      <div class="acct-actions"><button type="button" class="btn btn-primary" data-click="App._acctPkAdd">${esc(t('acct_pk_add'))}</button>
      <button type="button" class="btn btn-secondary" data-click="App.openProfile">${esc(t('rs_back'))}</button></div>`;
    const r = await Account.call('passkeys'); const list = document.getElementById('acct-pk-list'); if(!list) return;
    if(!r.ok){ list.textContent = t('acct_failed'); return; }
    const day = (x) => x ? new Date(x).toLocaleDateString() : '—';
    list.innerHTML = r.data.passkeys.length ? r.data.passkeys.map(p => `<div class="profile-row" style="margin-top:0"><span>${esc(p.label || p.site)} · ${esc(day(p.used || p.created))}</span><button type="button" class="photo-link del" data-id="${esc(p.id)}" data-click="App._acctPkRemove" data-args="${jsa(uiData('id'))}">${esc(t('acct_pk_remove'))}</button></div>`).join('') : esc(t('acct_pk_none'));
  },
  // Right after sign-up: offer Face ID / fingerprint once. The new session is
  // fresh, so no password is asked again. Shown only where the device has one.
  async _acctPkOffer(){
    if(!Account.passkeysSupported()) return false;
    try { const P = window.PublicKeyCredential; if(P.isUserVerifyingPlatformAuthenticatorAvailable && !(await P.isUserVerifyingPlatformAuthenticatorAvailable())) return false; } catch(e){}
    const box = document.querySelector('.acct-box'); if(!box) return false;
    box.innerHTML = `<div class="acct-title">${esc(t('acct_pk_offer_title'))}</div><p class="acct-hint">${esc(t('acct_created'))} ${esc(t('acct_pk_offer_text'))}</p>
      <div id="acct-msg" class="acct-msg" role="status"></div>
      <div class="acct-actions"><button type="button" class="btn btn-primary" data-click="App._acctPkAdd">${esc(t('acct_pk_add'))}</button>
      <button type="button" class="btn btn-secondary" data-click="App.openProfile">${esc(t('perm_not_now'))}</button></div>`;
    return true;
  },
  async _acctPkAdd(){
    const m = document.getElementById('acct-msg');
    const ua = navigator.userAgent || '', label = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : '';
    const r = await Account.addPasskey(label);
    if(Account.needsPassword(r)) return this._acctAskPw(() => this._acctPkAdd());
    if(r.ok){ Toast.show(t('acct_pk_added'), 'success', 6000); return this.acctPasskeys(); }
    if(m) m.textContent = t(r.why === 'unsupported' ? 'acct_pk_unsupported' : r.status === 0 && !r.why ? 'acct_offline' : 'acct_pk_failed');
  },
  async _acctPkRemove(id){
    const r = await Account.call('passkey-remove', { id });
    if(Account.needsPassword(r)) return this._acctAskPw(() => this._acctPkRemove(id));
    this.acctPasskeys();
  },
  // The server wants the current password before a sensitive change (the
  // login is older than a few minutes). Asked here, then the change runs again.
  _acctAskPw(then){
    const body = document.getElementById('fab-sheet-body'); if(!body) return;
    this._acctPwThen = then;
    // Asked again right after a password was given: that one was wrong.
    const wrong = Account._current && Account._current.until > Date.now(); Account._current = null;
    body.innerHTML = `<div style="padding:4px 20px 20px"><div class="acct-box"><div class="acct-title">${esc(t('acct_confirm_title'))}</div>
      <p class="acct-hint">${esc(t('acct_confirm_hint'))}</p>
      <input type="password" id="acct-curpw" autocomplete="current-password" placeholder="${esc(t('acct_password'))}" data-keydown="App._acctPwGo" data-keys="Enter">
      <div id="acct-msg" class="acct-msg" role="status">${wrong ? esc(t('acct_wrong_pw')) : ''}</div>
      <div class="acct-actions"><button type="button" class="btn btn-primary" data-click="App._acctPwGo">${esc(t('acct_confirm_go'))}</button>
      <button type="button" class="btn btn-secondary" data-click="App.openProfile">${esc(t('btn_cancel'))}</button></div></div></div>`;
    document.getElementById('fab-sheet-overlay')?.classList.add('open');
    setTimeout(() => document.getElementById('acct-curpw')?.focus(), 50);
  },
  async _acctPwGo(){
    const pw = document.getElementById('acct-curpw')?.value || '', m = document.getElementById('acct-msg');
    if(!pw){ if(m) m.textContent = t('acct_need_pw'); return; }
    if(m) m.textContent = t('acct_wait');
    await Account.confirmPassword(pw);
    const then = this._acctPwThen; this._acctPwThen = null;
    if(then) then();
  },
  acctLogoutAll(){
    this.confirm(t('acct_logout_all_title'), t('acct_logout_all_text'), async () => {
      const r = await Account.logoutAll();
      Toast.show(t(r.ok ? 'acct_logout_all_done' : 'acct_failed'), r.ok ? 'success' : 'error', 6000);
    }, t('acct_logout_all'), true, t('btn_cancel'));
  },
  async acctLogout(){ await Account.logout(); Toast.show(t('acct_out'), 'info', 4000); this.openProfile(); },
  acctPassword(){
    const box = document.querySelector('.acct-box'); if(!box) return;
    box.innerHTML = `<div class="acct-title">${esc(t('acct_change_pw'))}</div>
      <input type="password" id="acct-newpw" autocomplete="new-password" placeholder="${esc(t('acct_new_password'))}">
      <div id="acct-msg" class="acct-msg" role="status"></div>
      <div class="acct-actions"><button type="button" class="btn btn-primary" data-click="App._acctSavePw">${esc(t('btn_save'))}</button>
      <button type="button" class="btn btn-secondary" data-click="App.openProfile">${esc(t('btn_cancel'))}</button></div>`;
  },
  async _acctSavePw(){
    const pw = document.getElementById('acct-newpw')?.value || '', m = document.getElementById('acct-msg');
    if(pw.length < 8){ if(m) m.textContent = t('acct_short_pw'); return; }
    const n = await Account.leakedCount(pw);
    if(n > 0){ if(m) m.textContent = tf('acct_leaked_pw', { n: n.toLocaleString(state.settings.language || 'el') }); return; }
    const r = await Account.changePassword(pw);
    if(Account.needsPassword(r)) return this._acctAskPw(() => this._acctSavePwAs(pw));
    if(r.ok){ Toast.show(t('acct_pw_changed'), 'success'); this.openProfile(); } else if(m) m.textContent = t(r.status === 0 ? 'acct_offline' : 'acct_failed');
  },
  // After the current password was confirmed: the same change again.
  async _acctSavePwAs(pw){
    const r = await Account.changePassword(pw);
    if(Account.needsPassword(r)) return this._acctAskPw(() => this._acctSavePwAs(pw));
    if(r.ok){ Toast.show(t('acct_pw_changed'), 'success'); return this.openProfile(); }
    Toast.show(t(r.status === 0 ? 'acct_offline' : 'acct_failed'), 'error'); this.openProfile();
  },
  acctDelete(){
    this.confirm(t('acct_delete_title'), t('acct_delete_text'), () => this._acctDeleteNow(), t('confirm_yes_delete'), true, t('confirm_no'));
  },
  async _acctDeleteNow(){
    const r = await Account.deleteAccount();
    if(Account.needsPassword(r)) return this._acctAskPw(() => this._acctDeleteNow());
    Toast.show(t(r.ok ? 'acct_deleted' : 'acct_failed'), r.ok ? 'info' : 'error', 6000);
    this.openProfile();
  },
  // The owner's own screen: who has an account, and a one-time code for
  // someone who forgot their password (given to them by phone or in person).
  async acctAdmin(){
    const body = document.getElementById('fab-sheet-body'); if(!body) return;
    body.innerHTML = `<div style="padding:4px 20px 20px"><div style="font-weight:800;font-size:20px;margin-bottom:10px">${esc(t('acct_admin'))}</div>
      <input type="email" id="adm-email" placeholder="${esc(t('acct_email'))}" style="width:100%">
      <button type="button" class="btn btn-primary btn-full" style="margin-top:8px" data-click="App._acctAdminCode">${esc(t('acct_admin_code'))}</button>
      <div id="adm-out" class="acct-msg" style="font-size:16px"></div><div id="adm-list" class="settings-sub" style="margin-top:12px">…</div>
      <button type="button" class="btn btn-secondary btn-full" style="margin-top:12px" data-click="App.openProfile">${esc(t('rs_back'))}</button></div>`;
    const r = await Account.call('admin-users');
    const list = document.getElementById('adm-list'); if(!list) return;
    if(this._adminNeedsFaceId(r)) return;
    if(!r.ok){ list.textContent = t('acct_failed'); return; }
    const day = (x) => x ? new Date(x).toLocaleDateString() : '—';
    list.innerHTML = `<b>${esc(tf('acct_admin_count', { n: r.data.users.length }))}</b>` + r.data.users.map(u => `<div class="profile-row" style="margin-top:0"><span>${esc(u.email)}</span><span>${esc(day(u.saved || u.seen))} · ${Math.round((u.bytes || 0) / 1024)} KB</span></div>`).join('');
  },
  async _acctAdminCode(){
    const email = (document.getElementById('adm-email')?.value || '').trim(), out = document.getElementById('adm-out');
    if(!email) return;
    const r = await Account.call('admin-reset', { email });
    if(this._adminNeedsFaceId(r, email)) return;
    if(out) out.innerHTML = r.ok ? `${esc(t('acct_admin_code_is'))} <b style="font-size:22px;letter-spacing:2px">${esc(r.data.code)}</b> · ${esc(t('acct_admin_valid'))}` : esc(t(r.status === 404 ? 'acct_admin_none' : 'acct_failed'));
  },
  // The admin tools open only from a Face ID login (and a reset code only
  // within minutes of it). Says so, with the button that does it.
  _adminNeedsFaceId(r, email){
    if(!(r && r.status === 403 && r.data && r.data.error === 'face id required')) return false;
    this._adminPending = email || null;
    const box = document.getElementById('adm-list'); if(!box) return true;
    box.innerHTML = `<p class="acct-hint">${esc(t('acct_admin_faceid'))}</p><div id="adm-msg" class="acct-msg" role="status"></div>
      <button type="button" class="btn btn-primary btn-full" data-click="App._acctAdminFaceId">${esc(t('acct_pk_login'))}</button>`;
    return true;
  },
  async _acctAdminFaceId(){
    const m = document.getElementById('adm-msg'); if(m) m.textContent = t('acct_wait');
    const r = await Account.reauthPasskey();
    if(!r.ok){ const n = document.getElementById('adm-msg'); if(n) n.textContent = t(r.why === 'unsupported' ? 'acct_pk_unsupported' : r.status === 401 ? 'acct_pk_unknown' : 'acct_pk_failed'); return; }
    const email = this._adminPending; this._adminPending = null;
    await this.acctAdmin();
    if(email){ const i = document.getElementById('adm-email'); if(i) i.value = email; this._acctAdminCode(); }
  },
  // Which version is this, and is a newer one up? The phone may keep the old
  // page until it is closed and opened again; this says so instead of leaving
  // the person guessing.
  async _checkBuild(inSheet){
    if(!APP_BUILD || typeof fetch !== 'function') return;
    let latest = '';
    try{ const r = await fetch('version.json?x=' + Date.now(), { cache: 'no-store' }); if(r.ok) latest = String((await r.json()).build || ''); }catch(e){ return; }
    if(!latest || latest === APP_BUILD) return;
    const box = inSheet && document.getElementById('profile-build');
    if(box) box.innerHTML = `${esc(t('build_label'))} ${esc(APP_BUILD)} · <button type="button" class="photo-link" data-click="UI.reload">${esc(t('build_new'))} — ${esc(t('build_reload'))}</button>`;
    else if(!inSheet) Toast.show(t('build_new'), 'info', 12000, { label: t('build_reload'), run: () => location.reload() });
  },
  nav(screen){
    this.fabClose();
    this.destroyMaps();
    const from = this._navFrom || this._navKey(state.currentScreen);
    document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active', 'slide-l', 'slide-r'));
    document.querySelectorAll('.nav-btn').forEach(b=>b.classList.remove('active'));
    const el = document.getElementById('screen-'+screen);
    el.classList.add('active');
    // The route is a view of the schedule: its tab is the schedule's.
    this._navActive(screen);
    // A screen to the right of the last one in the bottom bar comes in from the right, and back.
    const order = ['home', 'schedule-day', 'schedule-week', 'students', 'settings'];
    const a = order.indexOf(from), b = order.indexOf(this._navKey(screen));
    if(a >= 0 && b >= 0 && a !== b && el.offsetWidth >= 0) el.classList.add(b > a ? 'slide-r' : 'slide-l');
    state.currentScreen = screen;
    this.updateNavLabels();
    this._flipOff = true;                      // a screen drawn afresh: nothing glides from where it was last time
    try{ this['render'+screen.charAt(0).toUpperCase()+screen.slice(1)](); }
    finally{ this._flipOff = false; }
  },
  _navKey(screen){
    return (screen === 'schedule' || screen === 'route')
      ? 'schedule-' + ((state.scheduleMode === 'day' || state.scheduleMode === 'errands') ? 'day' : 'week') : screen;
  },

  // ---- THEME (light / dark / system) ----
  applyTheme(){
    const theme = (state.settings && state.settings.theme) || 'system';
    const root = document.documentElement;
    if(theme==='system') delete root.dataset.theme; // let @media (prefers-color-scheme) decide
    else root.dataset.theme = theme;
    const isDark = theme==='dark' || (theme==='system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const meta = document.querySelector('meta[name="theme-color"]');
    if(meta) meta.setAttribute('content', isDark ? '#14141c' : '#f7f6f3');
  },

  setTheme(theme){
    state.settings.theme = theme;
    Storage.saveSettings(state.settings);
    this.applyTheme();
  },

  // ---- NOTIFICATIONS (tell the user the schedule is ready without making
  // them stare at a blocking overlay) ----
  async requestNotifyPermission(){
    if(typeof Notification==='undefined') return false;
    if(Notification.permission==='granted') return true;
    if(Notification.permission==='denied') return false;
    try{ return (await Notification.requestPermission())==='granted'; }catch(e){ return false; }
  },

  // ---- REMINDERS ----------------------------------------------------------
  // A web app cannot wake itself once closed without a push server that would
  // hold the person's schedule. Two ways that need none:
  //  · the phone's own calendar, which reminds even with the app closed
  //    (buildICS / exportCalendar), and
  //  · a notification REMIND_MIN before each stop while the app is open or in
  //    the background (scheduleReminders).
  REMIND_MIN: 15,
  // How long before an appointment to remind: the person's choice, 15′ unless set.
  remindMin(){ const v = Number(state.settings && state.settings.remindMin); return v >= 5 && v <= 1440 ? v : this.REMIND_MIN; },
  _icsText(x){ return String(x || '').replace(/\\/g, '\\\\').replace(/([,;])/g, '\\$1').replace(/\r?\n/g, '\\n'); },
  buildICS(items, dateISO, alarmMin){
    const ymd = dateISO.replace(/-/g, '');
    const hm = (t) => t.replace(':', '') + '00';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RoutePal//EN', 'CALSCALE:GREGORIAN'];
    for(const x of items){
      if(!x.time || x.done) continue;
      const end = x.end || Scheduler.toTime(Scheduler.toMin(x.time) + 30);
      lines.push('BEGIN:VEVENT', `UID:${ymd}-${hm(x.time)}-${String(x.id).replace(/[^\w-]/g, '')}@routepal`, `DTSTAMP:${stamp}`,
        `DTSTART:${ymd}T${hm(x.time)}`, `DTEND:${ymd}T${hm(end)}`, `SUMMARY:${this._icsText(x.title)}`);
      if(x.address) lines.push(`LOCATION:${this._icsText(x.address)}`);
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${this._icsText(x.title)}`,
        `TRIGGER:-PT${Number(alarmMin) || this.remindMin()}M`, 'END:VALARM', 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  },

  /**
   * The week as repeating events for the phone's calendar: one event per
   * appointment, weekly (every 2 or 4 weeks for clients on that rhythm), each
   * with a reminder. Imported once, the calendar reminds with the app closed
   * until the week changes. UIDs are stable, so importing again updates.
   */
  buildWeekICS(alarmMin, fromISO){
    const pad = (n) => String(n).padStart(2, '0');
    const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const monday = Cadence.monday(fromISO || this.todayISO());
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const hm = (x) => x.replace(':', '') + '00';
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RoutePal//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:RoutePal'];
    for(const d of [1, 2, 3, 4, 5, 6, 7]){
      for(const sl of (state.schedule[d] || [])){
        const st = (state.students || []).find(s => s.id === sl.studentId);
        const every = Cadence.of(st);
        // The first date on this weekday, from this week on, that is one of the client's weeks.
        let date = new Date(monday); date.setDate(date.getDate() + d - 1);
        for(let k = 0; k < every && st && !Cadence.onWeek(st, iso(date)); k++) date.setDate(date.getDate() + 7);
        const ymd = iso(date).replace(/-/g, '');
        lines.push('BEGIN:VEVENT', `UID:week-${String(sl.studentId).replace(/[^\w-]/g, '')}-${d}-${hm(sl.start)}@routepal`, `DTSTAMP:${stamp}`,
          `DTSTART:${ymd}T${hm(sl.start)}`, `DTEND:${ymd}T${hm(sl.end)}`,
          `RRULE:FREQ=WEEKLY${every > 1 ? ';INTERVAL=' + every : ''}`, `SUMMARY:${this._icsText(sl.studentName || (st && st.name) || '')}`);
        if(sl.address) lines.push(`LOCATION:${this._icsText(sl.address)}`);
        lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${this._icsText(sl.studentName || '')}`,
          `TRIGGER:-PT${Number(alarmMin) || this.remindMin()}M`, 'END:VALARM', 'END:VEVENT');
      }
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  },

  async exportWeekCalendar(){
    const n = Object.values(state.schedule || {}).reduce((a, d) => a + (d || []).length, 0);
    if(!n){ Toast.show(t('cal_nothing'), 'info'); return; }
    const text = this.buildWeekICS(this.remindMin());
    const name = 'routepal-week.ics';
    try{
      const file = (typeof File === 'function') ? new File([text], name, { type: 'text/calendar' }) : null;
      if(file && navigator.canShare && navigator.canShare({ files: [file] })){ await navigator.share({ files: [file], title: 'RoutePal' }); Toast.show(tf('cal_week_saved', { n }), 'success', 7000); return; }
    }catch(e){ if(e && e.name === 'AbortError') return; }
    const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    Toast.show(tf('cal_week_saved', { n }), 'success', 7000);
  },

  async exportCalendar(){
    const date = this.todayISO();
    const items = this._todayAgenda().filter(x => x.time && !x.done);
    if(!items.length){ Toast.show(t('cal_nothing'), 'info'); return; }
    const text = this.buildICS(items, date, this.remindMin());
    const name = `routepal-${date}.ics`;
    try{
      const file = (typeof File === 'function') ? new File([text], name, { type: 'text/calendar' }) : null;
      if(file && navigator.canShare && navigator.canShare({ files: [file] })){ await navigator.share({ files: [file], title: 'RoutePal' }); return; }
    }catch(e){ if(e && e.name === 'AbortError') return; }
    const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
    const a = document.createElement('a'); a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
    Toast.show(tf('cal_saved', { n: items.length }), 'success', 6000);
  },

  // Say what the permission is for BEFORE the browser asks; the browser's
  // own question says nothing about why.
  enableReminders(){
    const go = () => this._enableRemindersNow();
    if(typeof Notification !== 'undefined' && Notification.permission === 'default')
      return this.confirm(t('perm_notify_title'), t('perm_notify_text'), go, t('perm_continue'), false, t('perm_not_now'));
    return go();
  },
  async _enableRemindersNow(){
    const ok = await this.requestNotifyPermission();
    Toast.show(t(ok ? 'remind_on' : 'remind_denied'), ok ? 'success' : 'error', 6000);
    if(ok) this.scheduleReminders();
    if(state.currentScreen === 'home') this.renderHome();
  },

  // One timer per stop still ahead today (up to 12 hours out), replaced each
  // time the day changes. Nothing is set without permission.
  scheduleReminders(now){
    (this._remindTimers || []).forEach(clearTimeout);
    this._remindTimers = [];
    if(typeof Notification === 'undefined' || Notification.permission !== 'granted') return 0;
    const d = now || new Date(), nowMin = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    for(const x of this._todayAgenda()){
      if(!x.time || x.done) continue;
      const wait = (Scheduler.toMin(x.time) - this.remindMin() - nowMin) * 60000;
      if(wait <= 0 || wait > 12 * 3600000) continue;
      this._remindTimers.push(setTimeout(() => this._remind(x), wait));
    }
    // With the compute server, the same reminders also come with the app
    // closed: the server is told only WHEN (and an opaque key per stop); what
    // each one says stays on the phone, in IndexedDB, where the service
    // worker reads it at the moment the notification is shown.
    try{ if(Remote.available() && VAPID_PUBLIC) this._pushReminders(d); }catch(e){}
    return this._remindTimers.length;
  },
  async _pushReminders(d){
    const base = new Date(d); base.setHours(0, 0, 0, 0);
    const items = [], texts = {};
    for(const x of this._todayAgenda()){
      if(!x.time || x.done) continue;
      const at = base.getTime() + (Scheduler.toMin(x.time) - this.remindMin()) * 60000;
      if(at <= d.getTime() || at - d.getTime() > 24 * 3600000) continue;
      const k = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
      texts[k] = { title: tf('remind_title', { min: this.remindMin(), name: x.title }),
        body: [x.time, x.address].filter(Boolean).join(' · '), tag: 'rp-' + x.id };
      items.push({ t: at, k });
    }
    await RemindStore.replace(texts);
    const push = await Remote._push();
    if(!push) return;
    await fetch(Remote._url('/reminders'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ push, items, fallback: { title: tf('remind_title', { min: this.remindMin(), name: '' }).replace(/[:\s]+$/, '') } }) });
  },
  _remind(x){
    const title = tf('remind_title', { min: this.remindMin(), name: x.title });
    const opts = { body: [x.time, x.address].filter(Boolean).join(' · '), icon: 'icon-192.png', tag: 'rp-' + x.id };
    try{
      if(navigator.serviceWorker && navigator.serviceWorker.ready)
        navigator.serviceWorker.ready.then(r => r.showNotification(title, opts)).catch(() => { new Notification(title, opts); });
      else new Notification(title, opts);
    }catch(e){}
  },

  notifyScheduleReady(){
    if(typeof Notification==='undefined' || Notification.permission!=='granted') return;
    // Only bother if the user isn't already looking at the app — the
    // floating progress banner already told them while it was running.
    if(typeof document!=='undefined' && !document.hidden) return;
    try{ new Notification(t('notif_schedule_ready_title'), { body: t('notif_schedule_ready_body'), icon:'icon-192.png' }); }catch(e){}
  },

  updateNavLabels(){
    const L = getLabels();
    const el = document.getElementById('nav-clients-label');
    if(el) el.textContent = L.clients;
    const map = {
      'nav-home-label':'nav_home','nav-day-label':'mode_day','nav-week-label':'mode_week','nav-fab-label':'fab_new','nav-schedule-label':'nav_schedule','nav-route-label':'nav_route','nav-settings-label':'nav_settings',
      'drawer-student-title':'drawer_new_prefix','drawer-student-cancel-btn':'btn_cancel','drawer-student-save-btn':'btn_save',
      'drawer-block-title':'block_drawer_title','drawer-block-cancel-btn':'btn_cancel','drawer-block-save-btn':'btn_save',
      'confirm-title':'confirm_title','confirm-cancel-btn':'btn_cancel','confirm-ok-btn':'btn_delete',
      'sched-phase':'debug_calc_prefix','sched-sub':'common_please_wait',
      'rs-cancel-btn':'btn_cancel','send-cancel-btn':'btn_cancel','send-copy-btn':'send_copy','send-title':'send_title',
    };
    for(const [id,key] of Object.entries(map)){
      const e = document.getElementById(id);
      if(e) e.textContent = t(key);
    }
  },

  // ---- SCHEDULER ----
  runScheduler(){
    if(state.students.length===0) return;
    const result = Scheduler.run(state.students, state.settings, state.coords);
    state.scheduleAttempts = [result];
    state.scheduleAttemptIdx = 0;
    state.scheduleOptimized = false;
    state.scheduleKmBefore = null;
    state.scheduleKmAfter = null;
    state.schedule = result.schedule;
    state.schedulerResult = result;
    state.routeResults = {};
    Storage.saveSchedule(state.schedule);
    return result;
  },

  switchAttempt(idx){
    state.scheduleAttemptIdx = idx;
    const r = state.scheduleAttempts[idx];
    state.schedule = r.schedule;
    state.schedulerResult = r;
    state.routeResults = {};
    state.scheduleOptimized = false;
    state.scheduleKmBefore = null;
    state.scheduleKmAfter = null;
    Storage.saveSchedule(state.schedule);
    this.renderSchedule();
  },

  // How many lessons a schedule actually places. The primary objective —
  // a shorter week that teaches fewer people is not an improvement.
  _countPlaced(schedule){
    if(!schedule) return 0;
    // Scheduler.countTotal, not a raw slot count: a group block of three is
    // three lessons placed, so the ratchet cannot trade a group away for a
    // shorter drive and call it an improvement.
    try{ return Scheduler.countTotal(schedule); }catch(e){ return 0; }
  },

  // Strictly better = more lessons placed, or the same number in fewer km.
  // The 0.1 km deadband stops two effectively identical schedules from
  // swapping places on rounding noise.
  _isBetterSchedule(a, b){
    if(!b) return true;
    if(a.placed !== b.placed) return a.placed > b.placed;
    return a.km < b.km - 0.1;
  },

  // Is the schedule currently on screen still a legal answer to the CURRENT
  // students and settings? Only then may it be used as a floor for a rerun —
  // otherwise a rerun after editing availability would be pinned to a schedule
  // that is no longer valid.
  _scheduleStillValid(schedule, students){
    if(!schedule || this._countPlaced(schedule) === 0) return false;
    students = students || state.students;
    const ids = new Set(students.map(s=>s.id));
    for(const d of Object.keys(schedule)){
      for(const sl of (schedule[d]||[])){
        // References a deleted student — stale by definition.
        if(!ids.has(sl.studentId)) return false;
      }
    }
    try{
      return Scheduler.verifySchedule(schedule, students, state.settings).length === 0;
    }catch(e){ return false; }
  },

  // Real road km for a schedule, falling back to the straight-line estimate.
  // Both sides of a comparison must go through the same function or the
  // comparison is meaningless.
  // ---- KILOMETRES THAT FOLLOW THE SCHEDULE ----
  //
  // The week's kilometres used to be a number stored at the end of a full
  // calculation, and the Route screen kept a stored road route per day. Neither
  // remembered WHICH schedule it was computed for, so a hand swap, a move, a
  // filled gap or a break left both showing the old figures — while the
  // lessons on screen were the new ones.
  //
  // Wiring a recalculation into every place that changes the schedule does not
  // work: there are five today, and the sixth will forget. Instead each stored
  // result carries a fingerprint of what it was computed from, and is used only
  // while the schedule still matches it.

  _placeKey(id){
    const c = state.coords && state.coords[id];
    return (c && Number.isFinite(c.lat) && Number.isFinite(c.lon))
      ? `${c.lat.toFixed(4)},${c.lon.toFixed(4)}` : '?';
  },

  /** What one day's route depends on: who, when, and where they live. */
  dayKey(day){
    const slots = ((state.schedule || {})[day] || []).slice()
      .sort((a,b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start));
    return slots.map(x => `${x.studentId}@${x.start}-${x.end}@${this._placeKey(x.studentId)}`).join(',')
      + '|home:' + this._placeKey('home');
  },

  // What decides the plain placement: the clients (times, lengths, places) and
  // the working hours. Same input, same range of "before".
  _planInputKey(students){
    const st = state.settings || {}, c = state.coords || {};
    const pick = (x) => [x.id, x.address, x.lessonDuration, x.lessonsPerWeek, x.durations, x.pairedWith, x.mergeMode, x.availability, c[x.id] && [c[x.id].lat, c[x.id].lon]];
    const str = JSON.stringify([(students || []).map(pick), st.workDays, st.dayHours, st.travelMargin, st.homeAddress, c.home && [c.home.lat, c.home.lon]]);
    let h = 5381; for(let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
    return h.toString(36) + ':' + str.length;
  },

  scheduleKey(){
    return Object.keys(state.schedule || {}).sort().map(d => d + ':' + this.dayKey(d)).join('||');
  },

  /** A stored road route for a day, but only if the day is still what it was. */
  routeFor(day){
    const rr = state.routeResults && state.routeResults[day];
    return (rr && rr._key === this.dayKey(day)) ? rr : null;
  },

  /**
   * The week's kilometres for the schedule as it is NOW.
   *
   * Returns at once: the straight-line figure, which is always about the
   * current schedule, or the road figure if it has already been worked out for
   * exactly this schedule. If it has not, the road figure is fetched in the
   * background and the screen redrawn when it lands.
   */
  currentKm(){
    const key = this.scheduleKey();
    const c = state._kmCache;
    if(c && c.key === key) return c;
    this._scheduleKmRefresh(key);
    return { key, km: this._estimateTotalKm(state.schedule || {}), real: false };
  },

  _scheduleKmRefresh(key){
    if(state._kmPending === key) return;
    state._kmPending = key;
    clearTimeout(this._kmTimer);
    // A short delay so a run of quick changes asks the road service once, not
    // once per change.
    this._kmTimer = setTimeout(async () => {
      let km;
      try{ km = await this._kmOf(state.schedule || {}); }
      catch(e){ km = this._estimateTotalKm(state.schedule || {}); }
      if(state._kmPending === key) state._kmPending = null;
      // The schedule changed while the road figure was on its way: it answers a
      // question nobody is asking any more, and a newer refresh owns the screen.
      if(this.scheduleKey() !== key) return;
      state._kmCache = { key, km, real: true };
      state.scheduleKmBefore = km;
      if(state.currentScreen === 'home') this.renderHome();
    }, 350);
  },

  async _kmOf(schedule){
    try{ return await this._estimateTotalKmReal(schedule); }
    catch(e){ return this._estimateTotalKm(schedule); }
  },

  // Straight-line ("as the crow flies") estimate — instant, no network. Used as
  // an immediate placeholder and as the per-day fallback when OSRM is
  // unreachable for _estimateTotalKmReal below.
  _estimateTotalKm(schedule){
    const homeC = state.coords['home'] || Scheduler.coordsHash(state.settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα');
    let total = 0;
    for(const day of Object.keys(schedule)){
      const slots = schedule[day];
      if(!slots.length) continue;
      let prev = homeC;
      let prevSl = null;
      for(const sl of slots){
        const c = state.coords[sl.studentId] || Scheduler.coordsHash(sl.address);
        const sameLocation = prevSl && (prevSl.studentId === sl.studentId ||
          (prevSl.groupCode && prevSl.groupCode === sl.groupCode));
        if(!sameLocation) total += Router.estimateKm(prev, c);
        prev = c;
        prevSl = sl;
      }
      total += Router.estimateKm(prev, homeC);
    }
    return total;
  },

  // Real driving-distance total (home → first lesson → … → last lesson → home,
  // for every work day, summed for the week) using OSRM's road network — the
  // same source of truth as the Route screen, so this matches what you'd see
  // in Google Maps/Waze instead of a straight-line guess. One matrix request
  // per day (home + that day's unique stop locations); any day whose request
  // fails falls back to the straight-line estimate for just that day, so a
  // single network hiccup never blanks out the whole week's total.
  async _estimateTotalKmReal(schedule){
    // The week's km is the sum of each day's km, exactly as the week view shows
    // it per day and as the planner prices it (Scheduler.dayKm: the road
    // matrix in use, each drive at the time it is made, so rush hour and quiet
    // hours as the plan has them). Summed here a second way, without the time
    // of day, Home and the week view showed one week as two different numbers.
    let total = 0;
    for(const day of Object.keys(schedule)){
      const slots = (schedule[day] || []).slice().sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
      if(slots.length) total += Scheduler.dayKm(slots, Number(day), state.settings);
    }
    return total;
  },

  // Opens a clean printable view of the full weekly schedule in a new tab and
  // triggers the browser's print dialog — user picks "Save as PDF" there.
  // Builds and downloads a real .pdf file directly (jsPDF), instead of opening a
  // print dialog — window.print() from a JS-opened window is unreliable on iOS,
  // especially when the app is installed as a standalone PWA (no browser chrome
  // to offer "Save as PDF" from), so it often looked like nothing happened.
  // Builds and downloads a real .pdf file directly, instead of opening a print
  // dialog — window.print() from a JS-opened window is unreliable on iOS,
  // especially when the app is installed as a standalone PWA (no browser chrome
  // to offer "Save as PDF" from), so it often looked like nothing happened.
  //
  // Renders the schedule as real HTML (so Greek text uses the browser's own
  // fonts correctly — jsPDF's built-in fonts don't support Greek glyphs at all),
  // rasterizes it with html2canvas, then slices that image across as many A4
  // pages as needed inside a jsPDF document and triggers a native download.
  // jsPDF and html2canvas together are ~550KB — more than the app itself — and
  // are used by exactly one button. Loading them eagerly in <head> made every
  // cold start pay for a feature most sessions never touch. Fetched on first
  // use instead, then cached by the browser for the rest of the session.
  _pdfLibsPromise: null,
  loadPdfLibs(){
    if(typeof jspdf !== 'undefined' && jspdf.jsPDF && typeof html2canvas !== 'undefined'){
      return Promise.resolve();
    }
    if(this._pdfLibsPromise) return this._pdfLibsPromise; // a second click must not load them twice
    // Loaded with an integrity hash, like the ones in the head. A CDN is a
    // single point at which somebody else's code can be swapped for something
    // that reads every student's name and address out of localStorage; the hash
    // means the browser refuses anything but the exact bytes published for
    // these versions. Bump the hash whenever the version is bumped — a stale
    // one blocks the file outright, which is the correct failure but an
    // unhelpful one to debug.
    const SRI = {
      'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js':
        'sha384-JcnsjUPPylna1s1fvi1u12X5qjY5OL56iySh75FdtrwhO/SWXgMjoVqcKyIIWOLk',
      'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js':
        'sha384-ZZ1pncU3bQe8y31yfZdMFdSpttDoPmOZg2wguVK9almUodir1PghgT0eY7Mrty8H',
    };
    const script = (src) => new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      if(SRI[src]){ el.integrity = SRI[src]; el.crossOrigin = 'anonymous'; }
      el.onload = resolve;
      el.onerror = () => reject(new Error('failed to load ' + src));
      document.head.appendChild(el);
    });
    this._pdfLibsPromise = Promise.all(Object.keys(SRI).map(script))
    .catch(err => {
      this._pdfLibsPromise = null; // allow a retry after a transient failure
      throw err;
    });
    return this._pdfLibsPromise;
  },

  // Hand the finished PDF to the person the way their device expects. Phones
  // and tablets get the share sheet (Save to Files, WhatsApp, Print…): a
  // download from an app on the home screen often goes nowhere on iOS. Else a
  // plain download, with a real file name and .pdf at the end.
  async _deliverPdf(blob, fileName){
    const pdf = new Blob([blob], { type: 'application/pdf' });
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches;
    try{
      const file = typeof File === 'function' ? new File([pdf], fileName, { type: 'application/pdf' }) : null;
      if(coarse && file && navigator.canShare && navigator.canShare({ files: [file] })){
        await navigator.share({ files: [file], title: fileName });
        Toast.show(t('toast_pdf_downloaded'), 'success');
        return;
      }
    }catch(e){
      if(e && e.name === 'AbortError') return;        // closed the share sheet: nothing to say
    }
    const url = URL.createObjectURL(pdf);
    const a = document.createElement('a');
    a.href = url; a.download = fileName; a.rel = 'noopener'; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    Toast.show(t('toast_pdf_downloaded'), 'success');
  },

  async printSchedule(){
    if(!Plans.need('pdf')) return;
    Toast.show(t('toast_pdf_generating'),'info');
    try{
      await this.loadPdfLibs();
    }catch(e){
      Toast.show(t('toast_pdf_lib_failed'),'error'); return;
    }
    if(typeof jspdf === 'undefined' || !jspdf.jsPDF || typeof html2canvas === 'undefined'){
      Toast.show(t('toast_pdf_lib_failed'),'error'); return;
    }
    const teacherName = state.settings.teacherName || 'RoutePal';
    const avatarColors=['#059669','#7c3aed','#d97706','#db2777','#ca8a04','#0891b2','#16a34a','#9333ea','#c2410c','#0284c7'];
    const dateLocale = curLang()==='el'?'el-GR':curLang();
    const genDate = new Date().toLocaleDateString(dateLocale,{weekday:'long',year:'numeric',month:'long',day:'numeric'});

    // A4 at 760 css px wide. Each page is rendered on its own, so nothing is
    // ever cut in half by a page edge: the rows are measured first and
    // packed into pages (see _pdfPack).
    const PAGE_W = 760, PAGE_H = Math.round(760 * 841.89 / 595.28);
    const css = this._pdfCss();
    const made = [];
    try{
      // The week at a glance, on its side like a school timetable: one page.
      const doc = new jspdf.jsPDF({unit:'pt', format:'a4', orientation:'landscape', compress:true});
      const el = document.createElement('div');
      el.style.cssText = `position:absolute;left:-9999px;top:0;width:${PAGE_H}px;height:${PAGE_W}px;box-sizing:border-box;background:#fff;padding:28px 32px;font-family:-apple-system,BlinkMacSystemFont,"DM Sans","Segoe UI",Arial,sans-serif;color:#1c1c2e;overflow:hidden`;
      el.innerHTML = `<style>${css}</style>` + this._pdfGrid(teacherName, genDate, avatarColors, PAGE_W - 56) +
        `<div class="pdf-footer">RoutePal ${esc(App.VERSION)} · ${esc(genDate)}</div>`;
      document.body.appendChild(el); made.push(el);
      const canvas = await html2canvas(el, {scale:2, backgroundColor:'#ffffff', useCORS:true});
      doc.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, doc.internal.pageSize.getWidth(), doc.internal.pageSize.getHeight());
      const safeTeacher = teacherName.replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-+|-+$/g,'') || 'routepal';
      // Latin letters only: with Greek ones in it Chrome drops the name and
      // saves a file called "download", with no .pdf for the phone to open.
      const G = { α:'a',β:'v',γ:'g',δ:'d',ε:'e',ζ:'z',η:'i',θ:'th',ι:'i',κ:'k',λ:'l',μ:'m',ν:'n',ξ:'x',ο:'o',π:'p',ρ:'r',σ:'s',ς:'s',τ:'t',υ:'y',φ:'f',χ:'ch',ψ:'ps',ω:'o' };
      const latin = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[α-ω]/g, c => G[c] || '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const fileName = `${latin(safeTeacher) || 'RoutePal'}-${latin(t('print_title')) || 'schedule'}-${new Date().toISOString().slice(0, 10)}.pdf`;
      await this._deliverPdf(doc.output('blob'), fileName);
    }catch(e){
      console.error('PDF generation failed:', e);
      Toast.show(t('toast_pdf_lib_failed'),'error');
    }finally{
      for(const el of made) try{ document.body.removeChild(el); }catch(e){}
    }
  },

  // The week as a timetable: a column per working day, the hours down the
  // side, every appointment a block where it falls and as tall as it lasts.
  // `innerH` is the height available inside the page's padding.
  _pdfGrid(teacherName, genDate, colours, innerH){
    const st = state.settings, days = st.workDays || [];
    const byDay = Object.fromEntries(days.map(d => [d, this._mergeConsecutiveRouteStops((state.schedule[d] || []).slice()
      .sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start)))]));
    let lo = 24 * 60, hi = 0;
    for(const d of days) for(const sl of byDay[d]){ lo = Math.min(lo, Scheduler.toMin(sl.start)); hi = Math.max(hi, Scheduler.toMin(sl._mergedEnd || sl.end)); }
    if(hi <= lo){ lo = 9 * 60; hi = 17 * 60; }
    lo = Math.floor(lo / 60) * 60; hi = Math.ceil(hi / 60) * 60;
    const HEAD = 54, DAYHEAD = 30, FOOT = 30;
    const gridH = innerH - HEAD - DAYHEAD - FOOT, ppm = gridH / (hi - lo);
    const y = (m) => ((m - lo) * ppm).toFixed(1);
    const tint = (hex) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},.13)`; };
    const hours = []; for(let h = lo; h <= hi; h += 60) hours.push(h);
    const col = (d) => {
      const raw = state.schedule[d] || [];
      const km = raw.length ? Scheduler.dayKm(raw.slice().sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start)), d, st) : 0;
      const blocks = byDay[d].map(sl => {
        const s0 = Scheduler.toMin(sl.start), e0 = Scheduler.toMin(sl._mergedEnd || sl.end), h = (e0 - s0) * ppm - 2;
        const c = colours[(sl.color || 0) % colours.length];
        const time = `${esc(sl.start)}–${esc(sl._mergedEnd || sl.end)}`;
        // a short block has room for one line: the name, with the start time
        return `<div class="pdf-g-block" style="top:${y(s0)}px;height:${Math.max(12, h).toFixed(1)}px;border-left-color:${c};background:${tint(c)}">
          ${h >= 30 ? `<div class="pdf-g-time">${time}</div><div class="pdf-g-name">${esc(sl.studentName)}</div>`
                    : `<div class="pdf-g-name"><span class="pdf-g-time">${esc(sl.start)}</span> ${esc(sl.studentName)}</div>`}
        </div>`;
      }).join('');
      return `<div class="pdf-g-col">
        <div class="pdf-g-dayhead" style="height:${DAYHEAD}px"><b>${esc(DAYS_FULL[d])}</b><span>${raw.length ? `${raw.length} · ${km.toFixed(1)} km` : '—'}</span></div>
        <div class="pdf-g-body" style="height:${gridH.toFixed(1)}px">
          ${hours.map(h => `<div class="pdf-g-line" style="top:${y(h)}px"></div>`).join('')}${blocks}
        </div></div>`;
    };
    return `<div class="pdf-header pdf-header-slim" style="height:${HEAD - 14}px;margin-bottom:14px;align-items:center">
        <div><div class="pdf-brand" style="font-size:20.5px">Route<b>Pal</b> <span class="pdf-g-sub">${esc(t('print_h1_sub'))}</span></div></div>
        <div class="pdf-meta"><strong>${esc(teacherName)}</strong>${esc(genDate)}</div></div>
      <div class="pdf-g">
        <div class="pdf-g-axis" style="padding-top:${DAYHEAD}px;height:${gridH.toFixed(1)}px">
          ${hours.map(h => `<div class="pdf-g-hour" style="top:${(Number(y(h)) + DAYHEAD - 6).toFixed(1)}px">${Scheduler.toTime(h)}</div>`).join('')}
        </div>
        ${days.map(col).join('')}
      </div>`;
  },

  _pdfCss(){
    return `
        .pdf-header{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #1c1c2e;padding-bottom:14px;margin-bottom:6px}
        .pdf-header-slim{border-bottom-width:1px;padding-bottom:8px;margin-bottom:0}
        .pdf-header-slim .pdf-brand{font-size:16.5px}
        .pdf-brand{font-size:24px;font-weight:800;letter-spacing:-.02em}
        .pdf-brand b{color:#059669}
        .pdf-brand-sub{font-size:14px;color:#64748b;margin-top:2px;font-weight:500}
        .pdf-meta{text-align:right;font-size:13px;color:#64748b;line-height:1.6}
        .pdf-meta strong{color:#1c1c2e;font-size:15px;display:block;font-weight:700}
        .pdf-stats{display:flex;gap:10px;padding:18px 0 10px}
        .pdf-stat{flex:1;background:#f7f6f3;border-radius:10px;padding:10px 14px;text-align:center}
        .pdf-stat-val{font-size:20.5px;font-weight:800;color:#1c1c2e}
        .pdf-stat-label{font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-top:2px;font-weight:600}
        .pdf-dayhead{margin-top:14px;font-size:15px;background:#1c1c2e;color:#fff;padding:7px 12px;border-radius:8px 8px 0 0;display:flex;justify-content:space-between;align-items:center}
        .pdf-dayhead b{font-weight:700}
        .pdf-dayhead span{color:#a7f3d0;font-weight:500;font-size:13px}
        .pdf-empty{color:#64748b;font-size:14px;padding:5px 0;text-align:center;font-style:italic;flex:1}
        .pdf-slot{display:flex;align-items:center;gap:12px;padding:9px 12px;border:1px solid #e2e0da;border-top:none}
        .pdf-slot.pdf-last{border-radius:0 0 8px 8px}
        .pdf-slot-color{width:4px;align-self:stretch;border-radius:2px;flex-shrink:0;min-height:28px}
        .pdf-slot-time{font-weight:700;font-size:14px;color:#1c1c2e;width:92px;flex-shrink:0}
        .pdf-slot-info{flex:1;min-width:0}
        .pdf-slot-name{font-weight:700;font-size:15px;display:flex;align-items:center;gap:6px}
        .pdf-slot-meta{font-size:13px;color:#64748b;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .pdf-slot-drive{font-size:13px;color:#64748b;white-space:nowrap;flex-shrink:0}
        .pdf-badge{font-size:9px;font-weight:700;padding:1px 6px;border-radius:8px;background:#d1fae5;color:#047857;text-transform:uppercase;letter-spacing:.03em}
        .pdf-badge.pdf-lock{background:#e2e8f0;color:#334155}
        .pdf-g{display:flex;gap:6px;position:relative}
        .pdf-g-sub{font-size:14px;color:#64748b;font-weight:500;letter-spacing:0;margin-left:8px}
        .pdf-g-axis{width:40px;flex-shrink:0;position:relative}
        .pdf-g-hour{position:absolute;right:4px;font-size:12px;color:#64748b}
        .pdf-g-col{flex:1 1 0;min-width:0}
        .pdf-g-dayhead{box-sizing:border-box;background:#1c1c2e;color:#fff;border-radius:6px 6px 0 0;padding:0 8px;display:flex;justify-content:space-between;align-items:center;font-size:14px}
        .pdf-g-dayhead span{color:#a7f3d0;font-size:12px;white-space:nowrap}
        .pdf-g-body{position:relative;border:1px solid #e2e0da;border-top:none;border-radius:0 0 6px 6px;overflow:hidden}
        .pdf-g-line{position:absolute;left:0;right:0;border-top:1px solid #f0efe9}
        .pdf-g-block{position:absolute;left:3px;right:3px;box-sizing:border-box;border-left:3px solid #059669;border-radius:4px;padding:2px 5px;overflow:hidden}
        .pdf-g-time{font-size:9px;font-weight:700;color:#334155}
        .pdf-g-name{font-size:12.5px;font-weight:700;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .pdf-footer{position:absolute;left:32px;right:32px;bottom:22px;padding-top:8px;border-top:1px solid #e2e0da;font-size:12px;color:#64748b;display:flex;justify-content:space-between}`;
  },

  // Called by the ✕ button on the progress overlay. Just flips a flag — the
  // long-running phases (alnsOptimize's loop, lnsRepair's loop) poll it and
  // return early, and runAndNotify itself checks it between phases. Actually
  // restoring the previous schedule happens once control gets back to
  // runAndNotify's cleanup, not here, since a phase mid-mutation can't be
  // safely interrupted from outside.
  // Respond at the tap: the bar goes, the Refresh button comes back and the
  // previous schedule stays. The run itself stops within a moment (every
  // long loop checks the flag) and then puts the previous schedule back.
  cancelScheduling(){
    if(!state._schedulingInProgress || state._schedulingCancelled) return;
    state._schedulingCancelled = true;
    state._cancelShown = true;
    if(this._schedWorker){ try{ this._schedWorker.reject(new Error('cancelled')); }catch(e){} }
    for(const x of (this._schedWorkers || []).slice()){ try{ x.reject(new Error('cancelled')); }catch(e){} }
    try{ schedProgress(null); }catch(e){}
    const rb = document.querySelector('.btn[data-click="App.runAndNotify"]');
    if(rb){ rb.disabled=false; rb.style.opacity=''; rb.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg> ${t('schedule_refresh')}`; }
    Toast.show(t('toast_scheduling_cancelled'), 'info');
  },

  // ── Phase 1 in a worker ────────────────────────────────────────────────
  // The worker runs this same script (taken from the page), with stand-ins
  // for the page objects it never uses there, and answers one message:
  // runMultiAttempt for the inputs it is given.
  _WORKER_PRELUDE: `
    const __stub = () => ({ style:{}, dataset:{}, value:'', textContent:'', innerHTML:'',
      classList:{ add(){}, remove(){}, contains(){ return false; }, toggle(){} },
      addEventListener(){}, removeEventListener(){}, appendChild(){}, remove(){},
      setAttribute(){}, getAttribute(){ return null; }, querySelector(){ return __stub(); },
      querySelectorAll(){ return []; }, closest(){ return null; },
      getBoundingClientRect(){ return { top:0, left:0, width:0, height:0 }; } });
    self.document = { getElementById: () => __stub(), querySelector: () => null, querySelectorAll: () => [],
      createElement: () => __stub(), addEventListener(){}, body: __stub(), head: __stub(),
      documentElement: { dataset:{}, style:{} } };
    self.window = self;
    self.localStorage = { getItem(){ return null; }, setItem(){}, removeItem(){}, clear(){} };
    self.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
    self.cancelAnimationFrame = (id) => clearTimeout(id);
    self.matchMedia = () => ({ matches: false, addEventListener(){} });
    self.L = undefined;
  `,
  _WORKER_HANDLER: `
    self.onmessage = async (e) => {
      const m = e.data;
      try{
        Object.assign(state, m.state);
        if(m.type === 'week'){
          const out = await Scheduler.optimizeWeek(m.input, {
            progress: (p, a, b, c) => { if(m.progress) self.postMessage({ progress: [p, a, b, c] }); },
            stopped: () => false });
          self.postMessage({ ok: true, result: out });
        } else {
          const r = await Scheduler.runMultiAttempt(m.students, m.settings, m.coords, m.attempts, false);
          self.postMessage({ ok: true, result: r });
        }
      }catch(err){ self.postMessage({ ok: false, error: String((err && err.message) || err) }); }
    };
  `,
  // The app's code for a worker: the page's own scripts, in the page's order.
  // Since the page was split into files (js/*.js) there is no inline script
  // holding the planner any more; the worker loads the same files instead,
  // by absolute address (a worker made from a blob has no base of its own).
  // An inline copy, where a build still has one, is used as before.
  _workerSource(){
    const inline = [...document.querySelectorAll('script:not([src])')].map(x => x.textContent).find(x => x.includes('const Scheduler = {'));
    if(inline) return inline;
    const files = [...document.querySelectorAll('script[src]')].map(x => x.getAttribute('src')).filter(u => /^js\/[\w-]+\.js$/.test(u || ''));
    if(!files.some(u => u === 'js/scheduler.js')) return null;
    return 'importScripts(' + files.map(u => JSON.stringify(new URL(u, location.href).href)).join(', ') + ');\n';
  },
  // One worker job. Every live worker is kept in _schedWorkers so ✕ can
  // stop them all at once.
  _workerCall(message, onProgress){
    return new Promise((resolve, reject) => {
      let w;
      try{
        if(typeof Worker === 'undefined' || typeof Blob === 'undefined' || !URL.createObjectURL) return reject(new Error('no-worker'));
        if(!this._schedWorkerUrl){
          const src = this._workerSource();
          if(!src) return reject(new Error('no-source'));
          this._schedWorkerUrl = URL.createObjectURL(new Blob([this._WORKER_PRELUDE, src, this._WORKER_HANDLER], { type: 'text/javascript' }));
        }
        w = new Worker(this._schedWorkerUrl);
      }catch(e){ return reject(new Error('no-worker')); }
      this._schedWorkers = this._schedWorkers || [];
      const entry = { w, reject: null };
      const done = () => { this._schedWorkers = (this._schedWorkers || []).filter(x => x !== entry); try{ w.terminate(); }catch(e){} };
      entry.reject = (err) => { done(); reject(err); };
      this._schedWorkers.push(entry);
      w.onmessage = (e) => {
        const d = e.data || {};
        if(d.progress){ if(onProgress) onProgress(...d.progress); return; }
        done(); d.ok ? resolve(d.result) : reject(new Error(d.error || 'worker'));
      };
      w.onerror = (e) => { if(e && e.preventDefault) e.preventDefault(); done(); reject(new Error('no-worker')); };
      w.postMessage({ ...message, progress: !!onProgress, state: {
        settings: state.settings, coords: state.coords, students: state.students, schedule: state.schedule, jobs: state.jobs,
        travelMatrixPeak: state.travelMatrixPeak, travelMatrixOffPeak: state.travelMatrixOffPeak, travelMatrix: state.travelMatrix,
        dayMatrixPeak: state.dayMatrixPeak, dayMatrixOffPeak: state.dayMatrixOffPeak, idAlias: state.idAlias || null } });
    });
  },
  // Two rounds share one bar. A round reports 15..95; the first is drawn
  // over 15..60 and the second over 60..98, so neither sits at a ceiling
  // while it is still working (the second used to be squeezed into 90..99).
  _round1Pct(p){ return p <= 15 ? p : Math.min(60, 15 + (p - 15) * 45 / 80); },
  _round2Pct(p){ return Math.min(94, 60 + Math.max(0, p - 55) * 34 / 40); },
  // How many runs at once: one per spare core, at most three on a phone
  // (heat, battery) and six on a computer. Measured on a big free week
  // (60 appointments, 40 clients): the best of six seeds was 3.1% cheaper
  // than the best of three; on tight weeks every seed finds the same week.
  _parallelRuns(){
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const n = nav.hardwareConcurrency || 2;
    const phone = /Android|iPhone|iPad|iPod|Mobile/.test(nav.userAgent || '');
    return Math.max(1, Math.min(phone ? 3 : 6, n - 1));
  },
  // Two rounds, each as several runs at once in workers; the best wins by
  // the app's rule. Round 2 starts every run from the best week of round 1
  // (no fresh placement) and searches again from there: measured on the
  // owner's week, a run from 138.2 km found 127.2 km 3 times in 8.
  async _optimizeParallel(input, onProgress){
    const k = this._parallelRuns();
    const round = async (inp, prog) => {
      const outs = await Promise.all(Array.from({ length: k }, (_, i) =>
        this._workerCall({ type: 'week', input: i === 0 ? { ...inp, seed: 1 } : { ...inp, shuffleFirst: true, seed: 1 + i } }, i === 0 ? prog : null).catch(e => e)));
      if(outs.some(o => o instanceof Error && o.message === 'cancelled')) throw new Error('cancelled');
      const good = outs.filter(o => o && !(o instanceof Error) && o.schedule);
      if(!good.length) throw outs[0] instanceof Error ? outs[0] : new Error('worker');
      let best = good[0];
      for(const o of good.slice(1)) if(Scheduler.isBetterStart(o.schedule, best.schedule, inp.settings)) best = o;
      // The "before" of the before/after card is the plain placement of EVERY
      // copy (the first keeps the clients in their order, the others start from
      // a shuffled list) and the card shows their average. Taking it from
      // whichever copy happened to win made the same week read 230 km one time
      // and 350 the next.
      const plains = good.map(o => o.result && o.result._baseline).filter(Boolean);
      return plains.length ? { ...best, _plains: plains } : best;
    };
    const first = await round(input, onProgress ? (p, a, b, c) => onProgress(this._round1Pct(p), a, b, c) : null);
    if(state._schedulingCancelled) return first;
    const second = await round({ ...input, students: first.students || input.students, warm: first.schedule, skipPhase1: true },
      onProgress ? (p, a, b, c) => onProgress(this._round2Pct(p), 'phase_refine_title', 'phase_refine_sub') : null).catch(e => {
        if(e && e.message === 'cancelled') throw e; return null; });
    const best = second && Scheduler.isBetterStart(second.schedule, first.schedule, input.settings) ? second : first;
    console.info(`parallel runs: ${k} at a time, two rounds; round 2 ${best === second ? 'improved' : 'kept round 1'}`);
    return { ...best, result: { ...first.result, _baseline: (first._plains && first._plains[0]) || first.result._baseline, _baselines: first._plains || null } };
  },

  _workerRun(students, settings, coords, attempts){
    return new Promise((resolve, reject) => {
      let w;
      try{
        if(typeof Worker === 'undefined' || typeof Blob === 'undefined' || !URL.createObjectURL) return reject(new Error('no-worker'));
        if(!this._schedWorkerUrl){
          const src = this._workerSource();
          if(!src) return reject(new Error('no-source'));
          this._schedWorkerUrl = URL.createObjectURL(new Blob([this._WORKER_PRELUDE, src, this._WORKER_HANDLER], { type: 'text/javascript' }));
        }
        w = new Worker(this._schedWorkerUrl);
      }catch(e){ return reject(new Error('no-worker')); }
      const done = () => { if(this._schedWorker && this._schedWorker.w === w) this._schedWorker = null; try{ w.terminate(); }catch(e){} };
      this._schedWorker = { w, reject: (err) => { done(); reject(err); } };
      w.onmessage = (e) => { done(); e.data && e.data.ok ? resolve(e.data.result) : reject(new Error((e.data && e.data.error) || 'worker')); };
      w.onerror = (e) => { if(e && e.preventDefault) e.preventDefault(); done(); reject(new Error('no-worker')); };
      w.postMessage({ students, settings, coords, attempts, state: {
        settings, coords, students, schedule: state.schedule, jobs: state.jobs,
        travelMatrixPeak: state.travelMatrixPeak, travelMatrixOffPeak: state.travelMatrixOffPeak, travelMatrix: state.travelMatrix,
        dayMatrixPeak: state.dayMatrixPeak, dayMatrixOffPeak: state.dayMatrixOffPeak, idAlias: state.idAlias || null } });
    });
  },

  async runAndNotify(){
    if(!Plans.need('week')) return;
    // Two runs must never be in flight at once: several entry points can start
    // one (the two Ανανέωση buttons, the unplaced-student suggestions,
    // saveSettings), and previously the second would immediately clear
    // _schedulingCancelled — un-cancelling the first, leaving both alive and
    // both writing to state.schedule from different inputs. Stop the running
    // one and wait for it to actually unwind before starting.
    if(state._schedulingInProgress){
      this.cancelScheduling();
      const waitStart = Date.now();
      while(state._schedulingInProgress && Date.now()-waitStart < 15000){
        await new Promise(r=>setTimeout(r,50));
      }
    }
    const btn = document.querySelector('.btn[data-click="App.runAndNotify"]');
    if(btn){ btn.disabled=true; btn.style.opacity='0.6'; btn.innerHTML = btn.innerHTML.replace(new RegExp(t('schedule_refresh')+'|<svg[^>]*>.*?<\\/svg>\\s*','s'),'') ; btn.textContent = t('debug_geocoding'); }
    state._schedulingInProgress = true;
    state._schedulingCancelled = false;
    state._cancelShown = false;
    // Generation marker: if a newer run starts anyway (e.g. the wait above
    // timed out on a stuck phase), this one must not write its now-stale
    // result over the newer one's.
    const myToken = (state._runToken = (state._runToken||0) + 1);
    const isStale = () => state._runToken !== myToken;
    // Keep a snapshot to restore if the user cancels — a half-optimized
    // schedule from an interrupted run is worse than just keeping what was
    // there before "Ανανέωση" was pressed.
    const scheduleBackup = JSON.parse(JSON.stringify(state.schedule));
    const kmBeforeBackup = state.scheduleKmBefore, kmAfterBackup = state.scheduleKmAfter;
    // Whether that snapshot may act as a quality floor for this run. Decided
    // once, up front, before anything has been mutated.
    // The clients as they are now: the run may change them (flexible time,
    // joined lessons), and the week before it must be judged against these.
    // Whether it holds is decided at the end, once real road times are in:
    // judged here with straight-line estimates, a careful week of the
    // person's own failed on travel times that the roads then allow, and a
    // week with more km replaced it.
    const studentsAtStart = JSON.parse(JSON.stringify(state.students));
    // Flexible weekly time starts every run from its longest pieces.
    const flexBackup = state.students.filter(st => Scheduler.isFlex(st))
      .map(st => [st, JSON.parse(JSON.stringify({ d: st.durations, n: st.lessonsPerWeek, h: st.hoursPerWeek, l: st.lessonDuration }))]);
    for(const [st] of flexBackup) Scheduler.flexStart(st);
    // Clients with more lessons than days they fit on get a double lesson
    // where one fits (kept on the client, and said once).
    {
      const joined = [];
      for(const st of state.students){
        const durs = Scheduler.autoCombine(st, state.settings);
        if(!durs) continue;
        st.durations = durs; st.lessonsPerWeek = st.hoursPerWeek = durs.length; st.lessonDuration = Math.max(...durs);
        st.mergeMode = 'off'; st.forceMerge = false;
        joined.push(st.name + ' (' + durs.map(d => d >= 120 && d % 60 === 0 ? d / 60 + t('unit_hr') : d + '′').join(' + ') + ')');
      }
      if(joined.length){ Storage.saveStudents(state.students); Toast.show(tf('auto_combined', { list: joined.join(', ') }), 'info', 9000); }
    }
    // Reset per run: it is only set inside the success path, so a failed run
    // used to leave the previous run's value behind and the toast lied.
    state._keptPreviousSchedule = false;
    state._schedulerError = null;
    const cancelledCleanup = ()=>{
      // Superseded rather than genuinely cancelled — the newer run owns the
      // schedule now, so restoring this run's pre-start snapshot would undo
      // whatever it has already produced.
      if(isStale()) return;
      state.schedule = scheduleBackup;
      for(const [st, v] of flexBackup){
        st.durations = v.d; st.lessonsPerWeek = v.n; st.hoursPerWeek = v.h; st.lessonDuration = v.l;
      }
      state.scheduleKmBefore = kmBeforeBackup;
      state.scheduleKmAfter = kmAfterBackup;
      Storage.saveSchedule(state.schedule);
      state._schedulingCancelled = false;
      state._schedulingInProgress = false;
      clearTimeout(this._schedulingWatchdog);
      schedProgress(null,null,null,null);
      if(btn){ btn.disabled=false; btn.style.opacity=''; btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg> ${t('schedule_refresh')}`; }
      if(state.currentScreen==='schedule') this.renderSchedule();
      else if(state.currentScreen==='home') this.renderHome();
      if(!state._cancelShown) Toast.show(t('toast_scheduling_cancelled'), 'error');
      state._cancelShown = false;
    };
    // Safety net: if something throws outside the phases' own try/catch guards
    // and this never gets to its normal cleanup, don't leave Settings blocked
    // forever — force-clear after longer than any legitimate run could take.
    clearTimeout(this._schedulingWatchdog);
    // Signal cancellation rather than just clearing the in-progress flag:
    // cancelScheduling() early-returns when that flag is false, so the old
    // behaviour left the ✕ button permanently inert on any run that outlived
    // the watchdog, while the run itself carried on in the background.
    this._schedulingWatchdog = setTimeout(()=>{ state._schedulingCancelled = true; }, 9*60*1000);
    // No permission question here: it came with no explanation in the middle
    // of a run. Notifications are asked for from Reminders, with a reason.

    // Show the overlay (and its ✕ cancel button) right away — it previously
    // only appeared after geocoding finished, so pressing cancel wasn't even
    // possible during that phase.
    schedProgress(2,t('phase1_title'),t('phase1_sub'));
    await new Promise(r=>setTimeout(r,0));

    try{ await this.refreshGoogleCoords(); }catch(e){}
    // Geocode any missing addresses before scheduling
    const toGeocode = [];
    if(!state.coords['home']){
      toGeocode.push({ id:'home', addr: state.settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα' });
    }
    for(const st of state.students){
      if(st.address && !state.coords[st.id]) toGeocode.push({ id:st.id, addr:st.address });
    }
    if(toGeocode.length > 0){
      const hereKey = getHereKey();
      let updated = false, failed = 0;
      // Home first, awaited alone — Nominatim biases every later search
      // toward it via Router._viewboxParam(), which only works once home's
      // own coords are actually in state.coords (they weren't yet if it was
      // batched into the same parallel round as everyone else).
      const homeItem = toGeocode.find(x=>x.id==='home');
      const rest = toGeocode.filter(x=>x.id!=='home');
      if(homeItem){
        let c=null;
        if(hereAvailable()){
          try{ c=await Router.geocodeHere(homeItem.addr,hereKey); }catch(e){ c=null; }
        }
        if(!c) c=await Router.geocodeNominatim(homeItem.addr);
        if(c){ state.coords['home']=c; updated=true; } else failed++;
      }
      if(hereAvailable()){
        // HERE's per-key rate limits are generous enough for a batch like
        // this — no artificial throttling needed.
        const results = await Promise.allSettled(rest.map(({id,addr})=>Router.geocodeHere(addr,hereKey).then(c=>({id,c}))));
        const missed = [];
        results.forEach((res, i) => {
          if(res.status==='fulfilled' && res.value.c){ state.coords[res.value.id]=res.value.c; updated=true; }
          else missed.push(rest[i]);
        });
        // What HERE did not find is asked of Nominatim, one at a time.
        for(const {id,addr} of missed){
          if(state._schedulingCancelled) break;
          const c = await Router.geocodeNominatim(addr);
          if(c){ state.coords[id]=c; updated=true; } else failed++;
          await new Promise(r=>setTimeout(r,1100));
        }
      } else {
        // Nominatim's free public server enforces ~1 request/second. Firing
        // every student's geocode request in parallel (the old behavior) got
        // most of them silently rejected/rate-limited, which fell back to
        // meaningless pseudo-coordinates near a fixed default point instead
        // of the student's real location — exactly the "map shows the wrong
        // city" bug. Go one at a time instead.
        for(const {id,addr} of rest){
          if(state._schedulingCancelled) break;
          const c = await Router.geocode(addr);
          if(c){ state.coords[id]=c; updated=true; } else failed++;
          await new Promise(r=>setTimeout(r,1100));
        }
      }
      if(updated) Storage.saveCoords(state.coords);
      // Surface failures instead of letting them silently become
      // wrong-looking pins on the map — check the console for the specific
      // HTTP status/reason logged by Router.geocode() per failed address.
      if(failed > 0) Toast.show(tf('toast_geocode_failures',{n:failed}), 'error');
    }
    /*i18n-note: default homeAddress fallback ("Πλατεία Γεωργίου 1, Πάτρα") intentionally kept as literal Greek demo address text*/

    if(state._schedulingCancelled) return cancelledCleanup();

    if(btn){ btn.disabled=true; btn.style.opacity='0.6'; btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg> ${t('debug_calc_prefix')}`; }
    schedProgress(5,t('phase1_title'),t('phase1_sub'));
    await new Promise(r=>setTimeout(r,40));

    // Fetch routing matrices BEFORE scheduling so travelEstMin() uses real road times
    state.travelMatrixPeak = null;
    state.travelMatrixOffPeak = null;
    state.travelMatrix = null;
    try{
      const hereKey = getHereKey();
      const allStudentIds = state.students.map(s=>s.id);
      // Fixed hours at another place are stops too: their roads are wanted.
      const fixedIds = (state.settings.blockedSlots || []).filter(b => Scheduler.located(b)).map(b => 'blk:' + b.id);
      const allIds = ['home', ...allStudentIds, ...fixedIds.filter((x, i, a) => a.indexOf(x) === i)];
      const matCoords = allIds.map(id=>state.coords[id]).filter(Boolean);
      const validIds = allIds.filter(id=>state.coords[id]);
      if(matCoords.length >= 2){
        if(hereAvailable()){
          // Peak: weekdays 17:00
          const depPeak = new Date(); depPeak.setHours(17,0,0,0);
          const matPeak = await Router.getHereMatrix(matCoords, hereKey, depPeak.toISOString());
          state.travelMatrixPeak = {durations: matPeak.durations, distances: matPeak.distances, coordIds: validIds};
          // Off-peak: Saturday 11:00
          const depOff = new Date(); depOff.setHours(11,0,0,0);
          const dow = depOff.getDay(); if(dow!==6) depOff.setDate(depOff.getDate()+(6-dow+7)%7||7);
          const matOff = await Router.getHereMatrix(matCoords, hereKey, depOff.toISOString());
          state.travelMatrixOffPeak = {durations: matOff.durations, distances: matOff.distances, coordIds: validIds};
        } else {
          const matrix = await Router.getMatrix(matCoords).catch(()=>null);
          if(matrix && matrix.durations){
            // No traffic data — use same matrix for both (OSRM is traffic-free).
            // OSRM also gives real road distances (meters) — keep them so the km
            // objective used by geoOptimize/saOptimize reflects actual roads.
            state.travelMatrixPeak = {durations: matrix.durations, distances: matrix.distances, coordIds: validIds};
            state.travelMatrixOffPeak = {durations: matrix.durations, distances: matrix.distances, coordIds: validIds};
          }
        }
      }
    }catch(e){ console.warn('Matrix pre-fetch failed, using straight-line estimates:', e); }

    if(state._schedulingCancelled) return cancelledCleanup();

    // Phase 1: backtracking CSP — multiple randomized attempts, keep the one that
    // places the most students (km is only a tie-breaker, never sacrifices a student)
    // The quick plan is the default: one short first placement and a quarter
    // of the search time. Measured on the owner's week, 188 s became about
    // 43 s for a week no worse (three seeds each); nearly half of the long
    // run went on repeating the first placement six times. There is no
    // thorough setting: on real weeks it found the same km in 3.5x the time.
    // Only "search deeper", after a quick plan that left someone out, runs
    // the long one.
    const deep = !!state._deepOnce;
    state._deepOnce = false;
    const attemptCount = deep ? 6 : 1;
    schedProgress(15,t('phase1b_title'),tf('phase1b_sub',{n:attemptCount}));
    await new Promise(r=>setTimeout(r,40));
    let r;
    if(state.students.length===0){
      schedProgress(null); state._schedulingInProgress=false; clearTimeout(this._schedulingWatchdog);
      if(btn){ btn.disabled=false; btn.style.opacity=''; btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg> ${t('schedule_refresh')}`; }
      return;
    }
    // The whole optimisation, several times at once in worker threads, each
    // from its own start; the best by the app's rule wins. The schedule on
    // screen (cleaned of what no longer holds) is a starting point for every
    // one of them. Without workers it runs once here, as it always did.
    try{
      // Locked lessons run as clients of their own, fixed in time (lockSplit).
      // Fixed hours at another place run as pinned appointments (fixedSplit).
      const fxs = Scheduler.fixedSplit(state.students, scheduleBackup, state.settings);
      const lk = Scheduler.lockSplit(fxs.students, fxs.schedule, fxs.settings);
      const hasLocks = Object.keys(lk.alias).length > 0;
      const unalias = () => { for(const v of Object.keys(lk.alias)) delete state.coords[v]; state.idAlias = null; };
      if(hasLocks){
        for(const [v, real] of Object.entries(lk.alias)) if(state.coords[real]) state.coords[v] = state.coords[real];
        state.idAlias = lk.alias;
      }
      // A client whose address was not found has no place on the map. They
      // stay out of the run and show under "did not fit" with that reason —
      // never planned at an invented position.
      const noLoc = Scheduler.validCoord(state.coords.home)
        ? new Set(lk.students.filter(s => this.lacksLocation(s)).map(s => s.id)) : new Set();
      const runStudents = noLoc.size ? lk.students.filter(s => !noLoc.has(s.id)) : lk.students;
      if(noLoc.size) for(const d of Object.keys(lk.schedule || {})) lk.schedule[d] = (lk.schedule[d] || []).filter(sl => !noLoc.has(sl.studentId));
      let warm = null;
      try{ warm = Scheduler.warmStart(lk.schedule, runStudents, fxs.settings); }catch(e){}
      // On a phone the stubborn search for someone still missing stops at 90″
      // (it used to be allowed 7 minutes); a computer keeps the longer search.
      const phone = /Android|iPhone|iPad|iPod|Mobile/.test((navigator && navigator.userAgent) || '');
      const input = { students: runStudents, settings: fxs.settings, coords: state.coords, attempts: attemptCount, warm,
        ...(phone ? { persistMs: 90000 } : {}),
        // the example week is small and is there to be seen quickly
        ...(deep ? {} : state.settings.demo ? { timeScale: 0.1, p1: { backtrackMs: 1500, repairMs: 700 } } : { timeScale: 0.25, p1: { backtrackMs: 1000, repairMs: 500 } }) };
      const P = (p, a, b, c) => schedProgress(p, t(a), c ? tf(b, c) : t(b));
      let out;
      try{
        if(Remote.available()){
          try{ out = await Remote.optimize(input, P, () => state._schedulingCancelled || isStale()); }
          catch(e){
            if(e && e.message === 'cancelled') throw e;
            // No server (offline, busy, gone): the phone computes it, as before.
            console.warn('compute server unavailable; computing here', e && e.message);
            out = await this._optimizeParallel(input, P);
          }
        } else out = await this._optimizeParallel(input, P);
      }
      catch(e){
        if(state._schedulingCancelled || isStale()){ unalias(); return cancelledCleanup(); }
        if(!/^(no-worker|no-source)$/.test(e && e.message)) console.warn('scheduler workers failed; running on the page', e);
        const hooks = { progress: (p, a, b, c) => P(this._round1Pct(p), a, b, c), stopped: () => state._schedulingCancelled || isStale() };
        out = await Scheduler.optimizeWeek(input, hooks);
        // the same second round the workers do, from the best week found
        if(!hooks.stopped()){
          const again = await Scheduler.optimizeWeek({ ...input, warm: out.schedule, skipPhase1: true },
            { ...hooks, progress: (p) => P(this._round2Pct(p), 'phase_refine_title', 'phase_refine_sub') });
          if(Scheduler.isBetterStart(again.schedule, out.schedule, state.settings)) out = { ...again, result: out.result };
        }
      }
      unalias();
      try{ for(const e of (out && out.errors) || []) ErrorLog.add('optimizer: ' + e.msg, e.where); }catch(e){}
      if(state._schedulingCancelled || isStale()) return cancelledCleanup();
      if(hasLocks) out = { ...out, schedule: Scheduler.lockJoin(out.schedule, lk.alias) };
      if(fxs.ids.length) out = { ...out, schedule: Scheduler.fixedJoin(out.schedule) };
      // Flexible time may have been split in the winning run: carry that over.
      for(const st of state.students){
        const w = (out.students || []).find(x => x.id === st.id);
        if(w && w !== st && Scheduler.isFlex(st)){ st.durations = w.durations; st.lessonsPerWeek = w.lessonsPerWeek; st.hoursPerWeek = w.hoursPerWeek; st.lessonDuration = w.lessonDuration; }
      }
      r = { ...out.result, schedule: out.schedule };
      state.scheduleAttempts = [r];
      state.scheduleAttemptIdx = 0;
      state.scheduleOptimized = false;
      state.scheduleKmBefore = null;
      state.scheduleKmAfter = null;
      state.schedule = out.schedule;
      if(hasLocks){ try{ r.unplaced = this.computeUnplacedLive(); }catch(e){} }
      // A quick plan that left someone out: the long search may still fit them.
      if(!deep){ try{ if(this.computeUnplacedLive().length) setTimeout(() => Toast.show(t('deep_offer'), 'info', 12000,
        { label: t('deep_btn'), run: () => { state._deepOnce = true; App.runAndNotify(); } }), 1200); }catch(e){} }
      state.schedulerResult = r;
      state.routeResults = {};
    }catch(e){
      try{ for(const v of Object.keys(state.idAlias || {})) delete state.coords[v]; state.idAlias = null; }catch(e2){}
      // A throw here used to leave the run silently doing nothing; say so.
      console.error('Scheduler error', e);
      state._schedulerError = (e && e.message) || String(e);
    }

    if(state._schedulingCancelled) return cancelledCleanup();

    // Verify constraints — surfaced to the user, not just the console, so a
    // scheduling bug that violates someone's availability doesn't ship silently.
    try{
      const issues = Scheduler.verifySchedule(state.schedule, state.students, state.settings);
      if(issues.length){
        console.warn('⚠ Schedule constraint issues:', issues);
        Toast.show(tf('toast_constraint_issues',{n:issues.length}), 'error');
      }
    }catch(e){}

    if(r){
      // Instant straight-line placeholder so the stat isn't blank while the
      // real-road-distance figures are being computed.
      state.scheduleKmBefore = this._estimateTotalKm(state.schedule);
      schedProgress(97,t('phase_km_title'),t('phase_km_sub'));

      // The floor. Both sides are measured with the SAME function — the real
      // road distance the user is about to read — so the comparison is the one
      // they would make themselves. If this run did not beat what was already
      // there, the old schedule stays and we say so, rather than quietly
      // replacing 140 km with 170 km because the search rolled badly.
      // A locked lesson is a promise: a result that dropped one loses to the
      // week as it was, even if that week leaves someone else out.
      try{
        const key = (d, x) => d + '|' + x.studentId + '|' + Scheduler.toMin(x.start);
        const have = new Set(Object.keys(state.schedule).flatMap(d => (state.schedule[d] || []).map(x => key(d, x))));
        const lost = Object.keys(scheduleBackup || {}).flatMap(d => (scheduleBackup[d] || []).filter(x => x.locked && !have.has(key(d, x))));
        if(lost.length && !Scheduler.verifySchedule(scheduleBackup, state.students, state.settings).length){
          console.warn('result dropped locked lessons; keeping the week as it was', lost.map(x => x.studentName));
          state.schedule = scheduleBackup;
        }
      }catch(e){}
      let km = await this._kmOf(state.schedule);
      let keptPrevious = false;
      const prevUsable = this._scheduleStillValid(scheduleBackup, studentsAtStart);
      if(prevUsable){
        const prevKm = await this._kmOf(scheduleBackup);
        const now = { placed: this._countPlaced(state.schedule), km };
        const was = { placed: this._countPlaced(scheduleBackup),  km: prevKm };
        if(this._isBetterSchedule(was, now)){
          state.schedule = scheduleBackup;
          km = prevKm;
          keptPrevious = true;
        }
      }
      state.scheduleKmBefore = km;
      state._keptPreviousSchedule = keptPrevious;
      // The same person not on two days in a row: moved apart after the plan
      // is built, as far as the setting allows.
      // A week kept as it was stays as it was: the passes below judge a day by
      // km plus waiting, and turned a kept week of fewer km back into the one
      // with more, day by day.
      if(!keptPrevious) try{
        const sp = Scheduler.enforceSpacing(state.schedule, state.students, state.settings);
        state._spacingLeft = sp.left.length;
      }catch(e){ console.warn('spacing pass failed', e); state._spacingLeft = 0; }
      // Last word on every day: its best order, solved day by day (the exact
      // day solver), after everything above may have moved lessons between
      // days. Locked lessons run pinned to their time, as in the main run.
      // A day changes only if it keeps every lesson, breaks nothing and
      // costs less.
      if(!keptPrevious) try{
        schedProgress(98, t('phase_refine_title'), t('phase_refine_sub'));
        const fxs = Scheduler.fixedSplit(state.students, state.schedule, state.settings);
        const lk = Scheduler.lockSplit(fxs.students, fxs.schedule, fxs.settings);
        const al = Object.keys(lk.alias);
        for(const [v, real] of Object.entries(lk.alias)) if(state.coords[real]) state.coords[v] = state.coords[real];
        if(al.length) state.idAlias = lk.alias;
        try{
          await Scheduler.polishDays(lk.schedule, lk.students, fxs.settings, 400);
          state.schedule = Scheduler.fixedJoin(al.length ? Scheduler.lockJoin(lk.schedule, lk.alias) : lk.schedule);
        }finally{
          for(const v of al) delete state.coords[v];
          if(al.length) state.idAlias = null;
        }
      }catch(e){ console.warn('final day polish failed', e); }
      Scheduler.flexSync(state.schedule, state.students);
      if(flexBackup.length) Storage.saveStudents(state.students);

      // Before / after is measured on the week as it is now, after spacing and
      // the last per-day pass, which both move lessons. Measured earlier, the
      // "after" here and the week's km on Home were two different weeks.
      km = await this._kmOf(state.schedule);
      state.scheduleKmBefore = km;
      try{
        // The person's own week, imported from their calendar, is the real
        // "before"; otherwise the first plain placement stands in for it.
        const own = state._ownWeek && Scheduler.countTotal(scheduleBackup) ? scheduleBackup : null;
        const base = own || (r && r._baseline);
        if(base){
          const b = Scheduler.measureWeek(base, state.settings), a = Scheduler.measureWeek(state.schedule, state.settings);
          b.km = await this._kmOf(base); a.km = km;       // the km the person reads, both sides
          // Several plain placements (one per parallel copy): their average is the fair "before".
          const many = !own && r && Array.isArray(r._baselines) && r._baselines.length > 1 ? r._baselines : null;
          if(many){
            const ms = [];
            for(const x of many){ const m = Scheduler.measureWeek(x, state.settings); m.km = await this._kmOf(x); ms.push(m); }
            const avg = (f) => ms.reduce((t, m) => t + (Number(m[f]) || 0), 0) / ms.length;
            b.km = avg('km'); b.drive = avg('drive'); b.idle = avg('idle'); b.stops = Math.round(avg('stops'));
            // The plain placement differs from run to run (170 to 201 km on the
            // same week), so the "before" is a range: this run's copies together
            // with the earlier runs of the same clients and settings, so pressing
            // the button again does not move the figures around.
            const rk = this._planInputKey(studentsAtStart);
            const prev = state.savings && state.savings.baseRange && state.savings.baseRange.key === rk ? state.savings.baseRange : null;
            const span = (f, old) => { const v = ms.map(m => Number(m[f]) || 0); return [Math.min(...v, ...(old ? [old[0]] : [])), Math.max(...v, ...(old ? [old[1]] : []))]; };
            b.range = { km: span('km', prev && prev.km), drive: span('drive', prev && prev.drive), idle: span('idle', prev && prev.idle), n: ms.length + (prev ? prev.n : 0) };
            if(!state.savings) state.savings = { week: null, days: {} };
            state.savings.baseRange = { key: rk, ...b.range };
          }
          a.key = this.scheduleKey();                     // which week this "after" is
          this.recordSavings('week', null, { kind: own ? 'own' : 'plain', before: b, after: a });
        }
        state._ownWeek = false;
      }catch(e){ console.warn('before/after failed', e); }

      // Phases 2-5 can place students that were still unplaced after phase 1 —
      // recompute the unplaced list from the FINAL schedule (which may now be
      // the restored previous one) instead of reusing a stale snapshot.
      state.scheduleAttempts[0] = { ...r, schedule: state.schedule, unplaced: this.computeUnplacedLive() };
      state.schedulerResult = state.scheduleAttempts[0];
      if(isStale()) return;
      Storage.saveSchedule(state.schedule);
    }

    // A newer run took over while this one was finishing: it owns the state
    // now, so bow out silently rather than overwriting its result, resetting
    // the stale flag, or clearing the in-progress flag out from under it.
    if(isStale()) return;

    schedProgress(100,t('phase_done_title'),t('phase_done_sub'));
    // Long enough for the bar to actually reach the end and turn green before
    // the overlay fades — the completion is the one frame worth showing.
    await new Promise(r=>setTimeout(r,600));
    if(isStale()) return;

    state._scheduleStale = false;
    // Open on a day that has something in it: a new plan may have emptied
    // the day that was open.
    if(!(state.schedule[state.scheduleDay] || []).length){
      const d = (state.settings.workDays || []).find(x => (state.schedule[x] || []).length);
      if(d != null){ state.scheduleDay = d; state.routeDay = d; }
    }
    schedProgress(null,null,null,null);
    state._schedulingInProgress = false;
    clearTimeout(this._schedulingWatchdog);
    this.notifyScheduleReady();
    if(btn){ btn.disabled=false; btn.style.opacity=''; btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg> ${t('schedule_refresh')}`; }
    // Always re-render regardless of scheduler outcome
    if(state.currentScreen==='schedule') this.renderSchedule();
    else if(state.currentScreen==='home') this.renderHome();
    // Always refresh home stats (even if not currently visible)
    if(state.currentScreen!=='home') this.renderHome();
    if(!r){
      Toast.show(tf('toast_scheduler_failed',{reason: state._schedulerError || '—'}),'error',9000);
      state._schedulerError = null;
      return;
    }
    // Counted on the week as it is now, the same way each client's card counts
    // it (a merged block is its lessons, a pair's lesson is each one's). The
    // first placement's own list came out lower than the cards.
    const { placed, total } = this.placedCounts();
    const att = r._attempts || 1;
    const attLabel = att > 1 ? tf('toast_attempts_suffix',{n:att}) : '';
    // Say which of the two happened. Silently keeping the old schedule would
    // look like the button did nothing.
    if(state._spacingLeft && Scheduler.spacingMode(state.settings) === 'strict'){
      Toast.show(tf('toast_spacing_left',{n:state._spacingLeft}),'info',8000);
    } else if(state._keptPreviousSchedule){
      Toast.show(t('toast_kept_previous'),'info');
    } else {
      Toast.show(tf('toast_placed_summary',{placed,total,attempts:attLabel}),'success');
    }
  },

  // ---- HOME ----
  // Home must never be blank: if drawing it fails, say what failed (and log
  // it) so it can be fixed, and still offer the other screens' data.
  // ---- MOTION: only in answer to a tap, and none when the phone asks for less motion ----
  _calm(){ try{ return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }catch(e){ return true; } },
  _motionInstall(){
    for(const n of ['renderHome', 'renderSchedule', 'renderDayPlanner', 'renderStudents']){
      const f = this[n];
      if(typeof f !== 'function' || f._flip) continue;
      const w = function(...a){ return this._flip(() => f.apply(this, a)); };
      w._flip = true; this[n] = w;
    }
    window.addEventListener('resize', () => { try{ this._navInd(document.querySelector('.nav-btn.active')); }catch(e){} });
  },
  // What a row is, whatever its time: "slot:2:abc:15:00:16:00" and "slot:2:abc:17:00:18:00" are the same client.
  _flipKey(e){
    const k = e.getAttribute('data-flip') || e.getAttribute('data-swipe') || e.id || '';
    return k.replace(/^(slot:[^:]*:[^:]*):.*$/, '$1');
  },
  // FLIP: note where each row was, draw the screen again, then let every row that
  // moved glide from its old place to its new one. A row that is new (put back by
  // Undo) grows in; the others close the gap of one that went.
  _flip(render){
    const scr = document.querySelector && document.querySelector('.screen.active');
    if(this._flipOff || this._flipping || !scr || this._calm() || typeof scr.getBoundingClientRect !== 'function') return render();
    const sel = '[data-swipe], [data-flip]';
    const before = new Map(), seen = {};
    const keyOf = (e) => { const k = this._flipKey(e); seen[k] = (seen[k] || 0) + 1; return k + '#' + seen[k]; };
    try{ scr.querySelectorAll(sel).forEach(e => { const r = e.getBoundingClientRect(); if(r.height) before.set(keyOf(e), r.top); }); }catch(e){}
    const counts = this._countsBefore(scr);
    let out;
    this._flipping = true;
    try{ out = render(); } finally{ this._flipping = false; }
    try{
      for(const k in seen) delete seen[k];
      const now = document.querySelector('.screen.active');
      if(now !== scr) return out;
      if(before.size) scr.querySelectorAll(sel).forEach(e => {
        const k = keyOf(e), r = e.getBoundingClientRect();
        if(!r.height || r.bottom < 0 || r.top > innerHeight) return;
        if(!before.has(k)){ e.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' }); return; }
        const dy = before.get(k) - r.top;
        if(Math.abs(dy) > 1) e.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
      });
      this._countUp(scr, counts);
    }catch(e){}
    return out;
  },
  // Numbers that changed count from the old value to the new one.
  _countsBefore(scr){
    const m = {};
    try{ scr.querySelectorAll('[data-count-key]').forEach(e => { m[e.getAttribute('data-count-key')] = e.getAttribute('data-count'); }); }catch(e){}
    return m;
  },
  _countUp(scr, before){
    scr.querySelectorAll('[data-count-key]').forEach(e => {
      const was = parseFloat(before[e.getAttribute('data-count-key')]), to = parseFloat(e.getAttribute('data-count'));
      if(!isFinite(was) || !isFinite(to) || was === to) return;
      const dec = (String(e.getAttribute('data-count')).split('.')[1] || '').length, t0 = performance.now(), D = 650;
      const tick = (now) => {
        if(!e.isConnected) return;
        const p = Math.min(1, (now - t0) / D), v = was + (to - was) * (1 - Math.pow(1 - p, 3));
        e.textContent = p < 1 ? v.toFixed(dec) : e.getAttribute('data-count');
        if(p < 1) requestAnimationFrame(tick);
      };
      e.textContent = was.toFixed(dec);
      requestAnimationFrame(tick);
    });
  },

  renderHome(){
    try{
      this._renderHome();
      // Drawn, but is it there? If not, show what the error log holds.
      clearTimeout(this._homeCheck);
      this._homeCheck = setTimeout(() => {
        const h = document.getElementById('screen-home');
        if(h && typeof h.querySelector === 'function' && state.currentScreen === 'home' && !h.querySelector('.home-sheet')){
          h.innerHTML = `<div class="card-sm" style="margin:80px 16px 16px;padding:16px">
            <div style="font-weight:700;margin-bottom:6px">${esc(t('home_broken_title'))}</div>
            <div class="settings-sub" style="white-space:pre-wrap;word-break:break-word">${esc(ErrorLog.text() || '—')}</div></div>`;
        }
      }, 1200);
    }
    catch(e){
      console.error('renderHome failed', e);
      try{ ErrorLog.add('home: ' + (e && e.message), e && e.stack ? String(e.stack).split('\n')[1] : ''); }catch(_){}
      const s = document.getElementById('screen-home');
      if(s) s.innerHTML = `<div class="card-sm" style="margin:80px 16px 16px;padding:16px">
        <div style="font-weight:700;margin-bottom:6px">${esc(t('home_broken_title'))}</div>
        <div class="settings-sub" style="word-break:break-word">${esc(String(e && e.message || e))}<br>${esc(e && e.stack ? String(e.stack).split('\n')[1] || '' : '')}</div>
        <button class="btn btn-secondary btn-full" style="margin-top:10px" data-click="App.nav" data-args="${jsa('students')}">${esc(t('nav_students'))}</button></div>`;
    }
  },
  _renderHome(){
    const s = document.getElementById('screen-home');
    const today = new Date();
    const todayNum = today.getDay()===0?7:today.getDay();
    const todaySlots = (state.schedule[todayNum]||[]).slice().sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const totalLessons = state.students.reduce((a,s)=>a+s.lessonsPerWeek,0);
    const placedCount = Scheduler.countTotal(state.schedule);
    const allFit = totalLessons > 0 && placedCount >= totalLessons;

    // Computed fresh from state.schedule so it survives page reloads
    // (state.schedulerResult is session-only, never persisted to localStorage)
    const placedByStudent = {};
    Object.values(state.schedule).flat().forEach(e=>{
      if(e.isGroup){
        const ids = e.groupMemberIds || [e.studentId, e.pairedStudentId].filter(Boolean);
        ids.forEach(id=>{ placedByStudent[id] = (placedByStudent[id]||0) + 1; });
      } else {
        placedByStudent[e.studentId] = (placedByStudent[e.studentId]||0) + (e.mergedCount||1);
      }
    });
    const unplacedStudents = state.students.filter(s => (placedByStudent[s.id]||0) < s.lessonsPerWeek);

    const weekKm = this.currentKm();
    const greeting = this.getGreeting();
    const name = state.settings.teacherName||'';
    const L = getLabels();

    this._homeGreeting = greeting + (name ? ', ' + name : '');
    // The map is worth its half of the screen only when it has a stop to show.
    const mapStops = this._todayAgenda(this.homeDateISO()).filter(x => x.time != null && !x.done)
      .map((x, i) => ({ c: state.coords && state.coords[x.id], label: String(i + 1) }));
    const mapEmpty = !mapStops.some(x => x.c);
    s.innerHTML = `
      ${this._homeMapHtml(mapEmpty)}
      ${(()=>{ const d = this.syncStaleDays();
        if(d == null || d < this.SYNC_STALE_DAYS) return '';
        const left = this.SYNC_EXPIRY_DAYS - d;
        return `
        <div style="margin:0 16px 12px;background:rgba(217,119,6,.1);border:1.5px solid rgba(217,119,6,.35);border-radius:12px;padding:12px 16px;display:flex;align-items:center;gap:10px">
          <div style="flex:1">
            <div style="font-weight:700;font-size:15px;color:#d97706">${t('sync_stale_title')}</div>
            <div style="font-size:14px;color:var(--text2)">${tf('sync_stale_sub',{days:d, left:Math.max(0,left)})}</div>
          </div>
          <button data-click="App.syncPush" style="padding:8px 14px;background:#d97706;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer">${t('sync_push')}</button>
        </div>`; })()}
      ${state.settings.demo ? `
        <div class="demo-banner">
          <div class="demo-banner-text">
            <div style="font-weight:700;font-size:15px">${esc(t('demo_banner_title'))}</div>
            <div style="font-size:14px;color:var(--text2)">${esc(t('demo_banner_sub'))}</div>
          </div>
          <button data-click="App.deckOpen" class="demo-banner-again">${esc(t('dk_again'))}</button>
          <button data-click="App.endDemo" class="btn btn-primary demo-banner-end">${esc(t('demo_end'))}</button>
        </div>` : ''}
      ${state._scheduleStale && state.students.length>0 ? `
        <div style="margin:0 16px 12px;background:rgba(217,119,6,.1);border:1.5px solid rgba(217,119,6,.35);border-radius:12px;padding:12px 16px;display:flex;align-items:center;gap:10px">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2" style="flex-shrink:0"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <div style="flex:1">
            <div style="font-weight:700;font-size:15px;color:#d97706">${t(this._noPlanYet() ? 'plan_none_title' : 'home_schedule_stale_title')}</div>
            <div style="font-size:14px;color:var(--text2)">${t(this._noPlanYet() ? 'plan_none_sub' : 'home_schedule_stale_sub')}</div>
          </div>
          <button data-click="App.runAndNotify" style="padding:8px 14px;background:#d97706;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer">${t('schedule_refresh')}</button>
        </div>
      `:''}
      ${this._homeTodayHtml(L, placedCount, totalLessons, weekKm, unplacedStudents)}
    `;
    try{ this.scheduleReminders(); }catch(e){}
    if(!mapEmpty) this._drawStopsMap('home-map', mapStops, { line: true, plain: true });
  },

  // Today, in time order: the week's lessons for this weekday, the day's jobs
  // and errands (with the time of today's plan, else their window), done
  // items last. What the person opens the app to see.
  _todayAgenda(date){
    date = date || this.todayISO();
    const day = Scheduler.weekdayOf(date);
    const out = [];
    for(const sl of DayFill.lessonsOn(date)){
      // A client on a 2- or 4-week rhythm, on one of their off weeks.
      if(!sl.oneOff && !Cadence.onWeek((state.students || []).find(s => s.id === sl.studentId), date)) continue;
      out.push({ kind: 'lesson', id: sl.studentId, title: sl.studentName, sub: [subjectText(sl.subject), sl.oneOff ? t('df_only_today') : ''].filter(Boolean).join(' · '), address: sl.address, oneOff: !!sl.oneOff,
                 date, done: Payments.isDone(date, sl.studentId, sl.start),
                 time: sl.start, end: sl.end, note: ((state.students || []).find(s => s.id === sl.studentId) || {}).notes || '' });
    }
    const plan = state.dayPlan && state.dayPlan.date === date ? state.dayPlan : null;
    for(const j of (state.jobs || [])){
      if(j.date !== date) continue;
      const stop = plan && plan.stops.find(x => x.job && x.job.id === j.id);
      const time = stop ? stop.start : (j.window ? j.window.start : null);
      const end = stop ? stop.end : (j.window ? j.window.end : null);
      out.push({ kind: j.kind === 'errand' ? 'errand' : 'job', id: j.id, title: j.name, sub: '', address: j.address,
                 time, end, done: !!j.done, note: j.notes || '' });
    }
    // Fixed hours at another place (a tutoring centre): a stop of the day too,
    // so the drive there and on from there shows, and the day's km match.
    for(const b of (state.settings.blockedSlots || [])){
      if(b.day !== day || !Scheduler.located(b)) continue;
      out.push({ kind: 'fixed', id: 'blk:' + b.id, title: b.reason || t('fixed_stop'), sub: b.start + '–' + b.end + ' · ' + t('fixed_stop_sub'), address: b.address,
                 time: b.start, end: b.end, done: false, note: '' });
    }
    const key = (x) => (x.done ? 1e6 : 0) + (x.time ? Scheduler.toMin(x.time) : 5e5);
    return out.sort((a, b) => key(a) - key(b));
  },

  // Home shows today or tomorrow: organising tomorrow is the usual evening job.
  homeDateISO(){
    const today = this.todayISO();
    const n = Math.max(0, Math.min(6, state.homeDay | 0));
    return n ? QuickNote._addDays(today, n) : today;
  },
  setHomeDay(n){ state.homeDay = Math.max(0, Math.min(6, n | 0)); this.renderHome(); },

  // Plan the home date's errands from the home screen, without leaving it.
  // Errands first (what home adds); with none, the day's work jobs. Nothing
  // at all: say how to add, rather than a button that does nothing.
  async homePlan(){
    const day = this.homeDateISO();
    const open = (kind) => (state.jobs || []).filter(j => j.date === day && !j.done && ((j.kind === 'errand') === (kind === 'errands'))).length;
    const kind = open('errands') ? 'errands' : open('day') ? 'day' : null;
    if(!kind){ Toast.show(t('home_plan_empty'), 'info', 5000); return; }
    const btn = document.getElementById('home-plan');
    if(btn){ btn.disabled = true; btn.textContent = t('day_planning'); }
    const mode = state.scheduleMode, date = state.planDate;
    state.scheduleMode = kind;
    state.planDate = day;
    try{ await this.planTheDay({ render: false }); }
    finally{ state.scheduleMode = mode; state.planDate = date; }
    if(state.currentScreen === 'home') this.renderHome();
  },

  // Tapping something on home opens it: a lesson its client, a job or an
  // errand its own form (on the day screen, where it is saved).
  homeOpen(kind, id){
    if(kind === 'fixed'){ this.nav('settings'); return; }
    if(kind === 'lesson'){ this.nav('students'); this.openStudentDrawer(id); return; }
    const j = (state.jobs || []).find(x => x.id === id);
    if(!j) return;
    this.nav('schedule');
    state.scheduleMode = j.kind === 'errand' ? 'errands' : 'day';
    state.planDate = j.date;
    this.renderSchedule();
    this.openJobDrawer(id);
  },
  homeGo(where){
    if(where === 'students' || where === 'route' || where === 'settings'){ this.nav(where); return; }
    this.nav('schedule');
    state.scheduleMode = 'week';
    this.renderSchedule();
    if(where === 'today'){ try{ this.switchDay(Scheduler.weekdayOf(this.todayISO())); }catch(e){} }
  },

  _homeStatsHtml(L, placedCount, totalLessons, weekKm){
    const todayCount = (state.schedule[Scheduler.weekdayOf(this.todayISO())] || []).length;
    const hours = state.schedule ? Object.values(state.schedule).flat().reduce((a,s)=>a+(s.duration||0),0)/60 : 0;
    let ci = 0;
    const card = (val, unit, label, cls, go) => { const n = /^-?\d+(\.\d+)?$/.test(String(val)); ci++;
      return `<div class="stat-card${cls ? ' ' + cls : ''}" role="button" tabindex="0" style="cursor:pointer" data-click="App.homeGo" data-args="${jsa(go)}"><div class="stat-val">${n ? `<b class="cnt" data-count="${val}" data-count-key="hs${ci}">${val}</b>` : val}<span>${unit}</span></div><div class="stat-label">${label}</div></div>`; };
    return `
      <div class="stats-grid home-stats" style="margin-top:14px">
        ${card(todayCount, ' ' + esc(t('home_today_suffix')), esc(L.sessions) + ' ' + esc(DAYS_FULL[Scheduler.weekdayOf(this.todayISO())] || ''), 'accent-green', 'today')}
        ${card(placedCount, '/' + totalLessons, esc(t('home_week')), 'accent-blue', 'week')}
        ${card(state.students.length, '', esc(L.clients), '', 'students')}
        ${card(hours.toFixed(1), esc(t('unit_hr')), esc(t('home_hours_wk_short')), '', 'week')}
        ${card(weekKm.km > 0 ? weekKm.km.toFixed(1) : '—', 'km', esc(weekKm.real ? t('home_km_optimized') : t('home_km_estimated')) + ' · ' + esc(t('km_incl_return')), '', 'route')}
        ${card(state.settings.travelMargin ?? 3, esc(t('unit_min')), esc(t('home_margin_safety')), '', 'settings')}
      </div>`;
  },

  // Home, top: the day's map with the date and Today/Tomorrow over it.
  _homeMapHtml(empty){
    const date = this.homeDateISO(), isToday = date === this.todayISO();
    return `
      <div class="home-mapwrap${empty ? ' empty' : ''}">
        <div id="home-map" class="home-map"></div>
        <div class="home-mapbar">
          ${this._profileBtn()}<div class="home-datepill"><span>${esc(this._homeGreeting || '')}</span><b>${esc(this.prettyDate(date))}</b></div>
        </div>
        ${this._homeDaysHtml(date)}
      </div>`;
  },

  // The next 7 days over the map. A set week shows weekdays, day-by-day work
  // shows dates, and both show both.
  _homeDaysHtml(date){
    const today = this.todayISO();
    const hasWeek = Scheduler.countTotal(state.schedule || {}) > 0;
    const hasDays = (state.jobs || []).some(j => j.date >= today);
    const out = [];
    for(let i = 0; i < 7; i++){
      const d = i ? QuickNote._addDays(today, i) : today;
      const wd = DAYS[Scheduler.weekdayOf(d)] || '', dm = String(+d.slice(8, 10));
      const label = hasWeek && !hasDays ? wd : !hasWeek && hasDays ? dm + '/' + (+d.slice(5, 7)) : wd + ' ' + dm;
      out.push(`<button class="home-pill${d === date ? ' on' : ''}" data-click="App.setHomeDay" data-args="${jsa(i)}">${esc(i === 0 ? t('day_today') : label)}</button>`);
    }
    return `<div class="home-days">${out.join('')}</div>`;
  },

  // Who to call for an item on the agenda, if a number is on file.
  _agendaPhone(x){
    const p = x.kind === 'lesson' ? ((state.students || []).find(s => s.id === x.id) || {}).phone
      : ((state.jobs || []).find(j => j.id === x.id) || {}).phone;
    return p ? String(p).replace(/[^\d+]/g, '') : '';
  },

  _homeTodayHtml(L, placedCount, totalLessons, weekKm, unplacedStudents){
    const date = this.homeDateISO(), isToday = date === this.todayISO();
    const day = Scheduler.weekdayOf(date);
    const items = this._todayAgenda(date);
    // Nothing entered yet: the day comes first — it is planned in a second.
    const firstRun = !state.students.length && !(state.jobs || []).length;
    const now = new Date(), nowMin = isToday ? now.getHours() * 60 + now.getMinutes() : -1;
    const next = !isToday ? null : items.find(x => !x.done && x.time && Scheduler.toMin(x.end || x.time) > nowMin);
    const timed = items.filter(x => x.time && !x.done);
    const main = next || (!isToday ? timed[0] : null);
    const kindIcon = { lesson: ico('book', 14), job: ico('tool', 14), errand: ico('bag', 14), fixed: ico('lock', 14) };
    const home = { id: 'home', address: state.settings.homeAddress || '' };
    // The drive into each timed stop, from home or from the stop before it.
    const legs = {};
    let prev = home;
    for(const x of timed){
      legs[x.id + '@' + x.time] = { min: Scheduler.travelEstMin(prev.id, prev.address, x.id, x.address, day, Scheduler.toMin(x.time)),
                                    km: Scheduler.travelEstKm(prev.id, prev.address, x.id, x.address, day) };
      prev = x;
    }
    const pseudo = timed.map(x => ({ studentId: x.id, address: x.address, start: x.time, end: x.end || x.time }));
    const km = pseudo.length ? Scheduler.dayKm(pseudo, day, state.settings) : 0;
    const last = timed[timed.length - 1];
    // The drive back home: counted in the day's km, so shown on its row too;
    // without it the legs on screen did not add up to the total.
    const backLeg = last ? { min: Scheduler.travelEstMin(last.id, last.address, 'home', home.address, day, Scheduler.toMin(last.end || last.time)),
                             km: Scheduler.travelEstKm(last.id, last.address, 'home', home.address, day) } : null;
    const homeAt = last ? Scheduler.toTime(Scheduler.toMin(last.end || last.time) + backLeg.min) : '';
    const daySave = state.savings && state.savings.days && (state.savings.days[date + '|errands'] || state.savings.days[date + '|day']);
    const saved = daySave ? this.savingsOf(daySave) : null;
    const dirs = (x) => `data-click="App.openLegInMaps" data-args="${jsa(null, { id: jss(x.id), address: x.address || '' })}"`;
    const card = (x, isMain) => {
      const phone = this._agendaPhone(x), leg = legs[x.id + '@' + x.time];
      const inMin = isMain && isToday && x.time ? Scheduler.toMin(x.time) - nowMin : null;
      return `<div class="home-card${isMain ? ' next-card main' : ''}" data-click="App.homeOpen" data-args="${jsa(jss(x.kind), jss(x.id))}">
        <div class="home-card-label">${isMain ? esc(t('home_next')) + ' · ' : ''}${esc(x.time || '—')}${x.end ? '–' + esc(x.end) : ''}${inMin != null && inMin > 0 ? ' · ' + esc(inMin < 60 ? tf('home_in_min', { n: inMin }) : tf('home_in_hm', { h: Math.floor(inMin / 60), m: inMin % 60 })) : ''}</div>
        <div class="home-card-title">${kindIcon[x.kind] || ''} ${esc(x.title)}</div>
        <div class="home-card-sub">${esc(x.address || '')}${leg ? ' · ' + leg.min + '′ ' + esc(t('ba_drive')) : ''}</div>
        ${isMain ? `<div class="home-card-actions">
          <button class="btn btn-primary" ${dirs(x)} data-stop>${ico('nav')} ${esc(t('home_go'))}</button>
          ${x.kind === 'job' || x.kind === 'errand' ? `<button class="home-card-btn" aria-label="${esc(t('job_done'))}" data-click="App.toggleJobDone" data-args="${jsa(jss(x.id))}" data-stop>✓</button>` : ''}
          ${phone ? `<a class="home-card-btn" href="tel:${esc(phone)}" data-click="UI.stop" data-stop aria-label="${esc(t('student_phone_label'))}">${ico('phone')}</a>` : ''}
        </div>` : ''}
      </div>`;
    };
    // The day as a route: home at the top, each stop a node on one line, the
    // drive into it written on the line above it, and home again at the end.
    const homeName = esc(t('wk_home_at'));
    const firstLeg = timed[0] && legs[timed[0].id + '@' + timed[0].time];
    const leaveAt = firstLeg ? Scheduler.toTime(Scheduler.toMin(timed[0].time) - firstLeg.min) : '';
    const leg = (l) => `<div class="rt-leg"><span>${ico('car', 12)} ${l.min}′ · ${l.km.toFixed(1)} km</span></div>`;
    const actions = (x) => x.kind === 'fixed' ? '' : x.kind !== 'lesson'
      ? `<button class="agenda-check" aria-label="${esc(t('job_done'))}" data-click="App.toggleJobDone" data-args="${jsa(jss(x.id))}" data-stop>${x.done ? '↺' : '✓'}</button>`
      : `${!x.done ? `<button class="agenda-check ghost" aria-label="${esc(t('df_cancel_btn'))}" title="${esc(t('df_cancel_btn'))}" ${x.oneOff ? `data-click="DayFill.unapply|App.renderHome" data-args="${jsaa([jss(x.date), jss(x.id)], [])}"` : `data-click="DayFill.askCancel" data-args="${jsa(jss(x.date), jss(x.id), jss(x.time || ''))}"`} data-stop>✕</button>` : ''}<button class="agenda-check" aria-label="${esc(t('pay_done_btn'))}" title="${esc(t('pay_done_btn'))}" data-click="Payments.toggleDone" data-args="${jsa(jss(x.date), jss(x.id), jss(x.time || ''))}" data-stop>${x.done ? '↺' : '✓'}</button>`;
    const row = (x) => {
      const l = legs[x.id + '@' + x.time];
      const swipe = x.kind === 'fixed' ? '' : x.kind !== 'lesson' ? ` data-swipe="job:${esc(x.id)}"` : ` data-swipe="slot:${day}:${esc(x.id)}:${esc(x.time || '')}:${esc(x.end || x.time || '')}"`;
      return `
      ${l && !x.done && x.time ? leg(l) : ''}
      <div class="agenda-row rt-stop k-${x.kind}${x.done ? ' done' : ''}${next && x === next ? ' next' : ''}${x.kind === 'fixed' ? ' fixed' : ''}${x.time ? '' : ' untimed'}" role="button" tabindex="0"${swipe}
        data-click="App.homeOpen" data-args="${jsa(jss(x.kind), jss(x.id))}">
        <div class="agenda-time">${x.time ? esc(x.time) : '—'}${x.end && x.time ? `<small>${esc(x.end)}</small>` : ''}</div>
        <div class="rt-node" aria-hidden="true">${kindIcon[x.kind] || ''}</div>
        <div class="agenda-body">
          <div class="agenda-title">${esc(x.title)}</div>
          <div class="agenda-sub">${esc([x.sub, x.address].filter(Boolean).join(' · '))}</div>
          ${x.note ? `<div class="agenda-note">${ico('edit', 11)} ${esc(x.note)}</div>` : ''}
        </div>
        ${actions(x)}
      </div>`;
    };
    const timedRows = items.filter(x => x.time && !x.done), untimed = items.filter(x => !x.time && !x.done), doneRows = items.filter(x => x.done);
    // The day as one column of tiles: arrival and departure on the left, who
    // and where in the middle. Leaving home first, coming back last.
    const PAL = ['#059669','#7c3aed','#d97706','#db2777','#ca8a04','#0891b2','#16a34a','#9333ea','#c2410c','#0284c7'];
    const colorOf = (x) => { if(x.kind !== 'lesson') return ''; const st = (state.students || []).find(z => z.id === x.id); return st && st.color != null ? ` style="--k:${PAL[Math.abs(st.color) % 10]}"` : ''; };
    const driveOf = (x) => { const l = legs[x.id + '@' + x.time]; return l && !x.done && x.time ? `<div class="tile-leg">${ico('car', 11)} ${l.min}′<small>${l.km.toFixed(1)} km</small></div>` : ''; };
    const tile = (x) => `<div class="tile k-${x.kind}${x.done ? ' done' : ''}"${colorOf(x)} role="button" tabindex="0" data-click="App.homeOpen" data-args="${jsa(jss(x.kind), jss(x.id))}">
        <div class="tile-time"><b>${esc(x.time || '—')}</b>${x.end && x.time ? `<small>${esc(x.end)}</small>` : ''}</div>
        <div class="tile-body"><span>${x.done ? '✓ ' : ''}${esc(x.title)}</span>${x.address ? `<small>${esc(x.address)}</small>` : ''}</div>${driveOf(x)}</div>`;
    const homeRow = (at, label, l) => at ? `<div class="tile home"><div class="tile-time"><b>${esc(at)}</b></div><div class="tile-body"><span>${esc(label)}</span></div>${l ? `<div class="tile-leg">${ico('car', 11)} ${l.min}′<small>${l.km.toFixed(1)} km</small></div>` : ''}</div>` : '';
    const board = `<div class="tiles">
      <div class="tiles-head"><b>${esc(DAYS_FULL[day] || '')}</b><small>${esc(String(+date.slice(8, 10)) + '/' + String(+date.slice(5, 7)))}</small></div>
      ${homeRow(leaveAt, t('tile_leave_home'))}
      ${items.length ? items.map(tile).join('') : ''}
      ${homeRow(homeAt, t('tile_back_home'), backLeg)}</div>`;
    return `
      <div class="home-sheet">
        ${firstRun ? '' : `<div class="home-summary">
          <div><b>${tf(timed.length === 1 ? 'home_stops_km_one' : 'home_stops_km', { n: timed.length, km: km.toFixed(1) })}</b>
            <span>${saved && saved.same && saved.km > 0.05 ? `<em>−${saved.km.toFixed(1)} km</em> · ` : ''}${homeAt ? esc(t('wk_home_at')) + ' ' + esc(homeAt) : ''}</span></div>
          <button class="btn btn-primary" id="home-plan" data-click="App.homePlan">${ico('nav')} ${esc(t('day_plan_btn'))}</button>
        </div>`}
        <div class="home-timeline">
          ${DayFill.of(date).cancel.map(c => { const st = (state.students || []).find(s => s.id === c.sid) || {};
            return `<div class="card-sm" style="margin:0 0 8px;display:flex;align-items:center;gap:8px;font-size:15px;opacity:.85">
              <span style="flex:1;text-decoration:line-through">${esc(c.start)} ${esc(st.name || '')}</span>
              <button class="chip chip-gray" style="border:none;cursor:pointer" data-click="DayFill.openFill" data-args="${jsa(jss(date), jss(c.start))}">${esc(t('df_fill_btn'))}</button>
              <button class="chip chip-gray" style="border:none;cursor:pointer" data-click="DayFill.restore|App.renderHome" data-args="${jsaa([jss(date), jss(c.sid), jss(c.start)], [])}">${esc(t('df_restore'))}</button></div>`; }).join('')}
          ${items.length ? `${board}<details class="fold home-route"><summary>${esc(t('home_route_details'))}</summary><div class="rt">
            ${timedRows.length ? `<div class="rt-home">${leaveAt ? `<div class="agenda-time" title="${esc(tf('day_leave_at', { time: leaveAt }))}">${esc(leaveAt)}</div>` : '<div class="agenda-time"></div>'}<div class="rt-node home" aria-hidden="true">${ico('home', 13)}</div><span>${homeName}${leaveAt ? ` · <b>${esc(tf('day_leave_at', { time: leaveAt }))}</b>` : ''}</span></div>` : ''}
            ${timedRows.map(row).join('')}
            ${last ? leg({ min: Scheduler.travelEstMin(last.id, last.address, 'home', home.address, day, Scheduler.toMin(last.end || last.time)), km: Scheduler.travelEstKm(last.id, last.address, 'home', home.address, day) }) : ''}
            ${last ? `<div class="rt-home end"><div class="agenda-time">${esc(homeAt)}</div><div class="rt-node home" aria-hidden="true">${ico('home', 13)}</div><span>${homeName}</span></div>` : ''}
          </div>
          ${untimed.length ? `<div class="rt-group">${esc(t('home_untimed'))}</div><div class="rt loose">${untimed.map(row).join('')}</div>` : ''}
          ${doneRows.length ? `<div class="rt-group">${esc(t('home_done_n').replace('{n}', doneRows.length))}</div><div class="rt loose">${doneRows.map(row).join('')}</div>` : ''}</details>` : firstRun ? `<div class="card-sm" style="padding:16px">
            <div style="font-weight:700;font-size:16.5px;margin-bottom:4px">${esc(t('first_title'))}</div>
            <div class="settings-sub" style="margin-bottom:10px">${esc(t('first_sub'))}</div>
            <textarea id="home-first-qn" rows="2" aria-label="${esc(t('first_title'))}" placeholder="${esc(t('home_add_ph'))}" style="width:100%;margin-bottom:10px"></textarea>
            <button class="btn btn-primary btn-full" data-click="App.homeQuickAdd" data-args="${jsa('home-first-qn')}">${ico('nav')} ${esc(t('first_go'))}</button>
            <button class="btn btn-secondary btn-full" style="margin-top:8px" data-click="App.nav" data-args="${jsa('students')}">${ico('users')} ${esc(t('first_weekly'))}</button>
            <button class="btn btn-secondary btn-full" style="margin-top:8px" data-click="App.startDemo">${ico('flag')} ${esc(t('demo_try'))}</button>
          </div>` : `<div class="card-sm" style="text-align:center;color:var(--text2);font-size:15px;padding:20px">${esc(t('home_today_empty'))}</div>`}
        </div>
        <div class="home-cal-row">
          ${timed.length && typeof Notification !== 'undefined' && Notification.permission === 'default' ? `<button class="btn btn-link" data-click="App.enableReminders">${ico('bell', 16)} ${esc(t('remind_enable'))}</button>` : ''}
          ${timed.length ? `<button class="btn btn-link" data-click="App.exportCalendar">${ico('calendar', 16)} ${esc(t('cal_add'))}</button>` : ''}
          <button class="btn btn-link" data-click="App.exportWeekCalendar">${ico('calendar', 16)} ${esc(t('cal_add_week'))}</button>
        </div>
      </div>
      ${unplacedStudents.length && !this._noPlanYet() ? `
      <div class="warning-banner" role="button" tabindex="0" style="margin-top:12px;cursor:pointer" data-click="App.openUnplacedList" data-keydown="App.openUnplacedList" data-keys="Enter Space">
        <span><b>${unplacedStudents.length} ${t('home_unplaced_suffix')}</b> · ${t('home_see_schedule')}</span>
      </div>` : ''}
      ${firstRun ? '' : this.backupBannerHtml()}
      ${firstRun ? '' : this._homeStatsHtml(L, placedCount, totalLessons, weekKm)}`;
  },

  // Add from the home screen: errands go straight in as boxes, no form.
  homeQuickAdd(boxId){
    const box = document.getElementById(boxId || 'fab-qn');
    const text = box ? box.value.trim() : '';
    if(!text) return;
    // A sentence about a client ("Γιώργος δεν μπορεί Τρίτη 5–7") changes the
    // client; anything else is an errand, as before. With AI on this waits
    // for the answer, so the errand path follows only if it was not one.
    if(AiAssist.available() && AiAssist.on() && AiAssist.looksLikeClient(text)){
      this.clientCommandSmart(text).then(h => { if(h){ if(box) box.value = ''; this.renderHome(); } else this._quickAddErrand(text, box, boxId); });
      return;
    }
    // A command first ("πού πάω μετά", "ακύρωσε ο Κώστας", "τι έχω αύριο"):
    // it only shows, opens, or asks before it changes anything.
    try{ const vc = VoiceCommand.parse(text, state.students); if(vc && VoiceCommand.run(vc)){ if(box) box.value = ''; this.fabSheetClose && this.fabSheetClose(); return; } }catch(e){ console.warn('voice command failed', e); }
    if(this.clientCommand(text)){ if(box) box.value = ''; this.renderHome(); return; }
    if(AiAssist.available() && AiAssist.looksLikeClient(text)) AiAssist.maybeAsk();
    this._quickAddErrand(text, box, boxId);
  },
  _quickAddErrand(text, box, boxId){
    const known = [...(state.jobs || []).map(j => j.name), ...(state.students || []).map(s => s.name)];
    const base = this.homeDateISO();
    // With AI on, one message is cut by meaning (a pause is not a new errand);
    // without it, or if it fails, the rules cut it.
    if(AiAssist.on() && AiAssist.available() && !this._dayAiBusy){
      this._dayAiBusy = true;
      if(box) box.disabled = true;
      AiAssist.dayItems(text).then(ai => {
        this._dayAiBusy = false; if(box) box.disabled = false;
        this._quickAddErrandItems(ai && ai.length ? ai : QuickNote.parseMany(text, this.todayISO(), known), box, boxId);
      });
      return;
    }
    this._quickAddErrandItems(QuickNote.parseMany(text, this.todayISO(), known), box, boxId);
  },
  _quickAddErrandItems(items, box, boxId){
    const base = this.homeDateISO();
    if(!items.length) return;
    const mode = state.scheduleMode;
    state.scheduleMode = 'errands';
    try{ this._addNoteItems(items.map(it => ({ ...it, date: it.date || base })), { render: false }); }
    finally{ state.scheduleMode = mode; }
    if(box) box.value = '';
    this.renderHome();
    // From the first-run card the day is planned straight away.
    if(boxId) try{ this.homePlan(); }catch(e){}
  },

  // ── Addresses that look wrong ───────────────────────────────────────────
  // One mistyped address can cost more km than all the planning saves: a
  // street with no town was placed 28 km away and the week went from 118 to
  // 150 km. Three signs, by straight-line distance on the device:
  //  · far: far from home AND from every other client, and well beyond the rest;
  //  · vague: no town and no postcode in the address, so the map guessed;
  //  · at home: placed exactly on the home's point though the address is another.
  // "It is right" hides it until the point changes.
  ADDR_OK_KEY: 'rp_addr_ok',
  _addrOk(){ try{ return JSON.parse(localStorage.getItem(this.ADDR_OK_KEY) || '{}') || {}; }catch(e){ return {}; } },
  addressWarnings(){
    const C = state.coords || {}, home = C.home, ok = this._addrOk(), out = [];
    const sts = (state.students || []).filter(s => C[s.id] && Scheduler.validCoord(C[s.id]));
    const km = (a, b) => Scheduler.haversineKm(a, b);
    const fromHome = home ? sts.map(s => km(home, C[s.id])).sort((a, b) => a - b) : [];
    const median = fromHome.length ? fromHome[Math.floor(fromHome.length / 2)] : 0;
    const homeKey = normalizeSearchText(state.settings.homeAddress || '');
    for(const s of sts){
      const c = C[s.id], key = s.id + '|' + c.lat.toFixed(5) + ',' + c.lon.toFixed(5);
      if(ok[key]) continue;
      const addr = String(s.address || '').trim();
      let why = null, dist = 0;
      if(home){
        dist = km(home, c);
        let near = Infinity;
        for(const o of sts) if(o.id !== s.id) near = Math.min(near, km(C[o.id], c));
        if(dist > 15 && near > 8 && dist > 2.5 * Math.max(median, 1)) why = 'far';
        else if(Math.abs(c.lat - home.lat) < 1e-6 && Math.abs(c.lon - home.lon) < 1e-6 && addr && normalizeSearchText(addr) !== homeKey) why = 'athome';
      }
      if(!why && addr && c.src !== 'pin' && !addr.includes(',') && !/\d{3}\s?\d{2}/.test(addr)) why = 'vague';
      if(why) out.push({ st: s, why, km: dist, key });
    }
    return out;
  },
  addressBannerHtml(){
    const w = this.addressWarnings();
    if(!w.length) return '';
    return `<div class="card-sm" style="margin:0 16px 12px;border-color:var(--orange,#e8a33d)">
      <div style="font-weight:700;margin-bottom:6px">${ico('pin', 16)} ${esc(t('addr_check_title'))}</div>
      ${w.map(x => `<div style="display:flex;align-items:center;gap:8px;padding:6px 0;font-size:15px;border-top:1px solid var(--border)">
        <span style="flex:1">${esc(tf({ far: 'addr_far', vague: 'addr_vague', athome: 'addr_athome' }[x.why], { name: x.st.name || '', km: Math.round(x.km), addr: x.st.address || '' }))}</span>
        <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.nav|App.openStudentDrawer" data-args="${jsaa(['students'], [jss(x.st.id)])}">${esc(t('addr_fix'))}</button>
        <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.addressIsRight" data-args="${jsa(jss(x.key))}">${esc(t('addr_ok'))}</button>
      </div>`).join('')}</div>`;
  },
  addressIsRight(key){
    const ok = this._addrOk(); ok[key] = 1;
    try{ localStorage.setItem(this.ADDR_OK_KEY, JSON.stringify(ok)); }catch(e){}
    try{ this.renderSchedule(); }catch(e){}
    try{ if(state.currentScreen === 'students') this.renderStudents(); }catch(e){}
  },

  // ── Before / after ──────────────────────────────────────────────────────
  // Kept on the device: the latest week, and one record per planned date.
  recordSavings(scope, key, rec){
    if(!state.savings) state.savings = { week: null, days: {} };
    const r = { ...rec, at: new Date().toISOString() };
    if(scope === 'week'){
      state.savings.week = r;
      try{ if(this._deckAt >= 0) this._deckNumbers(); }catch(e){}
      // One entry per calendar week it was planned in, so planning the same
      // week again replaces its entry and the month's total never counts it twice.
      const sv = this.savingsOf(r);
      if(sv && sv.same){
        const h = state.savings.history = state.savings.history || {};
        h[this.isoWeekOf(r.at)] = { at: r.at, km: Math.max(0, sv.km), minutes: Math.max(0, sv.minutes), litres: Math.max(0, sv.litres), eur: Math.max(0, sv.eur), co2: Math.max(0, sv.co2) };
      }
    }
    else state.savings.days[key] = r;
    Storage.saveSavings(state.savings);
    try{ Usage.ping(scope === 'week' ? 'week' : 'day', this.savingsOf(r)); Usage.maybeAsk(); }catch(e){}
    return r;
  },
  // Saving = before minus after. Kilometres only when both sides have the same
  // stops: fitting more in is said separately, never turned into kilometres.
  isoWeekOf(iso){
    const d = new Date(iso), t0 = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()), w = new Date(t0);
    w.setUTCDate(w.getUTCDate() + 4 - (w.getUTCDay() || 7));
    return w.getUTCFullYear() + '-W' + String(Math.ceil(((w - Date.UTC(w.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7)).padStart(2, '0');
  },
  // What the weeks planned this calendar month saved, summed.
  monthSavings(now = new Date()){
    const h = (state.savings && state.savings.history) || {};
    const out = { weeks: 0, km: 0, minutes: 0, eur: 0, co2: 0 };
    for(const k of Object.keys(h)){
      const d = new Date(h[k].at);
      if(d.getFullYear() !== now.getFullYear() || d.getMonth() !== now.getMonth()) continue;
      out.weeks++; out.km += h[k].km; out.minutes += h[k].minutes; out.eur += h[k].eur; out.co2 += h[k].co2;
    }
    return out;
  },
  savingsOf(rec){
    if(!rec || !rec.before || !rec.after) return null;
    const b = rec.before, a = rec.after, fuel = state.settings.fuelConsumption || 7;
    const same = b.stops === a.stops;
    const km = same ? b.km - a.km : 0, drive = same ? b.drive - a.drive : 0, idle = same ? b.idle - a.idle : 0;
    const litres = km / 100 * fuel;
    return { same, more: a.stops - b.stops, km, drive, idle, minutes: drive + idle,
             litres, co2: litres * this.co2PerLitre(),
             eur: litres * this.fuelPrice(), pct: same && b.km > 0 ? km / b.km * 100 : 0 };
  },
  // Kilograms of CO2 from burning a litre, by fuel (tank-to-wheel figures in
  // common use: petrol 2.31, diesel 2.68, LPG 1.61).
  CO2_KG_PER_L: { petrol: 2.31, diesel: 2.68, lpg: 1.61 },
  co2PerLitre(){ return this.CO2_KG_PER_L[(state.settings && state.settings.fuelType) || 'petrol'] || 2.31; },
  WEEKS_PER_MONTH: 4.2,
  WEEKS_PER_YEAR: 48,
  // The savings as a ledger strip that rolls slowly (still for reduced
  // motion); touching it holds it. Only measured gains: nothing when the plan
  // is not shorter than the simple placement.
  _savingsStripHtml(rec){
    const s0 = this.savingsOf(rec);
    if(!s0) return '';
    // The figures are the table's: before minus after, even when more
    // appointments fit now (then it also says so, and km per appointment).
    // With fewer appointments than before there is no honest claim.
    const b = rec.before, a = rec.after;
    if(s0.more < 0) return '';
    const fuel = state.settings.fuelConsumption || 7;
    const km = b.km - a.km, litres = km / 100 * fuel;
    const s = { more: s0.more, km, drive: b.drive - a.drive, idle: b.idle - a.idle, litres, eur: litres * this.fuelPrice(), co2: litres * this.co2PerLitre() };
    s.minutes = s.drive + s.idle;
    const per = b.stops > 0 && a.stops > 0 ? b.km / b.stops - a.km / a.stops : 0;
    if(s.km <= 0.05 && !(s.more > 0)) return '';
    // Everything the old table said, week then month then year.
    const W = this.WEEKS_PER_MONTH, Y = this.WEEKS_PER_YEAR;
    const hm = (m) => { m = Math.round(m); return (m >= 60 ? Math.floor(m / 60) + ' ' + t('unit_hr') + ' ' : '') + (m % 60 ? (m % 60) + '′' : ''); };
    const n1 = (x) => x.toFixed(1).replace('.', ',');
    const it = (v, l) => `<span class="strip-it"><b>${v}</b><small>${esc(l)}</small></span>`;
    const items = [
      s.more > 0 ? it('+' + s.more, t('strip_more')) : '',
      s.km > 0.05 ? it('−' + n1(s.km) + ' km', t('strip_week')) : '',
      s.more > 0 && per > 0.05 ? it('−' + n1(per) + ' km', t('strip_per_appt')) : '',
      s.drive >= 1 ? it('−' + hm(s.drive), t('strip_drive')) : '',
      s.idle >= 1 ? it('−' + hm(s.idle), t('strip_wait')) : '',
      s.litres >= 0.05 ? it('−' + n1(s.litres) + ' L', t('strip_fuel')) : '',
      s.eur >= 0.005 ? it('−€' + n1(s.eur), t('strip_cost')) : '',
      s.co2 >= 0.05 ? it('−' + n1(s.co2) + ' kg', t('strip_co2')) : '',
      s.km > 0.05 ? it('−' + Math.round(s.km * W) + ' km', t('strip_month')) : '',
      s.minutes * W >= 1 ? it('−' + hm(s.minutes * W), t('strip_month')) : '',
      s.eur * W >= 1 ? it('−€' + Math.round(s.eur * W), t('strip_month')) : '',
      s.km > 0.05 ? it('−' + Math.round(s.km * Y) + ' km', t('strip_year')) : '',
      s.eur * Y >= 1 ? it('−€' + Math.round(s.eur * Y), t('strip_year')) : '',
      s.co2 * Y >= 1 ? it('−' + Math.round(s.co2 * Y) + ' kg CO₂', t('strip_year')) : '',
    ].join('');
    return `<div class="strip" role="group" aria-label="${esc(t('ba_title'))}"><div class="strip-track"><div>${items}</div></div></div>`;
  },
  // Rolls by itself, but is an ordinary scroller: swipe it, and it waits.
  _stripRoll(){
    const el = document.querySelector && document.querySelector('.strip');
    if(!el || typeof el.addEventListener !== 'function' || el._rolling) return;
    el._rolling = true;
    let hold = 0, acc = 0;
    const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const stop = () => { hold = Date.now() + 4000; };
    ['touchstart', 'pointerdown', 'wheel'].forEach(ev => el.addEventListener(ev, stop, { passive: true }));
    // One strip with a start and an end: it drifts to the end, rests, goes back
    // to the start, rests. A swipe pauses it for a few seconds.
    let dir = 1, rest = 0;
    const tick = () => {
      if(!el.isConnected) return;
      const max = el.scrollWidth - el.clientWidth, now = Date.now();
      if(!calm && now > hold && now > rest && max > 0){
        if(dir > 0){
          if(el.scrollLeft >= max - 1){ dir = -1; rest = now + 2500; }
          else el.scrollLeft = el.scrollLeft + 0.5;
        } else {
          if(el.scrollLeft <= 1){ dir = 1; rest = now + 2500; }
          else el.scrollLeft = Math.max(0, el.scrollLeft - 6);
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  },
  // The week's before and after, all at once: the saving large, both weeks as
  // bars to scale, then every gain in a grid, then month and year. Replaces
  // the rolling strip, which showed one figure at a time.
  _weekSavingsHtml(rec){
    const s0 = this.savingsOf(rec);
    if(!s0 || s0.more < 0) return '';
    const b = rec.before, a = rec.after;
    const fuel = state.settings.fuelConsumption || 7, price = this.fuelPrice(), co2k = this.co2PerLitre();
    const R = b.range || null;
    // The plain placement is a range when it was measured several times.
    const isRange = !!R && R.km[1] - R.km[0] >= 2 && rec.kind !== 'own';
    const kmLo = isRange ? R.km[0] : b.km, kmHi = isRange ? R.km[1] : b.km;
    const gLo = Math.max(0, kmLo - a.km), gHi = Math.max(0, kmHi - a.km), km = b.km - a.km;
    if(km <= 0.05 && gHi <= 0.05 && !(s0.more > 0)) return '';
    const W = this.WEEKS_PER_MONTH, Y = this.WEEKS_PER_YEAR;
    const loc = state.settings.language || 'el';
    const big = (x) => Math.round(x).toLocaleString(loc);
    const n1 = (x) => x.toFixed(1).replace('.', ',');
    const hm = (m) => { m = Math.round(m); return m >= 60 ? Math.floor(m / 60) + t('unit_hr') + (m % 60 ? ' ' + (m % 60) + '′' : '') : m + '′'; };
    // "50–80" when the range is real, the single figure otherwise.
    const rg = (lo, hi, f) => isRange && Math.round(hi) - Math.round(lo) >= 1 ? f(lo) + '–' + f(hi) : f((lo + hi) / 2);
    const kmGain = rg(gLo, gHi, (x) => isRange ? big(x) : n1(x));
    const pctLo = kmHi > 0 ? Math.round(gLo / kmHi * 100) : 0, pctHi = kmLo > 0 ? Math.round(gHi / kmLo * 100) : 0;
    const pct = isRange ? (pctHi > pctLo ? pctLo + '–' + pctHi : String(pctHi)) : String(b.km > 0 ? Math.round(km / b.km * 100) : 0);
    const L = (x) => x / 100 * fuel;
    const drive = b.drive - a.drive, wait = b.idle - a.idle, tilde = isRange ? '≈' : '';
    const label = rec.kind === 'own' ? t('ba_before_own') : t('ba_before_week');
    const mx = Math.max(a.km, kmHi) || 1;
    const cell = (v, l, i) => `<div class="sv-cell" style="--i:${i}"><b>${v}</b><small>${esc(l)}</small></div>`;
    let i = 0;
    const cells = [
      s0.more > 0 ? cell('+' + s0.more, t('strip_more'), i++) : '',
      drive >= 1 ? cell(tilde + '−' + hm(drive), t('strip_drive'), i++) : '',
      wait >= 1 ? cell(tilde + '−' + hm(wait), t('strip_wait'), i++) : '',
      L(gHi) >= 0.05 ? cell('−' + rg(L(gLo), L(gHi), n1) + ' L', t('strip_fuel'), i++) : '',
      L(gHi) * price >= 0.05 ? cell('−€' + rg(L(gLo) * price, L(gHi) * price, isRange ? big : n1), t('strip_cost'), i++) : '',
      L(gHi) * co2k >= 0.05 ? cell('−' + rg(L(gLo) * co2k, L(gHi) * co2k, n1) + ' kg', t('strip_co2'), i++) : '',
    ].join('');
    const per = (v, f) => `<div><small>${esc(f)}</small><b>−${rg(gLo * v, gHi * v, big)} km</b>${L(gHi) * price * v >= 1 ? `<span>−€${rg(L(gLo) * price * v, L(gHi) * price * v, big)}</span>` : ''}</div>`;
    const beforeTxt = isRange ? big(kmLo) + '–' + big(kmHi) : n1(b.km);
    return `<div class="sv-card" role="group" aria-label="${esc(t('ba_title'))}">
      <div class="sv-head"><span>${esc(t('ba_title'))}</span>${+pct.split('–').pop() > 0 ? `<b class="sv-pct">−${pct}%</b>` : ''}</div>
      ${gHi > 0.05 ? `<div class="sv-big">−${kmGain} km${rec.kind === 'own' ? '' : ` <small>${esc(t('strip_week'))}</small>`}</div>` : ''}
      <div class="sv-row"><small>${esc(label)}</small><div class="sv-bar before${isRange ? ' range' : ''}" style="--w:${Math.max(6, Math.round(kmHi / mx * 100))}%;--lo:${Math.round(kmLo / Math.max(kmHi, 1) * 100)}%"></div><b>${beforeTxt} km</b></div>
      <div class="sv-row"><small>${esc(t('ba_after'))}</small><div class="sv-bar after" style="--w:${Math.max(6, Math.round(a.km / mx * 100))}%"></div><b>${n1(a.km)} km</b></div>
      ${cells ? `<div class="sv-grid">${cells}</div>` : ''}
      ${gHi > 0.05 ? `<div class="sv-year">${per(W, t('strip_month'))}${per(Y, t('strip_year'))}</div>` : ''}
      ${isRange ? `<div class="sv-note">${esc(t('sv_note'))}</div>` : ''}
    </div>`;
  },
  _savingsCardHtml(rec, scope){
    const s = this.savingsOf(rec);
    if(!s) return '';
    const b = rec.before, a = rec.after;
    const label = scope === 'week' ? (rec.kind === 'own' ? t('ba_before_own') : t('ba_before_week')) : (rec.kind === 'time' ? t('ba_before_time') : t('ba_before_typed'));
    const row = (name, m, strong) => `<div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;${strong ? 'font-weight:700' : 'color:var(--text2)'}">
        <span>${esc(name)}</span><span style="white-space:nowrap">${m.km.toFixed(1)} km · ${Math.round(m.drive)}′ ${esc(t('ba_drive'))}${m.idle >= 1 ? ' · ' + Math.round(m.idle) + '′ ' + esc(t('ba_wait')) : ''}</span></div>`;
    // A day has two natural "before"s (as written, by due time): when they
    // differ, the saving is given from–to, like the week's.
    const R = scope === 'day' && b.range && b.range.km[1] - b.range.km[0] >= 1 ? b.range : null;
    const fuelL0 = state.settings.fuelConsumption || 7;
    let verdict;
    if(!s.same && s.more > 0) verdict = tf('ba_more', { n: s.more });
    else if(s.km < 0.05 && s.minutes < 1) verdict = t('ba_already_good');
    else if(s.km < -0.05) verdict = tf('ba_trade', { min: Math.round(s.minutes), km: (-s.km).toFixed(1) });
    else if(R && s.same && R.km[1] - a.km > 0.05){
      const gl = Math.max(0, R.km[0] - a.km), gh = R.km[1] - a.km;
      const ml = Math.max(0, Math.round(R.drive[0] + R.idle[0] - a.drive - a.idle)), mh = Math.max(0, Math.round(R.drive[1] + R.idle[1] - a.drive - a.idle));
      const eu = (g) => (g / 100 * fuelL0 * this.fuelPrice());
      verdict = tf('ba_saved', { km: gl.toFixed(1) + '–' + gh.toFixed(1), min: ml + '–' + mh, eur: eu(gl).toFixed(2) + '–' + eu(gh).toFixed(2),
        pct: Math.round(gl / R.km[1] * 100) + '–' + Math.round(gh / Math.max(R.km[0], 0.1) * 100) });
    }
    else verdict = tf('ba_saved', { km: Math.max(0, s.km).toFixed(1), min: Math.max(0, Math.round(s.minutes)), eur: Math.max(0, s.eur).toFixed(2), pct: Math.max(0, Math.round(s.pct)) });
    // Same stops on both sides: the comparison as a small table — km,
    // driving, waiting, fuel and CO2, before, after and the difference.
    let table = row(label, b, false) + row(t('ba_after'), a, true), year = '';
    // The full table always: km, driving, waiting, fuel, money and CO₂ for
    // both weeks, even when the app also fits more lessons than the "before"
    // (then a row says how many, and the differences are of the whole weeks).
    // An empty "before" (nothing placed) keeps the two plain lines.
    if(b.stops > 0){
      const fuelL = state.settings.fuelConsumption || 7;
      const r = { km: b.km - a.km, drive: b.drive - a.drive, idle: b.idle - a.idle };
      r.litres = r.km / 100 * fuelL; r.eur = r.litres * this.fuelPrice(); r.co2 = r.litres * this.co2PerLitre();
      const fuel = state.settings.fuelConsumption || 7, price = this.fuelPrice(), co2 = this.co2PerLitre();
      const L = (km) => km / 100 * fuel;
      const sign = (v, d, unit) => Math.abs(v) < 0.05 ? '—' : (v > 0 ? '−' : '+') + Math.abs(v).toFixed(d) + unit;
      const hm = (m) => { m = Math.round(m); return m >= 60 ? Math.floor(m / 60) + esc(t('unit_hr')) + String(m % 60).padStart(2, '0') + '′' : m + '′'; };
      const signT = (m) => Math.abs(m) < 1 ? '—' : (m > 0 ? '−' : '+') + hm(Math.abs(m));
      const tr = (name, x, y, gain, good) => `<tr><th scope="row">${esc(name)}</th><td>${x}</td><td>${y}</td><td class="${good ? 'ba-good' : ''}">${gain}</td></tr>`;
      table = `<table class="ba-table">
        <thead><tr><td></td><th scope="col">${esc(t('ba_col_before'))}</th><th scope="col">${esc(t('ba_after'))}</th><th scope="col">${esc(t('ba_col_gain'))}</th></tr></thead>
        <tbody>
        ${s.same ? '' : tr(t('ba_row_stops'), String(b.stops), String(a.stops), (s.more > 0 ? '+' : '') + s.more, s.more > 0)}
        ${tr(t('ba_row_km'), R ? R.km[0].toFixed(1) + '–' + R.km[1].toFixed(1) : b.km.toFixed(1), a.km.toFixed(1), R ? '−' + Math.max(0, R.km[0] - a.km).toFixed(1) + '–' + Math.max(0, R.km[1] - a.km).toFixed(1) : sign(r.km, 1, ' km'), R ? R.km[1] - a.km > 0.05 : r.km > 0.05)}
        ${tr(t('ba_row_drive'), hm(b.drive), hm(a.drive), signT(r.drive), r.drive >= 1)}
        ${b.idle >= 1 || a.idle >= 1 ? tr(t('ba_row_idle'), hm(b.idle), hm(a.idle), signT(r.idle), r.idle >= 1) : ''}
        ${tr(t('ba_row_fuel'), L(b.km).toFixed(1) + ' L', L(a.km).toFixed(1) + ' L', sign(r.litres, 1, ' L'), r.litres > 0.05)}
        ${tr(t('ba_row_cost'), '€' + (L(b.km) * price).toFixed(2), '€' + (L(a.km) * price).toFixed(2), sign(r.eur, 2, ' €'), r.eur > 0.005)}
        ${tr('CO₂', (L(b.km) * co2).toFixed(1) + ' kg', (L(a.km) * co2).toFixed(1) + ' kg', sign(r.co2, 1, ' kg'), r.co2 > 0.05)}
        </tbody></table>
        <div class="ba-note">${esc(label)}</div>`;
      if(scope === 'week' && s.same && s.km > 0.05){
        const w = this.WEEKS_PER_YEAR;
        year = `<div class="ba-year">${esc(tf('ba_year', { w, km: Math.round(s.km * w), h: Math.round(s.minutes * w / 60), eur: Math.round(s.eur * w), co2: Math.round(s.co2 * w) }))}</div>`;
      }
    }
    let month = '';
    if(scope === 'week'){
      // A month is 4.2 weeks (52 / 12 = 4.33; 4.2 leaves room for a week off).
      if(s.km > 0.05) month = `<div class="ba-year">${esc(tf('ba_month', { n: this.WEEKS_PER_MONTH, km: Math.round(s.km * this.WEEKS_PER_MONTH), h: (s.minutes * this.WEEKS_PER_MONTH / 60).toFixed(1), eur: Math.round(s.eur * this.WEEKS_PER_MONTH) }))}</div>`;
    }
    return `
      <div class="ba-card" style="margin:0 16px 12px;padding:12px 14px;border-radius:14px;background:var(--bg2);border:1px solid var(--border);font-size:15px">
        <div style="font-size:13px;font-weight:700;letter-spacing:.5px;color:var(--text3);text-transform:uppercase;margin-bottom:4px">${esc(t('ba_title'))}</div>
        ${table}
        <div style="margin-top:6px;padding-top:8px;border-top:1px solid var(--border);color:var(--green);font-weight:700">${esc(verdict)}</div>
        ${month}${year}
      </div>`;
  },

  // ── The + button ────────────────────────────────────────────────────────
  // One tap opens the choices in an arc above it (a list beside it on a
  // laptop); holding it starts dictation straight away. The screen you are
  // on decides which choice comes first.
  // Three choices. Dictation is the long press on + (and the microphone in the errand sheet);
  // planning is the button on Home and on Day.
  _fabItems(){
    const L = getLabels();
    const all = {
      errand: { icon: ico('bag', 24), label: t('fab_errand'), run: () => this.fabSheetOpen() },
      job:    { icon: ico('flag', 24), label: t('fab_job'), run: () => { this.nav('schedule'); state.scheduleMode = 'day'; this.renderSchedule(); this.openJobDrawer(null); } },
      client: { icon: ico('user', 24), label: L.client, run: () => { this.nav('students'); this.openStudentDrawer(null); } },
      voice:  { icon: ico('mic', 24), label: t('fab_voice'), run: () => this.fabVoice() },
      plan:   { icon: ico('nav', 24), label: t('fab_plan'), run: () => { this.nav('home'); this.homePlan(); } },
    };
    const order = state.currentScreen === 'students' ? ['client', 'errand', 'job']
      : state.currentScreen === 'schedule' ? ['job', 'errand', 'client']
      : ['errand', 'job', 'client'];
    return order.map(k => ({ key: k, ...all[k] }));
  },
  fabIsOpen(){ const m = document.getElementById('fab-menu'); return !!(m && m.classList.contains('open')); },
  fabToggle(){ this.fabIsOpen() ? this.fabClose() : this.fabOpen(); },
  fabOpen(){
    const menu = document.getElementById('fab-menu'), fab = document.getElementById('nav-fab');
    if(!menu || !fab) return;
    const r = fab.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const items = this._fabItems(), W = window.innerWidth, side = W >= 1100;
    const n = items.length, R = 132, pad = 54;
    // The arc is centred on the screen and sits clear above the bar, whatever
    // slot the button has; the items still fly out of the button itself.
    const navTop = (document.querySelector('nav')?.getBoundingClientRect().top) || cy;
    const ax = W / 2, ay = navTop - 52;
    menu.innerHTML = items.map((it, i) => {
      let x, y;
      if(side){ x = r.right + 60; y = r.top + 40 + i * 84; }
      else {
        const a = (-162 + i * (144 / (n - 1))) * Math.PI / 180;     // an upward arc, left to right
        x = Math.min(W - pad, Math.max(pad, ax + R * Math.cos(a)));
        y = ay + R * Math.sin(a) + R * 0.32;
      }
      return `<button class="fab-item${i === 0 ? ' first' : ''}" style="left:${x}px;top:${y}px;--dx:${cx - x}px;--dy:${cy - y}px;--delay:${i * 0.025}s"
        data-click="App.fabRun" data-args="${jsa(jss(it.key))}">${it.icon}<span>${esc(it.label)}</span></button>`;
    }).join('');
    menu.offsetWidth;                         // lay out the closed state first, so it animates open
    menu.classList.add('open'); fab.classList.add('open');
  },
  fabClose(){
    document.getElementById('fab-menu')?.classList.remove('open');
    document.getElementById('nav-fab')?.classList.remove('open');
  },
  fabRun(key){
    const it = this._fabItems().find(x => x.key === key);
    this.fabClose();
    if(it) it.run();
  },
  fabPress(){
    clearTimeout(this._fabTimer);
    this._fabLong = false;
    this._fabTimer = setTimeout(() => { this._fabLong = true; this.fabClose(); this.fabVoice(); }, 550);
  },
  fabRelease(){ clearTimeout(this._fabTimer); },
  fabClick(e){
    if(this._fabLong){ this._fabLong = false; if(e) e.preventDefault(); return; }
    this.fabToggle();
  },

  // A short sheet to type (or say) what has to be done; it goes in as boxes,
  // for today or tomorrow, like the line that used to sit on the home screen.
  fabSheetOpen(){
    const body = document.getElementById('fab-sheet-body');
    if(!body) return;
    const tomorrow = state.homeDay === 1, other = (state.homeDay | 0) > 1;
    body.innerHTML = `
      <div style="padding:4px 20px 20px">
        <div style="font-family:'Inter',sans-serif;font-size:20.5px;font-weight:800;margin-bottom:12px">${esc(t('fab_errand_title'))}</div>
        <div style="display:flex;gap:6px;margin-bottom:10px">
          <button class="chip ${!tomorrow && !other ? 'chip-blue' : 'chip-gray'}" style="border:none;cursor:pointer" data-click="App.fabSetDay" data-args="${jsa(0)}">${esc(t('day_today'))}</button>
          <button class="chip ${tomorrow ? 'chip-blue' : 'chip-gray'}" style="border:none;cursor:pointer" data-click="App.fabSetDay" data-args="${jsa(1)}">${esc(t('day_tomorrow'))}</button>
          ${other ? `<button class="chip chip-blue" style="border:none;cursor:pointer">${esc(this.prettyDate(this.homeDateISO()))}</button>` : ''}
        </div>
        <textarea id="fab-qn" autocomplete="off" placeholder="${esc(t('home_add_ph'))}"
          data-keydown="App.fabSheetAdd" data-keys="Enter!shift" data-prevent></textarea>
        <div style="display:flex;gap:8px;margin-top:12px">
          <button class="btn btn-secondary fab-mic" id="fab-mic" style="flex:0 0 56px;font-size:20.5px" data-click="App.fabVoice" aria-label="${esc(t('fab_voice'))}">${ico('mic', 20)}</button>
          <button class="btn btn-secondary" id="fab-cam" style="flex:0 0 56px" data-click="App.fabNotesPhoto" aria-label="${esc(t('notes_btn'))}" title="${esc(t('notes_btn'))}">${ico('camera', 20)}</button>
          <button class="btn btn-primary" style="flex:1" data-click="App.fabSheetAdd">${esc(t('qn_add'))}</button>
          <input type="file" id="fab-notes-file" accept="image/*" hidden data-change="App._notesPicked" data-change-args="${jsa(UI_EL)}">
        </div>
        <p style="font-size:14px;color:var(--text3);margin-top:10px">${esc(t('fab_errand_hint'))}</p>
        ${state.students.length ? `<p style="font-size:14px;color:var(--text3);margin-top:6px">${ico('mic', 12)} ${esc(t('voice_examples'))}</p>` : ''}
      </div>`;
    document.getElementById('fab-sheet-overlay')?.classList.add('open');
    setTimeout(() => document.getElementById('fab-qn')?.focus(), 250);
  },
  fabSetDay(n){
    const box = document.getElementById('fab-qn'), text = box ? box.value : '';
    state.homeDay = n === 1 ? 1 : 0;
    this.fabSheetOpen();
    const again = document.getElementById('fab-qn'); if(again) again.value = text;
  },
  fabSheetClose(){
    this._fabStopVoice();
    document.getElementById('fab-sheet-overlay')?.classList.remove('open');
  },
  fabSheetAdd(){
    const box = document.getElementById('fab-qn');
    if(!box || !box.value.trim()) return;
    this._fabStopVoice();
    this.homeQuickAdd();
    this.fabSheetClose();
    if(state.currentScreen !== 'home') this.nav('home');
  },
  // Dictation where the browser offers it; otherwise the keyboard's own
  // microphone does the same job.
  // Once, before the first dictation: what the microphone is for.
  _voiceIntro(go){
    let seen = false; try{ seen = localStorage.getItem('rp_voice_intro') === '1'; }catch(e){}
    if(seen) return go();
    this.confirm(t('perm_voice_title'), t('perm_voice_text'), () => { try{ localStorage.setItem('rp_voice_intro', '1'); }catch(e){} go(); }, t('perm_continue'), false, t('perm_not_now'));
  },
  fabVoice(){
    if(!this._fabRec && !Plans.need('voice')) return;
    if(!this._fabRec && this._cloudVoiceAsk(() => this.fabVoice())) return;
    if(!this._fabRec && !this._recPath() && (window.SpeechRecognition || window.webkitSpeechRecognition)){ let seen = false; try{ seen = localStorage.getItem('rp_voice_intro') === '1'; }catch(e){} if(!seen) return this._voiceIntro(() => this.fabVoice()); }
    if(!document.getElementById('fab-sheet-overlay')?.classList.contains('open')) this.fabSheetOpen();
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const box = document.getElementById('fab-qn'), mic = document.getElementById('fab-mic');
    if(this._fabRec){ this._fabStopVoice(); return; }
    if(!SR && !this._recPath()){ Toast.show(t('fab_voice_none'), 'info', 5000); box?.focus(); return; }
    const start = box ? box.value.trim() : '', ph = box ? box.placeholder : '';
    this._fabRec = this._listen({
      onStatus: (msg) => { const b = document.getElementById('fab-qn'); if(b) b.placeholder = msg || ph; },
      onText: (said) => { const b = document.getElementById('fab-qn'); if(b) b.value = (start ? start + ', ' : '') + said; },
      onDone: (said) => { document.getElementById('fab-mic')?.classList.remove('on'); this._fabRec = null;
        const b = document.getElementById('fab-qn');
        if(said && b && b.value.trim()) this.fabSheetAdd(); else b?.focus(); },
    });
    if(this._fabRec) mic?.classList.add('on');
  },
  // ── Notes from a photo ─────────────────────────────────────────────────
  // The Worker reads the page (a vision model on Cloudflare) and returns its
  // text, one line per note. Nothing is applied by itself: each line is shown,
  // can be fixed, and goes through the same step as a typed sentence.
  fabNotesPhoto(){
    if(!AiAssist.available()){ Toast.show(t('notes_fail'), 'info'); return; }
    const go = () => document.getElementById('fab-notes-file')?.click();
    if(state.settings.notesPhoto === true) return go();
    this.confirm(t('notes_ask_title'), t('notes_ask_text'), () => { state.settings.notesPhoto = true; Storage.saveSettings(state.settings); go(); }, t('notes_ask_ok'), false);
  },
  _notesPicked(input){
    const f = input.files && input.files[0]; input.value = '';
    if(!f) return;
    const url = URL.createObjectURL(f), img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); Toast.show(t('photo_bad'), 'error'); };
    img.onload = async () => {
      let dataUrl = '';
      try{
        const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        dataUrl = c.toDataURL('image/jpeg', 0.8);
      }catch(e){ try{ ErrorLog.add('notes: ' + e.message); }catch(_){} }
      URL.revokeObjectURL(url);
      if(!dataUrl) return Toast.show(t('notes_fail'), 'error');
      const body = document.getElementById('fab-sheet-body');
      if(body) body.innerHTML = `<div style="padding:28px 20px;text-align:center;color:var(--text2)">${esc(t('notes_reading'))}</div>`;
      const r = await AiAssist.readNotes(dataUrl);
      if(r.error === 'limit'){ this.fabSheetClose(); return Toast.show(t('notes_limit'), 'info', 6000); }
      if(r.error){ this.fabSheetClose(); return Toast.show(t('notes_fail'), 'error', 6000); }
      if(!r.lines.length){ this.fabSheetClose(); return Toast.show(t('notes_none'), 'info', 6000); }
      this._notesReview(r.lines);
    };
    img.src = url;
  },
  _notesReview(lines){
    const body = document.getElementById('fab-sheet-body');
    if(!body) return;
    body.innerHTML = `<div style="padding:4px 20px 20px"><div style="font-weight:800;font-size:20px;margin-bottom:12px">${esc(t('notes_title'))}</div>
      ${lines.map((l, i) => `<div class="notes-row" id="nr-${i}"><textarea id="nl-${i}" rows="2">${esc(l)}</textarea>
        <button class="btn btn-secondary" data-click="App._notesApply" data-args="${jsa(i)}">${esc(t('notes_apply'))}</button></div>`).join('')}
      <button class="btn btn-primary btn-full" style="margin-top:8px" data-click="App.fabSheetClose">${esc(t('notes_done'))}</button></div>`;
    document.getElementById('fab-sheet-overlay')?.classList.add('open');
  },
  _notesApply(i){
    const box = document.getElementById('nl-' + i);
    if(!box || !box.value.trim()) return;
    this.homeQuickAdd('nl-' + i);
    // homeQuickAdd empties the box once it has acted on the line.
    setTimeout(() => { const b = document.getElementById('nl-' + i); if(b && !b.value.trim()) document.getElementById('nr-' + i)?.remove(); }, 400);
  },
  _fabStopVoice(){ try{ this._fabRec && this._fabRec.stop(); }catch(e){} },

  // One way to listen, for the + sheet and the client form, until the
  // second tap. iPhone Safari repeats words with continuous on and stops at
  // every pause, so there it listens in short turns, started again each time.
  // What was heard is done when the person stops. Every failure is said on screen and logged:
  // a silent microphone is the worst case.
  // Recording (the default where the app's server is reachable): the
  // microphone records everything — pauses included — until the second tap,
  // then the whole recording is written out on the server and understood.
  _recPath(){
    return !!(state.settings.voiceCloud !== false && AiAssist.available() && window.MediaRecorder
      && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  },
  // Asked once: the recording goes to the server. Returns true if it asked.
  _cloudVoiceAsk(go){
    if(!this._recPath() || state.settings.voiceCloud === true) return false;
    state.confirmCancel = () => { state.settings.voiceCloud = false; Storage.saveSettings(state.settings); go(); };
    this.confirm(t('voice_cloud_title'), t('voice_cloud_text'), () => {
      state.settings.voiceCloud = true;
      state.settings.aiAssist = true;
      Storage.saveSettings(state.settings); go();
    }, t('voice_cloud_ok'), false, t('voice_cloud_no'));
    return true;
  },
  _record({ onText, onDone, onStatus }){
    const status = onStatus || (() => {});
    let mr = null, stream = null, chunks = [], tick = null, stopped = false, done = false, type = '';
    const began = Date.now();
    const finish = (txt) => { if(done) return; done = true; clearInterval(tick); status(''); if(txt) onText(txt); onDone(txt || ''); };
    const release = () => { try{ stream && stream.getTracks().forEach(x => x.stop()); }catch(_){} };
    const clock = () => { const s = Math.floor((Date.now() - began) / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
    const send = async () => {
      release();
      const blob = new Blob(chunks, { type: (mr && mr.mimeType) || type || 'audio/mp4' });
      if(blob.size < 800) return finish('');
      status(t('voice_writing'));
      const r = await AiAssist.transcribe(blob);
      if(r.error){ try{ ErrorLog.add && ErrorLog.add('voice rec: ' + r.error); }catch(_){}
        Toast.show(t(r.error === 'limit' ? 'voice_limit' : 'voice_fail'), 'error', 7000); return finish(''); }
      if(!r.text) Toast.show(t('voice_none'), 'info', 5000);
      finish(r.text);
    };
    const ctl = { stop(){
      if(stopped) return; stopped = true; clearInterval(tick);
      if(mr && mr.state !== 'inactive'){ try{ mr.requestData && mr.requestData(); }catch(_){} try{ mr.stop(); }catch(_){ send(); } }
      else if(!mr){ release(); finish(''); }
    } };
    status(t('voice_rec_wait'));
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then((s) => {
      stream = s;
      if(stopped){ release(); return finish(''); }
      type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(x => window.MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(x)) || '';
      try{ mr = new MediaRecorder(s, type ? { mimeType: type, audioBitsPerSecond: 64000 } : undefined); }
      catch(_){ mr = new MediaRecorder(s); }
      mr.ondataavailable = (e) => { if(e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = send;
      mr.start(1000);
      status(tf('voice_rec', { t: clock() }));
      // Never stops on its own for a pause; a forgotten microphone stops at 8 minutes.
      tick = setInterval(() => { status(tf('voice_rec', { t: clock() })); if(Date.now() - began > 8 * 60000) ctl.stop(); }, 1000);
    }).catch((e) => {
      try{ ErrorLog.add && ErrorLog.add('voice mic: ' + (e && e.name)); }catch(_){}
      Toast.show(e && e.name === 'NotAllowedError' ? t('fab_voice_denied') : t('fab_voice_none'), 'error', 8000);
      stopped = true; finish('');
    });
    return ctl;
  },

  _listen({ onText, onDone, onStatus }){
    if(this._recPath() && state.settings.voiceCloud === true) return this._record({ onText, onDone, onStatus });
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if(!SR){ Toast.show(t('fab_voice_none'), 'info', 6000); return null; }
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    // kept: every word from earlier listeners and from before a reset;
    // inst: what the current listener holds now. Shown: kept + inst.
    let rec, kept = '', inst = '', last = '', ended = false, userStop = false, failed = false, began = Date.now();
    let gen = 0, lastEvent = Date.now(), dog = null;
    const join = (...xs) => xs.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const finish = () => { if(ended) return; ended = true; clearInterval(dog); onDone(failed ? '' : last.trim()); };
    try{
      let cur, curStop;
      const show = () => { last = join(kept, inst); onText(last); };
      const wire = (r) => {
        r.lang = { el: 'el-GR', en: 'en-US', fr: 'fr-FR', de: 'de-DE' }[state.settings.language] || 'el-GR';
        r.interimResults = true; r.continuous = !ios; r.maxAlternatives = 1;
        r.onstart = r.onaudiostart = r.onspeechstart = () => { if(r === cur) lastEvent = Date.now(); };
        r.onresult = (e) => {
          if(r !== cur) return;
          lastEvent = Date.now();
          // The whole list each time, not added piece by piece: iPhone repeats
          // a phrase as it grows ("Κώστας", "Κώστας Βαλουξής"), so a piece that
          // only extends the one before replaces it.
          const parts = [];
          for(let k = 0; k < e.results.length; k++){
            const txt = (e.results[k][0] && e.results[k][0].transcript || '').trim();
            if(!txt) continue;
            const prev = parts[parts.length - 1];
            if(prev && txt.startsWith(prev)) parts[parts.length - 1] = txt; else parts.push(txt);
          }
          const now = join(...parts);
          // iPhone can drop what it heard before a pause and start the list
          // again: the old words are kept, never lost.
          const head = inst.slice(0, Math.min(6, inst.length));
          if(inst && now && !now.startsWith(head) && !inst.startsWith(now.slice(0, Math.min(6, now.length)))) kept = join(kept, inst);
          inst = now;
          show();
          // iPhone sometimes goes deaf after a phrase: no more results, no end.
          // A final phrase with no end soon after: start a fresh listener.
          if(ios && e.results.length && e.results[e.results.length - 1].isFinal){
            const g = gen;
            setTimeout(() => { if(g === gen && r === cur && !ended && !userStop) recycle(); }, 1500);
          }
        };
        r.onerror = (e) => {
          const code = (e && e.error) || 'unknown';
          try{ ErrorLog.add && ErrorLog.add('voice: ' + code); }catch(_){}
          if(code === 'no-speech' || code === 'aborted') return;
          userStop = true; failed = true;   // a real failure: do not start again, do not act on half a sentence
          Toast.show(code === 'not-allowed' ? t('fab_voice_denied') : code === 'service-not-allowed' ? t('voice_ios_app') : t('fab_voice_none') + ' (' + code + ')', 'error', 8000);
        };
        // A pause ends it (always on iPhone, after a while elsewhere): start again,
        // keeping every word, until the person taps the microphone (a forgotten one
        // stops after 10 minutes). If the same listener refuses, a fresh one is made.
        r.onend = () => {
          if(r !== cur) return;
          if(!userStop && !ended && Date.now() - began < 10 * 60000){
            gen++; kept = join(kept, inst); inst = '';
            again(0); return;
          }
          finish();
        };
      };
      const fresh = () => { const n = new SR(); wire(n); cur = n; curStop = n.stop.bind(n); };
      const again = (tries) => {
        try{ cur.start(); lastEvent = Date.now(); return; }catch(_){}
        if(tries >= 6) return finish();
        setTimeout(() => { if(ended || userStop) return; fresh(); again(tries + 1); }, 250);
      };
      // Drop the current listener (it may be deaf) and listen with a new one.
      const recycle = () => {
        if(ended || userStop) return;
        gen++; kept = join(kept, inst); inst = '';
        const old = cur, oldStop = curStop;      // the raw stop, not the one that ends listening
        fresh();                                 // old's events are ignored from now on
        try{ if(typeof old.abort === 'function') old.abort(); else oldStop(); }catch(_){}
        again(0);
      };
      rec = new SR(); cur = rec; curStop = rec.stop.bind(rec); wire(rec);
      rec.start();
      // Watchdog (iPhone): nothing at all from the listener for 8 s while the
      // microphone shows on — it is replaced, and what was said stays.
      if(ios) dog = setInterval(() => { if(ended || userStop){ clearInterval(dog); return; } if(Date.now() - lastEvent > 8000) recycle(); }, 2000);
      rec.stop = () => { userStop = true; clearInterval(dog); try{ curStop(); }catch(_){} setTimeout(finish, 1500); };
      return rec;
    }catch(e){ Toast.show(t('fab_voice_none'), 'info', 6000); return null; }
  },

  // Swipe right on a job or errand to delete it, with Undo. The planned day
  // closes the gap (see Scheduler.dropStop).
  swipeDeleteJob(id){
    const j = (state.jobs || []).find(x => x.id === id);
    if(!j) return;
    const saved = { jobs: state.jobs.slice(), coord: state.coords[id], plan: state.dayPlan };
    state.jobs = state.jobs.filter(x => x.id !== id);
    delete state.coords[id];
    let refitMsg = '';
    const plan = state.dayPlan;
    if(plan && plan.date === j.date && plan.stops.some(x => x.job && x.job.id === id)){
      const now = new Date();
      const nowMin = plan.date === this.todayISO() ? now.getHours() * 60 + now.getMinutes() : null;
      try{
        state.dayPlan = Scheduler.dropStop(plan, state.settings, id, nowMin);
        if(state.dayPlan.stops.length) refitMsg = ' ' + (!state.dayPlan.refit ? t('swipe_no_refit')
          : nowMin != null ? tf('swipe_refit_now', { time: state.dayPlan.refitFrom }) : t('swipe_refit'));
      }catch(e){ console.warn('dropStop failed', e); state.dayPlan = null; }
    }
    Storage.saveJobs(state.jobs); Storage.saveCoords(state.coords);
    this._rerenderAfterJobs();
    Toast.show(tf('swipe_deleted', { name: j.name }) + refitMsg, 'info', 6000, { label: t('swipe_undo'), run: () => {
      state.jobs = saved.jobs; if(saved.coord) state.coords[id] = saved.coord; state.dayPlan = saved.plan;
      Storage.saveJobs(state.jobs); Storage.saveCoords(state.coords);
      this._rerenderAfterJobs();
    } });
  },
  _rerenderAfterJobs(){
    if(state.currentScreen === 'home') this.renderHome();
    else if(state.currentScreen === 'schedule') this.renderSchedule();
  },
  // ── Swipe, everywhere ───────────────────────────────────────────────────
  // Anything with data-swipe="kind:..." can be swiped: LEFT deletes it (with
  // Undo), RIGHT opens a note on it. Kinds: job:ID, student:ID and
  // slot:DAY:STUDENT:START:END (a lesson on the schedule).
  _swipeAction(spec, dir){
    const [kind, ...p] = String(spec || '').split(':');
    if(dir === 'left'){
      // Never straight away: ask first. "No" (or a tap outside) puts the row back.
      let name = '', run = null;
      if(kind === 'job'){ name = (state.jobs || []).find(x => x.id === p[0])?.name || ''; run = () => this.swipeDeleteJob(p[0]); }
      else if(kind === 'student'){ name = (state.students || []).find(x => x.id === p[0])?.name || ''; run = () => this.swipeDeleteStudent(p[0]); }
      else if(kind === 'slot'){ name = (state.schedule[Number(p[0])] || []).find(sl => sl.studentId === p[1])?.studentName || ''; run = () => this.swipeDeleteSlot(Number(p[0]), p[1], p[2] + ':' + p[3], p[4] + ':' + p[5]); }
      if(!run) return;
      state.confirmCancel = () => this._rerenderAll();
      return this.confirm(t('confirm_remove_title'), tf('confirm_remove_text', { name }), run, t('confirm_yes_delete'), true, t('confirm_no'));
    } else {
      if(kind === 'job') return this.openNoteSheet('job', p[0]);
      if(kind === 'student') return this.openNoteSheet('student', p[0]);
      if(kind === 'slot') return this.openNoteSheet('student', p[1]);
    }
  },
  _rerenderAll(){
    if(state.currentScreen === 'home') this.renderHome();
    else if(state.currentScreen === 'schedule') this.renderSchedule();
    else if(state.currentScreen === 'students') this.renderStudents();
    else if(state.currentScreen === 'route' && this.renderRoute) this.renderRoute();
  },
  swipeDeleteStudent(id){
    const st = (state.students || []).find(s => s.id === id);
    if(!st) return;
    const saved = JSON.stringify({ students: state.students, schedule: state.schedule, coords: state.coords, stale: !!state._scheduleStale });
    this._removeStudent(id);
    this._rerenderAll();
    Toast.show(tf('swipe_deleted', { name: st.name }), 'info', 6000, { label: t('swipe_undo'), run: () => {
      const v = JSON.parse(saved);
      state.students = v.students; state.schedule = v.schedule; state.coords = v.coords; state._scheduleStale = v.stale;
      Storage.saveStudents(state.students); Storage.saveCoords(state.coords); Storage.saveSchedule(state.schedule);
      this._rerenderAll();
    } });
  },
  // A lesson off the week (the client stays; that lesson is now unplaced).
  swipeDeleteSlot(day, sid, start, end){
    const list = state.schedule[day] || [];
    const a = Scheduler.toMin(start), b = Scheduler.toMin(end);
    const gone = list.filter(sl => sl.studentId === sid && Scheduler.toMin(sl.start) >= a && Scheduler.toMin(sl.end) <= b);
    if(!gone.length) return;
    const saved = JSON.stringify(state.schedule);
    state.schedule[day] = list.filter(sl => !gone.includes(sl));
    if(state.routeResults) delete state.routeResults[day];
    Storage.saveSchedule(state.schedule);
    this._rerenderAll();
    Toast.show(tf('swipe_slot_removed', { name: gone[0].studentName || '', day: DAYS[day] || '' }), 'info', 6000, { label: t('swipe_undo'), run: () => {
      state.schedule = JSON.parse(saved);
      if(state.routeResults) delete state.routeResults[day];
      Storage.saveSchedule(state.schedule);
      this._rerenderAll();
    } });
  },
  // A note on a client or a job, from a swipe to the right.
  openNoteSheet(kind, id){
    const rec = kind === 'student' ? (state.students || []).find(s => s.id === id) : (state.jobs || []).find(j => j.id === id);
    const body = document.getElementById('fab-sheet-body');
    if(!rec || !body) return;
    this._noteFor = { kind, id };
    body.innerHTML = `
      <div style="padding:4px 20px 20px">
        <div style="font-family:'Inter',sans-serif;font-size:20.5px;font-weight:800;margin-bottom:4px">${esc(t('note_title'))}</div>
        <div style="font-size:15px;color:var(--text2);margin-bottom:12px">${esc(rec.name || '')}</div>
        <textarea id="note-text" style="width:100%;min-height:110px;font-size:16.5px;resize:vertical" placeholder="${esc(t('note_ph'))}">${esc(rec.notes || '')}</textarea>
        <div style="display:flex;gap:8px;margin-top:12px">
          <button class="btn btn-secondary" style="flex:1" data-click="App.fabSheetClose">${esc(t('btn_cancel'))}</button>
          <button class="btn btn-primary" style="flex:1" data-click="App.saveNote">${esc(t('btn_save'))}</button>
        </div>
      </div>`;
    document.getElementById('fab-sheet-overlay')?.classList.add('open');
    setTimeout(() => document.getElementById('note-text')?.focus(), 250);
  },
  saveNote(){
    const f = this._noteFor; if(!f) return;
    const text = (document.getElementById('note-text')?.value || '').trim().slice(0, 1000);
    if(f.kind === 'student'){
      const st = state.students.find(s => s.id === f.id); if(st){ st.notes = text; Storage.saveStudents(state.students); }
    } else {
      const j = state.jobs.find(x => x.id === f.id); if(j){ j.notes = text; Storage.saveJobs(state.jobs); }
    }
    this._noteFor = null;
    this.fabSheetClose();
    this._rerenderAll();
    Toast.show(t('note_saved'), 'success');
  },
  _initSwipe(){
    if(this._swipeInit) return; this._swipeInit = true;
    let el = null, x0 = 0, y0 = 0, dx = 0, active = false, bg = null, armed = false;
    const reset = () => { if(el){ el.classList.remove('swiping'); el.style.transform = ''; } if(bg) bg.remove(); el = null; bg = null; active = false; dx = 0; };
    document.addEventListener('pointerdown', (e) => {
      const t0 = e.target.closest && e.target.closest('[data-swipe]');
      if(!t0 || e.target.closest('button,input,select,textarea,a')) return;
      el = t0; x0 = e.clientX; y0 = e.clientY; dx = 0; active = false;
    }, { passive: true });
    document.addEventListener('pointermove', (e) => {
      if(!el) return;
      const mx = e.clientX - x0, my = e.clientY - y0;
      if(!active){
        // Only a clearly sideways drag is a swipe: past 24px, and more than
        // twice as wide as it is tall. Anything else is a scroll or a shaky
        // tap, and the row stays where it is.
        if(Math.abs(my) > 10 && Math.abs(my) * 2 > Math.abs(mx)){ reset(); return; }
        if(Math.abs(mx) < 24) return;
        active = true; el.classList.add('swiping'); armed = false;
        try{ window.getSelection().removeAllRanges(); }catch(e){}
        bg = document.createElement('div'); el.appendChild(bg);
      }
      // The row follows the finger less and less the further it goes, and no
      // further than 45% of its width.
      const w = el.offsetWidth || 300, raw = mx - Math.sign(mx) * 24, cap = w * 0.45;
      dx = Math.sign(raw) * Math.min(cap, Math.abs(raw) < 90 ? Math.abs(raw) : 90 + (Math.abs(raw) - 90) * 0.4);
      const left = dx < 0, far = Math.abs(dx) > Math.min(110, w * 0.3);
      if(far !== armed){ armed = far; if(far) try{ navigator.vibrate && navigator.vibrate(8); }catch(e){} }
      bg.className = 'swipe-bg ' + (left ? 'del' : 'note');
      bg.style.opacity = far ? '1' : String(0.35 + 0.65 * Math.abs(dx) / Math.min(110, w * 0.3));
      bg.innerHTML = left ? `<span>${esc(t('swipe_delete'))}</span>${ico('trash', 16)}` : `${ico('edit', 16)}<span>${esc(t('note_title'))}</span>`;
      el.style.transform = `translateX(${dx}px)`;
      bg.style.transform = `translateX(${-dx}px)`;
    }, { passive: true });
    const end = () => {
      if(!el) return;
      if(active){
        this._swipeJustEnded = Date.now();                 // swallow the click that follows
        const far = Math.abs(dx) > Math.min(110, el.offsetWidth * 0.3);
        if(far){
          const spec = el.getAttribute('data-swipe'), dir = dx < 0 ? 'left' : 'right', target = el;
          if(bg) bg.remove(); el = null; bg = null; active = false;
          if(dir === 'left'){
            target.classList.remove('swiping'); target.classList.add('swipe-out');
            setTimeout(() => this._swipeAction(spec, dir), 180);
          } else {
            target.classList.remove('swiping'); target.style.transform = '';
            this._swipeAction(spec, dir);
          }
          return;
        }
      }
      reset();
    };
    document.addEventListener('pointerup', end, { passive: true });
    document.addEventListener('pointercancel', reset, { passive: true });
    document.addEventListener('click', (e) => {
      if(this._swipeJustEnded && Date.now() - this._swipeJustEnded < 400 && e.target.closest && e.target.closest('[data-swipe]')){
        e.stopPropagation(); e.preventDefault();
      }
    }, true);
  },

  toggleJobDone(id){
    const j = (state.jobs || []).find(x => x.id === id);
    if(!j) return;
    j.done = !j.done;
    Storage.saveJobs(state.jobs);
    if(state.dayPlan && state.dayPlan.date === j.date) state.dayPlan = null;   // the plan no longer describes the day
    if(state.currentScreen === 'home') this.renderHome(); else if(document.getElementById('qn-text')) this.renderDayPlanner();
  },

  miniSlot(slot, idx){
    const mergeTag = slot.merged ? `<span class="merge-badge">${t('merge_badge_label')} ${slot.mergedCount}×${slot.originalDuration}${t('unit_min')}</span>` : '';
    return `
      <div class="slot-block ${COLORS[slot.color||0]}${slot.merged?' merged':''}${slot.isGroup?' group-slot':''}" style="margin-bottom:8px">
        <div class="slot-time">${slot.start} – ${slot.end}</div>
        <div class="slot-name">${esc(slot.studentName)} ${mergeTag}</div>
        <div class="slot-meta">
          ${subjectText(slot.subject) ? `<span class="chip chip-gray">${esc(subjectText(slot.subject))}</span>` : ''}
          <span class="chip chip-gray">${slot.duration}${t('unit_min')}</span>
        </div>
      </div>`;
  },

  getGreeting(){
    const h = new Date().getHours();
    if(h<12) return t('greeting_morning');
    if(h<17) return t('greeting_afternoon');
    return t('greeting_evening');
  },

  // ---- STUDENTS ----
  renderStudents(){
    const s = document.getElementById('screen-students');
    const students = state.students;
    const L = getLabels();
    s.innerHTML = `
      <div class="topbar">
        <div class="topbar-inner">
          <div>
            <div class="logo">Route<span>Pal</span></div>
            <div class="topbar-sub">${L.clients} · ${students.length} ${t('students_registered_suffix')}</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            ${students.length>0?`<button class="btn btn-secondary" data-click="App.geocodeAllStudents" id="btn-geocode-all" style="padding:8px 12px;font-size:14px">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 10-16 0c0 3 2.7 6.9 8 11.7z"/></svg>
              ${t('students_map_btn')}
            </button>`:''}
            <button class="btn btn-primary" data-click="App.openStudentDrawer" data-args="${jsa(null)}" style="padding:8px 14px">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              ${t('students_new_btn')}
            </button>
          </div>
        </div>
      </div>
      ${students.length===0?`
        <div class="empty-state">
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
          <h3>${tf('students_empty_title',{clients:L.clients.toLowerCase()})}</h3>
          <p>${tf('students_empty_sub',{client:L.client.toLowerCase()})}</p>
          <button class="btn btn-primary" data-click="App.openStudentDrawer" data-args="${jsa(null)}">${tf('students_add_btn',{client:L.client})}</button>
          <button class="btn btn-secondary" style="margin-top:8px" data-click="App.openPasteClients">${esc(t('paste_btn'))}</button>
          <button class="photo-link" style="margin-top:6px" data-click="App.openCalendarImport">${esc(t('cal_import_btn'))}</button>
        </div>
      `:`
        ${Object.keys(state.coords).filter(k=>k!=='home'&&k!=='workplace').length>0?`
          <div style="margin:0 0 8px;background:var(--bg2);border-bottom:1px solid var(--border)">
            <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 16px 6px;cursor:pointer" data-click="App.toggleStudentsMap">
              <span style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em">${t('students_map_locations_label')}</span>
              <div style="display:flex;align-items:center;gap:8px">
                <span style="font-size:13px;color:var(--text3)">${Object.keys(state.coords).filter(k=>k!=='home'&&k!=='workplace').length} ${t('students_map_locations_count')}</span>
                <svg id="map-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--text3);transition:transform .2s;transform:rotate(${state._mapExpanded?'180':'0'}deg)"><polyline points="6 9 12 15 18 9"/></svg>
              </div>
            </div>
            <div id="students-overview-map-wrap" style="overflow:hidden;transition:max-height .3s ease;max-height:${state._mapExpanded?'220px':'0px'}">
              <div id="students-overview-map" style="height:200px;margin:0 16px 12px;border-radius:10px;overflow:hidden;background:var(--bg3);position:relative;isolation:isolate"></div>
            </div>
          </div>
        `:''}
        <div style="display:flex;gap:8px;padding:0 16px 10px;flex-wrap:wrap">
          <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.openPasteClients">${esc(t('paste_btn'))}</button>
          <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.openCalendarImport">${ico('calendar', 13)} ${esc(t('cal_import_btn'))}</button>
        </div>
        ${Payments.totalHtml()}
        ${students.map(st=>this.studentCard(st)).join('')}
      `}
    `;
    if(students.length>0 && state._mapExpanded) this.initStudentsMap();
  },

  toggleStudentsMap(){
    state._mapExpanded = !state._mapExpanded;
    const wrap = document.getElementById('students-overview-map-wrap');
    const chev = document.getElementById('map-chevron');
    if(wrap) wrap.style.maxHeight = state._mapExpanded ? '220px' : '0px';
    if(chev) chev.style.transform = state._mapExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if(state._mapExpanded){
      // Container animates over 300ms (see max-height transition above) — initializing
      // Wait for the container transition before measuring the Google map.
      if(wrap){
        const onDone = (e)=>{ if(e && e.propertyName!=='max-height') return; wrap.removeEventListener('transitionend', onDone); this.initStudentsMap(); };
        wrap.addEventListener('transitionend', onDone);
        setTimeout(onDone, 400); // fallback in case transitionend doesn't fire
      } else {
        this.initStudentsMap();
      }
    }
  },

  initStudentsMap(){
    const el = document.getElementById('students-overview-map');
    if(!el) return;
    const geocodedStudents = state.students.filter(s => state.coords[s.id]);
    if(geocodedStudents.length === 0){ el.innerHTML=`<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text3);font-size:14px">${t('students_map_no_geocoded')}</div>`; return; }
    const homeC = state.coords['home'];
    const pts = geocodedStudents.map(s=>state.coords[s.id]);
    const allPts = homeC ? [homeC,...pts] : pts;
    const markers=[];
    if(homeC){
      markers.push({lat:homeC.lat,lon:homeC.lon,label:'',title:t('home_marker_tooltip')});
    }
    geocodedStudents.forEach(s=>{
      const c=state.coords[s.id];
      const initials=esc(App._initials(s.name));
      markers.push({lat:c.lat,lon:c.lon,label:initials,title:`${s.name} — ${s.address}`});
    });
    this._googleMapUpdate(el,{
      center:allPts[0],zoom:12,zoomControl:false,
      markers,fitBounds:allPts.map(c=>({lat:c.lat,lon:c.lon}))
    });
  },

  studentCard(st){
    // Every free stretch, not just the largest. The scheduler reads all of
    // them; showing only one made the card disagree with the schedule, and a
    // gap explained by "not free before 20:00" looked wrong next to a card
    // that listed a different stretch.
    const avDays = Object.entries(st.availability||{})
      .filter(([,v])=>v.on)
      .map(([d])=>`${DAYS[d]} ${Scheduler.availWindows(st, Number(d))
        .map(([a,b])=>`${Scheduler.toTime(a)}–${Scheduler.toTime(b)}`).join(' & ')}`)
      .join(', ');
    const placed = Scheduler.countPlaced(st.id, state.schedule);
    const avatarColors = ['#059669','#7c3aed','#d97706','#db2777','#ca8a04','#0891b2','#16a34a','#9333ea','#c2410c','#0284c7'];
    const bg = avatarColors[(st.color||0) % avatarColors.length];
    const initials = esc(App._initials(st.name));
    // When this client is on the week, as chips on the card: "Δευ 14:30".
    const times = [];
    for(const d of (state.settings.workDays || []))
      for(const sl of (state.schedule[d] || []))
        if(sl.studentId === st.id || (sl.groupMemberIds || []).includes(st.id) || sl.pairedStudentId === st.id)
          times.push(`${DAYS[d]} ${sl.start}`);
    const phone = st.phone ? String(st.phone).replace(/[^\d+]/g, '') : '';
    return `
      <div class="student-card wallet-card" id="sc-${esc(st.id)}" style="--cc:${bg}" data-swipe="student:${esc(st.id)}">
        <div class="student-header" data-click="App.toggleStudent" data-args="${jsa(jss(st.id))}">
          <div class="student-avatar${st.photo ? ' has-photo' : ''}" style="background:${bg}20;color:${bg};border:1px solid ${bg}40">${st.photo ? `<img src="${esc(st.photo)}" alt="">` : initials}</div>
          <div class="student-info">
            <div class="student-name">${esc(st.name)} ${this._farFromHomeWarning(st.id)} ${this._locationNote(st.id)}</div>
            <div class="student-sub">${subjectText(st.subject) ? esc(subjectText(st.subject)) + ' · ' : ''}${Scheduler.hasMixedDurations(st) ? st.durations.map(d => d + '′').join(' + ') : st.lessonsPerWeek + t('student_per_week_suffix')}${Cadence.label(st) ? ' · ' + esc(Cadence.label(st)) : ''} · <span class="wallet-placed${placed>=st.lessonsPerWeek?'':' short'}">${placed}/${st.lessonsPerWeek} ${t('student_placed_suffix')}</span></div>
            ${times.length ? `<div class="wallet-times">${times.slice(0, 5).map(x => `<span>${esc(x)}</span>`).join('')}</div>` : ''}
          </div>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="chevron-${esc(st.id)}" style="flex-shrink:0;color:var(--text3);transition:transform .2s"><polyline points="6 9 12 15 18 9"/></svg>
        </div>
        <div class="student-body" id="sb-${esc(st.id)}">
          <div class="student-detail-row"><span class="student-detail-label">${t('student_address_label')}</span><span style="font-size:14px;text-align:right;max-width:200px">${esc(st.address)}${state.coords[st.id]?` <span style="color:var(--green);font-size:12px" title="${t('student_geocoded_title')} ✓">${ico('pin', 11)}</span>`:`<span style="color:var(--text3);font-size:12px" title="${t('student_not_geocoded_title')}"> ○</span>`} ${this._farFromHomeWarning(st.id)}</span></div>
          ${st.phone?`<div class="student-detail-row"><span class="student-detail-label">${t('student_phone_label')}</span><span style="font-size:14px">${esc(st.phone)}</span></div>`:''}
          <div class="student-detail-row"><span class="student-detail-label">${t('student_duration_label')}</span><span>${st.lessonDuration} ${t('student_minutes_suffix')}</span></div>
          <div class="student-detail-row"><span class="student-detail-label">${t('student_type_label')}</span><span class="chip ${st.type==='group'?'chip-purple':'chip-blue'}">${st.type==='group'?t('student_type_group_prefix')+': '+esc(st.group):t('student_type_solo')}</span></div>
          ${st.pairedWith ? (()=>{
            const partner = state.students.find(s=>s.id===st.pairedWith);
            const linkedBack = partner && partner.pairedWith===st.id;
            return `<div class="student-detail-row"><span class="student-detail-label">${t('student_paired_label')}</span><span class="chip ${linkedBack?'chip-purple':'chip-red'}">${partner?esc(partner.name):t('student_unknown_partner')}${linkedBack?'':' '+t('student_not_mutual')}</span></div>`;
          })() : ''}
          <div class="student-detail-row"><span class="student-detail-label">${t('student_availability_label')}</span><span style="font-size:14px;text-align:right;max-width:200px;color:var(--text2)">${avDays||'—'}</span></div>
          ${st.notes?`<div class="student-detail-row"><span class="student-detail-label">${t('student_notes_label')}</span><span style="font-size:14px;text-align:right;max-width:200px;color:var(--text2)">${esc(st.notes)}</span></div>`:''}
          ${placed>0 || phone?`
          <div class="student-actions" style="margin-bottom:8px">
            ${phone ? `<a class="btn btn-secondary" style="flex:1;text-decoration:none" href="tel:${esc(phone)}">${ico('phone', 14)} ${esc(t('wallet_call'))}</a>` : ''}
            ${placed>0 ? `<button class="btn btn-primary" style="flex:1" data-click="App.openSendSheet" data-args="${jsa('student', jss(st.id))}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>
              ${t('send_times_btn')}
            </button>` : ''}
          </div>`:''}
          <div class="student-actions">
            <button class="btn btn-secondary" style="flex:1" data-click="App.openStudentDrawer" data-args="${jsa(jss(st.id))}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              ${t('btn_edit')}
            </button>
            <button class="btn btn-danger" style="flex:1" data-click="App.deleteStudent" data-args="${jsa(jss(st.id))}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></svg>
              ${t('btn_delete')}
            </button>
          </div>
        </div>
      </div>
    `;
  },

  toggleStudent(id){
    const body = document.getElementById('sb-'+id);
    const chevron = document.querySelector('.chevron-'+(window.CSS && CSS.escape ? CSS.escape(id) : id));
    if(!body) return;
    const open = body.classList.toggle('open');
    if(chevron) chevron.style.transform = open?'rotate(180deg)':'';
  },

  _restoreStudentSave(){
    const b = document.querySelector('#drawer-student .drawer-footer .btn-primary');
    if(b){ b.setAttribute('data-click', 'App.saveStudent'); b.removeAttribute('data-args'); }
  },

  // A client's picture: cut square, 192 px, JPEG — about 10 KB, kept on the
  // device with the rest of the record. Never in the diagnostic file.
  _photoBtnHtml(name){
    return this._formPhoto ? `<img src="${esc(this._formPhoto)}" alt="">` : `<span>${ico('user', 22)}</span>`;
  },
  _refreshPhotoUi(){
    const b = document.getElementById('st-photo-btn'); if(b) b.innerHTML = this._photoBtnHtml();
    const ti = document.getElementById('st-photo-title'); if(ti) ti.textContent = t(this._formPhoto ? 'photo_change' : 'photo_add');
    const d = document.getElementById('st-photo-del'); if(d) d.hidden = !this._formPhoto;
    this._formDirty = true;
  },
  _clearPhoto(){ this._formPhoto = ''; this._refreshPhotoUi(); },
  _photoFromInput(input, done){
    const f = input.files && input.files[0]; input.value = '';
    if(!f) return;
    const url = URL.createObjectURL(f), img = new Image();
    img.onload = () => {
      try{
        const S = 192, side = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement('canvas');
        c.width = c.height = S;
        c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, S, S);
        done(c.toDataURL('image/jpeg', 0.8));
      }catch(e){ try{ ErrorLog.add('photo: ' + e.message); }catch(_){} }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => { URL.revokeObjectURL(url); Toast.show(t('photo_bad'), 'error'); };
    img.src = url;
  },
  _pickPhoto(input){ this._photoFromInput(input, (d) => { this._formPhoto = d; this._refreshPhotoUi(); }); },
  // The person's own picture, from the profile sheet on Home.
  _pickProfilePhoto(input){
    this._photoFromInput(input, (d) => { state.settings.profilePhoto = d; Storage.saveSettings(state.settings); this.openProfile(); this.renderHome(); });
  },
  _clearProfilePhoto(){ delete state.settings.profilePhoto; Storage.saveSettings(state.settings); this.openProfile(); this.renderHome(); },

  openStudentDrawer(id){
    this._restoreStudentSave();
    state.editingStudentId = id;
    this._heardDraft = null;
    const isNew = !id;
    const st = id ? state.students.find(s=>s.id===id) : null;
    const L = getLabels();
    document.getElementById('drawer-student-title').textContent = isNew?`${t('drawer_new_prefix')} ${L.client}`:`${t('drawer_edit_prefix')} ${L.client}`;
    this._formPhoto = st?.photo || '';
    document.getElementById('drawer-student-body').innerHTML = this.buildStudentForm(st);
    this.initStudentFormEvents(st);
    document.getElementById('drawer-student-overlay').classList.add('open');
    this._formDirty = false;
  },

  closeStudentDrawer(){
    this._formDirty = false;
    document.getElementById('drawer-student-overlay').classList.remove('open');
    state.editingStudentId = null;
    const saveBtn = document.querySelector('#drawer-student .drawer-footer .btn-primary');
    if(saveBtn){ saveBtn.disabled=false; saveBtn.style.opacity=''; saveBtn.textContent=t('btn_save'); }
  },

  buildStudentForm(st, heardText){
    const L = getLabels();
    // Students saved under the old manual per-day picker don't have
    // availabilityExceptions populated — derive the equivalent exceptions
    // from their real st.availability so their actual constraints stay
    // visible/correct now that manual mode is gone.
    this._editingExceptions = st
      ? (st.availabilityMode==='exceptions' ? (st.availabilityExceptions||[]).map(e=>({...e})) : this.computeExceptionsFromAvailability(st))
      : [];

    const heardCard = heardText != null && this._heardDraft ? this._heardCardHtml(this._heardDraft, st) : '';
    return `
      ${!st || heardText != null ? `<div class="card-sm" style="display:flex;align-items:center;gap:10px;margin-bottom:12px">
        <button type="button" class="btn btn-secondary fab-mic" id="st-mic" style="flex:0 0 52px;min-height:48px" data-click="App.formVoice" aria-label="${esc(t('fab_voice'))}">${ico('mic', 20)}</button>
        <div style="flex:1;font-size:15px;color:var(--text2)">${esc(t('form_voice_hint'))}<div id="st-heard" style="color:var(--text);margin-top:4px">${heardText ? esc('«' + heardText + '»') : ''}</div></div>
      </div>` : ''}
      ${heardCard}
      <div class="st-steps" role="tablist" aria-label="${esc(t('form_steps'))}">
        ${[1, 2, 3].map(n => `<button type="button" role="tab" class="st-step-tab${n === 1 ? ' on' : ''}" data-step="${n}" aria-selected="${n === 1}" data-click="App.formStep" data-args="${jsa(n)}"><b>${n}</b> ${esc(t('form_step_' + n))}</button>`).join('')}
      </div>
      <div class="st-step" data-step="1">
      <div class="photo-row">
        <button type="button" class="photo-btn" id="st-photo-btn" aria-label="${esc(t('photo_add'))}" data-click="UI.clickId" data-args="${jsa('st-photo-file')}">${this._photoBtnHtml(st?.name)}</button>
        <div class="photo-side">
          <div class="photo-title" id="st-photo-title">${esc(t(this._formPhoto ? 'photo_change' : 'photo_add'))}</div>
          <div class="photo-hint">${esc(t('photo_hint'))}</div>
          <button type="button" class="photo-del" id="st-photo-del" data-click="App._clearPhoto" ${this._formPhoto ? '' : 'hidden'}>${esc(t('photo_remove'))}</button>
        </div>
        <input type="file" id="st-photo-file" accept="image/*" hidden data-change="App._pickPhoto" data-change-args="${jsa(UI_EL)}">
      </div>
      <div class="form-group">
        <label>${t('form_fullname_label')}</label>
        <input type="text" id="st-name" placeholder="${t('form_fullname_placeholder')}" value="${esc(st?.name||'')}">
      </div>
      ${state.settings.workplaceAddress ? `<div class="form-group">
        <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="st-at-work" ${(st ? st.atWorkplace : state.settings.workMode !== 'both') ? 'checked' : ''}
          data-change="UI.show" data-change-args="${jsa('st-addr-block', { $: 'unchecked' })}"> ${t('form_at_workplace')}</label>
        <div class="settings-sub" style="margin-top:4px">${esc(state.settings.workplaceAddress)}</div>
      </div>` : ''}
      <div id="st-addr-block" style="display:${state.settings.workplaceAddress && (st ? st.atWorkplace : state.settings.workMode !== 'both') ? 'none' : ''}">
      <div class="form-group" style="position:relative">
        <label>${t('student_address_label')}</label>
        <div style="position:relative"><div style="display:flex;gap:6px">
          <input type="text" id="st-addr" placeholder="${t('form_address_placeholder')}" value="${esc(st?.address||'')}" autocomplete="off" style="flex:1"
            data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE)}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL)}" data-click="App.onAddrTap" data-args="${jsa(UI_EL)}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT)}" data-blur="App.hideAddrSuggestSoon">
          <button type="button" class="btn-icon" title="${t('form_pick_on_map')}" aria-label="${t('form_pick_on_map')}" data-click="App.openMapPicker" data-args="${jsa('st-addr')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
          </button>
        </div>
        <div id="addr-suggest" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:9999;background:var(--bg2);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:220px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
          <button type="button" class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.hereNow" data-args="${jsa('st-addr')}">${ico('pin', 13)} ${esc(t('gps_here'))}</button>
          <button type="button" class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.findInGoogleMaps" data-args="${jsa('st-addr', 'st-name')}">${ico('search', 13)} ${esc(t('gmaps_find'))}</button>
          <button type="button" class="chip chip-gray" id="st-map-btn" aria-pressed="false" style="border:none;cursor:pointer;min-height:36px" data-click="App.toggleStudentMap">${ico('map', 13)} ${esc(t('form_map_show'))}</button>
        </div>
        <div id="st-loc-wrap" style="display:none;margin-top:8px">
          <div id="st-loc-map" style="height:170px;border-radius:10px;overflow:hidden;background:var(--bg3);position:relative;isolation:isolate"></div>
          <div class="settings-sub" style="margin-top:4px">${t('form_location_map_hint')}</div>
        </div>
      </div>
      </div>
      <div class="form-group">
        <label id="st-dur-label">${t('form_duration_label')}</label>
        ${(() => { const cur = st?.lessonDuration ?? (state.settings.defaultLessonDuration || Professions.preset(state.settings.profession).dur), presets = Professions.durations(state.settings), other = !presets.includes(cur);
          return `<input type="hidden" id="st-dur" value="${cur}">
        <div class="seg" id="st-dur-seg" role="group" aria-labelledby="st-dur-label">
          ${presets.map(v => `<button type="button" class="seg-btn${cur === v ? ' on' : ''}" aria-pressed="${cur === v}" data-click="App._setDur" data-args="${jsa(v, UI_EL)}">${v}′</button>`).join('')}
          <button type="button" class="seg-btn${other ? ' on' : ''}" aria-pressed="${other}" data-click="App._setDur" data-args="${jsa(null, UI_EL)}">${esc(t('form_dur_other'))}</button>
        </div>
        <input type="number" id="st-dur-other" inputmode="numeric" min="15" max="480" step="5" value="${other ? cur : ''}" placeholder="${esc(t('form_dur_other_ph'))}"
          aria-label="${esc(t('form_dur_other_ph'))}" style="margin-top:8px;display:${other ? '' : 'none'}"
          data-input="App._durFromService" data-input-args="${jsa(UI_VALUE)}">`; })()}
      </div>
      <div class="form-row">
        <div class="form-group" style="margin:0">
          <label>${t('form_times_per_week')}</label>
          <select id="st-freq" data-change="App.toggleMergeField">
            ${[1,2,3,4,5,6,7].map(v=>`<option value="${v}" ${(st ? st.lessonsPerWeek : Professions.defaultPerWeek(state.settings))===v?'selected':''}>${v}×</option>`).join('')}
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label for="st-cadence">${t('cad_label')}</label>
          <select id="st-cadence">
            ${[1,2,4].map(n=>`<option value="${n}" ${Cadence.of(st)===n?'selected':''}>${t('cad_opt_'+n)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="form-group" id="merge-field" style="margin-top:14px;display:${(st?.lessonsPerWeek||1)>=2?'block':'none'}">
        ${this._mergeFieldHtml(st?.lessonsPerWeek||1, st)}
      </div>
      </div>
      <div class="st-step" data-step="2" hidden>
      <div class="section-title" style="padding:0;margin:4px 0 8px">${t('form_time_constraints_title')}</div>
      <div class="form-group" style="margin-bottom:12px">
        <label>${t('form_avail_window')}</label>
        <div class="form-row" style="align-items:center">
          <div class="form-group" style="margin:0"><input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="st-win-from" value="${esc(st?.availWindow?.start||'')}" aria-label="${esc(t('form_avail_window'))} ${esc(t('block_from_label'))}"></div>
          <div class="form-group" style="margin:0"><input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="st-win-to" value="${esc(st?.availWindow?.end||'')}" aria-label="${esc(t('form_avail_window'))} ${esc(t('block_to_label'))}"></div>
        </div>
        <div class="settings-sub" style="margin-top:4px">${t('form_avail_window_hint')}</div>
      </div>
      <div id="avail-exceptions-block">
        <div class="settings-sub" style="margin-bottom:10px">${t('form_avail_mode_hint')}</div>
        <div id="avail-exceptions-list">${this.renderAvExceptionsList()}</div>
        <div class="form-row" style="margin-top:10px;align-items:flex-end">
          <div class="form-group" style="margin:0;flex:1">
            <label style="font-size:14px">${t('form_avail_exceptions_title')}</label>
            <select id="avex-day">
              ${(state.settings.workDays||[1,2,3,4,5]).map(d=>`<option value="${d}">${DAYS_FULL[d]}</option>`).join('')}
            </select>
          </div>
          <div class="form-group" style="margin:0">
            <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="avex-start" value="17:00">
          </div>
          <div class="form-group" style="margin:0">
            <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="avex-end" value="18:00">
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-full" style="margin-top:8px" data-click="App.addAvException">${t('form_avail_add_exception')}</button>
      </div>
      </div>
      <div class="st-step" data-step="3" id="st-more" hidden>
      <div class="form-group">
        <label>${t('form_phone_label')}</label>
        <input type="tel" id="st-phone" placeholder="${t('form_phone_ph')}" value="${esc(st?.phone||'')}" autocomplete="tel">
      </div>
      <div class="form-group">
        <label>${t('form_parent_phone')}</label>
        <input type="tel" id="st-parent-phone" placeholder="${t('form_phone_ph')}" value="${esc(st?.parentPhone||'')}" autocomplete="off">
      </div>
      <div class="form-group">
        <label>${t('form_send_to')}</label>
        <select id="st-send-to">
          ${[['auto', t('send_to_auto')], ['student', t('send_to_student')], ['parent', t('send_to_parent')], ['both', t('send_to_both')]].map(([v, l]) => `<option value="${v}" ${(st?.sendTo||'auto')===v?'selected':''}>${l}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label>${L.session}</label>
        ${(() => { const cur = st?.subject || '', list = getSubjects(), own = !!cur && subjectText(cur) === cur && !list.includes(cur);
          return `<select id="st-subject" data-change="App._subjectPicked" data-change-args="${jsa(UI_VALUE)}">
          <option value="" ${!subjectText(cur) && cur !== 'Άλλο' ? 'selected' : ''}>${esc(t('subject_none'))}</option>
          ${list.map(sub=>`<option value="${sub}" ${(cur===sub && !own) || (own && sub==='Άλλο')?'selected':''}>${esc(sub==='Άλλο' ? t('subject_own') : subjectLabel(sub))}</option>`).join('')}
        </select>
        <input type="text" id="st-subject-own" maxlength="40" value="${own ? esc(cur) : ''}" placeholder="${esc(t('subject_own_ph'))}" aria-label="${esc(t('subject_own'))}"
          style="margin-top:8px;display:${own || cur === 'Άλλο' ? '' : 'none'}">`; })()}
      </div>
      <div class="form-group">
        <label>${t('form_grade')}</label>
        <select id="st-grade">
          ${GRADES.map(g => `<option value="${g}" ${(st?.grade||'')===g?'selected':''}>${esc(gradeLabel(g))}</option>`).join('')}
        </select>
      </div>
      <div class="form-group" style="margin-top:10px">
        <label>${t('form_flex_label')}</label>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="number" id="st-flex-hours" min="0" max="40" step="0.5" inputmode="decimal" style="flex:1"
            value="${st?.flexMinutes ? +(st.flexMinutes/60).toFixed(2) : ''}" placeholder="${esc(t('form_flex_ph'))}">
          <select id="st-min-block" style="flex:1" aria-label="${esc(t('form_flex_min'))}">
            ${[30,45,60,90,120].map(v=>`<option value="${v}" ${(st?.minBlock||60)===v?'selected':''}>${esc(tf('form_flex_min_opt',{n:v}))}</option>`).join('')}
          </select>
          <select id="st-max-block" style="flex:1" aria-label="${esc(t('form_flex_max'))}">
            ${[60,90,120,150,180,240].map(v=>`<option value="${v}" ${(st?.maxBlock||120)===v?'selected':''}>${esc(tf('form_flex_max_opt',{n:v}))}</option>`).join('')}
          </select>
        </div>
        <p style="font-size:14px;color:var(--text3);margin-top:4px">${esc(t('form_flex_hint'))}</p>
      </div>
      <div class="form-group" style="margin-top:10px">
        <label>${t('form_durations_label')}</label>
        <input type="text" id="st-durations" inputmode="text" autocomplete="off"
          value="${esc(!st?.flexMinutes && Array.isArray(st?.durations) && st.durations.length > 1 ? st.durations.join(', ') : '')}"
          placeholder="${esc(t('form_durations_ph'))}">
        <p style="font-size:14px;color:var(--text3);margin-top:4px">${esc(t('form_durations_hint'))}</p>
      </div>
      <div class="form-row" style="margin-top:14px">
        <div class="form-group" style="margin:0">
          <label>${t('form_type_label')}</label>
          <select id="st-type" data-change="App.toggleGroupField">
            <option value="solo" ${st?.type!=='group'?'selected':''}>${t('form_type_solo')}</option>
            <option value="group" ${st?.type==='group'?'selected':''}>${t('form_type_group')}</option>
          </select>
        </div>
        <div class="form-group" id="group-field" style="margin:0;display:${st?.type==='group'?'block':'none'}">
          <label>${t('form_group_code_label')}</label>
          <input type="text" id="st-group" placeholder="${t('form_group_code_placeholder')}" value="${esc(st?.group||'')}">
        </div>
      </div>
      <div class="form-group" style="margin-top:14px">
        <label>${t('student_paired_label')}</label>
        <select id="st-paired" data-change="App.onPairedChange" data-change-args="${jsa(UI_VALUE)}">
          <option value="">${t('form_paired_none')}</option>
          ${state.students.filter(s=>s.id!==(st?.id||'')).map(s=>`<option value="${esc(s.id)}" ${(st?.pairedWith||'')=== s.id?'selected':''}>${esc(s.name)}</option>`).join('')}
        </select>
        <button type="button" class="btn btn-secondary btn-full" style="margin-top:8px"
          data-click="App.findMatchForForm">${ico('search', 14)} ${esc(t('form_find_match'))}</button>
      </div>
      <div class="form-group" style="margin-top:14px">
        <label>${t('form_spacing_label')}</label>
        <select id="st-spacing">
          <option value="" ${!st?.spacing?'selected':''}>${t('form_spacing_auto')}</option>
          <option value="on" ${st?.spacing==='on'?'selected':''}>${t('form_spacing_on')}</option>
          <option value="off" ${st?.spacing==='off'?'selected':''}>${t('form_spacing_off')}</option>
        </select>
      </div>
      <div class="form-group" style="margin-top:14px">
        <label>${t('student_notes_label')}</label>
        <textarea id="st-notes" placeholder="${t('form_notes_placeholder')}">${esc(st?.notes||'')}</textarea>
      </div>
      <div class="form-group" style="margin-top:14px">
        <label for="st-price">${t('pay_price_label')}</label>
        <input type="number" id="st-price" inputmode="decimal" min="0" max="1000" step="0.5" value="${st?.price || ''}" placeholder="${esc(t('pay_price_ph'))}">
      </div>
      </div>
      <div class="st-step-nav" style="display:flex;gap:8px;margin-top:16px">
        <button type="button" class="btn btn-secondary" id="st-step-back" style="flex:1;visibility:hidden" data-click="App.formStepBy" data-args="${jsa(-1)}">${esc(t('form_back'))}</button>
        <button type="button" class="btn btn-secondary" id="st-step-next" style="flex:1" data-click="App.formStepBy" data-args="${jsa(1)}">${esc(t('form_next'))}</button>
      </div>
    `;
  },

  _formStepN: 1,
  formStepBy(d){ this.formStep((this._formStepN || 0) + d); },
  formStep(n){
    n = Math.max(1, Math.min(3, Number(n) || 1));
    this._formStepN = n;
    document.querySelectorAll('#drawer-student-body .st-step').forEach(el => { el.hidden = Number(el.dataset.step) !== n; });
    document.querySelectorAll('#drawer-student-body .st-step-tab').forEach(el => { const on = Number(el.dataset.step) === n; el.classList.toggle('on', on); el.setAttribute('aria-selected', String(on)); });
    const b = document.getElementById('st-step-back'), nx = document.getElementById('st-step-next');
    if(b) b.style.visibility = n > 1 ? '' : 'hidden';
    if(nx) nx.style.display = n < 3 ? '' : 'none';
  },

  // What was understood from the sentence, and what was assumed (not said).
  _heardCardHtml(d, st){
    st = st || {};
    const said = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
    const rows = [
      [t('form_fullname_label'), d.name, d.name],
      [t('student_phone_label'), d.phone, '—'],
      [t('student_address_label'), d.address, st.atWorkplace ? t('heard_at_work') : t('heard_missing')],
      [getLabels().session, d.subject ? subjectLabel(d.subject) : '', '—'],
      [t('form_duration_label'), d.minutes, (st.lessonDuration || 60) + '′'],
      [t('form_times_per_week'), d.perWeek, (st.lessonsPerWeek || 1) + '×'],
      [t('form_avail_window'), d.window, t('heard_all_day')],
      [t('heard_can'), d.canDays, t('heard_all_days')],
      [t('heard_cannot'), d.cannot, t('heard_none')],
    ].map(([label, v, shown]) => {
      const ok = said(v);
      let txt = shown;
      if(ok){
        if(label === t('form_duration_label')) txt = v + '′' + (d.flex ? ' ' + t('heard_flex') : '');
        else if(label === t('form_times_per_week')) txt = v + '×';
        else if(label === t('form_avail_window')) txt = v.start + '–' + v.end;
        else if(label === t('heard_can')) txt = v.map(x => DAYS_FULL[x]).join(', ');
        else if(label === t('heard_cannot')) txt = v.map(c => c.days.map(x => DAYS_FULL[x]).join(', ') + (c.start != null ? ' ' + Scheduler.minToTime(c.start) + '–' + Scheduler.minToTime(c.end) : '')).join(' · ');
        else if(label === t('pay_price_label')) txt = String(v).replace('.', ',') + ' €';
        else txt = String(v);
      }
      return `<div class="heard-row${ok ? '' : ' assumed'}"><span>${esc(label)}</span><b>${esc(txt)}</b>${ok ? '' : `<i>${esc(t('heard_assumed'))}</i>`}</div>`;
    }).join('');
    return `<div class="card-sm heard-card" role="status" style="margin-bottom:12px">
      <div style="font-weight:700;margin-bottom:6px">${esc(t('heard_title'))}${d.viaAi ? ` <span class="chip chip-gray" style="font-size:13px">AI</span>` : ''}</div>
      ${rows}
      <div class="settings-sub" style="margin-top:6px">${esc(t('heard_hint'))}</div>
    </div>`;
  },

  initStudentFormEvents(st){
    this.formStep(1);
    this.toggleGroupField();
    // Reset any picked-but-unsaved coord from a previous drawer session before
    // seeding the inline map from this student's actual saved location.
    this._addrPendingCoord = null;
    this._locStudent = st || null;   // the map is built only when it is asked for
    // Someone with a known position: the map shows it straight away.
    if(st && Scheduler.validCoord(state.coords[st.id]) && this._googleMapsApiKey())
      setTimeout(() => this._openLocMap('st-loc-wrap', () => this.toggleStudentMap()), 0);
  },

  // The map under the address: closed until wanted, built the first time it
  // is opened, from a position already picked (suggestion, GPS) if there is one.
  toggleStudentMap(){
    const wrap = document.getElementById('st-loc-wrap');
    if(!wrap) return;
    const open = wrap.style.display === 'none';
    wrap.style.display = open ? '' : 'none';
    const btn = document.getElementById('st-map-btn');
    if(btn) btn.setAttribute('aria-pressed', String(open));
    if(!open) return;
    const el = document.getElementById('st-loc-map');
    if(el && el.__google_map) setTimeout(() => google.maps.event.trigger(el.__google_map, 'resize'), 50);
    else this.initStudentLocationMap(this._locStudent);
  },

  // Inline draggable-pin map shown right in the edit form (in addition to the
  // "pick on map" button/full-screen picker) — lets you fine-tune or set the
  // exact location without leaving the drawer or knowing the address.
  initStudentLocationMap(st){
    const el = document.getElementById('st-loc-map');
    if(!el) return;
    const existing = this._addrPendingCoord || (st && state.coords[st.id]);
    const home = state.coords['home'] || {lat:38.2466, lon:21.7346};
    const start = existing || home;
    const onPin = (lat, lon)=>{
      this._addrPendingCoord = {lat, lon};
      this.reverseGeocodeIntoField(lat, lon, 'st-addr');
    };
    this._googleMapUpdate(el,{
      center:start,zoom:existing?16:13,
      markers:[{lat:start.lat,lon:start.lon,draggable:true,onDrag:p=>onPin(p.lat(),p.lng()),title:''}],
      fitBounds:[start]
    }).then(map=>{
      if(!map) return;
      map.addListener('click',e=>this._googleMapUpdate(el,{
        center:{lat:e.latLng.lat(),lon:e.latLng.lng()},zoom:16,
        markers:[{lat:e.latLng.lat(),lon:e.latLng.lng(),draggable:true,onDrag:p=>onPin(p.lat(),p.lng()),title:''}],
        fitBounds:[{lat:e.latLng.lat(),lon:e.latLng.lng()}]
      }).then(()=>onPin(e.latLng.lat(),e.latLng.lng())));
    });
  },

  // Moves the inline location-map's marker (if currently open) to match a
  // coordinate picked another way (search suggestion, full-screen map picker).
  updateStudentLocationMapMarker(coord){
    // An address was just picked: show where it is, so a wrong pin is seen
    // now and not at the door. Opening builds the map from this position.
    const w = document.getElementById('st-loc-wrap');
    if(w && w.style.display === 'none' && this._googleMapsApiKey()){ this.toggleStudentMap(); return; }
    const el = document.getElementById('st-loc-map');
    if(!el || !el.__google_map) return;   // not opened yet: it will start from this position
    this._googleMapUpdate(el,{center:coord,zoom:16,
      markers:[{lat:coord.lat,lon:coord.lon,draggable:true,title:''}],fitBounds:[coord]});
  },

  // Same inline draggable-pin map as the student form, for the tutor's own
  // home address in Settings — shown even before a coord exists (defaults to
  // Patras) so the field never looks broken/empty.
  initHomeLocationMap(){
    const el = document.getElementById('set-home-map');
    if(!el) return;
    const existing = state.coords['home'];
    const start = existing || {lat:38.2466, lon:21.7346};
    const onPin = async (lat, lon)=>{
      this.commitHomeLocation({lat, lon});
      await this.reverseGeocodeIntoField(lat, lon, 'set-home');
      // Sync the resolved display text back into the saved address too —
      // reverseGeocodeIntoField only updates the input's visible value.
      const inp = document.getElementById('set-home');
      if(inp) this.commitHomeLocation({lat, lon}, inp.value);
    };
    this._googleMapUpdate(el,{
      center:start,zoom:existing?16:13,
      markers:[{lat:start.lat,lon:start.lon,draggable:true,onDrag:p=>onPin(p.lat(),p.lng()),title:''}],
      fitBounds:[start]
    }).then(map=>{
      if(!map) return;
      map.addListener('click',e=>this._googleMapUpdate(el,{
        center:{lat:e.latLng.lat(),lon:e.latLng.lng()},zoom:16,
        markers:[{lat:e.latLng.lat(),lon:e.latLng.lng(),draggable:true,onDrag:p=>onPin(p.lat(),p.lng()),title:''}],
        fitBounds:[{lat:e.latLng.lat(),lon:e.latLng.lng()}]
      }).then(()=>onPin(e.latLng.lat(),e.latLng.lng())));
    });
  },

  updateHomeLocationMapMarker(coord){
    const el = document.getElementById('set-home-map');
    if(!el) return;
    this._googleMapUpdate(el,{center:coord,zoom:16,
      markers:[{lat:coord.lat,lon:coord.lon,draggable:true,title:''}],fitBounds:[coord]});
  },

  // Saves the home address/coord immediately, without waiting for the
  // Settings screen's own "Αποθήκευση" — picking a location (search
  // suggestion, map tap/drag, full-screen picker) is a complete action on
  // its own, not a draft that should be lost if the tab closes before the
  // rest of the form is saved.
  commitHomeLocation(coord, addressText){
    state.coords['home'] = coord;
    if(addressText != null) state.settings.homeAddress = addressText;
    // A new home location invalidates any cached routing matrix (it was
    // built around the old one) — same reset saveSettings already does.
    state.travelMatrix = null;
    state.travelMatrixPeak = null;
    state.travelMatrixOffPeak = null;
    Storage.saveCoords(state.coords);
    Storage.saveSettings(state.settings);
    this._homeAddrPendingCoord = null;
    this._openLocMap('set-home-wrap', () => this.toggleHomeMap());
    this.updateHomeLocationMapMarker(coord);
    // Surgical DOM update instead of a full renderSettings() — that would
    // rebuild the whole screen (losing scroll position/keyboard focus) just
    // to refresh this one "✓ geocoded" label.
    const statusEl = document.getElementById('set-home-geo-status');
    if(statusEl) statusEl.innerHTML = this._homeGeoStatusHtml();
  },

  _homeGeoStatusHtml(){
    const c = state.coords['home'];
    return c
      ? `<span style="color:var(--green);font-size:13px;font-weight:400;margin-left:6px">${t('settings_home_geocoded')} ${c.lat.toFixed(4)}, ${c.lon.toFixed(4)}</span>`
      : `<span style="color:var(--orange);font-size:13px;font-weight:400;margin-left:6px">${t('settings_home_not_geocoded')}</span>`;
  },

  // A bad geocode match (wrong-city same-named street, a POI that matched
  // something in an entirely different town) can silently place a student
  // dozens of km away — nothing else surfaces this until the route/map
  // visibly detours there. 40km is generous for a home-tutoring radius
  // (Patras itself is ~10km across); flag anything past that so a bad match
  // gets noticed and fixed via the map picker instead of shipping silently.
  _FAR_FROM_HOME_KM: 40,
  _farFromHomeWarning(studentId){
    const home = state.coords['home'];
    const c = state.coords[studentId];
    if(!home || !c) return '';
    const km = Scheduler.haversineKm(home, c);
    if(km <= this._FAR_FROM_HOME_KM) return '';
    return `<span style="color:var(--orange);font-size:12px" title="${tf('student_far_from_home_title',{km:Math.round(km)})}">⚠ ${Math.round(km)}km</span>`;
  },

  toggleGroupField(){
    const type = document.getElementById('st-type')?.value;
    const gf = document.getElementById('group-field');
    if(gf) gf.style.display = type==='group'?'block':'none';
  },

  toggleMergeField(){
    const freq = Number(document.getElementById('st-freq')?.value)||1;
    const mf = document.getElementById('merge-field');
    if(!mf) return;
    mf.style.display = freq>=2?'block':'none';
    if(freq>=2) mf.innerHTML = this._mergeFieldHtml(freq, null);
  },

  // For exactly 2x/week, "same day as a double lesson, or two separate
  // days?" is a genuinely binary choice — a 3-option dropdown with jargon
  // ("block", "Auto") just makes the tutor guess what those mean. 3x/week+
  // keeps the full dropdown since "same day" isn't a single well-defined
  // choice anymore (which days, how many together?).
  _mergeFieldHtml(freq, st){
    if(freq===2){
      const isMerged = st ? (st.mergeMode==='always' || (st.forceMerge && !st.mergeMode)) : false;
      return `
        <label style="font-size:15px;font-weight:500;display:block;margin-bottom:6px">${t('form_merge_2x_question')}</label>
        <select id="st-mergemode" data-change="App.toggleMergeSizeField" style="margin-bottom:0">
          <option value="always" ${isMerged?'selected':''}>${t('form_merge_2x_sameday')}</option>
          <option value="off" ${!isMerged?'selected':''}>${t('form_merge_2x_separate')}</option>
        </select>
        <input type="hidden" id="st-mergesize" value="2">
      `;
    }
    return `
      <label style="font-size:15px;font-weight:500;display:block;margin-bottom:6px">${t('form_merge_label')}</label>
      <select id="st-mergemode" data-change="App.toggleMergeSizeField" style="margin-bottom:0">
        <option value="off" ${!st?.mergeMode||st?.mergeMode==='off'?'selected':''}>${t('form_merge_off')}</option>
        <option value="always" ${st?.mergeMode==='always'||(st?.forceMerge&&!st?.mergeMode)?'selected':''}>${t('form_merge_always')}</option>
        <option value="auto" ${st?.mergeMode==='auto'?'selected':''}>${t('form_merge_auto')}</option>
      </select>
      <div class="settings-sub" style="margin-top:4px">${t('form_merge_auto_hint')}</div>
      <div id="merge-size-field" style="margin-top:8px;display:${(st?.mergeMode==='always'||st?.mergeMode==='auto'||(st?.forceMerge&&!st?.mergeMode))?'block':'none'}">
        <label style="font-size:14px">${t('form_max_per_block')} — <span id="st-mergesize-val">${st?.maxMergeSessions||st?.lessonsPerWeek||2}</span>× (${((st?.maxMergeSessions||st?.lessonsPerWeek||2)*(st?.lessonDuration??(state.settings.defaultLessonDuration||60)))}${t('unit_min')})</label>
        <input type="range" id="st-mergesize" min="2" max="${st?.lessonsPerWeek||5}" step="1" value="${st?.maxMergeSessions||st?.lessonsPerWeek||2}"
          style="width:100%;accent-color:var(--green)"
          data-input="UI.setText|App._updateMergeSizeLabel" data-input-args="${jsaa(['st-mergesize-val', UI_VALUE], [])}">
        <div class="settings-sub" style="margin-top:2px">${t('form_max_per_block_hint')}</div>
      </div>
    `;
  },

  toggleMergeSizeField(){
    const mode = document.getElementById('st-mergemode')?.value;
    const mf = document.getElementById('merge-size-field');
    if(mf) mf.style.display = (mode==='always'||mode==='auto')?'block':'none';
  },

  _updateMergeSizeLabel(){
    const n = Number(document.getElementById('st-mergesize')?.value)||2;
    const dur = Number(document.getElementById('st-dur')?.value)||60;
    const lbl = document.querySelector('#merge-size-field label');
    if(lbl) lbl.innerHTML = `${t('form_max_per_block')} — <span id="st-mergesize-val">${n}</span>× (${n*dur}${t('unit_min')})`;
  },

  _addrTimer: null,
  _addrPendingCoord: null,
  _jobAddrPendingCoord: null,

  /**
   * Addresses already in the app, matched locally.
   *
   * Someone with twenty clients has them in three or four neighbourhoods, and
   * types the same streets over and over. Those answers are already on the
   * device, already geocoded and already correct — waiting half a second for
   * a server to say what we know is pure latency. These appear instantly, on
   * the first keystroke, before any request is made.
   */
  _knownAddresses(val){
    const needle = normalizeSearchText(val.trim());
    if(!needle) return [];
    const seen = new Set(), out = [];
    const consider = (address, label, id) => {
      if(!address) return;
      const key = normalizeSearchText(address);
      if(seen.has(key)) return;
      if(!key.includes(needle)) return;
      const c = state.coords && state.coords[id];
      seen.add(key);
      out.push({ name: address, _known: true, _label: label,
                 lat: c && c.lat, lon: c && c.lon });
    };
    consider(state.settings.homeAddress, t('settings_home_address'), 'home');
    for(const st of state.students) consider(st.address, st.name, st.id);
    for(const j of (state.jobs || [])) consider(j.address, j.name, j.id);
    return out.slice(0, 4);
  },

  // A Google Maps link pasted into an address field. Full links carry the
  // position (".../@38.2466,21.7346,17z", "!3d38.24!4d21.73", "?q=38.24,21.73",
  // "ll=38.24,21.73"); the short "maps.app.goo.gl" ones do not, and can only
  // be opened, not read, from inside the app. Returns {lat,lon}, 'short', or null.
  parseMapsLink(text){
    const s = String(text || '').trim();
    if(!/^https?:\/\//i.test(s) || !/google\.[a-z.]+\/maps|maps\.google\.|goo\.gl\/maps|maps\.app\.goo\.gl/i.test(s)) return null;
    const num = '(-?\\d{1,3}\\.\\d+)';
    const pats = [new RegExp('!3d' + num + '!4d' + num), new RegExp('@' + num + ',' + num),
                  new RegExp('[?&](?:q|query|ll|center|destination|daddr)=' + num + '(?:,|%2C)' + num, 'i')];
    for(const re of pats){
      const m = s.match(re);
      if(m){ const c = { lat: parseFloat(m[1]), lon: parseFloat(m[2]) };
        if(Math.abs(c.lat) <= 90 && Math.abs(c.lon) <= 180 && Scheduler.validCoord(c)) return c; }
    }
    return /maps\.app\.goo\.gl|goo\.gl\/maps/i.test(s) ? 'short' : null;
  },

  // Open Google Maps on the name or address, for the person to find the
  // place themselves and paste its link (or address) back. The app reads
  // nothing from Google: the person does the looking.
  findInGoogleMaps(addrId, nameId){
    const addr = (document.getElementById(addrId)?.value || '').trim();
    const name = (document.getElementById(nameId)?.value || '').trim();
    if(!addr && !name){ Toast.show(t('gmaps_type_first'), 'info'); return; }
    // Search stays inside the app: the in-app map opens on what was typed.
    // A new tab to google.com landed on Google's consent page, and the
    // person had to come back and paste a link by hand.
    const el = document.getElementById(addrId);
    let q = addr || name;
    const town = this._homeTown();
    if(town && !normalizeSearchText(q).includes(normalizeSearchText(town))) q += ', ' + town;
    Toast.show(t('search_searching'), 'info');
    Promise.resolve().then(() => Router.geocode(q)).catch(() => null)
      .then(c => this.openMapPicker(addrId, Scheduler.validCoord(c) ? c : null));
  },

  // The phone's position, to put the nearest places first. Asked once per
  // session; a refusal is remembered and nothing else changes.
  _askHere(){
    if(this._hereAsked) return;
    this._hereAsked = true;
    const geo = typeof navigator !== 'undefined' && navigator.geolocation;
    if(!geo) return;
    try{ geo.getCurrentPosition(p => { this._hereCoord = { lat: p.coords.latitude, lon: p.coords.longitude }; },
      () => {}, { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 }); }catch(e){}
  },
  // A tap on an address already written (by voice, AI or earlier): the
  // suggestions for it come at once, with nothing to delete and retype. The
  // position already chosen stays until another suggestion is picked.
  onAddrTap(el, boxId='addr-suggest'){
    const box = document.getElementById(boxId), val = (el && el.value || '').trim();
    if(!box || val.length < 3 || box.style.display === 'block') return;
    const K = ['_addrPendingCoord', '_blockAddrPendingCoord', '_jobAddrPendingCoord', '_homeAddrPendingCoord', '_obWorkCoord', '_obCoord'];
    const keep = K.map(k => this[k]);
    this.onAddrInput(val, boxId);
    K.forEach((k, i) => { this[k] = keep[i]; });
  },
  onAddrInput(val, boxId='addr-suggest'){
    this._askHere();
    const link = this.parseMapsLink(val);
    if(link === 'short'){
      const b0 = document.getElementById(boxId);
      if(b0){ b0.style.display = 'block'; b0.innerHTML = `<div style="padding:10px 14px;font-size:14px;color:var(--text2)">${esc(t('gmaps_short_link'))}</div>`; }
      return;
    }
    if(link){
      // The position is in the link; the address to show comes from it too.
      const b0 = document.getElementById(boxId);
      if(b0) b0.style.display = 'none';
      const fallback = `${link.lat.toFixed(5)}, ${link.lon.toFixed(5)}`;
      Promise.resolve(this._reverseGeocode(link.lat, link.lon)).catch(() => null)
        .then(display => this.selectAddr(display || fallback, link.lat, link.lon, boxId));
      return;
    }
    if(boxId==='addr-suggest') this._addrPendingCoord = null;
    else if(boxId==='bl-addr-suggest') this._blockAddrPendingCoord = null;
    else if(boxId==='jb-addr-suggest') this._jobAddrPendingCoord = null;
    else if(boxId==='set-home-suggest') this._homeAddrPendingCoord = null;
    else if(boxId==='ob-work-suggest') this._obWorkCoord = null;
    else this._obCoord = null;
    clearTimeout(this._addrTimer);
    const box = document.getElementById(boxId);
    if(!box) return;
    if(val.length < 3){ box.style.display='none'; return; }
    box.style.display='block';

    // Show what we already know while the network is still being asked. On a
    // street the user has visited before, this is the whole answer and the
    // request that follows never changes it.
    const known = this._knownAddresses(val);
    if(known.length) this._renderSuggestions(boxId, known, val);
    else {
      if(box._pos != null) box.style.position = box._pos;
      box.innerHTML=`<div style="padding:10px 14px;font-size:14px;color:var(--text3)">${t('search_searching')}</div>`;
    }

    // Responses can arrive out of order: type "Γούναρη", then "Γούναρη 58",
    // and if the first request is the slower one it lands last and replaces
    // the right answers with older ones. Each request carries a number and
    // only the newest may draw.
    const seq = (this._addrSeq = (this._addrSeq || 0) + 1);
    const hereKey = getHereKey();
    this._addrTimer = setTimeout(async ()=>{
      try{
        let results;
        // Google first; if it fails or finds nothing, the other sources
        // still answer rather than leaving the box empty.
        let googleResults = null;
        if(this._googleMapsApiKey()){
          try{ googleResults = await this._googlePlacesAutocomplete(val, boxId); }
          catch(e){ console.warn('Google Places failed, using the other sources:', e && e.message); }
          if(seq !== this._addrSeq) return;
          if(googleResults && googleResults.length){
            const b = document.getElementById(boxId);
            if(!b) return;
            this._renderSuggestions(boxId, googleResults.slice(0,6), val);
            return;
          }
        }
        if(hereAvailable()){
          // Both at once: autosuggest is better at partial text, geocode is
          // the one that knows buildings. Asking them in series would double
          // the wait for the case this exists to fix.
          const wantNumber = this._hasHouseNumber(val);
          // A house number means an address; without one it may be a shop's
          // name or kind, which Discover answers with the shops themselves.
          const [sugg, exact, places] = await Promise.all([
            this._searchHere(val, hereKey).catch(()=>[]),
            wantNumber ? this._geocodeHereForSuggest(val, hereKey).catch(()=>[]) : Promise.resolve([]),
            wantNumber ? Promise.resolve([]) : this._discoverHere(val, hereKey).catch(()=>[]),
          ]);
          // Building-level answers first, then the rest, with duplicates of
          // the same address dropped.
          const seenAddr = new Set();
          results = [...(exact||[]), ...(places||[]), ...(sugg||[])].filter(r=>{
            const k = normalizeSearchText(r.name||'');
            if(!k || seenAddr.has(k)) return false;
            seenAddr.add(k); return true;
          });
          // HERE knows the street but not the number: ask Google, once, for
          // the building. Its answer goes first; its wording is shown here
          // and never saved (see selectAddr).
          if(wantNumber && !results.some(r => r._precise)){
            const town = this._homeTown();
            const q = val.trim() + (town && !normalizeSearchText(val).includes(normalizeSearchText(town)) ? ', ' + town : '');
            const g = await Router.geocodeGoogle(q);
            if(g && g.precise && Scheduler.validCoord(g))
              results.unshift({ name: g.label, _src: 'google', _precise: true, placeId: g.placeId,
                                _matchText: g.label + ' ' + val, lat: g.lat, lon: g.lon });
          }
          // HERE came first; only if it had nothing, the free service tries.
          if(!results.length) results = await this._searchNominatim(val).catch(()=>[]);
        } else {
          results = await this._searchNominatim(val);
        }
        if(seq !== this._addrSeq) return;
        const b = document.getElementById(boxId);
        if(!b) return;
        // Both providers can return "fuzzy" matches — typo-corrected or
        // semantically-related results that don't actually contain what was
        // typed (e.g. sharing only a couple of letters). Keep only results
        // that contain every WORD typed, accent/case-insensitive ("Ψαρων"
        // without a tonos still matches "Ψαρών" with one) — checked
        // word-by-word, not as one contiguous phrase. A multi-word query
        // ("Ψαρών 11 Ρίο") checked as a single substring would reject a
        // perfectly correct result whose formatted address has anything
        // else between those words (a postal code, "Ελλάδα", …), which is
        // normal and expected, not "the API returned something unrelated".
        //
        // Relevance is SCORED, not gated. Requiring every typed word to
        // appear was too strict for the way people actually type addresses:
        // "Ψαρών 11 Αραχωβίτικα" gets back results for the street ("Ψαρών,
        // Ρίο") and for the settlement ("Κάτω Αραχωβίτικα") as separate
        // items — no single result contains both words, so an all-words
        // filter threw away every result and showed "no results" for an
        // address that plainly exists. Instead, count how many typed words
        // each result matches and rank by that; only results matching
        // nothing at all are dropped. Numbers count toward the score but
        // never gate a result, since a geocoder often has the street
        // without that exact house number.
        const needleWords = normalizeSearchText(val.trim()).split(/\s+/).filter(Boolean);
        if(results && results.length && needleWords.length){
          results.forEach(res=>{
            const hay = normalizeSearchText([res._matchText, res.name, res.poiName].filter(Boolean).join(' '));
            // A number must match as a whole token. As a substring, "58"
            // scores a point against the postcode 26558 — so a result on the
            // wrong street outranks the right one because its postcode
            // happens to contain the digits.
            res._score = needleWords.reduce((n,w)=>{
              const hit = /^\d+$/.test(w)
                ? new RegExp('(^|[^0-9])' + w + '([^0-9]|$)').test(hay)
                : hay.includes(w);
              return n + (hit ? 1 : 0);
            }, 0);
            // A shop HERE found for this kind of business matches by its
            // category, not by the words in its name.
            if(res._place && res._score === 0) res._score = 1;
          });
          const anyMatched = results.some(res=>res._score>0);
          if(anyMatched) results = results.filter(res=>res._score>0);
        }
        if(!results || results.length===0){ this._addrMiss(boxId, 'search_no_results'); return; }
        // Rank: most typed words matched first, then closest to home — the
        // right match is usually the nearby one, not a same-named street in
        // another city.
        const home = state.coords && state.coords['home'];
        results.forEach(res=>{
          res._distKm = home ? Scheduler.haversineKm(res, home) : null;
        });
        results.sort((a,b)=>{
          const ds = (b._score||0) - (a._score||0);
          if(ds !== 0) return ds;
          // Between two equally relevant answers, the one that resolved to a
          // building beats the one that stopped at the street. Concatenation
          // order does not decide this — the sort does, and a tie used to
          // fall through to distance, which is unrelated to precision.
          const dp = (b._precise?1:0) - (a._precise?1:0);
          if(dp !== 0) return dp;
          if(a._distKm==null || b._distKm==null) return 0;
          return a._distKm - b._distKm;
        });
        const shown = results.slice(0,6);
        // Results are looked up by index from this closure array at selection
        // time — NOT embedded into inline onclick/ontouchstart attribute
        // strings. A place name containing a quote character (real addresses
        // do: "Ο Καφές" etc.) would silently corrupt an inline handler
        // string, breaking the attribute (and the tap) with no visible error.
        this._renderSuggestions(boxId, shown, val);
      }catch(e){
        if(seq !== this._addrSeq) return;
        console.warn('Address search failed:', e);
        this._addrMiss(boxId, 'search_error');
      }
    }, 400);
  },

  /**
   * Draw a list of suggestions. One implementation for both sources: the
   * addresses already on the device and the ones a server sent back. Two
   * renderers would drift, and the local list is the one shown first.
   */
  // Nothing found (or the lookup failed): say what to do instead, and sit in
  // the flow of the form so the "I'm here" and map buttons under it stay
  // visible and tappable. A floating box here covered exactly those buttons.
  _addrMiss(boxId, key){
    const b = document.getElementById(boxId);
    if(!b) return;
    if(b._pos == null) b._pos = b.style.position || '';
    b.style.position = 'static';
    b.innerHTML = `<div style="padding:10px 14px;font-size:14px;line-height:1.4"><b style="color:${key === 'search_error' ? 'var(--red)' : 'var(--text2)'}">${esc(t(key))}</b><div style="color:var(--text2);margin-top:2px">${esc(t('addr_miss_hint'))}</div></div>`;
  },

  _renderSuggestions(boxId, shown, val){
    const b = document.getElementById(boxId);
    if(!b) return;
    if(b._pos != null) b.style.position = b._pos;
    b.style.display = 'block';
    b._suggestResults = shown;
    b._activeIdx = -1;
    {
      b.innerHTML = shown.map((res, i)=>{
          // Named places (shops, cafes, landmarks — e.g. searching "Starbucks" instead of
          // a street address) show their actual name as the headline, with the full
          // address as context underneath, instead of a raw address fragment.
          let short = res.poiName || res.name.split(',').slice(0,3).join(',');
          if(!res._precise && !res._place && !res._known && this._hasHouseNumber(val || '')) short = this._keepTypedNumber(short, val);
          // A known address says whose it is instead of how far it is: "you
          // already go here, for Νίκος" is the useful fact, and it needs no
          // network to know.
          const streetOnly = !res._precise && !res._place && !res._known && this._hasHouseNumber(val || '');
          const precise = res._category ? `<span style="color:var(--text2);font-weight:600">${esc(res._category)}</span> · `
            : res._precise ? `<span style="color:var(--green);font-weight:600">${t('addr_exact')}</span> · `
            : streetOnly ? `<span style="color:var(--orange);font-weight:600">${esc(t('addr_street_only'))}</span> · ` : '';
          const distTag = res._known
            ? `<span style="color:var(--purple,#7c3aed);font-weight:600">${esc(res._label||'')}</span> · `
            : (res._distKm!=null ? `<span style="color:var(--green);font-weight:600">${res._distKm<1?Math.round(res._distKm*1000)+t('unit_meter'):res._distKm.toFixed(1)+t('unit_km')}</span> · ` : '');
          return `<div class="addr-suggest-item" data-idx="${i}" style="padding:10px 14px;cursor:pointer;font-size:15px;border-bottom:1px solid var(--border);line-height:1.4">
            <div style="font-weight:500;color:var(--text)">${esc(short)}</div>
            <div style="font-size:13px;color:var(--text3);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${precise}${distTag}${esc(res.name)}</div>
          </div>`;
        }).join('');
        // One delegated listener pair per box (bound once, reused across
        // re-renders via the _suggestResults closure above) using Pointer
        // Events — a single unified model for mouse/touch/pen, avoiding the
        // classic "input blur hides the list before the click registers"
        // race that separate onmousedown/ontouchstart/onclick handling is
        // prone to. Selection happens on pointerUP, not pointerdown, and
        // NEVER calls preventDefault — calling it on pointerdown blocked
        // native touch scrolling inside this list entirely (a real
        // regression from an earlier fix: taps worked, but you could no
        // longer scroll down to see more suggestions on a phone). Instead,
        // a genuine tap vs. a scroll/drag is told apart by how far the
        // finger moved between down and up — small movement selects,
        // anything more is treated as scrolling and ignored.
        if(!b._suggestBound){
          b._suggestBound = true;
          let downX=0, downY=0, downItem=null;
          b.addEventListener('pointerdown', (e)=>{
            downX=e.clientX; downY=e.clientY;
            downItem = e.target.closest('.addr-suggest-item');
          });
          b.addEventListener('pointerup', (e)=>{
            if(!downItem) return;
            const dx=e.clientX-downX, dy=e.clientY-downY;
            if(Math.hypot(dx,dy) > 10) return; // moved too far — a scroll, not a tap
            const item = e.target.closest('.addr-suggest-item');
            if(item !== downItem) return; // finger drifted onto a different row
            const res = b._suggestResults && b._suggestResults[Number(item.dataset.idx)];
            if(!res) return;
            App.selectAddr(res.name, res.lat, res.lon, boxId, res);
          });
        }
    }
  },

  /**
   * Arrow keys and Enter, the way every search box works.
   *
   * Without this the list can only be tapped, which on a laptop means leaving
   * the keyboard mid-address to reach for the mouse — the single thing that
   * makes a suggestion list feel unlike the one people are used to.
   */
  onAddrKey(ev, boxId='addr-suggest'){
    const b = document.getElementById(boxId);
    const list = b && b._suggestResults;
    if(!b || !list || !list.length || b.style.display === 'none') return;
    const key = ev.key;
    if(key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Enter' && key !== 'Escape') return;

    if(key === 'Escape'){ b.style.display = 'none'; return; }
    if(key === 'Enter'){
      // Enter with nothing highlighted means "I typed it myself, take it" —
      // hijacking that would overwrite what the user deliberately wrote.
      if(b._activeIdx == null || b._activeIdx < 0) return;
      ev.preventDefault();
      const res = list[b._activeIdx];
      if(res) App.selectAddr(res.name, res.lat, res.lon, boxId, res);
      return;
    }
    ev.preventDefault();
    const step = key === 'ArrowDown' ? 1 : -1;
    const n = list.length;
    // Wraps, so holding one arrow never dead-ends.
    b._activeIdx = ((b._activeIdx == null ? -1 : b._activeIdx) + step + n + 1) % (n + 1) - 1;
    if(b._activeIdx < 0) b._activeIdx = step === 1 ? 0 : n - 1;
    [...b.querySelectorAll('.addr-suggest-item')].forEach((el, i)=>{
      const on = i === b._activeIdx;
      el.style.background = on ? 'var(--bg3)' : '';
      if(on && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    });
  },

  // HERE Autosuggest — used when the user has set a HERE API key (Settings > Maps &
  // Routing), for Google-grade business/POI name matching. Falls back to Nominatim
  // (free, no key needed) when no key is configured — see _searchNominatim below.
  // Both providers format their own display string in whatever order suits
  // them (HERE and Nominatim don't agree with each other, let alone with
  // what a tutor here actually wants). Build the display text ourselves, in
  // a fixed order — street, number, area, city, postal code — from each
  // provider's structured address fields instead of using their raw label.
  _formatAddressOrdered(street, houseNumber, area, city, postalCode){
    const streetPart = [street, houseNumber].filter(Boolean).join(' ');
    return [streetPart, area, city, postalCode].filter(Boolean).join(', ');
  },

  /** Does what was typed name a house number at all? */
  _hasHouseNumber(val){
    return /[^\s\d]\s+\d+[α-ωΑ-Ωa-zA-Z]?(?![0-9])/.test(String(val||'').trim());
  },

  /**
   * HERE's geocode endpoint, which resolves to the building.
   *
   * Autosuggest is built for partial queries and very often answers at street
   * level — it is trying to complete what you are typing, not to pin a
   * doorway. So when the text already contains a house number, ask the
   * endpoint whose job is exactly that, and put its answers first.
   */
  async _geocodeHereForSuggest(val, key){
    const q = val.trim();
    const url = key
      ? `https://geocode.search.hereapi.com/v1/geocode?q=${encodeURIComponent(q)}&limit=4&lang=${Router._geoLang()}&apiKey=${key}`
      : apiUrl('/here/geocode', { q, limit: '4', lang: Router._geoLang() });
    if(!url) return [];
    const r = await Router._fetch(url);
    if(!r.ok) return [];
    const d = await r.json();
    return (d.items||[]).filter(it=>it.position).map(it=>{
      const a = it.address || {};
      const ordered = this._formatAddressOrdered(a.street, a.houseNumber, a.district, a.city, a.postalCode);
      return { name: ordered || a.label || it.title || '', poiName: it.title,
        _matchText: [a.label, a.street, a.houseNumber, a.district, a.city, a.postalCode].filter(Boolean).join(' '),
        _precise: !!a.houseNumber,
        lat: it.position.lat, lon: it.position.lng };
    });
  },

  async _searchHere(val, key){
    const home = (state.coords && state.coords['home']) || {lat:38.2466, lon:21.7346};
    const q = encodeURIComponent(val.trim());
    const url = key
      ? `https://autosuggest.search.hereapi.com/v1/autosuggest?q=${q}&at=${home.lat},${home.lon}&limit=8&lang=${Router._geoLang()}&apiKey=${key}`
      : apiUrl('/here/autosuggest', { q: decodeURIComponent(q), at: `${home.lat},${home.lon}`,
                                      limit: '8', lang: Router._geoLang() });
    if(!url) return;
    const r = await Router._fetch(url);
    if(!r.ok) throw new Error(`HERE Autosuggest ${r.status}`);
    const d = await r.json();
    const items = (d.items||[]).filter(it=>it.position); // skip query-refinement items with no coordinates
    return items.map(it=>{
      const a = it.address || {};
      const ordered = this._formatAddressOrdered(a.street, a.houseNumber, a.district, a.city, a.postalCode);
      // A named place (shop, café, landmark) keeps its title in front — "Starbucks,
      // <ordered address>" — since that's what the tutor searched for, not the raw street.
      const name = ordered || a.label || it.title || '';
      const withTitle = (it.title && !name.startsWith(it.title)) ? `${it.title}, ${name}` : name;
      // Keep the provider's own full label (plus every address field) purely
      // for relevance matching. The displayed `name` is deliberately trimmed
      // to a fixed field order, which drops context the user may well have
      // typed — HERE puts a settlement like "Αραχωβίτικα" in county/
      // subdistrict, not in `district`, so matching against the trimmed
      // string alone would reject a result the user explicitly asked for.
      const matchText = [a.label, a.street, a.houseNumber, a.district, a.subdistrict,
        a.city, a.county, a.state, a.postalCode, it.title].filter(Boolean).join(' ');
      return { name: withTitle, poiName: it.title, _matchText: matchText,
               _precise: !!a.houseNumber, lat: it.position.lat, lon: it.position.lng };
    });
  },

  // HERE Discover: places by NAME or KIND ("φανοποιείο", "Κομμωτήριο Μαρία"),
  // nearest first. Autosuggest answers a kind with a "search for…" item that
  // has no position; Discover answers with the actual shops. Their category
  // names go into the match text, and they are marked as places so the word
  // filter below does not throw out "Car Body Νικολάου" for "φανοποιείο".
  async _discoverHere(val, key){
    const home = (state.coords && state.coords['home']) || {lat:38.2466, lon:21.7346};
    const params = { q: val.trim(), at: `${home.lat},${home.lon}`, limit: '8', lang: Router._geoLang() };
    const url = key
      ? 'https://discover.search.hereapi.com/v1/discover?' + new URLSearchParams({ ...params, apiKey: key }).toString()
      : apiUrl('/here/discover', params);
    if(!url) return [];
    const r = await Router._fetch(url);
    if(!r.ok) throw new Error(`HERE Discover ${r.status}`);
    const d = await r.json();
    return (d.items || []).filter(it => it.position).map(it => {
      const a = it.address || {};
      const ordered = this._formatAddressOrdered(a.street, a.houseNumber, a.district, a.city, a.postalCode);
      const addr = ordered || a.label || '';
      const cats = (it.categories || []).map(c => c.name).filter(Boolean);
      return { name: it.title && !addr.startsWith(it.title) ? `${it.title}, ${addr}` : addr,
               poiName: it.title, _place: true, _category: cats[0] || '',
               _matchText: [it.title, a.label, ...cats].filter(Boolean).join(' '),
               _precise: !!a.houseNumber, lat: it.position.lat, lon: it.position.lng };
    });
  },

  async _searchNominatim(val){
    // Search the raw text as typed, worldwide — no country restriction, only
    // a soft bias toward the tutor's home area via the viewbox param (falls
    // through to an unbounded retry below when nothing matches nearby, e.g.
    // the student genuinely lives outside that area or in another country).
    const q = encodeURIComponent(val.trim());
    const url = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=8&addressdetails=1&namedetails=1${Router._viewboxParam()}`;
    const r = await Router._fetch(url, {headers:{'Accept-Language':Router._geoLang()}});
    if(!r.ok) throw new Error(`Nominatim ${r.status}`);
    let results = await r.json();
    if((!Array.isArray(results) || results.length===0) && Router._viewboxParam()){
      const url2 = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=8&addressdetails=1&namedetails=1`;
      const r2 = await Router._fetch(url2, {headers:{'Accept-Language':Router._geoLang()}});
      if(r2.ok) results = await r2.json();
    }
    if(!Array.isArray(results)) results = [];
    return results.map(res=>{
      const a = res.address || {};
      const street = a.road || a.pedestrian || a.footway || '';
      const area = a.suburb || a.neighbourhood || a.quarter || a.city_district || '';
      const city = a.city || a.town || a.village || a.municipality || '';
      const ordered = this._formatAddressOrdered(street, a.house_number, area, city, a.postcode);
      return {
        name: ordered || res.display_name,
        poiName: res.namedetails && res.namedetails.name,
        // Full unfiltered text for relevance matching only — see the same
        // note in _searchHere above.
        _matchText: [res.display_name, (res.namedetails && res.namedetails.name)].filter(Boolean).join(' '),
        lat: parseFloat(res.lat), lon: parseFloat(res.lon)
      };
    });
  },

  /**
   * The house number the user typed, if the chosen result dropped it.
   *
   * Greek house numbers are sparsely mapped: Nominatim usually knows the
   * street and not the building, and HERE's autosuggest often answers at
   * street level too. Both then return an address with no number in it — and
   * saving that verbatim silently deletes the "58" the user typed, leaving
   * "Γούναρη, Πάτρα" and a coordinate somewhere along the street.
   *
   * The number is kept, on the street it was typed against. The coordinate is
   * still the provider's (we have nothing better), but the address the user
   * reads, sends to a client and navigates to is the one they meant.
   */
  _keepTypedNumber(chosen, typed){
    const t = String(typed || '').trim();
    if(!t) return chosen;
    // "Γούναρη 58" → street "Γούναρη", number "58". Only a number that FOLLOWS
    // a word: "58 Γούναρη" is not how addresses are written here, and a lone
    // number is not an address at all.
    // (?![0-9]) rather than \b: \b is an ASCII word boundary, so a Greek
    // suffix letter is not a word character and "12α" was being cut to "12".
    const m = t.match(/^(.*?[^\s\d])\s+(\d+[α-ωΑ-Ωa-zA-Z]?)(?![0-9])/);
    if(!m) return chosen;
    const street = normalizeSearchText(m[1]).trim(), number = m[2];
    const got = normalizeSearchText(chosen);
    // Already there? Then the provider knew the building and nothing is needed.
    if(new RegExp('(^|[^0-9])' + number.toLowerCase() + '([^0-9]|$)').test(got)) return chosen;
    // Only if this really is the street that was typed — otherwise we would be
    // stapling a number onto somewhere else entirely.
    if(!street || !got.includes(street)) return chosen;
    const parts = chosen.split(',');
    parts[0] = parts[0].trim() + ' ' + number;
    return parts.join(',');
  },

  async selectAddr(name, lat, lon, boxId='addr-suggest', res=null){
    if(res && res._googlePlaceId){
      const details = await this._googlePlacesPlaceDetails(res._googlePlaceId, boxId);
      if(details){
        name = details.formattedAddress || name;
        lat = details.lat;
        lon = details.lon;
        res = {...res, _googleDetails:details};
      }
    }
    let coord = {lat:parseFloat(lat), lon:parseFloat(lon)};
    if(res && res._googleDetails){
      coord = {
        ...coord,
        src:'google',
        placeId:res._googleDetails.placeId,
        formattedAddress:res._googleDetails.formattedAddress,
        at:Date.now()
      };
    }
    // The name is already built in the fixed street/number/area/city/postal-
    // code order (_formatAddressOrdered) — saved as-is, not truncated to the
    // first 3 comma-parts like before, which would have silently dropped the
    // postal code off the end.
    const typedIn = { 'ob-addr-suggest':'ob-addr', 'ob-work-suggest':'ob-work', 'set-home-suggest':'set-home', 'set-work-suggest':'set-workplace', 'jb-addr-suggest':'jb-addr', 'bl-addr-suggest':'bl-addr' }[boxId] || 'st-addr';
    const typed = document.getElementById(typedIn)?.value || '';
    let short = this._keepTypedNumber(name.trim(), typed);
    if(res && res._src === 'google'){
      // Google's wording is not ours to keep: the field keeps what the person
      // typed. Its position is kept with its date and place id, to be asked
      // again within 30 days (refreshGoogleCoords) or dropped.
      short = typed.trim() || short;
      coord = { ...coord, src: 'google', placeId: res.placeId || '', at: Date.now() };
    } else if(res && this._hasHouseNumber(typed) && !res._precise && !res._place && !res._known){
      // The street is right, the building is not known: the pin stands on the street.
      coord.approx = true;
    }
    if(boxId==='ob-addr-suggest'){
      const inp = document.getElementById('ob-addr');
      if(inp) inp.value = short;
      this._obCoord = coord;
    } else if(boxId==='ob-work-suggest'){
      const inp = document.getElementById('ob-work');
      if(inp) inp.value = short;
      this._obWorkCoord = coord;
    } else if(boxId==='set-home-suggest'){
      const inp = document.getElementById('set-home');
      if(inp) inp.value = short;
      // Saved immediately — picking an address is a complete action, not a
      // draft waiting on the rest of the Settings form's own Save button.
      // Updates the inline map marker in place (no full re-render, so
      // scroll position/keyboard focus aren't disturbed).
      this.commitHomeLocation(coord, short);
      Toast.show(t('toast_home_location_saved'), 'success');
    } else if(boxId==='set-work-suggest'){
      const inp = document.getElementById('set-workplace');
      if(inp) inp.value = short;
      this.commitWorkplace(coord, short);
    } else if(boxId==='bl-addr-suggest'){
      const inp = document.getElementById('bl-addr');
      if(inp) inp.value = short;
      this._blockAddrPendingCoord = coord;
    } else if(boxId==='jb-addr-suggest'){
      const inp = document.getElementById('jb-addr');
      if(inp) inp.value = short;
      this._jobAddrPendingCoord = coord;
    } else {
      const inp = document.getElementById('st-addr');
      if(inp) inp.value = short;
      this._addrPendingCoord = coord;
      this.updateStudentLocationMapMarker(coord);
    }
    const box = document.getElementById(boxId);
    if(box) box.style.display='none';
  },

  // On leaving the field: a moment later, so a tap on a suggestion still lands.
  hideAddrSuggestSoon(boxId){ setTimeout(() => this.hideAddrSuggest(boxId), 200); },
  hideAddrSuggest(boxId='addr-suggest'){
    const box = document.getElementById(boxId);
    if(box) box.style.display='none';
  },

  // ---- "I'm here": the phone's own position ----------------------------
  // Standing at the door is the one way to get the building exactly, with no
  // map provider's data in it at all — so this position is the person's own
  // and is kept for good. The text already in the field stays; an empty
  // field gets the address of the point.
  hereNow(inputId){
    const geo = typeof navigator !== 'undefined' && navigator.geolocation;
    if(!geo){ Toast.show(t('gps_unavailable'), 'error'); return; }
    Toast.show(t('gps_locating'), 'info', 4000);
    geo.getCurrentPosition(pos => {
      const c = { lat: pos.coords.latitude, lon: pos.coords.longitude, src: 'gps' };
      const acc = Math.round(pos.coords.accuracy || 0);
      this._applyPickedCoord(inputId, c);
      Toast.show(tf(acc > 60 ? 'gps_rough' : 'gps_ok', { m: acc }), acc > 60 ? 'info' : 'success', 7000);
    }, err => Toast.show(t(err && err.code === 1 ? 'gps_denied' : 'gps_failed'), 'error', 8000),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  },

  _applyPickedCoord(inputId, c){
    const input = document.getElementById(inputId);
    const typed = input ? String(input.value || '').trim() : '';
    const fill = (text) => {
      if(input) input.value = text;
      if(inputId === 'set-home') this.commitHomeLocation(c, text);
      else if(inputId === 'set-workplace') this.commitWorkplace(c, text);
      else if(inputId === 'jb-addr') this._jobAddrPendingCoord = c;
      else if(inputId === 'ob-addr') this._obCoord = c;
      else if(inputId === 'ob-work') this._obWorkCoord = c;
      else { this._addrPendingCoord = c; this.updateStudentLocationMapMarker(c); }
    };
    if(typed) return fill(typed);
    return Promise.resolve(this._reverseGeocode(c.lat, c.lon)).catch(() => null)
      .then(d => fill(d ? d.split(',').slice(0, 3).join(',').trim() : `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`));
  },

  // A short note beside a client or a job whose position is not the building:
  // on the street (approx), or Google's for now (expires). Both go away when
  // the person sets it themselves — "I'm here", the pin, or a pasted link.
  _locationNote(id){
    const c = state.coords && state.coords[id];
    if(!c) return '';
    if(c.approx) return `<span style="color:var(--orange);font-size:12px;font-weight:600" title="${esc(t('loc_fix_hint'))}">⚠ ${esc(t('loc_approx'))}</span>`;
    if(c.src === 'google') return `<span style="color:var(--text3);font-size:12px;font-weight:600" title="${esc(t('loc_fix_hint'))}">${ico('clock', 10)} ${esc(t('loc_temp'))}</span>`;
    return '';
  },

  // Google positions may be kept 30 days. Past 28 they are asked again by
  // place id; one that cannot be renewed by day 30 is deleted, and the
  // ordinary lookup (HERE) finds the street again when it is next needed.
  GOOGLE_RENEW_DAYS: 28,
  GOOGLE_KEEP_DAYS: 30,
  async refreshGoogleCoords(now){
    const t0 = now || Date.now(), day = 86400000;
    let changed = false;
    for(const [id, c] of Object.entries(state.coords || {})){
      if(!c || c.src !== 'google') continue;
      const age = t0 - (Number(c.at) || 0);
      if(age < this.GOOGLE_RENEW_DAYS * day) continue;
      const g = await Router.googlePlace(c.placeId);
      if(g && Scheduler.validCoord(g)){
        state.coords[id] = { lat: g.lat, lon: g.lon, src: 'google', placeId: g.placeId || c.placeId, at: t0 };
        changed = true;
      } else if(age >= this.GOOGLE_KEEP_DAYS * day){
        delete state.coords[id];
        changed = true;
      }
    }
    if(changed) Storage.saveCoords(state.coords);
    return changed;
  },

  // ---- MAP PICKER (drop a pin instead of typing an address/name) ----
  _mapPickerTarget: null,
  _mapPickerCoord: null,
  _mapPickerTimer: null,

  openMapPicker(targetId, at){
    this._mapPickerTarget = targetId;
    const input = document.getElementById(targetId);
    const overlay = document.getElementById('map-picker-overlay');
    document.getElementById('map-picker-title').textContent = t('form_pick_on_map');
    document.getElementById('map-picker-confirm-label').textContent = t('form_pick_confirm');
    document.getElementById('map-picker-address').textContent = t('search_searching');
    overlay.style.display = 'flex';

    const startC = at || state.coords['home'] || {lat:38.2466, lon:21.7346}; // Πάτρα fallback
    setTimeout(()=>{
      const el = document.getElementById('map-picker-map');
      if(!el) return;
      const onMove = (lat,lon)=>{
        this._mapPickerCoord = {lat,lon};
        clearTimeout(this._mapPickerTimer);
        const addrBox = document.getElementById('map-picker-address');
        if(addrBox) addrBox.textContent = t('search_searching');
        this._mapPickerTimer = setTimeout(()=>this.reverseGeocodePreview(lat,lon), 500);
      };
      this._googleMapUpdate(el,{
        center:startC,zoom:15,
        markers:[{lat:startC.lat,lon:startC.lon,draggable:true,
          onDrag:p=>onMove(p.lat(),p.lng()),title:''}],
        fitBounds:[startC]
      }).then(map=>{
        if(!map) return;
        onMove(startC.lat,startC.lon);
        map.addListener('click',e=>{
          const lat=e.latLng.lat(),lon=e.latLng.lng();
          this._googleMapUpdate(el,{center:{lat,lon},zoom:map.getZoom()||15,
            markers:[{lat,lon,draggable:true,onDrag:p=>onMove(p.lat(),p.lng()),title:''}],
            fitBounds:[{lat,lon}]}).then(()=>onMove(lat,lon));
        });
      });
    }, 30);
  },

  // Reverse-geocode with Google when configured; HERE/Nominatim remain only as
  // offline fallbacks for deployments that have not supplied a Google key.
  async _reverseGeocode(lat, lon){
    if(this._googleMapsApiKey()){
      try{
        const googleMaps = await this._ensureGoogleMapsReady();
        const res = await new googleMaps.Geocoder().geocode({location:{lat,lng:lon}});
        if(res.results?.length) return res.results[0].formatted_address || null;
      }catch(e){}
    }
    const hereKey = getHereKey();
    if(hereAvailable()){
      const url = hereKey
        ? `https://revgeocode.search.hereapi.com/v1/revgeocode?at=${lat},${lon}&lang=${Router._geoLang()}&apiKey=${hereKey}`
        : apiUrl('/here/revgeocode', { at: `${lat},${lon}`, lang: Router._geoLang() });
      if(!url) throw new Error('no reverse geocoder configured');
      const r = await Router._fetch(url);
      if(!r.ok) throw new Error(`HERE reverse ${r.status}`);
      const d = await r.json();
      const item = d.items && d.items[0];
      if(!item) return null;
      const a = item.address || {};
      return this._formatAddressOrdered(a.street, a.houseNumber, a.district, a.city, a.postalCode) || (a.label || item.title);
    }
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&addressdetails=1&zoom=18`;
    const r = await Router._fetch(url, {headers:{'Accept-Language':Router._geoLang(),'User-Agent':'RoutePal/1.0'}});
    const d = await r.json();
    if(!d) return null;
    const a = d.address || {};
    const street = a.road || a.pedestrian || a.footway || '';
    const area = a.suburb || a.neighbourhood || a.quarter || a.city_district || '';
    const city = a.city || a.town || a.village || a.municipality || '';
    return this._formatAddressOrdered(street, a.house_number, area, city, a.postcode) || d.display_name;
  },

  async reverseGeocodePreview(lat, lon){
    const addrBox = document.getElementById('map-picker-address');
    try{
      const display = await this._reverseGeocode(lat, lon);
      if(addrBox) addrBox.textContent = display ? display.split(',').slice(0,4).join(',') : t('search_no_results');
      this._mapPickerAddress = display;
    }catch(e){
      if(addrBox) addrBox.textContent = t('search_error');
    }
  },

  // Drops the reverse-geocoded short address directly into a text input (used by
  // the inline location map's drag/click pin) instead of a separate preview box.
  async reverseGeocodeIntoField(lat, lon, inputId){
    const input = document.getElementById(inputId);
    try{
      const display = await this._reverseGeocode(lat, lon);
      if(input && display) input.value = display.split(',').slice(0,3).join(',').trim();
    }catch(e){ /* keep whatever the user had typed */ }
  },

  closeMapPicker(){
    const overlay = document.getElementById('map-picker-overlay');
    if(overlay) overlay.style.display = 'none';
    const el = document.getElementById('map-picker-map');
    if(el && el.__google_markers) el.__google_markers.forEach(marker=>marker.setMap(null));
    el && (el.__google_markers=[]);
    this._mapPickerTarget = null;
    this._mapPickerCoord = null;
  },

  confirmMapPicker(){
    if(!this._mapPickerCoord){ this.closeMapPicker(); return; }
    const coord = { ...this._mapPickerCoord, src: 'pin' };
    const short = this._mapPickerAddress ? this._mapPickerAddress.split(',').slice(0,3).join(',').trim() : `${coord.lat.toFixed(5)}, ${coord.lon.toFixed(5)}`;
    const input = document.getElementById(this._mapPickerTarget);
    if(input) input.value = short;
    if(this._mapPickerTarget === 'ob-addr') this._obCoord = coord;
    else if(this._mapPickerTarget === 'ob-work') this._obWorkCoord = coord;
    else if(this._mapPickerTarget === 'set-home') this.commitHomeLocation(coord, short);
    else if(this._mapPickerTarget === 'set-workplace') this.commitWorkplace(coord, short);
    else if(this._mapPickerTarget === 'jb-addr') this._jobAddrPendingCoord = coord;
    else { this._addrPendingCoord = coord; this.updateStudentLocationMapMarker(coord); }
    Toast.show(t('toast_location_picked'), 'success');
    this.closeMapPicker();
  },

  onPairedChange(partnerId){
    // Just stores choice in the select; actual bidirectional save happens in saveStudent
  },

  renderAvExceptionsList(){
    const list = this._editingExceptions||[];
    if(list.length===0) return `<p style="font-size:15px;color:var(--text3);padding:4px 0">${t('form_avail_no_exceptions')}</p>`;
    return list.map((e,i)=>`
      <div class="blocked-slot">
        <div class="blocked-slot-info">
          <div class="blocked-slot-time">${e.start} – ${e.end}</div>
          <div class="blocked-slot-day">${DAYS_FULL[e.day]}</div>
        </div>
        <button class="btn-icon" type="button" data-click="App.removeAvException" data-args="${jsa(i)}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>`).join('');
  },

  addAvException(){
    const day = Number(document.getElementById('avex-day')?.value);
    const start = document.getElementById('avex-start')?.value;
    const end = document.getElementById('avex-end')?.value;
    if(!day || !start || !end || start>=end){ Toast.show(t('toast_avail_exception_invalid'),'error'); return; }
    this._editingExceptions = this._editingExceptions||[];
    this._editingExceptions.push({day, start, end});
    const box = document.getElementById('avail-exceptions-list');
    if(box) box.innerHTML = this.renderAvExceptionsList();
  },

  removeAvException(i){
    this._editingExceptions = (this._editingExceptions||[]).filter((_,idx)=>idx!==i);
    const box = document.getElementById('avail-exceptions-list');
    if(box) box.innerHTML = this.renderAvExceptionsList();
  },

  // Given exceptions [{day,start,end}], returns per-day {on,start,end} availability
  // by taking the working-hours window and keeping the largest free gap left after
  // removing the exception blocks (single-window schema, so only one gap can win).
  //
  // A day cut into several usable stretches keeps all of them, in av.windows.
  // It used to survive only as the largest one, and the rest were reported to
  // the user as time that would not be used. Nothing is dropped any more; the
  // second parameter remains only so an old caller cannot break, and is always
  // left empty.
  computeAvailabilityFromExceptions(exceptions, dropped, win){
    // A client's own window ("available 09:00-12:00", "after 17:00") is the
    // same as two blocked stretches on every day: before its start, after its end.
    if(win && (win.start || win.end)){
      const extra = [];
      for(const d of (state.settings.workDays||[1,2,3,4,5])){
        if(win.start) extra.push({ day: d, start: '00:00', end: win.start });
        if(win.end) extra.push({ day: d, start: win.end, end: '23:59' });
      }
      exceptions = (exceptions||[]).concat(extra);
    }
    const workDays = state.settings.workDays||[1,2,3,4,5];
    const dayHours = state.settings.dayHours||{};
    const availability = {};
    workDays.forEach(d=>{
      const dh = dayHours[d];
      // No working hours set for this day yet — nothing to build a window
      // from, so it stays off rather than inventing a default.
      if(!dh){ availability[d] = {on:false}; return; }
      const dayStart = Scheduler.toMin(dh.start), dayEnd = Scheduler.toMin(dh.end);
      const blocks = (exceptions||[]).filter(e=>Number(e.day)===d)
        .map(e=>[Scheduler.toMin(e.start), Scheduler.toMin(e.end)])
        .filter(([s,e])=>e>s)
        .sort((a,b)=>a[0]-b[0]);
      const merged = [];
      blocks.forEach(([s,e])=>{
        const cs=Math.max(s,dayStart), ce=Math.min(e,dayEnd);
        if(cs>=ce) return;
        if(merged.length && cs<=merged[merged.length-1][1]) merged[merged.length-1][1]=Math.max(merged[merged.length-1][1],ce);
        else merged.push([cs,ce]);
      });
      let cursor = dayStart;
      const gaps = [];
      merged.forEach(([s,e])=>{
        if(s>cursor) gaps.push([cursor,s]);
        cursor = Math.max(cursor,e);
      });
      if(cursor<dayEnd) gaps.push([cursor,dayEnd]);
      if(gaps.length===0){ availability[d] = {on:false}; return; }
      // Every free stretch is kept. start/end still name the largest one, so
      // any code not yet reading `windows` behaves exactly as it did.
      let best = gaps[0];
      gaps.forEach(g=>{ if((g[1]-g[0])>(best[1]-best[0])) best=g; });
      availability[d] = {
        on: true,
        start: Scheduler.minToTime(best[0]),
        end: Scheduler.minToTime(best[1]),
        windows: gaps.map(g=>[g[0], g[1]]),
      };
    });
    return availability;
  },

  // Student availability is DERIVED: computed once from their exceptions and
  // the working hours in force at the moment they were saved. Nothing ever
  // recomputed it when those hours later changed, so extending a day gained
  // nothing (everyone stayed pinned to the old window) and adding a working day
  // gained nothing at all — nobody had any availability recorded for it, so the
  // scheduler treated the whole new day as unusable.
  //
  // `days` limits the work to the days that actually changed, so every other
  // day keeps exactly the window it had. Students saved by an older build with
  // no exceptions list are left alone rather than guessed at.
  // A split shift — 09:00-13:00 and 17:00-21:00, say — is stored as the OUTER
  // hours plus an automatic break covering each gap. Blocked times are already
  // honoured by every phase and heavily tested, so a split day needs no new
  // scheduler logic at all.
  //
  // Auto breaks are tagged so that re-editing the hours replaces them without
  // touching breaks the user added by hand.
  // One "from — to" pair. A day can have several: a split shift is normal for
  // anyone who teaches mornings and evenings.
  _dayIntervalRowHtml(day, k, iv){
    return `<div class="dh-row" data-day="${day}" style="display:flex;align-items:center;gap:6px">
      <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 class="dh-start" data-day="${day}" value="${esc(iv.start||'')}" style="flex:1;min-width:0;padding-left:8px;padding-right:4px;font-size:15px">
      <span style="font-size:14px;color:var(--text3)">–</span>
      <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 class="dh-end" data-day="${day}" value="${esc(iv.end||'')}" style="flex:1;min-width:0;padding-left:8px;padding-right:4px;font-size:15px">
      ${k>0 ? `<button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:2px 7px"
        data-click="App.removeDayInterval" data-args="${jsa(day, k)}">✕</button>` : ''}
    </div>`;
  },

  addDayInterval(day){
    const box = document.getElementById('dh-rows-'+day);
    if(!box) return;
    const rows = box.querySelectorAll('.dh-row').length;
    box.insertAdjacentHTML('beforeend', this._dayIntervalRowHtml(day, rows, {start:'',end:''}));
  },

  removeDayInterval(day, k){
    const box = document.getElementById('dh-rows-'+day);
    if(!box) return;
    const rows = box.querySelectorAll('.dh-row');
    if(rows[k]) rows[k].remove();
  },

  // What the form currently shows for one day.
  readDayIntervals(day){
    const box = document.getElementById('dh-rows-'+day);
    if(!box) return [];
    return [...box.querySelectorAll('.dh-row')].map(r=>({
      start: r.querySelector('.dh-start')?.value || '',
      end:   r.querySelector('.dh-end')?.value || '',
    }));
  },

  setDayIntervals(day, intervals){
    const clean = (intervals||[])
      .filter(iv => iv && iv.start && iv.end && Scheduler.toMin(iv.end) > Scheduler.toMin(iv.start))
      .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    state.settings.blockedSlots = (state.settings.blockedSlots||[])
      .filter(b => !(b.day===day && b.auto==='hours'));
    if(!clean.length){ delete state.settings.dayHours[day]; return []; }

    // Overlapping or touching intervals are one interval.
    const merged = [clean[0]];
    for(const iv of clean.slice(1)){
      const last = merged[merged.length-1];
      if(Scheduler.toMin(iv.start) <= Scheduler.toMin(last.end)){
        if(Scheduler.toMin(iv.end) > Scheduler.toMin(last.end)) last.end = iv.end;
      } else merged.push({...iv});
    }
    state.settings.dayHours[day] = { start: merged[0].start, end: merged[merged.length-1].end };
    for(let i=1;i<merged.length;i++){
      state.settings.blockedSlots.push({
        day, start: merged[i-1].end, end: merged[i].start,
        reason: t('hours_gap_reason'), auto: 'hours',
      });
    }
    return merged;
  },

  // Read the split back out of the two places it lives.
  dayIntervals(day){
    const dh = state.settings.dayHours && state.settings.dayHours[day];
    if(!dh) return [];
    const gaps = (state.settings.blockedSlots||[])
      .filter(b => b.day===day && b.auto==='hours')
      .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const out = []; let cur = dh.start;
    for(const g of gaps){
      if(Scheduler.toMin(g.start) > Scheduler.toMin(cur)) out.push({start:cur, end:g.start});
      cur = g.end;
    }
    if(Scheduler.toMin(dh.end) > Scheduler.toMin(cur)) out.push({start:cur, end:dh.end});
    return out.length ? out : [{start:dh.start, end:dh.end}];
  },

  reapplyWorkingHours(days){
    if(!days || !days.length) return { students:0, days:[] };
    let changed = 0;
    for(const st of state.students){
      if(!Array.isArray(st.availabilityExceptions)) continue;
      const fresh = this.computeAvailabilityFromExceptions(st.availabilityExceptions, null, st.availWindow);
      let touched = false;
      for(const d of days){
        const before = JSON.stringify((st.availability && st.availability[d]) || null);
        const after  = JSON.stringify(fresh[d] || { on:false });
        if(before !== after){
          st.availability = st.availability || {};
          st.availability[d] = fresh[d] || { on:false };
          touched = true;
        }
      }
      if(touched) changed++;
    }
    if(changed) Storage.saveStudents(state.students);
    return { students: changed, days };
  },

  // Migration helper: students saved under the old "manual per-day" picker
  // (now removed in favor of exceptions-only) still have their real
  // constraints sitting in st.availability — this converts that into the
  // equivalent exception blocks so they show up correctly (and stay
  // correct) the first time such a student is opened after the change,
  // instead of silently looking "available every day" with zero exceptions.
  computeExceptionsFromAvailability(student){
    const workDays = state.settings.workDays||[1,2,3,4,5];
    const dayHours = state.settings.dayHours||{};
    const exceptions = [];
    workDays.forEach(d=>{
      const dh = dayHours[d];
      if(!dh) return; // no teacher hours for this day — nothing to derive an exception from
      const dayStart = Scheduler.toMin(dh.start), dayEnd = Scheduler.toMin(dh.end);
      const av = student.availability && student.availability[d];
      if(!av || !av.on){
        exceptions.push({day:d, start:dh.start, end:dh.end});
        return;
      }
      const avStart = Scheduler.toMin(av.start), avEnd = Scheduler.toMin(av.end);
      if(avStart>dayStart) exceptions.push({day:d, start:dh.start, end:av.start});
      if(avEnd<dayEnd) exceptions.push({day:d, start:av.end, end:dh.end});
    });
    return exceptions;
  },

  // "120, 90" -> [120, 90]. Null when empty, or when it is one length (or all
  // the same): then the ordinary length and weekly count apply.
  parseDurations(text){
    const vals = String(text || '').split(/[,;\s+]+/).map(x => Number(x)).filter(x => Number.isFinite(x) && x > 0);
    if(vals.length < 2) return null;
    const ok = vals.map(v => Math.round(Math.min(480, Math.max(15, v)) / 5) * 5);
    return new Set(ok).size > 1 ? ok.slice(0, 7) : null;
  },

  // A place picked for the workplace (suggestion, GPS or the map) is saved at
  // once, with its point, as the home address is; clients there follow it.
  commitWorkplace(coord, text){
    state.settings.workplaceAddress = String(text || '').trim();
    Storage.saveSettings(state.settings);
    state.coords.workplace = { ...coord };
    Storage.saveCoords(state.coords);
    this.syncWorkplace(false);
    Toast.show(t('workplace_saved'), 'success');
  },

  // Everyone marked "comes to my place" gets the workplace's address and
  // position. `moved`: the workplace itself changed, so look it up again.
  async syncWorkplace(moved){
    const addr = state.settings.workplaceAddress || '';
    const at = state.students.filter(x => x.atWorkplace);
    if(moved) delete state.coords.workplace;
    if(!addr){ for(const x of at) x.atWorkplace = false; Storage.saveStudents(state.students); return; }
    for(const x of at) x.address = addr;
    state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
    Storage.saveStudents(state.students);
    let c = state.coords.workplace;
    if(!c){ try{ c = await Router.geocode(addr); }catch(e){ c = null; } }
    if(!c) return;
    state.coords.workplace = c;
    for(const x of state.students.filter(y => y.atWorkplace)) state.coords[x.id] = { ...c };
    Storage.saveCoords(state.coords);
    state._scheduleStale = true;
  },

  // ── The example ─────────────────────────────────────────────────────────
  // Eight made-up clients in two neighbourhoods and a week laid out the way
  // people do it by hand — whoever asked first, back and forth across town.
  // One tap plans it, and the before/after card shows what the app is for.
  // Nobody real: the names are plainly examples and the positions are
  // offsets from the person's own home (or a default centre).
  DEMO_CLIENTS: [
    // name key, north(+)/south(-) km, east km, times a week
    ['demo_c1',  3.4,  0.6, 2], ['demo_c2',  3.9, -0.4, 1], ['demo_c3',  3.1,  1.2, 2], ['demo_c4',  4.2,  0.3, 1],
    ['demo_c5', -2.6,  0.8, 2], ['demo_c6', -3.1, -0.5, 1], ['demo_c7', -2.2,  1.5, 1], ['demo_c8', -3.4,  0.4, 2],
  ],
  // By hand: north and south mixed on every day.
  DEMO_WEEK: { 1: [0, 4, 2], 2: [5, 1, 7], 3: [2, 6, 0], 4: [4, 3], 5: [7] },
  startDemo(){
    if(state.students.length || (state.jobs || []).length){ Toast.show(t('demo_not_empty'), 'info', 5000); return; }
    const st0 = state.settings;
    st0.demo = true;
    st0.workDays = [1, 2, 3, 4, 5];
    st0.dayHours = Object.fromEntries(st0.workDays.map(d => [d, { start: '15:00', end: '21:00' }]));
    if(!st0.homeAddress) st0.homeAddress = t('demo_home');
    const home = state.coords.home || { lat: 38.2466, lon: 21.7346 };
    state.coords.home = home;
    const availability = this.computeAvailabilityFromExceptions([]);
    const kmLat = 1 / 111.32, kmLon = 1 / (111.32 * Math.cos(home.lat * Math.PI / 180));
    state.students = this.DEMO_CLIENTS.map(([key, north, east, n], i) => {
      const id = 'demo' + (i + 1);
      state.coords[id] = { lat: home.lat + north * kmLat, lon: home.lon + east * kmLon };
      return { id, name: t(key), address: t('demo_street') + ' ' + (i + 1) + ', ' + t(north > 0 ? 'demo_area_n' : 'demo_area_s'), phone: '', subject: '',
        lessonDuration: 60, lessonsPerWeek: n, hoursPerWeek: n, type: 'solo', group: '', pairedWith: null, notes: '',
        mergeMode: 'off', forceMerge: false, availability: JSON.parse(JSON.stringify(availability)),
        availabilityMode: 'exceptions', availabilityExceptions: [], color: i % 10 };
    });
    const week = {};
    for(const d of st0.workDays){
      const slots = (this.DEMO_WEEK[d] || []).map(i => Scheduler._lessonSlot(state.students[i], 60));
      week[d] = Scheduler.relayoutDay(slots, d, state.students, st0) || [];
    }
    state.schedule = week; state._ownWeek = true; state._scheduleStale = false;
    state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
    Storage.saveSettings(st0); Storage.saveStudents(state.students); Storage.saveCoords(state.coords); Storage.saveSchedule(state.schedule);
    state.scheduleDay = 1; state.weekOpen = null;
    // The hand-made week's own numbers, for the slides until the plan is done.
    this._deckHand = Scheduler.measureWeek(state.schedule, st0); this._deckSince = Date.now();
    this.nav('schedule');
    Toast.show(t('demo_started'), 'info', 6000);
    try{ this.deckOpen(0); }catch(e){ console.warn('slides', e); }
    // Plan it straight away: the point is the difference.
    setTimeout(() => { if(state.settings.demo && !state._schedulingInProgress) this.runAndNotify(); }, 1800);
  },
  // Out of the example: everything it put in goes, the person's own settings stay.
  endDemo(){
    const ids = new Set(state.students.filter(x => /^demo\d+$/.test(x.id)).map(x => x.id));
    state.students = state.students.filter(x => !ids.has(x.id));
    for(const id of ids) delete state.coords[id];
    for(const d of Object.keys(state.schedule || {})) state.schedule[d] = (state.schedule[d] || []).filter(sl => !ids.has(sl.studentId));
    if(!state.students.length) state.schedule = {};
    // The example can only start on an empty app, so every job and obligation
    // present now was made during it: none of them is the person's.
    for(const j of state.jobs || []) delete state.coords[j.id];
    state.jobs = []; state.dayPlan = null; Storage.saveJobs(state.jobs);
    if(state.settings.homeAddress === t('demo_home')){ state.settings.homeAddress = ''; delete state.coords.home; }
    state.settings.demo = false;
    state.savings = { week: null, days: {} }; Storage.saveSavings(state.savings);
    state.schedulerResult = null; state.scheduleAttempts = []; state._scheduleStale = false; state._ownWeek = false;
    Storage.saveSettings(state.settings); Storage.saveStudents(state.students); Storage.saveCoords(state.coords); Storage.saveSchedule(state.schedule);
    this.nav('home');
    Toast.show(t('demo_ended'), 'success', 5000);
  },

  // ── The example's slides ────────────────────────────────────────────────
  // Opened with the example, over it: eight slides, moved by the person
  // (Next / Back, or a swipe), never by a timer. Underneath, the example week
  // is being planned; the slide with this example's numbers fills in when that
  // is done (recordSavings calls _deckNumbers). It only shows things: closing
  // it changes nothing.
  DECK_N: 8,
  deckOpen(at){
    document.getElementById('dk-root')?.remove();
    const root = document.createElement('div');
    root.id = 'dk-root'; root.className = 'dk';
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true');
    root.innerHTML = this._deckHtml();
    document.body.appendChild(root);
    let x0 = null, y0 = 0;
    root.addEventListener('touchstart', (e) => { const p = e.touches && e.touches[0]; x0 = p ? p.clientX : null; y0 = p ? p.clientY : 0; }, { passive: true });
    root.addEventListener('touchend', (e) => {
      const p = e.changedTouches && e.changedTouches[0];
      if(x0 == null || !p) return;
      const dx = p.clientX - x0, dy = p.clientY - y0; x0 = null;
      if(Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) this.deckMove(dx < 0 ? 1 : -1);
    }, { passive: true });
    this._deckOff();
    this._deckKey = (e) => { if(e.key === 'ArrowRight') this.deckMove(1); else if(e.key === 'ArrowLeft') this.deckMove(-1); else if(e.key === 'Escape') this.deckClose(); };
    this._deckFit = () => this._deckScale();
    document.addEventListener('keydown', this._deckKey);
    window.addEventListener('resize', this._deckFit);
    this._deckAt = -1;
    this._deckScale();
    this.deckGo(at || 0);                     // fits the words of the slide it shows; the others when they come (all at once cost ~0.1 s on a slow phone)
  },
  _deckOff(){
    if(this._deckKey) document.removeEventListener('keydown', this._deckKey);
    if(this._deckFit) window.removeEventListener('resize', this._deckFit);
    this._deckKey = this._deckFit = null;
  },
  deckClose(){
    this._deckOff();
    document.getElementById('dk-root')?.remove();
    this._deckAt = -1;
    try{ this.nav('schedule'); }catch(e){}
  },
  deckMove(d){
    const i = (this._deckAt < 0 ? 0 : this._deckAt) + d;
    if(i >= this.DECK_N) return this.deckClose();
    this.deckGo(Math.max(0, i));
  },
  deckGo(i){
    const root = document.getElementById('dk-root');
    if(!root || i === this._deckAt) return;
    this._deckAt = i;
    // "show" fades a slide in or out; "run" starts its motion. A slide that is
    // left keeps "run" until it has faded, so nothing jumps while it goes.
    root.querySelectorAll('.dk-slide').forEach((s, k) => {
      s.setAttribute('aria-hidden', k === i ? 'false' : 'true');
      if(k === i){ clearTimeout(s._dkT); s.classList.add('run', 'show'); }
      else if(s.classList.contains('show')){ s.classList.remove('show'); s._dkT = setTimeout(() => s.classList.remove('run'), 350); }
    });
    root.querySelectorAll('.dk-seg').forEach((s, k) => s.classList.toggle('on', k <= i));
    const back = root.querySelector('.dk-back'), next = root.querySelector('.dk-next');
    if(back) back.classList.toggle('hide', i === 0);
    if(next) next.textContent = t(i === this.DECK_N - 1 ? 'dk_go' : 'tour_next');
    if(i === 4) this._deckNumbers();
    this._deckFitText(root.querySelectorAll('.dk-slide')[i]);
  },
  // The stage is drawn at 390 × 640 and scaled to the room between the top
  // and bottom bars, so a small phone sees the same slide, smaller.
  _deckScale(){
    const root = document.getElementById('dk-root');
    if(!root || !root.querySelector) return;
    const vw = window.innerWidth || 390, vh = window.innerHeight || 844;
    const top = root.querySelector('.dk-top'), bot = root.querySelector('.dk-bot');
    const a = top ? top.getBoundingClientRect().bottom || 56 : 56;
    const b = bot ? bot.getBoundingClientRect().top || vh - 96 : vh - 96;
    const room = Math.max(240, b - a);
    const k = Math.min(vw / 390, room / 640, 1.3);
    root.style.setProperty('--k', k.toFixed(4));
    root.style.setProperty('--y', (a + (room - 640 * k) / 2).toFixed(1) + 'px');
  },
  // A long word (German, a profession) is made smaller until it fits its line.
  _deckFitText(slide){
    if(!slide || !slide.querySelectorAll) return;
    if(typeof getComputedStyle !== 'function') return;
    slide.querySelectorAll('.dk-fit').forEach(el => {
      el.style.fontSize = '';
      let px = parseFloat(getComputedStyle(el).fontSize) || 40, n = 0;
      // One step in proportion first, then small ones: each check lays the page out again.
      if(el.scrollWidth > el.clientWidth + 1){ px *= Math.max(0.5, el.clientWidth / el.scrollWidth); el.style.fontSize = px.toFixed(1) + 'px'; }
      while(el.scrollWidth > el.clientWidth + 1 && n++ < 8){ px *= 0.95; el.style.fontSize = px.toFixed(1) + 'px'; }
    });
  },
  // This example's own numbers: by hand, then planned. Until the plan is
  // done the second line says it is being planned.
  _deckNumbers(){
    const box = document.getElementById('dk-num');
    if(!box) return;
    let rec = state.savings && state.savings.week;
    // Only a plan made since the example opened counts as its "after".
    if(rec && this._deckSince && !(Date.parse(rec.at) >= this._deckSince - 1000)) rec = null;
    const done = !!(rec && rec.before && rec.after), sv = done ? this.savingsOf(rec) : null;
    const hand = done ? rec.before : (this._deckHand || null);
    const km = (x) => Math.round(x) + ' km';
    // Driving time, and the waiting too when there is any to speak of.
    const hm = (m) => { m = Math.max(0, Math.round(m || 0)); return m >= 60 ? tf('dk_hm', { h: Math.floor(m / 60), m: String(m % 60).padStart(2, '0') }) : m + '′'; };
    const idle = done && (rec.before.idle > 0 || rec.after.idle > 0);
    const wait = (x) => tf('dk_n_drive', { t: hm(x.drive) }) + (idle ? ', ' + tf('dk_n_wait', { min: Math.round(x.idle || 0) }) : '');
    const w = done && hand.km > 0 ? Math.max(6, Math.min(100, rec.after.km / hand.km * 100)) : 100;
    box.innerHTML = `
      <div class="dk-row"><div class="dk-rl"><span>${esc(t('dk_hand'))}</span><b>${hand ? km(hand.km) : ''}</b></div>
        <div class="dk-bar"><i class="r" style="width:100%"></i></div><small>${hand ? esc(wait(hand)) : ''}</small></div>
      <div class="dk-row"><div class="dk-rl"><span>${esc(t('dk_rp'))}</span><b>${done ? km(rec.after.km) : ''}</b></div>
        <div class="dk-bar"><i class="g${done ? '' : ' run'}" style="width:100%" data-w="${w.toFixed(1)}"></i></div>
        <small>${done ? esc(wait(rec.after)) : `<span class="dk-spin"></span>${esc(t('dk_n_calc'))}`}</small></div>
      ${sv && sv.same && sv.pct >= 1 ? `<div class="dk-pct">−${Math.round(sv.pct)}%</div><div class="dk-pl">${esc(t('dk_n_less'))}</div>` : ''}`;
    // The green bar shrinks from the length of the red one to its own.
    const bar = box.querySelector && box.querySelector('i.g');
    if(done && bar) requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.width = bar.dataset.w + '%'; }));
  },
  _deckHtml(){
    const name = (k) => String(t(k)).replace(/\s*\(.*\)\s*$/, '');
    const loc = curLang() === 'el' ? 'el-GR' : curLang();
    let today = ''; try{ today = new Date().toLocaleDateString(loc, { weekday: 'long', day: 'numeric', month: 'long' }); }catch(e){}
    const clients = this.DEMO_CLIENTS.length, visits = this.DEMO_CLIENTS.reduce((a, x) => a + x[3], 0);
    const notes = [['demo_c1', 'dk_m1', '#f9a8d4', '#831843'], ['demo_c2', 'dk_m2', '#93c5fd', '#1e3a8a'], ['demo_c3', 'dk_m3', '#fde68a', '#78350f'], ['demo_c6', 'dk_m4', '#a7f3d0', '#064e3b']]
      .map(([n, m, bg, fg], i) => `<div class="dk-note" style="animation-delay:${(.15 + i * .35).toFixed(2)}s"><div class="dk-av" style="background:${bg};color:${fg}">${esc(name(n).charAt(0))}</div><div><b>${esc(name(n))}</b><p>${esc(t(m))}</p></div><small>${esc(t('dk_now'))}</small></div>`).join('');
    const P = [[120, 70], [210, 118], [290, 58], [318, 140], [226, 176]];
    const pins = `<g class="dk-pin" style="animation-delay:.05s"><rect x="49" y="139" width="22" height="22" rx="5" fill="#fbbf24"/><path d="M54 152 L60 146 L66 152 V157 H54Z" fill="#04261c"/></g>` +
      P.map(([x, y], i) => `<g class="dk-pin" style="animation-delay:${(.12 + i * .08).toFixed(2)}s"><circle cx="${x}" cy="${y - 12}" r="12" fill="#fff"/><text x="${x}" y="${y - 7.5}">${i + 1}</text></g>`).join('');
    const loop = 'M60 150 C 80 100, 100 78, 120 70 S 180 112, 210 118 S 262 54, 290 58 S 330 112, 318 140 S 262 184, 226 176 S 100 178, 60 150';
    const tick = '<i><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#04261c" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg></i>';
    const feats = ['dk_f1', 'dk_f2', 'dk_f3', 'dk_f4', 'dk_f5'].map(k => t(k)).concat('Ελληνικά, English, Français, Deutsch')
      .map((x, i) => `<div class="dk-fi" style="animation-delay:${(.3 + i * .18).toFixed(2)}s">${tick}<span>${esc(x)}</span></div>`).join('');
    const profs = ['dk_p1', 'dk_p2', 'dk_p3', 'dk_p4', 'dk_p5', 'dk_p1'].map(k => `<div class="dk-fit">${esc(t(k))}</div>`).join('');
    const logo = (s) => `<div class="dk-icon" style="width:${s}px;height:${s}px;border-radius:${Math.round(s / 4)}px"><svg width="${Math.round(s * .63)}" height="${Math.round(s * .63)}" viewBox="0 0 100 100" aria-hidden="true"><path d="M18 66 C 30 30, 42 28, 52 52 S 72 70, 82 30" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round"/><circle cx="18" cy="66" r="9" fill="#fff"/><circle cx="82" cy="30" r="9" fill="#fff"/></svg></div>`;
    const slide = (bg, inner, label) => `<section class="dk-slide" aria-hidden="true" aria-label="${esc(label)}"><div class="dk-bg ${bg}"></div><div class="dk-stage">${inner}</div></section>`;
    return [
      slide('lock', `<div class="dk-date">${esc(today)}</div><div class="dk-time">07:30</div><div class="dk-notes">${notes}</div>
        <div class="dk-cap"><h2>${esc(t('dk_0_t'))}</h2><p>${esc(t('dk_0_b'))}</p></div>`, t('dk_0_t')),
      slide('map', `<div class="dk-chip r">${esc(t('dk_hand'))}</div><div class="dk-chip g">${esc(t('dk_rp'))}</div>
        <div class="dk-mapbox"><svg viewBox="0 0 380 230" aria-hidden="true"><path class="dk-messy" d="M60 150 L290 58 L120 70 L318 140 L210 118 L226 176 L60 150"/><path class="dk-clean" d="${loop}"/>${pins}</svg><div class="dk-car" style="offset-path:path('${loop}')"></div></div>
        <div class="dk-mt m1"><h2>${esc(t('dk_messy'))}</h2><p>${esc(t('dk_messy_b'))}</p></div>
        <div class="dk-mt m2"><h2>${esc(t('dk_clean'))}</h2><p>${esc(t('dk_clean_b'))}</p></div>`, t('dk_hand') + ', ' + t('dk_rp')),
      slide('logo', `<div class="dk-center">${logo(150)}<div class="dk-word">Route<span>Pal</span></div><div class="dk-tag">${esc(t('ob_hero_title'))}</div><div class="dk-tsub">${esc(t('ob_hero_sub'))}</div></div>`, 'RoutePal'),
      slide('kin', `<div class="dk-k"><div class="dk-fit">${esc(t('dk_k1'))}</div><div class="dk-fit" style="animation-delay:.55s">${esc(t('dk_k2'))}</div><div class="dk-fit big" style="animation-delay:1.05s">${esc(t('dk_k3'))}</div></div>`, t('dk_k1')),
      slide('night', `<div class="dk-nt">${esc(t('dk_n_t'))}</div><div class="dk-ns">${esc(tf('dk_n_sub', { clients, visits }))}</div><div id="dk-num" aria-live="polite"></div><div class="dk-note2">${esc(t('dk_n_note'))}</div>`, t('dk_n_t')),
      slide('night', `<h3 class="dk-fh">${esc(t('dk_f_t1'))}<br><span>${esc(t('dk_f_t2'))}</span></h3><div class="dk-fl">${feats}</div>`, t('dk_f_t1')),
      slide('prof', `<div class="dk-pf"><div class="dk-for">${esc(t('dk_p_for'))}</div><div class="dk-win"><div class="dk-roll">${profs}</div></div><p>${esc(t('dk_p_b'))}</p></div>`, t('dk_p_for')),
      slide('logo', `<div class="dk-center">${logo(104)}<h1 class="dk-end">${esc(t('dk_end'))}</h1><p class="dk-endb">${esc(t('dk_end_b'))}</p><div class="dk-langs">Ελληνικά, English, Français, Deutsch</div></div>`, t('dk_end')),
    ].join('') + `
      <div class="dk-top"><div class="dk-segs">${Array.from({ length: this.DECK_N }, () => '<i class="dk-seg"></i>').join('')}</div>
        <button class="dk-skip" data-click="App.deckClose">${esc(t('tour_skip'))}</button></div>
      <div class="dk-bot"><button class="dk-back" data-click="App.deckMove" data-args="${jsa(-1)}">${esc(t('tour_back'))}</button>
        <button class="dk-next" data-click="App.deckMove" data-args="${jsa(1)}">${esc(t('tour_next'))}</button></div>`;
  },

  // Several clients at once, one per line: "name, address, times a week".
  parseClientLines(text){
    const out = [];
    for(const raw of String(text || '').split(/\r?\n/)){
      const parts = raw.split(/[,;\t]/).map(x => x.trim()).filter(Boolean);
      if(!parts.length) continue;
      let freq = 1;
      const m = parts.length > 1 && parts[parts.length - 1].match(/^(\d)\s*(x|φορ\S*|times?|fois|mal)?\.?$/i);
      if(m){ freq = Math.min(5, Math.max(1, Number(m[1]))); parts.pop(); }
      out.push({ name: parts[0], address: parts.slice(1).join(', '), freq });
    }
    return out;
  },
  openPasteClients(){
    const ov = document.createElement('div');
    ov.id = 'paste-overlay';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-labelledby', 'paste-title');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9998;display:flex;align-items:flex-end;justify-content:center';
    ov.innerHTML = `<div style="background:var(--bg2);width:100%;max-width:520px;border-radius:18px 18px 0 0;padding:20px 16px calc(20px + env(safe-area-inset-bottom))">
      <div id="paste-title" style="font-weight:700;font-size:17.5px;margin-bottom:6px">${esc(t('paste_title'))}</div>
      <div class="settings-sub" style="margin-bottom:10px">${esc(t('paste_hint'))}</div>
      <textarea id="paste-text" rows="7" aria-label="${esc(t('paste_title'))}" placeholder="${esc(t('paste_ph'))}" style="width:100%"></textarea>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn btn-secondary" style="flex:1" data-click="UI.remove" data-args="${jsa('paste-overlay')}">${esc(t('btn_cancel'))}</button>
        <button class="btn btn-primary" style="flex:2" data-click="App.importClientsFrom" data-args="${jsa('paste-text')}">${esc(t('paste_add'))}</button>
      </div></div>`;
    ov.addEventListener('click', (e) => { if(e.target === ov) ov.remove(); });
    document.body.appendChild(ov);
    setTimeout(() => { const x = document.getElementById('paste-text'); if(x) x.focus(); }, 50);
  },
  importClientsFrom(id){ const el = document.getElementById(id); this.importClients(el ? el.value : ''); },
  importClients(text){
    const rows = this.parseClientLines(text);
    const work = state.settings.workplaceAddress || '';
    const availability = this.computeAvailabilityFromExceptions([]);
    let added = 0, skipped = 0, overPlan = false;
    for(const r of rows){
      const atWork = !r.address && !!work;
      if(!r.name || (!r.address && !atWork)){ skipped++; continue; }
      if(!Plans.canAddClient()){ overPlan = true; skipped++; continue; }
      const st = { id: 's' + Date.now() + '_' + added, name: r.name, address: atWork ? work : r.address, phone: '',
        subject: '', lessonDuration: state.settings.defaultLessonDuration || 60,
        lessonsPerWeek: r.freq, hoursPerWeek: r.freq, type: 'solo', group: '', pairedWith: null, notes: '',
        mergeMode: 'off', forceMerge: false, availability: JSON.parse(JSON.stringify(availability)),
        availabilityMode: 'exceptions', availabilityExceptions: [], atWorkplace: atWork, color: state.students.length % 10 };
      state.students.push(st); added++;
      if(atWork && state.coords.workplace) state.coords[st.id] = { ...state.coords.workplace };
      else if(!atWork) Router.geocode(st.address).then(c => { if(c && state.students.includes(st)){ state.coords[st.id] = c; Storage.saveCoords(state.coords); } }).catch(() => {});
    }
    if(!added){ Toast.show(t(skipped ? 'paste_skipped' : 'paste_none').replace('{n}', skipped), 'error', 5000); return; }
    state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
    Storage.saveStudents(state.students); Storage.saveCoords(state.coords);
    state._scheduleStale = true;
    document.getElementById('paste-overlay')?.remove();
    Toast.show(tf('paste_done', { n: added }) + (skipped ? ' · ' + tf('paste_skipped', { n: skipped }) : ''), 'success', 5000);
    this.renderStudents(); this.renderHome();
    if(overPlan) Plans.show('client');
  },

  openCalendarImport(){
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.ics,.zip,text/calendar,application/zip'; inp.multiple = true;
    inp.onchange = async () => {
      const files = Array.from(inp.files || []); if(!files.length) return;
      // Google's export is a .zip of .ics files, one per calendar: all are read.
      const texts = [];
      for(const f of files){
        try{
          if(/\.zip$/i.test(f.name) || f.type === 'application/zip') texts.push(await CalendarImport.unzipIcs(await f.arrayBuffer()));
          else texts.push(await f.text());
        }catch(e){ console.warn('calendar file not read', f.name, e); }
      }
      this.importCalendarText(texts.join('\n'));
    };
    inp.click();
  },
  // The clients of one calendar week, and — if the week here is empty — that
  // week as the current schedule, so the first plan is measured against what
  // the person really drives today.
  importCalendarText(text, today){
    let evs;
    try{ evs = CalendarImport.events(text); }catch(e){ evs = []; }
    const wk = CalendarImport.pickWeek(evs, today);
    const groups = CalendarImport.toClients(wk.occ);
    if(!groups.length){ Toast.show(t('cal_import_none'), 'error', 6000); return { added: 0 }; }
    const known = new Map(state.students.map(st => [normalizeSearchText(st.name).replace(/\s+/g, ' ').trim(), st]));
    const work = state.settings.workplaceAddress || '';
    const availability = this.computeAvailabilityFromExceptions([]);
    let added = 0, skipped = 0;
    const week = {};
    const ownWeek = !Scheduler.countTotal(state.schedule || {});
    for(const g of groups){
      const key = normalizeSearchText(g.name).replace(/\s+/g, ' ').trim();
      let st = known.get(key);
      if(!st){
        const atWork = !g.address && !!work;
        if(!g.address && !atWork){ skipped++; continue; }
        if(!Plans.canAddClient()){ skipped++; continue; }
        const lens = g.slots.map(x => x.len);
        const same = lens.every(x => x === lens[0]);
        st = { id: 's' + Date.now() + '_' + added, name: g.name, address: atWork ? work : g.address, phone: g.phone || '',
          subject: '', lessonDuration: Math.max(...lens), lessonsPerWeek: lens.length, hoursPerWeek: lens.length,
          ...(same ? {} : { durations: lens.slice().sort((a, b) => b - a) }),
          type: 'solo', group: '', pairedWith: null, notes: '', mergeMode: 'off', forceMerge: false,
          availability: JSON.parse(JSON.stringify(availability)), availabilityMode: 'exceptions', availabilityExceptions: [],
          atWorkplace: atWork, color: state.students.length % 10 };
        state.students.push(st); known.set(key, st); added++;
        if(atWork && state.coords.workplace) state.coords[st.id] = { ...state.coords.workplace };
        else if(!atWork) Router.geocode(st.address).then(c => { if(c && state.students.includes(st)){ state.coords[st.id] = c; Storage.saveCoords(state.coords); } }).catch(() => {});
      }
      if(g.phone && !st.phone) st.phone = g.phone;
      for(const x of g.slots){
        (week[x.day] = week[x.day] || []).push({ ...Scheduler._lessonSlot(st, x.len), start: Scheduler.minToTime(x.start), end: Scheduler.minToTime(x.end) });
      }
    }
    // The week as it stands becomes the schedule only when there was none:
    // it is what the person drives today, the "before" of the first plan.
    if(ownWeek && Object.keys(week).length){
      for(const d of Object.keys(week)) week[d].sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start));
      for(const d of Object.keys(week)) if(!(state.settings.workDays || []).includes(Number(d))){
        state.settings.workDays = [...(state.settings.workDays || []), Number(d)].sort((a, b) => a - b);
        const sl = week[d]; state.settings.dayHours = { ...(state.settings.dayHours || {}),
          [d]: { start: sl[0].start, end: sl[sl.length - 1].end } };
      }
      state.schedule = week; state._ownWeek = true;
      Storage.saveSchedule(state.schedule); Storage.saveSettings(state.settings);
    }
    state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
    Storage.saveStudents(state.students); Storage.saveCoords(state.coords);
    state._scheduleStale = true;
    Toast.show(tf('cal_import_done', { n: added, k: wk.occ.length }) + (skipped ? ' · ' + tf('cal_import_skipped', { n: skipped }) : ''), 'success', 8000);
    if(state.currentScreen === 'students') this.renderStudents(); else if(state.currentScreen === 'home') this.renderHome();
    return { added, skipped, ownWeek: ownWeek && Object.keys(week).length > 0 };
  },

  // A sentence about a client — a change to one on the list, or a new one —
  // is never applied as heard. What was understood is shown first, in words,
  // with "Correct", "Fix" (the form, filled in) and "Cancel".
  // A draft (from the rules or from AI) to the right card: an update when it
  // names someone on the list, a new client otherwise.
  proposeDraft(draft){
    const toks = ClientCommand._words(draft.name).norm;
    const who = draft.explicit ? null : ClientCommand.findClient(toks, state.students || []);
    if(who && who.ambiguous){ Toast.show(tf('cmd_ambiguous', { names: who.ambiguous.map(x => x.name).join(', ') }), 'error', 6000); return; }
    if(who && who.len === toks.length){ draft.name = who.st.name; this.proposeClient(draft, who.st); return; }
    this.proposeClient(draft, null);
  },

  // With AI on, a sentence that looks like it is about a client is read by
  // AI first; if that fails (offline, no answer) the rules read it as before.
  // Returns true if it was handled as a client.
  async clientCommandSmart(text){
    if(AiAssist.available() && AiAssist.looksLikeClient(text)){
      if(AiAssist.on()){
        Toast.show(t('ai_reading'), 'info', 2500);
        const d = await AiAssist.draft(text);
        if(d){ this.proposeDraft(d); return true; }
      }
    }
    const handled = this.clientCommand(text);
    if(!handled && AiAssist.available() && AiAssist.looksLikeClient(text)) AiAssist.maybeAsk();
    return handled;
  },

  clientCommand(text){
    const raw = String(text || '').trim();
    if(!raw) return false;
    const N = (x) => ClientCommand._words(x).norm;
    const explicitNew = ClientCommand.NEW_WORDS.some(p => p.every((w, k) => N(raw)[k] === w));
    // Read the whole sentence once, as if it named a client: name, address,
    // length, times a week, flexible hours, subject, the times they cannot.
    let draft = null;
    try{ draft = ClientCommand.parseNew(explicitNew ? raw : 'νέος πελάτης ' + raw, getSubjects()); }catch(e){ draft = null; }
    if(!draft) return false;
    const facts = [draft.address, draft.minutes, draft.perWeek, draft.cannot.length, draft.subject, draft.flex].filter(Boolean).length;
    if(!explicitNew){
      // Someone already on the list, named by their name (or first name when
      // only one client has it) and nothing more: one fact is enough —
      // "Γιώργος 3 ώρες", "Γιώργος δεν μπορεί Τετάρτη 5 με 7".
      const toks = N(draft.name);
      const who = ClientCommand.findClient(toks, state.students || []);
      if(who && who.ambiguous){ Toast.show(tf('cmd_ambiguous', { names: who.ambiguous.map(x => x.name).join(', ') }), 'error', 6000); return true; }
      if(who && who.len === toks.length){
        if(!facts) return false;
        draft.name = who.st.name;
        this.proposeClient(draft, who.st);
        return true;
      }
      // A new client without saying so: the stricter reading (two facts, a
      // capitalised name, no errand words) decides.
      let strict = null;
      try{ strict = ClientCommand.parseNew(raw, getSubjects()); }catch(e){ strict = null; }
      if(!strict) return false;
      this.proposeClient(strict, null);
      return true;
    }
    this.proposeClient(draft, null);
    return true;
  },

  // Dictation into the new-client form: what is said fills the form in, and
  // the person checks it and saves as usual. Without speech recognition in
  // the browser, the keyboard's own microphone does the same into the name.
  formVoice(){
    if(!this._formRec && !Plans.need('voice')) return;
    if(!this._formRec && this._cloudVoiceAsk(() => this.formVoice())) return;
    if(!this._formRec && !this._recPath() && (window.SpeechRecognition || window.webkitSpeechRecognition)){ let seen = false; try{ seen = localStorage.getItem('rp_voice_intro') === '1'; }catch(e){} if(!seen) return this._voiceIntro(() => this.formVoice()); }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const mic = document.getElementById('st-mic'), heard = document.getElementById('st-heard');
    if(this._formRec){ this._formRec.stop(); return; }
    if(!SR && !this._recPath()){ Toast.show(t('fab_voice_none'), 'info', 5000); document.getElementById('st-name')?.focus(); return; }
    this._formRec = this._listen({
      onStatus: (msg) => { const h = document.getElementById('st-heard'); if(h) h.textContent = msg; },
      onText: (said) => { if(heard) heard.textContent = '«' + said + '»'; },
      onDone: (said) => { this._formRec = null; document.getElementById('st-mic')?.classList.remove('on'); if(said) this.fillFormFromSentenceSmart(said); },
    });
    if(this._formRec) mic?.classList.add('on');
  },
  // A sentence into the open new-client form. Returns true if it understood it.
  async fillFormFromSentenceSmart(text){
    if(AiAssist.available() && AiAssist.on()){
      const heard = document.getElementById('st-heard'); if(heard) heard.textContent = '«' + text + '» · ' + t('ai_reading');
      const d = await AiAssist.draft(text);
      if(d) return this._fillFormWith(d, text);
    }
    const ok = this.fillFormFromSentence(text);
    if(AiAssist.available()) AiAssist.maybeAsk();
    return ok;
  },
  _fillFormWith(d, text){
    this._heardDraft = d;
    const st = this.clientFromDraft(d, null);
    if(!d.address && !st.atWorkplace) st.address = '';
    document.getElementById('drawer-student-body').innerHTML = this.buildStudentForm(st, text); this._formDirty = true;
    this.initStudentFormEvents(null);
    state.editingStudentId = null;
    Toast.show(t('form_voice_filled'), 'success', 5000);
    return true;
  },
  fillFormFromSentence(text){
    let d = null;
    try{ d = ClientCommand.parseNew('νέος πελάτης ' + text, getSubjects()); }catch(e){ d = null; }
    if(!d){ Toast.show(t('form_voice_none'), 'error', 6000); return false; }
    this._heardDraft = d;
    const st = this.clientFromDraft(d, null);
    if(!d.address && !st.atWorkplace) st.address = '';
    document.getElementById('drawer-student-body').innerHTML = this.buildStudentForm(st, text); this._formDirty = true;
    this.initStudentFormEvents(null);
    state.editingStudentId = null;
    Toast.show(t('form_voice_filled'), 'success', 5000);
    return true;
  },

  // The client a draft describes: a new one, or `base` with the draft's changes.
  clientFromDraft(draft, base){
    const st = base ? JSON.parse(JSON.stringify(base)) : {
      id: 's' + Date.now(), name: draft.name, address: '', phone: '', subject: '',
      lessonDuration: state.settings.defaultLessonDuration || 60, lessonsPerWeek: 1, hoursPerWeek: 1,
      type: 'solo', group: '', pairedWith: null, notes: '', mergeMode: 'off', forceMerge: false,
      availabilityMode: 'exceptions', availabilityExceptions: [], atWorkplace: false, color: state.students.length % 10 };
    if(draft.address){ st.address = draft.address; st.atWorkplace = false; }
    else if(!base && state.settings.workplaceAddress){ st.address = state.settings.workplaceAddress; st.atWorkplace = true; }
    if(draft.subject) st.subject = draft.subject;
    if(draft.phone) st.phone = draft.phone;
    if(draft.perWeek){ st.lessonsPerWeek = st.hoursPerWeek = draft.perWeek; }
    if(draft.minutes){
      delete st.durations;
      if(draft.flex){
        st.flexMinutes = draft.minutes; st.minBlock = Math.min(60, draft.minutes); st.maxBlock = draft.minutes;
        Scheduler.flexStart(st);
      } else { delete st.flexMinutes; st.lessonDuration = draft.minutes; }
    }
    const ex = (st.availabilityMode === 'exceptions' ? (st.availabilityExceptions || []) : this.computeExceptionsFromAvailability(st)).map(e => ({ ...e }));
    for(const c of (draft.cannot || [])) for(const d of c.days){
      const dh = (state.settings.dayHours || {})[d];
      ex.push({ day: d, start: c.start != null ? Scheduler.minToTime(c.start) : (dh ? dh.start : '00:00'),
        end: c.end != null ? Scheduler.minToTime(c.end) : (dh ? dh.end : '23:59') });
    }
    // Only these days: every other working day is a whole-day "cannot".
    if(draft.canDays && draft.canDays.length){
      for(const d of (state.settings.workDays || [])){
        if(draft.canDays.includes(d) || ex.some(e => e.day === d && !e.start)) continue;
        const dh = (state.settings.dayHours || {})[d];
        ex.push({ day: d, start: dh ? dh.start : '00:00', end: dh ? dh.end : '23:59' });
      }
    }
    if(draft.note){ const n = String(draft.note).trim().slice(0, 500); if(n && !(st.notes || '').includes(n)) st.notes = st.notes ? st.notes + '\n' + n : n; }
    if(draft.price > 0) st.price = Math.min(1000, Math.round(draft.price * 100) / 100);
    if(draft.window && draft.window.start && draft.window.end && draft.window.end > draft.window.start) st.availWindow = { start: draft.window.start, end: draft.window.end };
    st.availabilityExceptions = ex; st.availabilityMode = 'exceptions';
    st.availability = this.computeAvailabilityFromExceptions(ex, null, st.availWindow);
    return st;
  },

  // What was understood, one line per fact.
  _draftLines(draft, st, isNew){
    const L = [];
    // a change shows only what changes
    if(st.address && (isNew || draft.address)) L.push([t('cf_address'), st.atWorkplace ? t('form_at_workplace') : st.address]);
    if(draft.minutes) L.push([t('cf_length'), draft.flex ? tf('cf_flex', { h: +(draft.minutes / 60).toFixed(2), min: st.minBlock }) : tf('cf_minutes', { n: draft.minutes })]);
    if(draft.perWeek) L.push([t('cf_perweek'), tf('cf_times', { n: draft.perWeek })]);
    if(draft.subject) L.push([getLabels().session, subjectLabel(draft.subject)]);
    if(draft.phone) L.push([t('student_phone_label'), draft.phone]);
    for(const c of (draft.cannot || []))
      L.push([t('cf_cannot'), c.days.map(d => DAYS_FULL[d]).join(', ') + (c.start != null ? ' ' + Scheduler.minToTime(c.start) + '–' + Scheduler.minToTime(c.end) : ' ' + t('cf_all_day'))]);
    if(draft.note) L.push([t('student_notes_label'), draft.note]);
    return L;
  },

  proposeClient(draft, base){
    const st = this.clientFromDraft(draft, base);
    this._proposal = { draft, base, st };
    const lines = this._draftLines(draft, st, !base);
    const canSave = !!st.address;
    document.getElementById('propose-overlay')?.remove();
    const ov = document.createElement('div');
    ov.id = 'propose-overlay';
    ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-labelledby', 'propose-title');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9998;display:flex;align-items:flex-end;justify-content:center';
    ov.innerHTML = `<div style="background:var(--bg2);width:100%;max-width:520px;border-radius:18px 18px 0 0;padding:20px 16px calc(20px + env(safe-area-inset-bottom))">
      <div style="font-size:14px;font-weight:700;letter-spacing:.05em;color:var(--text3);text-transform:uppercase">${esc(t(base ? 'cf_change' : 'cf_new'))}</div>
      <div id="propose-title" style="font-weight:800;font-size:19.5px;margin:2px 0 10px">${esc(st.name)}</div>
      ${draft.viaAi ? `<div class="settings-sub" style="margin:-6px 0 8px">${esc(t('ai_understood'))}</div>` : ''}
      ${lines.map(([k, v]) => `<div style="display:flex;gap:10px;padding:7px 0;border-top:1px solid var(--border);font-size:15px">
        <span style="flex:0 0 38%;color:var(--text2)">${esc(k)}</span><b style="flex:1;font-weight:600">${esc(v)}</b></div>`).join('')}
      ${!canSave ? `<p class="settings-sub" style="margin-top:8px;color:var(--orange)">${esc(t('cf_need_address'))}</p>` : ''}
      <div style="display:flex;gap:8px;margin-top:14px">
        <button class="btn btn-secondary" style="flex:1" data-click="UI.remove" data-args="${jsa('propose-overlay')}">${esc(t('btn_cancel'))}</button>
        <button class="btn btn-secondary" style="flex:1" data-click="App.proposalFix">${esc(t('cf_fix'))}</button>
        ${canSave ? `<button class="btn btn-primary" style="flex:1.4" data-click="App.proposalAccept">${esc(t('cf_ok'))}</button>` : ''}
      </div></div>`;
    ov.addEventListener('click', (e) => { if(e.target === ov) ov.remove(); });
    document.body.appendChild(ov);
  },

  proposalAccept(){
    const p = this._proposal; if(!p) return;
    document.getElementById('propose-overlay')?.remove();
    this._proposal = null;
    const st = p.st;
    let before = null;
    if(p.base){
      const i = state.students.indexOf(p.base);
      before = JSON.parse(JSON.stringify(p.base));
      if(i >= 0){ Object.keys(p.base).forEach(k => delete p.base[k]); Object.assign(p.base, st); }
    } else { if(!Plans.need('client')) return; state.students.push(st); }
    const target = p.base || st;
    const moved = !p.base || (p.draft.address && before && before.address !== target.address);
    if(moved){
      delete state.coords[target.id];
      state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
      if(target.atWorkplace && state.coords.workplace) state.coords[target.id] = { ...state.coords.workplace };
      else Router.geocode(target.address).then(c => {
        if(!c || !state.students.includes(target)) return;
        state.coords[target.id] = c; Storage.saveCoords(state.coords);
        if(!p.base && this.placeNewClient(target)){ state._scheduleStale = false; if(state.currentScreen === 'home') this.renderHome(); }
      }).catch(() => {});
    }
    Storage.saveStudents(state.students); Storage.saveCoords(state.coords);
    state._scheduleStale = true;
    Toast.show(tf(p.base ? 'cf_saved_change' : 'cf_saved_new', { name: target.name }), 'success', 7000, { label: t('swipe_undo'), run: () => {
      if(p.base && before){ Object.keys(p.base).forEach(k => delete p.base[k]); Object.assign(p.base, before); }
      else { state.students = state.students.filter(x => x !== st); delete state.coords[st.id]; }
      Storage.saveStudents(state.students); Storage.saveCoords(state.coords);
      if(state.currentScreen === 'home') this.renderHome(); else if(state.currentScreen === 'students') this.renderStudents(); } });
    if(state.currentScreen === 'home') this.renderHome(); else if(state.currentScreen === 'students') this.renderStudents();
  },

  // The form, filled in with what was understood; saving it is the usual save.
  proposalFix(){
    const p = this._proposal; if(!p) return;
    document.getElementById('propose-overlay')?.remove();
    this._proposal = null;
    this._restoreStudentSave();
    state.editingStudentId = p.base ? p.base.id : null;
    const L = getLabels();
    document.getElementById('drawer-student-title').textContent = `${t(p.base ? 'drawer_edit_prefix' : 'drawer_new_prefix')} ${L.client}`;
    document.getElementById('drawer-student-body').innerHTML = this.buildStudentForm(p.st);
    this.initStudentFormEvents(p.base ? p.st : null);
    document.getElementById('drawer-student-overlay').classList.add('open');
  },

  // "This one stays here": the next plan is built around a locked lesson.
  dismissLockHintQuiet(){ try{ localStorage.setItem('rp_lock_hint', '1'); }catch(e){} },
  _lockHintSeen(){ try{ return localStorage.getItem('rp_lock_hint') === '1'; }catch(e){ return true; } },
  dismissLockHint(){ try{ localStorage.setItem('rp_lock_hint', '1'); }catch(e){} if(state.currentScreen === 'schedule') this.renderSchedule(); },
  // Length of a session from the buttons; "other" opens the number field.
  // A service with a length of its own (a manicure, a lash set) sets the length
  // buttons to it. The person can still pick another.
  _subjectPicked(v){ UI.show('st-subject-own', v === 'Άλλο'); this._serviceDur(v); },
  _durFromService(v){ if(Number(v) > 0){ const d = document.getElementById('st-dur'); if(d) d.value = v; } },
  _serviceDur(subject){
    const m = Professions.serviceDuration(state.settings, subject);
    if(!m) return;
    const btn = Array.from(document.querySelectorAll('#st-dur-seg .seg-btn')).find(b => b.textContent.trim() === m + '′');
    if(btn) this._setDur(m, btn);
    else {
      const other = Array.from(document.querySelectorAll('#st-dur-seg .seg-btn')).pop();
      const inp = document.getElementById('st-dur-other');
      if(inp) inp.value = m;
      if(other) this._setDur(null, other);
      document.getElementById('st-dur').value = m;
    }
    Toast.show(tf('prof_service_dur', { min: m }), 'info', 2500);
  },
  _setDur(v, btn){
    document.querySelectorAll('#st-dur-seg .seg-btn').forEach(b => { b.classList.remove('on'); b.setAttribute('aria-pressed', 'false'); });
    btn.classList.add('on'); btn.setAttribute('aria-pressed', 'true');
    const other = document.getElementById('st-dur-other');
    if(v){ document.getElementById('st-dur').value = v; if(other) other.style.display = 'none'; }
    else if(other){ other.style.display = ''; other.focus(); if(Number(other.value) > 0) document.getElementById('st-dur').value = other.value; }
  },
  toggleSlotLock(day, sid, start){
    this.dismissLockHintQuiet();
    const sl = (state.schedule[day] || []).find(x => x.studentId === sid && x.start === start);
    if(!sl) return;
    if(sl.locked) delete sl.locked; else sl.locked = true;
    Storage.saveSchedule(state.schedule);
    Toast.show(t(sl.locked ? 'lock_set' : 'lock_cleared'), 'info');
    if(state.currentScreen === 'schedule') this.renderSchedule();
  },

  // A new or changed client goes into the week as it stands, where a lesson
  // fits without moving anyone. Only what does not fit asks for a new plan.
  placeNewClient(st){
    if(!Scheduler.countTotal(state.schedule)) return false;
    const trial = JSON.parse(JSON.stringify(state.schedule));
    for(const d of (state.settings.workDays || [])) if(!trial[d]) trial[d] = [];
    let res;
    try{ res = Scheduler.placeKeeping(trial, st, state.students, state.settings); }catch(e){ return false; }
    if(!res.placed.length || res.missing) return false;
    state.schedule = trial;
    Storage.saveSchedule(state.schedule);
    Toast.show(tf('placed_keeping', { name: st.name,
      when: res.placed.map(x => DAYS_FULL[x.day] + ' ' + x.start).join(', ') }), 'success', 6000);
    return true;
  },

  saveStudent(){
    const saveBtn = document.querySelector('#drawer-student .drawer-footer .btn-primary');
    const name = document.getElementById('st-name')?.value?.trim();
    const atWork = !!(document.getElementById('st-at-work')?.checked && state.settings.workplaceAddress);
    const addr = atWork ? state.settings.workplaceAddress : document.getElementById('st-addr')?.value?.trim();
    if(!name){ this.formStep(1); Toast.show(t('toast_enter_fullname'),'error'); return }
    if(!addr){ Toast.show(t('toast_enter_address'),'error'); return }
    if(!state.editingStudentId && !Plans.need('client')) return;
    { const ty = document.getElementById('st-type')?.value, pr = document.getElementById('st-paired')?.value;
      const was = state.editingStudentId && state.students.find(s => s.id === state.editingStudentId);
      const newGroup = (ty === 'group' && (!was || was.type !== 'group')) || (pr && (!was || was.pairedWith !== pr));
      if(newGroup && !Plans.need('groups')){ this.formStep(3); return; } }
    if(saveBtn){ saveBtn.disabled=true; saveBtn.style.opacity='0.6'; saveBtn.textContent=t('saving_ellipsis'); }

    const availabilityExceptions = this._editingExceptions||[];
    const wFrom = document.getElementById('st-win-from')?.value || '', wTo = document.getElementById('st-win-to')?.value || '';
    if(wFrom && wTo && Scheduler.toMin(wTo) <= Scheduler.toMin(wFrom)){
      if(saveBtn){ saveBtn.disabled=false; saveBtn.style.opacity=''; saveBtn.textContent=t('btn_save'); }
      Toast.show(t('day_window_invalid'),'error'); return;
    }
    const availWindow = (wFrom || wTo) ? { start: wFrom || '', end: wTo || '' } : undefined;
    const availability = this.computeAvailabilityFromExceptions(availabilityExceptions, null, availWindow);
    if(!Object.values(availability).some(av=>av.on)){
      // The button was already set to "Saving…": give it back, or the form is stuck.
      if(saveBtn){ saveBtn.disabled=false; saveBtn.style.opacity=''; saveBtn.textContent=t('btn_save'); }
      Toast.show(t('toast_select_day'),'error'); return
    }

    const st = {
      id: state.editingStudentId||('s'+Date.now()),
      name,
      address: addr,
      phone: document.getElementById('st-phone')?.value?.trim()||'',
      parentPhone: document.getElementById('st-parent-phone')?.value?.trim()||'',
      sendTo: ['student','parent','both'].includes(document.getElementById('st-send-to')?.value) ? document.getElementById('st-send-to').value : 'auto',
      // the profession's word, the person's own words, or nothing
      grade: document.getElementById('st-grade')?.value || '',
      subject: (() => { const v = document.getElementById('st-subject')?.value || ''; if(v !== 'Άλλο') return v;
        return document.getElementById('st-subject-own')?.value?.trim() || ''; })(),
      lessonDuration: Number(document.getElementById('st-dur')?.value)||60,
      lessonsPerWeek: Number(document.getElementById('st-freq')?.value)||2,
      hoursPerWeek: Number(document.getElementById('st-freq')?.value)||2,
      type: document.getElementById('st-type')?.value||'solo',
      group: document.getElementById('st-group')?.value?.trim()||'',
      pairedWith: document.getElementById('st-paired')?.value||null,
      notes: document.getElementById('st-notes')?.value?.trim()||'',
      cadence: (() => { const n = Number(document.getElementById('st-cadence')?.value); return n === 2 || n === 4 ? n : undefined; })(),
      cadenceFrom: (() => { const n = Number(document.getElementById('st-cadence')?.value); if(n !== 2 && n !== 4) return undefined;
        const was = state.editingStudentId && state.students.find(s => s.id === state.editingStudentId);
        return (was && Cadence.of(was) === n && was.cadenceFrom) || this.todayISO(); })(),
      price: (() => { const v = Number(String(document.getElementById('st-price')?.value || '').replace(',', '.')); return v > 0 ? Math.min(1000, v) : undefined; })(),
      spacing: document.getElementById('st-spacing')?.value || undefined,
      mergeMode: document.getElementById('st-mergemode')?.value||'off',
      forceMerge: document.getElementById('st-mergemode')?.value==='always',
      maxMergeSessions: Number(document.getElementById('st-mergesize')?.value)||undefined,
      availability,
      availabilityMode: 'exceptions',
      availabilityExceptions,
      availWindow,
      atWorkplace: atWork,
      photo: this._formPhoto || undefined,
      color: state.editingStudentId
        ? (state.students.find(s=>s.id===state.editingStudentId)?.color||0)
        : (state.students.length % 10)
    };
    // Different lengths in one week ("120, 90"): they decide the number of
    // lessons and the longest one; such lessons are never merged into a block.
    // Flexible weekly time ("4 hours, pieces of at least 1 hour") wins over
    // fixed lengths: the run chooses the pieces.
    const flexH = Number(String(document.getElementById('st-flex-hours')?.value || '').replace(',', '.'));
    if(flexH > 0){
      st.flexMinutes = Math.round(Math.min(40, flexH) * 60 / 15) * 15;
      st.minBlock = Number(document.getElementById('st-min-block')?.value) || 60;
      st.maxBlock = Math.max(st.minBlock, Number(document.getElementById('st-max-block')?.value) || 120);
      Scheduler.flexStart(st);
    } else {
      const durs = App.parseDurations(document.getElementById('st-durations')?.value);
      if(durs){
        st.durations = durs;
        st.lessonsPerWeek = st.hoursPerWeek = durs.length;
        st.lessonDuration = Math.max(...durs);
        st.mergeMode = 'off'; st.forceMerge = false; delete st.maxMergeSessions;
      }
    }

    const L2 = getLabels();
    // Read the PREVIOUS record before overwriting it — the un-pairing check
    // below compares old vs new partner, and looking it up afterwards would
    // just find the new object (making the comparison always false and
    // leaving the old partner with a dangling pairedWith link).
    const prevSt = state.editingStudentId ? state.students.find(s=>s.id===state.editingStudentId) : null;
    if(prevSt && prevSt.address === st.address && Number.isFinite(Number(prevSt.lat)) && Number.isFinite(Number(prevSt.lng))){
      st.lat = prevSt.lat;
      st.lng = prevSt.lng;
      if(prevSt.formattedAddress) st.formattedAddress = prevSt.formattedAddress;
    }
    const oldPaired = prevSt ? prevSt.pairedWith : null;
    // What the week already got wrong before this change, so only what the
    // change itself breaks asks for a new plan.
    let issuesBefore = null, missingBefore = [];
    if(prevSt){ try{ issuesBefore = new Set(Scheduler.verifyWithFixed(state.schedule, state.students, state.settings).map(x => x.split(prevSt.name).join('#')));
      missingBefore = Scheduler._missingLessons(state.schedule, state.students); }catch(e){ issuesBefore = null; } }
    if(state.editingStudentId){
      const idx = state.students.findIndex(s=>s.id===state.editingStudentId);
      if(idx>=0) state.students[idx]=st;
      Toast.show(`${L2.client} ${t('toast_client_updated')}`,'success');
    } else {
      state.students.push(st);
      Toast.show(`${L2.client} ${t('toast_client_added')}`,'success');
    }
    if(oldPaired && oldPaired !== st.pairedWith){
      const oldPartner = state.students.find(s=>s.id===oldPaired);
      if(oldPartner && oldPartner.pairedWith===st.id) oldPartner.pairedWith = null;
    }
    if(st.pairedWith){
      const partner = state.students.find(s=>s.id===st.pairedWith);
      if(partner) partner.pairedWith = st.id;
    }

    // Use coord already resolved by autocomplete selection, or re-geocode
    const pendingCoord = atWork ? null : this._addrPendingCoord;
    // The same address and no new point: the place stays as it was (a pin the
    // person set, or Google's), and so do the road times. Before, every save
    // threw the point away, and a client whose point was not also on the
    // record was left with none at all until the next lookup.
    const samePlace = !!(prevSt && prevSt.address === st.address && !pendingCoord && state.coords[st.id] && !atWork);
    if(!samePlace){
      delete state.coords[st.id];
      state.travelMatrix = null;
      state.travelMatrixPeak = null;
      state.travelMatrixOffPeak = null;
    }
    this._addrPendingCoord = null;
    Storage.saveStudents(state.students);
    if(atWork){
      // The workplace has one position, shared by everyone who comes to it.
      if(state.coords.workplace){ state.coords[st.id] = { ...state.coords.workplace }; Storage.saveCoords(state.coords); }
      else this.syncWorkplace(false);
      state._scheduleStale = prevSt || !state.coords[st.id] ? true : !this.placeNewClient(st);
      this.closeStudentDrawer(); this.renderStudents(); this.renderHome();
      return;
    }
    Storage.saveCoords(state.coords);
    // Save coord immediately if available from autocomplete, else geocode in background
    if(pendingCoord){
      state.coords[st.id] = pendingCoord;
      st.lat = pendingCoord.lat;
      st.lng = pendingCoord.lon;
      if(pendingCoord.formattedAddress) st.formattedAddress = pendingCoord.formattedAddress;
      Storage.saveStudents(state.students);
      Storage.saveCoords(state.coords);
      if(state.currentScreen==='route') this.renderRoute();
      else if(state.currentScreen==='students' && state._mapExpanded) this.initStudentsMap();
    } else if(addr && !samePlace && !(Number.isFinite(Number(st.lat)) && Number.isFinite(Number(st.lng)))) {
      Router.geocode(addr).then(c=>{
        if(c){
          state.coords[st.id]=c; Storage.saveCoords(state.coords);
          if(!prevSt && state.students.includes(st) && this.placeNewClient(st)){ state._scheduleStale = false; if(state.currentScreen==='home') this.renderHome(); }
          // Address changed after the map was already drawn — refresh it so the pin isn't stale
          if(state.currentScreen==='route') this.renderRoute();
          else if(state.currentScreen==='students' && state._mapExpanded) this.initStudentsMap();
        } else this._warnNoPlace(st);
      }).catch(()=>this._warnNoPlace(st));
    }
    if(prevSt && !samePlace && Number.isFinite(Number(st.lat)) && Number.isFinite(Number(st.lng)) && !state.coords[st.id]){
      state.coords[st.id] = { lat: Number(st.lat), lon: Number(st.lng) }; Storage.saveCoords(state.coords);
    }
    // A new client with a known position goes into the week as it stands.
    // An edited one: name, address and subject change at once in the week,
    // on Home and in the maps; the week is marked for a new plan only when it
    // no longer holds (times, a lesson missing, no time to get there) —
    // never an automatic recalculation.
    if(prevSt){
      this._clientChanged(st);
      state._scheduleStale = !!state._scheduleStale || this._weekNeedsPlan(st, issuesBefore, missingBefore);
    } else state._scheduleStale = pendingCoord ? !this.placeNewClient(st) : true;
    this.closeStudentDrawer();
    this.renderStudents();
    this.renderHome();
  },

  // Every lesson in the week shows its client as the client is now. Run when
  // the app opens and after an import, so a week saved before a rename (or
  // by an older version) is put right without a new plan.
  syncScheduleFromClients(){
    let changed = false;
    const before = JSON.stringify(state.schedule || {});
    for(const st of state.students || []) this._clientChanged(st, true);
    changed = JSON.stringify(state.schedule || {}) !== before;
    if(changed) Storage.saveSchedule(state.schedule);
    return changed;
  },
  // What a lesson in the week shows of its client follows the client.
  _clientChanged(st, quiet){
    const byId = Object.fromEntries((state.students || []).map(s => [s.id, s]));
    let touched = false;
    for(const d of Object.keys(state.schedule || {})){
      for(const sl of state.schedule[d] || []){
        const members = Array.isArray(sl.groupMemberIds) ? sl.groupMemberIds : null;
        if(sl.studentId !== st.id && !(members && members.includes(st.id))) continue;
        if(members && members.length > 1) sl.studentName = members.map(id => (byId[id] || {}).name || '').filter(Boolean).join(' & ');
        else sl.studentName = st.name;
        if(sl.studentId === st.id){ sl.address = st.address; if(!members || members.length < 2) sl.subject = st.subject; }
        touched = true;
        if(state.routeResults) delete state.routeResults[d];
      }
    }
    if(touched && !quiet) Storage.saveSchedule(state.schedule);
  },
  // Does the week still hold for this client after a change?
  _weekNeedsPlan(st, before, missingBefore){
    try{
      if(Scheduler._missingLessons(state.schedule, state.students).includes(st.id) && !(missingBefore || []).includes(st.id)) return true;
      const issues = Scheduler.verifyWithFixed(state.schedule, state.students, state.settings).map(x => x.split(st.name).join('#'));
      return before ? issues.some(x => !before.has(x)) : issues.length > 0;
    }catch(e){ return true; }
  },

  deleteStudent(id){
    const st = state.students.find(s=>s.id===id);
    const L = getLabels();
    this.confirm(
      tf('confirm_delete_client_title',{client:L.client.toLowerCase()}),
      tf('confirm_delete_client_text',{name:st?.name}),
      ()=>{
        this._removeStudent(id);
        this.renderStudents();
        this.renderHome();
        Toast.show(`${L.client} ${t('toast_client_deleted')}`,'info');
      },
      t('confirm_yes_delete'), true, t('confirm_no')
    );
  },

  // Take a client out everywhere: the list, their position, their lessons,
  // and the other half of a pairing.
  _removeStudent(id){
        state.students = state.students.filter(s=>s.id!==id);
        delete state.coords[id];
        // Drop their lessons too — a leftover slot referencing a deleted
        // student still renders on the schedule/route as a real visit and
        // survives reloads until some later run happens to overwrite it.
        for(const d in state.schedule){
          state.schedule[d] = (state.schedule[d]||[]).filter(sl =>
            sl.studentId !== id &&
            !(sl.groupMemberIds && sl.groupMemberIds.includes(id)) &&
            sl.pairedStudentId !== id);
        }
        // Clear the other half of a pairing, so the partner isn't left
        // pointing at someone who no longer exists.
        state.students.forEach(s=>{ if(s.pairedWith===id) s.pairedWith = null; });
        Storage.saveStudents(state.students);
        Storage.saveCoords(state.coords);
        Storage.saveSchedule(state.schedule);
        state._scheduleStale = true;
  },

  async geocodeAllStudents(){
    const btn = document.getElementById('btn-geocode-all');
    if(btn){ btn.disabled=true; btn.textContent='…'; }
    const toGeocode = state.students.filter(s=>!state.coords[s.id]);
    if(!state.coords['home'] && state.settings.homeAddress){
      const c = await Router.geocode(state.settings.homeAddress);
      if(c){ state.coords['home']=c; Storage.saveCoords(state.coords); }
      await new Promise(r=>setTimeout(r,1100));
    }
    for(const s of toGeocode){
      const c = await Router.geocode(s.address);
      if(c){ state.coords[s.id]=c; Storage.saveCoords(state.coords); }
      await new Promise(r=>setTimeout(r,1100));
    }
    // Clients only: the count used to include home, the day's jobs and the
    // fixed places, and read 25 of 19.
    const found = state.students.filter(s => Scheduler.validCoord(state.coords[s.id])).length;
    Toast.show(tf('toast_on_map', { n: found, total: state.students.length }), found === state.students.length ? 'success' : 'info');
    this.renderStudents();
  },

  // Rebuild the unplaced-students diagnostic list from current state
  // (used when schedulerResult was lost, e.g. after a page reload)
  // Lessons in the week, and lessons wanted, as the client cards count them.
  placedCounts(){
    const by = {};
    Object.values(state.schedule || {}).flat().forEach(e => {
      if(e.isGroup){ (e.groupMemberIds || [e.studentId, e.pairedStudentId].filter(Boolean)).forEach(id => { by[id] = (by[id] || 0) + 1; }); }
      else by[e.studentId] = (by[e.studentId] || 0) + (e.mergedCount || 1);
    });
    let placed = 0, total = 0;
    for(const st of state.students || []){ const n = st.lessonsPerWeek || 0; total += n; placed += Math.min(n, by[st.id] || 0); }
    return { placed, total };
  },
  // "Rio: must start before 12:00, no free 60-min slot before 12:00"
  windowReason(st){
    const w = st.availWindow || {}, dur = st.lessonDuration || 60;
    if(w.start && w.end) return tf('unplaced_window_both', { name: st.name, from: w.start, to: w.end, dur });
    if(w.end) return tf('unplaced_window_before', { name: st.name, to: w.end, dur });
    return tf('unplaced_window_after', { name: st.name, from: w.start, dur });
  },
  // Solo clients only: a pair or a group is planned together, and leaving one
  // member out would change the others' lessons.
  lacksLocation(st){
    if(!st || st.fixedBlock || st.type === 'group' || st.pairedWith) return false;
    if(state.students.some(o => o.pairedWith === st.id)) return false;
    return !Scheduler.validCoord(state.coords && state.coords[st.id]);
  },
  computeUnplacedLive(){
    const placedByStudent = {};
    Object.values(state.schedule).flat().forEach(e=>{
      if(e.isGroup){
        const ids = e.groupMemberIds || [e.studentId, e.pairedStudentId].filter(Boolean);
        ids.forEach(id=>{ placedByStudent[id] = (placedByStudent[id]||0) + 1; });
      } else {
        placedByStudent[e.studentId] = (placedByStudent[e.studentId]||0) + (e.mergedCount||1);
      }
    });
    const unplaced = [];
    for(const st of state.students){
      const cnt = placedByStudent[st.id]||0;
      if(cnt < st.lessonsPerWeek){
        const noLoc = Scheduler.validCoord(state.coords.home) && this.lacksLocation(st);
        const u = { student: st, placed: cnt, needed: st.lessonsPerWeek, noLocation: noLoc,
          reason: noLoc ? t('unplaced_no_location') : Scheduler.diagnoseUnplaced(st, state.schedule, state.settings) };
        if(!noLoc) Scheduler.computeSuggestion(u, state.schedule, state.settings);
        unplaced.push(u);
      }
    }
    return unplaced;
  },

  // ---- SCHEDULE ----
  // The Schedule screen holds two ways of working, because the app serves two
  // shapes of business. A tutor or physiotherapist has the same people every
  // week; a plumber or courier has whatever came in for tomorrow. Neither model
  // can be expressed in the other, so the screen carries both and the toggle
  // says which one you are looking at. Nothing about the weekly path changes.
  // ---- DAY PLANNER -----------------------------------------------------
  todayISO(){ const d=new Date(); return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,10); },

  isErrands(){ return state.scheduleMode === 'errands'; },
  // The two kinds of day never mix: what a person does for work and what they
  // have to get done are different lists with different hours.
  // When the person gets home: the last stop's end plus the drive back.
  dayFinishTime(plan){
    const last = plan && plan.stops && plan.stops[plan.stops.length - 1];
    if(!last) return '';
    const back = Scheduler.legMin(state.settings.travelMargin ?? 2, last.job.id, last.address || last.job.address, 'home', state.settings.homeAddress, plan.day, Scheduler.toMin(last.end));
    return Scheduler.minToTime(Scheduler.toMin(last.end) + Math.round(back));
  },
  // One day only: the person picks clients, each becomes a job on THIS date
  // (their length, their own window, their position), and the day is planned
  // on its own. Nothing is spread over the week.
  openClientsForDay(){
    const date = state.planDate || this.todayISO();
    const have = new Set(this.jobsFor(date).map(j => j.studentId).filter(Boolean));
    const body = document.getElementById('drawer-student-body');
    const title = document.getElementById('drawer-student-title');
    const saveBtn = document.querySelector('#drawer-student .drawer-footer .btn-primary');
    if(!body || !saveBtn) return;
    if(title) title.textContent = t('day_add_clients');
    saveBtn.setAttribute('data-click', 'App.saveClientsForDay'); saveBtn.removeAttribute('data-args');
    const list = state.students || [];
    body.innerHTML = list.length ? `
      <p class="settings-sub" style="margin-bottom:10px">${esc(tf('day_add_clients_hint', { date }))}</p>
      <label style="display:flex;gap:8px;align-items:center;margin-bottom:10px;font-weight:600"><input type="checkbox" data-change="UI.checkAll" data-change-args="${jsa('.dc-pick', UI_CHECKED)}"> ${esc(t('day_add_clients_all'))}</label>
      ${list.map(st => `<label style="display:flex;gap:10px;align-items:center;padding:10px 0;border-bottom:1px solid var(--border)">
        <input type="checkbox" class="dc-pick" value="${esc(st.id)}" ${have.has(st.id) ? 'checked disabled' : ''}>
        <span style="flex:1"><b>${esc(st.name)}</b><br><span style="font-size:14px;color:var(--text3)">${esc(st.address||'')} · ${st.lessonDuration||60}′${
          st.availWindow ? ' · ' + esc((st.availWindow.start||'') + '–' + (st.availWindow.end||'')) : ''}</span></span></label>`).join('')}`
      : `<p>${esc(t('day_add_clients_none'))}</p>`;
    document.getElementById('drawer-student-overlay')?.classList.add('open');
  },
  saveClientsForDay(){
    const date = state.planDate || this.todayISO();
    const ids = Array.from(document.querySelectorAll('.dc-pick:checked:not(:disabled)')).map(c => c.value);
    const dh = this.dateHoursFor(date);
    let n = 0;
    for(const id of ids){
      const st = (state.students||[]).find(x => x.id === id); if(!st) continue;
      const w = st.availWindow;
      const job = { id: 'j' + Date.now() + '_' + (n++), date, studentId: st.id, name: st.name, address: st.address || '',
        phone: st.phone || '', service: st.subject || '', durationMin: st.lessonDuration || 60, durationMax: 0,
        window: w && (w.start || w.end) ? { start: w.start || dh.start, end: w.end || dh.end } : null,
        notes: '', done: false };
      if(Scheduler.validCoord(state.coords[st.id])) state.coords[job.id] = state.coords[st.id];
      (state.jobs = state.jobs || []).push(job);
    }
    Storage.saveJobs(state.jobs);
    Storage.saveCoords(state.coords);
    this.closeStudentDrawer();
    state.dayPlan = null;
    if(n) Toast.show(tf('day_clients_added', { n }), 'success');
    this.renderSchedule();
  },
  // Why a job of the day was left out, in words the person can act on.
  jobUnplannedReason(j, plan){
    const h = this.dateHoursFor(plan.date), dur = Number(j.durationMin) || 60;
    const hs = Scheduler.toMin(h.start), he = Scheduler.toMin(h.end);
    const w = j.window;
    if(w && w.start && w.end && (Scheduler.toMin(w.end) <= hs || Scheduler.toMin(w.start) >= he))
      return tf('day_why_outside', { from: h.start, to: h.end, win: w.start + '–' + w.end });
    if(dur > he - hs) return tf('day_why_too_long', { dur, from: h.start, to: h.end });
    return tf('day_why_no_slot', { dur, day: DAYS_FULL[plan.day] || '' });
  },
  // One click: widen this weekday's hours just enough for the job, then re-plan.
  extendHoursForJob(id){
    const j = (state.jobs || []).find(x => x.id === id); if(!j) return;
    const date = j.date || state.planDate; const d = Scheduler.weekdayOf(date);
    const h = this.dateHoursFor(date), dur = Number(j.durationMin) || 60;
    let s = Scheduler.toMin(h.start), e = Scheduler.toMin(h.end);
    if(j.window && j.window.start && j.window.end){
      const ws = Scheduler.toMin(j.window.start), we = Scheduler.toMin(j.window.end);
      if(we <= s) s = Math.max(0, we - Math.max(dur, we - ws));
      else if(ws >= e) e = Math.min(24 * 60, ws + dur);
    } else e = Math.min(24 * 60, e + dur);
    this.setDayIntervals(d, [{ start: Scheduler.minToTime(s), end: Scheduler.minToTime(e) }]);
    Storage.saveSettings(state.settings);
    try{ this.reapplyWorkingHours([d]); }catch(err){}
    state._scheduleStale = true;
    Toast.show(tf('day_hours_saved_weekday', { day: DAYS_FULL[d] || '', from: Scheduler.minToTime(s), to: Scheduler.minToTime(e) }), 'success');
    this.planTheDay();
  },
  // The banner on Home opens the list of who did not fit, not just the screen.
  openUnplacedList(){
    state.unplacedOpen = true;
    state.scheduleMode = 'week';
    this.nav('schedule');
    setTimeout(() => { const el = document.querySelector('.fold-unplaced'); if(el){ el.open = true; el.scrollIntoView({ block: 'center' }); } }, 60);
  },
  jobsFor(dateISO){
    const errands = this.isErrands();
    return (state.jobs||[]).filter(j => j.date === dateISO && (j.kind === 'errand') === errands);
  },
  ERRAND_HOURS: { start: '09:00', end: '20:00' },
  _hoursKey(date){ return (this.isErrands() ? 'e:' : '') + date; },

  renderDayPlanner(){
    const s = document.getElementById('screen-schedule');
    const date = state.planDate || this.todayISO();
    state.planDate = date;
    const jobs = this.jobsFor(date);
    // A plan belongs to one kind of day: switching between work and errands on
    // the same date must not show the other list's stops.
    const plan = (state.dayPlan && state.dayPlan.date === date && !!state.dayPlan.errand === this.isErrands())
      ? state.dayPlan : null;
    const placedIds = new Set(plan ? plan.stops.map(x=>x.job.id) : []);
    const L = getLabels();
    const dayHours = this.dateHoursFor(date);
    const errands = this.isErrands();

    s.innerHTML = `
      <div class="topbar">
        <div class="topbar-inner">
          <div>
            <div class="logo">Route<span>Pal</span></div>
            <div class="topbar-sub">${errands ? t('errand_title') : t('day_title')}</div>
          </div>
          <button class="btn btn-secondary" style="padding:8px 12px;font-size:15px"
            data-click="App.planTheDay">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>
            ${t('day_plan_btn')}
          </button>
        </div>
      </div>
      ${this._modeTabsHtml()}

      <div style="padding:0 16px 12px;display:flex;gap:8px;align-items:center">
        <input type="date" id="plan-date" value="${esc(date)}" style="flex:1;min-width:0"
               data-change="App.setPlanDate" data-change-args="${jsa(UI_VALUE)}">
        <button class="chip chip-gray" style="flex:none;border:none;cursor:pointer;padding:6px 10px;font-size:14px"
          data-click="App.setPlanDay" data-args="${jsa(0)}">${esc(t('day_today'))}</button>
        <button class="chip chip-gray" style="flex:none;border:none;cursor:pointer;padding:6px 10px;font-size:14px"
          data-click="App.setPlanDay" data-args="${jsa(1)}">${esc(t('day_tomorrow'))}</button>
      </div>

      ${errands ? '' : `<div style="padding:0 16px 12px"><button class="btn btn-secondary btn-full" data-click="App.openClientsForDay">${ico('users', 14)} ${esc(t('day_add_clients'))}</button></div>`}
      <div id="day-map" style="margin:0 16px 12px;height:clamp(150px,22vh,240px);border-radius:12px;overflow:hidden;border:1px solid var(--border);background:var(--bg3)"></div>
      <div style="padding:0 16px 12px">
        <div style="display:flex;gap:8px">
          <input type="text" id="qn-text" style="flex:1" autocomplete="off"
            placeholder="${esc(t(errands ? 'errand_ph' : 'qn_placeholder'))}" data-keydown="App.quickNoteAdd" data-keys="Enter">
          <button class="btn btn-primary" style="padding:8px 14px;font-size:15px" data-click="App.quickNoteAdd">${esc(t('qn_add'))}</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;margin-top:8px;font-size:14px;color:var(--text3)">
          <span style="flex:0 0 auto">${esc(t('day_hours_for'))}</span>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="day-h-from" style="flex:0 1 132px;min-width:92px" value="${esc(dayHours.start)}" data-change="App.setDateHours">
          <span>–</span>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="day-h-to" style="flex:0 1 132px;min-width:92px" value="${esc(dayHours.end)}" data-change="App.setDateHours">
        </div>
        <div style="font-size:13px;color:var(--text3);margin-top:4px">${esc(tf('day_hours_one_source', { day: DAYS_FULL[Scheduler.weekdayOf(date)] || '' }))}</div>
      </div>

      ${plan ? `
        <div class="stats-grid">
          <div class="stat-card"><div class="stat-val">${plan.stops.length}<span></span></div>
            <div class="stat-label">${esc(t('day_stops'))}</div></div>
          <div class="stat-card"><div class="stat-val">${plan.km.toFixed(1)}<span>km</span></div>
            <div class="stat-label">${esc(t('day_driving'))} · ${esc(t('km_incl_return'))}</div></div>
          ${plan.after && plan.stops.length ? `<div class="stat-card"><div class="stat-val">${Math.floor(plan.after.drive/60)}<span>${esc(t('unit_hr'))}</span>${String(Math.round(plan.after.drive%60)).padStart(2,'0')}<span>′</span></div>
            <div class="stat-label">${esc(t('day_drive_time'))}</div></div>
          <div class="stat-card"><div class="stat-val">${esc(this.dayFinishTime(plan) || '—')}</div>
            <div class="stat-label">${esc(t('day_back_home'))}</div></div>` : ''}
        </div>
        ${plan.stops.length ? `<div style="margin:-6px 16px 12px;font-size:13px;color:var(--text3)">${esc(t('day_map_note'))}</div>` : ''}
        ${plan.before && plan.after ? this._savingsCardHtml({ kind: plan.before.kind, before: plan.before, after: plan.after }, 'day') : ''}
        ${plan.timesFrom === 'estimate' ? `
          <div style="margin:0 16px 12px;font-size:14px;color:#d97706">⚠ ${esc(t('day_times_estimate'))}</div>` : ''}
        ${plan.hours && plan.hours.assumed ? `
          <div style="margin:0 16px 12px;background:rgba(217,119,6,.1);border:1.5px solid rgba(217,119,6,.35);border-radius:12px;padding:10px 14px;font-size:14px;color:var(--text2)">
            ${tf('day_hours_assumed',{day:DAYS_FULL[plan.day]||'', from:plan.hours.start, to:plan.hours.end})}
          </div>`:''}
        ${(plan.waits||[]).length ? `
          <div style="margin:0 16px 12px;background:var(--bg3);border-radius:12px;padding:10px 14px">
            <div style="font-size:14px;font-weight:700;color:var(--text2);margin-bottom:4px">${
              tf('day_waiting_total',{n:(plan.waits||[]).reduce((a,w)=>a+w.minutes,0)})}</div>
            ${plan.waits.map(w=>`<div style="font-size:14px;color:var(--text3)">${
              tf(w.reason==='window'?'day_wait_window':'day_wait_gap',
                 {n:w.minutes, after:esc(w.after), before:esc(w.before)})}</div>`).join('')}
          </div>`:''}
        ${plan.stops.length ? `<div style="padding:0 0 8px">${plan.stops.map((x,i)=>`
          <div class="stop-item" data-swipe="job:${esc(x.job.id)}" style="background:var(--bg)">
            <div class="stop-num">${i+1}</div>
            <div class="stop-info">
              <div class="stop-name">${esc(x.job.name)}</div>
              <div class="stop-addr">${esc(x.job.address||'')}</div>
              ${this.suspiciousDistanceKm(x.job.id) ? `<div style="font-size:13px;color:#d97706;font-weight:600">⚠ ${esc(tf('day_far_warn',{km:Math.round(this.suspiciousDistanceKm(x.job.id))}))}</div>` : ''}
              <div class="stop-travel"><span class="stop-travel-row">${ico('clock', 12)} ${esc(x.start)} – ${esc(x.end)}${
                x.job.service ? ' · '+esc(subjectLabel(x.job.service)) : ''}</span></div>
              ${Number(x.job.durationMax) > Number(x.job.durationMin||0) ? `
                <div style="font-size:13px;color:var(--text3)">${
                  tf('day_reserved_max',{n:Number(x.job.durationMax), min:Number(x.job.durationMin)||0})}</div>`:''}
              <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:3px 9px;margin-top:6px;margin-right:6px"
                ${i===0?'disabled':''}
                data-click="App.moveStop" data-args="${jsa(i, -1)}" aria-label="${esc(t('day_move_up'))}">▲ ${esc(t('day_move_up'))}</button>
              <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:3px 9px;margin-top:6px;margin-right:6px"
                ${i===plan.stops.length-1?'disabled':''}
                data-click="App.moveStop" data-args="${jsa(i, 1)}" aria-label="${esc(t('day_move_down'))}">▼ ${esc(t('day_move_down'))}</button>
              <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:3px 9px;margin-top:6px"
                data-click="App.openJobInMaps" data-args="${jsa(jss(x.job.id))}">${ico('map', 12)} Google Maps</button>
              ${errands ? '' : `<button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:3px 9px;margin-top:6px;margin-left:6px"
                data-click="App.openSendSheet" data-args="${jsa('job', jss(x.job.id))}">${ico('send', 12)} ${esc(t('send_times_btn'))}</button>`}
            </div>
          </div>`).join('')}</div>` : ''}
        ${(plan.unlocated||[]).length ? `
          <div style="margin:0 16px 12px;background:rgba(217,119,6,.1);border:1.5px solid rgba(217,119,6,.35);border-radius:12px;padding:12px">
            <div style="font-weight:700;font-size:15px;color:#d97706;margin-bottom:6px">${
              tf('day_unlocated',{n:plan.unlocated.length})}</div>
            <div style="font-size:14px;color:var(--text2)">${
              plan.unlocated.map(j=>`${esc(j.name)}${j.address?` (${esc(j.address)})`:` — ${esc(t('day_no_address'))}`}`).join(' · ')}</div>
          </div>` : ''}
        ${plan.unplanned.length ? `
          <div style="margin:0 16px 12px;background:rgba(220,38,38,.07);border:1.5px solid rgba(220,38,38,.25);border-radius:12px;padding:12px">
            <div style="font-weight:700;font-size:15px;color:#dc2626;margin-bottom:6px">${
              tf('day_unplanned',{n:plan.unplanned.length})}</div>
            ${plan.unplanned.map(j=>`<div style="padding:8px 0;border-top:1px solid rgba(220,38,38,.15)">
              <div style="font-size:15px;font-weight:600">${esc(j.name)}${j.window ? ' · ' + esc(j.window.start + '–' + j.window.end) : ''}</div>
              <div style="font-size:14px;color:var(--text2);margin:2px 0 6px">${esc(this.jobUnplannedReason(j, plan))}</div>
              <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:5px 10px;margin-right:6px" data-click="App.moveJobDay" data-args="${jsa(jss(j.id), 1)}">${esc(t('day_fix_next_day'))}</button>
              <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:5px 10px" data-click="App.extendHoursForJob" data-args="${jsa(jss(j.id))}">${esc(t('day_fix_extend'))}</button>
            </div>`).join('')}
          </div>` : ''}
      ` : ''}

      <div style="padding:0 16px 8px;display:flex;align-items:center;justify-content:space-between">
        <span style="font-size:15px;font-weight:700;color:var(--text2)">${
          tf('day_jobs_count',{n:jobs.length, date: this.prettyDate(date)})}</span>
        <button class="btn btn-secondary" style="padding:6px 12px;font-size:14px"
          data-click="App.openJobDrawer">+ ${esc(t(errands ? 'errand_add' : 'day_add_job'))}</button>
      </div>
      <div style="padding:0 16px 24px">
        ${jobs.length ? jobs.map(j=>`
          <div class="card-sm" data-swipe="job:${esc(j.id)}" style="display:flex;align-items:center;gap:10px;margin-bottom:8px;padding:10px 12px">
            <div style="flex:1;min-width:0">
              <div style="font-weight:600;font-size:15px">${esc(j.name)}${
                ''}</div>${placedIds.has(j.id)?'':`<div style="font-size:13px;font-weight:600;color:var(--orange)">${esc(t('day_not_planned'))}</div>`}
              <div style="font-size:14px;color:var(--text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(j.address||'')}</div>
              ${this._locationNote(j.id) ? `<div>${this._locationNote(j.id)}</div>` : ''}
              <div style="font-size:13px;color:var(--text3);margin-top:2px">${
                this.jobDurationLabel(j)}${j.window?` · ${esc(j.window.start)}–${esc(j.window.end)}`:''}</div>
            </div>
            <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:4px 9px"
              data-click="App.moveJobDay" data-args="${jsa(jss(j.id), 1)}" title="${esc(t('day_to_next'))}">→</button>
            <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:4px 9px"
              data-click="App.openJobDrawer" data-args="${jsa(jss(j.id))}">${esc(t('btn_edit'))}</button>
            <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:4px 9px"
              data-click="App.deleteJob" data-args="${jsa(jss(j.id))}">✕</button>
          </div>`).join('')
        : `<div class="card-sm" style="text-align:center;color:var(--text2);font-size:15px;padding:18px">${
            errands ? esc(t('errand_none')) : tf('day_no_jobs',{clients:L.clients.toLowerCase()})}</div>`}
      </div>
    `;
    this._drawDayMap(plan);
  },

  // The day on a map: home, then the stops in order, joined by a line. The line
  // is straight between stops — it shows the ORDER, not the road (the road and
  // its length are in the km figure above).
  // One map routine for every schedule view. `stops` are drawn in order and,
  // with opts.line, joined from home and back. With nothing to show, the map
  // still opens — on home, or on the town when there is no home yet — so the
  // screen always has its map.
  // The theme's accent as a plain colour, for map layers that cannot read CSS.
  _accent(){
    try{ const v = getComputedStyle(document.documentElement).getPropertyValue('--green').trim(); return v || '#059669'; }
    catch(e){ return '#059669'; }
  },
  _drawStopsMap(elId, stops, opts){
    this._maps = this._maps || {};
    const el = document.getElementById(elId);
    if(!el) return null;
    const home = state.coords && state.coords['home'];
    const hasHome = Scheduler.validCoord(home);
    const pts = (hasHome ? [{ c: home, label: '', home: true }] : []).concat((stops || []).filter(p => Scheduler.validCoord(p.c)));
    const ll = pts.map(p => ({lat:p.c.lat,lon:p.c.lon}));
    const stopPts = pts.filter(p=>!p.home);
    const center = stopPts.length ? stopPts[0].c : (hasHome ? home : {lat:38.2466,lon:21.7346});
    const polyline = (opts && opts.line && ll.length>1) ? ll.concat(hasHome ? [{lat:home.lat,lon:home.lon}] : []) : null;
    const mapOpts = {
      center,zoom:stopPts.length?14:12,zoomControl:!(opts && opts.plain),disableDefaultUI:!!(opts && opts.plain),
      markers:pts.map(p=>({lat:p.c.lat,lon:p.c.lon,label:p.label,title:''})),
      polyline,polylineColor:this._accent(),polylineWeight:4,polylineOpacity:.85,
      fitBounds:stopPts.length ? stopPts.map(p=>({lat:p.c.lat,lon:p.c.lon})) : (hasHome?[{lat:home.lat,lon:home.lon}]:[])
    };
    const promise = this._googleMapUpdate(el, mapOpts);
    this._maps[elId]=promise;
    // The line is first straight (the order, at once), then the exact road
    // from OSRM replaces it as soon as it arrives. If it never comes, the
    // straight line stays.
    if(polyline && polyline.length > 1){
      const key = elId + '|' + polyline.map(q => q.lat.toFixed(5) + ',' + q.lon.toFixed(5)).join(';');
      this._maps['_road'] = this._maps['_road'] || {};
      const apply = (road) => { if(this._maps['_key_' + elId] !== key || !document.getElementById(elId)) return;
        this._googleMapUpdate(document.getElementById(elId), { ...mapOpts, polyline: road.map(q => ({ lat: q[0], lon: q[1] })) }); };
      this._maps['_key_' + elId] = key;
      const have = this._maps['_road'][key];
      if(have) promise.then(() => apply(have)).catch(() => {});
      else Router.getRouteGeometry(polyline.map(q => ({ lat: q.lat, lon: q.lon }))).then(road => {
        if(!road || road.length < 2) return;
        this._maps['_road'][key] = road;
        Promise.resolve(promise).then(() => apply(road)).catch(() => {});
      }).catch(() => {});
    }
    return promise;
  },

  // The day on a map: home, then the stops in order, joined by a line. The line
  // is straight between stops — it shows the ORDER, not the road (the road and
  // its length are in the km figure above). Before planning, the day's jobs
  // are shown unnumbered so the person sees where they are going.
  _drawDayMap(plan){
    const pos = (id) => state.coords && state.coords[id];
    const stops = plan
      ? plan.stops.map((x, i) => ({ c: pos(x.job.id), label: String(i + 1) }))
      : this.jobsFor(state.planDate || this.todayISO()).map(j => ({ c: pos(j.id), label: '•', color: 'var(--text2)' }));
    this._dayMap = this._drawStopsMap('day-map', stops, { line: !!plan });
  },

  // The selected weekday of the weekly schedule, in lesson order.
  _drawWeekMap(){
    const d = state.scheduleDay;
    const slots = ((state.schedule && state.schedule[d]) || []).slice()
      .sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start));
    const stops = this._mergeConsecutiveRouteStops(slots)
      .map((sl, i) => ({ c: state.coords && state.coords[sl.studentId], label: String(i + 1) }));
    this._drawStopsMap('week-map', stops, { line: true });
  },

  // Euros per litre, as the person set it (1.80 until they do).
  fuelPrice(){ const p = Number(state.settings && state.settings.fuelPrice); return p > 0 ? p : 1.8; },

  // Push a job to another day: what does not fit today goes to tomorrow.
  moveJobDay(id, delta){
    const j = (state.jobs||[]).find(x => x.id === id);
    if(!j || !j.date) return;
    j.date = QuickNote._addDays(j.date, delta);
    Storage.saveJobs(state.jobs);
    state.dayPlan = null;
    Toast.show(tf('day_moved_to',{date:this.prettyDate(j.date)}),'success');
    this.renderDayPlanner();
  },

  // Adding a job reuses the student drawer's shell rather than introducing a
  // second one, but the fields are the ones a one-off job actually has: how
  // long it might take, and the window the customer gave you.
  openJobDrawer(id, prefill){
    this._jobAddrPendingCoord = null;
    // A prefill fills the form of a NEW job (from a quick note); it is not a
    // saved job and must not make the save overwrite one.
    const j = id ? (state.jobs||[]).find(x=>x.id===id) : (prefill || null);
    state.editingJobId = id && j ? j.id : null;
    if(!id && prefill && Scheduler.validCoord(prefill._coord)) this._jobAddrPendingCoord = prefill._coord;
    const body = document.getElementById('drawer-student-body');
    const title = document.getElementById('drawer-student-title');
    const saveBtn = document.querySelector('#drawer-student .drawer-footer .btn-primary');
    if(!body || !saveBtn) return;
    const errand = this.isErrands();
    if(title) title.textContent = id && j ? t('day_edit_job') : t(errand ? 'errand_add' : 'day_add_job');
    saveBtn.setAttribute('data-click', 'App.saveJob'); saveBtn.removeAttribute('data-args');

    body.innerHTML = `
      <div class="form-group"><label>${t(errand ? 'errand_name' : 'day_job_name')}</label>
        <input type="text" id="jb-name" value="${esc(j?.name||'')}" placeholder="${esc(t(errand ? 'errand_name_ph' : 'day_job_name_ph'))}"></div>
      <div class="form-group" style="position:relative"><label>${t('student_address_label')}</label>
        <div style="display:flex;gap:6px">
          <input type="text" id="jb-addr" value="${esc(j?.address||'')}" placeholder="${esc(t('form_address_placeholder'))}" autocomplete="off" style="flex:1"
            data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'jb-addr-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'jb-addr-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'jb-addr-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'jb-addr-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('jb-addr-suggest')}">
          <button type="button" class="btn-icon" title="${esc(t('gmaps_find'))}" data-click="App.findInGoogleMaps" data-args="${jsa('jb-addr', 'jb-name')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </button>
          <button type="button" class="btn-icon" title="${esc(t('gps_here'))}" data-click="App.hereNow" data-args="${jsa('jb-addr')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg>
          </button>
          <button type="button" class="btn-icon" title="${t('form_pick_on_map')}" data-click="App.openMapPicker" data-args="${jsa('jb-addr')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
          </button>
        </div>
        <div id="jb-addr-suggest" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:9999;background:var(--bg2);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:220px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div></div>
      ${errand ? '' : `<div class="form-group"><label>${t('form_phone_label')}</label>
        <input type="tel" id="jb-phone" value="${esc(j?.phone||'')}" placeholder="${esc(t('form_phone_ph'))}" autocomplete="tel"></div>
      <div class="form-group"><label>${getLabels().session}</label>
        <select id="jb-service">${getSubjects().map(sub=>
          `<option value="${esc(sub)}" ${j?.service===sub?'selected':''}>${esc(subjectLabel(sub))}</option>`).join('')}</select></div>`}
      <div class="form-row">
        <div class="form-group" style="margin:0"><label>${t('day_dur_min')}</label>
          <input type="number" id="jb-dmin" min="5" max="600" step="5" value="${Number(j?.durationMin)||60}"></div>
        <div class="form-group" style="margin:0"><label>${t('day_dur_max')}</label>
          <input type="number" id="jb-dmax" min="0" max="600" step="5" value="${Number(j?.durationMax)||''}"
                 placeholder="${esc(t('day_dur_max_ph'))}"></div>
      </div>
      <div class="form-group" style="margin-top:14px"><label>${t('day_window')}</label>
        <div class="form-row">
          <div class="form-group" style="margin:0"><input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="jb-wfrom" value="${esc(j?.window?.start||'')}"></div>
          <div class="form-group" style="margin:0"><input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="jb-wto" value="${esc(j?.window?.end||'')}"></div>
        </div>
        <p style="font-size:14px;color:var(--text3);margin-top:4px">${esc(t('day_window_hint'))}</p>
      </div>
      <div class="form-group" style="margin-top:14px"><label>${t('student_notes_label')}</label>
        <textarea id="jb-notes">${esc(j?.notes||'')}</textarea></div>
    `;
    document.getElementById('drawer-student-overlay')?.classList.add('open');
  },

  saveJob(){
    const name = document.getElementById('jb-name')?.value?.trim();
    if(!name){ Toast.show(t('toast_enter_fullname'),'error'); return; }
    const addr = document.getElementById('jb-addr')?.value?.trim() || '';
    const lo = Number(document.getElementById('jb-dmin')?.value) || 60;
    const hiRaw = Number(document.getElementById('jb-dmax')?.value) || 0;
    const wf = document.getElementById('jb-wfrom')?.value || '';
    const wt = document.getElementById('jb-wto')?.value || '';
    if(wf && wt && Scheduler.toMin(wt) <= Scheduler.toMin(wf)){
      Toast.show(t('day_window_invalid'),'error'); return;
    }
    const job = {
      id: state.editingJobId || ('j'+Date.now()),
      date: state.planDate || this.todayISO(),
      name, address: addr,
      phone: document.getElementById('jb-phone')?.value?.trim() || '',
      service: document.getElementById('jb-service')?.value || '',
      durationMin: lo,
      // A max below the min is not a range, it is a typo.
      durationMax: hiRaw > lo ? hiRaw : 0,
      window: (wf && wt) ? { start: wf, end: wt } : null,
      notes: document.getElementById('jb-notes')?.value || '',
      done: false,
    };
    if(this.isErrands()) job.kind = 'errand';
    const idx = (state.jobs||[]).findIndex(x=>x.id===job.id);
    // A new address makes the stored position WRONG, not merely old. It used to
    // stay until a background lookup replaced it — and if that lookup failed,
    // the job was planned at the place it used to be.
    const prevAddr = idx >= 0 ? (state.jobs[idx].address || '') : null;
    if(prevAddr !== addr) delete state.coords[job.id];
    // A position the user picked (from the list or the map) is the answer, not
    // something to look up again. Typing after picking clears it (onAddrInput).
    const picked = this._jobAddrPendingCoord;
    this._jobAddrPendingCoord = null;
    if(addr && Scheduler.validCoord(picked)) state.coords[job.id] = picked;
    if(idx >= 0) state.jobs[idx] = { ...state.jobs[idx], ...job };
    else (state.jobs = state.jobs||[]).push(job);
    Storage.saveJobs(state.jobs);

    // The plan was made for a different set of jobs, so it no longer describes
    // this day. Showing it beside a changed list would be a lie.
    state.dayPlan = null;
    state.editingJobId = null;
    Storage.saveCoords(state.coords);
    if(addr && !Scheduler.validCoord(state.coords[job.id]))
      this._geocodeOne(addr).then(c=>{
        // Only if the address is still the one that was asked about: a second
        // edit may have replaced it while this was on its way.
        const now = (state.jobs||[]).find(x=>x.id===job.id);
        if(Scheduler.validCoord(c) && now && now.address === addr){
          state.coords[job.id]=c; Storage.saveCoords(state.coords);
        }
      }).catch(()=>{});
    this.closeStudentDrawer();
    this.renderDayPlanner();
  },

  jobDurationLabel(j){
    const lo = Number(j.durationMin)||Number(j.duration)||60;
    const hi = Number(j.durationMax)||0;
    return hi && hi>lo ? `${lo}–${hi}${t('unit_min')}` : `${lo}${t('unit_min')}`;
  },

  prettyDate(iso){
    const d = new Date(iso+'T12:00:00');
    return Number.isNaN(d.getTime()) ? iso
      : `${DAYS_FULL[Scheduler.weekdayOf(iso)]||''} ${d.getDate()}/${d.getMonth()+1}`;
  },

  shiftDate(days){
    const d = new Date((state.planDate||this.todayISO())+'T12:00:00');
    d.setDate(d.getDate()+days);
    return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,10);
  },

  // An open or closed fold is remembered while the app is open.
  rememberFold(key, el){ if(key === 'unplacedOpen' || key === 'settingsMoreOpen') state[key] = !!(el && el.open); },
  setPlanDay(offset){ this.setPlanDate(offset ? this.shiftDate(offset) : this.todayISO()); },
  openRouteOfDay(){ state.routeDay = state.scheduleDay; this.nav('route'); },
  backFromRoute(){ state.scheduleDay = state.routeDay; state.weekOpen = state.routeDay; this.nav('schedule'); },
  backToDayChooser(){ this.openDayChooser(state._dayChooser && state._dayChooser.ref); },
  setPlanDate(iso){
    if(!iso) return;
    state.planDate = iso;
    // A plan belongs to the date it was made for; showing yesterday's beside
    // today's list would be worse than showing none.
    if(state.dayPlan && state.dayPlan.date !== iso) state.dayPlan = null;
    this.renderDayPlanner();
  },

  /**
   * One address to a position, by the same rule the weekly run uses: HERE when
   * it is reachable (own key or the proxy), Nominatim otherwise. The day planner
   * used Nominatim alone, even with HERE available.
   */
  async _geocodeOne(addr){
    if(!addr) return Promise.resolve(null);
    if(hereAvailable()){
      let c=null;
      try{ c=await Router.geocodeHere(addr,getHereKey()); }catch(e){ c=null; }
      if(c) return c;
      return Router.geocodeNominatim(addr);
    }
    // Without HERE, the one shared door (which is Nominatim then).
    return Router.geocode(addr);
  },

  /**
   * Make sure the home and every job of the day has a position BEFORE planning.
   * Saving a job geocodes it in the background and the result is never checked,
   * so a lookup that failed or had not landed yet left the job with none.
   * Returns which of them still have no position after trying.
   */
  async _ensureDayCoords(date){
    try{ await this.refreshGoogleCoords(); }catch(e){}
    const missing = [];
    const need = [];
    if(!Scheduler.validCoord(state.coords['home']))
      need.push({ id: 'home', addr: state.settings.homeAddress || 'Πλατεία Γεωργίου 1, Πάτρα' });
    for(const j of this.jobsFor(date))
      if(j.address && !Scheduler.validCoord(state.coords[j.id])) need.push({ id: j.id, addr: j.address });

    for(let i = 0; i < need.length; i++){
      const { id, addr } = need[i];
      let c = null;
      try{ c = await this._geocodeOne(addr); }catch(e){ console.warn('geocode failed for', id, e); }
      if(Scheduler.validCoord(c)) state.coords[id] = c; else missing.push(id);
      // Nominatim's public server asks for about one request a second; HERE and
      // the proxy do not.
      if(!hereAvailable() && i < need.length - 1) await new Promise(r => setTimeout(r, 1100));
    }
    if(need.length) Storage.saveCoords(state.coords);
    return { missing, homeOk: Scheduler.validCoord(state.coords['home']) };
  },

  /** The next moment that weekday and hour occur, so HERE is asked about a future moment. */
  _departureFor(dateISO, hour){
    const d = new Date(dateISO + 'T00:00:00');
    if(Number.isNaN(d.getTime())) return new Date();
    d.setHours(hour, 0, 0, 0);
    const now = new Date();
    while(d < now) d.setDate(d.getDate() + 7);
    return d;
  },

  /**
   * Road times and distances for the day's jobs.
   *
   * The day planner used to go without: its jobs are not in the weekly matrix,
   * so every leg between two of them was a straight line at 25 km/h. No road,
   * no traffic, and none of the correction for OSRM's optimistic times.
   *
   * Returns where the figures came from — 'here', 'osrm', or 'estimate' when
   * neither answered — so the screen can say so rather than let a straight
   * line pass for a route.
   */
  async loadDayMatrix(date){
    state.dayMatrixPeak = null; state.dayMatrixOffPeak = null;
    const jobs = this.jobsFor(date).filter(j => Scheduler.validCoord(state.coords[j.id]));
    const home = state.coords['home'];
    if(!Scheduler.validCoord(home) || !jobs.length) return 'estimate';
    const ids = ['home', ...jobs.map(j => j.id)];
    const pts = ids.map(id => state.coords[id]);
    const shape = (m) => ({ durations: m.durations, distances: m.distances, coordIds: ids });

    try{
      if(hereAvailable()){
        const key = getHereKey();
        const peak = await Router.getHereMatrix(pts, key, this._departureFor(date, 17).toISOString());
        const off  = await Router.getHereMatrix(pts, key, this._departureFor(date, 11).toISOString());
        state.dayMatrixPeak = shape(peak); state.dayMatrixOffPeak = shape(off);
        return 'here';
      }
    }catch(e){ console.warn('HERE matrix for the day failed, trying OSRM', e); }
    try{
      const m = await Router.getMatrix(pts);
      if(m && m.durations){
        state.dayMatrixPeak = shape(m); state.dayMatrixOffPeak = shape(m);
        return 'osrm';
      }
    }catch(e){ console.warn('OSRM matrix for the day failed', e); }
    return 'estimate';
  },

  async planTheDay(opts){
    const render = !(opts && opts.render === false);
    const date = state.planDate || this.todayISO();
    if(!this.jobsFor(date).length){ Toast.show(t('day_nothing_to_plan'),'info'); return; }
    Toast.show(t('day_planning'),'info');
    try{
      const geo = await this._ensureDayCoords(date);
      if(!geo.homeOk){ Toast.show(t('day_home_missing'),'error',8000); return; }
      const source = await this.loadDayMatrix(date);
      const errand = this.isErrands();
      const plan = await Scheduler.planDay(this.jobsFor(date), state.settings, state.coords, date,
        { hours: this.dateHoursFor(date), errand });
      if(plan){ plan.timesFrom = source; plan.errand = errand; }
      if(plan && plan.before && plan.after)
        this.recordSavings('day', date + '|' + (errand ? 'errands' : 'day'), { kind: plan.before.kind, before: plan.before, after: plan.after });
      state.dayPlan = plan;
      if(render) this.renderDayPlanner();
      if(plan.unplanned.length) Toast.show(tf('day_unplanned',{n:plan.unplanned.length}),'error',7000);
      else Toast.show(tf(plan.stops.length === 1 ? 'day_planned_ok_one' : 'day_planned_ok',{n:plan.stops.length, km:plan.km.toFixed(1)}),'success');
    }catch(e){
      console.error('planDay failed', e);
      Toast.show(tf('toast_scheduler_failed',{reason:e.message||'—'}),'error',9000);
    }
  },

  // This date's own hours: what was typed for it, else the weekly hours for
  // that weekday, else the same stand-in the planner uses.
  // ONE set of working hours per weekday: Settings → dayHours. Day, Week,
  // Obligations and Settings all read it here, and editing the hours in the
  // day view writes it there. Per-date copies (and a separate 09:00–20:00 for
  // obligations) used to drift apart: Settings 15:00–21:00 while the same
  // Friday showed 20:00–21:00 in Day and 09:00–20:00 in Obligations.
  dateHoursFor(date){
    const h = Scheduler.hoursForDay(state.settings, Scheduler.weekdayOf(date));
    return { start: h.start, end: h.end };
  },

  setDateHours(){
    const date = state.planDate || this.todayISO();
    const start = this.normTime(document.getElementById('day-h-from')?.value || '');
    const end = this.normTime(document.getElementById('day-h-to')?.value || '');
    if(!start || !end || Scheduler.toMin(end) <= Scheduler.toMin(start)){
      Toast.show(t('day_hours_invalid'),'error');
      this.renderDayPlanner();
      return;
    }
    const d = Scheduler.weekdayOf(date);
    if(!(state.settings.workDays || []).includes(d)){
      state.settings.workDays = [...(state.settings.workDays || []), d].sort((a, b) => a - b);
    }
    this.setDayIntervals(d, [{ start, end }]);
    if(state.settings.dateHours) delete state.settings.dateHours;
    Storage.saveSettings(state.settings);
    try{ this.reapplyWorkingHours([d]); }catch(e){}
    state._scheduleStale = true;
    state.dayPlan = null;
    Toast.show(tf('day_hours_saved_weekday', { day: DAYS_FULL[d] || '', from: start, to: end }), 'success');
    this.renderDayPlanner();
  },

  // Somewhere the person has already been, by what they called it. A new note
  // for "dentist" needs no address the second time.
  rememberedPlace(name){
    const key = normalizeSearchText(name).trim();
    if(!key) return null;
    const pools = [...(state.jobs || []).slice().reverse(), ...(state.students || [])];
    for(const x of pools){
      if(normalizeSearchText(x.name || '').trim() !== key || !x.address) continue;
      const c = state.coords && state.coords[x.id];
      return { address: x.address, coord: Scheduler.validCoord(c) ? c : null };
    }
    return null;
  },

  quickNoteAdd(){
    const box = document.getElementById('qn-text');
    const text = box ? box.value.trim() : '';
    if(!text) return;
    const known = [...(state.jobs || []).map(j => j.name), ...(state.students || []).map(s => s.name)];
    if(AiAssist.on() && AiAssist.available() && !this._dayAiBusy && text.split(/\s+/).length >= 4){
      this._dayAiBusy = true; if(box) box.disabled = true;
      AiAssist.dayItems(text).then(ai => {
        this._dayAiBusy = false; if(box) box.disabled = false;
        if(ai && ai.length >= 2){ this._addNoteItems(ai); if(box) box.value = ''; }
        else this._quickNoteOne(text, box, known);
      });
      return;
    }
    this._quickNoteOne(text, box, known);
  },
  _quickNoteOne(text, box, known){
    const many = QuickNote.parseMany(text, this.todayISO(), known);
    if(many.length >= 2){ this._addNoteItems(many); if(box) box.value = ''; return; }
    const r = QuickNote.parse(text, this.todayISO());
    if(r.date) state.planDate = r.date;
    const dur = r.durationMin || (this.isErrands() ? 30 : 60);
    const prefill = { name: r.title, durationMin: dur, address: '' };
    if(r.start){
      const end = Scheduler.toMin(r.start) + dur;
      // An exact time is a window exactly as long as the job.
      if(end <= 24*60) prefill.window = { start: r.start, end: Scheduler.toTime(end) };
    }
    const place = this.rememberedPlace(r.title);
    if(place){ prefill.address = place.address; prefill._coord = place.coord; }
    if(box) box.value = '';
    if(r.date) this.renderDayPlanner();
    this.openJobDrawer(null, prefill);
  },

  // Where "κέντρο" in a note points: the town of the home address.
  _homeTown(){
    const parts = String(state.settings.homeAddress || '').split(',').map(x => x.trim()).filter(Boolean);
    for(let i = parts.length - 1; i >= 0; i--) if(!/^\d[\d\s]*$/.test(parts[i]) && !/^(ελλαδα|greece)$/i.test(normalizeSearchText(parts[i]))) return parts[i];
    return '';
  },

  // A note with several things to do becomes several boxes on that day, each
  // editable before anything is planned. Planning is the person's own press.
  _addNoteItems(items, opts){
    const town = this._homeTown();
    const errand = this.isErrands();
    const base = Date.now();
    const added = [];
    items.forEach((it, k) => {
      const date = it.date || state.planDate || this.todayISO();
      const dur = it.durationMin || (errand ? 30 : 60);
      let address = it.place || '';
      let coord = null;
      if(address && QuickNote.CENTRE_WORDS.has(normalizeSearchText(address))) address = town;
      else if(address && town && !normalizeSearchText(address).includes(normalizeSearchText(town))) address = address + ', ' + town;
      if(!address){
        const p = this.rememberedPlace(it.title);
        if(p){ address = p.address; coord = p.coord; }
      }
      const job = { id: 'j' + (base + k), date, name: it.title.charAt(0).toUpperCase() + it.title.slice(1),
        address, phone: '', service: '', durationMin: dur, durationMax: 0, notes: '', done: false,
        window: null };
      if(it.start){
        const end = Scheduler.toMin(it.start) + dur;
        if(end <= 24*60) job.window = { start: it.start, end: Scheduler.toTime(end) };
      }
      if(errand) job.kind = 'errand';
      (state.jobs = state.jobs || []).push(job);
      if(Scheduler.validCoord(coord)) state.coords[job.id] = coord;
      added.push(job);
    });
    Storage.saveJobs(state.jobs); Storage.saveCoords(state.coords);
    state.planDate = added[0].date;
    state.dayPlan = null;
    if(!opts || opts.render !== false) this.renderDayPlanner();
    Toast.show(tf(added.length > 1 ? 'qn_added_many' : 'qn_added_one', { n: added.length, name: added[0].name }), 'success');
    return added;
  },

  // One step up or down in the day's order; Scheduler.reorderDay decides
  // whether that order is possible. The plan is replaced only when it is.
  moveStop(i, dir){
    const plan = state.dayPlan;
    if(!plan) return;
    const r = Scheduler.reorderDay(plan, state.settings, state.coords, i, i + dir);
    if(!r.ok){
      if(r.reason === 'illegal') Toast.show(t('day_move_illegal'),'error',7000);
      return;
    }
    state.dayPlan = r.plan;
    this.renderDayPlanner();
    Toast.show(t('day_moved'),'success');
  },

  openJobInMaps(jobId){
    const j = (state.jobs||[]).find(x=>x.id===jobId);
    if(!j) return;
    const stops = (state.dayPlan && state.dayPlan.stops) || [];
    const i = stops.findIndex(x => x.job && x.job.id === jobId);
    const from = i > 0 ? stops[i-1].job : null;
    this.openLegInMaps(from, j);
  },

  deleteJob(id){
    const j = (state.jobs||[]).find(x=>x.id===id);
    if(!j) return;
    this.confirm(tf('day_delete_title',{name:j.name}), t('day_delete_text'), ()=>{
      state.jobs = state.jobs.filter(x=>x.id!==id);
      delete state.coords[id];
      if(state.dayPlan) state.dayPlan = null;
      Storage.saveJobs(state.jobs); Storage.saveCoords(state.coords);
      this.renderDayPlanner();
    });
  },

  setScheduleMode(mode){
    state.scheduleMode = (mode === 'day' || mode === 'errands') ? mode : 'week';
    this._navActive(state.currentScreen); this.renderSchedule();
  },

  // What each view holds for one date, counted the same way everywhere.
  dateCounts(date){
    const d = Scheduler.weekdayOf(date);
    const appts = ((state.schedule || {})[d] || []).length;
    const all = (state.jobs || []).filter(j => j.date === date);
    const jobs = all.filter(j => j.kind !== 'errand').length, errands = all.length - jobs;
    const [y, mo, da] = String(date).split('-');
    return { appts, jobs, errands, label: (DAYS_FULL[d] || '') + ' ' + Number(da) + '/' + Number(mo) };
  },
  _modeTabsHtml(){
    const m = (state.scheduleMode === 'day' || state.scheduleMode === 'errands') ? state.scheduleMode : 'week';
    const tab = (key, label) => `<button class="day-tab ${m===key?'active':''}" style="flex:1;text-align:center"
      data-click="App.setScheduleMode" data-args="${jsa(jss(key))}">${esc(label)}</button>`;
    // Each tab counts its own kind of thing, for the same date, so the numbers
    // are not expected to be equal: the legend says what each one is.
    const c = this.dateCounts(state.planDate || this.todayISO());
    // Week and Day are in the bottom bar; inside Day, the day's plan and the errands.
    if(m === 'week') return '';
    return `<div style="display:flex;gap:6px;padding:0 16px 6px">
      ${tab('day', t('mode_day'))}${tab('errands', t('mode_errands'))}
    </div>
    <div class="counts-line">${esc(tf('counts_legend', { date: c.label, appts: c.appts, jobs: c.jobs, errands: c.errands }))}
      <details><summary>${esc(t('counts_what'))}</summary><p>${esc(t('counts_defs'))}</p></details></div>`;
  },

  renderSchedule(){
    if(state.scheduleMode === 'day' || state.scheduleMode === 'errands') return this.renderDayPlanner();
    const s = document.getElementById('screen-schedule');
    // schedulerResult is session-only (not persisted), so on a fresh page load
    // recompute the unplaced list live from state.schedule/state.students instead
    const result = state.schedulerResult || { unplaced: this.computeUnplacedLive() };
    const total = state.students.reduce((a,s)=>a+s.lessonsPerWeek,0);
    const placed = Scheduler.countTotal(state.schedule);

    s.innerHTML = `
      <div class="topbar">
        <div class="topbar-inner">
          <div>
            <div class="logo">Route<span>Pal</span></div>
            <div class="topbar-sub">${t('schedule_title')}</div>
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn-icon" data-click="App.printSchedule" title="${t('schedule_export_pdf_title')}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
            </button>
            <button class="btn btn-secondary" data-click="App.runAndNotify" style="padding:8px 12px;font-size:15px">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>
              ${t('schedule_refresh')}
            </button>
          </div>
        </div>
      </div>
      ${this._modeTabsHtml()}
      <div style="padding:0 16px 10px"><button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.openRouteOfDay">${ico('nav', 14)} ${esc(t('nav_route'))} ›</button></div>
            ${state.savings && state.savings.week && (!state.savings.week.after || !state.savings.week.after.key || state.savings.week.after.key === this.scheduleKey()) ? this._weekSavingsHtml(state.savings.week) : ''}
      ${this.renderUnplaced(result.unplaced)}
      ${Notify.bannerHtml()}
      ${this.addressBannerHtml()}
      ${placed > 0 ? `<div style="padding:0 16px 10px"><button class="chip chip-gray" style="border:none;cursor:pointer" data-click="App.exportWeekCalendar">${ico('calendar', 14)} ${esc(t('cal_add_week'))}</button></div>` : ''}
      ${placed > 0 && !this._lockHintSeen() ? `<div class="card-sm" style="margin:0 16px 12px;display:flex;align-items:center;gap:10px;font-size:15px;color:var(--text2)">
        ${ico('lock', 16)}<span style="flex:1">${esc(t('lock_hint'))}</span>
        <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.dismissLockHint">${esc(t('lock_hint_ok'))}</button></div>` : ''}
      <div id="week-ribbon">${this._weekRibbonHtml()}</div>
    `;
    this.renderDaySlots();
    try{ this._drawWeekMap(); }catch(e){}
    try{ this._stripRoll(); }catch(e){ console.warn('strip failed', e); }
  },

  // ── The week as a ribbon ───────────────────────────────────────────────
  // One row per working day: its lessons as blocks along the day, coloured by
  // the area they are in, and its kilometres. Tapping a day opens it in place:
  // where the day goes (area to area), when you are home, and its lessons.

  // The place an address is in: "Δημοτική Ενότητα X" if given, else the last
  // part with letters that is not the country. Street first, place after, is
  // how every geocoder here writes them.
  _placeOf(addr){
    const parts = String(addr || '').split(',').map(x => x.trim()).filter(Boolean);
    const de = parts.find(p => /^(Δημοτική Ενότητα|Δ\.Ε\.|Municipal Unit)\s+/i.test(p));
    if(de) return de.replace(/^(Δημοτική Ενότητα|Δ\.Ε\.|Municipal Unit)\s+/i, '').trim();
    const cands = parts.slice(1).map(p => p.replace(/\d+/g, '').trim())
      .filter(p => p && /\p{L}/u.test(p) && !/^(Ελλάδα|Greece|Hellas|Griechenland|Grèce)$/i.test(p));
    return cands.length ? cands[cands.length - 1] : (parts[0] || '');
  },
  // Areas of everyone on the list, biggest first. Names that differ only in
  // their ending (Πάτρα / Πατρέων, Ρίο / Ρίου) are one area.
  _zones(){
    const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const same = (a, b) => { let i = 0; while(i < a.length && i < b.length && a[i] === b[i]) i++; return i >= 3 && i >= Math.min(a.length, b.length) - 1 || a === b; };
    const groups = [];
    const byId = {};
    for(const st of (state.students || [])){
      const name = this._placeOf(st.address); if(!name) continue;
      const k = norm(name);
      let g = groups.find(g => same(g.key, k));
      if(!g){ g = { key: k, names: {}, ids: [] }; groups.push(g); }
      g.names[name] = (g.names[name] || 0) + 1; g.ids.push(st.id);
    }
    groups.sort((a, b) => b.ids.length - a.ids.length);
    const colours = ['var(--green)', 'var(--blue)', 'var(--accent3)', '#ec4899', '#06b6d4'];
    groups.forEach((g, i) => {
      g.name = Object.entries(g.names).sort((a, b) => b[1] - a[1])[0][0];
      g.colour = colours[i] || 'var(--text3)';
      for(const id of g.ids) byId[id] = g;
    });
    return { list: groups, byId };
  },
  _weekRibbonHtml(){
    const Z = this._zones(), many = Z.list.length > 1;
    const days = state.settings.workDays || [];
    const sorted = (d) => [...(state.schedule[d] || [])].sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start));
    let lo = 24 * 60, hi = 0;
    for(const d of days) for(const sl of (state.schedule[d] || [])){ lo = Math.min(lo, Scheduler.toMin(sl.start)); hi = Math.max(hi, Scheduler.toMin(sl.end)); }
    if(hi <= lo){ lo = 14 * 60; hi = 22 * 60; }
    lo = Math.floor(lo / 60) * 60; hi = Math.ceil(hi / 60) * 60;
    const pct = (m) => ((m - lo) / (hi - lo) * 100).toFixed(2);
    const zoneOf = (sl) => Z.byId[sl.studentId] || null;
    const open = state.weekOpen === undefined ? null : state.weekOpen;
    const hours = []; for(let h = lo; h <= hi; h += 120) hours.push(h);
    const legend = many ? `<div class="wk-legend">${Z.list.slice(0, 5).map(g => `<span><i style="background:${g.colour}"></i>${esc(g.name)}</span>`).join('')}</div>` : '';
    const rows = days.map(d => {
      const sl = sorted(d), isOpen = open === d;
      const km = sl.length ? Scheduler.dayKm(sl, d, state.settings) : 0;
      const bar = sl.map(x => { const z = zoneOf(x);
        return `<i style="left:${pct(Scheduler.toMin(x.start))}%;width:calc(${(pct(Scheduler.toMin(x.end)) - pct(Scheduler.toMin(x.start))).toFixed(2)}% - 2px);background:${many && z ? z.colour : 'var(--green)'}"></i>`; }).join('');
      let body = '';
      if(isOpen){
        const path = [];
        for(const x of sl){ const z = zoneOf(x); const n = z ? z.name : '—'; if(path[path.length - 1] !== n) path.push(n); }
        const last = sl[sl.length - 1];
        let home = '';
        if(last){ const back = Scheduler.travelEstMin(last.studentId, last.address, 'home', state.settings.homeAddress || '', d, Scheduler.toMin(last.end));
          home = Scheduler.toTime(Scheduler.toMin(last.end) + back); }
        const chip = (n) => { const g = Z.list.find(g => g.name === n); const c = g ? g.colour : 'var(--text3)';
          return `<span class="wk-zone" style="color:${c};background:color-mix(in srgb, ${c} 14%, transparent)">${esc(n)}</span>`; };
        body = `<div class="wk-body">
          ${sl.length ? `<div class="wk-path">${many ? path.map(chip).join('<span class="wk-arrow">→</span>') : ''}
            ${home ? `<span class="wk-home">${esc(t('wk_home_at'))} ${esc(home)}</span>` : ''}</div>` : ''}
          <div id="day-slots"></div></div>`;
      }
      return `<div class="wk-row${isOpen ? ' open' : ''}${sl.length ? ' has-lessons' : ''}">
        <div class="wk-head day-tab${isOpen ? ' active' : ''}" role="button" tabindex="0" data-click="App.toggleWeekDay" data-args="${jsa(d)}"
             data-dragover="UI.dragOn" data-dragover-args="${jsa(UI_EVENT, UI_EL)}"
             data-dragleave="UI.dragOff" data-dragleave-args="${jsa(UI_EL)}"
             data-drop="UI.dragOff|App._onDayTabDrop" data-drop-args="${jsaa([UI_EL], [UI_EVENT, d])}">
          <b class="wk-day">${DAYS[d]}</b>
          <span class="wk-bar">${bar}</span>
          <span class="wk-km">${sl.length ? km.toFixed(1) + ' km' : '—'}</span>
        </div>${body}</div>`;
    }).join('');
    return `<div class="wk-axis"><span></span><span class="wk-ticks">${hours.map(h => `<em style="left:${pct(h)}%">${h / 60}:00</em>`).join('')}</span><span></span></div>
      ${rows}${legend}
      <div class="wk-map-wrap"><div class="wk-map-cap">${esc(DAYS[state.scheduleDay] || '')}</div><div id="week-map" class="wk-map"></div></div>`;
  },
  // Tap a day: open it, or close it if it is the open one. With a lesson
  // picked up (tap-to-move), the tap means "move it here", as the tabs did.
  toggleWeekDay(d){
    const cur = state.weekOpen === undefined ? null : state.weekOpen;
    if(!_drag && cur === d){
      state.weekOpen = null;
      const rib = document.getElementById('week-ribbon');
      if(rib){ rib.innerHTML = this._weekRibbonHtml(); try{ this._drawWeekMap(); }catch(e){} }
      return;
    }
    this.switchDay(d);
  },

  switchDay(d){
    // If a lesson is currently "picked up" (tap-to-move, the touch-friendly
    // alternative to drag-and-drop — see _onSlotTap), tapping a day tab means
    // "move it here", not "just look at this day".
    if(_drag){
      this._performSlotMoveToDay(_drag.day, _drag.slot, d);
      _drag = null;
      document.querySelectorAll('.slot-block.drag-picked').forEach(el=>el.classList.remove('drag-picked'));
      return;
    }
    state.scheduleDay = d;
    state.weekOpen = d;
    const rib = document.getElementById('week-ribbon');
    if(rib){ rib.innerHTML = this._weekRibbonHtml(); try{ this._drawWeekMap(); }catch(e){} }
    this.renderDaySlots();
    // The map shows the chosen day: it has to follow the tab.
  },

  // Touch-friendly alternative to native HTML5 drag-and-drop, which only
  // works with a mouse — iOS/Android touch events never fire dragstart/drop
  // at all, so on a phone the drag handles simply did nothing. Tap a lesson
  // to "pick it up", then tap another lesson (swap times) or a day tab
  // (move there) to complete it; tap the same lesson again to cancel.
  _onSlotTap(e, day, idx){
    const slots = [...(state.schedule[day]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const slot = slots[idx];
    if(!slot) return;
    if(!_drag){
      _drag = {day, idx, slot};
      document.querySelectorAll('.slot-block.drag-picked').forEach(el=>el.classList.remove('drag-picked'));
      e.currentTarget.classList.add('drag-picked');
      Toast.show(tf('toast_slot_picked',{name:slot.studentName}), 'info', 6000,
        { label: t('rs_other_day'), run: () => {
          _drag = null;
          document.querySelectorAll('.slot-block.drag-picked').forEach(el=>el.classList.remove('drag-picked'));
          this.openDayChooser({ studentId: slot.studentId, day, start: slot.start });
        } });
      return;
    }
    if(_drag.day===day && _drag.idx===idx){
      _drag = null;
      e.currentTarget.classList.remove('drag-picked');
      return;
    }
    this._performSlotSwap(_drag.day, _drag.idx, day, idx);
    _drag = null;
    document.querySelectorAll('.slot-block.drag-picked').forEach(el=>el.classList.remove('drag-picked'));
  },

  // Shared by both the native-drag drop handler (desktop mouse) and the
  // tap-to-pick flow (touch) — swaps the two slots' times.
  _performSlotSwap(srcDay, srcIdx, targetDay, targetIdx){
    const srcSlots = [...(state.schedule[srcDay]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const tgtSlots = [...(state.schedule[targetDay]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    if(srcDay===targetDay && srcIdx===targetIdx) return;
    const sameDay = String(srcDay) === String(targetDay);
    // The real objects in state.schedule, not the sorted copies — positions are
    // matched by identity below.
    const srcSlot0 = srcSlots[srcIdx];
    const tgtSlot0 = tgtSlots[targetIdx];
    if(!srcSlot0 || !tgtSlot0) return;

    // The two lessons trade places in the day's order, and then the whole day
    // is timed again from scratch.
    //
    // The times of course change — that is the point. What does not work is
    // each lesson simply taking over the other's start time, which is what
    // this used to do: that only holds when both are the same length. Put a
    // 90-minute lesson where a 60-minute one was and it runs into the next
    // lesson, so the swap was refused even though the day had plenty of room
    // and merely needed the rest of it shifted along. Recomputing the day
    // handles any mix of lengths, and works across days too.
    const srcOrder = state.schedule[srcDay].slice()
      .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const tgtOrder = sameDay ? srcOrder : state.schedule[targetDay].slice()
      .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const srcPos = srcOrder.findIndex(x=>x===srcSlot0);
    const tgtPos = tgtOrder.findIndex(x=>x===tgtSlot0);
    if(srcPos<0 || tgtPos<0) return;

    const trial = {};
    for(const d of Object.keys(state.schedule)) trial[d] = state.schedule[d].slice();
    if(sameDay){
      const day = trial[srcDay].slice()
        .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
      [day[srcPos], day[tgtPos]] = [day[tgtPos], day[srcPos]];
      trial[srcDay] = day;
    } else {
      const a2 = trial[srcDay].slice().sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
      const b2 = trial[targetDay].slice().sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
      a2[srcPos] = tgtSlot0;
      b2[tgtPos] = srcSlot0;
      trial[srcDay] = a2; trial[targetDay] = b2;
    }

    // Re-lay out every day the swap touched. null means it cannot be done
    // legally at all — reject rather than apply half of it.
    const touched = sameDay ? [srcDay] : [srcDay, targetDay];
    for(const d of touched){
      const laid = Scheduler.relayoutDay(trial[d], Number(d), state.students, state.settings);
      if(!laid){
        if(!this.openRescheduleOptions({studentId:srcSlot0.studentId, day:srcDay, start:srcSlot0.start}, targetDay, tgtSlot0.start))
          Toast.show(tf('toast_swap_blocked',{reason:t('swap_reason_no_room')}),'error',6000);
        return;
      }
      trial[d] = laid;
    }

    // The two lessons traded places, and that can leave a hole: the one now in
    // front may not be free until late, and the lessons behind it wait for it.
    // Gather the touched days up again, with the pair frozen — the point of a
    // swap is that they trade places, and a tidy-up that put them back would
    // undo it. Everyone else is free to move up into the hole.
    Scheduler.gatherDays(trial, state.students, state.settings, touched,
      new Set([srcSlot0.studentId, tgtSlot0.studentId]));

    // Only problems this swap INTRODUCES may block it, judged by
    // verifySchedule — the SAME rule set the scheduler holds itself to,
    // rather than a second, partial copy of the rules living here. That copy
    // was wrong in the worst direction: its overlap check took only the slot
    // being moved off the board, found the other one still sitting at the time
    // being moved into, and reported a clash. Every same-day swap was refused.
    // It also checked nothing about blocked times or travel.
    let introduced = [];
    try{
      // With fixed hours at another place as stops, so a swap that leaves no
      // time to get to the tutoring centre is refused like any other clash.
      const before = new Set(Scheduler.verifyWithFixed(state.schedule, state.students, state.settings));
      introduced = Scheduler.verifyWithFixed(trial, state.students, state.settings)
        .filter(issue => !before.has(issue));
    }catch(e){ introduced = []; }
    if(introduced.length){
      if(!this.openRescheduleOptions({studentId:srcSlot0.studentId, day:srcDay, start:srcSlot0.start}, targetDay, tgtSlot0.start))
        Toast.show(tf('toast_swap_blocked',{reason:introduced[0]}),'error',6000);
      return;
    }

    for(const d of touched) state.schedule[d] = trial[d];
    Storage.saveSchedule(state.schedule);
    this.renderSchedule();
    this.renderHome();
  },


  // Shared by both the native-drag day-tab drop handler (desktop mouse) and
  // the tap-to-pick flow (touch) — moves a slot to a different day, finding
  // it a genuinely valid new time on that day.
  _performSlotMoveToDay(srcDay, srcSlot, targetDay){
    if(srcDay===targetDay) return;
    const existing = state.schedule[targetDay]||[];
    const student = state.students.find(s=>s.id===srcSlot.studentId);
    if(!student) return;
    // Diagnose WHY it doesn't fit, so the message names the student and the
    // actual reason instead of a generic "no free time" — the same move can
    // fail because the day is off for them, they're already booked that day,
    // or the day just happens to be full; each deserves a different message.
    const av = student.availability && student.availability[targetDay];
    if(!av || !av.on){
      Toast.show(tf('toast_move_no_availability',{name:student.name, day:DAYS_FULL[targetDay]}),'error');
      return;
    }
    if(existing.some(s=>s.studentId===student.id)){
      Toast.show(tf('toast_move_already_booked',{name:student.name, day:DAYS_FULL[targetDay]}),'error');
      return;
    }
    const newTime = Scheduler.findSlotFixed(student, targetDay, existing, state.settings, srcSlot.duration);
    if(!newTime){
      // Instead of a bare refusal: ways to make it fit, if there are any.
      if(!this.openRescheduleOptions({studentId:srcSlot.studentId, day:srcDay, start:srcSlot.start}, targetDay, null))
        Toast.show(tf('toast_move_no_room',{name:student.name, day:DAYS_FULL[targetDay]}),'error');
      return;
    }
    const snapshot = JSON.parse(JSON.stringify(state.schedule));
    let before = null; try{ before = new Set(Scheduler.verifyWithFixed(state.schedule, state.students, state.settings)); }catch(e){}
    const srcArrIdx = state.schedule[srcDay].findIndex(s=>s.studentId===srcSlot.studentId && s.start===srcSlot.start);
    if(srcArrIdx>=0) state.schedule[srcDay].splice(srcArrIdx,1);
    if(!state.schedule[targetDay]) state.schedule[targetDay]=[];
    state.schedule[targetDay].push({...srcSlot, start: newTime.start, end: newTime.end});
    // splice() above left a hole where the lesson was, and nothing closed it:
    // the day it came FROM kept its gap until the next full recalculation.
    // Gather both days, the moved lesson staying where the user put it.
    Scheduler.gatherDays(state.schedule, state.students, state.settings,
      [srcDay, targetDay], new Set([student.id]));
    // No time left to reach fixed hours at another place: put it back and say why.
    if(before){
      let added = [];
      try{ added = Scheduler.verifyWithFixed(state.schedule, state.students, state.settings).filter(x => !before.has(x)); }catch(e){}
      if(added.length){ state.schedule = snapshot; Toast.show(tf('toast_swap_blocked',{reason:added[0]}),'error',6000); return; }
    }
    Storage.saveSchedule(state.schedule);
    this.renderSchedule();
    this.renderHome();
  },

  // ---- SMART RESCHEDULING: the panel ----------------------------------
  // Called where a move was refused. Shows the ways Scheduler found to make it
  // fit and returns true; returns false when there is nothing to offer, so the
  // caller keeps its own message. Nothing is changed until a button is pressed.
  openRescheduleOptions(ref, targetDay, targetTime){
    let res;
    try{
      res = Scheduler.findRescheduleOptions(state.schedule, state.students, state.settings, ref, targetDay, targetTime);
      // Nothing simple: try re-planning that one day (level 4).
      if(res && !res.options.length && !res.notes.some(n => ['day_off','unavailable','already','not_movable','multi_block','no_lesson'].includes(n)))
        res.options = Scheduler.replanDayOptions(state.schedule, state.students, state.settings, ref, targetDay, targetTime);
      if(res && !res.options.length && !res.notes.some(n => ['day_off','already','not_movable','multi_block','no_lesson'].includes(n)))
        res.options = Scheduler.forceDayOptions(state.schedule, state.students, state.settings, ref, targetDay);
      if(res && !res.options.length && !res.notes.some(n => ['day_off','unavailable','already','not_movable','multi_block','no_lesson'].includes(n)))
        res.options = Scheduler.bumpDayOptions(state.schedule, state.students, state.settings, ref, targetDay);
    }catch(e){ console.warn('reschedule options failed', e); return false; }
    if(!res || !res.options.length) return false;
    state._reschedule = { res };
    const st = state.students.find(x => x.id === res.ref.studentId);
    const name = (st && st.name) || '';
    const target = (DAYS_FULL[res.targetDay] || '') + (res.targetTime ? ' ' + res.targetTime : '');
    document.getElementById('rs-title').textContent = t('rs_title');
    document.getElementById('rs-hint').textContent = tf('rs_hint', { name, target });
    document.getElementById('rs-cancel-btn').textContent = t('btn_cancel');
    document.getElementById('rs-list').innerHTML = this._rsOptionsHtml(res.options);
    document.getElementById('rs-overlay').classList.add('open');
    return true;
  },

  // The option cards, shared by the refused-move panel and the day chooser.
  _rsOptionsHtml(options){
    const kindText = (o) => {
      if(o.kind === 'swap') return tf('rs_kind_swap', { name: o.partner.name });
      if(o.kind === 'shift') return tf(o.shiftMin < 0 ? 'rs_kind_shift_earlier' : 'rs_kind_shift_later',
        { name: o.partner.name, min: Math.abs(o.shiftMin) });
      if(o.kind === 'replan') return tf('rs_kind_replan', { n: o.moves.length - 1 });
      if(o.kind === 'bump') return tf('rs_kind_bump', { list: o.bumped.join(', ') });
      if(o.kind === 'force' && o.swapWith && o.moves.length === 2) return tf('rs_kind_swap', { name: o.swapWith });
      if(o.kind === 'force' && o.swapWith) return tf('rs_kind_force_swap', { name: o.swapWith, n: o.moves.length - 2 });
      if(o.kind === 'force') return o.moves.length > 1 ? tf('rs_kind_force', { n: o.moves.length - 1 }) : t('rs_kind_force_alone');
      return t('rs_kind_relocate');
    };
    const deltaText = (n) => n > 0 ? tf('rs_delta_plus', { n }) : n < 0 ? tf('rs_delta_minus', { n: -n }) : t('rs_delta_zero');
    const shiftText = (m) => m.shiftMin ? ` (${tf('rs_shift_by', { min: Math.abs(m.shiftMin), dir: t(m.shiftMin < 0 ? 'rs_dir_earlier' : 'rs_dir_later') })})` : '';
    return options.map((o, i) => `
      <div class="card-sm" style="margin-bottom:8px;padding:10px 12px;text-align:left">
        <div style="font-weight:600">${esc(kindText(o))}</div>
        ${this._rsTimelineHtml(o.moves[0].toDay, o)}
        ${o.moves.map(m => `<div style="font-size:15px;margin-top:3px">${esc(m.toDay == null ? tf('rs_line_bumped', { name: m.name }) : tf('rs_line',
          { name: m.name, day: DAYS_FULL[m.toDay] || '', from: m.toStart, to: m.toEnd }) + shiftText(m))}</div>`).join('')}
        ${o.recalc ? `<div style="font-size:14px;margin-top:4px;color:var(--text3)">${esc(t('rs_bump_note'))}</div>` : ''}
        ${o.displacedMin ? `<div style="font-size:14px;margin-top:4px;color:var(--text3)">${esc(tf('rs_moved_total', { n: o.displacedMin }))}</div>` : ''}
        ${o.relax ? `<div style="font-size:14px;margin-top:4px;color:var(--red)">⚠ ${esc(tf('rs_force_outside', { name: o.moves[0].name, from: o.moves[0].toStart, to: o.moves[0].toEnd }))}</div>` : ''}
        ${o.kind === 'force' && (o.touchedDays || []).length > 2 ? `<div style="font-size:14px;margin-top:4px;color:var(--red)">${esc(tf('rs_force_days', { n: o.touchedDays.length - 2 }))}</div>` : ''}
        ${(o.unlocked || []).length ? `<div style="font-size:14px;margin-top:4px;color:var(--red)">🔓 ${esc(tf('rs_force_unlock', { list: o.unlocked.join(', ') }))}</div>` : ''}
        ${(o.spacing || []).map(v => `<div style="font-size:14px;margin-top:4px;color:var(--orange,#c2410c)">⚠ ${esc(tf('rs_spacing_warn',
          { name: v.name, days: v.days.map(d => DAYS_FULL[d] || '').join('–') }))}</div>`).join('')}
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px">
          <span style="font-size:14px;font-weight:600;color:${o.deltaTravelMin < 0 ? 'var(--green)' : 'var(--text3)'}">${o.recalc ? '' : esc(deltaText(o.deltaTravelMin))}</span>
          <button class="btn btn-primary" style="padding:6px 14px" data-click="App.applyRescheduleOption" data-args="${jsa(i)}">${esc(t('rs_apply'))}</button>
        </div>
      </div>`).join('');
  },

  // A day as a bar from its first to its last hour: the lessons that stay in
  // grey, the ones the option moves at their new place in the option's
  // colour. Without an option it just shows the day as it is.
  _rsTimelineHtml(day, option){
    const dh = state.settings.dayHours && state.settings.dayHours[day];
    if(!dh) return '';
    const lo = Scheduler.toMin(dh.start), hi = Math.max(lo + 60, Scheduler.toMin(dh.end));
    const col = { 1: 'var(--green)', 2: 'var(--yellow,#ca8a04)', 3: 'var(--yellow,#ca8a04)', 4: 'var(--orange,#d97706)', 5: 'var(--red)' };
    const moved = new Set(((option && option.moves) || []).map(m => m.studentId + '|' + m.fromDay + '|' + Scheduler.toMin(m.fromStart)));
    const blocks = [];
    for(const sl of (state.schedule[day] || [])){
      if(moved.has(sl.studentId + '|' + day + '|' + Scheduler.toMin(sl.start))) continue;
      blocks.push({ s: Scheduler.toMin(sl.start), e: Scheduler.toMin(sl.end), c: 'var(--text3)', n: sl.studentName || '', dim: true });
    }
    for(const m of ((option && option.moves) || []).filter(m => Number(m.toDay) === Number(day)))
      blocks.push({ s: Scheduler.toMin(m.toStart), e: Scheduler.toMin(m.toEnd),
        c: m.role === 'primary' ? (col[option.level] || 'var(--green)') : 'var(--blue)', n: m.name, strong: m.role === 'primary' });
    const pct = (x) => Math.max(0, Math.min(100, (x - lo) / (hi - lo) * 100));
    return `<div style="position:relative;height:18px;border-radius:6px;background:var(--bg3);margin:6px 0 2px;overflow:hidden" aria-hidden="true">
      ${blocks.map(b => `<div title="${esc(b.n)} ${Scheduler.toTime(b.s)}–${Scheduler.toTime(b.e)}" style="position:absolute;top:${b.strong ? 0 : 3}px;bottom:${b.strong ? 0 : 3}px;left:${pct(b.s)}%;width:${Math.max(1.5, pct(b.e) - pct(b.s))}%;background:${b.c};border-radius:4px;opacity:${b.strong ? 1 : b.dim ? .35 : .85}"></div>`).join('')}
    </div>
    <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--text3)"><span>${esc(dh.start)}</span><span>${esc(dh.end)}</span></div>`;
  },

  // ---- MOVE TO ANOTHER DAY: every day at a glance ----------------------
  // Green = fits in a gap, yellow = a swap or a 15-30' nudge, orange = the
  // day is re-planned, grey = not possible. ⚠ when every way puts someone on
  // two days in a row.
  openDayChooser(ref){
    let rows;
    try{ rows = Scheduler.dayChoices(state.schedule, state.students, state.settings, ref); }
    catch(e){ console.warn('day choices failed', e); return false; }
    const r = Scheduler._slotRef(ref);
    const st = state.students.find(x => x.id === r.studentId);
    state._dayChooser = { ref: r, rows };
    state._reschedule = null;
    document.getElementById('rs-title').textContent = t('rs_days_title');
    document.getElementById('rs-hint').textContent = tf('rs_days_hint', { name: (st && st.name) || '' });
    document.getElementById('rs-cancel-btn').textContent = t('btn_cancel');
    const dot = { free: 'var(--green)', shift: 'var(--yellow,#ca8a04)', replan: 'var(--orange,#d97706)', force: 'var(--red)',
      none: 'var(--text3)', off: 'var(--bg4)', current: 'var(--blue)' };
    const label = { free: 'rs_day_free', shift: 'rs_day_shift', replan: 'rs_day_replan', force: 'rs_day_force',
      none: 'rs_day_none', off: 'rs_day_off', current: 'rs_day_current' };
    // The one to suggest: the easiest kind of change, then no two-days-in-a-row,
    // then the least extra driving.
    const rank = { free: 0, shift: 1, replan: 2, force: 3 };
    const bestOf = (row) => row.options.slice().sort((a, b) => (a.spacing.length - b.spacing.length) || (a.level - b.level) || (a.deltaTravelMin - b.deltaTravelMin))[0];
    const rec = rows.filter(r => r.options && r.options.length && rank[r.status] != null)
      .sort((a, b) => (rank[a.status] - rank[b.status]) || ((a.spacing ? 1 : 0) - (b.spacing ? 1 : 0)) ||
        (bestOf(a).deltaTravelMin - bestOf(b).deltaTravelMin))[0];
    document.getElementById('rs-list').innerHTML = rows.map(row => {
      const can = row.options && row.options.length;
      const best = can ? row.options.slice().sort((a, b) => (a.spacing.length - b.spacing.length) || (a.level - b.level))[0] : null;
      return `<div class="card-sm" style="margin-bottom:8px;padding:10px 12px;text-align:left;${can ? 'cursor:pointer' : 'opacity:.55'}"
        ${can ? `data-click="App.showDayOptions" data-args="${jsa(row.day)}"` : ''}>
        <div style="display:flex;align-items:center;gap:8px">
          <span style="width:10px;height:10px;border-radius:50%;background:${dot[row.status]};flex:none"></span>
          <span style="font-weight:600">${esc(DAYS_FULL[row.day] || '')}</span>
          ${rec === row ? `<span class="chip" style="font-size:13px;padding:2px 8px;background:rgba(var(--accent-rgb),.12);color:var(--green);font-weight:700">${esc(t('rs_day_best'))}</span>` : ''}
          <span style="font-size:14px;color:var(--text2)">${esc(t(row.reason === 'already' ? 'rs_day_already' : row.status === 'force' && row.reason === 'unavailable' ? 'rs_day_force' : label[row.status]))}</span>
          ${row.spacing ? `<span style="font-size:14px;color:var(--orange,#c2410c);margin-left:auto">⚠ ${esc(t('rs_day_spacing'))}</span>` : ''}
        </div>
        ${row.status !== 'off' ? this._rsTimelineHtml(row.day, best) : ''}
      </div>`;
    }).join('');
    document.getElementById('rs-overlay').classList.add('open');
    return true;
  },

  showDayOptions(day){
    const dc = state._dayChooser;
    const row = dc && dc.rows.find(x => x.day === Number(day));
    if(!row || !row.options.length) return;
    const options = row.options.slice()
      .sort((a, b) => (a.spacing.length - b.spacing.length) || (a.level - b.level) || (a.deltaTravelMin - b.deltaTravelMin))
      .slice(0, 4);
    state._reschedule = { res: { ref: dc.ref, targetDay: row.day, options } };
    document.getElementById('rs-title').textContent = DAYS_FULL[row.day] || '';
    { const st = state.students.find(x => x.id === dc.ref.studentId);
      document.getElementById('rs-hint').textContent = tf('rs_day_hint', { name: (st && st.name) || '', day: DAYS_FULL[row.day] || '' }); }
    document.getElementById('rs-list').innerHTML =
      `<button class="btn btn-secondary" style="width:100%;margin-bottom:8px" data-click="App.backToDayChooser">← ${esc(t('rs_back'))}</button>` +
      this._rsOptionsHtml(options);
  },

  closeRescheduleOptions(){
    document.getElementById('rs-overlay')?.classList.remove('open');
    state._reschedule = null;
    state._dayChooser = null;
  },

  // All or nothing: the week is rebuilt and checked again against the
  // schedule as it is now, and only then are the days replaced together.
  applyRescheduleOption(idx){
    const rs = state._reschedule;
    const o = rs && rs.res.options[idx];
    if(!o) return;
    const r = Scheduler.applyRescheduleOption(state.schedule, state.students, state.settings, o);
    this.closeRescheduleOptions();
    if(!r.ok){ Toast.show(t('rs_stale'), 'error', 6000); return; }
    // What the person chose by hand stays put: the next full calculation
    // fills the gap around it instead of putting the old week back. The lock
    // shows on the lesson and can be undone there.
    for(const m of o.moves){
      if(m.role !== 'primary' && m.role !== 'evicted') continue;
      const sl = (state.schedule[m.toDay] || []).find(x => x.studentId === m.studentId && x.start === m.toStart);
      const st = state.students.find(x => x.id === m.studentId);
      if(sl && Scheduler.lockable(sl, st)) sl.locked = true;
    }
    const after = JSON.stringify(r.days.map(d => state.schedule[d]));
    Storage.saveSchedule(state.schedule);
    if(r.availability) Storage.saveStudents(state.students);
    this.renderSchedule();
    this.renderHome();
    const first = o.moves[0];
    if(o.recalc){
      // Those pushed out are placed again by a full calculation, around the
      // lesson, which is locked where it was put.
      Toast.show(tf('rs_bump_applied', { name: first.name, target: (DAYS_FULL[first.toDay] || '') + ' ' + first.toStart }), 'success', 6000);
      this.runAndNotify();
      return;
    }
    Toast.show(tf('rs_applied', { name: first.name, target: (DAYS_FULL[first.toDay] || '') + ' ' + first.toStart }),
      'success', 9000, { label: t('swipe_undo'), run: () => this.undoReschedule(r, after) });
  },

  // Undo puts the touched days back, unless something has changed them since:
  // then it would erase newer work, and says so instead.
  undoReschedule(applied, afterJson){
    if(JSON.stringify(applied.days.map(d => state.schedule[d])) !== afterJson){
      Toast.show(t('rs_undo_blocked'), 'error', 5000);
      return;
    }
    Scheduler.restoreDays(state.schedule, applied.before, state.students, applied.availability);
    if(applied.availability) Storage.saveStudents(state.students);
    Storage.saveSchedule(state.schedule);
    this.renderSchedule();
    this.renderHome();
    Toast.show(t('rs_undone'), 'success');
  },

  renderDaySlots(){
    const container = document.getElementById('day-slots');
    if(!container) return;
    const rawSlots = [...(state.schedule[state.scheduleDay]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    if(rawSlots.length===0){
      container.innerHTML = `<div style="padding:16px"><div class="card-sm" style="text-align:center;color:var(--text2);font-size:15px;padding:20px">${t('schedule_no_lessons_day')}</div></div>`;
      return;
    }
    // Merge consecutive same-student slots into one display block
    const slots = [];
    for(let i=0;i<rawSlots.length;i++){
      const s = rawSlots[i];
      const prev = slots.length>0 ? slots[slots.length-1] : null;
      const prevRaw = rawSlots[i-1];
      if(prev && prevRaw && s.studentId===prevRaw.studentId && Scheduler.toMin(s.start)<=Scheduler.toMin(prevRaw.end)+15){
        // Extend the last display block
        prev._end = s.end;
        prev._totalDur = (prev._totalDur||prev.duration) + s.duration;
        prev._blockCount = (prev._blockCount||1) + 1;
      } else {
        slots.push({...s, _end: s.end, _totalDur: s.duration, _blockCount: 1});
      }
    }
    let html = '';
    for(let i=0;i<slots.length;i++){
      const slot = slots[i];
      const isMultiBlock = slot._blockCount > 1;
      const displayEnd = slot._end;
      const mergeTag = slot.merged ? `<span class="merge-badge" style="margin-left:6px">${t('merge_badge_label')} ${slot.mergedCount}×${slot.originalDuration}${t('unit_min')}</span>`
        : isMultiBlock ? `<span class="merge-badge" style="margin-left:6px">${slot._blockCount}×${slot.duration}${t('unit_min')}</span>` : '';
      html += `
        <div class="slot-block ${COLORS[slot.color||0]}${(slot.merged||isMultiBlock)?' merged':''}${slot.isGroup?' group-slot':''}${slot.locked?' locked':''}${!isMultiBlock && Scheduler.lockable(slot, state.students.find(x => x.id === slot.studentId))?' has-lock':''}"
             draggable="true" data-slot-idx="${i}" data-slot-day="${state.scheduleDay}" data-swipe="slot:${state.scheduleDay}:${esc(slot.studentId)}:${slot.start}:${displayEnd}"
             data-dragstart="App._onSlotDragStart" data-dragstart-args="${jsa(UI_EVENT, state.scheduleDay, i)}"
             data-dragover="UI.prevent" data-dragover-args="${jsa(UI_EVENT)}" data-drop="App._onSlotDrop" data-drop-args="${jsa(UI_EVENT, state.scheduleDay, i)}"
             data-click="App._onSlotTap" data-args="${jsa(UI_EVENT, state.scheduleDay, i)}">
          ${!isMultiBlock && Scheduler.lockable(slot, state.students.find(x => x.id === slot.studentId)) ? `<button class="slot-lock${slot.locked ? ' on' : ''}" aria-pressed="${slot.locked ? 'true' : 'false'}"
            aria-label="${esc(t(slot.locked ? 'lock_on' : 'lock_off'))}" title="${esc(t(slot.locked ? 'lock_on' : 'lock_off'))}"
            data-click="App.toggleSlotLock" data-args="${jsa(state.scheduleDay, jss(slot.studentId), jss(slot.start))}" data-stop>${ico(slot.locked ? 'lock' : 'unlock', 15)}</button>` : ''}
          <div class="slot-time">${slot.start} – ${displayEnd}</div>
          <div class="slot-name" style="display:flex;align-items:center;flex-wrap:wrap;gap:4px">${esc(slot.studentName)}${mergeTag}${slot.isGroup?`<span style="font-size:12px;background:rgba(139,92,246,.2);color:#a78bfa;padding:1px 6px;border-radius:10px;margin-left:4px">${t('form_type_group').toLowerCase()}</span>`:''}</div>
          <div class="slot-meta">
            ${subjectText(slot.subject) ? `<span class="chip chip-gray">${esc(subjectText(slot.subject))}</span>` : ''}
            <span class="chip chip-gray chip-dur">${slot._totalDur}${t('unit_min')}</span>
            <span class="chip chip-gray" style="font-size:13px;max-width:140px;overflow:hidden;text-overflow:ellipsis">${esc(slot.address)}</span>
          </div>
        </div>`;
      if(i<slots.length-1){
        const sameLocation = slot.studentId===slots[i+1].studentId ||
          (slot.groupCode && slot.groupCode===slots[i+1].groupCode);
        if(sameLocation){
          html += `<div class="slot-gap" style="color:var(--text-muted,#888)">${t('schedule_gap_same_location')}</div>`;
        } else {
          // Real travel-time estimate between these two addresses (uses the
          // fetched OSRM/HERE road matrix when available, falling back to
          // haversine otherwise) — NOT derived from the gap between the two
          // lesson times. That used to be "whatever's left after subtracting
          // the safety margin", which reads as a real driving estimate but
          // silently showed 0 minutes whenever a lesson happened to be
          // scheduled with only the margin's worth of room, regardless of
          // how far the two addresses actually are.
          const samePl = Scheduler.samePlace(slot.studentId, slot.address, slots[i+1].studentId, slots[i+1].address);
          const margin = samePl ? 0 : (state.settings.travelMargin ?? 3);
          const driveMin = Scheduler.travelEstMin(slot.studentId, slot.address, slots[i+1].studentId, slots[i+1].address, state.scheduleDay);
          // Whatever is left over after the drive and the margin is genuine
          // waiting time. It used to be invisible, so a 10-minute drive with an
          // hour of dead air behind it looked identical to a tight handover.
          const idle = Scheduler.toMin(slots[i+1].start) - Scheduler.toMin(slot.end) - driveMin - margin;
          html += `<div class="slot-gap">${tf('schedule_gap_travel',{min:driveMin})}${margin?tf('schedule_gap_safety',{min:margin}):''}` +
            (idle >= 5 ? `<span style="color:var(--text-muted,#888)">${tf('schedule_gap_idle',{min:idle})}</span>` : '') +
            this._breakMenuHtml(displayEnd) + `</div>`;
          // A gap worth filling gets a way to fill it by hand: tap, see who
          // fits, choose. Under half an hour nothing useful fits, so the
          // button would only ever answer "nobody".
          if(idle >= 30){
            html += `<div class="slot-gap"><button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:4px 10px;font-weight:600"
              data-click="App.openGapFill" data-args="${jsa(state.scheduleDay, jss(slot.end), jss(slots[i+1].start))}" data-stop>${esc(t('gap_who_fits'))}</button></div>`;
          }
          // A long wait is not the scheduler being lazy — say what is holding
          // the next lesson back, since only the user can change it.
          if(idle >= 20){
            let why = null;
            try{ why = Scheduler.explainGap(slot, slots[i+1], state.scheduleDay, state.students, state.settings); }catch(e){}
            if(why && why.kind==='availability'){
              html += `<div class="slot-gap" style="color:var(--text-muted,#888);font-size:13px">${
                tf('gap_because_availability',{name:esc(why.name), from:esc(why.from)})}</div>`;
            } else if(why && why.kind==='break'){
              html += `<div class="slot-gap" style="color:var(--text-muted,#888);font-size:13px">${
                tf('gap_because_break',{end:esc(why.end)})}</div>`;
            } else if(why && why.kind==='dayStart'){
              html += `<div class="slot-gap" style="color:var(--text-muted,#888);font-size:13px">${
                t('gap_because_day_start')}</div>`;
            } else {
              // No constraint accounts for it, so the honest thing is to say
              // so rather than leave a silent hole that reads as a broken app.
              // This is also the only case the user can act on by pressing
              // recalculate, so the row offers exactly that.
              html += `<div class="slot-gap" style="color:var(--text-muted,#888);font-size:13px">${
                t('gap_unexplained')} <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:12px;padding:1px 7px;margin-left:5px" data-click="App.runAndNotify" data-stop>${
                esc(t('schedule_refresh'))}</button></div>`;
            }
          }
        }
        // Any break the user has put in this gap, shown where it actually
        // falls and removable from here — otherwise it exists only in Settings
        // and looks like unexplained dead time on the schedule.
        (state.settings.blockedSlots||[]).forEach((b, bi)=>{
          if(b.day!==state.scheduleDay) return;
          if(Scheduler.toMin(b.start) < Scheduler.toMin(displayEnd)) return;
          if(Scheduler.toMin(b.start) >= Scheduler.toMin(slots[i+1].start)) return;
          html += `<div class="slot-gap" style="color:var(--text-muted,#888)">${ico('coffee', 12)} ${esc(b.start)}–${esc(b.end)}${b.reason?' · '+esc(b.reason):''}
            <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:2px 7px;margin-left:6px"
              data-click="App.removeBreak" data-args="${jsa(bi)}" data-stop>✕</button></div>`;
        });
      }
    }
    container.innerHTML = html;
  },

  // "+ break" affordance on a gap row. The schedule is packed tight now, so a
  // pause has to be asked for rather than found — this is where the user buys
  // back the time the compaction pass removed, and because a break is stored
  // as a normal blocked slot the scheduler counts it like any other constraint.
  // Keyed by the end TIME of the block above, not by its index: the schedule
  // view merges consecutive same-student slots for display, so a display index
  // does not address the same lesson as a raw schedule index.
  _breakMenuHtml(afterEnd){
    const opts = [15,30,45,60].map(m =>
      `<button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:2px 7px"
        data-click="App.addBreakAfter" data-args="${jsa(state.scheduleDay, jss(afterEnd), m)}" data-stop>${m}${t('unit_min')}</button>`
    ).join('');
    return `<span class="break-add" style="display:inline-flex;align-items:center;gap:4px;margin-left:8px">
      <button class="chip chip-gray" title="${esc(t('schedule_add_break'))}"
        style="border:none;cursor:pointer;font-size:14px;padding:2px 8px;font-weight:700"
        data-click="UI.toggleNext" data-args="${jsa(UI_EL)}" data-stop>＋</button>
      <span hidden style="display:inline-flex;gap:4px">${opts}</span>
    </span>`;
  },

  // Insert a break of `mins` right after slot `idx`, pushing the rest of the
  // day later. Refuses rather than half-applies: everything after the break is
  // re-laid out in a dry run first, and if any lesson would fall outside its
  // student's availability or past the end of the working day, nothing changes
  // and the user is told.
  addBreakAfter(day, afterEnd, mins){
    const slots = [...(state.schedule[day]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const breakStart = Scheduler.toMin(afterEnd), breakEnd = breakStart + mins;
    // Last lesson finishing at or before the break — the one we drive from.
    const after = slots.filter(s=>Scheduler.toMin(s.end)<=breakStart).pop();
    if(!after) return;
    const margin = state.settings.travelMargin ?? 2;
    const dh = state.settings.dayHours && state.settings.dayHours[day];

    const moves = [];
    let prevEnd = breakEnd, prev = after;
    for(const sl of slots){
      if(Scheduler.toMin(sl.start) < breakStart) continue;
      const dur = Scheduler.toMin(sl.end) - Scheduler.toMin(sl.start);
      const need = prev.studentId === sl.studentId ? 0
        : Scheduler.legMin(margin, prev.studentId, prev.address, sl.studentId, sl.address, day);
      const start = Math.max(Scheduler.toMin(sl.start), prevEnd + need), end = start + dur;
      for(const id of Scheduler.occupantIds(sl)){
        const st = state.students.find(s=>s.id===id);
        const av = st && st.availability && st.availability[day];
        // fitsAvailability, not av.end: a student free 15:00-17:00 and again
        // 19:00-22:00 has av.end of 22:00, so pushing their lesson into the
        // hour they said they are busy passed this check unnoticed.
        if(!av || !av.on || !Scheduler.fitsAvailability(st, day, start, end)){
          Toast.show(tf('toast_break_no_room',{name: st?st.name:''}),'error'); return;
        }
      }
      if(dh && end > Scheduler.toMin(dh.end)+Scheduler.endFlex()){
        Toast.show(tf('toast_break_no_room',{name:''}),'error'); return;
      }
      moves.push({slot: sl, start, end});
      prevEnd = end; prev = sl;
    }

    moves.forEach(m=>{ m.slot.start = Scheduler.toTime(m.start); m.slot.end = Scheduler.toTime(m.end); });
    state.settings.blockedSlots = state.settings.blockedSlots || [];
    state.settings.blockedSlots.push({
      day, start: Scheduler.toTime(breakStart), end: Scheduler.toTime(breakEnd), reason: t('schedule_break_reason'),
    });
    Storage.saveSettings(state.settings);
    Storage.saveSchedule(state.schedule);
    Toast.show(tf('toast_break_added',{min:mins}),'info');
    this.renderSchedule();
    this.renderHome();
  },

  // Removing a break gives the time straight back: compaction pulls the rest
  // of the day up again, so the schedule never keeps a hole the user cancelled.
  removeBreak(bi){
    const list = state.settings.blockedSlots || [];
    if(!list[bi]) return;
    list.splice(bi, 1);
    Storage.saveSettings(state.settings);
    try{ Scheduler.compactDays(state.schedule, state.students, state.settings); }catch(e){}
    Storage.saveSchedule(state.schedule);
    this.renderSchedule();
    this.renderHome();
  },

  _onSlotDragStart(e, day, idx){
    const slots = [...(state.schedule[day]||[])].sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    _drag = {day, idx, slot: slots[idx]};
    e.currentTarget.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  },

  // Desktop mouse drag (native HTML5 DnD) — same underlying logic as the
  // touch-friendly tap-to-pick flow, see _performSlotSwap/_performSlotMoveToDay.
  _onSlotDrop(e, targetDay, targetIdx){
    e.preventDefault();
    document.querySelectorAll('.slot-block.dragging').forEach(el=>el.classList.remove('dragging'));
    if(!_drag) return;
    const {day: srcDay, idx: srcIdx} = _drag;
    _drag = null;
    this._performSlotSwap(srcDay, srcIdx, targetDay, targetIdx);
  },

  _onDayTabDrop(e, targetDay){
    e.preventDefault();
    document.querySelectorAll('.slot-block.dragging').forEach(el=>el.classList.remove('dragging'));
    if(!_drag) return;
    const {day: srcDay, slot: srcSlot} = _drag;
    _drag = null;
    this._performSlotMoveToDay(srcDay, srcSlot, targetDay);
  },

  // Clients exist but nothing was ever planned: nobody "does not fit" yet,
  // the week simply has not been made. Said as the next step, not as an error.
  _noPlanYet(){
    return (state.students || []).length > 0 && !Object.values(state.schedule || {}).some(d => (d || []).length > 0);
  },

  renderUnplaced(unplaced){
    if(!unplaced.length) return '';
    if(this._noPlanYet()) return `
      <div class="card-sm" style="margin:8px 0;padding:14px;border:1.5px solid var(--green);border-radius:12px">
        <div style="font-weight:700;font-size:15px">${esc(t('plan_none_title'))}</div>
        <div style="font-size:14px;color:var(--text2);margin:4px 0 10px">${esc(t('plan_none_sub'))}</div>
        <button class="btn btn-primary btn-full" data-click="App.runAndNotify">${esc(t('schedule_refresh'))}</button>
      </div>`;
    // One line until it is opened: the week itself must stay on screen.
    return `
      <details class="fold fold-unplaced" ${state.unplacedOpen ? 'open' : ''} data-toggle="App.rememberFold" data-toggle-args="${jsa('unplacedOpen', UI_EL)}">
        <summary><span>${unplaced.length} ${t('schedule_unplaced_students')}</span><em>· ${esc(t('unplaced_see'))}</em></summary>
      <div style="margin-top:8px;background:rgba(220,38,38,.07);border:1.5px solid rgba(220,38,38,.25);border-radius:12px;padding:14px">
        <button class="btn btn-secondary" style="width:100%;font-size:15px;margin-bottom:12px"
          data-click="App.findPairSuggestions">${ico('users', 14)} ${esc(t('pairs_find_btn'))}</button>
        ${unplaced.map(u=>{
          const missing = u.needed - u.placed;
          // forceMergeAndReschedule combines ALL weekly lessons into one block, not just the missing ones
          const blockMin = u.student.lessonDuration * u.needed;
          const blockH = blockMin >= 60 ? Math.floor(blockMin/60)+t('unit_hr')+(blockMin%60?blockMin%60+t('unit_min'):'') : blockMin+t('unit_min');
          return `
          <div style="background:#fff;border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:8px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
              <span style="font-weight:600;font-size:15px">${esc(u.student.name)}</span>
              <span class="chip chip-red">${u.placed}/${u.needed} ${t('unplaced_group_badge')}</span>
            </div>
            ${u.student.availWindow ? `<div style="font-size:14px;font-weight:600;color:#dc2626;margin-bottom:4px">${esc(this.windowReason(u.student))}</div>` : ''}
            <div style="font-size:14px;color:var(--text2);margin-bottom:8px">${u.reason}</div>
            ${u.needed >= 2 ? `
            <div style="background:rgba(var(--accent-rgb),.07);border:1px solid rgba(var(--accent-rgb),.2);border-radius:8px;padding:10px;margin-bottom:6px">
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--green)" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                <span style="font-weight:700;font-size:14px;color:var(--green)">${tf('unplaced_solution_combo',{block:blockH})}</span>
              </div>
              <div style="font-size:14px;color:var(--text2);margin-bottom:8px">${tf('unplaced_combo_detail',{needed:u.needed,dur:u.student.lessonDuration,total:blockMin})}</div>
              <button class="btn btn-primary" style="font-size:14px;padding:6px 14px;width:100%" data-click="App.forceMergeAndReschedule" data-args="${jsa(jss(u.student.id))}">
                ${tf('unplaced_apply_block',{block:blockH})}
              </button>
            </div>` : ''}
            ${u.suggestionTeacher ? `
            <div style="background:rgba(var(--accent2-rgb),.07);border:1px solid rgba(var(--accent2-rgb),.2);border-radius:8px;padding:10px;margin-bottom:6px">
              <div style="font-weight:700;font-size:14px;color:#7c3aed;margin-bottom:4px">${tf('unplaced_solution_extend_hours',{letter:missing>=2?'B':'A'})}</div>
              <div style="font-size:14px;color:var(--text2);margin-bottom:8px">${tf('unplaced_extend_hours_detail',{day:`<strong>${DAYS_FULL[u.suggestionTeacher.day]}</strong>`,min:`<strong>${u.suggestionTeacher.extensionMin}</strong>`})}</div>
              <button class="btn btn-secondary" style="font-size:14px;padding:6px 14px;width:100%;border-color:rgba(var(--accent2-rgb),.3)" data-click="App.applyTeacherExtension" data-args="${jsa(u.suggestionTeacher.day, u.suggestionTeacher.extensionMin)}">
                ${tf('unplaced_extend_hours_btn',{min:u.suggestionTeacher.extensionMin,day:DAYS_FULL[u.suggestionTeacher.day]})}
              </button>
            </div>` : ''}
            ${u.suggestionStudent ? `
            <div style="background:rgba(217,119,6,.07);border:1px solid rgba(217,119,6,.2);border-radius:8px;padding:10px">
              <div style="font-weight:700;font-size:14px;color:var(--orange);margin-bottom:4px">${tf('unplaced_solution_extend_window',{letter:missing>=2?(u.suggestionTeacher?'C':'B'):(u.suggestionTeacher?'B':'A')})}</div>
              <div style="font-size:14px;color:var(--text2);margin-bottom:8px">${tf('unplaced_extend_window_detail',{name:esc(u.student.name),day:`<strong>${DAYS_FULL[u.suggestionStudent.day]}</strong>`,min:u.suggestionStudent.extensionMin})}</div>
              <button class="btn btn-secondary" style="font-size:14px;padding:6px 14px;width:100%" data-click="App.applyWindowExtension" data-args="${jsa(jss(u.student.id), u.suggestionStudent.day, u.suggestionStudent.extensionMin)}">
                ${tf('unplaced_extend_window_btn',{min:u.suggestionStudent.extensionMin,name:esc(u.student.name),day:DAYS_FULL[u.suggestionStudent.day]})}
              </button>
            </div>` : ''}
          </div>`;
        }).join('')}
      </div>
      </details>`;
  },

  applyWindowExtension(studentId, day, extMin){
    const student = state.students.find(s=>s.id===studentId);
    if(!student || !student.availability[day]) return;
    const av = student.availability[day];
    const newEnd = Scheduler.toTime(Scheduler.toMin(av.end)+extMin);
    student.availability[day] = {...av, end: newEnd};
    Storage.saveStudents(state.students);
    this.runAndNotify();
    Toast.show(tf('toast_window_extended',{day:DAYS_FULL[day],min:extMin}),'success');
  },

  applyTeacherExtension(day, extMin){
    const dayH = state.settings.dayHours[day];
    if(!dayH) return;
    state.settings.dayHours[day] = {...dayH, end: Scheduler.toTime(Scheduler.toMin(dayH.end)+extMin)};
    Storage.saveSettings(state.settings);
    this.runAndNotify();
    Toast.show(tf('toast_hours_extended',{day:DAYS_FULL[day],min:extMin}),'success');
  },

  // Ask whether to look for clients who could share a session, show what was
  // found, and only act on a yes. Nothing is created without the user seeing
  // exactly who would be paired with whom.
  // The pairs that could share a session, by the person's own criteria (same
  // class, same subject, how far apart), each ticked or not; nothing is made
  // until they press the button.
  findPairSuggestions(mode){
    if(mode) this._pairMode = mode;
    const groups = this._pairMode === 'groups';
    const crit = Scheduler.pairCriteria(state.settings);
    let pairs = [];
    try{
      pairs = groups
        ? Scheduler.suggestGroups(state.students, state.settings, state.coords, crit).map(g => ({ members: g.members, a: g.members[0], b: g.members[1], dur: g.dur, days: g.days, km: g.km }))
        : Scheduler.suggestPairs(state.students, state.settings, state.coords, this.computeUnplacedLive().map(u=>u.student.id), crit).map(p => ({ ...p, members: [p.a, p.b] }));
    }catch(e){ console.error('suggestPairs failed', e); }
    this._pairList = pairs;
    document.getElementById('pairs-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'confirm-overlay open'; ov.id = 'pairs-overlay';
    const chip = (on, label, call) => `<button class="chip ${on ? 'chip-green' : 'chip-gray'}" style="border:none;cursor:pointer;min-height:36px" data-click="${call[0]}" data-args="${jsa(...call.slice(1))}">${on ? '✓ ' : ''}${esc(label)}</button>`;
    const who = (s) => [s.grade ? gradeLabel(s.grade) : '', s.subject ? subjectText(s.subject) : ''].filter(Boolean).join(' · ');
    ov.innerHTML = `<div class="confirm-box" style="max-width:480px;max-height:85vh;overflow-y:auto">
      <div class="confirm-title">${esc(t('pairs_title'))}</div>
      <div style="display:flex;gap:6px;margin:4px 0 8px">
        ${chip(!groups, t('pairs_mode_pairs'), ['App.findPairSuggestions', 'pairs'])}
        ${chip(groups, t('pairs_mode_groups'), ['App.findPairSuggestions', 'groups'])}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 6px">
        ${chip(crit.grade, t('match_grade'), ['App.setPairCrit', 'grade'])}
        ${chip(crit.subject, t('match_subject'), ['App.setPairCrit', 'subject'])}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:10px;font-size:15px;color:var(--text3)">${esc(t('match_km'))}
        ${[1, 3, 5, 10].map(k => chip(crit.maxKm === k, k + ' km', ['App.setPairCrit', 'maxKm', k])).join('')}
      </div>
      ${pairs.length ? pairs.map((p, i) => `<label class="card-sm" style="margin:0 0 8px;display:flex;gap:10px;align-items:flex-start;cursor:pointer;color:var(--text);font-size:15px;text-transform:none;letter-spacing:0">
        <input type="checkbox" id="pair-pick-${i}" checked style="margin-top:4px">
        <span style="flex:1"><b>${esc(p.members.map(m => m.name || '').join(' + '))}</b>
          <br><span style="font-size:14px;color:var(--text3)">${esc([[...new Set(p.members.map(who))].filter(Boolean).join(' / '), p.dur + t('unit_min'), tf('pair_days_count', { n: p.days.length }), p.km != null ? p.km.toFixed(1) + ' km' : ''].filter(Boolean).join(' · '))}</span></span>
      </label>`).join('') : `<div class="confirm-text">${esc(tf('toast_no_pairs', { clients: getLabels().clients.toLowerCase() }))}</div>`}
      <div class="confirm-actions" style="margin-top:6px">
        <button class="btn btn-secondary" style="flex:1" data-click="UI.remove" data-args="${jsa('pairs-overlay')}">${esc(t('btn_cancel'))}</button>
        ${pairs.length ? `<button class="btn btn-primary" style="flex:1" data-click="App.applyPickedPairs">${esc(t(groups ? 'groups_make' : 'pairs_make'))}</button>` : ''}
      </div></div>`;
    document.body.appendChild(ov);
  },
  setPairCrit(key, val){
    const c = Scheduler.pairCriteria(state.settings);
    if(key === 'maxKm') c.maxKm = val; else c[key] = !c[key];
    state.settings.pairCriteria = c;
    Storage.saveSettings(state.settings);
    this.findPairSuggestions();
  },
  applyPickedPairs(){
    const picked = (this._pairList || []).filter((p, i) => document.getElementById('pair-pick-' + i)?.checked);
    document.getElementById('pairs-overlay')?.remove();
    if(!picked.length) return;
    if(this._pairMode !== 'groups'){ this.applyPairSuggestions(picked); return; }
    // A group: the same group code on each member, as the client form sets it.
    let made = 0;
    for(const g of picked){
      const ms = g.members.map(m => state.students.find(x => x.id === m.id)).filter(Boolean);
      if(ms.length < 3 || ms.some(m => m.pairedWith || (m.type === 'group' && m.group))) continue;
      const code = 'G' + Date.now().toString(36).slice(-4) + (made + 1);
      for(const m of ms){ m.type = 'group'; m.group = code; }
      made++;
    }
    if(!made) return;
    Storage.saveStudents(state.students);
    Toast.show(tf('toast_groups_created', { n: made }), 'success');
    if(state.currentScreen === 'students') this.renderStudents();
    this.runAndNotify();
  },

  // Create the pairs and recalculate. Everything the user set stays: each
  // client keeps their own availability, and the shared session is placed only
  // where BOTH are genuinely free.
  applyPairSuggestions(pairs){
    let made = 0;
    for(const p of pairs){
      const a = state.students.find(x=>x.id===p.a.id);
      const b = state.students.find(x=>x.id===p.b.id);
      if(!a || !b || a.pairedWith || b.pairedWith) continue;   // changed underneath us
      a.pairedWith = b.id;
      b.pairedWith = a.id;
      made++;
    }
    if(!made) return;
    Storage.saveStudents(state.students);
    Toast.show(tf('toast_pairs_created',{n:made}),'success');
    if(state.currentScreen==='students') this.renderStudents();
    this.runAndNotify();
  },

  // Build a client record from whatever is currently typed in the form, so a
  // match can be looked for BEFORE the client is saved. Returns null when the
  // form does not yet describe someone concrete enough to match.
  _studentFromForm(){
    const name = document.getElementById('st-name')?.value?.trim();
    if(!name) return null;
    const exceptions = this._editingExceptions || [];
    return {
      id: state.editingStudentId || '__new__',
      name,
      address: document.getElementById('st-addr')?.value?.trim() || '',
      subject: document.getElementById('st-subject')?.value || '',
      lessonDuration: Number(document.getElementById('st-dur')?.value) || 60,
      lessonsPerWeek: Number(document.getElementById('st-freq')?.value) || 1,
      type: document.getElementById('st-type')?.value || 'solo',
      group: document.getElementById('st-group')?.value || '',
      pairedWith: document.getElementById('st-paired')?.value || null,
      availability: this.computeAvailabilityFromExceptions(exceptions),
      availabilityExceptions: exceptions,
    };
  },

  // "Does anyone already on the books fit with this one?" — asked from inside
  // the client form, while the record is still being typed. Same rules as the
  // sweep over everybody; there is only one definition of a workable pair.
  findMatchForForm(){
    const me = this._studentFromForm();
    if(!me){ Toast.show(t('toast_enter_fullname'),'error'); return; }
    if(me.pairedWith){ Toast.show(t('toast_already_paired'),'info'); return; }

    // An unsaved client has no geocoded address yet. Use the coordinate the
    // address autocomplete already resolved, so distance is still checked
    // rather than quietly skipped.
    const coords = {...state.coords};
    if(this._addrPendingCoord) coords[me.id] = this._addrPendingCoord;

    let matches = [];
    try{ matches = Scheduler.matchesFor(me, state.students, state.settings, coords); }
    catch(e){ console.error('matchesFor failed', e); }

    if(!matches.length){ Toast.show(t('toast_no_match'),'info',7000); return; }

    const best = matches[0];
    const other = best.a.id === me.id ? best.b : best.a;
    this.confirm(
      tf('confirm_match_title',{name:other.name}),
      tf('confirm_match_text',{
        name: other.name, mins: best.dur,
        days: tf('pair_days_count',{n:best.days.length}),
        dist: best.km!=null ? `, ${best.km.toFixed(1)}km` : `, ${t('pair_distance_unknown')}`,
        more: matches.length>1 ? tf('confirm_match_more',{n:matches.length-1}) : '',
      }),
      ()=>{
        const sel = document.getElementById('st-paired');
        if(sel) sel.value = other.id;
        // saveStudent already links both records and clears any previous
        // partner, so a pair is only ever created down one path.
        this.saveStudent();
        this.runAndNotify();
      },
      t('btn_apply'), false);
  },

  forceMergeAndReschedule(studentId){
    const student = state.students.find(s=>s.id===studentId);
    if(!student) return;
    const blockMin = student.lessonsPerWeek * student.lessonDuration;
    if(blockMin > 120){
      const blockH = blockMin >= 60 ? `${Math.floor(blockMin/60)}${t('unit_hr')}${blockMin%60?(' '+blockMin%60+t('unit_min')):''}` : `${blockMin}${t('unit_min')}`;
      if(!confirm(tf('confirm_merge_block',{block:blockH}))) return;
    }
    student.forceMerge = true;
    Storage.saveStudents(state.students);
    this.runAndNotify();
    Toast.show(tf('toast_placed_as_block',{name:student.name}),'success');
  },

  // ---- ROUTE ----
  renderRoute(){
    const s = document.getElementById('screen-route');
    const rr = this.routeFor(state.routeDay);
    const slots = (state.schedule[state.routeDay]||[]).sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));

    s.innerHTML = `
      <div class="topbar">
        <div class="topbar-inner">
          <div>
            <div class="logo">Route<span>Pal</span></div>
            <div class="topbar-sub">${t('route_title')}</div>
          </div>
          <button class="btn btn-primary" data-click="App.calcRoute" id="calc-route-btn" style="padding:8px 12px;font-size:15px">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 10-16 0c0 3 2.7 6.9 8 11.7z"/></svg>
            ${t('route_calc')}
          </button>
        </div>
      </div>
      <div style="padding:0 16px 10px"><button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.backFromRoute">‹ ${esc(t('nav_schedule'))}</button></div>
      <div class="route-day-tabs">
        ${state.settings.workDays.map(d=>`
          <div class="day-tab ${d===state.routeDay?'active':''}" data-click="App.switchRouteDay" data-args="${jsa(d)}">
            ${DAYS[d]}
            ${(state.schedule[d]||[]).length>0?`<span class="badge" style="margin-left:4px;font-size:12px">${(state.schedule[d]||[]).length}</span>`:''}
            ${this.routeFor(d)?`<span style="font-size:12px;color:var(--green);margin-left:2px">✓</span>`:''}
          </div>`).join('')}
      </div>
      ${this.routeFor(state.routeDay)?`
        <div style="margin:0 16px 8px;background:rgba(var(--accent-rgb),.07);border:1px solid rgba(var(--accent-rgb),.2);border-radius:10px;padding:10px 14px;display:flex;align-items:center;gap:8px">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#059669" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
          <span style="font-size:15px;color:#059669;font-weight:600">OpenStreetMap — ${t('route_real_distance')}</span>
        </div>`:''}
      <div id="route-map" style="height:220px;border-radius:12px;margin:0 16px 8px;overflow:hidden;background:var(--bg2);position:relative;isolation:isolate"></div>
      <div id="route-content">
        ${this.buildRouteContent(slots, rr)}
      </div>
    `;
    this.initRouteMap(slots);
  },

  initRouteMap(slots){
    const el = document.getElementById('route-map');
    if(!el) return;
    const homeC = state.coords['home'] || Scheduler.coordsHash(state.settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα');
    const stopCoords = slots.map(s => state.coords[s.studentId] || Scheduler.coordsHash(s.address));
    const allPts = [homeC, ...stopCoords];
    const latlngs = allPts.map(c => [c.lat, c.lon]);
    const center = latlngs.reduce((a,p) => [a[0]+p[0]/latlngs.length, a[1]+p[1]/latlngs.length], [0,0]);
    const markers=[{lat:homeC.lat,lon:homeC.lon,label:'',title:t('home_marker_tooltip')}];
    slots.forEach((slot,i)=>markers.push({lat:stopCoords[i].lat,lon:stopCoords[i].lon,label:String(i+1),title:slot.studentName}));
    this._googleMapUpdate(el,{
      center:{lat:center[0],lon:center[1]},zoom:13,zoomControl:false,
      markers,
      polyline:allPts.map(p=>({lat:p.lat,lon:p.lon})),
      polylineColor:this._accent(),polylineWeight:3,polylineOpacity:.7,
      fitBounds:allPts.map(p=>({lat:p.lat,lon:p.lon}))
    });

    // Fetch real road-following route from OSRM and swap in once ready
    if(allPts.length > 1){
      Router.getRouteGeometry(allPts).then(roadCoords=>{
        if(!roadCoords) return;
        this._googleMapUpdate(el,{
          center:{lat:center[0],lon:center[1]},zoom:13,zoomControl:false,
          markers,
          polyline:roadCoords.map(p=>({lat:p[0],lon:p[1]})),
          polylineColor:this._accent(),polylineWeight:4,polylineOpacity:.85,
          fitBounds:roadCoords.map(p=>({lat:p[0],lon:p[1]}))
        });
      });
    }
  },

  switchRouteDay(d){
    state.routeDay = d;
    this.renderRoute();
  },

  // Same "merge consecutive same-student slots" rule as the Schedule
  // screen's renderDaySlots — stops are already in the schedule's fixed
  // chronological order, so consecutive here really does mean "back to
  // back", not just "same student somewhere in the list".
  _mergeConsecutiveRouteStops(stops){
    const merged=[];
    for(let i=0;i<stops.length;i++){
      const s=stops[i];
      const prev=merged.length>0?merged[merged.length-1]:null;
      const prevEnd = prev ? Scheduler.toMin(prev._mergedEnd||prev._end||prev.end) : null;
      const sStart = Scheduler.toMin(s._start||s.start);
      if(prev && prev.studentId===s.studentId && sStart<=prevEnd+15){
        prev._mergedEnd = s._end||s.end;
        prev._mergedDur = (prev._mergedDur||prev.duration) + s.duration;
        prev._mergedCount = (prev._mergedCount||1) + 1;
      } else {
        merged.push({...s});
      }
    }
    return merged;
  },

  buildRouteContent(slots, rr){
    if(slots.length===0){
      return `<div class="empty-state" style="padding:32px 24px">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 10-16 0c0 3 2.7 6.9 8 11.7z"/></svg>
        <h3>${t('route_no_route')}</h3>
        <p>${t('route_no_lessons_text')}</p>
      </div>`;
    }

    const hasReal = rr && rr.stops;
    // Estimate using pseudo-coords for all stops
    const buf = state.settings.travelMargin??3;
    const fuel = state.settings.fuelConsumption||7;

    // Compute estimate from pseudo-coords even without API key
    const homeC = state.coords['home'] || Scheduler.coordsHash(state.settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα');
    let estKm = 0;
    let prev = homeC;
    // Visit order MUST follow the already-scheduled lesson times (`slots` is
    // sorted chronologically by the caller) — a "shortest driving route"
    // reorder would happily visit a 20:00 lesson before a 15:00 one just
    // because it's geographically closer, which is meaningless when lesson
    // times are fixed and can't actually be swapped.
    const orderedEst = slots;
    prev = homeC;
    for(const sl of orderedEst){
      const c = state.coords[sl.studentId]||Scheduler.coordsHash(sl.address);
      estKm += Router.estimateKm(prev,c);
      prev = c;
    }
    const estReturnKm = slots.length ? Router.estimateKm(prev, homeC) : 0;
    estKm += estReturnKm;
    // One number everywhere: the week row, Home and this screen all use
    // Scheduler.dayKm (it also counts going home in long gaps and fixed hours
    // elsewhere), so Friday reads the same km on every screen.
    if(state.routeDay !== undefined && slots.length){
      const one = Scheduler.dayKm(slots.slice().sort((a, b) => Scheduler.toMin(a.start) - Scheduler.toMin(b.start)), state.routeDay, state.settings);
      if(one > 0) estKm = one;
    }
    const estMin = Math.round(estKm/30*60);
    const estFuel = (estKm/100*fuel*this.fuelPrice()).toFixed(2);

    const totalKm = hasReal ? rr.totalKm.toFixed(1) : estKm.toFixed(1);
    const totalMin = hasReal ? rr.totalMinutes : estMin;
    const totalFuel = hasReal ? rr.fuelCost : estFuel;
    // Consecutive same-student stops (e.g. a δίωρο/double lesson) show as one
    // visit, not two separate numbered stops with a fake "trip" between them
    // — the tutor never actually leaves and comes back.
    const stopsToShow = this._mergeConsecutiveRouteStops(hasReal ? rr.stops : orderedEst);

    return `
      <div class="route-stats-row">
        <div class="route-stat">
          <div class="route-stat-val" style="color:var(--green)">${totalKm}<span style="font-size:15px;color:var(--text2)">km</span></div>
          <div class="route-stat-label">${hasReal?t('route_real'):t('route_estimated')} ${t('route_distance')} · ${t('km_incl_return')}</div>
        </div>
        <div class="route-stat">
          <div class="route-stat-val" style="color:var(--blue)">${totalMin}<span style="font-size:15px;color:var(--text2)">${t('unit_min')}</span></div>
          <div class="route-stat-label">${t('route_travel')}${hasReal?'':t('route_travel_estimated_suffix')}</div>
        </div>
        <div class="route-stat">
          <div class="route-stat-val" style="color:var(--orange)">€${totalFuel}</div>
          <div class="route-stat-label">${t('route_fuel')}${hasReal?'':t('route_travel_estimated_suffix')}</div>
        </div>
      </div>
      <div class="section-title">${t('route_stops')} · ${DAYS_FULL[state.routeDay]||'—'}</div>
      ${this._detourNoteHtml(slots)}
      <div style="padding:0 0 8px">
        ${this.buildStopList(stopsToShow, hasReal, hasReal
          ? {km: rr.returnKm, min: rr.returnMin}
          : {km: estReturnKm, min: Math.round(estReturnKm/30*60)})}
      </div>
    `;
  },

  // ---- HANDOFF TO GOOGLE MAPS ----
  // The app plans the week; the phone drives it. A standard Maps link, one
  // stop at a time — no API key, no account, nothing leaves the device until
  // the user taps.
  //
  // Deliberately per stop rather than a whole-day route: Google's URL API
  // accepts at most 9 intermediate waypoints, so a full day would silently
  // lose stops on a busy afternoon. One stop always works.
  //
  // A geocoded coordinate is preferred over the address text. The address was
  // already resolved once here, and re-resolving the same string in another
  // app is where "it took me to the wrong Γούναρη" comes from.
  _mapPoint(id, address){
    const c = id && state.coords[id];
    if(c && typeof c.lat === 'number' && typeof c.lon === 'number') return `${c.lat},${c.lon}`;
    return address || '';
  },

  // Directions FROM the previous stop TO this one. Sending only a destination
  // makes Google start from wherever the phone is; the leg the person actually
  // drives is previous stop -> this stop. The FIRST stop has no start here on
  // purpose: Google then starts from where the phone is, which is where the
  // person is when they set off.
  buildGoogleLegUrl(from, to){
    const dest = this._mapPoint(to && to.id, to && to.address);
    if(!dest) return null;
    const origin = from ? this._mapPoint(from.id, from.address) : '';
    const params = { api:'1', travelmode:'driving', destination: dest };
    if(origin) params.origin = origin;
    return 'https://www.google.com/maps/dir/?' + new URLSearchParams(params).toString();
  },

  // The Google Maps APP's own link. An https://www.google.com/maps link opened
  // from a home-screen web app stays in a browser sheet on iPhone instead of
  // opening the app; this scheme opens the app when it is installed.
  buildGoogleAppUrl(from, to){
    const dest = this._mapPoint(to && to.id, to && to.address);
    if(!dest) return null;
    const origin = from ? this._mapPoint(from.id, from.address) : '';
    const params = { daddr: dest, directionsmode: 'driving' };
    if(origin) params.saddr = origin;
    return 'comgooglemaps://?' + new URLSearchParams(params).toString();
  },

  _isAndroid(){
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return /Android/.test(ua);
  },

  // google.navigation: starts driving directions in the installed Maps app;
  // the fallback URL (no app) is the web link.
  buildAndroidNavUrl(to){
    const dest = this._mapPoint(to && to.id, to && to.address);
    if(!dest) return null;
    const fb = this.buildGoogleLegUrl(null, to);
    return 'intent://navigation?q=' + encodeURIComponent(dest) + '&mode=d#Intent;scheme=google.navigation;package=com.google.android.apps.maps;S.browser_fallback_url=' + encodeURIComponent(fb) + ';end';
  },

  _isIOS(){
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return /iPhone|iPad|iPod/.test(ua) ||
      (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  },

  // Open the leg in the Maps app. On iPhone the app's own scheme is used and
  // NOTHING else is opened: iOS keeps the page in front while it asks "Open in
  // Google Maps?", so a timed fallback to the web link fired alongside the
  // question and sent the person to the app store instead. If the app is not
  // installed iOS says so itself. Elsewhere the web link is enough: Android
  // hands it to the app by itself.
  openLegInMaps(from, to){
    const web = this.buildGoogleLegUrl(from, to);
    if(!web){ Toast.show(t('toast_no_stop_location'),'error'); return; }
    if(this._isIOS()){ window.location.href = this.buildGoogleAppUrl(from, to); return; }
    const nav = this._isAndroid() && this.buildAndroidNavUrl(to);
    // Android: the navigation intent opens the Maps app straight into
    // turn-by-turn, with no browser tab and no consent page.
    if(nav){ window.location.href = nav; return; }
    window.open(web, '_blank', 'noopener');
  },

  // A position far from home is almost always a wrong lookup (a street name
  // that also exists in another city), and it sends the map to the wrong town.
  // Returns the distance in km when it is suspicious, else 0.
  FAR_KM: 60,
  suspiciousDistanceKm(id){
    const c = state.coords && state.coords[id];
    const h = state.coords && state.coords['home'];
    if(!Scheduler.validCoord(c) || !Scheduler.validCoord(h)) return 0;
    const km = Scheduler.haversineKm(h, c);
    return km > this.FAR_KM ? km : 0;
  },

  buildGoogleStopUrl(id, address){
    const pt = this._mapPoint(id, address);
    if(!pt) return null;
    // URLSearchParams, not string concatenation: an address containing & or #
    // would otherwise inject parameters into the link.
    return 'https://www.google.com/maps/dir/?' +
      new URLSearchParams({ api:'1', travelmode:'driving', destination: pt }).toString();
  },

  openStopInMaps(day, idx){
    const slots = (state.schedule[day]||[]).sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    const stop = this._mergeConsecutiveRouteStops(slots)[idx];
    if(!stop) return;
    const merged = this._mergeConsecutiveRouteStops(slots);
    const prev = idx > 0 ? { id: merged[idx-1].studentId, address: merged[idx-1].address } : null;
    this.openLegInMaps(prev, { id: stop.studentId, address: stop.address });
  },

  // Say plainly when a day's driving is longer than the stops require.
  //
  // The scheduler already tries to untangle each day, so whatever is left is
  // forced by when people are actually free — which is worth telling the user,
  // because they are the only one who can change it (move a lesson, widen a
  // window).
  _detourNoteHtml(slots){
    if(!slots || slots.length < 3) return '';
    let d;
    try{ d = Scheduler.dayDetour(slots, state.routeDay, state.settings); }catch(e){ return ''; }
    if(!d || !d.best || d.ratio < 1.15) return '';
    const extra = d.km - d.best;
    if(extra < 1) return '';
    return `<div style="margin:0 16px 8px;background:rgba(217,119,6,.07);border:1px solid rgba(217,119,6,.25);border-radius:10px;padding:10px 14px;font-size:14.5px;color:var(--orange,#d97706);line-height:1.45">
      ${tf('route_detour_note',{km:extra.toFixed(1), pct:Math.round((d.ratio-1)*100)})}
    </div>`;
  },

  buildStopList(stops, hasReal, back){
    let html = `
      <div class="stop-item">
        <div class="stop-num home">${ico('home', 16)}</div>
        <div class="stop-info">
          <div class="stop-name">${t('route_start')}</div>
          <div class="stop-addr">${esc(state.settings.homeAddress||t('route_home_label'))}</div>
        </div>
      </div>
      <div class="stop-connector" style="margin-left:29px"></div>
    `;
    stops.forEach((stop, i) => {
      const travelRow = hasReal && stop.travelMin
        ? `<span class="stop-travel-row" style="color:var(--blue)">${stop.travelMin}${t('unit_min')} ${t('route_driving_suffix')} · ${Number(stop.travelKm||0).toFixed(1)}km</span>` : '';
      const displayEnd = stop._mergedEnd || stop._end || stop.end;
      const mergeTag = stop._mergedCount>1 ? `<span class="merge-badge" style="margin-left:6px">${stop._mergedCount}×${stop.duration}${t('unit_min')}</span>` : '';
      html += `
        <div class="stop-item" data-swipe="slot:${state.routeDay}:${esc(stop.studentId)}:${stop.start}:${stop._mergedEnd||stop.end}" style="background:var(--bg)">
          <div class="stop-num">${i+1}</div>
          <div class="stop-info">
            <div class="stop-name">${esc(stop.studentName||'—')}${mergeTag}</div>
            <div class="stop-addr">${esc(stop.address||'—')}</div>
            <div class="stop-travel"><span class="stop-travel-row">${ico('clock', 12)} ${t('route_arrival_label')} ${stop._start||stop.start} – ${displayEnd}${subjectText(stop.subject) ? ' · ' + esc(subjectText(stop.subject)) : ''}</span>${travelRow}</div>
            <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:13px;padding:3px 9px;margin-top:6px"
              data-click="App.openStopInMaps" data-args="${jsa(state.routeDay, i)}">${ico('map', 12)} Google Maps</button>
          </div>
        </div>
        ${i<stops.length-1?'<div class="stop-connector" style="margin-left:29px"></div>':''}
      `;
    });
    html += `
      <div class="stop-connector" style="margin-left:29px"></div>
      <div class="stop-item">
        <div class="stop-num home">${ico('home', 16)}</div>
        <div class="stop-info">
          <div class="stop-name">${t('route_return')}</div>
          <div class="stop-addr">${esc(state.settings.homeAddress||t('route_home_label'))}</div>
          ${back && back.km!=null && stops.length ? `<div class="stop-travel"><span class="stop-travel-row" style="color:var(--blue)">${back.min||0}${t('unit_min')} ${t('route_driving_suffix')} · ${Number(back.km||0).toFixed(1)}km</span></div>` : ''}
        </div>
      </div>
    `;
    return html;
  },

  async calcRoute(){
    const btn = document.getElementById('calc-route-btn');
    const day = state.routeDay;
    const slots = (state.schedule[day]||[]).sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start));
    if(btn){ btn.innerHTML='<span class="spinner"></span>'; btn.disabled=true }

    try{
      // Use the same provider the scheduler uses. This screen previously
      // hardcoded Nominatim + OSRM even when a HERE key was configured, so the
      // distances/times shown here were computed by a different engine (and
      // without traffic) than the ones the schedule was actually built from —
      // two different answers for the same journey.
      const hereKey = getHereKey();
      const geo = (addr)=> Router.geocode(addr);
      // Nominatim's public server requires ~1 req/sec. HERE has no such limit,
      // and neither does the proxy — it caches and paces on its own side.
      const geoPause = hereAvailable() ? 0 : 1100;

      if(!state.coords['home']){
        const c = await geo(state.settings.homeAddress);
        if(c){ state.coords['home']=c; Storage.saveCoords(state.coords) }
        if(geoPause) await new Promise(r=>setTimeout(r,geoPause));
      }
      for(const slot of slots){
        if(!state.coords[slot.studentId]){
          const c = await geo(slot.address);
          if(c){ state.coords[slot.studentId]=c; Storage.saveCoords(state.coords) }
          if(geoPause) await new Promise(r=>setTimeout(r,geoPause));
        }
      }

      const homeC = state.coords['home'] || Scheduler.coordsHash(state.settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα');

      // Real road matrix. With a HERE key this is traffic-aware for the day
      // actually being viewed (Saturday routes at off-peak, weekdays at the
      // afternoon peak, matching how the schedule was planned); OSRM is the
      // traffic-free fallback.
      const allCoords = [homeC, ...slots.map(s=>state.coords[s.studentId]||Scheduler.coordsHash(s.address))];
      let matrix = null;
      // hereAvailable(), not hereKey: with the proxy there is no key in the
      // browser at all, so gating on the key sent the Route screen to OSRM while
      // the schedule itself had been planned with HERE's traffic times — two
      // different figures for the same drive.
      if(hereAvailable() && allCoords.length >= 2){
        const dep = new Date();
        if(Number(day)>=6) dep.setHours(11,0,0,0); else dep.setHours(17,0,0,0);
        matrix = await Router.getHereMatrix(allCoords, hereKey, dep.toISOString()).catch(()=>null);
      }
      if(!matrix) matrix = await Router.getMatrix(allCoords);

      let orderedSlots, totalKm=0, totalMin=0;
      if(matrix && matrix.durations){
        // Visit order follows the already-scheduled lesson times (`slots` is
        // sorted chronologically), NOT a shortest-driving-route reorder —
        // lesson times are fixed, so "visit the geographically nearest stop
        // next" is meaningless when it would mean showing up before or long
        // after that lesson's actual scheduled time. allCoords[i+1]
        // corresponds to slots[i] index-for-index (allCoords[0] is home).
        orderedSlots = slots;
        const processedStops=[];
        let prevIdx=0; // home
        for(let i=0;i<orderedSlots.length;i++){
          const toIdx=i+1;
          const tMin = Math.round((matrix.durations[prevIdx][toIdx]||0)/60);
          const tKm  = ((matrix.distances?.[prevIdx]?.[toIdx]||0)/1000);
          totalMin += tMin; totalKm += tKm;
          processedStops.push({...orderedSlots[i], travelMin:tMin, travelKm:tKm.toFixed(1)});
          prevIdx = toIdx;
        }
        // Arrival time = previous stop's departure + real travel time + 2 min buffer
        // (first stop keeps its originally scheduled start as the anchor)
        for(let i=0;i<processedStops.length;i++){
          if(i===0){
            processedStops[i]._start = processedStops[i].start;
            processedStops[i]._end = processedStops[i].end;
          } else {
            const prevEndMin = Scheduler.toMin(processedStops[i-1]._end);
            const arrivalMin = prevEndMin + (processedStops[i].travelMin||0) + 2;
            processedStops[i]._start = Scheduler.toTime(arrivalMin);
            processedStops[i]._end = Scheduler.toTime(arrivalMin + processedStops[i].duration);
          }
        }
        // Return home
        const returnKm = (matrix.distances?.[prevIdx]?.[0]||0)/1000;
        const returnMin = Math.round((matrix.durations[prevIdx][0]||0)/60);
        totalKm += returnKm;
        totalMin += returnMin;

        const fuel=state.settings.fuelConsumption||7;
        state.routeResults[day] = {
          stops: processedStops, totalKm, totalMinutes: totalMin, returnKm, returnMin,
          fuelCost: (totalKm/100*fuel*this.fuelPrice()).toFixed(2),
          _key: this.dayKey(day)
        };
      } else {
        // Fallback: NN with estimate
        // Same fixed-chronological-order rule as the matrix path above.
        orderedSlots=slots;
        let prev=homeC;
        const ps=[];
        for(const sl of orderedSlots){
          const c=state.coords[sl.studentId]||Scheduler.coordsHash(sl.address);
          const km=Router.estimateKm(prev,c);
          totalKm+=km; totalMin+=Math.round(km/30*60);
          ps.push({...sl,travelMin:Math.round(km/30*60),travelKm:km.toFixed(1)});
          prev=c;
        }
        // Arrival time = previous stop's departure + estimated travel + 2 min buffer
        for(let i=0;i<ps.length;i++){
          if(i===0){
            ps[i]._start = ps[i].start;
            ps[i]._end = ps[i].end;
          } else {
            const prevEndMin = Scheduler.toMin(ps[i-1]._end);
            const arrivalMin = prevEndMin + (ps[i].travelMin||0) + 2;
            ps[i]._start = Scheduler.toTime(arrivalMin);
            ps[i]._end = Scheduler.toTime(arrivalMin + ps[i].duration);
          }
        }
        const returnKm=Router.estimateKm(prev,homeC), returnMin=Math.round(returnKm/30*60);
        totalKm+=returnKm; totalMin+=returnMin;
        const fuel=state.settings.fuelConsumption||7;
        state.routeResults[day]={stops:ps,totalKm,totalMinutes:totalMin,returnKm,returnMin,fuelCost:(totalKm/100*fuel*this.fuelPrice()).toFixed(2),_key:this.dayKey(day)};
      }
    }catch(e){
      Toast.show(t('toast_calc_error'),'error');
    }

    if(btn){ btn.innerHTML=`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="10" r="3"/><path d="M12 21.7C17.3 17 20 13 20 10a8 8 0 10-16 0c0 3 2.7 6.9 8 11.7z"/></svg> ${t('route_calc')}`; btn.disabled=false }
    this.renderRoute();
  },

  // ---- SETTINGS ----
  VERSION: 'v0.9 Beta',

  renderSettings(){
    const s = document.getElementById('screen-settings');
    const st = state.settings;
    const allDays = [1,2,3,4,5,6,7];

    const blockedHtml = (st.blockedSlots||[]).length===0
      ? `<p style="font-size:15px;color:var(--text3);padding:8px 0">${t('no_blocked_times')}</p>`
      : (st.blockedSlots||[]).map((b,i)=>`
          <div class="blocked-slot">
            <div class="blocked-slot-info">
              <div class="blocked-slot-time">${b.start} – ${b.end}</div>
              <div class="blocked-slot-day">${DAYS_FULL[b.day]}${b.reason ? ' · ' + esc(b.reason) : ''}${b.address ? ` · ${ico('pin', 11)} ${esc(b.address)}` : ''}</div>
            </div>
            <button class="btn-icon" data-click="App.deleteBlock" data-args="${jsa(i)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>`).join('');

    s.innerHTML = `
      <div class="topbar">
        <div class="topbar-inner">
          <div>
            <div class="logo">Route<span>Pal</span></div>
            <div class="topbar-sub">${t('settings_title')}</div>
          </div>
        </div>
      </div>

      <div class="section-title">${t('settings_personal')}</div>
      <div class="card">
        <div class="form-group" style="margin-bottom:10px">
          <label>${t('settings_name')}</label>
          <input type="text" id="set-name" value="${esc(st.teacherName||'')}" placeholder="${t('settings_name_placeholder')}">
        </div>
        <div class="form-group" style="margin:0;position:relative">
          <label>${t('settings_home_address')}
            <span id="set-home-geo-status">${this._homeGeoStatusHtml()}</span>
          </label>
          <div style="position:relative"><div style="display:flex;gap:6px">
            <input type="text" id="set-home" value="${esc(st.homeAddress||'')}" placeholder="${t('settings_home_placeholder')}" autocomplete="off" style="flex:1"
              data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'set-home-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'set-home-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'set-home-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'set-home-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('set-home-suggest')}">
            <button type="button" class="btn-icon" title="${esc(t('gps_here'))}" data-click="App.hereNow" data-args="${jsa('set-home')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg>
          </button>
          <button type="button" class="btn-icon" title="${t('form_pick_on_map')}" data-click="App.openMapPicker" data-args="${jsa('set-home')}">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
            </button>
          </div>
          <div id="set-home-suggest" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:9999;background:var(--bg2);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:220px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div></div>
          <button type="button" class="chip chip-gray" id="set-map-btn" aria-pressed="false" style="border:none;cursor:pointer;margin-top:8px;min-height:32px"
            data-click="App.toggleHomeMap">${ico('map', 14)} ${esc(t('form_map_show'))}</button>
          <div id="set-home-wrap" style="display:none">
          <div id="set-home-map" style="height:170px;border-radius:10px;overflow:hidden;background:var(--bg3);position:relative;isolation:isolate;margin-top:8px"></div>
          </div>
        </div>
      </div>

      <div class="section-title">${t('settings_workdays')}</div>
      <div class="card">
        <div class="day-toggles" id="tour-days">
          ${allDays.map(d=>`
            <div class="day-toggle ${st.workDays.includes(d)?'on':''}" id="wday-${d}" data-click="App.toggleWorkDay" data-args="${jsa(d)}">${DAYS[d]}</div>
          `).join('')}
        </div>
      </div>

      <div class="section-title">${t('settings_hours_per_day')}</div>
      <div class="card">
        <div class="settings-sub" style="margin-bottom:6px">${esc(t('settings_split_hint'))}</div>
        ${allDays.filter(d=>st.workDays.includes(d)).map(d=>`
          <div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--border)">
            <span style="width:36px;font-size:15px;font-weight:600;color:var(--text2)">${DAYS[d]}</span>
            <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px" id="dh-rows-${d}">
              ${(this.dayIntervals(d).length ? this.dayIntervals(d) : [{start:'',end:''}])
                .map((iv,k)=>this._dayIntervalRowHtml(d,k,iv)).join('')}
            </div>
          </div>
          <button class="chip chip-gray" style="border:none;cursor:pointer;font-size:14px;padding:6px 10px;min-height:36px;margin:4px 0 6px 46px"
            data-click="App.addDayInterval" data-args="${jsa(d)}">＋ ${esc(t('settings_add_interval'))}</button>
          ${!st.dayHours?.[d] ? `<p style="font-size:14px;color:var(--orange);padding:2px 0 6px">${tf('settings_day_hours_missing',{day:DAYS_FULL[d]})}</p>` : ''}`).join('')}
        <p id="no-workdays" style="font-size:15px;color:var(--text3);padding:8px 0;display:${st.workDays.length===0?'block':'none'}">${t('settings_workday_hint')}</p>
      </div>

      <div class="card">
        <div class="form-group" style="margin:0">
          <label>${t('settings_spacing_label')}</label>
          <select id="set-spacing">
            <option value="strict" ${st.avoidConsecutiveDays==='strict'?'selected':''}>${t('spacing_strict')}</option>
            <option value="1" ${st.avoidConsecutiveDays!==false&&st.avoidConsecutiveDays!=='strict'?'selected':''}>${t('spacing_yes')}</option>
            <option value="0" ${st.avoidConsecutiveDays===false?'selected':''}>${t('spacing_no')}</option>
          </select>
          <div class="settings-sub">${t('settings_spacing_hint')}</div>
        </div>
      </div>

      <div style="padding:16px 16px 4px">
        <button class="btn btn-primary btn-full" data-click="App.saveSettings">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
          ${t('settings_save')}
        </button>
      </div>

      <div class="card" style="margin-top:16px">
        <button class="btn btn-secondary btn-full" data-click="App.replayWelcome">${ico('flag', 14)} ${esc(t('ob_replay'))}</button>
        <div class="settings-sub" style="margin-top:6px">${esc(t('ob_replay_hint'))}</div>
        <button class="btn btn-secondary btn-full" style="margin-top:10px" data-click="App.tourStart">${ico('flag', 14)} ${esc(t('tour_replay'))}</button>
        <div class="settings-sub" style="margin-top:6px">${esc(t('tour_replay_hint'))}</div>
      </div>

      <div class="section-title">${t('demo_sets_title')}</div>
      <div class="card">
        <div class="settings-sub" style="margin-bottom:8px">${esc(t('demo_sets_hint'))}</div>
        ${state.settings.demoSet ? `<button class="btn btn-primary btn-full" style="margin-bottom:8px" data-click="App.restoreFromDemoSet">${esc(t(this.demoSetStash() ? 'demo_set_restore' : 'demo_set_clear'))}</button>` : ''}
        <div style="display:flex;flex-direction:column;gap:8px">
          ${this.DEMO_SETS.map(x => `<button class="btn btn-secondary btn-full" data-click="App.loadDemoSet" data-args="${jsa(jss(x.id))}">${ico('flag', 14)} ${esc(t(x.label))}${state.settings.demoSet === x.id ? ' ✓' : ''}</button>`).join('')}
        </div>
      </div>

      <div class="section-title">${t('settings_copy_title')}</div>
      <div class="card">
        <div class="settings-sub" style="margin-bottom:8px">${t('settings_copy_hint')}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-secondary" style="flex:1 1 140px" data-click="App.exportData"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> ${t('settings_copy_save')}</button>
          <button class="btn btn-secondary" style="flex:1 1 140px" data-click="App.importData"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> ${t('settings_copy_load')}</button>
        </div>
      </div>
      ${Feedback.buttonHtml()}
      <details id="set-more" class="fold fold-plain" style="margin:8px 16px 0" data-toggle="App.rememberFold" data-toggle-args="${jsa('settingsMoreOpen', UI_EL)}" ${state.settingsMoreOpen ? 'open' : ''}>
        <summary>${t('settings_more')}</summary>
      <div style="margin:0 -16px">
      <div class="section-title">${t('settings_profession')}</div>
      <div class="card">
        <div class="form-group" style="margin:0">
          <select id="set-profession" data-change="App.setProfession" data-change-args="${jsa(UI_VALUE)}">
            ${getProfessions().map(p=>`<option value="${p.value}" ${(st.profession||'other')===p.value?'selected':''}>${p.label}</option>`).join('')}
          </select>
          <div class="settings-sub" style="margin-top:6px">${esc(Professions.summary(st.profession||'other'))}</div>
          <button type="button" class="btn btn-secondary btn-full" style="margin-top:8px" data-click="App.offerOwnProfessionPreset">${esc(t('prof_suggested_btn'))}</button>
        </div>
        <div class="form-group" style="margin:12px 0 0">
          <label for="set-durs">${t('prof_durations_label')}</label>
          <input type="text" id="set-durs" inputmode="numeric" value="${esc((st.durationChoices||[]).join(', '))}" placeholder="${esc(Professions.preset(st.profession).durations.join(', '))}">
          <div class="settings-sub" style="margin-top:4px">${t('prof_durations_hint')}</div>
        </div>
        <div class="form-group" style="margin:12px 0 0">
          <label for="set-remind">${t('remind_before_label')}</label>
          <select id="set-remind">
            ${[15,30,60,120,1440].map(n=>`<option value="${n}" ${App.remindMin()===n?'selected':''}>${t('remind_before_'+n)}</option>`).join('')}
          </select>
          <div class="settings-sub" style="margin-top:4px">${t('remind_before_hint')}</div>
        </div>
        <div class="form-group" style="margin:12px 0 0">
          <label for="set-change-msg">${t('settings_notify_label')}</label>
          <textarea id="set-change-msg" rows="4" placeholder="${esc(t('notify_msg_default'))}">${esc(st.changeMessage||'')}</textarea>
          <div class="settings-sub" style="margin-top:4px">${t('settings_notify_hint')}</div>
        </div>
        <div class="form-group" style="margin:12px 0 0">
          <label for="set-perweek">${t('prof_perweek_label')}</label>
          <select id="set-perweek">
            ${[1,2,3,4,5,6,7].map(n=>`<option value="${n}" ${Professions.defaultPerWeek(st)===n?'selected':''}>${n}×</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="section-title">${t('settings_personal')}</div>
      <div class="card">
        <div class="form-group" style="margin-bottom:10px">
          <label>${t('settings_country_code')}</label>
          <input type="text" id="set-country-code" inputmode="numeric" value="${esc(st.countryCode||'30')}" placeholder="30">
          <div class="settings-sub" style="margin-top:4px">${t('settings_country_code_hint')}</div>
        </div>
        <div class="form-group" style="margin:0">
          <label>${t('settings_workplace')}</label>
          <div style="position:relative"><div style="display:flex;gap:6px">
            <input type="text" id="set-workplace" value="${esc(st.workplaceAddress||'')}" placeholder="${esc(t('settings_workplace_ph'))}" autocomplete="off" style="flex:1"
              data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'set-work-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'set-work-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'set-work-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'set-work-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('set-work-suggest')}">
            <button type="button" class="btn-icon" title="${esc(t('gps_here'))}" data-click="App.hereNow" data-args="${jsa('set-workplace')}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg></button>
            <button type="button" class="btn-icon" title="${t('form_pick_on_map')}" data-click="App.openMapPicker" data-args="${jsa('set-workplace')}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg></button>
          </div>
          <div id="set-work-suggest" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:9999;background:var(--bg2);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:220px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div></div>
          ${st.workplaceAddress ? `<div class="settings-sub" style="margin-top:4px">${state.coords.workplace ? ico('pin', 11) + ' ' + esc(t('workplace_located')) : esc(t('workplace_not_located'))}</div>` : ''}
          <div class="settings-sub" style="margin-top:4px">${t('settings_workplace_hint')}</div>
        </div>
      </div>

      <div class="section-title">${t('settings_hours_per_day')}</div>
      <div class="card">
        <div class="form-group" style="margin:0">
          <label>${t('settings_end_flex')}</label>
          <input type="number" id="set-end-flex" value="${Number(st.endFlexMin)||0}" min="0" max="60" step="5">
          <div class="settings-sub" style="margin-top:4px">${t('settings_end_flex_hint')}</div>
        </div>
        ${AiAssist.available() ? `<div class="form-group" style="margin:12px 0 0">
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="set-ai" ${AiAssist.on() ? 'checked' : ''}
            data-change="App.setAiAssist" data-change-args="${jsa(UI_CHECKED)}"> ${t('settings_ai')}</label>
          <div class="settings-sub" style="margin-top:4px">${t('settings_ai_hint')}</div>
        </div>` : ''}
        ${Usage.available() ? `<div class="form-group" style="margin:12px 0 0">
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="set-usage" ${Usage.on() ? 'checked' : ''}
            data-change="Usage.setConsent" data-change-args="${jsa(UI_CHECKED)}"> ${t('settings_usage')}</label>
          <div class="settings-sub" style="margin-top:4px">${t('settings_usage_hint')}</div>
        </div>` : ''}
      </div>

      <div class="section-title">${t('settings_travel_fuel')}</div>
      <div class="card">
        <div class="form-row">
          <div class="form-group" style="margin:0">
            <label>${t('settings_fuel_consumption_label')}</label>
            <input type="number" id="set-fuel" value="${esc(st.fuelConsumption||7)}" min="3" max="25" step="0.5">
          </div>
          <div class="form-group" style="margin:0">
            <label>${t('settings_fuel_price_label')}</label>
            <div style="display:flex;align-items:center;gap:6px"><input type="text" inputmode="decimal" id="set-fuel-price" value="${(Number(st.fuelPrice)||1.8).toFixed(2).replace('.', ',')}" autocomplete="off" style="flex:1"><span aria-hidden="true">€</span></div>
          </div>
        </div>
        <div class="form-group" style="margin:10px 0 0">
          <label for="set-fuel-type">${t('settings_fuel_type')}</label>
          <select id="set-fuel-type">
            ${['petrol','diesel','lpg'].map(k => `<option value="${k}" ${(st.fuelType||'petrol')===k?'selected':''}>${t('fuel_'+k)}</option>`).join('')}
          </select>
          <div class="settings-sub" style="margin-top:4px">${t('settings_fuel_type_hint')}</div>
        </div>
        <div class="form-group" style="margin:10px 0 0">
          <label>${t('settings_margin_label')}</label>
          <input type="number" id="set-margin" value="${esc(st.travelMargin??3)}" min="0" max="30">
        </div>
        <div class="form-group" style="margin:10px 0 0">
          <label>${t('settings_home_gap_label')}</label>
          <input type="number" id="set-home-gap" value="${esc(st.homeGapMin||0)}" min="0" max="480" step="15">
          <div class="settings-sub" style="margin-top:4px">${t('settings_home_gap_hint')}</div>
        </div>
        <div class="form-group" style="margin:10px 0 0">
        </div>
        <div class="form-group" style="margin:0">
          <label>${t('settings_lunch_label')}</label>
          <select id="set-lunch">
            <option value="0" ${st.lunchBreak===0?'selected':''}>${t('settings_lunch_none')}</option>
            <option value="30" ${st.lunchBreak===30?'selected':''}>${t('settings_lunch_30')}</option>
            <option value="60" ${st.lunchBreak===60?'selected':''}>${t('settings_lunch_60')}</option>
          </select>
        </div>
        <div class="form-group" style="margin:12px 0 0">
          <label>${t('settings_maxday_label')}</label>
          <select id="set-maxday">
            ${[0,2,3,4,5,6,8].map(n=>`<option value="${n}" ${(st.maxPerDay||0)===n?'selected':''}>${n?n:t('settings_maxday_none')}</option>`).join('')}
          </select>
          <div class="settings-sub">${t('settings_maxday_hint')}</div>
        </div>
      </div>

      <div class="section-title">${t('settings_blocked')}</div>
      <div class="card" id="blocked-list">
        ${blockedHtml}
      </div>
      <div style="padding:0 16px 4px">
        <button class="btn btn-secondary btn-full" data-click="App.openBlockDrawer">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          ${t('settings_add_block')}
        </button>
      </div>

      <div class="section-title">${t('settings_install')}</div>
      <div class="card">
        <p style="font-size:15px;color:var(--text2);margin-bottom:12px;line-height:1.5">${t('settings_install_desc')}</p>
        <button class="btn btn-secondary btn-full" data-click="App.openInSafari">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 010 20M12 2a15.3 15.3 0 000 20"/></svg>
          ${t('settings_open_safari')}
        </button>
      </div>

      <div class="section-title">${t('settings_language')}</div>
      <div class="card">
        <select id="set-language" data-change="App.setLanguage" data-change-args="${jsa(UI_VALUE)}">
          <option value="el" ${curLang()==='el'?'selected':''}>🇬🇷 Ελληνικά</option>
          <option value="en" ${curLang()==='en'?'selected':''}>🇬🇧 English</option>
          <option value="fr" ${curLang()==='fr'?'selected':''}>🇫🇷 Français</option>
          <option value="de" ${curLang()==='de'?'selected':''}>🇩🇪 Deutsch</option>
        </select>
      </div>

      <div class="section-title">${t('settings_theme')}</div>
      <div class="card">
        <select id="set-theme" data-change="App.setTheme" data-change-args="${jsa(UI_VALUE)}">
          <option value="system" ${(state.settings.theme||'system')==='system'?'selected':''}>${t('theme_system')}</option>
          <option value="light" ${state.settings.theme==='light'?'selected':''}>${t('theme_light')}</option>
          <option value="dark" ${state.settings.theme==='dark'?'selected':''}>${t('theme_dark')}</option>
        </select>
      </div>

      <div class="card-sm" style="display:flex;align-items:center;gap:8px;font-size:15px;margin-bottom:12px">
        <span class="beta-badge">Beta</span><span style="flex:1">${esc(t('beta_note'))}</span>
        <button class="chip chip-gray" style="border:none;cursor:pointer;min-height:36px" data-click="App.openNews">${esc(t('news_open'))}</button>
      </div>
      <div class="section-title">${t('sync_title')}</div>
      <div class="card">
        ${!Sync.available() ? `
          <p style="font-size:15px;color:var(--text3);margin:0">${t('sync_unavailable')}</p>
        ` : (()=>{ const sy = this.syncState(); return sy ? `
          <div style="font-size:14px;color:var(--text2);margin-bottom:6px">${
            sy.primary ? t('sync_this_is_primary') : t('sync_this_is_reader')}</div>
          <div style="font-family:ui-monospace,monospace;font-size:16.5px;letter-spacing:.06em;background:var(--bg3);border-radius:10px;padding:10px 12px;text-align:center;word-break:break-all">${
            esc(Sync.format(sy.code))}</div>
          <div class="settings-sub" style="margin:6px 0 10px">${
            tf('sync_last_push',{when: this.prettyWhen(sy.lastPush)})}</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-secondary" style="flex:1;min-width:110px" data-click="App.copySyncCode">${t('sync_copy_code')}</button>
            <button class="btn btn-primary" style="flex:1;min-width:110px" data-click="App.syncPush">${t('sync_push')}</button>
            <button class="btn btn-secondary" style="flex:1;min-width:110px" data-click="App.syncPull">${t('sync_pull')}</button>
          </div>
          <button class="btn btn-secondary" style="width:100%;margin-top:8px" data-click="App.rotateSyncCode">${t('sync_rotate')}</button>
          <button class="btn btn-danger" style="width:100%;margin-top:8px" data-click="App.disableSync">${t('sync_off')}</button>
        ` : `
          <p style="font-size:15px;color:var(--text2);margin:0 0 10px">${t('sync_intro')}</p>
          <button class="btn btn-primary" style="width:100%" data-click="App.enableSync">${t('sync_enable')}</button>
          <div class="settings-sub" style="margin:14px 0 6px">${t('sync_join_hint')}</div>
          <div style="display:flex;gap:6px">
            <input type="text" id="sync-code-input" placeholder="ABCD-EFGH-..." autocomplete="off"
              style="flex:1;font-family:ui-monospace,monospace;letter-spacing:.05em">
            <button class="btn btn-secondary" data-click="App.joinSync">${t('sync_join')}</button>
          </div>
        `; })()}
      </div>

      <div class="section-title">${t('settings_data')}</div>
      <div class="card">
        <button class="btn btn-danger btn-full" data-click="App.resetApp" style="margin-bottom:10px">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
          ${t('settings_reset')}
        </button>
        <div class="settings-sub" style="margin:14px 0 6px">${t('diag_hint')}</div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-secondary" style="flex:1" data-click="App.exportDiagnostic">${t('diag_btn')}</button>
          <button class="btn btn-secondary" style="flex:1" data-click="App.copyDiagnostic">${t('diag_copy')}</button>
        </div>
        <button class="btn btn-danger btn-full" data-click="App.fullWipe" style="margin-top:10px">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
          ${t('settings_full_wipe')}
        </button>
      </div>
      <div class="section-title">${t('privacy_title')}</div>
      <div class="card">
        <div class="settings-sub" style="line-height:1.6">${t('privacy_local')}</div>
        <div class="settings-sub" style="line-height:1.6;margin-top:8px">${t('privacy_services')}</div>
        <div class="settings-sub" style="line-height:1.6;margin-top:8px">${t('privacy_minors')}</div>
        <div class="settings-sub" style="line-height:1.6;margin-top:8px">${t('privacy_delete')}</div>
      </div>
      </div>
      </details>
      <div class="settings-section" style="margin:14px 16px 0">
        <div class="form-group" style="margin:0">
          <label for="set-plan">${esc(t('plan_label'))}</label>
          <select id="set-plan" data-change="Plans.set" data-change-args="${jsa(UI_VALUE)}">
            ${['beta', 'free', 'basic', 'pro'].map(p => `<option value="${p}" ${Plans.current() === p ? 'selected' : ''}>${esc(t('plan_' + p))}${Plans.PRICE[p] ? ' · ' + esc(tf('plan_per_month', { eur: Plans.PRICE[p] })) : ''}</option>`).join('')}
          </select>
          <div class="settings-sub" style="margin-top:4px">${esc(t('plan_hint'))}</div>
        </div>
      </div>
      <p style="text-align:center;font-size:14px;color:var(--text3);margin:14px 16px 0">${esc(tf('copyright_line', { year: new Date().getFullYear() }))} · <span class="app-version">${esc(App.VERSION)}</span></p>
      <div style="height:16px"></div>
    `;
    // With a known home position and a map key, the map is shown under the
    // address from the start; without one it waits to be asked for.
    if(Scheduler.validCoord(state.coords && state.coords.home) && this._googleMapsApiKey())
      setTimeout(() => this._openLocMap('set-home-wrap', () => this.toggleHomeMap()), 0);
  },

  // Opens a closed address map (no-op when already open).
  _openLocMap(wrapId, toggle){
    const w = document.getElementById(wrapId);
    if(w && w.style.display === 'none') toggle();
  },

  // The home map is built only when asked for, like the one in the client form.
  toggleHomeMap(){
    const wrap = document.getElementById('set-home-wrap');
    if(!wrap) return;
    const open = wrap.style.display === 'none';
    wrap.style.display = open ? '' : 'none';
    document.getElementById('set-map-btn')?.setAttribute('aria-pressed', String(open));
    if(!open) return;
    const el = document.getElementById('set-home-map');
    if(el && el.__google_map) setTimeout(() => google.maps.event.trigger(el.__google_map, 'resize'), 50);
    else this.initHomeLocationMap();
  },

  openInSafari(){
    const url = location.href;
    // x-safari-https:// / x-safari-http:// opens URL directly in Safari on iOS
    const safariUrl = url.replace(/^(https?):\/\//, (_, p) => `x-safari-${p}://`);
    window.location.href = safariUrl;
    // Fallback after 800ms: copy link to clipboard
    setTimeout(()=>{
      if(navigator.clipboard){ navigator.clipboard.writeText(url).catch(()=>{}) }
      Toast.show(t('toast_link_copied'),'info');
    }, 800);
  },

  toggleWorkDay(d){
    const el = document.getElementById('wday-'+d);
    const idx = state.settings.workDays.indexOf(d);
    if(idx>=0){
      if(state.settings.workDays.length<=1){ Toast.show(t('toast_need_workday'),'error'); return }
      state.settings.workDays.splice(idx,1);
      el.classList.remove('on');
    } else {
      state.settings.workDays.push(d);
      state.settings.workDays.sort();
      el.classList.add('on');
    }
    // Re-render the hours section
    this.renderSettings();
  },

  setProfession(p){
    state.settings.profession = p;
    Storage.saveSettings(state.settings);
    this.updateNavLabels();
    this.renderSettings();
    this.offerProfessionPreset(p);
  },

  // The profession's suggested hours, lengths and rules, only on a yes. The
  // person's clients are not touched; every value stays changeable.
  offerOwnProfessionPreset(){ this.offerProfessionPreset(state.settings.profession || 'other'); },
  setAiAssist(on){ state.settings.aiAssist = !!on; if(!on) state.settings.voiceCloud = false; Storage.saveSettings(state.settings); },
  _obSetProf(v){ this._obProf = v; },
  offerProfessionPreset(p){
    const name = (getProfessions().find(x => x.value === p) || {}).label || p;
    this.confirm(tf('prof_apply_title', { prof: name }), tf('prof_apply_text', { summary: Professions.summary(p) }), () => {
      Professions.apply(state.settings, p);
      Storage.saveSettings(state.settings);
      this.updateNavLabels();
      this.renderSettings();
      Toast.show(tf('prof_applied', { prof: name }), 'success', 5000);
    }, t('prof_apply_ok'), false);
  },

  setLanguage(lang){
    state.settings.language = lang;
    Storage.saveSettings(state.settings);
    applyLanguageArrays();
    this.updateNavLabels();
    this.renderSettings();
    Toast.show(t('toast_settings_saved'),'success');
  },

  setScheduleQuality(q){
    state.settings.scheduleQuality = q;
    Storage.saveSettings(state.settings);
    Toast.show(t('toast_applies_next_refresh'),'info');
  },

  async saveSettings(){
    // Changing settings (work days/hours especially) mid-calculation means
    // whatever's running is now computing against stale input — stop it and
    // restart fresh with the new settings, instead of blocking the save or
    // silently finishing a run the user no longer wants.
    const wasRunning = state._schedulingInProgress;
    if(wasRunning){
      // Wait for the running calculation to actually unwind before rewriting
      // the settings it is reading. 3s was far too short — the persistent
      // repair phase has a 7-minute budget and only checks for cancellation
      // between iterations, so the old run routinely survived the wait and
      // then kept scheduling against half-updated settings.
      this.cancelScheduling();
      const cancelStart=Date.now();
      while(state._schedulingInProgress && Date.now()-cancelStart<15000){ await new Promise(r=>setTimeout(r,50)); }
    }
    const s = state.settings;
    const prevHome = s.homeAddress;
    // toggleWorkDay mutates state.settings.workDays as soon as it is tapped, so
    // the previous working days only survive in what was last persisted.
    const persisted = Storage.loadSettings() || {};
    const prevDays  = Array.isArray(persisted.workDays) ? persisted.workDays.slice() : [];
    const prevHours = persisted.dayHours || {};
    s.teacherName = document.getElementById('set-name')?.value?.trim()||'';
    s.homeAddress = document.getElementById('set-home')?.value?.trim()||'';
    const prevWork = s.workplaceAddress || '';
    s.workplaceAddress = document.getElementById('set-workplace')?.value?.trim() || '';
    // Digits only — '+30' or '0030' here would end up doubled inside wa.me links.
    s.countryCode = (document.getElementById('set-country-code')?.value||'').replace(/\D/g,'')
      || (s.countryCode||'30');
    // Travel is by car; speed and map corrections are no longer the person's
    // to set. A value saved earlier is kept, not reset.
    s.travelMode  = 'car';
    s.fuelConsumption = Number(document.getElementById('set-fuel')?.value)||7;
    {
      const fp = Number(String(document.getElementById('set-fuel-price')?.value || '').replace(',', '.'));
      if(fp > 0) s.fuelPrice = Math.min(5, fp);
      const ft = document.getElementById('set-fuel-type')?.value;
      if(['petrol','diesel','lpg'].includes(ft)) s.fuelType = ft;
    }
    s.travelMargin = Number(document.getElementById('set-margin')?.value)??3;
    { const hg = Math.round(Number(document.getElementById('set-home-gap')?.value) || 0); s.homeGapMin = hg >= 30 ? Math.min(480, hg) : 0; }
    {
      const sp = Number(document.getElementById('set-speed')?.value);
      if(sp > 0) s.avgCitySpeedKmh = sp;
    }
    // Entered as "% slower than the map", stored as a multiplier. An empty or
    // missing field keeps what was there: 0 is a legitimate answer (trust the
    // map) and must not be confused with "not filled in".
    {
      const raw = document.getElementById('set-time-factor')?.value;
      if(raw !== '' && raw != null && Number.isFinite(Number(raw)))
        s.osrmTimeFactor = 1 + Math.min(200, Math.max(0, Number(raw))) / 100;
    }
    // 0 is a real answer here, so ||0 would be wrong for any other value and
    // right for this one only by accident — clamp explicitly instead.
    {
      const f = Number(document.getElementById('set-end-flex')?.value);
      s.endFlexMin = Number.isFinite(f) ? Math.min(60, Math.max(0, f)) : 0;
    }
    // Το πεδίο αφαιρέθηκε: το κλειδί ζει πλέον στο backend. Ό,τι είχε ήδη
    // αποθηκευμένος χρήστης διατηρείται — η αφαίρεση ενός πεδίου δεν είναι
    // λόγος να πάψει να δουλεύει κάτι που δούλευε.
    s.hereApiKey = s.hereApiKey || '';
    s.lunchBreak = Number(document.getElementById('set-lunch')?.value)||0;
    s.maxPerDay = Number(document.getElementById('set-maxday')?.value)||0;
    { const el = document.getElementById('set-durs'); if(el){ const v = Professions.parseDurations(el.value); if(v) s.durationChoices = v; else delete s.durationChoices; } }
    { const el = document.getElementById('set-remind'); if(el) s.remindMin = Number(el.value) || 15; }
    { const el = document.getElementById('set-change-msg'); if(el){ const v = el.value.trim(); if(v) s.changeMessage = v.slice(0, 600); else delete s.changeMessage; } }
    { const el = document.getElementById('set-perweek'); if(el) s.defaultPerWeek = Number(el.value) || Professions.preset(s.profession).perWeek; }
    { const sp = document.getElementById('set-spacing'); if(sp) s.avoidConsecutiveDays = sp.value === 'strict' ? 'strict' : sp.value !== '0'; }

    // If home address changed, use the coord already resolved by autocomplete/
    // map-picker selection if we have one — avoids an extra geocode round-trip
    // and matches how student addresses are handled in saveStudent().
    if(s.homeAddress !== prevHome){
      if(this._homeAddrPendingCoord){
        state.coords['home'] = this._homeAddrPendingCoord;
      } else {
        delete state.coords['home'];
      }
      state.travelMatrix = null;
      state.travelMatrixPeak = null;
      state.travelMatrixOffPeak = null;
      Storage.saveCoords(state.coords);
    }
    this._homeAddrPendingCoord = null;
    if(s.workplaceAddress !== prevWork) this.syncWorkplace(true);

    // Day hours — one or several intervals per day.
    s.workDays.forEach(d=>{
      const rows = this.readDayIntervals(d).filter(iv=>iv.start && iv.end);
      if(rows.length) this.setDayIntervals(d, rows);
    });

    Storage.saveSettings(s);

    // Push the new hours through to everyone's availability.
    //
    // Days whose hours merely changed are recomputed straight away: the
    // student's exceptions are the truth, the window is only derived from them.
    // A day that has just been ADDED is different — nobody has ever said
    // anything about it, and quietly declaring every student free on a new
    // Saturday is exactly the kind of silent decision this app should not make.
    // So that one is asked.
    const sameHours = (a,b) => !!a === !!b && (!a || (a.start===b.start && a.end===b.end));
    const changedDays = s.workDays.filter(d => prevDays.includes(d) && !sameHours(prevHours[d], s.dayHours[d]));
    const addedDays   = s.workDays.filter(d => !prevDays.includes(d));
    try{
      const res = this.reapplyWorkingHours(changedDays);
      if(res.students) Toast.show(tf('toast_availability_updated',{n:res.students}),'info',6000);
    }catch(e){ console.error('reapplyWorkingHours failed', e); }
    if(addedDays.length && state.students.length){
      const names = addedDays.map(d=>DAYS_FULL[d]).join(', ');
      this.confirm(
        tf('confirm_new_workday_title',{days:names}),
        tf('confirm_new_workday_text',{n:state.students.length, days:names}),
        ()=>{
          try{
            const r2 = this.reapplyWorkingHours(addedDays);
            Toast.show(tf('toast_availability_updated',{n:r2.students}),'info',6000);
            state._scheduleStale = true;
            if(state.currentScreen==='home') this.renderHome();
          }catch(e){ console.error('reapplyWorkingHours failed', e); }
        },
        t('btn_apply'), false);
    }

    // Mark stale — don't auto-recalculate on an ordinary settings save. The
    // user regenerates explicitly via "Ανανέωση" whenever they're ready.
    // Exception: a calculation we just interrupted above DOES restart
    // automatically — the user was actively correcting input mid-run, not
    // idly tweaking a setting, so leaving them with a stale/cancelled
    // schedule and no calculation running would be a worse outcome.
    state._scheduleStale = true;
    if(state.currentScreen==='home') this.renderHome();
    Toast.show(t('toast_settings_saved'),'success');
    if(wasRunning) this.runAndNotify();
  },

  openBlockDrawer(){
    document.getElementById('drawer-block-body').innerHTML = `
      <div class="form-group">
        <label>${t('block_days_label')}</label>
        <div style="display:flex;flex-wrap:wrap;gap:6px">
          ${[1,2,3,4,5,6,7].map(d=>`<label class="chip chip-gray" style="cursor:pointer;min-height:36px;display:inline-flex;align-items:center;gap:4px"><input type="checkbox" id="bl-day-${d}" ${d===1?'checked':''}> ${DAYS[d]}</label>`).join('')}
        </div>
      </div>
      <div class="form-row">
        <div class="form-group" style="margin:0">
          <label>${t('block_from_label')}</label>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="bl-start" value="12:00">
        </div>
        <div class="form-group" style="margin:0">
          <label>${t('block_to_label')}</label>
          <input type="text" inputmode="numeric" maxlength="5" placeholder="--:--" autocomplete="off" data-t24 id="bl-end" value="14:00">
        </div>
      </div>
      <div class="form-group">
        <label>${t('block_reason_label')}</label>
        <input type="text" id="bl-reason" placeholder="${t('block_reason_placeholder')}">
      </div>
      <div class="form-group">
        <label>${t('block_place_label')}</label>
        <div style="position:relative">
          <input type="text" id="bl-addr" placeholder="${t('block_place_ph')}" autocomplete="off" style="width:100%"
            data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'bl-addr-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'bl-addr-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'bl-addr-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'bl-addr-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('bl-addr-suggest')}">
          <div id="bl-addr-suggest" style="display:none;position:absolute;left:0;right:0;top:100%;z-index:9999;background:var(--bg2);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:220px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div>
        </div>
        <div class="settings-sub" style="margin-top:4px">${t('block_place_hint')}</div>
      </div>
    `;
    this._blockAddrPendingCoord = null;
    document.getElementById('drawer-block-overlay').classList.add('open');
  },

  closeBlockDrawer(){
    document.getElementById('drawer-block-overlay').classList.remove('open');
  },

  async saveBlock(){
    const days  = [1,2,3,4,5,6,7].filter(d => document.getElementById('bl-day-' + d)?.checked);
    const start = document.getElementById('bl-start')?.value||'12:00';
    const end   = document.getElementById('bl-end')?.value||'14:00';
    const reason= document.getElementById('bl-reason')?.value?.trim()||'';
    const address = document.getElementById('bl-addr')?.value?.trim()||'';
    if(!days.length){ Toast.show(t('block_pick_day'),'error'); return; }
    if(Scheduler.toMin(end)<=Scheduler.toMin(start)){
      Toast.show(t('toast_end_after_start'),'error'); return
    }
    // A place: the picked suggestion's point, else the address looked up.
    let c = address ? this._blockAddrPendingCoord : null;
    if(address && !c){ try{ c = await Router.geocode(address); }catch(e){ c = null; } }
    if(address && !(c && Scheduler.validCoord(c))){ Toast.show(t('block_place_unknown'),'error'); return; }
    state.settings.blockedSlots = state.settings.blockedSlots||[];
    const stamp = Date.now().toString(36);
    for(const day of days){
      const b = { day, start, end, reason };
      if(address){
        b.id = stamp + day; b.address = address; b.lat = c.lat; b.lon = c.lon;
        state.coords['blk:' + b.id] = { lat: c.lat, lon: c.lon };
      }
      state.settings.blockedSlots.push(b);
    }
    if(address) Storage.saveCoords(state.coords);
    this._blockAddrPendingCoord = null;
    Storage.saveSettings(state.settings);
    state._scheduleStale = true;
    this.closeBlockDrawer();
    this.renderSettings();
    if(state.currentScreen==='home') this.renderHome();
    Toast.show(t('toast_block_added'),'success');
  },

  deleteBlock(idx){
    const gone = state.settings.blockedSlots.splice(idx,1)[0];
    if(gone && gone.id && state.coords['blk:' + gone.id]){ delete state.coords['blk:' + gone.id]; Storage.saveCoords(state.coords); }
    Storage.saveSettings(state.settings);
    state._scheduleStale = true;
    this.renderSettings();
    if(state.currentScreen==='home') this.renderHome();
    Toast.show(t('toast_block_removed'),'info');
  },


  resetApp(){
    this.confirm(
      t('confirm_reset_title'),
      t('confirm_reset_text'),
      ()=>{
        Storage.clear();
        this.loadDemo();
        location.reload();
      }
    );
  },

  // A small, realistic example: ten visits around Patras with fixed
  // coordinates, so it works offline and needs no geocoding. Used by
  // "Load example" in Settings; it used to clear everything and load nothing.
  loadDemo(){
    const P=[['Μαρία Κ.','Ψηλαλώνια, Πάτρα',38.2440,21.7385,60,2],['Γιώργος Π.','Αγυιά, Πάτρα',38.2655,21.7475,45,2],
      ['Ελένη Σ.','Ρίο, Πάτρα',38.2985,21.7860,60,1],['Νίκος Δ.','Μποζαΐτικα, Πάτρα',38.2770,21.7640,45,2],
      ['Κατερίνα Μ.','Ζαρουχλέικα, Πάτρα',38.2300,21.7440,60,1],['Δημήτρης Α.','Περιβόλα, Πάτρα',38.2525,21.7560,45,2],
      ['Σοφία Λ.','Αγ. Ανδρέας, Πάτρα',38.2445,21.7255,60,1],['Αντώνης Τ.','Συχαινά, Πάτρα',38.2250,21.7560,45,1],
      ['Βασιλική Ρ.','Εγλυκάδα, Πάτρα',38.2410,21.7610,60,2],['Παναγιώτα Χ.','Κάστρο, Πάτρα',38.2445,21.7425,45,1]];
    const settings=Object.assign(defaultSettings(),state.settings||{});
    settings.homeAddress=settings.homeAddress||'Πλατεία Γεωργίου 1, Πάτρα';
    // After a wipe the settings carry no working hours, and with none the
    // scheduler has nowhere to put anyone. Give the example a normal week.
    if(!settings.dayHours||!Object.keys(settings.dayHours).length){
      settings.workDays=[1,2,3,4,5];
      settings.dayHours={};
      settings.workDays.forEach(d=>{settings.dayHours[d]={start:'15:00',end:'22:00'};});
    }
    state.settings=settings;
    const avail=this.computeAvailabilityFromExceptions([]);
    const students=P.map((x,i)=>({id:'demo'+i,name:x[0],address:x[1],phone:'',subject:'',lessonDuration:x[4],
      lessonsPerWeek:x[5],hoursPerWeek:x[5],type:'solo',group:'',pairedWith:null,notes:'',mergeMode:'off',forceMerge:false,
      availability:JSON.parse(JSON.stringify(avail)),availabilityMode:'exceptions',availabilityExceptions:[],color:i%10,price:[20,25,30][i%3]}));
    const coords={home:{lat:38.2466,lon:21.7346}};
    P.forEach((x,i)=>{coords['demo'+i]={lat:x[2],lon:x[3]};});
    Storage.saveSettings(settings);Storage.saveStudents(students);Storage.saveCoords(coords);Storage.saveSchedule({});
  },

  // Nukes EVERY localStorage key for this origin (not just the app's known Storage.KEYS),
  // including the onboarding flag — so the app truly restarts from a blank first-run state.
  fullWipe(){
    this.confirm(
      t('confirm_full_wipe_title'),
      t('confirm_full_wipe_text'),
      ()=>{
        localStorage.clear();
        location.reload();
      },
      t('settings_full_wipe')
    );
  },

  // What a backup file has to look like before any of it is believed.
  //
  // The old check was `data.students && data.settings` — both merely present.
  // Everything after it wrote straight to localStorage, so a file with students
  // as a string, or a student that is null, replaced the user's real data and
  // left an app that threw on the next calculation. Measured: five of seven
  // malformed shapes were accepted and then broke scheduling.
  //
  // Returns what is wrong; empty means the file is usable. Nothing is written
  // until it comes back empty, and a bad file is refused whole rather than
  // partly applied or quietly repaired — a backup whose contents the user has
  // to guess at is worse than one that was rejected.
  validateBackup(data){
    const bad = [];
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    if(!isObj(data)) return [t('backup_not_an_object')];

    if(!Array.isArray(data.students)) bad.push(t('backup_students_not_list'));
    else data.students.forEach((st, i) => {
      if(!isObj(st)){ bad.push(tf('backup_student_bad',{n:i+1})); return; }
      if(typeof st.id !== 'string' || !st.id) bad.push(tf('backup_student_no_id',{n:i+1}));
      if(typeof st.name !== 'string') bad.push(tf('backup_student_no_name',{n:i+1}));
      const dur = Number(st.lessonDuration), per = Number(st.lessonsPerWeek);
      if(!(dur > 0 && dur <= 24*60)) bad.push(tf('backup_student_bad_duration',{name:st.name||i+1}));
      if(!(per > 0 && per <= 50)) bad.push(tf('backup_student_bad_count',{name:st.name||i+1}));
      if(st.availability != null && !isObj(st.availability))
        bad.push(tf('backup_student_bad_avail',{name:st.name||i+1}));
      // A non-string phone would be interpolated into a wa.me link as
      // "[object Object]" and silently send nowhere.
      if(st.phone != null && typeof st.phone !== 'string')
        bad.push(tf('backup_student_bad_phone',{name:st.name||i+1}));
    });

    if(data.jobs != null && !Array.isArray(data.jobs)) bad.push(t('backup_jobs_not_list'));

    if(!isObj(data.settings)) bad.push(t('backup_settings_bad'));
    else {
      const wd = data.settings.workDays;
      if(wd != null && (!Array.isArray(wd) || wd.some(d => !(Number(d) >= 1 && Number(d) <= 7))))
        bad.push(t('backup_workdays_bad'));
      if(data.settings.dayHours != null && !isObj(data.settings.dayHours))
        bad.push(t('backup_dayhours_bad'));
      if(data.settings.blockedSlots != null && !Array.isArray(data.settings.blockedSlots))
        bad.push(t('backup_blocked_bad'));
    }

    if(data.schedule != null && !isObj(data.schedule)) bad.push(t('backup_schedule_bad'));
    if(data.coords != null && !isObj(data.coords)) bad.push(t('backup_coords_bad'));
    return bad;
  },

  // Put a backup's contents in place of what is here (already checked).
  _applyBackup(data){
    state.students=data.students||[];
    state.jobs=Array.isArray(data.jobs)?data.jobs:(state.jobs||[]);
    state.settings=data.settings||defaultSettings();
    state.schedule=data.schedule||{};
    state.coords=data.coords||state.coords||{}; // keep existing if the backup predates coords export
    state.travelMatrix = state.travelMatrixPeak = state.travelMatrixOffPeak = null;
    Storage.saveStudents(state.students);
    Storage.saveJobs(state.jobs);
    Storage.saveSettings(state.settings);
    Storage.saveCoords(state.coords);
    Storage.saveSchedule(state.schedule);
    try{ this.syncScheduleFromClients(); }catch(e){}
    // The week in the file is the person's own: the next plan is measured against it
    // ("your week"), not against the app's first rough placement.
    state._ownWeek = Object.values(state.schedule || {}).some(d => (d || []).length > 0);
    state._scheduleStale = false;
    try{ applyLanguageArrays(); this.updateNavLabels(); }catch(e){}
  },

  // ── Test sets ───────────────────────────────────────────────────────────
  // Made-up weeks on real streets (random house numbers, nobody real), with a
  // rough hand-made plan in them: load one, press "New plan", see the
  // difference. The person's own data is put aside first and comes back with
  // one tap; it is never mixed with a set.
  DEMO_SETS: [
    { id: 'athens-35h', label: 'demo_set_athens35' },
    { id: 'athens-40', label: 'demo_set_athens40' },
    { id: 'volos-40', label: 'demo_set_volos40' },
    { id: 'patra-30', label: 'demo_set_patra30' },
  ],
  demoSetStash(){ try{ return localStorage.getItem('rp_demo_stash'); }catch(e){ return null; } },
  loadDemoSet(id){
    if(!Plans.need('testSets')) return;
    const set = this.DEMO_SETS.find(x => x.id === id); if(!set) return;
    this.confirm(tf('demo_set_confirm_title', { name: t(set.label) }), t('demo_set_confirm_text'), async () => {
      try{
        const res = await fetch('demo-sets/' + id + '.json', { cache: 'no-cache' });
        if(!res.ok) throw new Error(res.status);
        const data = await res.json();
        const problems = this.validateBackup(data);
        if(problems.length) throw new Error(problems[0]);
        // The person's own data, once: loading a second set does not overwrite it.
        if(!this.demoSetStash() && ((state.students || []).length || (state.jobs || []).length)){
          localStorage.setItem('rp_demo_stash', JSON.stringify({ students: state.students, jobs: state.jobs || [], settings: state.settings, schedule: state.schedule, coords: state.coords }));
        }
        const keep = state.settings || {};
        data.settings = { ...data.settings, language: keep.language || 'el', countryCode: keep.countryCode || '30', theme: keep.theme, demoSet: id };
        const L = getLabels();
        (data.students || []).forEach((st, i) => { const m = /^Student (\d+)$/.exec(st.name || ''); if(m) st.name = L.client + ' ' + m[1]; if(!(Number(st.price) > 0)) st.price = [20, 25, 30][i % 3]; st.color = i % 10; });   // each made-up client its own colour
        for(const d of Object.keys(data.schedule || {})) for(const sl of data.schedule[d] || []){ const st = (data.students || []).find(x => x.id === sl.studentId); if(st) sl.studentName = st.name; }
        this._applyBackup(data);
        state.savings = { week: null, days: {} }; try{ Storage.saveSavings(state.savings); }catch(e){}
        state.weekOpen = null;
        this.nav('schedule');
        Toast.show(t('demo_set_loaded'), 'success', 9000);
      }catch(err){ Toast.show(t('demo_set_failed'), 'error', 8000); }
    }, t('demo_set_load'), false);
  },
  restoreFromDemoSet(){
    const raw = this.demoSetStash();
    try{
      if(raw) this._applyBackup(JSON.parse(raw));
      else { this._applyBackup({ students: [], jobs: [], settings: { ...state.settings, demoSet: '' }, schedule: {}, coords: { home: state.coords.home } }); }
      if(state.settings) delete state.settings.demoSet; Storage.saveSettings(state.settings);
      localStorage.removeItem('rp_demo_stash');
      state.savings = { week: null, days: {} }; try{ Storage.saveSavings(state.savings); }catch(e){}
      this.renderSettings(); this.renderHome();
      Toast.show(t('demo_set_restored'), 'success');
    }catch(e){ Toast.show(t('demo_set_failed'), 'error'); }
  },

  importData(){
    const input=document.createElement('input');
    // Phones: '.json' alone greys out a copy that was saved as text, or that
    // a phone renamed (backup.json.txt), so text files are offered too — the
    // contents are checked below anyway. iOS (installed app) fires onchange
    // only for an input that is in the page, so it is put in, hidden.
    input.type='file'; input.accept='.json,application/json,text/json,text/plain,.txt';
    input.style.display='none';
    document.body.appendChild(input);
    input.onchange=e=>{
      const file=e.target.files[0];
      try{ input.remove(); }catch(_){}
      if(!file) return;
      const reader=new FileReader();
      reader.onload=ev=>{
        try{
          let data;
          try{ data=JSON.parse(String(ev.target.result).replace(/^\uFEFF/, '')); }
          catch(_){ throw new Error(t('import_not_backup')); }
          // Check everything BEFORE touching a single stored value.
          const problems = this.validateBackup(data);
          if(problems.length){
            throw new Error(problems.slice(0,3).join(' · ') +
              (problems.length>3 ? tf('backup_and_more',{n:problems.length-3}) : ''));
          }
          this._applyBackup(data);
          // A saved file may hold a week the app already planned: measured
          // against it, the next plan showed almost no gain. A file's week is
          // not the person's own, so the next plan is measured against the
          // plain placement, as for anyone (calendar imports stay "own").
          state._ownWeek = false;
          // They hold a copy now.
          try{ localStorage.setItem('rp_last_backup', String(Date.now())); localStorage.removeItem('rp_backup_snooze'); }catch(e){}
          // Restore exactly what was in the backup — recalculating here would
          // silently throw away the imported schedule and replace it with a
          // fresh one nobody asked for.
          this.renderSettings();
          this.renderHome();
          Toast.show(t('toast_import_success'),'success');
        }catch(err){ Toast.show(t('toast_error_prefix')+': '+err.message,'error'); }
      };
      reader.readAsText(file);
    };
    input.click();
  },

  // ---- DIAGNOSTIC EXPORT ----
  //
  // The ordinary backup contains names, addresses, phone numbers and notes —
  // other people's data, some of it about children. Sending that to get a bug
  // looked at would be handing it to someone with no need for it.
  //
  // This keeps what reproduces a scheduling problem (who is free when, how
  // long lessons are, where the schedule put them, roughly where everyone
  // lives) and drops everything that says WHO anyone is. Same shape as a
  // backup, so validateBackup accepts it and it loads as it is.

  /** Coordinates rounded to ~100m: enough for travel times, not a doorstep. */
  _coarse(c){
    if(!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) return c;
    return { lat: Math.round(c.lat * 1000) / 1000, lon: Math.round(c.lon * 1000) / 1000 };
  },

  diagnosticSnapshot(){
    // One stable pseudonym per person, used everywhere they appear — in the
    // roster, the schedule, the coordinates, the pairings — so the structure
    // survives even though the identities do not.
    const alias = {}; let n = 0;
    const idOf = (id) => {
      if(id == null || id === '') return id;
      if(id === 'home') return 'home';
      if(!(id in alias)) alias[id] = 'c' + (++n);
      return alias[id];
    };
    const people = [...state.students, ...(state.jobs||[])];
    people.forEach(x => idOf(x.id));          // fix the numbering by roster order
    const groups = {}; let g = 0;
    const groupOf = (name) => name ? (groups[name] = groups[name] || ('g' + (++g))) : '';
    const nameOf = (id) => (alias[id] ? 'Πελάτης ' + alias[id].slice(1) : '');

    const students = state.students.map(st => ({
      id: idOf(st.id), name: nameOf(st.id), address: 'addr-' + idOf(st.id),
      subject: st.subject, lessonDuration: st.lessonDuration, lessonsPerWeek: st.lessonsPerWeek,
      type: st.type, group: groupOf(st.group), pairedWith: st.pairedWith ? idOf(st.pairedWith) : null,
      mergeMode: st.mergeMode, forceMerge: !!st.forceMerge, maxMergeSessions: st.maxMergeSessions,
      color: st.color, notes: '',
      availability: st.availability, availabilityMode: st.availabilityMode,
      availabilityExceptions: (st.availabilityExceptions||[]).map(e => ({ ...e })),
    }));

    const schedule = {};
    for(const d of Object.keys(state.schedule || {})){
      schedule[d] = (state.schedule[d] || []).map(sl => {
        const o = { studentId: idOf(sl.studentId), studentName: nameOf(sl.studentId),
          subject: sl.subject, address: 'addr-' + idOf(sl.studentId), color: sl.color,
          start: sl.start, end: sl.end, duration: sl.duration,
          mergedCount: sl.mergedCount, merged: !!sl.merged };
        if(sl.isGroup) o.isGroup = true;
        if(sl.pairedStudentId) o.pairedStudentId = idOf(sl.pairedStudentId);
        if(sl.groupMemberIds) o.groupMemberIds = sl.groupMemberIds.map(idOf);
        if(sl.groupCode) o.groupCode = groupOf(sl.groupCode);
        return o;
      });
    }

    const coords = {};
    for(const k of Object.keys(state.coords || {})) coords[idOf(k)] = this._coarse(state.coords[k]);

    // Settings that shape the schedule stay. Who the user is, where they live,
    // their keys and their sync code go.
    const keep = ['workDays','dayHours','travelMode','travelMargin','travelBuffer','lunchBreak','maxPerDay',
      'avgCitySpeedKmh','endFlexMin','profession','defaultLessonDuration','language'];
    const settings = {};
    keep.forEach(k => { if(state.settings[k] !== undefined) settings[k] = state.settings[k]; });
    settings.blockedSlots = (state.settings.blockedSlots || []).map(b => ({
      day: b.day, start: b.start, end: b.end, reason: '', ...(b.auto ? { auto: b.auto } : {}) }));

    const jobs = (state.jobs || []).map(j => ({
      id: idOf(j.id), name: nameOf(j.id), address: 'addr-' + idOf(j.id), phone: '',
      service: j.service, durationMin: j.durationMin, durationMax: j.durationMax,
      window: j.window || null, date: j.date, notes: '', done: !!j.done }));

    return { students, jobs, settings, schedule, coords,
      diagnostic: true, exportDate: new Date().toISOString() };
  },

  _diagnosticText(){ return JSON.stringify(this.diagnosticSnapshot(), null, 1); },

  exportDiagnostic(){
    const st = this.diagnosticSnapshot();
    this.confirm(t('diag_title'),
      tf('diag_text', { n: st.students.length }),
      async () => {
        const text = this._diagnosticText();
        const name = 'routepal-diagnostic.json';
        try{
          // On a phone the share sheet is the shortest path: straight into a
          // message, no file manager. Fall back to a download where it is not
          // offered (desktop browsers, most notably).
          const file = (typeof File === 'function') ? new File([text], name, { type:'application/json' }) : null;
          if(file && navigator.canShare && navigator.canShare({ files:[file] })){
            await navigator.share({ files:[file], title:'RoutePal' });
            return;
          }
        }catch(e){
          if(e && e.name === 'AbortError') return;    // the user closed the sheet
        }
        const blob = new Blob([text], { type:'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = name; a.click();
        URL.revokeObjectURL(url);
        Toast.show(t('diag_saved'), 'success');
      }, t('diag_ok'), false);
  },

  copyDiagnostic(){
    this.copyText(this._diagnosticText());
  },

  exportData(){
    const data = {
      settings: state.settings,
      students: state.students,
      // Day-mode work lives in its own list and was missing from the backup,
      // so an export→import round trip used to drop every booked job.
      jobs: state.jobs||[],
      schedule: state.schedule,
      // Must be exported: importData overwrites state.coords from the file, so
      // omitting them here meant a normal export→import round trip silently
      // wiped every geocoded location (and re-geocoding is rate-limited).
      coords: state.coords,
      exportDate: new Date().toISOString()
    };
    const blob = new Blob([JSON.stringify(data,null,2)],{type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `routepal-export-${new Date().toLocaleDateString('el-GR').replace(/\//g,'-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
    try{ localStorage.setItem('rp_last_backup', String(Date.now())); localStorage.removeItem('rp_backup_snooze'); }catch(e){}
    Toast.show(t('toast_export_success'),'success');
    try{ if(state.currentScreen === 'home') this.renderHome(); }catch(e){}
  },

  // ── A copy kept somewhere else ──────────────────────────────────────────
  // Everything lives on this phone only. With clients entered and no copy in
  // two weeks (and no device sync), Home says so once, with the button to
  // save one; "later" asks again in a week.
  // Said once, after the save: a client the map cannot find is left out of
  // every plan, and the only sign of it was a quiet "0/2 placed" later.
  _warnNoPlace(st){
    if(state.coords[st.id] || !state.students.includes(st)) return;
    Toast.show(tf('client_no_place', { name: st.name }), 'error', 10000);
  },

  backupDue(now = Date.now()){
    if(!(state.students || []).length || state.settings.demo) return null;
    // Not on the first day: someone still entering their first clients is
    // asked to do one thing at a time. The first time is remembered here.
    let first = 0;
    try{ first = Number(localStorage.getItem('rp_first_seen')) || 0; if(!first){ first = now; localStorage.setItem('rp_first_seen', String(now)); } }catch(e){}
    if(first && now - first < 864e5) return null;
    try{ if(Sync.available() && this.syncState()) return null; }catch(e){}
    let last = 0, snooze = 0;
    try{ last = Number(localStorage.getItem('rp_last_backup')) || 0; snooze = Number(localStorage.getItem('rp_backup_snooze')) || 0; }catch(e){}
    if(snooze > now) return null;
    const days = last ? Math.floor((now - last) / 864e5) : null;
    return days === null || days >= 14 ? { days } : null;
  },
  backupBannerHtml(){
    const due = this.backupDue();
    if(!due) return '';
    return `<div class="card-sm" style="margin:12px 0 0;display:flex;flex-direction:column;gap:8px;font-size:15px">
      <div>${ico('flag', 14)} ${esc(due.days === null ? t('backup_never') : tf('backup_old', { n: due.days }))}</div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-primary" style="flex:1" data-click="App.exportData">${esc(t('backup_now'))}</button>
        <button class="btn btn-secondary" style="flex:1" data-click="App.backupLater">${esc(t('backup_later'))}</button>
      </div></div>`;
  },
  backupLater(){
    try{ localStorage.setItem('rp_backup_snooze', String(Date.now() + 7 * 864e5)); }catch(e){}
    this.renderHome();
  },

  // ---- CONFIRM ----
  // `danger` defaults to true because most confirmations here really are
  // destructive; pass false for the ones that only add data, so the user isn't
  // asked to press a red "Delete" to load demo students.
  // ---- FILLING A GAP BY HAND ----
  openGapFill(day, fromTime, toTime){
    const from = Scheduler.toMin(fromTime), to = Scheduler.toMin(toTime);
    const cands = Scheduler.gapCandidates(state.schedule, state.students, state.settings, day, from, to);
    state._gapFill = { day, cands };
    document.getElementById('gap-title').textContent = t('gap_who_fits');
    document.getElementById('gap-hint').textContent = tf('gap_who_hint',
      { day: DAYS_FULL[day] || '', from: fromTime, to: toTime });
    const list = document.getElementById('gap-list');
    const kindText = (c) => {
      if(c.kind === 'unplaced') return t('gap_kind_unplaced');
      if(c.kind === 'relocate')
        return tf('gap_kind_relocate', { day: DAYS_FULL[c.toDay] || '' }) +
          (c.cheaper ? '' : ' ' + t('gap_relocate_dearer'));
      return tf('gap_kind_move', { day: DAYS_FULL[c.fromDay] || '' });
    };
    // Why the lesson after the gap cannot simply go elsewhere. Without this a
    // refusal is indistinguishable from a bug, and nobody can tell which.
    const notes = (cands.relocateNotes || []).map(n =>
      `${DAYS_FULL[n.toDay] || ''}: ${t('gap_why_' + n.reason) }`).join(' · ');
    const notesHtml = notes
      ? `<p style="font-size:13px;color:var(--text3);margin:8px 0 0;line-height:1.5">${
          esc(tf('gap_why_not_head', { name: cands.afterName || '' }))} ${esc(notes)}</p>` : '';
    list.innerHTML = (cands.length ? cands.map((c, i) => `
      <button class="btn btn-secondary" style="width:100%;text-align:left;margin-bottom:8px;padding:10px 12px;display:block"
        data-click="App.applyGapFill" data-args="${jsa(i)}">
        <div style="font-weight:600">${esc(c.name)} · ${esc(c.start)}–${esc(c.end)}</div>
        <div style="font-size:13px;color:var(--text3);margin-top:2px">${esc(kindText(c))}</div>
      </button>`).join('')
      : `<p style="font-size:15px;color:var(--text2);margin:0">${esc(t('gap_nobody'))}</p>`) + notesHtml;
    document.getElementById('gap-overlay').classList.add('open');
  },

  closeGapFill(){
    document.getElementById('gap-overlay')?.classList.remove('open');
    state._gapFill = null;
  },

  applyGapFill(idx){
    const g = state._gapFill;
    const cand = g && g.cands[idx];
    if(!cand) return;
    const ok = Scheduler.applyGapCandidate(state.schedule, state.students, state.settings, g.day, cand);
    this.closeGapFill();
    if(!ok){ Toast.show(t('gap_no_longer_fits'), 'error', 5000); return; }
    // Bringing a lesson over can leave a hole behind on the day it came from.
    if(cand.kind === 'move')
      Scheduler.gatherDays(state.schedule, state.students, state.settings,
        [cand.fromDay, g.day], new Set([cand.studentId]));
    // A relocated lesson lands on ANOTHER day than the gap: gather both, with
    // the moved lesson staying where the user just put it.
    if(cand.kind === 'relocate')
      Scheduler.gatherDays(state.schedule, state.students, state.settings,
        [g.day, cand.toDay], new Set([cand.studentId]));
    Storage.saveSchedule(state.schedule);
    Toast.show(tf('gap_filled', { name: cand.name, time: cand.start }), 'success');
    this.renderSchedule();
    this.renderHome();

    // The choice is on screen and saved; now give the rest of the week a short
    // second look. Skipped while a full calculation is running — two things
    // rewriting the schedule at once is how one of them gets lost.
    if(state._schedulingInProgress || state._refining) return;
    state._refining = true;
    Scheduler.refineExcept(state.schedule, state.students, state.settings,
      cand.kind === 'relocate' ? cand.toDay : g.day)
      .then(r => {
        if(r && r.adopted){
          Storage.saveSchedule(state.schedule);
          Toast.show(tf('gap_refined', { n: r.changed }), 'info');
          if(state.currentScreen === 'schedule') this.renderSchedule();
          this.renderHome();
        }
      })
      .catch(e => console.warn('refinement failed', e))
      .finally(() => { state._refining = false; });
  },

  // ---- SYNC ----
  // Enabling sync is the one moment data leaves the device, so it asks first
  // and says what the code means before anything is sent.

  /**
   * Πόσο καιρό έχει να σταλεί αντίγραφο.
   *
   * Δεν υπάρχει email για να ειδοποιηθεί κανείς πριν λήξουν οι 12 μήνες — δεν
   * κρατάμε στοιχεία επικοινωνίας, εσκεμμένα. Άρα η μόνη ειδοποίηση που μπορεί
   * να υπάρξει είναι μέσα στην ίδια την εφαρμογή, αρκετά νωρίς ώστε να προλάβει
   * ο χρήστης να κάνει κάτι.
   */
  SYNC_STALE_DAYS: 60,
  SYNC_EXPIRY_DAYS: 365,
  syncStaleDays(){
    const st = this.syncState();
    if(!st || !st.lastPush) return null;
    return Math.floor((Date.now() - st.lastPush) / 86400000);
  },

  syncState(){
    const st = state.settings.sync;
    return (st && st.code) ? st : null;
  },

  async enableSync(){
    if(!Sync.available()){ Toast.show(t('sync_unavailable'),'error'); return; }
    const code = Sync.randomCode();
    this.confirm(t('sync_enable_title'), tf('sync_enable_text',{code: Sync.format(code)}), async ()=>{
      try{
        const res = await Sync._call('create', { spaceId: Sync.spaceIdOf(code),
          authHash: await Sync.authHash(code), deviceId: Sync.deviceId() });
        if(!res.ok) throw new Error(res.data.error || ('HTTP ' + res.status));
        state.settings.sync = { code, version: 0, primary: true, lastPush: null };
        Storage.saveSettings(state.settings);
        Toast.show(t('sync_enabled'),'success');
        await this.syncPush();
        this.renderSettings();
      }catch(e){ Toast.show(t('sync_failed') + ': ' + e.message, 'error', 6000); }
    }, t('sync_enable_ok'), false);
  },

  // After a change, wait 4 s of quiet, then copy to the server: one push for
  // a burst of edits, not one per keystroke. Only the device that writes,
  // only when online, and silently — a failure is retried at the next change.
  _autoSyncSoon(){
    const st = this.syncState();
    if(!st || st.primary === false || this._syncing) return;
    clearTimeout(this._autoSyncT);
    this._autoSyncT = setTimeout(async () => {
      if(typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const snap = this._syncFingerprint();
      if(snap === this._lastSyncedSnap) return;   // nothing new (e.g. only the sync record changed)
      this._syncing = true;
      try{ await this.syncPush({ quiet: true, auto: true }); } finally { this._syncing = false; }
    }, 4000);
  },

  _syncFingerprint(){ const x = Sync.snapshot(); delete x.savedAt; return JSON.stringify(x); },
  async syncPush(opts){
    const st = this.syncState();
    if(!st) return;
    try{
      const blob = await Sync.encrypt(st.code, Sync.snapshot());
      const res = await Sync._call('push', { spaceId: Sync.spaceIdOf(st.code),
        authHash: await Sync.authHash(st.code), deviceId: Sync.deviceId(),
        blob, baseVersion: st.version || 0, takeOver: !!(opts && opts.takeOver) });

      if(opts && opts.auto && (res.status === 403 || res.status === 409)){ st.primary = false; return; }
      if(res.status === 403){
        // Another device owns the write. Never resolve this silently.
        this.confirm(t('sync_not_primary_title'), t('sync_not_primary_text'),
          ()=>this.syncPush({ takeOver: true }), t('sync_take_over'), false);
        return;
      }
      if(res.status === 409){
        // Somebody wrote in between. Pushing over it would erase them.
        this.confirm(t('sync_conflict_title'),
          tf('sync_conflict_text',{ when: this.prettyWhen(res.data.updatedAt) }),
          ()=>this.syncPull({ force: true }), t('sync_take_theirs'), false);
        return;
      }
      if(!res.ok) throw new Error(res.data.error || ('HTTP ' + res.status));

      st.version = res.data.version;
      st.primary = true;
      st.lastPush = Date.now();
      this._lastSyncedSnap = this._syncFingerprint();
      Storage.saveSettings(state.settings);
      if(!(opts && opts.quiet)) Toast.show(t('sync_pushed'),'success');
    }catch(e){
      if(!(opts && opts.quiet)) Toast.show(t('sync_failed') + ': ' + e.message,'error',6000);
    }
  },

  async syncPull(opts){
    const st = this.syncState();
    if(!st) return;
    try{
      // Tell the server what we already have. If it matches, it sends no
      // data at all — opening the app five times a day should not download
      // the whole roster five times.
      const res = await Sync._call('pull', { spaceId: Sync.spaceIdOf(st.code),
        authHash: await Sync.authHash(st.code),
        knownVersion: (opts && opts.force) ? -1 : (st.version || 0) });
      if(!res.ok) throw new Error(res.data.error || ('HTTP ' + res.status));
      if(res.data.unchanged){
        st.primary = res.data.primaryDevice === Sync.deviceId();
        Storage.saveSettings(state.settings);
        if(!(opts && opts.quiet)) Toast.show(t('sync_up_to_date'),'info');
        return;
      }
      if(!res.data.blob){ Toast.show(t('sync_nothing_yet'),'info'); return; }

      const data = await Sync.decrypt(st.code, res.data.blob);
      // The same check a backup file goes through. Data from the network is
      // not more trustworthy than data from a file just because we encrypted
      // it — a bug on another device can write a broken snapshot.
      const problems = this.validateBackup(data);
      if(problems.length) throw new Error(problems.slice(0,2).join(' · '));

      const apply = ()=>{
        state.students = data.students || [];
        state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
        state.schedule = data.schedule || {};
        state.coords = data.coords || state.coords || {};
        // Keep this device's own sync record: it holds OUR device id and the
        // version we are now at, which the other device's copy does not.
        const mySync = state.settings.sync;
        state.settings = data.settings || state.settings;
        state.settings.sync = mySync;
        mySync.version = res.data.version;
        mySync.primary = res.data.primaryDevice === Sync.deviceId();
        Storage.saveStudents(state.students); Storage.saveJobs(state.jobs);
        Storage.saveSchedule(state.schedule); Storage.saveCoords(state.coords);
        Storage.saveSettings(state.settings);
        Toast.show(t('sync_pulled'),'success');
        this.renderSettings(); this.renderHome();
      };

      if(opts && opts.force) return apply();
      this.confirm(t('sync_pull_title'),
        tf('sync_pull_text',{ when: this.prettyWhen(res.data.updatedAt) }), apply,
        t('sync_pull_ok'), false);
    }catch(e){
      Toast.show(t('sync_failed') + ': ' + e.message,'error',6000);
    }
  },

  async joinSync(){
    const raw = document.getElementById('sync-code-input')?.value;
    const code = Sync.parse(raw);
    if(!code){ Toast.show(t('sync_bad_code'),'error'); return; }
    state.settings.sync = { code, version: 0, primary: false, lastPush: null };
    Storage.saveSettings(state.settings);
    await this.syncPull({ force: false });
    this.renderSettings();
  },

  /**
   * Change the code. Every other device that had the old one is locked out at
   * that moment — its key no longer opens the data.
   */
  async rotateSyncCode(){
    const st = this.syncState();
    if(!st) return;
    const next = Sync.randomCode();
    this.confirm(t('sync_rotate_title'), tf('sync_rotate_text',{code: Sync.format(next)}), async ()=>{
      try{
        // Re-encrypted here, under the NEW key, before anything is sent. A
        // rotation that changed the credential but not the data would leave a
        // blob nobody can read.
        const blob = await Sync.encrypt(next, Sync.snapshot());
        const res = await Sync._call('rotate', { spaceId: Sync.spaceIdOf(st.code),
          authHash: await Sync.authHash(st.code), newAuthHash: await Sync.authHash(next),
          blob, deviceId: Sync.deviceId(), baseVersion: st.version || 0 });
        if(res.status === 409){ Toast.show(t('sync_conflict_title'),'error',6000); return; }
        if(!res.ok) throw new Error(res.data.error || ('HTTP ' + res.status));
        // Only now, once the server has accepted it: storing the new code
        // before the call succeeded would lock this device out of its own data.
        st.code = next;
        st.version = res.data.version;
        st.primary = true;
        st.lastPush = Date.now();
        Storage.saveSettings(state.settings);
        Toast.show(t('sync_rotated'),'success');
        this.renderSettings();
      }catch(e){ Toast.show(t('sync_failed') + ': ' + e.message,'error',6000); }
    }, t('sync_rotate_ok'), false);
  },

  disableSync(){
    this.confirm(t('sync_off_title'), t('sync_off_text'), ()=>{
      delete state.settings.sync;
      Storage.saveSettings(state.settings);
      Toast.show(t('sync_off_done'),'info');
      this.renderSettings();
    }, t('sync_off_ok'));
  },

  copySyncCode(){
    const st = this.syncState();
    if(st) this.copyText(Sync.format(st.code));
  },

  prettyWhen(ms){
    if(!ms) return '—';
    const d = new Date(Number(ms));
    return Number.isNaN(d.getTime()) ? '—'
      : d.toLocaleString(curLang()==='el' ? 'el-GR' : 'en-GB',
          { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' });
  },

  // ---- SENDING THE TIMES TO THE CLIENT ----
  // The schedule is only worth something once the other person knows it. This
  // is the handoff: compose the times as plain text, let the user edit it, and
  // hand it to WhatsApp, SMS or the clipboard. Nothing is sent from the app
  // itself — the messaging app the user already has does the sending, so there
  // is no gateway, no account and no delivery to get wrong.

  /**
   * Turn whatever the user typed into an international number for wa.me.
   * Returns '' when that cannot be done honestly — a wrong number sends the
   * message to a stranger, which is worse than showing no button.
   */
  normalizePhone(raw, cc){
    const txt = String(raw||'').trim();
    if(!txt) return '';
    // Letters mean it is not a phone number at all (e.g. a note in the field).
    if(/[a-zA-Zα-ωΑ-Ω]/.test(txt)) return '';
    const digits = txt.replace(/\D/g,'');
    if(!digits) return '';
    let intl;
    if(/^\+/.test(txt))        intl = digits;          // already international
    else if(/^00/.test(digits)) intl = digits.slice(2); // 00 prefix form
    else {
      const code = String(cc||'').replace(/\D/g,'');
      if(!code) return '';
      // A national trunk '0' is not part of the international number.
      intl = code + digits.replace(/^0+/,'');
    }
    // Shortest real international numbers are 8 digits; longest is 15 (E.164).
    return (intl.length >= 8 && intl.length <= 15) ? intl : '';
  },

  /** All of one client's placed lessons, as day-ordered text lines. */
  _weekTimeLines(studentId){
    const lines = [];
    for(const d of [1,2,3,4,5,6,7]){
      (state.schedule[d]||[])
        .filter(e => e.studentId===studentId || e.pairedStudentId===studentId ||
                     (e.groupMemberIds||[]).includes(studentId))
        .sort((a,b)=>Scheduler.toMin(a.start)-Scheduler.toMin(b.start))
        .forEach(e => lines.push(`${DAYS_FULL[d]||''} ${e.start}–${e.end}`));
    }
    return lines;
  },

  /** The one planned stop for a job on the current plan date. */
  _jobTimeLines(jobId){
    const stop = ((state.dayPlan||{}).stops||[]).find(x => x.job && x.job.id===jobId);
    if(!stop) return [];
    return [`${this.prettyDate(state.planDate||this.todayISO())}, ${stop.start}–${stop.end}`];
  },

  /**
   * The message body. Built here rather than in the sheet so it can be tested
   * without a DOM, and so both modes produce the same shape.
   */
  timesMessage(kind, id){
    const isJob = kind === 'job';
    const who = isJob
      ? (state.jobs||[]).find(j=>j.id===id)
      : state.students.find(s=>s.id===id);
    if(!who) return '';
    const lines = isJob ? this._jobTimeLines(id) : this._weekTimeLines(id);
    if(!lines.length) return '';
    const first = String(who.name||'').trim().split(/\s+/)[0] || '';
    const intro = tf(isJob?'send_job_intro':'send_intro', { name: first });
    const me = String(state.settings.teacherName||'').trim();
    return [intro, ...lines, me ? tf('send_sign',{name:me}) : ''].filter(Boolean).join('\n');
  },

  openSendSheet(kind, id){
    const text = this.timesMessage(kind, id);
    if(!text){ Toast.show(t('send_no_times'),'error'); return; }
    const who = kind==='job'
      ? (state.jobs||[]).find(j=>j.id===id)
      : state.students.find(s=>s.id===id);
    // A client's message goes to whom they chose (the parent, the student or
    // both: this sheet takes the first; the "let them know" list does each).
    const to = kind === 'job' ? { raw: (who && who.phone) || '' } : (Notify.recipients(who)[0] || { raw: '' });
    const intl = this.normalizePhone(to.raw, state.settings.countryCode);
    state.sendTarget = { raw: to.raw || '', intl, sid: kind === 'job' ? null : id };
    document.getElementById('send-title').textContent = t('send_title');
    const cb = document.getElementById('send-copy-btn'); if(cb) cb.textContent = t('send_copy');
    document.getElementById('send-hint').textContent = intl ? t('send_hint') : t('send_no_phone');
    const ta = document.getElementById('send-text');
    if(ta) ta.value = text;
    for(const [btnId, on] of [['send-wa-btn', !!intl], ['send-sms-btn', !!state.sendTarget.raw]]){
      const b = document.getElementById(btnId);
      if(b){ b.disabled = !on; b.style.opacity = on ? '' : '.45'; }
    }
    document.getElementById('send-overlay').classList.add('open');
  },

  closeSendSheet(){
    document.getElementById('send-overlay')?.classList.remove('open');
    state.sendTarget = null;
  },

  // encodeURIComponent, never concatenation: a message containing & or # would
  // otherwise cut itself short or inject parameters into the link.
  waLink(intl, text){ return intl ? `https://wa.me/${intl}?text=${encodeURIComponent(text)}` : null },
  smsLink(raw, text){
    const num = String(raw||'').replace(/[^\d+]/g,'');
    // '?&body=' is the form both iOS and Android accept.
    return num ? `sms:${num}?&body=${encodeURIComponent(text)}` : null;
  },

  sendVia(how){
    const text = document.getElementById('send-text')?.value || '';
    const tgt = state.sendTarget || { raw:'', intl:'' };
    if(!text.trim()) return;
    if(how === 'copy'){
      this.copyText(text);
      this.closeSendSheet();
      return;
    }
    const url = how==='whatsapp' ? this.waLink(tgt.intl, text) : this.smsLink(tgt.raw, text);
    if(!url){ Toast.show(t('send_no_phone'),'error'); return; }
    if(tgt.sid) Notify.markTold(tgt.sid);
    this.closeSendSheet();
    try{
      if(how==='whatsapp') window.open(url, '_blank');
      else window.location.href = url;   // sms: must be a navigation, not a popup
    }catch(e){ Toast.show(t('send_copy_failed'),'error'); }
  },

  copyText(text){
    const done = () => Toast.show(t('send_copied'),'success');
    try{
      if(navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(text).then(done).catch(()=>this._copyFallback(text));
        return;
      }
    }catch(e){}
    this._copyFallback(text);
  },
  _copyFallback(text){
    try{
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      Toast.show(ok ? t('send_copied') : t('send_copy_failed'), ok?'success':'error');
    }catch(e){ Toast.show(t('send_copy_failed'),'error'); }
  },

  confirm(title, text, cb, okLabel, danger=true, noLabel){
    document.getElementById('confirm-title').textContent = title;
    const no = document.getElementById('confirm-cancel-btn'); if(no) no.textContent = noLabel || t('btn_cancel');
    document.getElementById('confirm-text').textContent = text;
    const ok = document.getElementById('confirm-ok-btn');
    ok.textContent = okLabel || t('btn_delete');
    ok.classList.toggle('btn-danger', !!danger);
    ok.classList.toggle('btn-primary', !danger);
    state.confirmCallback = cb;
    document.getElementById('confirm-overlay').classList.add('open');
  },
  confirmAccept(){
    document.getElementById('confirm-overlay').classList.remove('open');
    state.confirmCancel = null;
    if(state.confirmCallback) state.confirmCallback();
    state.confirmCallback = null;
  },
  confirmReject(){
    document.getElementById('confirm-overlay').classList.remove('open');
    state.confirmCallback = null;
    const c = state.confirmCancel; state.confirmCancel = null;
    if(c) c();
  },

  // The phone's languages ("de-DE", "en", …) → the app's language and the
  // country calling code put in front of local phone numbers.
  COUNTRY_CODES: { GR:'30', CY:'357', DE:'49', AT:'43', CH:'41', FR:'33', BE:'32', LU:'352', GB:'44', IE:'353',
    NL:'31', IT:'39', ES:'34', PT:'351', US:'1', CA:'1', AU:'61', SE:'46', DK:'45', NO:'47', FI:'358',
    PL:'48', CZ:'420', RO:'40', BG:'359', AL:'355', MT:'356', NZ:'64' },
  guessLocale(langs){
    const list = (langs || []).filter(Boolean).map(String);
    const ok = ['el', 'en', 'fr', 'de'];
    const pick = list.map(l => l.toLowerCase().split(/[-_]/)[0]).find(l => ok.includes(l));
    const language = pick || (list.length ? 'en' : 'el');
    const region = list.map(l => (l.split(/[-_]/)[1] || '').toUpperCase()).find(r => this.COUNTRY_CODES[r]);
    const byLang = { el: 'GR', de: 'DE', fr: 'FR', en: 'GB', nl: 'NL', it: 'IT', es: 'ES', pt: 'PT', sv: 'SE', da: 'DK', nb: 'NO', fi: 'FI', pl: 'PL', cs: 'CZ', ro: 'RO', bg: 'BG', sq: 'AL' };
    const first = list.length ? list[0].toLowerCase().split(/[-_]/)[0] : '';
    const countryCode = this.COUNTRY_CODES[region || byLang[first] || byLang[language]] || '30';
    return { language, countryCode };
  },

  _obLang(lang){
    state.settings.language = lang;
    Storage.saveSettings(state.settings);
    applyLanguageArrays();
    const addr = document.getElementById('ob-addr')?.value || '';
    const keep = { prof: this._obProf, mode: this._obMode, coord: this._obCoord, work: this._obWorkCoord };
    document.getElementById('onboard-overlay')?.remove();
    this.showOnboarding();
    const a = document.getElementById('ob-addr'); if(a) a.value = addr;
    const sel = document.getElementById('ob-prof-select'); if(sel && keep.prof) sel.value = keep.prof;
    this._obProf = keep.prof || 'other'; this._obCoord = keep.coord; this._obWorkCoord = keep.work;
    const mb = document.querySelectorAll('#ob-mode-grid button')[['clients','place','both'].indexOf(keep.mode || 'clients')];
    if(mb) this._obSelectMode(keep.mode || 'clients', mb);
  },

  // ---- ONBOARDING ----
  showOnboarding(){
    const ov = document.createElement('div');
    ov.id = 'onboard-overlay';
    ov.className = 'ob';
    ov.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;align-items:center;overflow-y:auto';
    // The route: home, five stops. Grey and tangled first, then the same
    // stops in a clean loop, and a car that drives it (all CSS/SVG, no script).
    const P = [[60,150],[120,70],[210,118],[290,58],[318,140],[226,176]];
    const pins = P.slice(1).map(([x,y],i) => `<g class="pin" style="animation-delay:${2.3 + i * .22}s"><circle cx="${x}" cy="${y - 9}" r="9"/><path d="M${x - 4} ${y - 3} L${x} ${y + 3} L${x + 4} ${y - 3}Z" fill="#fff"/><text x="${x}" y="${y - 5.5}">${i + 1}</text></g>`).join('');
    const loop = 'M60 150 C 80 100, 100 78, 120 70 S 180 112, 210 118 S 262 54, 290 58 S 330 112, 318 140 S 262 184, 226 176 S 100 178, 60 150';
    ov.innerHTML = `
      <div class="ob-hero"><div class="ob-glow"></div>
        <div class="ob-hero-in">
          <div class="ob-brand">Route<span>Pal</span></div>
          <div class="ob-title">${esc(t('ob_hero_title'))}</div>
          <div class="ob-sub">${esc(t('ob_hero_sub'))}</div>
          <div class="ob-chips"><div class="ob-chip"><b>−25–40%</b>${esc(t('ob_chip_km'))}</div><div class="ob-chip"><b>÷2</b>${esc(t('ob_chip_wait'))}</div></div>
          <button class="ob-demo" data-click="App._obFinish" data-args="${jsa(true)}"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>${esc(t('demo_try'))}</button>
        </div>
        <svg class="ob-map" viewBox="0 0 360 200" aria-hidden="true">
          ${[30,75,120,165].map(y => `<line class="street" x1="0" y1="${y}" x2="360" y2="${y + 12}"/>`).join('')}${[40,110,180,250,320].map(x => `<line class="street" x1="${x}" y1="0" x2="${x - 14}" y2="200"/>`).join('')}
          <polyline class="messy" points="60,150 290,58 120,70 318,140 210,118 226,176 120,70 60,150"/>
          <path class="clean" id="ob-loop" d="${loop}"/>
          <g class="home pin" style="animation-delay:.5s"><rect x="50" y="138" width="20" height="18" rx="5"/><path d="M54 149 L60 143 L66 149 V153 H54Z"/></g>
          ${pins}
          <g class="car"><circle class="halo" r="6"/><circle r="5"/><animateMotion dur="5s" begin="3.7s" repeatCount="indefinite" rotate="auto"><mpath href="#ob-loop"/></animateMotion></g>
        </svg>
      </div>
      <div class="ob-card"><div class="ob-card-in">
        <div style="font-size:15px;color:var(--text2,#64748b);margin-bottom:18px">${t('onboarding_welcome')}</div>

        <div style="margin-bottom:20px">
          <label for="ob-lang" style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em;display:block;margin-bottom:8px">${t('settings_language')}</label>
          <select id="ob-lang" data-change="App._obLang" data-change-args="${jsa(UI_VALUE)}" style="width:100%;padding:12px 14px;border:2px solid var(--border,#e2e0da);border-radius:12px;font-size:15px;background:var(--bg2,#fff);color:var(--text,#1c1c2e)">
            ${[['el','🇬🇷 Ελληνικά'],['en','🇬🇧 English'],['fr','🇫🇷 Français'],['de','🇩🇪 Deutsch']].map(([v,l]) => `<option value="${v}" ${curLang()===v?'selected':''}>${l}</option>`).join('')}
          </select>
        </div>

        <div style="margin-bottom:20px">
          <label style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em;display:block;margin-bottom:8px">${t('onboarding_profession_label')}</label>
          <select id="ob-prof-select" data-change="App._obSetProf" data-change-args="${jsa(UI_VALUE)}" style="width:100%;padding:12px 14px;border:2px solid var(--border,#e2e0da);border-radius:12px;font-size:15px;background:var(--bg2,#fff);color:var(--text,#1c1c2e)">
            ${getProfessions().map(p=>`<option value="${p.value}" ${p.value==='other'?'selected':''}>${p.label}</option>`).join('')}
          </select>
        </div>

        <div style="margin-bottom:20px">
          <label style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em;display:block;margin-bottom:8px">${t('ob_where')}</label>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px" id="ob-mode-grid">
            ${[['clients','ob_mode_clients'],['place','ob_mode_place'],['both','ob_mode_both']].map(([m,k],i)=>`
              <button type="button" data-click="App._obSelectMode" data-args="${jsa(jss(m), UI_EL)}" aria-pressed="${i===0}" style="min-height:48px;padding:10px 6px;border:2px solid ${i===0?'var(--green)':'var(--border,#e2e0da)'};border-radius:12px;background:var(--bg2,#fff);font-size:15px;font-weight:600;cursor:pointer;color:var(--text,#1c1c2e)">${t(k)}</button>`).join('')}
          </div>
          <div id="ob-work-wrap" style="display:none;margin-top:12px">
            <label for="ob-work" style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em;display:block;margin-bottom:8px">${t('settings_workplace')}</label>
            <div style="position:relative">
              <div style="display:flex;gap:6px">
                <input id="ob-work" type="text" placeholder="${esc(t('settings_workplace_ph'))}" autocomplete="off"
                  style="flex:1;min-width:0;padding:12px 14px;border:2px solid var(--border,#e2e0da);border-radius:12px;font-size:15px;background:var(--bg2,#fff);color:var(--text,#1c1c2e)"
                  data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'ob-work-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'ob-work-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'ob-work-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'ob-work-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('ob-work-suggest')}">
                <button type="button" class="btn-icon" title="${esc(t('gps_here'))}" aria-label="${esc(t('gps_here'))}" data-click="App.hereNow" data-args="${jsa('ob-work')}">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg>
                </button>
                <button type="button" class="btn-icon" title="${esc(t('form_pick_on_map'))}" aria-label="${esc(t('form_pick_on_map'))}" data-click="App.openMapPicker" data-args="${jsa('ob-work')}">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
                </button>
              </div>
              <div id="ob-work-suggest" style="display:none;background:var(--bg2,#fff);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:180px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div>
            </div>
          </div>
        </div>

        <div style="margin-bottom:28px">
          <label style="font-size:14px;font-weight:600;color:var(--text2);letter-spacing:.05em;display:block;margin-bottom:8px">${t('onboarding_address_label')}</label>
          <div style="position:relative">
            <div style="display:flex;gap:6px">
              <input id="ob-addr" type="text" placeholder="${t('form_address_placeholder')}" autocomplete="off"
                style="flex:1;padding:12px 14px;border:2px solid var(--border,#e2e0da);border-radius:12px;font-size:15px;background:var(--bg2,#fff);color:var(--text,#1c1c2e)"
                data-input="App.onAddrInput" data-input-args="${jsa(UI_VALUE, 'ob-addr-suggest')}" data-focus="App.onAddrTap" data-focus-args="${jsa(UI_EL, 'ob-addr-suggest')}" data-click="App.onAddrTap" data-args="${jsa(UI_EL, 'ob-addr-suggest')}" data-keydown="App.onAddrKey" data-keydown-args="${jsa(UI_EVENT, 'ob-addr-suggest')}" data-blur="App.hideAddrSuggestSoon" data-blur-args="${jsa('ob-addr-suggest')}">
              <button type="button" class="btn-icon" title="${esc(t('gps_here'))}" data-click="App.hereNow" data-args="${jsa('ob-addr')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg>
          </button>
          <button type="button" class="btn-icon" title="${t('form_pick_on_map')}" data-click="App.openMapPicker" data-args="${jsa('ob-addr')}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>
              </button>
            </div>
            <div id="ob-addr-suggest" style="display:none;background:var(--bg2,#fff);border:1px solid var(--border);border-top:none;border-radius:0 0 8px 8px;max-height:180px;overflow-y:auto;box-shadow:0 8px 24px rgba(0,0,0,.12)"></div>
          </div>
        </div>

        <button class="ob-go" data-click="App._obFinish" style="width:100%;padding:16px;background:var(--green);color:var(--on-accent);border:none;border-radius:14px;font-size:16.5px;font-weight:700;cursor:pointer;font-family:Syne,sans-serif">
          ${t('onboarding_start_btn')}
        </button>
        
      </div></div>
    `;
    document.body.appendChild(ov);
    this._obProf = 'other';
    this._obMode = 'clients';
    this._obDur = 60;
    this._obCoord = null;
    this._obWorkCoord = null;
  },

  _obSelectDur(d, btn){
    this._obDur = d;
    document.querySelectorAll('#ob-dur-grid button').forEach(b=>{ b.style.borderColor='var(--border,#e2e0da)'; b.style.background='var(--bg2,#fff)'; b.style.color='var(--text,#1c1c2e)'; });
    btn.style.borderColor='#7c3aed'; btn.style.background='rgba(var(--accent2-rgb),.08)'; btn.style.color='#7c3aed';
  },

  _obSelectMode(mode, btn){
    this._obMode = mode;
    document.querySelectorAll('#ob-mode-grid button').forEach(b=>{ b.style.borderColor='var(--border,#e2e0da)'; b.setAttribute('aria-pressed','false'); });
    btn.style.borderColor = 'var(--green)'; btn.setAttribute('aria-pressed', 'true');
    const w = document.getElementById('ob-work-wrap'); if(w) w.style.display = mode === 'clients' ? 'none' : '';
  },

  // The welcome screen again, from Settings. Only to look at: "Start" closes
  // it and changes nothing (a second pass through the form would reset hours,
  // lengths and rules to the profession's defaults).
  replayWelcome(){
    this._obReplay = true;
    this.showOnboarding();
  },

  _obFinish(demo){
    if(this._obReplay && !demo){
      this._obReplay = false;
      document.getElementById('onboard-overlay')?.remove();
      return;
    }
    this._obReplay = false;
    let addr = document.getElementById('ob-addr')?.value?.trim();
    // Every plan starts and ends at home: without it nothing can be measured.
    // The demo brings its own, so it may go on.
    if(!demo && !addr && !this._obCoord && !(this._obMode !== 'clients' && document.getElementById('ob-work')?.value?.trim())){
      Toast.show(t('ob_need_home'), 'error', 7000);
      document.getElementById('ob-addr')?.focus();
      return;
    }
    // Where the work happens decides which fields a client needs later.
    state.settings.workMode = this._obMode || 'clients';
    const work = state.settings.workMode === 'clients' ? '' : (document.getElementById('ob-work')?.value?.trim() || '');
    if(work){ state.settings.workplaceAddress = work; if(!addr) addr = work; }
    // A fresh profile starts from what the profession usually looks like:
    // hours, lengths, margin, rules. All of it is shown in Settings and
    // changeable there.
    const hadHours = Object.keys(state.settings.dayHours || {}).length > 0;
    Professions.apply(state.settings, this._obProf || 'other', { keepHours: hadHours });
    // Working hours to start from. Without any, every client's availability
    // came out empty and the first client could not be saved at all.
    // A wide day is the safe default: it only allows, it never forbids.
    const dh = state.settings.dayHours || (state.settings.dayHours = {});
    for(const d of (state.settings.workDays || [1,2,3,4,5])) if(!dh[d]) dh[d] = { start: '09:00', end: '21:00' };
    if(addr) state.settings.homeAddress = addr;
    // The position picked with the suggestions, "I'm here" or the pin is kept.
    // With no home address of its own, home falls back to the workplace (above),
    // so it takes the workplace's position too.
    const workC = work ? this._obWorkCoord : null;
    if(this._obCoord) state.coords['home'] = this._obCoord;
    else if(workC && !document.getElementById('ob-addr')?.value?.trim()) state.coords['home'] = { ...workC };
    if(workC) state.coords.workplace = workC;
    Storage.saveCoords(state.coords);
    Storage.saveSettings(state.settings);
    document.getElementById('onboard-overlay')?.remove();
    // moved=true asks the map again; a position already chosen needs no lookup.
    if(work) this.syncWorkplace(!workC);
    if(demo){ this.updateNavLabels(); this.registerSW(); this.startDemo(); return; }
    this.updateNavLabels();
    this.renderHome();
    this.registerSW();
    this.tourMaybe();
  },

  // ── A short tour for new people ─────────────────────────────────────────
  // Nine steps. Each opens the real screen, lights the real field or button,
  // and a touch shows what to press: it glides there and taps, and where
  // something is typed, an example is typed over the field (only drawn: the
  // field stays as it was). The card stays at the bottom, and goes to the top
  // only while it would cover what it shows. Skip is always there. Started
  // once after the welcome, and again from Settings. It changes nothing.
  TOUR_KEY: 'rp_tour',
  _tourSteps(){
    const act = (s) => '.screen.active ' + s;
    return [
      { icon: 'home', go: () => this.nav('settings'), sel: '#set-home', type: { sel: '#set-home', text: 'tour_ex_addr' }, taps: [] },
      { icon: 'calendar', go: () => this.nav('settings'), sel: '#tour-days', taps: [1, 2, 3, 4, 5].map(d => ({ sel: '#wday-' + d })) },
      { icon: 'clock', go: () => this.nav('settings'), sel: () => document.querySelector('.dh-row')?.parentElement?.parentElement, taps: [{ sel: '.dh-row .dh-start' }, { sel: '.dh-row .dh-end' }] },
      { icon: 'flag', go: () => this.nav('settings'), sel: '.btn[data-click="App.saveSettings"]', taps: [{ sel: '.btn[data-click="App.saveSettings"]' }], btn: 'settings_save' },
      { icon: 'users', go: () => this.nav('students'), sel: act('.btn[data-click="App.openStudentDrawer"]'), taps: [{ sel: act('.btn[data-click="App.openStudentDrawer"]') }] },
      { icon: 'calendar', go: () => this.navMode('week'), sel: act('.btn[data-click="App.runAndNotify"]'), taps: [{ sel: act('.btn[data-click="App.runAndNotify"]') }], btn: 'schedule_refresh' },
      { icon: 'pin', go: () => this.navMode('day'), sel: () => document.getElementById('qn-text')?.parentElement, type: { sel: '#qn-text', text: 'tour_ex_day' },
        taps: [{ sel: act('.btn[data-click="App.quickNoteAdd"]') }, { sel: act('.btn[data-click="App.planTheDay"]'), hole: true }], btn: 'day_plan_btn' },
      { icon: 'edit', go: () => this.nav('home'), sel: '#nav-fab', taps: [{ sel: '#nav-fab' }] },
      { icon: 'nav', go: () => this.nav('home'), sel: '.nav-btn[data-screen="home"]', taps: [{ sel: '.nav-btn[data-screen="home"]' }] },
    ];
  },
  _tourEl(sel){
    try{ return typeof sel === 'function' ? sel() : document.querySelector(sel); }catch(e){ return null; }
  },
  tourStart(){
    this._tourAt = 0; this.tourShow();
  },
  tourShow(){
    const steps = this._tourSteps(), i = this._tourAt, n = steps.length;
    if(i < 0 || i >= n) return this.tourEnd();
    this._tourStop();
    const st = steps[i];
    try{ st.go(); }catch(e){}
    let root = document.getElementById('tour-root');
    if(!root){
      root = document.createElement('div');
      root.id = 'tour-root'; root.className = 'tour';
      root.innerHTML = `<div class="tour-hole" id="tour-hole"></div><div class="tour-ghost" id="tour-ghost" aria-hidden="true"></div>
        <div class="tour-touch" id="tour-touch" aria-hidden="true"><i></i></div>
        <div class="tour-card" id="tour-card" role="dialog" aria-live="polite"><div class="tour-prog"><i id="tour-prog"></i></div><div class="tour-body" id="tour-body"></div></div>`;
      document.body.appendChild(root);
      this._tourResize = () => { const s = this._tourSteps()[this._tourAt]; if(s) this._tourPlace(s); };
      window.addEventListener('resize', this._tourResize);
    }
    const body = document.getElementById('tour-body'), prog = document.getElementById('tour-prog');
    if(prog) prog.style.width = ((i + 1) / n * 100).toFixed(1) + '%';
    const key = 'tour_' + (i + 1), text = tf(key + '_b', { btn: st.btn ? t(st.btn) : '', add: t('qn_add') });
    if(body) body.innerHTML = `
      <div class="tour-head"><span class="tour-ico">${ico(st.icon, 18)}</span><div class="tour-title">${esc(t(key + '_t'))}</div><span class="tour-count">${i + 1} / ${n}</span></div>
      <div class="tour-text">${esc(text)}</div>
      <div class="tour-btns">
        <button class="tour-skip" data-click="App.tourEnd">${esc(t('tour_skip'))}</button>
        ${i > 0 ? `<button class="tour-back" data-click="App.tourMove" data-args="${jsa(-1)}" aria-label="${esc(t('tour_back'))}"><span class="tour-back-i" aria-hidden="true">‹</span><span class="tour-back-t">${esc(t('tour_back'))}</span></button>` : ''}
        <button class="tour-next" data-click="App.tourMove" data-args="${jsa(1)}">${esc(t(i === n - 1 ? 'tour_done' : 'tour_next'))}</button>
      </div>`;
    this._tourTimer = setTimeout(() => this._tourPlace(st), 320);
  },
  // Lights the step's place, puts the card where it does not cover it, and
  // starts the touch.
  _tourPlace(st){
    const hole = document.getElementById('tour-hole'), card = document.getElementById('tour-card');
    if(!hole || !card) return;
    const el = this._tourEl(st.sel);
    if(!el){ hole.style.opacity = '0'; this._tourCard(card, null); return; }
    try{ el.scrollIntoView({ block: 'center' }); }catch(e){}
    clearTimeout(this._tourTimer);
    this._tourTimer = setTimeout(() => {
      const r = el.getBoundingClientRect();
      this._tourHole(hole, r);
      this._tourCard(card, r);
      this._tourRun(st, ++this._tourRunId);
    }, 260);
  },
  _tourHole(hole, r){
    const pad = 6, vw = window.innerWidth || 390;
    hole.style.opacity = '1';
    hole.style.left = Math.max(4, r.left - pad) + 'px'; hole.style.top = (r.top - pad) + 'px';
    hole.style.width = Math.min(vw - 8, r.width + pad * 2) + 'px'; hole.style.height = (r.height + pad * 2) + 'px';
  },
  // The card sits at the bottom. Only when it would cover what it shows
  // (r, the lit place) does it slide up to the top, by exactly its own
  // distance: offsetTop ignores the slide, so it is measured as if down.
  _tourCard(card, r){
    const top = !!r && r.bottom + 14 > card.offsetTop;
    card.classList.toggle('top', top);
    card.style.transform = top ? `translateY(calc(${12 - card.offsetTop}px + env(safe-area-inset-top, 0px)))` : '';
  },
  // The touch: to each place in turn, a tap there, then again from the start
  // after a pause, until the step changes. With reduced motion it only waits
  // on the first place, and the example text is written at once.
  _tourRun(st, id){
    const touch = document.getElementById('tour-touch'), ghost = document.getElementById('tour-ghost');
    if(!touch) return;
    const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const live = () => id === this._tourRunId && document.getElementById('tour-root');
    const wait = (ms) => new Promise(res => { this._tourTimer = setTimeout(res, ms); });
    const at = (sel) => { const e = this._tourEl(sel); if(!e) return null; const r = e.getBoundingClientRect(); return r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2, r } : null; };
    // The first place is taken without gliding there from the corner.
    const moveTo = (p) => {
      const first = !touch.classList.contains('on');
      if(first) touch.style.transition = 'none';
      touch.style.transform = `translate(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px)`;
      if(first){ void touch.offsetWidth; touch.style.transition = ''; }
      touch.classList.add('on');
    };
    const tap = () => { touch.classList.remove('tap'); void touch.offsetWidth; touch.classList.add('tap'); };
    const typeEl = st.type ? this._tourEl(st.type.sel) : null;
    const typing = typeEl && !String(typeEl.value || '').trim();
    const example = st.type ? t(st.type.text) : '';
    const placeGhost = () => {
      if(!ghost || !typing) return;
      const r = typeEl.getBoundingClientRect(), cs = typeof getComputedStyle === 'function' ? getComputedStyle(typeEl) : {};
      // Inside the field's border, in its own colours, so its placeholder is covered.
      ghost.style.cssText = `left:${r.left + 2}px;top:${r.top + 2}px;width:${r.width - 4}px;height:${r.height - 4}px;padding-left:${Math.max(0, (parseFloat(cs.paddingLeft) || 12) - 2)}px;` +
        `font-size:${cs.fontSize || '16px'};font-family:${cs.fontFamily || 'inherit'};background:${cs.backgroundColor || 'var(--bg2)'};border-radius:${cs.borderRadius || '10px'};display:flex`;
      ghost.textContent = '';
    };
    // Like a real field: once the words are longer than the box, its end stays in view, with the caret.
    const typeGhost = (txt) => {
      ghost.textContent = txt;
      ghost.style.justifyContent = '';
      if(ghost.scrollWidth > ghost.clientWidth + 1) ghost.style.justifyContent = 'flex-end';
    };
    const steps = (st.taps || []).map(x => ({ ...x }));
    if(st.type && !typing) steps.unshift({ sel: st.type.sel });   // already filled: only a tap on it
    (async () => {
      if(calm){
        const p = at(steps[0] && steps[0].sel || st.sel); if(p) moveTo(p);
        if(typing){ placeGhost(); typeGhost(example); }
        return;
      }
      while(live()){
        const hole = document.getElementById('tour-hole'), main = this._tourEl(st.sel);
        if(hole && main){ const r = main.getBoundingClientRect(), card = document.getElementById('tour-card'); this._tourHole(hole, r); if(card) this._tourCard(card, r); }
        if(typing){
          const p = at(st.type.sel); if(p){ moveTo({ x: p.r.left + 28, y: p.y }); await wait(600); if(!live()) return; tap(); await wait(450); }
          touch.classList.remove('on');                 // out of the way of the text
          placeGhost();
          await wait(350);
          for(let k = 1; k <= example.length && live(); k++){ typeGhost(example.slice(0, k)); await wait(55); }
          await wait(450);
        }
        for(const s of steps){
          if(!live()) return;
          const e = this._tourEl(s.sel), p = at(s.sel);
          if(!p) continue;
          if(s.hole && hole && e){ this._tourHole(hole, p.r); const card = document.getElementById('tour-card'); if(card) this._tourCard(card, p.r); }
          moveTo(p); await wait(650); if(!live()) return;
          tap(); await wait(700);
        }
        await wait(1100); if(!live()) return;
        if(ghost){ ghost.style.display = 'none'; ghost.textContent = ''; }
        touch.classList.remove('on');
        await wait(500);
      }
    })();
  },
  _tourStop(){
    this._tourRunId = (this._tourRunId || 0) + 1;
    clearTimeout(this._tourTimer);
    const ghost = document.getElementById('tour-ghost');
    if(ghost && ghost.style){ ghost.style.display = 'none'; ghost.textContent = ''; }
    const touch = document.getElementById('tour-touch');
    if(touch && touch.classList) touch.classList.remove('on', 'tap');
  },
  tourMove(d){ this._tourAt = (this._tourAt || 0) + d; this.tourShow(); },
  tourEnd(){
    this._tourStop();
    if(this._tourResize) window.removeEventListener('resize', this._tourResize);
    this._tourResize = null;
    document.getElementById('tour-root')?.remove();
    try{ localStorage.setItem(this.TOUR_KEY, '1'); }catch(e){}
    try{ this.nav('home'); }catch(e){}
  },
  tourMaybe(){
    let seen = false; try{ seen = localStorage.getItem(this.TOUR_KEY) === '1'; }catch(e){}
    if(!seen) setTimeout(() => this.tourStart(), 600);
  },

  // ---- SERVICE WORKER ----
  // Registers ./sw.js — a real file, deliberately NOT a Blob URL. A blob gets a
  // fresh url on every load, so the browser saw a different worker each visit
  // and re-registered it endlessly; a stable path lets it do proper update
  // detection. See sw.js for the caching strategy.
  registerSW(){
    if(!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js').then(reg => {
      // Pick up a new deploy without waiting for every tab to be closed.
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if(!sw) return;
        sw.addEventListener('statechange', () => {
          if(sw.state === 'installed' && navigator.serviceWorker.controller){
            // A newer version is ready; it will serve the next load.
            console.info('RoutePal: a new version is available and will load next time.');
          }
        });
      });
    }).catch(()=>{ /* unsupported or blocked — the app works fine without it */ });
  }
};

