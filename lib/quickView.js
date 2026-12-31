// lib/quickView.js
// -----------------------------------------------------------------------------
// 종목 퀵뷰 — 종목 하나를 검색하면 주가·시총·고점 대비·수급·최근 공시·IR/실적 일정을 한 장으로.
// api/kr-sectors.js 가 부릅니다(?view=quick-list, ?view=quick&code=XXXXXX). lib/에 두는 이유는
// fetchWithTimeout.js와 같습니다(Vercel Hobby 서버리스 함수 12개 제한).
//
// 전 종목(코스피·코스닥)이 대상이지만, 전 종목 일별 데이터를 미리 쌓지 않습니다. 검색한 종목만
// 그때 불러오고, 결과는 CDN에 잠깐(5분) 둡니다. Upstash에는 아래 두 표만 둡니다(합쳐 약 300KB,
// 날마다 덮어써서 늘어나지 않음). Upstash가 없는 미리보기 배포에서는 함수 메모리에만 둡니다.
//   - quick:stocks   전 종목 목록(코드·ISIN·이름·시장·상장주식수), 하루 한 번 새로 받음
//   - quick:corpmap  종목코드 → DART 고유번호, 일주일에 한 번 새로 받음
//
// 소스 (전부 무료):
//   - 종목 목록: KRX 정보데이터시스템 "전종목 기본정보"(MDCSTAT01901)
//   - 주가·차트: Yahoo Finance 일봉 1년(코드.KS / 코드.KQ, 키 없음). 실패하면 KRX 개별종목 시세 추이(MDCSTAT01701)
//   - 시가총액: 현재가 × 상장주식수(KRX)
//   - 수급: KRX "투자자별 거래실적(개별종목) 일별추이"(MDCSTAT02303), 순매수 거래대금
//   - 공시: DART 공시검색(list.json, 최근 120일)
//   - IR·실적 일정: 위 공시 중 가장 최근 "기업설명회(IR)개최" 원문의 일시와 "영업(잠정)실적" 원문의 숫자
//     (원문 읽는 규칙은 국내 실적 캘린더와 같은 lib/krEarnings.js의 parseIr·parsePrelim)
//
// 나중에 붙일 자리: 응답의 extras(예: 탐방노트 링크)는 지금 비어 있습니다. 화면 쪽 QUICK_EXTRA_SECTIONS도 같이 보세요.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");
const { redisGet, redisSet, hasRedis } = require("./upstash");
const { unzipEntries, decodeXml } = require("./zipText");
const { parseIr, parsePrelim, htmlCells } = require("./krEarnings");

const DART_API_KEY = process.env.DART_API_KEY;
const MDC_URL = "https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd";
const MDC_HEADERS = {
  "User-Agent": "Mozilla/5.0",
  Referer: "https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd",
  "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
};
const YAHOO_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const STOCKS_KEY = "quick:stocks";
const CORPMAP_KEY = "quick:corpmap";
const STOCKS_FRESH_MS = 20 * 60 * 60 * 1000;
const CORPMAP_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FLOW_DAYS = 10;          // 수급 표에 보여줄 거래일 수
const DISCLOSURE_DAYS = 120;   // 공시 목록 기간
const DISCLOSURE_SHOW = 12;

