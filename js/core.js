// ============================================================
// SECURITY UTILS
// ============================================================
function esc(str){
  if(str==null) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// A value inside an inline handler, e.g. data-click="App.homeOpen" data-args="${jsa(jss(kind), jss(id))}".
// esc() alone is not enough there: the browser turns &#39; back into ' before
// the code runs, so an id like  ');doEvil();('  from an imported file would
// break out of the string. JSON makes it one JavaScript string, esc() keeps it
// inside the attribute.
function jsq(v){
  return esc(JSON.stringify(v==null ? '' : String(v)));
}

// ════════════════════════════════════════════════════════════════════════
// TAPS AND TYPING, WITHOUT CODE IN THE PAGE
//
// Buttons used to carry code: data-click="App.open" data-args="${jsa('c12')}". Code inside the
// page is what an injected name or address turns into an attack, and a
// page that allows it cannot forbid inline code to the browser (CSP).
// Now a button carries only what to call and with what, as data:
//
//   <button data-click="App.open" data-args="${jsa(id, 2)}">
//
// One listener on the document reads it and calls the method, only on the
// objects named in UI_OBJECTS and never anything else; data-args is JSON,
// never run. Several calls: data-click="Obj.a|Obj.b" with data-args as one
// array per call. data-stop stops the event going up to outer buttons;
// data-self only when the tap is on the element itself (an overlay's
// backdrop); data-keys="Enter" (or "Enter Space", "Enter!shift") for keys.
// In data-args, UI_EL / UI_VALUE / UI_CHECKED / UI_EVENT stand for the
// element, its value, its checkbox and the event at the moment of the tap.
// ════════════════════════════════════════════════════════════════════════
function jss(v){ return v==null ? '' : String(v); }
function jsa(...a){ return esc(JSON.stringify(a)); }
// One array of arguments per call, for data-click="Obj.a|Obj.b".
function jsaa(...calls){ return esc(JSON.stringify(calls)); }
const UI_EL = { $: 'el' }, UI_VALUE = { $: 'value' }, UI_CHECKED = { $: 'checked' }, UI_EVENT = { $: 'event' };
function uiData(k){ return { $: 'data', k }; }
const UI_OBJECTS = ['App', 'Usage', 'DayFill', 'Payments', 'Notify', 'Toast', 'Account', 'Plans', 'Feedback', 'VoiceCommand', 'ClientCommand', 'UI'];
const UI_EVENTS = { click: 1, change: 1, input: 1, keydown: 1, pointerdown: 1, pointerup: 1, contextmenu: 1, dragstart: 1, dragover: 1, dragleave: 1, drop: 1 };
const UI_TARGET_ONLY = { focusin: 'focus', focusout: 'blur', error: 'error', load: 'load', pointerleave: 'pointerleave', toggle: 'toggle' };

// Small things a button does that are not one method somewhere.
const UI = {
  remove(id){ const el = document.getElementById(id); if(el) el.remove(); },
  clickId(id){ const el = document.getElementById(id); if(el) el.click(); },
  toggleNext(el){ const n = el && el.nextElementSibling; if(n) n.hidden = !n.hidden; },
  show(id, on){ const el = document.getElementById(id); if(el) el.style.display = on ? '' : 'none'; },
  setText(id, v){ const el = document.getElementById(id); if(el) el.textContent = v; },
  setValue(id, v){ const el = document.getElementById(id); if(el) el.value = v; },
  checkAll(sel, on){ document.querySelectorAll(sel).forEach(c => { c.checked = !!on; }); },
  prevent(ev){ ev.preventDefault(); },
  reload(){ location.reload(); },
  stop(){},
  dragOn(ev, el){ ev.preventDefault(); el.classList.add('drag-over'); },
  dragOff(el){ el.classList.remove('drag-over'); },
};

const UIEvents = {
  _resolve(name){
    const [o, m, extra] = String(name || '').split('.');
    if(extra !== undefined || !UI_OBJECTS.includes(o) || !m || m === 'constructor' || m.startsWith('__')) return null;
    const obj = this._obj(o);
    if(!obj || typeof obj[m] !== 'function' || Object.prototype.hasOwnProperty.call(Object.prototype, m)) return null;
    return { obj, fn: obj[m] };
  },
  // Named one by one, so nothing is looked up by text at run time.
  _obj(o){
    switch(o){
      case 'App': return typeof App !== 'undefined' ? App : null;
      case 'DayFill': return typeof DayFill !== 'undefined' ? DayFill : null;
      case 'Payments': return typeof Payments !== 'undefined' ? Payments : null;
      case 'Notify': return typeof Notify !== 'undefined' ? Notify : null;
      case 'Toast': return typeof Toast !== 'undefined' ? Toast : null;
      case 'Account': return typeof Account !== 'undefined' ? Account : null;
      case 'Plans': return typeof Plans !== 'undefined' ? Plans : null;
      case 'Feedback': return typeof Feedback !== 'undefined' ? Feedback : null;
      case 'VoiceCommand': return typeof VoiceCommand !== 'undefined' ? VoiceCommand : null;
      case 'ClientCommand': return typeof ClientCommand !== 'undefined' ? ClientCommand : null;
      case 'Usage': return typeof Usage !== 'undefined' ? Usage : null;
      case 'UI': return UI;
    }
    return null;
  },
  _arg(a, el, ev){
    if(a && typeof a === 'object' && !Array.isArray(a) && typeof a.$ === 'string'){
      if(a.$ === 'el') return el;
      if(a.$ === 'value') return el.value;
      if(a.$ === 'checked') return !!el.checked;
      if(a.$ === 'unchecked') return !el.checked;
      if(a.$ === 'event') return ev;
      if(a.$ === 'data') return el.dataset ? el.dataset[a.k] : undefined;
    }
    return a;
  },
  _keys(el, e){
    const want = el.getAttribute('data-keys'); if(!want) return true;
    return want.split(' ').some(k => {
      const [key, mod] = k.split('!');
      const name = key === 'Space' ? ' ' : key;
      if(e.key !== name) return false;
      if(mod === 'shift' && e.shiftKey) return false;
      return true;
    });
  },
  // Calls what one element asks for. Returns true when the event should go no further.
  run(el, type, e){
    const spec = el.getAttribute('data-' + type); if(!spec) return false;
    if(el.hasAttribute('data-self') && e.target !== el) return false;
    if(type === 'keydown' && !this._keys(el, e)) return false;
    let stopped = false;
    // The handler sees this element as currentTarget, as an inline one did.
    const ev = new Proxy(e, { get: (t, k) => {
      if(k === 'currentTarget') return el;
      if(k === 'stopPropagation') return () => { stopped = true; t.stopPropagation(); };
      const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
    } });
    const names = spec.split('|');
    let args = [];
    const raw = el.getAttribute(type === 'click' ? 'data-args' : 'data-' + type + '-args');
    if(raw){ try{ args = JSON.parse(raw); }catch(err){ args = []; } }
    if(names.length > 1 && !Array.isArray(args[0])) args = names.map(() => []);
    if(el.hasAttribute('data-prevent')) e.preventDefault();
    names.forEach((n, i) => {
      const r = this._resolve(n); if(!r){ try{ console.warn('ui: nothing called ' + n); }catch(_){} return; }
      const list = names.length > 1 ? (args[i] || []) : args;
      try{ r.fn.apply(r.obj, (Array.isArray(list) ? list : []).map(a => this._arg(a, el, ev))); }
      catch(err){ if(typeof ErrorLog !== 'undefined' && ErrorLog.add) try{ ErrorLog.add(err, 'ui:' + n); }catch(_){} setTimeout(() => { throw err; }); }
    });
    return stopped || el.hasAttribute('data-stop');
  },
  start(){
    if(this._started || typeof document === 'undefined' || !document.addEventListener) return;
    this._started = true;
    // Bubbling events: walk from the tapped element outwards, as the browser
    // did for inline handlers, and stop where a handler stops it.
    for(const type of Object.keys(UI_EVENTS)){
      document.addEventListener(type, (e) => {
        let el = e.target;
        while(el && el !== document && el.nodeType === 1){
          if(el.hasAttribute('data-' + type) && this.run(el, type, e)) break;
          el = el.parentElement;
        }
      });
    }
    // Focus, blur, a failed image: only the element itself.
    for(const [type, name] of Object.entries(UI_TARGET_ONLY)){
      document.addEventListener(type, (e) => {
        const el = e.target; if(el && el.nodeType === 1 && el.hasAttribute('data-' + name)) this.run(el, name, e);
      }, true);
    }
  },
};
UIEvents.start();

// Case- and accent-insensitive comparison text, e.g. "Ψαρων" and "Ψαρών" (or
// "ψαρών") both normalize to the same string — Greek tonos marks and Latin
// accents alike are stripped via Unicode decomposition, not a hand-picked
// character map.
function normalizeSearchText(str){
  return String(str||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
}

