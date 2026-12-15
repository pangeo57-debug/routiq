// ============================================================
// SECURITY UTILS
// ============================================================
function esc(str){
  if(str==null) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// A value inside an inline handler, e.g. onclick="App.homeOpen(${jsq(kind)},${jsq(id)})".
// esc() alone is not enough there: the browser turns &#39; back into ' before
// the code runs, so an id like  ');doEvil();('  from an imported file would
// break out of the string. JSON makes it one JavaScript string, esc() keeps it
// inside the attribute.
function jsq(v){
  return esc(JSON.stringify(v==null ? '' : String(v)));
}

// Case- and accent-insensitive comparison text, e.g. "Ψαρων" and "Ψαρών" (or
// "ψαρών") both normalize to the same string — Greek tonos marks and Latin
// accents alike are stripped via Unicode decomposition, not a hand-picked
// character map.
function normalizeSearchText(str){
  return String(str||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
}

