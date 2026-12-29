'use strict';
const $ = id => document.getElementById(id);
const KM_TO_MI = 0.621371;
// ---------- routing ----------
// Routes are cached in IndexedDB so each leg is only requested once.
const db = new Promise(res => {
  try {
    const r = indexedDB.open('trip-map', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('routes');
    r.onsuccess = () => res(r.result);
    r.onerror = () => res(null);
  } catch { res(null); }
});
async function cacheGet(key) {
  const d = await db;
  return d && new Promise(res => {
    const r = d.transaction('routes').objectStore('routes').get(key);
    r.onsuccess = () => res(r.result); r.onerror = () => res(null);
  });
}
async function cachePut(key, value) {
  const d = await db;
  if (d) d.transaction('routes', 'readwrite').objectStore('routes').put(value, key);
}

function decodePolyline6(s) {
  const out = []; let i = 0, lat = 0, lng = 0;
  const next = () => {
    let b, shift = 0, v = 0;
    do { b = s.charCodeAt(i++) - 63; v |= (b & 31) << shift; shift += 5; } while (b >= 32);
    return v & 1 ? ~(v >> 1) : v >> 1;
  };
  while (i < s.length) { lat += next(); lng += next(); out.push([lng / 1e6, lat / 1e6]); }
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastRequest = 0, failures = 0; // consecutive requests that got no answer
async function getJSON(url, options = {}) {
  for (let attempt = 0; ; attempt++) {
    if (failures >= 3) throw new Error('The routing service did not answer. Check your internet connection, then reload; finished legs are saved.');
    // The public routers ask for at most one request per second.
    await sleep(Math.max(0, lastRequest + 1100 - Date.now()));
    lastRequest = Date.now();
    try {
      const r = await fetch(url, { ...options, signal: AbortSignal.timeout(45000) });
      if (r.ok) { const j = await r.json(); failures = 0; return j; }
      if (r.status !== 429 && r.status < 500) { failures = 0; return null; } // no route / too long
    } catch {}
    failures++;
    if (attempt === 2) return null;
    await sleep(2000 * (attempt + 1));
  }
}

async function valhalla(a, b, shortest) {
  const j = await getJSON('https://valhalla1.openstreetmap.de/route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      locations: [a, b].map(p => ({ lat: p.lat, lon: p.lng })),
      costing: 'auto', costing_options: { auto: { shortest } },
      units: 'kilometers', directions_type: 'none',
    }),
  });
  const leg = j?.trip?.legs?.[0];
  return leg && { shape: leg.shape, km: leg.summary.length, sec: leg.summary.time, kind: shortest ? 'shortest' : 'fastest' };
}
async function osrm(a, b) {
  const j = await getJSON(`https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=polyline6`);
  const r = j?.routes?.[0];
  return r && { shape: r.geometry, km: r.distance / 1000, sec: r.duration, kind: 'fastest' };
}

