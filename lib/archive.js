// lib/archive.js
// -----------------------------------------------------------------------------
// 날짜별 시황 아카이브. 대시보드는 매일 아침 크론이 Upstash 키 하나씩(briefing:latest,
// macro:calendar …)을 덮어쓰는 구조라 지난 화면이 남지 않았습니다. 크론이 돌 때마다
// "그날 아침 대시보드가 받아 그리는 응답 그대로"를 하루치 기록으로 따로 저장해두고,
// 대시보드가 ?date=YYYY-MM-DD 로 열리면 그 기록을 실시간 화면과 같은 코드로 다시 그립니다.
//
// 저장 키 (Upstash, 무료 요금제 범위 — 하루 1건, 1건당 수십 KB):
//   archive:index           - [{ date, krDate, usDate, krComplete }] 최신순 목록
//   archive:day:YYYY-MM-DD  - 그날 기록 하나 (아래 buildEntry 참고)
//
// date는 크론이 돈 날(KST, 모닝미팅 날짜)이고, 그날 화면에 담긴 장은 krDate(국내 마감일)·
// usDate(미국 마감일)입니다. 주말처럼 두 마감일이 직전 기록과 같으면 새로 만들지 않습니다.
//
// ⚠️ 국내 업종 TOP/BOTTOM·등락 종목 수(KRX)는 마감 다음 날 아침 8시쯤에야 올라와서, 07:10
// 크론 시점엔 하루 더 전 데이터만 있습니다. 그래서 그날 기록은 krComplete:false로 저장해두고,
// 다음 날 크론이 KRX에 그 마감일(basDd)을 직접 지정해 다시 받아 채웁니다. 업종별 이유도
// 그날 저장해둔 텔레그램 원문(그 마감일을 다룬 글)으로 그때 한 번 만듭니다.
//
// api/*.js 핸들러를 require로 직접 호출합니다(같은 배포를 HTTP로 다시 부르면 Deployment
// Protection에 막힌 적이 있음 — cron-briefing.js fetchYahooQuote 주석 참고). lib/에 두는
// 이유는 fetchWithTimeout.js와 같습니다(서버리스 함수 12개 제한에 안 걸리게).
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

const INDEX_KEY = "archive:index";
const dayKey = (date) => `archive:day:${date}`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 다음 날 채우기를 시도할 최근 기록 수. 연휴로 KRX 발표가 며칠 밀려도 따라잡을 만큼.
const PATCH_LOOKBACK_ENTRIES = 7;
const HANDLER_TIMEOUT_MS = 15000;

async function redisGetJson(key) {
  const res = await fetchWithTimeout(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
  }, 8000);
  if (!res.ok) throw new Error(`Upstash 조회 실패 (${key}, ${res.status})`);
  const json = await res.json();
  return json.result ? JSON.parse(json.result) : null;
}

