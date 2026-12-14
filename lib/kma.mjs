import { STATIONS } from './kma-stations.mjs';
import { fetchWeatherBundle } from './weather.mjs';

const OBS_URL = 'https://www.weather.go.kr/w/obs-climate/land/city-obs.do';
const plain = cell => cell.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();

export function parseObservations(html) {
  const stamp = html.match(/기상실황표<\/strong>\s*(\d{4})\.(\d\d)\.(\d\d)\.(\d\d:\d\d)/);
  const table = html.match(/<table\b[^>]*id="weather_table"[^>]*>([\s\S]*?)<\/table>/)?.[1];
  if (!stamp || !table) return [];
  const observedAt = stamp[1] + '-' + stamp[2] + '-' + stamp[3] + 'T' + stamp[4] + ':00+09:00';
  const headers = Array.from(table.matchAll(/<th\b[^>]*headers="[^"]+"[^>]*>([\s\S]*?)<\/th>/g), m => plain(m[1]));
  // The number of seasonal columns changes. Only use fields with known headings.
  const tempIndex = headers.indexOf('현재기온') + 1;
  const visIndex = headers.indexOf('시정km') + 1;
  const weatherIndex = headers.indexOf('현재일기') + 1;
  if (!tempIndex || !visIndex || !weatherIndex) return [];

  const rows = [];
  for (const row of table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
    const id = Number(row[1].match(/stn=(\d+)/)?.[1]);
    if (!STATIONS[id]) continue;
    const cells = Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), m => plain(m[1]));
    const temp = Number(cells[tempIndex] || NaN);
    if (!cells[0] || !Number.isFinite(temp) || temp < -60 || temp > 60) continue;
    const vis = cells[visIndex] || '';
    const km = Number.parseFloat(vis);
    rows.push({
      id, station: cells[0], observedAt, temp, condition: cells[weatherIndex] || '',
      visibility: km >= 0 && km <= 100 ? Math.round(km * 1000) : null,
      atLeast: vis.includes('이상')
    });
  }
  return rows;
}

export function nearestObservation(rows, lat, lon, now = Date.now()) {
  let nearest = null;
  let limit = 25;
  for (const row of rows) {
    const age = now - Date.parse(row.observedAt);
    if (!(age >= 0 && age <= 75 * 60000) || !STATIONS[row.id]) continue;
    const [a, b] = STATIONS[row.id];
    const distance = 111.195 * Math.hypot(lat - a, (lon - b) * Math.cos((lat + a) * Math.PI / 360));
    if (distance <= limit) {
      limit = distance;
      nearest = { ...row, distanceKm: Math.round(distance * 10) / 10 };
    }
  }
  return nearest;
}

// One national table per warm server, shared across locations. No GPS coordinates sent to KMA.
let cacheUntil = 0;
let observations;
async function getObservations() {
  if (Date.now() >= cacheUntil || !observations) {
    cacheUntil = Date.now() + 5 * 60000;
    observations = fetch(OBS_URL, { signal: AbortSignal.timeout(4000) })
      .then(async res => res.ok ? parseObservations(await res.text()) : [])
      .catch(() => []);
  }
  return observations;
}

export async function fetchCheckedWeather(lat, lon) {
  const [weather, rows] = await Promise.all([fetchWeatherBundle(lat, lon), getObservations()]);
  weather.observation = nearestObservation(rows, lat, lon);
  return weather;
}
