// Real-world sounding loader. Everything runs in the visitor's browser.
//   SondeHub : 1 s data received by radio amateurs, last 7 days only (CORS ok)
//   DWD      : 1 s data for German stations since 1990, through the Cloudflare proxy (no CORS)
//   IGRA     : worldwide archive back to 1905, ~50-90 levels per sounding (CORS ok)
// Output rows match the old meteociel scraper: [{alt, p, t, td, vel (km/h), angle}], top level first.

const IGRA = 'https://www.ncei.noaa.gov/data/integrated-global-radiosonde-archive/';
const SONDEHUB = 'https://api.v2.sondehub.org/';
const DWD = 'https://opendata.dwd.de/climate_environment/CDC/observations_germany/radiosondes/high_resolution/';
const PROXY = 'https://my-cors-proxy.nielsdaemen747.workers.dev/?url=';

const MIN_TOP = 15000; // m, highest possible sim top
const MAX_GAP = 300;   // m, accepted distance between station and lowest measurement

// ---------- helpers ----------

async function fetchOk(url, signal)
{
  const res = await fetch(url, {signal});
  if (!res.ok)
    throw new Error(res.status + ' ' + url);
  return res;
}

async function fetchCached(url, signal)
{
  if (!window.caches)
    return fetchOk(url, signal); // Cache API only exists on https and localhost
  const cache = await caches.open('igra');
  let res = await cache.match(url);
  if (!res) {
    res = await fetchOk(url, signal);
    await cache.put(url, res.clone());
  }
  return res;
}

const p2 = n => String(n).padStart(2, '0');
const hourKey = d => `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}`;
const nearbyHours = date => [0, -1, 1, -2, 2, -3, 3].map(dh => new Date(date.getTime() + dh * 3600e3)); // closest first