function kmBetween([x1, y1], [x2, y2]) {
  const r = Math.PI / 180;
  const h = Math.sin((y2 - y1) * r / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin((x2 - x1) * r / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

async function routeLeg(a, b, mode) {
  const key = `${mode}|${a.lat},${a.lng}|${b.lat},${b.lng}`;
  let r = window.MY_ROUTES?.[key] || await cacheGet(key); // my-trips/trips.js may bring its own
  if (!r) {
    // Valhalla's public server refuses legs over 1,500 km; OSRM takes those.
    const tooLong = kmBetween([a.lng, a.lat], [b.lng, b.lat]) > 1500;
    r = (!tooLong && await valhalla(a, b, mode === 'shortest')) || await osrm(a, b);
    if (r) cachePut(key, r);
  }
  const coords = r ? decodePolyline6(r.shape) : [[a.lng, a.lat], [b.lng, b.lat]];
  if (coords.length < 2) coords.push(coords[0] || [b.lng, b.lat]);
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + kmBetween(coords[i - 1], coords[i]));
  return { coords, cum, len: cum.at(-1), km: r ? r.km : cum.at(-1), sec: r?.sec, kind: r?.kind || 'straight' };
}

// ---------- map ----------
function loadScript(src, global) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const fail = () => { clearTimeout(timer); s.remove(); reject(new Error('blocked: ' + src)); };
    const timer = setTimeout(fail, 20000);
    s.onload = () => { clearTimeout(timer); window[global] ? resolve() : fail(); };
    s.onerror = fail;
    s.src = src;
    document.head.append(s);
  });
}
function checkWebGL() {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl2') || c.getContext('webgl');
  if (!gl) throw new Error('This browser has WebGL graphics turned off, which the map needs. Turn on graphics (hardware) acceleration in the browser settings, or try another browser.');
  gl.getExtension('WEBGL_lose_context')?.loseContext();
}
let map;
const createMap = () => new maplibregl.Map({
  container: 'map', style: 'https://tiles.openfreemap.org/styles/positron', center: [-96, 38], zoom: 3,
  attributionControl: { compact: false, customAttribution: 'Routing: <a href="https://valhalla.openstreetmap.de">Valhalla/FOSSGIS</a>, <a href="https://project-osrm.org">OSRM</a>' },
});
let baseLayers = []; // the background map's own layers and their original paint

const collection = features => ({ type: 'FeatureCollection', features });
const line = (coordinates, i, kind) => ({
  type: 'Feature', id: i, properties: { t: legT(i), straight: kind === 'straight' },
  geometry: { type: 'LineString', coordinates },
});

const legT = i => legs.length > 1 ? i / (legs.length - 1) : 0;
const routeColor = () => ['interpolate', ['linear'], ['get', 't'], 0, settings['color-start'], 0.5, settings['color-middle'], 1, settings['color-end']];
function legColor(i) { // the same blend, for the list of stops
  const ramp = ['start', 'middle', 'end'].map(k => settings['color-' + k].match(/\w\w/g).map(h => parseInt(h, 16)));
  const t = legT(i) * 2, k = Math.min(1, Math.floor(t));
  return `rgb(${ramp[k].map((v, c) => Math.round(v + (ramp[k + 1][c] - v) * (t - k)))})`;
}

