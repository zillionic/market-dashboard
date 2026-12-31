// lib/usEarningsComments.js
// -----------------------------------------------------------------------------
// 해외(S&P 500) 실적 캘린더 — 발표가 끝난 행에 붙이는 한 줄 코멘트.
// api/cron-briefing.js의 아침 크론이 실적 캘린더를 저장하기 직전에 부릅니다.
//
// 코멘트 = 숫자(항상) + 주가 반응(가능하면) + 가이던스(가능하면)
//   1. 숫자: Finnhub 실적 캘린더(무료)에 같이 오는 EPS·매출 실제치와 컨센서스.
//      EPS 괴리 ±2% 안은 "부합", 그 밖은 "상회"/"하회".
//   2. 주가 반응: Yahoo 차트. 장 전(bmo) 발표는 그날 정규장 등락, 장 마감 후(amc) 발표는
//      다음 날 정규장 등락. 다음 날 장이 아직 안 열렸으면 시간외 등락(크론이 도는 시각엔
//      시간외 거래 중이라 그 시점 값입니다). 다음 날 아침 크론이 정규장 값으로 바꿉니다.
//   3. 가이던스: Finnhub 종목 뉴스(무료) 헤드라인 중 전망·가이던스 관련만 골라서 Claude(가벼운
//      모델)가 한국어 한 줄로 줄입니다. 헤드라인에 없으면 비워 둡니다.
//
// 실패 처리: 셋 다 각자 실패해도 다른 부분과 캘린더 저장에는 영향이 없습니다. 전날 저장해 둔
// 코멘트(같은 종목·같은 발표일)는 이어받아서, 그날 조회가 실패해도 이미 있던 값은 남습니다.
// 가이던스는 한 번 만들면 다시 만들지 않습니다(같은 헤드라인으로 매일 Claude를 부르지 않게).
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");
const { callClaude, MODEL_LIGHT } = require("./claude");

const INLINE_BAND_PCT = 2;          // EPS·매출 괴리가 이 안이면 "부합"
const MAX_REACTION_LOOKUPS = 60;    // 하루 주가 조회 상한(시총 큰 순)
const MAX_GUIDANCE_SYMBOLS = 20;    // 가이던스 만들 종목 상한(시총 큰 순)
const YAHOO_UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };

function pctGap(actual, estimate) {
  if (!Number.isFinite(actual) || !Number.isFinite(estimate) || estimate === 0) return null;
  return Math.round(((actual - estimate) / Math.abs(estimate)) * 1000) / 10;
}

function verdictOf(gap, actual, estimate) {
  if (gap === null) return null;
  // 예상 EPS가 아주 작으면(예: 0.02달러) 1센트 차이도 수십 %라, 1센트 이내는 부합으로 봅니다.
  if (Math.abs(estimate) < 0.1 && Math.abs(actual - estimate) <= 0.01) return "inline";
  if (gap > INLINE_BAND_PCT) return "beat";
  if (gap < -INLINE_BAND_PCT) return "miss";
  return "inline";
}

// 숫자 부분은 계산만 하면 되니 항상 채웁니다.
function numbersPart(e) {
  if (!Number.isFinite(e.epsActual)) return null;
  const epsGap = pctGap(e.epsActual, e.epsEstimate);
  const revGap = pctGap(e.revenueActual, e.revenueEstimate);
  return {
    verdict: verdictOf(epsGap, e.epsActual, e.epsEstimate),
    epsGap,
    revVerdict: revGap === null ? null : (revGap > INLINE_BAND_PCT ? "beat" : revGap < -INLINE_BAND_PCT ? "miss" : "inline"),
    revGap,
  };
}

// ---------------------------------------------------------------------------
// 주가 반응 (Yahoo)
// ---------------------------------------------------------------------------
function barDate(ts, gmtoffset) {
  return new Date((ts + (gmtoffset || 0)) * 1000).toISOString().slice(0, 10);
}

