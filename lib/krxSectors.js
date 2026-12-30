// lib/krxSectors.js
// -----------------------------------------------------------------------------
// KRX 업종지수(코스피·코스닥) 여러 날짜 조회와 "업종 로테이션" 계산.
// api/kr-sectors.js(?view=rotation)와 lib/weekly.js(주간 요약)가 함께 씁니다.
// lib/에 두는 이유는 fetchWithTimeout.js와 같습니다(서버리스 함수 12개 제한).
//
// 로테이션 정의 (화면 설명 문구와 같아야 합니다):
//   - 기준은 그 시장 종합지수(코스피/코스닥). 업종 수익률 − 종합지수 수익률 = 초과수익(%p)
//   - 기간: 1일(직전 거래일 대비), 1주(5거래일), 2주(10거래일), 1개월(20거래일)
//   - 점수 = 1일 20% + 1주 40% + 2주 20% + 1개월 20% (초과수익 가중합)
//   - 분류: 1주·1개월 초과수익 부호로 4칸
//       주도 = 1주 > 0, 1개월 > 0   개선 = 1주 > 0, 1개월 ≤ 0
//       둔화 = 1주 ≤ 0, 1개월 > 0   소외 = 1주 ≤ 0, 1개월 ≤ 0
//   - 직전 거래일 기준으로 같은 계산을 한 번 더 해서 분류가 바뀐 업종을 표시합니다.
//     (주간 요약은 compareBasDd로 지난주 마지막 거래일과 비교합니다.)
//
// KRX는 하루치 업종 표를 날짜별로만 주기 때문에, 기준일부터 평일 34일(휴장 포함 약 23거래일)을
// 동시에 조회합니다. 응답은 api 쪽에서 CDN 캐시(s-maxage)로 묶어 KRX 호출(일 10,000회 제한)을 아낍니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");

const ENDPOINTS = {
  KOSPI: "https://data-dbg.krx.co.kr/svc/apis/idx/kospi_dd_trd",
  KOSDAQ: "https://data-dbg.krx.co.kr/svc/apis/idx/kosdaq_dd_trd",
};
const COMPOSITE_NAME = { KOSPI: "코스피", KOSDAQ: "코스닥" };

// 코스피/코스닥 "종합지수"·"규모별 지수"는 업종이 아니므로 순위 계산에서 제외합니다.
const EXCLUDE_NAME_KEYWORDS = [
  "코스피", "코스닥",
  "대형주", "중형주", "소형주",
  "200", "100", "50", "150",
  "고배당", "배당성장", "우량기업",
];
function isCompositeOrSizeIndex(name) {
  const trimmed = String(name || "").trim();
  if (trimmed === "코스피" || trimmed === "코스닥") return true;
  return EXCLUDE_NAME_KEYWORDS.some((kw) => trimmed.includes(kw));
}

const PERIODS = { d1: 1, w1: 5, w2: 10, m1: 20 };
const WEIGHTS = { d1: 0.2, w1: 0.4, w2: 0.2, m1: 0.2 };
const LOOKBACK_WEEKDAYS = 34;
const FETCH_CONCURRENCY = 12;

function toBasDd(d) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}
function basDdToDate(b) {
  return new Date(Number(b.slice(0, 4)), Number(b.slice(4, 6)) - 1, Number(b.slice(6, 8)));
}
function nowKst() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
}

// anchor(YYYYMMDD)가 있으면 그 날부터, 없으면 "마감된 가장 최근 날"부터 거꾸로 평일 n개.
// 장중(15:30 KST 전)에는 오늘을 빼서 항상 전날 장 기준이 되게 합니다(kr-sectors.js와 같은 규칙).
function weekdaysBack(n, anchorBasDd) {
  let d;
  if (anchorBasDd) {
    d = basDdToDate(anchorBasDd);
  } else {
    d = nowKst();
    const closed = d.getHours() > 15 || (d.getHours() === 15 && d.getMinutes() >= 30);
    if (!closed) d.setDate(d.getDate() - 1);
  }
  const out = [];
  while (out.length < n) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) out.push(toBasDd(d));
    d.setDate(d.getDate() - 1);
  }
  return out;
}