// ---------- settings ----------
const DEFAULTS = {
  'show-pins': true, 'show-labels': true, 'show-states': true,
  'color-start': '#007a87', 'color-middle': '#7048e8', 'color-end': '#d0285a',
  'color-pin': '#1d2b33', 'color-land': '#f2f3f0', 'color-water': '#c2c8ca', 'color-states': '#b3b3b3',
};
const settings = { ...DEFAULTS };
try { // remembered in this browser only; ignore anything malformed
  const saved = JSON.parse(localStorage.getItem('trip-map-settings')) || {};
  for (const [k, d] of Object.entries(DEFAULTS)) {
    if (typeof d === 'boolean' ? typeof saved[k] === 'boolean' : /^#[0-9a-f]{6}$/i.test(saved[k])) settings[k] = saved[k];
  }
} catch {}

function showSettings() {
  for (const [k, v] of Object.entries(settings)) $(k)[typeof v === 'boolean' ? 'checked' : 'value'] = v;
}
function applySettings() {
  [...$('stops').children].forEach((li, i) => li.firstChild.style.setProperty('--c', legColor(Math.max(0, i - 1))));
  if (!map?.getLayer('pins')) return; // applied again once the map is ready
  const s = settings, visible = on => on ? 'visible' : 'none';
  for (const id of ['done', 'active', 'done-straight', 'active-straight']) map.setPaintProperty(id, 'line-color', routeColor());
  map.setPaintProperty('head', 'circle-color', routeColor());
  map.updateImage('trip-pin', pinImage());
  map.setLayoutProperty('pins', 'visibility', visible(s['show-pins'] || s['show-labels']));
  map.setPaintProperty('pins', 'icon-opacity', s['show-pins'] ? 1 : 0);
  map.setLayoutProperty('pins', 'text-field', s['show-labels'] ? ['get', 'name'] : '');
  // Restyle the background map, skipping any layer its publisher has renamed.
  const set = (id, prop, value) => { if (map.getLayer(id)) map.setPaintProperty(id, prop, value); };
  if (map.getLayer('boundary_3')) map.setLayoutProperty('boundary_3', 'visibility', visible(s['show-states']));
  set('boundary_3', 'line-color', s['color-states']);
  set('background', 'background-color', s['color-land']);
  set('water', 'fill-color', s['color-water']);
  set('waterway', 'line-color', s['color-water']);
  // On dark land, lighten the place names and soften the pale parks, towns and roads.
  const [red, green, blue] = s['color-land'].match(/\w\w/g).map(h => parseInt(h, 16));
  const dark = red * 0.299 + green * 0.587 + blue * 0.114 < 128;
  for (const l of baseLayers) {
    if (l.type === 'symbol') {
      set(l.id, 'text-color', dark ? '#c3d0d6' : l.text);
      set(l.id, 'text-halo-color', dark ? s['color-land'] : l.halo);
    } else if (['fill', 'line'].includes(l.type) && !/^(water|boundary)/.test(l.id)) {
      set(l.id, l.type + '-opacity', dark ? 0.12 : l.opacity);
    }
  }
}
let settingsFrame = 0;
function settingsChanged() {
  try { localStorage.setItem('trip-map-settings', JSON.stringify(settings)); } catch {}
  cancelAnimationFrame(settingsFrame); // dragging in a colour picker fires many events
  settingsFrame = requestAnimationFrame(applySettings);
}
$('settings').addEventListener('input', e => {
  settings[e.target.id] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  settingsChanged();
});
$('reset').onclick = () => { Object.assign(settings, DEFAULTS); showSettings(); settingsChanged(); };
showSettings();

function pinImage() {
  const c = document.createElement('canvas'); c.width = 56; c.height = 72;
  const g = c.getContext('2d');
  g.beginPath(); g.arc(28, 28, 24, Math.PI * 0.85, Math.PI * 0.15); g.lineTo(28, 69); g.closePath();
  g.fillStyle = settings['color-pin']; g.fill(); g.lineWidth = 4; g.strokeStyle = '#fff'; g.stroke();
  g.beginPath(); g.arc(28, 27, 9, 0, 7); g.fillStyle = '#fff'; g.fill();
  return g.getImageData(0, 0, 56, 72);
}

const mapReady = (async () => {
  checkWebGL();
  if (!window.maplibregl) throw new Error('The vendor folder is missing. Download the whole project and keep its files together.');
  map = createMap();
  map.addControl(new maplibregl.NavigationControl(), 'top-right');
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('The background map did not load. Check your internet connection, then reload.')), 45000);
    map.once('load', () => {
  clearTimeout(timer);
  const paint = (id, p) => map.getPaintProperty(id, p);
  baseLayers = map.getStyle().layers.map(({ id, type }) => ({
    id, type, opacity: ['fill', 'line'].includes(type) ? paint(id, type + '-opacity') : undefined,
    text: type === 'symbol' ? paint(id, 'text-color') : undefined, halo: type === 'symbol' ? paint(id, 'text-halo-color') : undefined,
  }));
  if (map.getLayer('boundary_3')) map.setLayerZoomRange('boundary_3', 2, 24); // states from the first zoom levels
  map.addImage('trip-pin', pinImage(), { pixelRatio: 2 });
  for (const id of ['done', 'active', 'head', 'pins']) map.addSource(id, { type: 'geojson', tolerance: 0.2, data: collection([]) });
  const layout = { 'line-join': 'round', 'line-cap': 'round' };
  // Every leg sits in 'done' from the start; feature state reveals the finished
  // ones, so the map never has to re-send hundreds of routes mid-animation.
  for (const id of ['done', 'active']) {
    const opacity = id === 'done' ? ['case', ['boolean', ['feature-state', 'on'], false], 1, 0] : 1;
    map.addLayer({ id: id + '-casing', type: 'line', source: id, layout, filter: ['!', ['get', 'straight']], paint: { 'line-opacity': opacity, 'line-color': '#fff', 'line-width': 7 } });
    map.addLayer({ id, type: 'line', source: id, layout, filter: ['!', ['get', 'straight']], paint: { 'line-opacity': opacity, 'line-color': routeColor(), 'line-width': 4 } });
    map.addLayer({ id: id + '-straight', type: 'line', source: id, filter: ['get', 'straight'], paint: { 'line-opacity': opacity, 'line-color': routeColor(), 'line-width': 3, 'line-dasharray': [2, 2] } });
  }
  map.addLayer({ id: 'head', type: 'circle', source: 'head', paint: { 'circle-radius': 7, 'circle-color': routeColor(), 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
  map.addLayer({
    id: 'pins', type: 'symbol', source: 'pins',
    layout: {
      'icon-image': 'trip-pin', 'icon-size': ['interpolate', ['linear'], ['zoom'], 3, 0.36, 7, 1], 'icon-anchor': 'bottom', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': ['interpolate', ['linear'], ['zoom'], 3, 11, 7, 14],
      // Labels try another side, then hide until you zoom in, rather than pile up.
      'text-variable-anchor-offset': ['left', [0.9, -0.9], 'right', [-0.9, -0.9], 'top', [0, 0.3], 'bottom', [0, -2.6]],
      'text-justify': 'auto', 'text-optional': true,
    },
    paint: { 'text-color': '#1d2b33', 'text-halo-color': '#fff', 'text-halo-width': 2 },
  });
  map.on('click', 'pins', e => {
    const p = e.features[0];
    const text = `${p.properties.name}: stop ${p.properties.visits}`;
    new maplibregl.Popup({ offset: 36 }).setLngLat(p.geometry.coordinates).setText(text).addTo(map);
  });
  map.on('mouseenter', 'pins', () => map.getCanvas().style.cursor = 'pointer');
  map.on('mouseleave', 'pins', () => map.getCanvas().style.cursor = '');
  applySettings();
  res();
    });
  });
})();
mapReady.catch(() => {}); // reported by showTrip

