// lib/weekly.js
// -----------------------------------------------------------------------------
// 주간 요약 (MP회의 준비용). api/briefing.js?weekly=1[&week=YYYY-MM-DD] 에서 부릅니다.
//
// 한 주(월~일)를 골라 다음을 한 번에 돌려줍니다:
//   1. 지수 주간 수익률 — Yahoo Finance 일봉(키 불필요). 기준 = 직전 주 마지막 종가.
//      아직 장이 안 끝난 오늘 봉은 빼서, 아침에 보면 항상 전날 장까지 반영됩니다.
//   2. 코스피 업종 주간 등락 TOP5·BOTTOM5 — KRX 업종지수(그 주 마지막 거래일 vs 직전 주 마지막 거래일)
//   3. 일별 기록 — 날짜별 아카이브(archive:day:*)에 남은 그날 아침 시황 요약·주요 뉴스
//   4. 앞으로의 일정 — 이번 주를 볼 때만, 크론이 저장해둔 매크로·실적 캘린더
//
// KRX·Upstash 키가 없는 미리보기 배포에서는 2·3번을 lib/previewFixture.js 예시로 채우고 sample 표시를 붙입니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");
const { fetchSectorDay, pctChange } = require("./krxSectors");
const { readIndex, readDay, redisGetJson } = require("./archive");
const { isPreviewEnv, sampleSectorHistory, SAMPLE_ARCHIVE_DAYS } = require("./previewFixture");

const INDEX_SYMBOLS = [
  { key: "kospi", label: "KOSPI", symbol: "^KS11", group: "KR" },
  { key: "kosdaq", label: "KOSDAQ", symbol: "^KQ11", group: "KR" },
  { key: "usdkrw", label: "USD/KRW", symbol: "KRW=X", group: "FX" },
  { key: "sp500", label: "S&P 500", symbol: "^GSPC", group: "US" },
  { key: "nasdaq", label: "NASDAQ", symbol: "^IXIC", group: "US" },
  { key: "dow", label: "DOW", symbol: "^DJI", group: "US" },
  { key: "sox", label: "필라델피아 반도체", symbol: "^SOX", group: "US" },
];
const WEEKDAY_KO = ["일", "월", "화", "수", "목", "금", "토"];

const round2 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const ymdInTz = (ms, tz) => new Date(ms).toLocaleDateString("en-CA", { timeZone: tz });
const compact = (iso) => iso.replace(/-/g, "");

function isoToUtcDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function addDays(iso, n) {
  const d = isoToUtcDate(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function mondayOf(iso) {
  const day = isoToUtcDate(iso).getUTCDay(); // 0=일
  return addDays(iso, day === 0 ? -6 : 1 - day);
}
const weekdayKo = (iso) => WEEKDAY_KO[isoToUtcDate(iso).getUTCDay()];

// Yahoo 일봉 → [{ date, close }] (오래된 순). 진행 중인 오늘 봉은 뺍니다.
async function fetchDailyBars(symbol, now = Date.now()) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3mo`;
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
  }, 8000);
  if (!res.ok) throw new Error(`Yahoo Finance 응답 실패 (${symbol}, ${res.status})`);
  const result = (await res.json())?.chart?.result?.[0];
  if (!result?.timestamp) throw new Error(`Yahoo Finance 데이터 없음: ${symbol}`);
  const tz = result.meta?.exchangeTimezoneName || "America/New_York";
  const closes = result.indicators?.quote?.[0]?.close || [];
  const today = ymdInTz(now, tz);
  const sessionEnd = (result.meta?.currentTradingPeriod?.regular?.end || 0) * 1000;
  const bars = [];
  result.timestamp.forEach((t, i) => {
    const close = closes[i];
    if (!Number.isFinite(close)) return;
    const date = ymdInTz(t * 1000, tz);
    if (date === today && now < sessionEnd) return; // 장 마감 전 오늘 봉
    if (bars.length && bars[bars.length - 1].date === date) bars[bars.length - 1].close = close;
    else bars.push({ date, close });
  });
  // Yahoo 일봉 배열은 한국 지수(^KS11·^KQ11)의 마지막 거래일 봉이 다음 날 아침까지 비어 있거나
  // 아예 빠지는 경우가 있습니다(메인 화면이 쓰는 meta.regularMarketPrice에는 이미 종가가 있음).
  // 그러면 주간 요약에서 그날이 "국내 휴장"으로 보이므로, 마감된 날의 시세가 봉보다 새로우면 그 값으로 채웁니다.
  const quoteMs = (result.meta?.regularMarketTime || 0) * 1000;
  const quotePrice = result.meta?.regularMarketPrice;
  if (quoteMs && Number.isFinite(quotePrice)) {
    const qDate = ymdInTz(quoteMs, tz);
    const closed = !(qDate === today && now < sessionEnd);
    const lastDate = bars.length ? bars[bars.length - 1].date : "";
    if (closed && qDate > lastDate) bars.push({ date: qDate, close: quotePrice });
  }
  return bars;
}

function weekStats(bars, start, end) {
  const inWeek = bars.filter((b) => b.date >= start && b.date <= end);
  const before = bars.filter((b) => b.date < start);
  const base = before[before.length - 1] || null;
  if (!inWeek.length) return { base, inWeek, weekPct: null, last: null, daily: [] };
  const last = inWeek[inWeek.length - 1];
  const daily = inWeek.map((b) => {
    const prev = bars[bars.indexOf(b) - 1];
    return { date: b.date, close: round2(b.close), pct: round2(pctChange(b.close, prev?.close)) };
  });
  return { base, inWeek, last, weekPct: round2(pctChange(last.close, base?.close)), daily };
}

// KRX 업종 주간 등락. 마지막 거래일 표가 아직 미발표면 그 주 안에서 하루씩 앞당깁니다.
async function weeklySectors({ krDatesInWeek, baseKrDate, authKey }) {
  let sample = false;
  let getDay;
  if (authKey) {
    getDay = (b) => fetchSectorDay("KOSPI", b, authKey).catch(() => null);
  } else if (isPreviewEnv()) {
    sample = true;
    const hist = sampleSectorHistory(compact(krDatesInWeek[krDatesInWeek.length - 1] || baseKrDate));
    getDay = async (b) => hist.days.find((d) => d.basDd === b) || null;
  } else {
    return { error: "KRX_AUTH_KEY 환경변수가 설정되지 않았습니다." };
  }
  if (!baseKrDate || !krDatesInWeek.length) return { error: "이 주에 국내 거래일이 없습니다." };

  let endDay = null;
  for (let i = krDatesInWeek.length - 1; i >= 0 && !endDay; i--) endDay = await getDay(compact(krDatesInWeek[i]));
  const baseDay = await getDay(compact(baseKrDate));
  if (!endDay || !baseDay) {
    return { error: "거래소(KRX)가 아직 이 주 업종 데이터를 올리지 않았어요(보통 다음 날 아침 8시쯤 올라옵니다).", sample };
  }
  const compPct = pctChange(endDay.composite, baseDay.composite);
  const rows = Object.keys(endDay.sectors)
    .filter((name) => baseDay.sectors[name])
    .map((name) => {
      const pct = pctChange(endDay.sectors[name], baseDay.sectors[name]);
      return { name, pct: round2(pct), excess: round2(pct - compPct) };
    })
    .sort((a, b) => b.pct - a.pct);
  return {
    basDd: endDay.basDd,
    baseBasDd: baseDay.basDd,
    compositePct: round2(compPct),
    top5: rows.slice(0, 5),
    bottom5: rows.slice(-5).reverse(),
    count: rows.length,
    sample,
  };
}

function summarizeArchiveEntry(entry) {
  const raw = entry.raw || {};
  return {
    date: entry.date,
    krDate: entry.krDate,
    usDate: entry.usDate,
    krBriefing: raw.briefing?.kr?.briefing || "",
    usBriefing: raw.briefing?.us?.briefing || "",
    news: (raw.news?.events || []).slice(0, 4).map((e) => ({ title: e.title, source: e.source, link: e.link, market: e.market })),
  };
}

async function loadArchive(start, end) {
  if (!process.env.UPSTASH_REDIS_REST_URL) {
    if (!isPreviewEnv()) return { entries: [], error: "저장소 연결 없음" };
    const entries = SAMPLE_ARCHIVE_DAYS.filter((e) => (e.krDate >= start && e.krDate <= end) || (e.usDate >= start && e.usDate <= end));
    return { entries, sample: true };
  }
  const index = await readIndex();
  const metas = index.filter((e) => (e.krDate >= start && e.krDate <= end) || (e.usDate >= start && e.usDate <= end)).slice(0, 8);
  const entries = (await Promise.all(metas.map((m) => readDay(m.date).catch(() => null)))).filter(Boolean).map(summarizeArchiveEntry);
  return { entries };
}

async function loadUpcoming(fromIso) {
  if (!process.env.UPSTASH_REDIS_REST_URL) return { macro: [], earnings: [], unavailable: true };
  const [macro, earnings] = await Promise.all([
    redisGetJson("macro:calendar").catch(() => null),
    redisGetJson("earnings:calendar").catch(() => null),
  ]);
  const after = (arr) => (Array.isArray(arr) ? arr.filter((e) => (e.date || "") >= fromIso) : []);
  return {
    macro: after(macro).filter((e) => !e.actual).slice(0, 8).map((e) => ({ date: e.date, name: e.name, period: e.period || "", previous: e.previous || "" })),
    earnings: after(earnings)
      .sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0))
      .slice(0, 8)
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((e) => ({ date: e.date, name: e.name, symbol: e.symbol })),
  };
}

async function buildWeekly({ week, now = Date.now() } = {}) {
  const barsList = await Promise.all(INDEX_SYMBOLS.map((s) => fetchDailyBars(s.symbol, now).catch((err) => ({ error: String(err) }))));
  const ks = barsList[0];
  if (!Array.isArray(ks) || !ks.length) throw new Error("KOSPI 일봉을 불러오지 못했습니다.");

  const latestKr = ks[ks.length - 1].date;
  const start = mondayOf(week || latestKr);
  const end = addDays(start, 6);
  const todayKst = ymdInTz(now, "Asia/Seoul");
  const isCurrentWeek = todayKst >= start && todayKst <= addDays(end, 1); // 월요일 아침에도 지난 주를 "이번 주"로 보지 않게 end+1까지만

  const indices = INDEX_SYMBOLS.map((s, i) => {
    const bars = barsList[i];
    if (!Array.isArray(bars)) return { ...s, error: bars?.error || "조회 실패" };
    const st = weekStats(bars, start, end);
    return {
      key: s.key, label: s.label, group: s.group,
      close: st.last ? round2(st.last.close) : null,
      lastDate: st.last?.date || null,
      baseDate: st.base?.date || null,
      weekPct: st.weekPct,
      daily: st.daily,
    };
  });

  const krStats = weekStats(ks, start, end);
  const krDatesInWeek = krStats.inWeek.map((b) => b.date);
  const usBars = Array.isArray(barsList[3]) ? barsList[3] : [];
  const usDatesInWeek = usBars.filter((b) => b.date >= start && b.date <= end).map((b) => b.date);

  const [sectors, archive, upcoming] = await Promise.all([
    weeklySectors({ krDatesInWeek, baseKrDate: krStats.base?.date, authKey: process.env.KRX_AUTH_KEY }).catch((err) => ({ error: String(err) })),
    loadArchive(start, end).catch((err) => ({ entries: [], error: String(err) })),
    isCurrentWeek ? loadUpcoming(todayKst).catch(() => ({ macro: [], earnings: [] })) : Promise.resolve(null),
  ]);

  const pctOn = (key, date) => indices.find((x) => x.key === key)?.daily?.find((d) => d.date === date)?.pct ?? null;
  const usLast = usDatesInWeek[usDatesInWeek.length - 1] || null;
  const dates = [...new Set([...krDatesInWeek, ...usDatesInWeek])].sort();
  const days = dates.map((date) => {
    const krEntry = archive.entries.find((e) => e.krDate === date);
    const usEntry = archive.entries.find((e) => e.usDate === date);
    return {
      date,
      weekday: weekdayKo(date),
      krOpen: krDatesInWeek.includes(date),
      usOpen: usDatesInWeek.includes(date),
      // 미국 장이 아직 안 끝난 날(오늘 아침에 보는 어제 국내 장 등)은 휴장이 아니라 "마감 전"으로 보여줍니다.
      usPending: !usDatesInWeek.includes(date) && (!usLast || date > usLast) && date >= ymdInTz(now - 86400000, "America/New_York"),
      kospiPct: pctOn("kospi", date),
      kosdaqPct: pctOn("kosdaq", date),
      spPct: pctOn("sp500", date),
      nasdaqPct: pctOn("nasdaq", date),
      krBriefing: krEntry?.krBriefing || "",
      usBriefing: usEntry?.usBriefing || "",
      news: krEntry?.news || [],
      recordDate: krEntry?.date || usEntry?.date || null,
    };
  });

  return {
    week: { start, end, label: `${Number(start.slice(5, 7))}/${Number(start.slice(8, 10))}~${Number(end.slice(5, 7))}/${Number(end.slice(8, 10))}` },
    isCurrentWeek,
    krLastDate: krStats.last?.date || null,
    usLastDate: usLast,
    indices,
    sectors,
    days,
    archiveSample: !!archive.sample,
    archiveError: archive.error || null,
    upcoming,
    generatedAt: new Date(now).toISOString(),
  };
}

module.exports = { buildWeekly, mondayOf, addDays, weekStats, fetchDailyBars };