async function fetchDailyBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol.replace(/\./g, "-"))}?interval=1d&range=1mo`;
  const res = await fetchWithTimeout(url, { headers: YAHOO_UA }, 6000);
  if (!res.ok) throw new Error(`Yahoo 일봉 실패 (${symbol}, ${res.status})`);
  const r = (await res.json())?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const closes = r?.indicators?.quote?.[0]?.close || [];
  const off = r?.meta?.gmtoffset || 0;
  const bars = [];
  ts.forEach((t, i) => { if (Number.isFinite(closes[i])) bars.push({ date: barDate(t, off), close: closes[i] }); });
  return { bars, meta: r?.meta || {} };
}

// 정규장 종가 대비 지금 시간외 가격(장 마감 후 발표가 나온 당일 저녁에만 씁니다).
async function fetchAfterHoursChange(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol.replace(/\./g, "-"))}?interval=5m&range=1d&includePrePost=true`;
  const res = await fetchWithTimeout(url, { headers: YAHOO_UA }, 6000);
  if (!res.ok) throw new Error(`Yahoo 시간외 실패 (${symbol}, ${res.status})`);
  const r = (await res.json())?.chart?.result?.[0];
  const meta = r?.meta || {};
  const regularEnd = meta.currentTradingPeriod?.regular?.end;
  const ts = r?.timestamp || [];
  const closes = r?.indicators?.quote?.[0]?.close || [];
  let regularClose = null, post = null;
  ts.forEach((t, i) => {
    if (!Number.isFinite(closes[i])) return;
    if (regularEnd && t < regularEnd) regularClose = closes[i];
    else if (regularEnd && t >= regularEnd) post = closes[i];
  });
  if (!Number.isFinite(regularClose) && Number.isFinite(meta.regularMarketPrice)) regularClose = meta.regularMarketPrice;
  if (!Number.isFinite(regularClose) || !Number.isFinite(post)) return null;
  return Math.round(((post - regularClose) / regularClose) * 1000) / 10;
}

// 반영되는 거래일: 장 전(bmo)·장중 발표는 그날, 장 마감 후(amc)는 다음 거래일.
async function reactionFor(e) {
  const { bars } = await fetchDailyBars(e.symbol);
  if (bars.length < 2) return null;
  const amc = e.hour === "amc";
  let idx;
  if (amc) {
    const d = bars.findIndex((b) => b.date === e.date);
    if (d >= 0 && d + 1 < bars.length) idx = d + 1;
    else if (d === bars.length - 1) {
      const ah = await fetchAfterHoursChange(e.symbol);
      return ah === null ? null : { kind: "afterHours", pct: ah };
    } else return null;
  } else {
    idx = bars.findIndex((b) => b.date === e.date);
    if (idx < 1) return null;
  }
  const pct = Math.round(((bars[idx].close - bars[idx - 1].close) / bars[idx - 1].close) * 1000) / 10;
  return { kind: amc ? "nextDay" : "sameDay", pct, date: bars[idx].date };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

// ---------------------------------------------------------------------------
// 가이던스 (Finnhub 뉴스 헤드라인 → Claude 한 줄)
// ---------------------------------------------------------------------------
const GUIDANCE_WORDS = /guid|outlook|forecast|full[-\s]?year|fiscal|raises|raised|lifts|boosts|cuts|lowers|reaffirm|maintain|sees |expects|projects|warns/i;

async function fetchGuidanceHeadlines(symbol, date, token, stats = null) {
  const to = new Date(date + "T00:00:00Z"); to.setUTCDate(to.getUTCDate() + 1);
  const url = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${date}&to=${to.toISOString().slice(0, 10)}&token=${token}`;
  const res = await fetchWithTimeout(url, {}, 6000);
  if (!res.ok) throw new Error(`Finnhub 뉴스 실패 (${symbol}, ${res.status})`);
  const list = await res.json();
  if (!Array.isArray(list)) return [];
  if (stats) stats.newsCounts[symbol] = list.length;
  const seen = new Set();
  return list
    .map((n) => String(n.headline || "").replace(/\s+/g, " ").trim())
    .filter((h) => h && GUIDANCE_WORDS.test(h) && !seen.has(h) && seen.add(h))
    .slice(0, 5);
}

// 응답은 "SYMBOL|문장" 줄 형식으로 받아서, 출력이 중간에 잘려도 끝난 줄까지는 씁니다
// (JSON은 한 글자만 잘려도 통째로 못 읽습니다 — 12/31 아침 종목 뉴스 이슈 실패 원인).
function parseGuidanceLines(text, symbols) {
  const out = {};
  const allowed = new Set(symbols);
  String(text || "").split("\n").forEach((line) => {
    const m = line.trim().replace(/^[\s\-*•`>\d.)]+/, "").replace(/\*\*/g, "").match(/^([A-Z][A-Z.\-]{0,7})\s*[|:｜]\s*(.+)$/);
    if (!m || !allowed.has(m[1])) return;
    const s = m[2].trim().replace(/[<>]/g, "");
    if (!s || s === "-" || /^없음/.test(s)) return;
    out[m[1]] = s.slice(0, 60);
  });
  return out;
}