// ---------- trip + animation ----------
let stops = [], legs = [], totalLen = 0, progress = 0, playing = false, lastFrame = 0, drawnLeg = -1, run = 0;

const status = text => { $('status').textContent = text || ''; $('status').hidden = !text; };

function duration() { return Math.min(90, Math.max(12, legs.length * 2.5)); } // seconds at 1x

function draw() {
  $('seek').value = progress * 1000;
  let d = progress * totalLen, i = 0;
  while (i < legs.length - 1 && d >= legs[i].len) d -= legs[i++].len;
  const leg = legs[i];
  if (!leg) return;
  d = Math.min(d, leg.len);
  if (drawnLeg !== i) {
    const from = Math.max(0, drawnLeg);
    for (let k = Math.min(from, i); k < Math.max(from, i); k++) map.setFeatureState({ source: 'done', id: k }, { on: k < i });
    drawnLeg = i;
    markStop(i);
  }
  let lo = 0, hi = leg.cum.length - 1; // last vertex at or before d
  while (lo < hi) { const m = (lo + hi + 1) >> 1; leg.cum[m] <= d ? lo = m : hi = m - 1; }
  const a = leg.coords[lo], b = leg.coords[lo + 1];
  const t = b ? (d - leg.cum[lo]) / (leg.cum[lo + 1] - leg.cum[lo] || 1) : 0;
  const tip = b ? [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] : a;
  map.getSource('active').setData(collection([line([...leg.coords.slice(0, lo + 1), tip], i, leg.kind)]));
  map.getSource('head').setData(collection([{ type: 'Feature', properties: { t: legT(i) }, geometry: { type: 'Point', coordinates: tip } }]));
  if (progress >= 1) markStop(legs.length);
}