// 하루치 업종표 → { basDd, composite: close, sectors: { 이름: 종가 } } (그날 데이터가 없으면 null)
async function fetchSectorDay(market, basDd, authKey) {
  const res = await fetchWithTimeout(`${ENDPOINTS[market]}?basDd=${basDd}`, { headers: { AUTH_KEY: authKey } }, 8000);
  if (!res.ok) throw new Error(`KRX API 오류 (${res.status})`);
  const rows = (await res.json()).OutBlock_1 || [];
  if (!rows.length) return null;
  const compRow = rows.find((r) => r.IDX_NM && r.IDX_NM.trim() === COMPOSITE_NAME[market]);
  const composite = compRow ? Number(compRow.CLSPRC_IDX) : NaN;
  const sectors = {};
  rows.forEach((r) => {
    if (!r.IDX_NM || isCompositeOrSizeIndex(r.IDX_NM)) return;
    const close = Number(r.CLSPRC_IDX);
    if (Number.isFinite(close) && close > 0) sectors[r.IDX_NM.trim()] = close;
  });
  if (!Number.isFinite(composite) || !Object.keys(sectors).length) return null;
  return { basDd, composite, sectors };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]); } catch (err) { out[i] = { error: err }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// 기준일부터 거꾸로 거래일 업종표 목록(최신순). 휴장일·미발표일은 빠집니다.
async function fetchSectorHistory({ market = "KOSPI", anchorBasDd, weekdays = LOOKBACK_WEEKDAYS, authKey, fetchDay = fetchSectorDay }) {
  const dates = weekdaysBack(weekdays, anchorBasDd);
  const results = await mapLimit(dates, FETCH_CONCURRENCY, (b) => fetchDay(market, b, authKey));
  const errors = results.filter((r) => r && r.error).length;
  const days = results.filter((r) => r && !r.error && r.sectors);
  // 기준일을 지정하지 않았을 때, 가장 최근 몇 날이 아직 미발표(빈 응답)여도 자연스럽게 그 전 거래일이 기준이 됩니다.
  return { days, errors, tried: dates.length };
}

function pctChange(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && b > 0 ? (a / b - 1) * 100 : null;
}
const round2 = (v) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

function categorize(w1, m1) {
  if (w1 === null || m1 === null) return null;
  if (w1 > 0 && m1 > 0) return "주도";
  if (w1 > 0) return "개선";
  if (m1 > 0) return "둔화";
  return "소외";
}

// days[i] 기준으로 업종별 수익률·초과수익·점수·분류. days는 최신순.
function computeAt(days, i) {
  const base = days[i];
  if (!base) return null;
  const comp = {};
  for (const [key, k] of Object.entries(PERIODS)) comp[key] = pctChange(base.composite, days[i + k]?.composite);
  const rows = Object.keys(base.sectors).map((name) => {
    const ret = {}, ex = {};
    for (const [key, k] of Object.entries(PERIODS)) {
      ret[key] = pctChange(base.sectors[name], days[i + k]?.sectors?.[name]);
      ex[key] = ret[key] !== null && comp[key] !== null ? ret[key] - comp[key] : null;
    }
    let score = 0, wsum = 0;
    for (const [key, w] of Object.entries(WEIGHTS)) if (ex[key] !== null) { score += w * ex[key]; wsum += w; }
    return {
      name,
      close: base.sectors[name],
      ret: Object.fromEntries(Object.entries(ret).map(([k, v]) => [k, round2(v)])),
      excess: Object.fromEntries(Object.entries(ex).map(([k, v]) => [k, round2(v)])),
      score: wsum > 0 ? round2(score / wsum) : null,
      category: categorize(ex.w1, ex.m1),
    };
  });
  return { basDd: base.basDd, composite: { close: base.composite, ret: Object.fromEntries(Object.entries(comp).map(([k, v]) => [k, round2(v)])) }, rows };
}

// compareBasDd를 주면 "직전 거래일" 대신 그 날(휴장이면 그 전 거래일) 기준 분류와 비교합니다.
// 주간 요약이 지난주 마지막 거래일 대비 이번 주 구분이 바뀐 업종을 보여줄 때 씁니다.
function buildRotation(days, market = "KOSPI", { compareBasDd } = {}) {
  const now = computeAt(days, 0);
  if (!now) return null;
  let prevIdx = 1;
  if (compareBasDd) {
    prevIdx = days.findIndex((d) => d.basDd <= compareBasDd);
    if (prevIdx < 1) prevIdx = -1; // 비교일이 기준일과 같거나 데이터 범위 밖
  }
  const prev = prevIdx >= 1 ? computeAt(days, prevIdx) : null;
  const prevCat = Object.fromEntries((prev?.rows || []).map((r) => [r.name, r.category]));
  const sectors = now.rows
    .map((r) => ({ ...r, prevCategory: prevCat[r.name] || null, changed: !!(prevCat[r.name] && r.category && prevCat[r.name] !== r.category) }))
    .sort((a, b) => (b.score ?? -1e9) - (a.score ?? -1e9));
  return {
    market,
    basDd: now.basDd,
    prevBasDd: prev?.basDd || null,
    compareMode: compareBasDd ? "date" : "prevDay",
    // 비교 기준일의 1개월 계산까지 데이터가 다 있는지(없으면 그날 분류 일부가 빠집니다)
    compareComplete: prevIdx >= 1 && days.length > prevIdx + PERIODS.m1,
    tradingDays: days.length,
    composite: now.composite,
    sectors,
    method: "기준: 종합지수 대비 초과수익(%p). 점수 = 1일 20% + 1주(5거래일) 40% + 2주(10거래일) 20% + 1개월(20거래일) 20%. 분류는 1주·1개월 초과수익 부호로 주도(+,+)·개선(+,−)·둔화(−,+)·소외(−,−).",
  };
}

module.exports = {
  ENDPOINTS, COMPOSITE_NAME, isCompositeOrSizeIndex, weekdaysBack, fetchSectorDay, fetchSectorHistory,
  computeAt, buildRotation, categorize, pctChange, toBasDd, basDdToDate, LOOKBACK_WEEKDAYS,
};