async function generateGuidance(items, timeoutMs, stats = null) {
  if (!items.length) return {};
  if (!process.env.ANTHROPIC_API_KEY) return null; // 키 없음(미리보기 환경) — 확인 안 한 걸로 남겨 둡니다
  const body = items.map((it) => `${it.symbol} (${it.name}):\n${it.headlines.map((h) => `- ${h}`).join("\n")}`).join("\n\n");
  const prompt = `아래는 미국 기업들의 실적 발표 당일 뉴스 헤드라인입니다. 각 종목의 가이던스(다음 분기·연간 전망)가 상향·하향·유지 중 무엇인지, 헤드라인에 적힌 내용만 근거로 한국어 한 줄(25자 안팎)로 써 주세요.
- 헤드라인에 가이던스·전망 내용이 없으면 문장 대신 "-"를 쓰세요. 추측하지 마세요.
- 숫자가 있으면 넣어도 됩니다(예: "연간 매출 전망 상향(110~112억달러)").
- 형식: 한 줄에 한 종목씩 "티커|문장". 다른 설명은 쓰지 마세요.

${body}`;
  const { text } = await callClaude({ prompt, maxTokens: 60 * items.length + 100, timeoutMs, label: "해외 실적 가이던스", model: MODEL_LIGHT });
  if (stats) stats.guidanceRaw = String(text).slice(0, 400);
  return parseGuidanceLines(text, items.map((it) => it.symbol));
}

// ---------------------------------------------------------------------------
// 합치기
// ---------------------------------------------------------------------------
// events: fetchEarningsCalendar 결과(그대로 고쳐서 comment를 붙임), prevEvents: 어제 저장분.
async function addUsEarningsComments(events, { prevEvents = [], finnhubToken, budgetMs = 20000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const prevMap = new Map((prevEvents || []).filter((p) => p && p.comment).map((p) => [`${p.symbol}|${p.date}`, p.comment]));
  const stats = { reported: 0, reactions: 0, guidance: 0, errors: [], newsCounts: {}, headlineCounts: {} };

  const reported = events.filter((e) => Number.isFinite(e.epsActual));
  stats.reported = reported.length;
  reported.forEach((e) => {
    const prev = prevMap.get(`${e.symbol}|${e.date}`) || {};
    e.comment = { ...numbersPart(e), reaction: prev.reaction || null, guidance: prev.guidance || null, guidanceChecked: !!prev.guidanceChecked };
  });
  const bySize = [...reported].sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0));

  // 주가 반응: 이미 정규장 값(sameDay/nextDay)이 있으면 다시 안 봅니다.
  const needReaction = bySize.filter((e) => !e.comment.reaction || e.comment.reaction.kind === "afterHours").slice(0, MAX_REACTION_LOOKUPS);
  const reactionTask = mapLimit(needReaction, 8, async (e) => {
    if (Date.now() > deadline - 1500) return;
    try {
      const r = await reactionFor(e);
      if (r) { e.comment.reaction = r; stats.reactions++; }
    } catch (err) {
      if (stats.errors.length < 5) stats.errors.push(String(err).slice(0, 120));
    }
  });

  // 가이던스: 아직 안 본 종목만, 헤드라인 → Claude 한 번.
  const guidanceTask = (async () => {
    if (!finnhubToken) return;
    const todo = bySize.filter((e) => !e.comment.guidanceChecked).slice(0, MAX_GUIDANCE_SYMBOLS);
    if (!todo.length) return;
    const items = [];
    await mapLimit(todo, 5, async (e) => {
      try {
        const headlines = await fetchGuidanceHeadlines(e.symbol, e.date, finnhubToken, stats);
        stats.headlineCounts[e.symbol] = headlines.length;
        if (headlines.length) items.push({ symbol: e.symbol, name: e.name, headlines });
        else e.comment.guidanceChecked = true; // 관련 헤드라인 없음 — 다음 날 다시 볼 필요 없음
      } catch (err) {
        if (stats.errors.length < 5) stats.errors.push(String(err).slice(0, 120));
      }
    });
    const left = deadline - Date.now() - 1000;
    if (!items.length || left < 4000) return;
    try {
      const map = await generateGuidance(items, Math.min(15000, left), stats);
      if (!map) { stats.errors.push("ANTHROPIC_API_KEY 없음 — 가이던스 건너뜀"); return; }
      items.forEach((it) => {
        const e = todo.find((x) => x.symbol === it.symbol);
        if (!e) return;
        e.comment.guidanceChecked = true;
        if (map[it.symbol]) { e.comment.guidance = map[it.symbol]; stats.guidance++; }
      });
    } catch (err) {
      if (stats.errors.length < 5) stats.errors.push(String(err).slice(0, 160));
    }
  })();

  await Promise.allSettled([reactionTask, guidanceTask]);
  return stats;
}

module.exports = { addUsEarningsComments, numbersPart, parseGuidanceLines, pctGap, verdictOf };