function markStop(i) {
  $('stops').querySelector('[aria-current]')?.removeAttribute('aria-current');
  const el = $('stops').children[i];
  if (!el) return;
  el.firstChild.setAttribute('aria-current', 'step');
  const box = $('stops'), y = el.offsetTop - box.offsetTop;
  if (y < box.scrollTop || y + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = y - 40;
}

function setPlaying(on) {
  playing = on;
  $('play').textContent = on ? 'Pause' : progress >= 1 ? 'Replay' : 'Play';
  if (on) { lastFrame = performance.now(); requestAnimationFrame(frame); }
}
function frame(now) {
  if (!playing) return;
  progress = Math.min(1, progress + Math.max(0, now - lastFrame) / 1000 * $('speed').value / duration());
  lastFrame = now;
  draw();
  if (progress >= 1) setPlaying(false); else requestAnimationFrame(frame);
}

function renderStops() {
  $('stops').replaceChildren(...stops.map((s, i) => {
    const li = document.createElement('li'), b = document.createElement('button');
    const add = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; e.textContent = text; b.append(e); };
    b.style.setProperty('--c', legs.length ? legColor(Math.max(0, i - 1)) : '#1d2b33');
    add('span', 'n', i + 1); add('span', 'name', s.name);
    const l = legs[i - 1];
    if (l) {
      const h = Math.floor(Math.round(l.sec / 60) / 60), m = Math.round(l.sec / 60) % 60;
      const base = `${Math.round(l.km * KM_TO_MI).toLocaleString()} mi`;
      if (l.kind === 'straight') add('small', 'warn', `${base}, straight line: no road route found`);
      else {
        add('small', '', `${base}, ${h ? h + ' h ' : ''}${m} min drive`);
        if (l.kind !== $('mode').value) add('small', 'warn', 'Fastest route: shortest was unavailable');
      }
    }
    b.onclick = () => map?.flyTo({ center: [s.lng, s.lat], zoom: Math.max(map.getZoom(), 9) });
    li.append(b); return li;
  }));
}

async function loadTrip(newStops) {
  const me = ++run;
  setPlaying(false);
  stops = newStops; legs = []; progress = 0; drawnLeg = -1; totalLen = 0;
  $('play').disabled = $('seek').disabled = true; $('seek').value = 0;
  $('summary').textContent = `${stops.length} stops`;
  renderStops();
  status('Loading map…');
  await mapReady;
  if (me !== run) return;

  const places = new Map();
  stops.forEach((s, i) => {
    const k = `${s.lat},${s.lng}`;
    if (!places.has(k)) places.set(k, { ...s, visits: [] });
    places.get(k).visits.push(i + 1);
  });
  map.getSource('pins').setData(collection([...places.values()].map(p => ({
    type: 'Feature', properties: { name: p.name, visits: p.visits.join(', ') },
    geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
  }))));
  map.removeFeatureState({ source: 'done' });
  for (const id of ['done', 'active', 'head']) map.getSource(id).setData(collection([]));
  const bounds = new maplibregl.LngLatBounds();
  stops.forEach(s => bounds.extend([s.lng, s.lat]));
  map.fitBounds(bounds, { padding: { top: 70, bottom: 110, left: innerWidth < 700 ? 24 : 60, right: innerWidth < 700 ? 24 : 60 }, maxZoom: 12, duration: 0 });

  const mode = $('mode').value, found = [];
  failures = 0;
  for (let i = 1; i < stops.length; i++) {
    status(`Finding roads: leg ${i} of ${stops.length - 1}${i === 1 && stops.length > 60 ? '. The first time takes a few minutes' : ''}`);
    const leg = await routeLeg(stops[i - 1], stops[i], mode);
    if (me !== run) return;
    found.push(leg);
  }
  legs = found; totalLen = legs.reduce((n, l) => n + l.len, 0);
  const miles = legs.reduce((n, l) => n + l.km, 0) * KM_TO_MI;
  $('summary').textContent = `${stops.length} stops, ${Math.round(miles).toLocaleString()} miles`;
  renderStops();
  map.getSource('done').setData(collection(legs.map((l, k) => line(l.coords, k, l.kind))));
  // Start only once the land and pins are on screen (or after 20 s regardless).
  status('Drawing map…');
  await Promise.race([sleep(20000), new Promise(res => { map.once('idle', res); map.triggerRepaint(); })]);
  if (me !== run) return;
  status('');
  if (!legs.length) return;
  $('play').disabled = $('seek').disabled = false;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { progress = 1; draw(); setPlaying(false); }
  else setPlaying(true);
}