// ---------------------------------------------------------------------------
// 날짜 (KST)
// ---------------------------------------------------------------------------
function kstToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}
function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const compact = (iso) => iso.replace(/-/g, "");
const expand = (c) => (c && c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}` : c || null);
const kstDateOfUnix = (sec) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
const num = (s) => {
  const v = Number(String(s ?? "").replace(/,/g, ""));
  return s === null || s === undefined || String(s).trim() === "" || String(s).trim() === "-" || !Number.isFinite(v) ? null : v;
};

async function mdc(bld, params, timeoutMs = 9000) {
  const body = new URLSearchParams({ bld: `dbms/MDC/STAT/standard/${bld}`, locale: "ko_KR", ...params }).toString();
  const res = await fetchWithTimeout(MDC_URL, { method: "POST", headers: MDC_HEADERS, body }, timeoutMs);
  if (!res.ok) throw new Error(`KRX 정보데이터시스템 오류 (${bld}, ${res.status})`);
  const json = await res.json();
  return json.output || json.OutBlock_1 || json.block1 || [];
}

// 함수가 살아 있는 동안 쓰는 메모리 캐시 (Upstash 없는 미리보기에서도 같은 인스턴스면 재사용)
const mem = { stocks: null, corpmap: null };

async function cached(key, freshMs, memKey, load) {
  const m = mem[memKey];
  if (m && Date.now() - m.at < freshMs) return m;
  let stale = m || null;
  if (hasRedis()) {
    try {
      const v = await redisGet(key);
      if (v && v.at && Date.now() - v.at < freshMs) { mem[memKey] = v; return v; }
      if (v && v.data) stale = v;
    } catch (err) { console.warn(`퀵뷰 캐시 조회 실패(${key}):`, err.message); }
  }
  let data;
  try { data = await load(stale ? stale.data : null); }
  catch (err) { if (stale) { console.warn(`퀵뷰 ${key} 새로 받기 실패, 예전 값 사용:`, err.message); return stale; } throw err; }
  const fresh = { at: Date.now(), data };
  mem[memKey] = fresh;
  if (hasRedis()) redisSet(key, fresh).catch((err) => console.warn(`퀵뷰 캐시 저장 실패(${key}):`, err.message));
  return fresh;
}

// ---------------------------------------------------------------------------
// 1. 전 종목 목록 (KRX)
// ---------------------------------------------------------------------------
// [코드, ISIN, 약칭, 시장(KOSPI|KOSDAQ), 상장주식수]
async function loadStocks() {
  const rows = await mdc("MDCSTAT01901", { mktId: "ALL", share: "1", csvxls_isNo: "false" }, 12000);
  const out = [];
  for (const r of rows) {
    const mkt = String(r.MKT_TP_NM || "").toUpperCase();
    const market = mkt.startsWith("KOSPI") ? "KOSPI" : mkt.startsWith("KOSDAQ") ? "KOSDAQ" : null;
    if (!market) continue; // 코넥스 제외
    const code = String(r.ISU_SRT_CD || "").trim();
    if (!code) continue;
    out.push([code, String(r.ISU_CD || "").trim(), String(r.ISU_ABBRV || r.ISU_NM || "").trim(), market, num(r.LIST_SHRS)]);
  }
  if (out.length < 1000) throw new Error(`KRX 종목 목록이 비정상적으로 적습니다(${out.length}개).`);
  return out;
}
async function getStocks() {
  return (await cached(STOCKS_KEY, STOCKS_FRESH_MS, "stocks", loadStocks)).data;
}

// 검색창용 가벼운 목록 [코드, 이름, 시장]
async function getStockList() {
  const s = await cached(STOCKS_KEY, STOCKS_FRESH_MS, "stocks", loadStocks);
  return { at: new Date(s.at).toISOString(), stocks: s.data.map(([c, , n, m]) => [c, n, m]) };
}

// ---------------------------------------------------------------------------
// 2. 주가 (Yahoo → KRX)
// ---------------------------------------------------------------------------
async function fetchYahooPrices(code, market) {
  const sym = `${code}.${market === "KOSPI" ? "KS" : "KQ"}`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`;
  const res = await fetchWithTimeout(url, { headers: { "User-Agent": YAHOO_UA } }, 7000);
  if (!res.ok) throw new Error(`Yahoo 응답 실패 (${res.status})`);
  const json = await res.json();
  const r = json?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const q = r?.indicators?.quote?.[0] || {};
  const bars = [];
  ts.forEach((t, i) => {
    const c = q.close?.[i];
    if (!Number.isFinite(c)) return;
    bars.push({ d: kstDateOfUnix(t), c, h: Number.isFinite(q.high?.[i]) ? q.high[i] : c, l: Number.isFinite(q.low?.[i]) ? q.low[i] : c });
  });
  if (bars.length < 5) throw new Error("Yahoo 일봉 데이터 없음");
  const meta = r.meta || {};
  const live = Number.isFinite(meta.regularMarketPrice) ? meta.regularMarketPrice : null;
  const liveDate = meta.regularMarketTime ? kstDateOfUnix(meta.regularMarketTime) : null;
  // 마지막 봉이 오늘(장중) 값이면 현재가로 덮어씁니다.
  const last = bars[bars.length - 1];
  if (live !== null && liveDate) {
    if (last.d === liveDate) { last.c = live; last.h = Math.max(last.h, live); last.l = Math.min(last.l, live); }
    else if (liveDate > last.d) bars.push({ d: liveDate, c: live, h: live, l: live });
  }
  return { bars, source: "Yahoo Finance", marketTime: meta.regularMarketTime || null };
}