// Unzip the single file inside an in-memory IGRA .zip
async function unzipText(buf)
{
  const v = new DataView(buf);
  let e = buf.byteLength - 22;
  while (v.getUint32(e, true) !== 0x06054b50)
    e--; // end of central directory
  const cd = v.getUint32(e + 16, true);
  const size = v.getUint32(cd + 20, true), lho = v.getUint32(cd + 42, true);
  const start = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
  const stream = new Blob([ new Uint8Array(buf, start, size) ]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

// Stream one entry out of a zip that is still downloading, as text. Cancelling it stops the download.
async function streamZipEntry(response, namePrefix)
{
  const reader = response.body.getReader();
  let buf = new Uint8Array(0);
  const need = async n => {
    while (buf.length < n) {
      const {value, done} = await reader.read();
      if (done)
        throw new Error('Unexpected end of zip');
      const b = new Uint8Array(buf.length + value.length);
      b.set(buf);
      b.set(value, buf.length);
      buf = b;
    }
  };

  let remaining;
  for (;;) { // walk the local file headers
    await need(30);
    const v = new DataView(buf.buffer, buf.byteOffset);
    if (v.getUint32(0, true) !== 0x04034b50)
      throw new Error('File not found in zip');
    const size = v.getUint32(18, true), nameLen = v.getUint16(26, true), extraLen = v.getUint16(28, true);
    await need(30 + nameLen + extraLen);
    const name = new TextDecoder().decode(buf.subarray(30, 30 + nameLen));
    buf = buf.subarray(30 + nameLen + extraLen);
    if (name.startsWith(namePrefix)) {
      remaining = size;
      break;
    }
    await need(size);
    buf = buf.subarray(size);
  }

  const first = buf.subarray(0, remaining);
  remaining -= first.length;
  const compressed = new ReadableStream({
    start(c) { c.enqueue(first); },
    async pull(c) {
      if (remaining <= 0)
        return c.close();
      const {value, done} = await reader.read();
      if (done)
        return c.close();
      const part = value.subarray(0, remaining);
      remaining -= part.length;
      c.enqueue(part);
    },
    cancel() { reader.cancel(); },
  });
  return compressed.pipeThrough(new DecompressionStream('deflate-raw')).pipeThrough(new TextDecoderStream());
}

// Linear interpolation in ln(p) over missing (NaN) values of one field, holding the ends constant
function fillGaps(rows, k)
{
  const ok = rows.map((r, i) => i).filter(i => !isNaN(rows[i][k]));
  if (!ok.length)
    return;
  rows.forEach((r, i) => {
    if (!isNaN(r[k]))
      return;
    const a = ok.findLast(j => j < i), b = ok.find(j => j > i);
    if (a === undefined)
      r[k] = rows[b][k];
    else if (b === undefined)
      r[k] = rows[a][k];
    else {
      const f = Math.log(rows[a].p / r.p) / Math.log(rows[a].p / rows[b].p);
      r[k] = rows[a][k] + f * (rows[b][k] - rows[a][k]);
    }
  });
}

// rows: [{z (m), p (hPa), t, td (°C), spd (m/s), dir (deg)}] in measurement order, bottom first
function toSimRows(rows, minStep = 10)
{
  rows = rows.filter(r => !isNaN(r.z) && !isNaN(r.p) && !isNaN(r.t));
  if (rows.length < 10)
    return null;

  const top = rows.reduce((m, r, i) => r.z > rows[m].z ? i : m, 0);
  rows = rows.slice(0, top + 1); // ascent only

  const kept = [ rows[0] ];      // keep heights strictly increasing, thin 1 s data to minStep
  for (const r of rows.slice(1))
    if (r.z > kept.at(-1).z && r.z >= kept.at(-1).z + minStep)
      kept.push(r);

  kept.forEach(r => r.dpd = r.t - r.td); // fill gaps in the dewpoint depression, so td never exceeds t
  ['dpd', 'spd', 'dir'].forEach(k => fillGaps(kept, k));

  return kept.reverse().map(r => ({alt : r.z, p : r.p, t : r.t, td : r.t - r.dpd, vel : r.spd * 3.6, angle : r.dir}));
}

// ---------- station list ----------

let stationList; // WMO number -> {wmo, id, name, country, lat, lon, elev, active}

async function loadStationList(signal)
{
  if (stationList)
    return stationList;
  const [stations, countries] = await Promise.all([ 'igra2-station-list.txt', 'igra2-country-list.txt' ].map(f => fetchCached(IGRA + 'doc/' + f, signal).then(r => r.text())));

  const countryName = {};
  for (const l of countries.split('\n'))
    if (l.trim())
      countryName[l.slice(0, 2)] = l.slice(3).trim();

  const year = new Date().getUTCFullYear();
  const list = {};
  for (const l of stations.split('\n')) {
    if (l[2] !== 'M')
      continue; // only stations with a WMO number
    const wmo = +l.slice(6, 11);
    list[wmo] = {
      wmo,
      id : l.slice(0, 11),
      lat : +l.slice(12, 20),
      lon : +l.slice(21, 30),
      elev : +l.slice(31, 37),
      name : l.slice(41, 71).trim().replace(/\s*\(\d+-\d+\)$/, '').toLowerCase().replace(/(^|[\s/(-])\S/g, c => c.toUpperCase()),
      country : countryName[l.slice(0, 2)] || l.slice(0, 2),
      active : +l.slice(77, 81) >= year - 1,
    };
  }
  return stationList = list; // only keep it once it fully loaded
}

// ---------- IGRA ----------

async function loadIgra(st, date, signal, onProgress)
{
  const thisYear = date.getUTCFullYear() === new Date().getUTCFullYear();
  const file = thisYear ? `access/data-y2d/${st.id}-data-beg${date.getUTCFullYear()}.txt.zip` : `access/data-por/${st.id}-data.txt.zip`;
  onProgress(thisYear ? 'Downloading IGRA sounding...' : 'Downloading IGRA station archive (once, ~40 MB)...');
  const txt = await unzipText(await (await fetchCached(IGRA + file, signal)).arrayBuffer());

  let lines;
  for (const d of nearbyHours(date)) {
    const i = txt.indexOf(`#${st.id} ${d.getUTCFullYear()} ${p2(d.getUTCMonth() + 1)} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}`);
    if (i >= 0) {
      lines = txt.slice(i, txt.indexOf('\n#', i + 1)).split('\n').slice(1);
      break;
    }
  }
  if (!lines)
    return null;

  const num = (l, a, b, scale = 1) => {
    const x = +l.slice(a, b);
    return x <= -8888 ? NaN : x * scale;
  };
  const rows = lines
                 .map(l => ({
                        p : num(l, 9, 15, 0.01), // Pa -> hPa
                        z : num(l, 16, 21),
                        t : num(l, 22, 27, 0.1),
                        dpd : num(l, 34, 39, 0.1),
                        dir : num(l, 40, 45),
                        spd : num(l, 46, 51, 0.1),
                        surface : l[1] === '1',
                      }))
                 .filter(r => !isNaN(r.p))
                 .sort((a, b) => b.p - a.p);
  if (!rows.length)
    return null;

  if (rows[0].surface && isNaN(rows[0].z))
    rows[0].z = st.elev;
  fillGaps(rows, 't');
  for (let i = 1; i < rows.length; i++) { // heights of significant levels: hypsometric equation
    if (!isNaN(rows[i].z))
      continue;
    const tMean = (rows[i].t + rows[i - 1].t) / 2 + 273.15;
    rows[i].z = rows[i - 1].z + 287.05 * tMean / 9.80665 * Math.log(rows[i - 1].p / rows[i].p);
  }
  rows.forEach(r => r.td = r.t - r.dpd);
  return toSimRows(rows, 0);
}

// ---------- SondeHub (last 7 days) ----------

async function loadSondeHub(st, date, signal, onProgress)
{
  if (Date.now() - date.getTime() > 7 * 86400e3 || date.getTime() > Date.now())
    return null;

  onProgress('Searching SondeHub...');
  const flights = await (await fetchOk(`${SONDEHUB}sondes/site/${String(st.wmo).padStart(5, '0')}?last=604800`, signal)).json();

  // The listing holds each sonde's latest frame: landing is ~1.5 h after the nominal sounding time
  const best =
    Object.entries(flights).map(([ serial, f ]) => ({serial, dt : Math.abs(Date.parse(f.datetime) - 1.5 * 3600e3 - date.getTime())})).filter(f => f.dt < 3 * 3600e3).sort((a, b) => a.dt - b.dt)[0];
  if (!best)
    return null;

  onProgress('Downloading SondeHub flight ' + best.serial + '...');
  const frames = (await (await fetchOk(SONDEHUB + 'sonde/' + best.serial, signal)).json()).filter(f => f.temp !== undefined && f.humidity > 0).sort((a, b) => a.datetime.localeCompare(b.datetime));

  const rows = [];
  for (const f of frames) {
    const g = Math.log(f.humidity / 100) + 17.62 * f.temp / (243.12 + f.temp); // Magnus formula
    let p = f.pressure;
    if (!(p > 0)) {                                                            // no pressure sensor: integrate from the previous frame
      const prev = rows.at(-1);
      p = prev ? prev.p * Math.exp(-9.80665 * (f.alt - prev.z) / (287.05 * (prev.t + 273.15))) : 1013.25 * Math.pow(1 - 2.25577e-5 * f.alt, 5.25588);
    }
    rows.push({z : f.alt, p, t : f.temp, td : 243.12 * g / (17.62 - g), spd : f.vel_h, dir : (f.heading + 180) % 360}); // heading is where it moves to
  }
  return toSimRows(rows);
}

// ---------- DWD (German stations, 1990 - last month) ----------

const proxied = url => PROXY + encodeURIComponent(url);

async function loadDwd(st, date, signal, onProgress)
{
  if (st.country !== 'Germany')
    return null;
  const year = date.getUTCFullYear();
  const folder = year === new Date().getUTCFullYear() ? 'recent/' : `historical/${year}/`;
  const ymd = +hourKey(date).slice(0, 8);

  // DWD uses its own station numbers: match on position (current list first, then the year's list for closed stations)
  let dwd;
  for (const f of new Set([ 'recent/', folder ])) {
    try {
      const desc = await (await fetchCached(proxied(DWD + f + 'sec_aero_Beschreibung_Stationen.txt'), signal)).text();
      dwd = desc.split('\n').map(l => l.trim().split(/\s+/)).find(c => /^\d{5}$/.test(c[0]) && Math.abs(c[4] - st.lat) < 0.2 && Math.abs(c[5] - st.lon) < 0.2);
    } catch (e) {
      if (signal?.aborted)
        throw e;
    }
    if (dwd)
      break;
  }
  if (!dwd || (folder === 'recent/' && ymd > +dwd[2]))
    return null; // recent file is updated monthly

  let file = `recent/sekundenwerte_aero_${dwd[0]}_akt.zip`;
  if (folder !== 'recent/') {
    const listing = await (await fetchCached(proxied(DWD + folder), signal)).text();
    const name = [...listing.matchAll(new RegExp(`sekundenwerte_aero_${dwd[0]}_(\\d{8})_(\\d{8})_hist\\.zip`, 'g')) ].find(m => m[1] <= ymd && ymd <= m[2]);
    if (!name)
      return null;
    file = folder + name[0];
  }

  onProgress('Downloading DWD 1 s data...');
  const text = await streamZipEntry(await fetchOk(proxied(DWD + file), signal), 'produkt');
  const reader = text.getReader();

  // The file is sorted by time: collect the candidate launches and stop once past them
  const wanted = new Map(nearbyHours(date).map(d => [hourKey(d), []]));
  const lastKey = [...wanted.keys() ].sort().at(-1);
  let carry = '', lastReport = 0, header;
  try {
    scan: for (;;)
    {
      const {value, done} = await reader.read();
      if (done)
        break;
      const lines = (carry + value).split('\n');
      carry = lines.pop();
      header ??= lines[0].trim().split(';'); // column order differs between files
      for (const l of lines) {
        const key = l.substr(l.indexOf(';') + 1, 10);
        if (wanted.has(key))
          wanted.get(key).push(l);
        else if (key > lastKey && /^\d{10}$/.test(key))
          break scan;
      }
      if (performance.now() - lastReport > 500) {
        lastReport = performance.now();
        const k = lines.at(-1)?.substr(lines.at(-1).indexOf(';') + 1, 8);
        onProgress(`Searching DWD data, at ${k?.slice(0, 4)}-${k?.slice(4, 6)}-${k?.slice(6, 8)}...`);
      }
    }
  } finally {
    reader.cancel().catch(() => {}); // stops the download
  }

  const lines = [...wanted.values() ].find(ls => ls.length > 100); // closest launch first
  if (!lines)
    return null;
  const col = Object.fromEntries([ 'GPM', 'P', 'TT', 'TD', 'FF', 'DD' ].map(k => [k, header.indexOf('AE_' + k)]));
  return toSimRows(lines.map(l => {
    const f = l.split(';').map(s => +s === -999 ? NaN : +s);
    return {z : f[col.GPM], p : f[col.P], t : f[col.TT], td : f[col.TD], spd : f[col.FF], dir : f[col.DD]};
  }));
}

// ---------- pick the best source ----------

async function loadSoundingAuto(wmo, date, onProgress = () => {}, signal, highRes = false)
{
  const st = (await loadStationList(signal))[wmo];
  if (!st)
    throw new Error('Station ' + wmo + ' is not in IGRA');

  let partial;
  const sources = [ [ 'SondeHub', loadSondeHub ], [ 'DWD', loadDwd ], [ 'IGRA', loadIgra ] ];
  for (const [source, load] of sources.filter(([ s ]) => highRes || s !== 'DWD')) {
    let rows;
    try {
      rows = await load(st, date, signal, onProgress);
    } catch (e) {
      if (signal?.aborted)
        throw e;
      console.warn(source, e);
    }
    if (!rows)
      continue;
    const bottom = rows.at(-1).alt, top = rows[0].alt;
    if (bottom - st.elev <= MAX_GAP && top >= MIN_TOP)
      return {rows, source};
    partial ??= {rows, source : `${source}, incomplete: ${Math.round(bottom)} - ${Math.round(top)} m`};
  }
  if (partial)
    return partial;
  throw new Error('No sounding for this station and time');
}

// ---------- preview ----------

// Simple skew-T of the rows (T red, Td blue)
function drawSoundingPreview(canvas, rows)
{
  const c = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
  const pBot = 1050, pTop = 100, tMin = -35, tMax = 45;
  const y = p => H * (1 - Math.log(pBot / p) / Math.log(pBot / pTop));   // log-p, 1050 hPa at the bottom
  const x = (t, p) => W * (t - tMin) / (tMax - tMin) + 0.8 * (H - y(p)); // isotherms lean right with height
  const line = (pts, color, width = 1) => {
    c.strokeStyle = color;
    c.lineWidth = width;
    c.beginPath();
    pts.forEach(([ px, py ], i) => i ? c.lineTo(px, py) : c.moveTo(px, py));
    c.stroke();
  };

  c.fillStyle = 'white';
  c.fillRect(0, 0, W, H);
  c.fillStyle = 'black';
  c.font = '11px sans-serif';
  for (const p of [1000, 850, 700, 500, 300, 200, 100]) {
    line([ [ 0, y(p) ], [ W, y(p) ] ], '#ccc');
    c.fillText(p, 2, y(p) - 2);
  }
  for (let t = -120; t <= 40; t += 10) {
    line([ [ x(t, pBot), y(pBot) ], [ x(t, pTop), y(pTop) ] ], t ? '#ddd' : '#999');
    if (t > tMin && t < tMax)
      c.fillText(t + '°C', x(t, pBot) - 8, H - 1);
  }

  const prof = rows.filter(r => r.p >= pTop);
  line(prof.map(r => [x(r.td, r.p), y(r.p)]), 'blue', 2);
  line(prof.map(r => [x(r.t, r.p), y(r.p)]), 'red', 2);

  // Freezing level and 500 hPa height, interpolated between the levels around them (searching from the ground up)
  const crossing = (k, value) => {
    const up = [...rows ].reverse();
    for (let i = 1; i < up.length; i++) {
      const a = up[i - 1], b = up[i];
      if ((a[k] - value) * (b[k] - value) > 0 || a[k] === b[k])
        continue;
      const f = (value - a[k]) / (b[k] - a[k]);
      return {z : a.alt + f * (b.alt - a.alt), p : a.p * Math.pow(b.p / a.p, f)};
    }
  };
  c.font = 'bold 12px sans-serif';
  const p500 = crossing('p', 500);
  if (p500)
    c.fillText(`${Math.round(p500.z)} m`, 28, y(500) - 2);
  const frz = rows.at(-1).t > 0 ? crossing('t', 0) : null; // none if it's already freezing at the ground
  if (frz) {
    c.setLineDash([ 6, 4 ]);
    line([ [ 0, y(frz.p) ], [ W, y(frz.p) ] ], '#08a', 1.5);
    c.setLineDash([]);
    c.fillStyle = '#08a';
    c.fillText(`0°C: ${Math.round(frz.z)} m`, W - 95, y(frz.p) - 4);
  }
}