// ---------- controls ----------
$('play').onclick = () => { if (!playing && progress >= 1) progress = 0; setPlaying(!playing); };
$('seek').oninput = e => { progress = e.target.value / 1000; setPlaying(false); draw(); };
$('mode').onchange = () => showTrip(stops);
function showTrip(list) {
  loadTrip(list).catch(e => { console.error(e); status(e.message); });
}

// ---------- uploaded spreadsheets ----------
let uploads = {}; // trip name -> stops; kept in this browser only
const validStops = list => Array.isArray(list) && list.length > 1 &&
  list.every(s => s && typeof s.name === 'string' && Math.abs(s.lat) <= 90 && Math.abs(s.lng) <= 180);
try {
  const saved = JSON.parse(localStorage.getItem('trip-map-uploads')) || {};
  for (const [name, list] of Object.entries(saved)) if (validStops(list)) uploads[name] = list;
} catch {}

// One spreadsheet row: a name and "latitude, longitude", in one cell or in two.
function rowToStop(cells) {
  const text = cells.map(c => String(c ?? '').trim());
  const number = '(-?\\d{1,3}(?:\\.\\d+)?)', pair = new RegExp(`^\\(?${number}\\s*,\\s*${number}\\)?,?$`), single = new RegExp(`^${number},?$`);
  let used = [], lat, lng;
  const whole = text.findIndex(t => pair.test(t));
  if (whole >= 0) { [, lat, lng] = text[whole].match(pair); used = [whole]; }
  else for (let i = text.length - 2; i >= 0; i--) if (single.test(text[i]) && single.test(text[i + 1])) {
    lat = text[i].match(single)[1]; lng = text[i + 1].match(single)[1]; used = [i, i + 1]; break;
  }
  const name = text.find((t, i) => t && !used.includes(i) && !/^https?:/i.test(t)) || '';
  if (!used.length || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { name };
  return { name: name || 'Unnamed stop', lat: +lat, lng: +lng };
}

function parseCSV(text) {
  text = text.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '');
  const sep = first.includes('\t') ? '\t' : first.includes(';') ? ';' : ',';
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  row.push(cell); rows.push(row);
  return rows;
}

async function readSheets(file) {
  if (/\.(csv|tsv|txt)$/i.test(file.name)) return [[file.name.replace(/\.\w+$/, ''), parseCSV(await file.text())]];
  if (!window.XLSX) await loadScript('vendor/xlsx.full.min.js', 'XLSX');
  const book = XLSX.read(await file.arrayBuffer());
  return book.SheetNames.map(n => [n, XLSX.utils.sheet_to_json(book.Sheets[n], { header: 1, raw: true, defval: '' })]);
}

function note(text) { $('upload-note').textContent = text; $('upload-note').hidden = !text; }