async function fetchKrxPrices(isin) {
  const today = kstToday();
  const rows = await mdc("MDCSTAT01701", {
    isuCd: isin, strtDd: compact(addDays(today, -372)), endDd: compact(today), adjStkPrc: "2", adjStkPrc_check: "Y",
  }, 9000);
  const bars = rows.map((r) => ({
    d: expand(String(r.TRD_DD || "").replace(/\//g, "")),
    c: num(r.TDD_CLSPRC), h: num(r.TDD_HGPRC), l: num(r.TDD_LWPRC), mktcap: num(r.MKTCAP),
  })).filter((b) => b.d && Number.isFinite(b.c) && b.c > 0).sort((a, b) => (a.d < b.d ? -1 : 1));
  if (bars.length < 5) throw new Error("KRX 시세 추이 데이터 없음");
  bars.forEach((b) => { if (!Number.isFinite(b.h)) b.h = b.c; if (!Number.isFinite(b.l)) b.l = b.c; });
  return { bars, source: "KRX", marketTime: null };
}

function summarizePrices(p, shares) {
  const bars = p.bars;
  const last = bars[bars.length - 1];
  const prev = bars.length > 1 ? bars[bars.length - 2] : null;
  const high = bars.reduce((m, b) => (b.h > m.v ? { v: b.h, d: b.d } : m), { v: -Infinity, d: null });
  const low = bars.reduce((m, b) => (b.l < m.v ? { v: b.l, d: b.d } : m), { v: Infinity, d: null });
  const chg = prev ? last.c - prev.c : null;
  return {
    price: {
      last: last.c, asOf: last.d, prev: prev ? prev.c : null, chg,
      pct: prev ? (chg / prev.c) * 100 : null, source: p.source,
    },
    mktcap: Number.isFinite(shares) && shares > 0 ? Math.round(last.c * shares) : (last.mktcap || null),
    high52: Number.isFinite(high.v) ? { v: high.v, d: high.d, off: ((last.c / high.v) - 1) * 100 } : null,
    low52: Number.isFinite(low.v) ? { v: low.v, d: low.d, off: ((last.c / low.v) - 1) * 100 } : null,
    chart: bars.map((b) => [b.d, Math.round(b.c * 100) / 100]),
    ret: {
      m1: retOver(bars, 21), m3: retOver(bars, 63), ytd: retYtd(bars),
    },
  };
}
function retOver(bars, n) {
  if (bars.length <= n) return null;
  const a = bars[bars.length - 1 - n].c, b = bars[bars.length - 1].c;
  return ((b / a) - 1) * 100;
}
function retYtd(bars) {
  const y = bars[bars.length - 1].d.slice(0, 4);
  const base = [...bars].reverse().find((b) => b.d.slice(0, 4) < y);
  return base ? ((bars[bars.length - 1].c / base.c) - 1) * 100 : null;
}

// ---------------------------------------------------------------------------
// 3. 수급 (KRX 개별종목 투자자별 일별)
// ---------------------------------------------------------------------------
// 열(KRX 세부 투자자 순서, 2026-12-31 응답으로 확인 — 11개 합이 0):
//   1 금융투자 2 보험 3 투신 4 사모 5 은행 6 기타금융 7 연기금 등 8 기타법인 9 개인 10 외국인 11 기타외국인
//   기관 = 1~7 합, 외국인 = 10+11(외국인합계)
async function fetchFlows(isin) {
  const today = kstToday();
  const rows = await mdc("MDCSTAT02303", {
    isuCd: isin, strtDd: compact(addDays(today, -24)), endDd: compact(today),
    inqTpCd: "2", trdVolVal: "2", askBid: "3", money: "1",
  }, 9000);
  const v = (r, i) => num(r[`TRDVAL${i}`]) || 0;
  const days = rows.map((r) => ({
    d: expand(String(r.TRD_DD || "").replace(/\//g, "")),
    inst: [1, 2, 3, 4, 5, 6, 7].reduce((s2, i) => s2 + v(r, i), 0),
    other: v(r, 8), indiv: v(r, 9), foreign: v(r, 10) + v(r, 11),
  })).filter((x) => x.d && [x.inst, x.indiv, x.foreign].some((v) => v !== null))
    // 장중엔 오늘 줄이 0으로 오는 경우가 있어 모두 0인 날은 뺍니다.
    .filter((x) => [x.inst, x.indiv, x.foreign].some((v) => v))
    .sort((a, b) => (a.d < b.d ? 1 : -1))
    .slice(0, FLOW_DAYS);
  const sum = (k, n) => days.slice(0, n).reduce((s, x) => s + (x[k] || 0), 0);
  return {
    days,
    sum5: days.length >= 5 ? { foreign: sum("foreign", 5), inst: sum("inst", 5), indiv: sum("indiv", 5) } : null,
    sampleKeys: rows[0] ? Object.keys(rows[0]) : [],
  };
}

// ---------------------------------------------------------------------------
// 4. DART (고유번호 → 공시 목록 → IR·잠정실적 원문)
// ---------------------------------------------------------------------------
// DART 고유번호(corp_code)를 종목코드로 찾는 표. DART 공식 고유번호 파일(corpCode.xml, 3.6MB)은
// Vercel(미국 리전)에서 받으면 30초 안에 다 내려오지 않아서 쓰지 않습니다(2026-12-31 확인).
// 대신 정기공시(사업·반기·분기보고서) 목록에서 stock_code ↔ corp_code를 모읍니다. 상장사는 이 보고서를
// 반드시 내므로, 최근 180일(목록 API 한도 3개월이라 두 구간)을 보면 거의 전부 잡힙니다. 막 상장해서
// 정기보고서가 아직 없는 회사는 빠질 수 있고, 그때는 화면에 "공시를 찾지 못함"으로 나옵니다.
// 페이지 하나가 2초 안팎이라 동시에 받습니다. 전체 약 60페이지.
async function dartListPageRaw(params) {
  const qs = new URLSearchParams({ crtfc_key: DART_API_KEY, page_count: "100", ...params });
  const res = await fetchWithTimeout(`https://opendart.fss.or.kr/api/list.json?${qs}`, {}, 9000);
  if (!res.ok) throw new Error(`DART 목록 오류 (${res.status})`);
  const json = await res.json();
  if (json.status === "013") return { list: [], totalPage: 0 };
  if (json.status !== "000") throw new Error(`DART 목록 오류 (status ${json.status}): ${json.message || ""}`);
  const list = Array.isArray(json.list) ? json.list : json.list ? [json.list] : [];
  return { list, totalPage: Number(json.total_page) || 1 };
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
async function loadCorpMap(prev) {
  if (!DART_API_KEY) throw new Error("DART_API_KEY 없음");
  const t0 = Date.now();
  const today = kstToday();
  // 처음 만들 때는 두 구간(최근 0~89일, 90~179일), 갱신할 때는 최근 구간만 보고 예전 표에 덧붙입니다.
  const windows = [[addDays(today, -89), today]];
  if (!prev) windows.push([addDays(today, -179), addDays(today, -90)]);
  const queries = windows.flatMap(([bgn, end]) => ["Y", "K"].map((cls) => ({ bgn_de: compact(bgn), end_de: compact(end), corp_cls: cls, pblntf_ty: "A" })));
  const firsts = await Promise.all(queries.map((q) => dartListPageRaw({ ...q, page_no: "1" })));
  const rest = [];
  firsts.forEach((f, i) => { for (let pg = 2; pg <= f.totalPage; pg++) rest.push({ ...queries[i], page_no: String(pg) }); });
  let failed = 0;
  const pages = await mapLimit(rest, 10, (q) => dartListPageRaw(q).catch(() => { failed++; return { list: [] }; }));
  const map = { ...(prev || {}) };
  [...firsts, ...pages].forEach((pg) => pg.list.forEach((r) => {
    const sc = String(r.stock_code || "").trim();
    if (/^[0-9A-Z]{6}$/.test(sc) && r.corp_code) map[sc] = r.corp_code;
  }));
  console.log(`DART 고유번호 표 ${Object.keys(map).length}곳, ${1 + rest.length}페이지(실패 ${failed}), ${Date.now() - t0}ms`);
  if (Object.keys(map).length < 1000) throw new Error("DART 고유번호 표가 비정상적으로 작습니다.");
  return map;
}
async function getCorpCode(code) {
  const c = await cached(CORPMAP_KEY, CORPMAP_FRESH_MS, "corpmap", loadCorpMap);
  return c.data[code] || null;
}

const dartUrl = (no) => `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${encodeURIComponent(no)}`;

async function fetchDisclosures(corpCode) {
  const today = kstToday();
  const qs = new URLSearchParams({
    crtfc_key: DART_API_KEY, corp_code: corpCode, bgn_de: compact(addDays(today, -DISCLOSURE_DAYS)), end_de: compact(today),
    page_no: "1", page_count: "100",
  });
  const res = await fetchWithTimeout(`https://opendart.fss.or.kr/api/list.json?${qs}`, {}, 9000);
  if (!res.ok) throw new Error(`DART 목록 오류 (${res.status})`);
  const json = await res.json();
  if (json.status === "013") return [];
  if (json.status !== "000") throw new Error(`DART 목록 오류 (status ${json.status}): ${json.message || ""}`);
  const list = Array.isArray(json.list) ? json.list : json.list ? [json.list] : [];
  return list.map((r) => ({
    no: r.rcept_no, d: expand(r.rcept_dt), title: String(r.report_nm || "").replace(/\s+/g, " ").trim(),
    filer: r.flr_nm || "", url: dartUrl(r.rcept_no),
  })).sort((a, b) => (a.no < b.no ? 1 : -1));
}

async function fetchDocCells(rceptNo) {
  const res = await fetchWithTimeout(
    `https://opendart.fss.or.kr/api/document.xml?crtfc_key=${DART_API_KEY}&rcept_no=${encodeURIComponent(rceptNo)}`, {}, 8000);
  if (!res.ok) throw new Error(`DART 원문 오류 (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.slice(0, 2).toString("latin1") !== "PK") throw new Error("DART 원문 오류");
  return htmlCells(unzipEntries(buf).map((e) => decodeXml(e.data)).join("\n"));
}

const IR_TITLE = /기업설명회/;
const PRELIM_TITLE = /영업\(잠정\)실적/;
const AMEND_TITLE = /^\[(기재정정|첨부정정|첨부추가|정정)/;

async function buildEvents(list) {
  const ir = list.find((r) => IR_TITLE.test(r.title) && !AMEND_TITLE.test(r.title)) || list.find((r) => IR_TITLE.test(r.title));
  const prelim = list.find((r) => PRELIM_TITLE.test(r.title) && !/자회사/.test(r.title));
  const [irDoc, prelimDoc] = await Promise.allSettled([
    ir ? fetchDocCells(ir.no) : Promise.resolve(null),
    prelim ? fetchDocCells(prelim.no) : Promise.resolve(null),
  ]);
  const out = { ir: null, prelim: null };
  if (ir) {
    const p = irDoc.status === "fulfilled" && irDoc.value ? parseIr(irDoc.value) : {};
    out.ir = { filed: ir.d, title: ir.title, url: ir.url, date: p.date || null, time: p.time || null,
      purpose: p.purpose || "", isEarnings: !!p.isEarnings, period: p.period || null, upcoming: !!(p.date && p.date >= kstToday()) };
  }
  if (prelim) {
    const p = prelimDoc.status === "fulfilled" && prelimDoc.value ? parsePrelim(prelimDoc.value) : null;
    const pack = (v) => (v && Number.isFinite(v.cur) ? { cur: v.cur, prevY: v.prevY, yoy: Number.isFinite(v.prevY) && v.prevY > 0 ? ((v.cur / v.prevY) - 1) * 100 : null } : null);
    out.prelim = { filed: prelim.d, title: prelim.title, url: prelim.url, period: p ? p.period : null,
      revLabel: (p && p.revLabel) || "매출", revenue: p ? pack(p.revenue) : null, op: p ? pack(p.op) : null, net: p ? pack(p.net) : null };
  }
  return out;
}

async function fetchDart(code) {
  if (!DART_API_KEY) throw new Error("DART 키가 설정되어 있지 않습니다.");
  const corp = await getCorpCode(code);
  if (!corp) return { corpCode: null, disclosures: [], events: { ir: null, prelim: null } };
  const list = await fetchDisclosures(corp);
  const events = await buildEvents(list);
  return { corpCode: corp, disclosures: list.slice(0, DISCLOSURE_SHOW), totalDisclosures: list.length, events };
}

// ---------------------------------------------------------------------------
// 5. 한 장으로 합치기
// ---------------------------------------------------------------------------
// 진단용: 한 부분만 시간 재서 실행 (?view=quick&code=...&only=prices|flows|corp|dart)
async function probe(code, only) {
  const t0 = Date.now();
  const stocks = await getStocks();
  const row = stocks.find((r) => r[0] === code);
  const t1 = Date.now();
  let out;
  try {
    if (only === "prices") out = await fetchYahooPrices(code, row[3]).then((p) => ({ n: p.bars.length, last: p.bars[p.bars.length - 1] }));
    else if (only === "krxprices") out = await fetchKrxPrices(row[1]).then((p) => ({ n: p.bars.length, last: p.bars[p.bars.length - 1] }));
    else if (only === "flows") out = await fetchFlows(row[1]);
    else if (only === "corp") out = { corp: await getCorpCode(code) };
    else if (only === "listcount") {
      const res = {};
      await Promise.all(["Y", "K"].map(async (cls) => {
        const t = Date.now();
        const qs = new URLSearchParams({ crtfc_key: DART_API_KEY, bgn_de: compact(addDays(kstToday(), -89)), end_de: compact(kstToday()), corp_cls: cls, pblntf_ty: "A", page_no: "1", page_count: "100" });
        const r = await fetchWithTimeout(`https://opendart.fss.or.kr/api/list.json?${qs}`, {}, 15000);
        const txt = await r.text();
        const j = JSON.parse(txt);
        res[cls] = { ms: Date.now() - t, bytes: txt.length, total: j.total_count, pages: j.total_page, status: j.status };
      }));
      out = res;
    }
    else if (only === "rawflows") out = await mdc("MDCSTAT02303", { isuCd: row[1], strtDd: compact(addDays(kstToday(), -5)), endDd: compact(kstToday()), inqTpCd: "2", trdVolVal: "2", askBid: "3", money: "1" });
    else if (only === "dart") out = await fetchDart(code);
  } catch (err) { out = { error: err.message }; }
  return { row, stocksMs: t1 - t0, ms: Date.now() - t1, out };
}

async function getQuickView(code, { debug = false } = {}) {
  const stocks = await getStocks();
  const row = stocks.find((r) => r[0] === code);
  if (!row) {
    const err = new Error(`코스피·코스닥 종목 목록에 없는 코드예요: ${code}`);
    err.status = 404;
    throw err;
  }
  const [, isin, name, market, shares] = row;
  const errors = [];
  const pricePromise = fetchYahooPrices(code, market).catch((e) => {
    errors.push(`주가(Yahoo): ${e.message} → KRX로 대신`);
    return fetchKrxPrices(isin);
  });
  const [prices, flows, dart] = await Promise.allSettled([pricePromise, fetchFlows(isin), fetchDart(code)]);
  if (prices.status === "rejected") errors.push(`주가: ${prices.reason.message}`);
  if (flows.status === "rejected") errors.push(`수급: ${flows.reason.message}`);
  if (dart.status === "rejected") errors.push(`공시: ${dart.reason.message}`);
  const p = prices.status === "fulfilled" ? summarizePrices(prices.value, shares) : null;
  const f = flows.status === "fulfilled" ? flows.value : null;
  const out = {
    stock: { code, name, market, isin },
    ...(p || { price: null, mktcap: null, high52: null, low52: null, chart: [], ret: null }),
    flows: f ? { days: f.days, sum5: f.sum5 } : null,
    disclosures: dart.status === "fulfilled" ? dart.value.disclosures : null,
    events: dart.status === "fulfilled" ? dart.value.events : null,
    extras: {}, // 나중에 탐방노트 링크 등을 여기에 넣습니다.
    errors,
    sources: "주가 Yahoo Finance(실패 시 KRX) · 시총 = 현재가 × KRX 상장주식수 · 수급 KRX 정보데이터시스템(순매수 거래대금) · 공시 DART",
    updatedAt: new Date().toISOString(),
  };
  if (debug) out.debug = { flowKeys: f ? f.sampleKeys : null, dartTotal: dart.status === "fulfilled" ? dart.value.totalDisclosures : null };
  return out;
}

module.exports = { getStockList, getQuickView, probe };
