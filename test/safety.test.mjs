import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCyclingReport, evaluateHour, simulateSurfaceTimeline } from '../lib/scoring.mjs';
import { getSeoulCurrentHourKey, isWeatherFresh, describeWmoCode, fetchWeatherBundle } from '../lib/weather.mjs';
import { nearestObservation, parseObservations } from '../lib/kma.mjs';
import { resolveLocationFromParams } from '../lib/locations.mjs';

const now = Date.parse('2026-12-14T05:51:00Z');
const location = resolveLocationFromParams(new URLSearchParams());
const hour = i => getSeoulCurrentHourKey(new Date(now + (i - 48) * 3600000));
function bundle(change = () => ({})) {
  const hourly = Array.from({length: 80}, (_, i) => {
    const row = {
      time: hour(i), temp: 18, apparentTemp: 18, soilTemp: 17, dewPoint: 12,
      humidity: 68, windSpeed: 2, windGusts: 5, visibility: 15000, weatherCode: 0,
      radiation: 175, precipitation: 0, snowfall: 0, snowDepth: 0, rain: 0,
      pm25: 10, pm10: 15, ...change(i - 48)
    };
    return { ...row, weatherLabel: describeWmoCode(row.weatherCode) };
  });
  return { hourly, currentIndex: 48, fetchedAt: new Date(now).toISOString() };
}

const examples = [
  ['뇌우', {weatherCode: 95, rain: 0.2, precipitation: 0.2, windGusts: 6}, 20],
  ['우박', {weatherCode: 96}, 20],
  ['강한 우박', {weatherCode: 99}, 20],
  ['시정 100m', {weatherCode: 45, visibility: 100}, 30],
  ['시정 200m', {visibility: 200}, 48],
  ['안개, 시정 누락', {weatherCode: 48, visibility: null}, 48],
  ['체감 −15°C', {temp: -11, apparentTemp: -15, dewPoint: -16, soilTemp: -10}, 30],
  ['체감 −10°C', {apparentTemp: -10}, 48],
  ['체감 −5°C', {apparentTemp: -5}, 68],
  ['체감 32°C', {apparentTemp: 32}, 68],
  ['체감 35°C', {apparentTemp: 35}, 48],
  ['체감 38°C', {temp: 35, apparentTemp: 38}, 30],
  ['돌풍 13m/s', {windSpeed: 6, windGusts: 13}, 50],
  ['돌풍 14m/s', {windGusts: 14}, 35],
  ['어는 비', {weatherCode: 66, precipitation: 0.3, temp: 0}, 25],
  ['강수 2mm/h', {precipitation: 2, rain: 2}, 30]
];
for (const [name, values, limit] of examples) {
  test(name + ' · P8+ 위험 상한 적용', () => {
    const w = bundle(i => i === 0 ? values : {});
    const r = buildCyclingReport(w, location);
    assert.equal(r.current.activeCap.cap, limit);
    assert.ok(r.current.score <= limit);
    assert.notEqual(r.current.verdict.level, 'go');
    assert.equal(r.upcomingHours[0].score, r.current.score);
    assert.notEqual(r.bestWindow?.time, r.current.time);
  });
}

test('서리 3시간 · 결빙 주의 44점에서 출격 추천 차단', () => {
  const w = bundle(i => ({
    temp: 1, apparentTemp: 0.5, soilTemp: 0.1, radiation: 0, windSpeed: 1, windGusts: 2,
    humidity: i >= -2 && i <= 0 ? 93 : 65, dewPoint: i >= -2 && i <= 0 ? 0 : -5
  }));
  const r = buildCyclingReport(w, location);
  assert.equal(r.current.blackIceRisk, 44);
  assert.equal(r.current.score, 48);
  assert.equal(r.current.verdict.level, 'avoid');
  const timeline = simulateSurfaceTimeline(w.hourly);
  for (let risk = 40; risk <= 100; risk++) {
    timeline[48].blackIceRisk = risk;
    assert.ok(evaluateHour(timeline, 48).score <= (risk >= 70 ? 25 : 48));
  }
});

test('2시간 내 뇌우 및 1시간 내 강수 · 지금 출발하는 경우에도 반영', () => {
  const thunder = buildCyclingReport(bundle(i => i === 2 ? { weatherCode: 95 } : {}), location);
  assert.equal(thunder.current.score, 30);
  assert.equal(thunder.upcomingHours[2].score, 20);
  const rain = buildCyclingReport(bundle(i => i === 1 ? {precipitation: 3} : {}), location);
  assert.ok(rain.current.score <= 48);
});

test('현재와 표 첫 행의 뉴스 보정 일치 · 추천과 결빙 정점은 표 안에서만 선택', () => {
  const news = { articles: Array.from({length: 2}, () => ({timestamp: Date.now(), tags: ['기상특보']})) };
  const w = bundle(i => i < 24 ? {windSpeed: 4} : {weatherCode: i === 25 ? 66 : 0});
  const r = buildCyclingReport(w, location, news);
  assert.equal(r.upcomingHours.length, 24);
  assert.equal(r.current.score, r.upcomingHours[0].score);
  assert.equal(r.current.weatherScore - r.current.score, 5);
  assert.ok(r.upcomingHours.includes(r.bestWindow));
  assert.ok(r.upcomingHours.includes(r.peakBlackIce));
  assert.equal(r.peakBlackIce.blackIceRisk, 0);
  assert.equal(r.upcomingHours.at(-1).time, hour(71));
  assert.equal(buildCyclingReport(bundle(() => ({visibility: 100})), location).bestWindow, null);
});