async function upload(file) {
  note('Reading ' + file.name + '…');
  let sheets;
  try { sheets = await readSheets(file); } catch (e) {
    console.error(e);
    return note(`${file.name} could not be read. Save it as .xlsx or .csv and try again.`);
  }
  addTrips(sheets, file.name);
}

function addTrips(sheets, source) {
  const found = {}, lines = [];
  for (const [name, rows] of sheets) {
    const filled = rows.filter(r => r.some(c => String(c ?? '').trim()));
    const parsed = filled.map(rowToStop), list = parsed.filter(p => 'lat' in p);
    if (list.length < 2) { if (filled.length) lines.push(`Skipped sheet “${name}”: fewer than two rows with coordinates.`); continue; }
    found[name] = list;
    // A first row without coordinates is just the column headings.
    const missing = parsed.filter((p, i) => i > 0 && !('lat' in p)).map(p => p.name || '(no name)');
    lines.push(`Loaded “${name}”: ${list.length} stops.` + (missing.length
      ? ` Skipped ${missing.length} without coordinates: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}` : ''));
  }
  const names = Object.keys(found);
  if (!names.length) return note(`No stops found in ${source}. Each row needs a name, then latitude, longitude.`);
  uploads = found;
  let kept = true;
  try { localStorage.setItem('trip-map-uploads', JSON.stringify(uploads)); } catch { kept = false; }
  if (!kept) lines.push('This browser would not save the trip, so it will be gone after a reload.');
  note(lines.join('\n'));
  listTrips('u:' + names[0]);
}

function listTrips(selected) {
  const options = (names, prefix) => names.map(n => new Option(n, prefix + n));
  const builtIn = options(Object.keys(window.TRIPS), 'b:'), uploaded = options(Object.keys(uploads), 'u:');
  $('trip').replaceChildren(...builtIn);
  if (uploaded.length) {
    const group = document.createElement('optgroup');
    group.label = 'Uploaded'; group.append(...uploaded); $('trip').append(group);
  }
  $('upload-clear').hidden = !uploaded.length;
  $('trip').value = selected;
  openTrip(selected);
}
function openTrip(value) {
  const name = value.slice(2);
  showTrip(value.startsWith('u:') ? uploads[name] : window.TRIPS[name].trim().split('\n').map(l => rowToStop(l.split('\t'))));
}
$('upload').onclick = () => $('upload-file').click();
$('upload-file').onchange = async e => { const f = e.target.files[0]; if (f) await upload(f); e.target.value = ''; };
$('paste-open').onclick = () => { $('paste').returnValue = ''; $('paste').showModal(); };
$('paste').onclose = () => { if ($('paste').returnValue === 'apply') addTrips([['Pasted rows', parseCSV($('paste-rows').value)]], 'the pasted rows'); };
$('upload-clear').onclick = () => {
  uploads = {};
  try { localStorage.removeItem('trip-map-uploads'); } catch {}
  note('');
  listTrips('b:' + Object.keys(window.TRIPS)[0]);
};

// ---------- full-screen map ----------
function setBare(on) {
  document.body.classList.toggle('bare', on);
  $('show-ui').hidden = !on;
  if (on) map?.getCanvas().focus({ preventScroll: true }); // so Space plays and arrows pan
  else $('hide-ui').focus({ preventScroll: true });
}
$('hide-ui').onclick = () => {
  setBare(true);
  // Also fill the screen where the browser allows it; otherwise fill the page.
  document.documentElement.requestFullscreen?.()?.catch(() => {});
};
$('show-ui').onclick = () => {
  setBare(false);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
};
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('bare')) setBare(false); });
document.addEventListener('keydown', e => {
  if (!document.body.classList.contains('bare')) return;
  if (e.key === 'Escape') $('show-ui').click();
  if (e.key === ' ' && e.target !== $('show-ui') && !$('play').disabled) { e.preventDefault(); $('play').click(); }
});

$('trip').onchange = e => openTrip(e.target.value);
listTrips('b:' + Object.keys(window.TRIPS)[0]);
