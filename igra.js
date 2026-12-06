// IGRA v2 sounding loader (NOAA NCEI). Runs fully in the browser: NCEI sends CORS headers, no proxy needed.
// Returns rows in the same format the old meteociel scraper did: [{alt, p, t, td, vel (km/h), angle}], top level first.

const IGRA = 'https://www.ncei.noaa.gov/data/integrated-global-radiosonde-archive/';

async function fetchCached(url)
{
  const get = async () => {
    const res = await fetch(url);
    if (!res.ok)
      throw new Error(res.status + ' ' + url);
    return res;
  };
  if (!window.caches)
    return get(); // Cache API only exists on https and localhost

  const cache = await caches.open('igra');
  let res = await cache.match(url);
  if (!res) {
    res = await get();
    await cache.put(url, res.clone());
  }
  return res;
}

// Unzip the single file inside an IGRA .zip using the browser's built-in deflate decoder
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

let igraStations; // WMO number -> {id, elev}

async function igraStation(wmo)
{
  if (!igraStations) {
    const list = {};
    const txt = await (await fetchCached(IGRA + 'doc/igra2-station-list.txt')).text();
    for (const l of txt.split('\n')) {
      if (l[2] === 'M')
        list[+l.slice(6, 11)] = {id : l.slice(0, 11), elev : +l.slice(31, 37)};
    }
    igraStations = list; // only keep it once it fully loaded
  }
  return igraStations[wmo];
}
// Find the sounding block closest to the requested time (within 3 hours, e.g. 00Z is often logged as 23Z the day before)
function findBlock(txt, id, date)
{
  const p2 = n => String(n).padStart(2, '0');
  for (const dh of [0, -1, 1, -2, 2, -3, 3]) {
    const d = new Date(date.getTime() + dh * 3600e3);
    const i = txt.indexOf(`#${id} ${d.getUTCFullYear()} ${p2(d.getUTCMonth() + 1)} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}`);
    if (i >= 0)
      return txt.slice(i, txt.indexOf('\n#', i + 1)).split('\n').slice(1);
  }
  return null;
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

function parseLevels(lines, elev)
{
  const num = (l, a, b, scale = 1) => {
    const x = +l.slice(a, b);
    return x <= -8888 ? NaN : x * scale;
  };
  let rows = lines
               .map(l => ({
                      p : num(l, 9, 15, 0.01),   // Pa -> hPa
                      z : num(l, 16, 21),        // geopotential height (m)
                      t : num(l, 22, 27, 0.1),   // °C
                      dpd : num(l, 34, 39, 0.1), // dewpoint depression
                      dir : num(l, 40, 45),
                      spd : num(l, 46, 51, 0.1), // m/s
                      surface : l[1] === '1',
                    }))
               .filter(r => !isNaN(r.p))
               .sort((a, b) => b.p - a.p); // bottom first

  if (rows[0].surface && isNaN(rows[0].z))
    rows[0].z = elev;
  ['t', 'dpd', 'dir', 'spd'].forEach(k => fillGaps(rows, k)); // note: wind direction is interpolated naively

  // Heights for levels without one: hypsometric equation from the level below
  for (let i = 1; i < rows.length; i++) {
    if (!isNaN(rows[i].z))
      continue;
    const tMean = (rows[i].t + rows[i - 1].t) / 2 + 273.15;
    rows[i].z = rows[i - 1].z + 287.05 * tMean / 9.80665 * Math.log(rows[i - 1].p / rows[i].p);
  }

  return rows.filter(r => !isNaN(r.z)).reverse().map(r => ({
                                                       alt : r.z,
                                                       p : r.p,
                                                       t : r.t,
                                                       td : r.t - r.dpd,
                                                       vel : r.spd * 3.6, // km/h, like meteociel
                                                       angle : r.dir,
                                                     }));
}

// Simple skew-T preview of the rows returned by loadIgraSounding (T red, Td blue)
function drawSoundingPreview(canvas, rows)
{
  const c = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
  const pBot = 1050, pTop = 100, tMin = -40, tMax = 40;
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
  for (let t = -120; t <= 40; t += 10)
    line([ [ x(t, pBot), y(pBot) ], [ x(t, pTop), y(pTop) ] ], t ? '#ddd' : '#999');

  const prof = rows.filter(r => r.p >= pTop);
  line(prof.map(r => [x(r.td, r.p), y(r.p)]), 'blue', 2);
  line(prof.map(r => [x(r.t, r.p), y(r.p)]), 'red', 2);
}

// wmo: WMO station number (e.g. 6260 for De Bilt), date: JS Date in UTC
async function loadIgraSounding(wmo, date, onProgress = () => {})
{
  const st = await igraStation(wmo);
  if (!st)
    throw new Error('Station ' + wmo + ' is not in IGRA');

  // Current year: small year-to-date file (~0.5 MB). Older: full record (~40 MB, cached after the first download).
  const thisYear = date.getUTCFullYear() === new Date().getUTCFullYear();
  const file = thisYear ? `access/data-y2d/${st.id}-data-beg${date.getUTCFullYear()}.txt.zip` : `access/data-por/${st.id}-data.txt.zip`;

  onProgress(thisYear ? 'Downloading sounding...' : 'Downloading station archive (once, ~40 MB)...');
  const txt = await unzipText(await (await fetchCached(IGRA + file)).arrayBuffer());

  const lines = findBlock(txt, st.id, date);
  if (!lines)
    throw new Error('No sounding for this station and time');
  return parseLevels(lines, st.elev);
}