test('48시간 강수 누적에는 49번째 표본을 넣지 않음', () => {
  const r = buildCyclingReport(bundle(i => i === -48 ? {precipitation: 2} : {}), location);
  assert.equal(r.current.precip48h, 0);
});

test('조회 직후 재사용, 정각 또는 15분 경과와 잘못된 시각에서 만료', () => {
  const w = bundle();
  assert.equal(location.id, 'dasan');
  assert.equal(isWeatherFresh(w, now), true);
  assert.equal(isWeatherFresh(w, now + 9 * 60000), false);
  assert.equal(isWeatherFresh(w, now + 86400000), false);
  assert.equal(isWeatherFresh({...w, fetchedAt: 'invalid'}, now), false);
  assert.equal(isWeatherFresh({...w, fetchedAt: new Date(now - 900000).toISOString()}, now), false);
  assert.equal(isWeatherFresh({...w, fetchedAt: new Date(now + 900000).toISOString()}, now), false);
  assert.equal(isWeatherFresh(null, now), false);
});

test('현재 예보가 없으면 과거 또는 중간 시간으로 임의 대체하지 않음', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({hourly:{time:[]}}));
  await assert.rejects(fetchWeatherBundle(37.6, 127.1), /현재 시각/);
});

test('관측소 거리·자료 나이·누락·미래 시각 필터', () => {
  const html = '<strong>기상실황표</strong>2026.12.14.14:00<table id="weather_table">' +
    '<tr><th headers="headers-weather">현재일기&nbsp;</th><th headers="headers-weather">시정<br/>km</th>' +
    '<th headers="headers-temp">현재<br/>기온</th></tr>' +
    '<tr><td><a href="?stn=108">서울</a></td><td>맑음</td><td>20 이상</td><td>3.2</td></tr>' +
    '<tr><td><a href="?stn=119">수원</a></td><td></td><td></td><td>&nbsp;</td></tr></table>';
  const rows = parseObservations(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].visibility, 20000);
  assert.equal(rows[0].atLeast, true);
  assert.equal(rows[0].temp, 3.2);
  assert.equal(nearestObservation(rows, 37.6249, 127.151, now).distanceKm, 17.4);
  assert.equal(nearestObservation(rows, 35, 126, now), null);
  assert.equal(nearestObservation(rows, 37.6249, 127.151, now + 25*60000), null);
  assert.equal(nearestObservation(rows, 37.6249, 127.151, now - 60*60000), null);
  assert.deepEqual(parseObservations('<html></html>'), []);
});

test('인근 관측은 현재 점수만 보수적으로 제한하고 낡은 관측은 제외', () => {
  const w = bundle();
  const obs = {station:'서울', observedAt:new Date().toISOString(), temp:18, distanceKm:17.4, condition:'뇌전', visibility:5000};
  const run = fields => buildCyclingReport({...w, observation:{...obs, ...fields}}, location);
  assert.equal(run({}).current.score, 20);
  assert.equal(run({}).upcomingHours[1].score, 100);
  assert.equal(run({condition:'안개',visibility:100}).current.score, 30);
  assert.equal(run({condition:'맑음',temp:13}).current.score, 68);
  assert.equal(run({distanceKm:26}).current.score, 100);
  assert.equal(run({observedAt:new Date(Date.now() - 76*60000).toISOString()}).current.score, 100);
});

test('뉴스 수집 실패와 특이 보도 없음 구분', async t => {
  const { fetchLocalWeatherNews } = await import('../lib/news.mjs');
  t.mock.method(globalThis, 'fetch', async () => new Response('Unavailable', {status: 503}));
  const news = await fetchLocalWeatherNews(location);
  assert.equal(news.available, false);
  assert.match(news.summaryText, /수집 실패/);
  assert.equal(buildCyclingReport(bundle(), location, news).current.newsAdjustment.penalty, 0);
});

test('P8+ 한 대만 반환하고 현재와 시간별 예보에 동일한 노면 감점 적용', () => {
  const weather = bundle(i => i === 0 ? { precipitation: 1, rain: 1 } : {});
  const report = buildCyclingReport(weather, location);
  assert.deepEqual(report.bikeProfiles.map(b => b.id), ['p8plus']);
  assert.deepEqual(report.current.profile, report.bikeProfiles[0]);
  const timeline = simulateSurfaceTimeline(weather.hourly);
  for (let i = 0; i < report.upcomingHours.length; i++) {
    const ev = evaluateHour(timeline, weather.currentIndex + i);
    assert.equal(ev.profile.id, 'p8plus');
    assert.equal(report.upcomingHours[i].score, ev.score);
  }
  const current = timeline[weather.currentIndex];
  current.wetnessRisk = 0;
  current.blackIceRisk = 30;
  assert.equal(evaluateHour(timeline, weather.currentIndex).factors[0].score, 70);
});