async function redisSetJson(key, value) {
  const res = await fetchWithTimeout(`${UPSTASH_URL}/set/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
    body: JSON.stringify(value),
  }, 8000);
  if (!res.ok) throw new Error(`Upstash 저장 실패 (${key}, ${res.status})`);
}

// api/*.js 핸들러를 가짜 req/res로 불러 응답 JSON만 받습니다. 200이 아니거나 오류·시간
// 초과면 null (대시보드가 그 항목을 "갱신 실패"로 보는 것과 같은 취급).
function callHandler(handler, query = {}) {
  return new Promise((resolve) => {
    let statusCode = 200;
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(null), HANDLER_TIMEOUT_MS);
    const res = {
      setHeader() { return res; },
      status(code) { statusCode = code; return res; },
      json(body) { finish(statusCode === 200 ? body : null); return res; },
    };
    Promise.resolve()
      .then(() => handler({ query, headers: {}, method: "GET" }, res))
      .then(() => finish(null), () => finish(null));
  });
}

function kstDateStr(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}
const compact = (date) => (date || "").replace(/-/g, "");

// 크론 시작과 동시에(다른 작업과 병렬로) 부르는, 그 순간 "실시간" 성격의 응답들.
// 장중 값이 섞이지 않도록 크론 시각(07시대 KST, 국내 개장 전·미국 마감 후)에만 의미가 있습니다.
function captureLiveResponses() {
  return Promise.all([
    callHandler(require("../api/kr-sectors"), { market: "KOSPI" }),
    callHandler(require("../api/kr-sectors"), { market: "KOSDAQ", compositeOnly: "1" }),
    callHandler(require("../api/kr-breadth")),
    callHandler(require("../api/us-indices")),
    callHandler(require("../api/kr-indices")),
    callHandler(require("../api/extra-tickers")),
    callHandler(require("../api/treasury-yields")),
    callHandler(require("../api/kr-sectors"), { view: "flows" }),
  ]).then(([kospi, kosdaq, breadth, usIndices, krIndices, extraTickers, treasuryYields, flows]) =>
    ({ kospi, kosdaq, breadth, usIndices, krIndices, extraTickers, treasuryYields, flows }));
}

// Upstash에 저장된 하루 1번 데이터(크론이 방금 쓴 값)를 대시보드가 읽는 것과 같은 모양으로 읽습니다.
async function captureStoredResponses() {
  const calendar = require("../api/calendar");
  const [history, macro, earnings, disclosures, news] = await Promise.all([
    callHandler(require("../api/history")),
    callHandler(calendar, { type: "macro" }),
    callHandler(calendar, { type: "earnings" }),
    callHandler(calendar, { type: "disclosures" }),
    callHandler(calendar, { type: "news" }),
  ]);
  return { history, macro, earnings, disclosures, news };
}

function isKrComplete(raw, krDate) {
  return !!(krDate && raw.kospi && raw.kospi.basDd === compact(krDate));
}

// 업종 이유를 이름→이유 맵으로. sectors는 [{name,pct}], basDd는 그 업종 숫자의 장 날짜.
// 실시간 화면이 그 장 업종에 대해 이미 만든 이유(api/kr-sector-reasons.js의 basDd별 캐시)를
// 먼저 그대로 쓰고 — 아침에 본 화면과 같은 코멘트가 남도록 — 빠진 업종만 그 장을 다룬
// 원문(krSources)으로 만듭니다.
async function buildSectorReasons(sectors, basDd, krSources, generateSectorReasons) {
  const map = {};
  if (!sectors.length) return map;
  const cached = (await redisGetJson(`sector-reasons:basDd:${basDd}`).catch(() => null)) || {};
  sectors.forEach((s) => { if (cached[s.name]) map[s.name] = cached[s.name]; });
  const missing = sectors.filter((s) => !map[s.name]);
  if (missing.length && Array.isArray(krSources) && krSources.length) {
    const rows = await generateSectorReasons(krSources, missing, "한국 증시");
    (rows || []).forEach((r) => { if (r && r.name && r.reason && !map[r.name]) map[r.name] = r.reason; });
  }
  return map;
}

// 국내 업종·등락 종목 수를 그 마감일로 다시 받아 채웁니다. 아직 KRX에 없으면 entry를 그대로 둡니다.
async function completeKrPart(entry, generateSectorReasons) {
  const basDd = compact(entry.krDate);
  if (!basDd) return false;
  const needFlows = !(entry.raw.flows && entry.raw.flows.basDd === basDd);
  const [kospi, kosdaq, breadth, flows] = await Promise.all([
    callHandler(require("../api/kr-sectors"), { market: "KOSPI", basDd }),
    callHandler(require("../api/kr-sectors"), { market: "KOSDAQ", compositeOnly: "1", basDd }),
    callHandler(require("../api/kr-breadth"), { basDd }),
    needFlows ? callHandler(require("../api/kr-sectors"), { view: "flows", basDd }) : null,
  ]);
  // 수급(KRX 정보데이터시스템)은 마감 당일 저녁에 나와서 보통 아침 기록에 이미 들어 있습니다. 빠졌을 때만 채웁니다.
  if (flows && flows.basDd === basDd) entry.raw.flows = flows;
  if (!kospi || kospi.basDd !== basDd) return false;

  entry.raw.kospi = kospi;
  if (kosdaq && kosdaq.basDd === basDd) entry.raw.kosdaq = kosdaq;
  if (breadth && breadth.basDd === basDd) entry.raw.breadth = breadth;

  const sectors = [...(kospi.top5 || []), ...(kospi.bottom5 || [])].map((s) => ({ name: s.name, pct: s.pct }));
  try {
    entry.krSectorReasons = await buildSectorReasons(sectors, basDd, entry.krSources, generateSectorReasons);
  } catch (err) {
    console.warn(`아카이브 ${entry.date}: 국내 업종 이유 생성 실패(숫자만 저장):`, err);
    entry.krSectorReasons = {};
  }
  entry.krComplete = true;
  entry.krCompletedAt = new Date().toISOString();
  delete entry.krSources; // 이유를 만들었으니 원문은 더 보관하지 않습니다.
  return true;
}

// 크론 한 번에 한 번 부릅니다: (1) 지난 기록 중 국내 업종이 비어 있는 것 채우기,
// (2) 오늘 기록 저장. 실패해도 대시보드·노션에는 영향이 없도록 호출 측에서 catch합니다.
//   liveResponses   - captureLiveResponses() 결과 (크론 시작 때 미리 시작해둔 것)
//   briefingPayload - 크론이 방금 저장한 briefing:latest
//   krSources       - 오늘 국내 시황 원문 [{firm,text}] (다음 날 업종 이유 생성용)
//   generateSectorReasons - cron-briefing.js의 같은 이름 함수
async function runArchiveStep({ liveResponses, briefingPayload, krSources, generateSectorReasons, now = new Date() }) {
  const result = { patched: [], created: null, skipped: null };
  let index = (await redisGetJson(INDEX_KEY).catch(() => null)) || [];
  if (!Array.isArray(index)) index = [];

  // (1) 지난 기록 채우기
  const pending = index.slice(0, PATCH_LOOKBACK_ENTRIES).filter((e) => !e.krComplete && e.krDate);
  for (const meta of pending) {
    try {
      const entry = await redisGetJson(dayKey(meta.date));
      if (!entry) continue;
      if (await completeKrPart(entry, generateSectorReasons)) {
        await redisSetJson(dayKey(meta.date), entry);
        meta.krComplete = true;
        result.patched.push(meta.date);
      }
    } catch (err) {
      console.warn(`아카이브 ${meta.date} 국내 업종 채우기 실패(다음 크론에서 다시 시도):`, err);
    }
  }

  // (2) 오늘 기록
  const date = kstDateStr(now);
  const krDate = liveResponses.krIndices?.asOfDate || null;
  const usDate = liveResponses.usIndices?.asOfDate || null;
  const latest = index.find((e) => e.date !== date);
  const existingToday = index.find((e) => e.date === date);

  const kstHour = Number(now.toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "numeric", hour12: false }));
  if (existingToday) {
    // 같은 날 크론을 다시 돌려도(재시도·노션 강제 재작성) 아침 첫 기록을 그대로 둡니다.
    result.skipped = "오늘 기록이 이미 있음";
  } else if (kstHour >= 9) {
    // 국내 장이 열린 뒤에 찍으면 지수에 장중 값이 섞이므로, 아침(09시 전) 실행만 기록합니다.
    result.skipped = "09시 이후 실행이라 기록하지 않음";
  } else if (latest && krDate && usDate && latest.krDate === krDate && latest.usDate === usDate) {
    // 주말·휴장일: 직전 기록과 같은 장이라 새로 만들지 않습니다.
    result.skipped = `직전 기록(${latest.date})과 마감일이 같음`;
  } else {
    const stored = await captureStoredResponses();
    const raw = { ...liveResponses, briefing: briefingPayload, ...stored };
    const entry = {
      date,
      capturedAt: now.toISOString(),
      krDate,
      usDate,
      krComplete: isKrComplete(raw, krDate),
      raw,
    };
    if (!entry.krComplete) {
      entry.krSources = (krSources || []).filter((s) => s && s.text).map((s) => ({ firm: s.firm, text: s.text }));
    } else {
      // 드물게 크론 시점에 이미 KRX가 그 마감일을 올려둔 경우 바로 이유까지 만듭니다.
      const k = raw.kospi;
      const sectors = [...(k.top5 || []), ...(k.bottom5 || [])].map((s) => ({ name: s.name, pct: s.pct }));
      try {
        entry.krSectorReasons = await buildSectorReasons(sectors, k.basDd, krSources, generateSectorReasons);
      } catch (err) {
        console.warn("아카이브 오늘 국내 업종 이유 생성 실패:", err);
        entry.krSectorReasons = {};
      }
    }
    await redisSetJson(dayKey(date), entry);
    const meta = { date, krDate, usDate, krComplete: entry.krComplete };
    index = [meta, ...index.filter((e) => e.date !== date)];
    result.created = date;
  }

  index.sort((a, b) => (a.date < b.date ? 1 : -1));
  await redisSetJson(INDEX_KEY, index);
  return result;
}

// 읽기 (api/briefing.js에서 사용)
async function readIndex() {
  const index = await redisGetJson(INDEX_KEY);
  return Array.isArray(index) ? index : [];
}
async function readDay(date) {
  if (!DATE_RE.test(date || "")) return null;
  const entry = await redisGetJson(dayKey(date));
  if (!entry) return null;
  delete entry.krSources; // 원문은 내부용이라 내보내지 않습니다.
  return entry;
}

module.exports = { captureLiveResponses, runArchiveStep, readIndex, readDay, callHandler, redisGetJson, DATE_RE };
