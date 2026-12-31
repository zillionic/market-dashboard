// api/cron-briefing.js
// -----------------------------------------------------------------------------
// Vercel Cron이 매일 아침 8시(KST) 자동 호출하는 함수 (스케줄은 vercel.json 참고).
// 국내는 신한투자증권·유안타증권·키움증권, 해외는 미래에셋증권 리서치
// 텔레그램 채널(KR_TELEGRAM_CHANNELS/US_TELEGRAM_CHANNELS 참고)의 최신 글을 읽어서
// Claude API로 종합 5줄 개조식 요약을 만들고, Upstash Redis에 저장합니다. 국내는
// 여러 소스를 종합하되 증권사별로 시각이 갈리는 이슈는 각각 대비해서 표시합니다.
//
// 필요한 환경변수 (Vercel 프로젝트 > Settings > Environment Variables):
//   ANTHROPIC_API_KEY         - console.anthropic.com에서 발급
//   UPSTASH_REDIS_REST_URL    - upstash.com 무료 Redis 콘솔에서 발급
//   UPSTASH_REDIS_REST_TOKEN  - 위와 동일한 곳에서 발급
//   CRON_SECRET                - 아무 긴 문자열이나 직접 정해서 등록.
//                                 (설정해두면 외부인이 이 URL을 직접 호출해서
//                                  API 비용을 낭비시키는 걸 막아줍니다.
//                                  처음 테스트할 땐 일부러 안 넣고 브라우저로
//                                  직접 열어봐도 됩니다.)
//   NOTION_API_KEY             - notion.so/my-integrations에서 발급한 Integration Secret
//   NOTION_PAGE_ID              - 노션 페이지 URL의 32자리 ID 부분
//   NOTION_ANCHOR_BLOCK_ID      - 페이지 맨 위에 만들어둔 구분선 블록의 ID
//                                 (이 셋 중 하나라도 없으면 노션 업데이트는 조용히 건너뜁니다)
//   FRED_API_KEY                - fred.stlouisfed.org/docs/api/api_key.html 에서 무료 발급
//                                 (없으면 매크로 캘린더 갱신만 조용히 건너뜁니다)
//   FINNHUB_API_KEY              - finnhub.io/register 에서 무료 발급 (개인용, 분당 60콜)
//                                 (없으면 실적 캘린더 갱신만 조용히 건너뜁니다)
//   DART_API_KEY                 - opendart.fss.or.kr 에서 무료 발급(개인, 즉시 이메일 발급)
//                                 (없으면 노션 "개별 종목 및 이슈"의 공시 요약과 대시보드
//                                  "공시" 탭 갱신만 조용히 건너뜁니다)
//   NAVER_CLIENT_ID               - NAVER API HUB(console.ncloud.com > NAVER API HUB >
//   NAVER_CLIENT_SECRET             "뉴스" API 신청)에서 무료 발급(하루 25,000건).
//                                 2026-07-31부로 예전 개발자센터(developers.naver.com)
//                                 신규 발급이 막혀서 NCP 콘솔 경로로 받아야 합니다 — 요금은
//                                 그대로 무료입니다. (둘 중 하나라도 없으면 대시보드 "뉴스"
//                                 탭의 국내 뉴스만 조용히 건너뜁니다. FINNHUB_API_KEY
//                                 미설정 시 해외 뉴스도 마찬가지로 건너뜁니다)
//
// 휴일 처리: 요일과 무관하게 매일 시도하되, 국내·해외 각각 그날 텔레그램
// 채널에서 실제로 새 원문을 찾았는지로 독립 판단합니다. 못 찾으면(주말·공휴일
// 등) 그 시장만 Upstash에 저장된 기존 값을 그대로 유지하고, 다른 시장은
// 정상 갱신됩니다 — 국내 공휴일에 미국 시황·지수까지 같이 멈추던 문제를
// 막기 위한 설계입니다(옛날엔 "국내 기준 주말/공휴일이면 전체 스킵"하는
// 단일 게이트가 있었는데, 미국은 정상 개장한 날에도 같이 멈춰서 없앴습니다).
// -----------------------------------------------------------------------------

// 외부 API 하나가 응답 없이 멈추면(타임아웃 없는 fetch는 Node에서 응답이 올 때까지
// 무한정 대기) 이 함수 전체(maxDuration 60초)가 그대로 타임아웃으로 죽어서, 이번
// 실행에서 다루는 모든 데이터(국내/해외 시황·지수·업종·캘린더)가 통째로 갱신
// 안 되는 사고가 실제로 있었습니다(2026-08-18 아침 크론, FUNCTION_INVOCATION_TIMEOUT).
// 모든 외부 호출에 AbortController 기반 타임아웃을 걸어서, 하나가 멈춰도 그 호출만
// 실패 처리되고(대부분 이미 try/catch로 감싸져 있어 기존 값 유지로 폴백) 나머지는
// 계속 진행되게 합니다. (다른 api/*.js에도 동일 로직이 필요해 ../lib로 공유)
const { fetchWithTimeout } = require("../lib/fetchWithTimeout");
const { callClaude, callClaudeJsonArray, stripJsonFence, MODEL_MAIN, MODEL_LIGHT } = require("../lib/claude");
const { redisGet, redisSet, redisCommand } = require("../lib/upstash");
// 날짜별 아카이브(지난 시황 다시 보기) — 저장 구조·국내 업종 다음 날 채우기는 lib/archive.js 참고.
const { captureLiveResponses, runArchiveStep } = require("../lib/archive");
const { notionSkipReason } = require("../lib/notionSchedule");
const { addUsEarningsComments } = require("../lib/usEarningsComments");

// vercel.json의 maxDuration(초 단위)과 반드시 일치시켜야 하는 값. 아래 시간 예산
// 가드가 이 값을 기준으로 "지금 노션 단계를 시작해도 안전한지"를 판단합니다.
const FUNCTION_MAX_DURATION_MS = 60000;

// 노션 단계(공시 요약·시장 섹션·종목 이슈 3개 Claude 호출을 병렬로 실행 후 노션에
// 기록)는 이미 redisSet("briefing:latest")로 대시보드 데이터가 저장된 "이후"에
// 실행되는 부가 단계라, 이 단계가 느려지거나 실패해도 대시보드 자체는 멀쩡합니다.
// 하지만 이 단계가 maxDuration을 넘기면 Vercel이 함수 전체를 강제 종료시켜서
// (이미 보낸 res.status(200) 응답이 유실될 수 있음) 로그에는 "타임아웃 실패"로만
// 남고 실제로 데이터가 저장됐는지 헷갈리게 됩니다.
//
// ⚠️ 2026-08-19 실측: 셋을 전부 18초로 맞췄더니 시장 섹션(generateMarketSection,
// max_tokens 4096으로 셋 중 출력이 가장 큼)이 18초 안에 못 끝나서 "Notion 업데이트
// 실패" 에러로 이어지는 게 실제로 확인됐습니다(노션은 이 3개가 전부 성공해야 완전한
// 노트가 되므로, 시장 섹션 하나만 실패해도 전체가 실패 처리됨). 출력 크기가 작은
// 나머지 둘(공시 요약 800·종목 이슈 1000 토큰)은 18초로 두고, 시장 섹션만 28초로
// 늘렸습니다.
const NOTION_DISCLOSURE_SUMMARY_TIMEOUT_MS = 18000;
const NOTION_MARKET_SECTION_TIMEOUT_MS = 28000;
const NOTION_STOCK_NEWS_TIMEOUT_MS = 26000; // callClaudeJsonArray 예산(1차 약 16초 + 재시도)

// ⚠️ 2026-08-19: 처음엔 이 값을 "셋 중 가장 긴 개별 타임아웃(28초) + notionInsertBlocks
// (10초)"로 계산했는데(=40초), 실제로 24655ms 경과 시점에 이미 "위험하다"고 판단해서
// 건너뛰는 일이 있었습니다. 개별 타임아웃은 "비정상적으로 느릴 때 강제로 끊는 상한선"이지
// "평소에 실제로 걸리는 시간"이 아닌데, 이 값을 그대로 예산에 써서 지나치게 보수적으로
// 건너뛰고 있었던 것입니다(정상 소요 20~25초짜리 실행도 위험하다고 오판). 3개 Claude
// 호출이 보통 상한까지 다 채우지 않고 그보다 훨씬 빨리 끝난다는 점을 반영해서, 평소
// 실제로 걸리는 시간에 가까운 값으로 낮췄습니다 — 그래도 진짜로 많이 지연된 실행
// (elapsed 35초 이상)에서는 여전히 건너뛰어서 최소한의 안전판 역할은 유지합니다.
const NOTION_STAGE_ESTIMATED_MS = 25000;

// ============================================================================
// 지수 추이 히스토리 — 대시보드 스파크라인용으로 매일 종가를 누적 저장합니다
// ============================================================================
const HISTORY_MAX_DAYS = 20;

// 같은 날짜로 다시 실행되면(재시도 등) 새 값으로 덮어쓰고 중복 추가하지 않습니다.
async function appendIndexHistory(historyKey, dateStr, close) {
  if (!dateStr || !Number.isFinite(close)) return;
  let history = [];
  try {
    history = (await redisGet(`history:${historyKey}`)) || [];
  } catch (err) {
    console.warn(`히스토리 조회 실패 (${historyKey}), 빈 배열로 새로 시작:`, err);
  }
  const idx = history.findIndex((h) => h.date === dateStr);
  if (idx >= 0) history[idx] = { date: dateStr, close };
  else history.push({ date: dateStr, close });
  history = history.slice(-HISTORY_MAX_DAYS);
  await redisSet(`history:${historyKey}`, history);
}

// Yahoo Finance에서 오늘자 지수/환율 종가를 직접 가져옵니다.
// (예전엔 같은 배포의 /api/kr-indices, /api/us-indices를 VERCEL_URL로 다시 호출하는
//  방식이었는데, Vercel Deployment Protection이 이런 서버 대 서버 내부 요청을 로그인
//  페이지로 가로채면서 JSON 파싱이 "Unexpected token '<'"로 조용히 실패해 히스토리가
//  전혀 안 쌓이는 문제가 있었습니다. 외부 API를 직접 호출하면 이 문제와 무관해집니다.)
async function fetchYahooQuote(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
  }, 8000);
  if (!res.ok) throw new Error(`Yahoo Finance 응답 실패 (${symbol}, ${res.status})`);
  const json = await res.json();
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) throw new Error(`Yahoo Finance 데이터 없음: ${symbol}`);
  return { close: Number(meta.regularMarketPrice.toFixed(2)), regularMarketTime: meta.regularMarketTime || null };
}

async function fetchIndexCloses() {
  const [kospi, kosdaq, usdkrw, sp500, nasdaq, dow] = await Promise.all([
    fetchYahooQuote("^KS11"),
    fetchYahooQuote("^KQ11"),
    fetchYahooQuote("KRW=X"),
    fetchYahooQuote("^GSPC"),
    fetchYahooQuote("^IXIC"),
    fetchYahooQuote("^DJI"),
  ]);
  const krAsOfDate = kospi.regularMarketTime
    ? new Date(kospi.regularMarketTime * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" })
    : null;
  const usAsOfDate = sp500.regularMarketTime
    ? new Date(sp500.regularMarketTime * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" })
    : null;
  return {
    kr: { asOfDate: krAsOfDate, kospi, kosdaq, usdkrw },
    us: { asOfDate: usAsOfDate, sp500, nasdaq, dow },
  };
}

// ============================================================================
// 매크로 캘린더 — FRED(세인트루이스 연준)의 공식 발표 일정 API에서 다음 7일치를
// 가져옵니다. FRED는 500개가 넘는 release를 관리해서 그대로 쓰면 지엽적인
// 발표까지 다 뜨므로, 시장에 영향이 큰 지표 위주로 이름을 필터링합니다.
// ============================================================================
const FRED_API_KEY = process.env.FRED_API_KEY;

// release_name에 keyword가 포함되면(대소문자 무관) 통과시키고, 대시보드에는 원문 대신
// 한국에서 통용되는 이름(ko)으로 표시합니다. 새 지표를 더 보고 싶으면 이 목록에
// { keyword, ko, periodOffset } 한 줄만 추가하면 필터링·한글 표시명·데이터 기준월이
// 동시에 적용됩니다.
//
// periodOffset: 발표월 대비 실제 데이터가 몇 달 전 것인지 (예: 8월에 발표하는 7월 소매판매는 -1).
// 미국 월간 지표는 거의 다 "발표 전월" 데이터를 다루는 관행이라 -1이 기본값입니다.
//   - 예외 1) 소비자신뢰지수는 그 달 설문을 그 달에 바로 발표하는 실시간 서베이라 0.
//   - 예외 2) GDP는 분기 데이터라 "몇 월"로 표기하는 게 오히려 헷갈려서 null(표기 생략).
//
// seriesId/units: 발표 당일이면 FRED series/observations에서 발표치·직전치를 같이
// 가져옵니다. units는 FRED가 서버에서 계산해주는 변환 방식이라 우리가 직접 전년비·
// 전월비를 계산할 필요가 없습니다 (pc1=전년비%, pch=전월비%, chg=전월 대비 절대 변화량,
// lin=원값 그대로). ISM처럼 FRED에 원본 시리즈가 없는 지표는 seriesId를 비워둡니다
// (컨센서스/예상치는 FRED에 아예 없는 데이터라 나중에 다른 소스가 필요합니다).
//
// units는 우선순위 배열입니다 — 시장은 보통 전월비(MoM)에 더 민감하게 반응하므로 MoM을
// 먼저 시도하고, 그 값이 없으면(결측치 등) 그다음 후보인 전년비(YoY)로 넘어갑니다.
// 실제로 쓰인 후보의 period("MoM"/"YoY"/"QoQ")를 대시보드에 함께 표시합니다.
const MACRO_RELEASES = [
  { keyword: "Employment Situation", ko: "미국 고용보고서", periodOffset: -1, seriesId: "PAYEMS",
    units: [{ param: "chg", displayFormat: "jobsChg", period: "MoM" }] },
  { keyword: "Consumer Price Index", ko: "미국 소비자물가지수(CPI)", periodOffset: -1, seriesId: "CPIAUCSL",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Producer Price Index", ko: "미국 생산자물가지수(PPI)", periodOffset: -1, seriesId: "PPIACO",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Personal Income and Outlays", ko: "미국 개인소득·지출(PCE 물가)", periodOffset: -1, seriesId: "PCEPI",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Advance Monthly Sales for Retail", ko: "미국 소매판매", periodOffset: -1, seriesId: "RSAFS",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  // exact: FRED에는 "Debt to Gross Domestic Product Ratios"·"Gross Domestic Product by Industry"·
  // "~ by State"처럼 이름에 GDP가 들어간 다른 release가 같은 날 함께 올라와서, 부분 일치로 찾으면
  // 대시보드에 "미국 GDP"가 4번 겹쳐 떴습니다(2026-12-23 실제 확인). 원문명이 정확히 같은 것만 씁니다.
  { keyword: "Gross Domestic Product", exact: true, ko: "미국 GDP(국내총생산)", periodOffset: null, seriesId: "A191RL1Q225SBEA",
    units: [{ param: "lin", displayFormat: "pct", period: "QoQ" }] }, // 분기 데이터라 MoM/YoY 대신 전기비(연율)
  { keyword: "Industrial Production", ko: "미국 산업생산·설비가동률", periodOffset: -1, seriesId: "INDPRO",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Housing Starts", ko: "미국 주택착공건수", periodOffset: -1, seriesId: "HOUST",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Existing Home Sales", ko: "미국 기존주택판매", periodOffset: -1, seriesId: "EXHOSLUSM495S",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "New Residential Sales", ko: "미국 신규주택판매", periodOffset: -1, seriesId: "HSN1F",
    units: [{ param: "pch", displayFormat: "pct", period: "MoM" }, { param: "pc1", displayFormat: "pct", period: "YoY" }] },
  { keyword: "Consumer Confidence", ko: "미국 소비자신뢰지수", periodOffset: 0, seriesId: "UMCSENT",
    units: [{ param: "lin", displayFormat: "index", period: null }] }, // 지수 레벨이라 MoM/YoY 표시 대상 아님
  { keyword: "ISM", ko: "미국 ISM 제조업·서비스업 지수", periodOffset: -1, seriesId: null, units: [] },
];
// FRED의 "FOMC Press Release"·"H.15 Selected Interest Rates"는 실제 회의 일정이 아니라
// 영업일마다(주말 포함으로 뜨는 경우도 있음) 갱신되는 시리즈라서 일부러 제외했습니다.
// FOMC 회의 자체는 정책 결정이라 FRED "release"로 잡히지 않아 이 소스로는 가져올 수 없습니다.

function nyDateStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // "YYYY-MM-DD"
}

// 매크로/실적 캘린더 둘 다 "지난 영업일부터" 보여주기 위한 기준일 계산입니다. 어제가
// 토/일이면(월요일에 조회하는 경우 등) 계속 거슬러 올라가서 가장 최근 평일(금요일)을 찾습니다.
// TODO: 미국 공휴일까지 건너뛰려면 날짜 목록을 만들어서 같이 걸러주세요.
function previousBusinessDayStr() {
  for (let offset = -1; offset >= -3; offset--) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(d);
    if (weekday !== "Sat" && weekday !== "Sun") {
      return d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    }
  }
  return nyDateStr(-1); // 이론상 도달하지 않음(3일 연속 주말일 수 없음)
}

// releaseDate("YYYY-MM-DD") 기준으로 offsetMonths만큼 이전 달을 "(N월)" 형태로 반환합니다.
function periodLabel(releaseDate, offsetMonths) {
  if (offsetMonths === null || offsetMonths === undefined) return "";
  const d = new Date(releaseDate + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + offsetMonths);
  return `(${d.getUTCMonth() + 1}월)`;
}

// 최신 관측치(발표치)와 그 직전 관측치(직전치)를 가져옵니다. units는 FRED가 서버에서
// 미리 계산해주는 변환이라, 우리는 최근 2개 값만 받아서 그대로 쓰면 됩니다.
async function fetchFredObservations(seriesId, unitsParam) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(seriesId)}` +
    `&units=${unitsParam}&sort_order=desc&limit=2&file_type=json&api_key=${FRED_API_KEY}`;
  const res = await fetchWithTimeout(url, {}, 10000);
  if (!res.ok) throw new Error(`FRED series 조회 실패 (${seriesId}, ${res.status})`);
  const json = await res.json();
  const obs = (json.observations || []).filter((o) => o.value !== "."); // FRED는 결측치를 "."으로 표시
  return {
    actual: obs[0] ? Number(obs[0].value) : null,
    previous: obs[1] ? Number(obs[1].value) : null,
  };
}

// units 후보를 우선순위(MoM 먼저) 순서로 시도하다가, 발표치가 실제로 있는 첫 후보를 채택합니다.
async function fetchFredActualPrevious(seriesId, unitCandidates) {
  for (const candidate of unitCandidates) {
    const { actual, previous } = await fetchFredObservations(seriesId, candidate.param);
    if (actual !== null) return { actual, previous, displayFormat: candidate.displayFormat, period: candidate.period };
  }
  return { actual: null, previous: null, displayFormat: null, period: null };
}

function formatFredValue(value, displayFormat) {
  if (value === null || !Number.isFinite(value)) return null;
  if (displayFormat === "pct") return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
  if (displayFormat === "jobsChg") {
    const manMyeong = value / 10; // PAYEMS는 천 명 단위 → 만 명 단위로 변환
    return `${manMyeong >= 0 ? "+" : ""}${manMyeong.toFixed(1)}만명`;
  }
  if (displayFormat === "index") return value.toFixed(1);
  return String(value);
}

// FRED releases/dates 원본 목록을 (1) 우리가 추적하는 키워드와 매칭 → (2) 같은
// 날짜+원문명 중복 제거 → (3) "7일 창에 같은 release가 두 번 이상 뜨면 H.15류로
// 보고 통째로 제외"하는 안전장치, 순서로 거릅니다. 이 세 단계를 fetchMacroCalendar()
// (최종 결과만 필요)와 ?debugMacroRaw=1 진단(각 단계 결과를 다 보여줘서 "정말
// 발표가 없는 건지 vs 안전장치가 실수로 지운 건지" 구분) 양쪽에서 재사용합니다.
function matchAndFilterMacroReleases(rows) {
  // 원문 release_name으로 keyword를 찾아서, 필터 통과 여부와 한글 표시명(ko)을 동시에 얻습니다.
  const matched = rows
    .map((r) => {
      const name = (r.release_name || "").trim().toLowerCase();
      const hit = MACRO_RELEASES.find((m) => m.exact
        ? name === m.keyword.toLowerCase()
        : name.includes(m.keyword.toLowerCase())
      );
      return hit ? { date: r.date, rawName: r.release_name, ...hit } : null;
    })
    .filter(Boolean);

  // 같은 release가 같은 날 중복으로 들어오는 경우가 있어 (date+원문명) 기준으로 dedup.
  const seen = new Set();
  const deduped = [];
  for (const r of matched) {
    const key = `${r.date}|${r.rawName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
  }

  // 안전장치: 정상적인 월간·분기 지표는 7일짜리 창에 한 번만 뜹니다. 원문 release명 기준으로
  // 두 번 이상 나오면(H.15류처럼 매일·영업일마다 갱신되는 release) 통째로 제외합니다.
  // (한글 표시명이 아니라 원문 기준으로 세는 이유: 서로 다른 두 release가 우연히 같은
  //  한글명에 매핑되는 경우까지 "중복"으로 오판해 지워버리는 걸 막기 위함입니다.)
  const rawCounts = {};
  deduped.forEach((e) => { rawCounts[e.rawName] = (rawCounts[e.rawName] || 0) + 1; });
  const safe = deduped.filter((e) => rawCounts[e.rawName] === 1);
  const droppedBySafetyFilter = deduped.filter((e) => rawCounts[e.rawName] > 1);

  // 화면에는 한글 표시명으로 보이므로, 원문명이 달라도 같은 날 같은 표시명은 한 번만 둡니다
  // (부분 일치로 비슷한 release가 함께 걸려도 같은 줄이 여러 번 뜨지 않게 하는 안전망).
  // 원문명이 키워드와 정확히 같은 것을 우선 남깁니다.
  const byLabel = new Map();
  for (const e of safe) {
    const key = `${e.date}|${e.ko}`;
    const prev = byLabel.get(key);
    const isExact = (e.rawName || "").trim().toLowerCase() === e.keyword.toLowerCase();
    if (!prev || (isExact && !prev.isExact)) byLabel.set(key, { e, isExact });
  }
  const filtered = safe.filter((e) => byLabel.get(`${e.date}|${e.ko}`).e === e);
  const droppedAsSameLabel = safe.filter((e) => byLabel.get(`${e.date}|${e.ko}`).e !== e);

  return { matched, deduped, filtered, droppedBySafetyFilter, droppedAsSameLabel };
}

async function fetchMacroCalendar() {
  if (!FRED_API_KEY) return [];

  // 지난 영업일(전일, 주말이면 그 전 금요일)부터 오늘+5일까지 — 아침에 전일 발표 확인 +
  // 앞으로 한 주 확인을 둘 다 할 수 있게 합니다.
  const realtimeStart = previousBusinessDayStr();
  const todayStr = nyDateStr(0);
  const realtimeEnd = nyDateStr(5);
  const url = `https://api.stlouisfed.org/fred/releases/dates?api_key=${FRED_API_KEY}&file_type=json` +
    `&realtime_start=${realtimeStart}&realtime_end=${realtimeEnd}` +
    `&include_release_dates_with_no_data=true&sort_order=asc&limit=1000`;

  // ⚠️ 2026-08-19 ?debugMacro=1로 실제 확인: 이 호출(전체 release 300여 개를 훑어
  // include_release_dates_with_no_data=true·limit=1000으로 한 주치 조회하는 무거운
  // 쿼리)이 10초 안에 안 끝나서 타임아웃 → fetchMacroCalendar() 전체가 실패해서
  // 그날 매크로 캘린더 전체가 갱신 안 되고 이전 캐시(오래된 데이터)가 계속 남아있던
  // 문제가 있었습니다. FRED releases/dates가 이 쿼리 형태에서 종종 10초를 넘기는
  // 것으로 보여 여유를 뒀습니다 — 개별 발표치 조회(fetchFredObservations, 아래)는
  // 훨씬 가벼운 쿼리라 10초 그대로 둡니다.
  const res = await fetchWithTimeout(url, {}, 20000);
  if (!res.ok) throw new Error(`FRED API 오류 (${res.status}): ${await res.text().catch(() => "")}`);
  const json = await res.json();
  const rows = json.release_dates || [];

  const { filtered } = matchAndFilterMacroReleases(rows);

  // 오늘 이전(전일 포함) 이벤트는 "이미 발표됐을 수 있다"고 보고 FRED에서 발표치·직전치를
  // 같이 가져옵니다 (창이 지난 영업일부터 시작하니 오늘 하루만 볼 게 아니라 과거로 걸린 날짜
  // 전부 시도합니다). 내일 이후 이벤트는 아직 안 나온 데이터라 시도해봤자 의미가 없습니다.
  // 컨센서스(예상치)는 FRED에 아예 없는 데이터라 여기 포함되지 않습니다 — 나중에 다른 소스로
  // 보강할 부분입니다.
  const events = await Promise.all(filtered.map(async (e) => {
    // seriesId는 대시보드에서 지표명을 클릭했을 때 FRED 공식 시리즈 페이지
    // (fred.stlouisfed.org/series/{seriesId})로 연결하는 데 씁니다. ISM처럼
    // FRED에 원본 시리즈가 없는 지표는 seriesId가 null이라 자연히 링크가 안 생깁니다.
    const item = { date: e.date, name: `${e.ko}${periodLabel(e.date, e.periodOffset)}`, seriesId: e.seriesId || null };
    if (e.date <= todayStr && e.seriesId) {
      try {
        const { actual, previous, displayFormat, period } = await fetchFredActualPrevious(e.seriesId, e.units);
        const actualStr = formatFredValue(actual, displayFormat);
        const previousStr = formatFredValue(previous, displayFormat);
        if (actualStr) item.actual = actualStr;
        if (previousStr) item.previous = previousStr;
        if (actualStr && period) item.period = period;
      } catch (err) {
        console.warn(`FRED 시리즈 조회 실패 (${e.seriesId}), 발표치 없이 진행:`, err);
      }
    }
    return item;
  }));

  events.sort((a, b) => a.date.localeCompare(b.date));
  return events;
}

// ============================================================================
// 실적 캘린더 — 이번 주(다음 7일) 실적 발표 예정인 S&P 500 종목만 추려서 보여줍니다.
// - S&P 500 구성종목: GitHub에 공개된 datasets/s-and-p-500-companies CSV를 매번 새로
//   받아옵니다(코드에 하드코딩하지 않음 — 종목 교체가 있어도 자동으로 반영됩니다).
// - 실적 일정·EPS 실적/컨센서스: Finnhub 무료 티어(finnhub.io, 개인용, 분당 60콜).
// - 시가총액: 역시 Finnhub(stock/profile2)에서 받아오는데, 매일 새로 부르면 호출이
//   너무 많아질 수 있어서 Upstash에 종목별로 캐싱해두고, 캐시에 아직 없는 종목만
//   (최대 MAX_NEW_MARKETCAP_LOOKUPS개) 그날 새로 조회합니다.
// ============================================================================
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;
const SP500_CONSTITUENTS_CSV_URL =
  "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv";

const GICS_SECTOR_KO = {
  "Information Technology": "IT",
  "Health Care": "헬스케어",
  "Financials": "금융",
  "Consumer Discretionary": "임의소비재",
  "Communication Services": "커뮤니케이션",
  "Industrials": "산업재",
  "Consumer Staples": "필수소비재",
  "Energy": "에너지",
  "Utilities": "유틸리티",
  "Real Estate": "부동산",
  "Materials": "소재",
};

// 이 데이터셋은 회사명에 쉼표가 들어갈 때만 따옴표로 감싸는 표준 CSV 형태라
// 아주 단순한 상태기반 파서로도 안전하게 분리할 수 있습니다.
function parseCsvLine(line) {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch === "," && !inQuotes) { cells.push(cur); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur);
  return cells;
}

async function fetchSp500Constituents() {
  const res = await fetchWithTimeout(SP500_CONSTITUENTS_CSV_URL, {}, 10000);
  if (!res.ok) throw new Error(`S&P 500 구성종목 조회 실패: ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split("\n");
  const header = parseCsvLine(lines[0]);
  const symbolIdx = header.indexOf("Symbol");
  const nameIdx = header.indexOf("Security");
  const sectorIdx = header.indexOf("GICS Sector");

  const map = {};
  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i]);
    const symbol = cells[symbolIdx];
    if (!symbol) continue;
    map[symbol] = { name: cells[nameIdx], sector: cells[sectorIdx] };
  }
  return map;
}

async function fetchFinnhubEarningsCalendar(fromStr, toStr) {
  const url = `https://finnhub.io/api/v1/calendar/earnings?from=${fromStr}&to=${toStr}&token=${FINNHUB_API_KEY}`;
  const res = await fetchWithTimeout(url, {}, 8000);
  if (!res.ok) throw new Error(`Finnhub 실적 캘린더 조회 실패: ${res.status}`);
  const json = await res.json();
  return json.earningsCalendar || [];
}

async function fetchFinnhubMarketCap(symbol) {
  const url = `https://finnhub.io/api/v1/stock/profile2?symbol=${encodeURIComponent(symbol)}&token=${FINNHUB_API_KEY}`;
  const res = await fetchWithTimeout(url, {}, 8000);
  if (!res.ok) throw new Error(`Finnhub 시총 조회 실패 (${symbol}): ${res.status}`);
  const json = await res.json();
  return Number.isFinite(json.marketCapitalization) ? json.marketCapitalization : null; // 단위: 백만 달러
}

const MAX_NEW_MARKETCAP_LOOKUPS = 30; // 캐시에 없는 신규 종목에 대해서만, 하루 최대 이만큼만 새로 조회

// persistMcapCache=false면 시총 캐시(earnings:marketcap)를 Redis에 쓰지 않습니다
// (?debugEarnings=1을 &save=1 없이 호출했을 때 "Upstash에 아무것도 안 씀"이 실제로
// 지켜지도록 — 예전엔 이 캐시만 조건 없이 항상 저장돼서 주석과 실제 동작이 달랐습니다).
async function fetchEarningsCalendar(persistMcapCache = true, range = null) {
  if (!FINNHUB_API_KEY) return [];

  // 매크로 캘린더와 같은 규칙: 지난 영업일(전일, 주말이면 그 전 금요일)부터 오늘+5일까지.
  // range({from,to})는 진단 주소에서 지난 실적 시즌을 점검할 때만 씁니다.
  const fromStr = range ? range.from : previousBusinessDayStr();
  const toStr = range ? range.to : nyDateStr(5);

  const [sp500Map, rawEntries, mcapCache] = await Promise.all([
    fetchSp500Constituents(),
    fetchFinnhubEarningsCalendar(fromStr, toStr),
    redisGet("earnings:marketcap").catch(() => null).then((v) => v || {}),
  ]);

  // S&P 500 구성종목만 남기고, 같은 종목이 여러 번 잡히면(드물게 있음) 첫 항목만 사용합니다.
  const seen = new Set();
  const filtered = [];
  for (const e of rawEntries) {
    if (!sp500Map[e.symbol]) continue;
    if (seen.has(e.symbol)) continue;
    seen.add(e.symbol);
    filtered.push(e);
  }

  // 시총 캐시에 없는 종목만, 하루 상한 안에서 새로 조회합니다(나머지는 다음날 자동으로 채워짐).
  // Finnhub 분당 60콜 한도 안에서 동시에 조회해서(최대 30개) 크론 실행 시간을 줄입니다
  // (예전엔 순차 호출이라 시총 조회만으로 최대 몇 초씩 걸렸습니다).
  const missing = filtered.filter((e) => !mcapCache[e.symbol]).slice(0, MAX_NEW_MARKETCAP_LOOKUPS);
  await Promise.all(missing.map(async (e) => {
    try {
      const mcap = await fetchFinnhubMarketCap(e.symbol);
      if (mcap !== null) mcapCache[e.symbol] = { value: mcap, updatedAt: new Date().toISOString() };
    } catch (err) {
      console.warn(`Finnhub 시총 조회 실패, 건너뜀 (${e.symbol}):`, err);
    }
  }));
  if (missing.length > 0 && persistMcapCache) {
    try { await redisSet("earnings:marketcap", mcapCache); } catch (err) { console.warn("시총 캐시 저장 실패:", err); }
  }

  const events = filtered.map((e) => {
    const info = sp500Map[e.symbol];
    return {
      date: e.date,
      symbol: e.symbol,
      name: info.name,
      sector: GICS_SECTOR_KO[info.sector] || info.sector,
      marketCap: mcapCache[e.symbol] ? mcapCache[e.symbol].value : null, // 단위: 백만 달러
      epsActual: Number.isFinite(e.epsActual) ? e.epsActual : null,
      epsEstimate: Number.isFinite(e.epsEstimate) ? e.epsEstimate : null,
      revenueActual: Number.isFinite(e.revenueActual) ? e.revenueActual : null,     // 단위: 달러
      revenueEstimate: Number.isFinite(e.revenueEstimate) ? e.revenueEstimate : null,
      hour: e.hour || null,
    };
  });

  events.sort((a, b) => a.date.localeCompare(b.date));
  return events;
}

// t.me/s/{channel} 미리보기 페이지에서 "오늘자로 보기에 안전한" 최신 글을 찾는
// 로직 + HTML 태그 제거·최근 N시간 판정 유틸은 api/kr-sector-reasons.js도 동일하게
// 필요해서 ../lib로 공유합니다(중복 구현 시 한쪽만 고쳐서 같은 버그가 재발하는 것을
// 막기 위함 — 2026-08-18 신선도 버그가 실제로 이렇게 두 파일에 중복돼 있었습니다).
const { stripHtml, isWithinLookbackHours } = require("../lib/textUtils");
const { fetchLatestPost, TELEGRAM_POST_LOOKBACK_HOURS } = require("../lib/telegramFreshPost");

// ============================================================================
// 시황 원문 소스 — 국내는 여러 증권사 리서치 채널을 종합합니다. 채널 하나가 그날
// 글 형식을 바꾸거나 응답이 없어도(휴가, 채널명 변경 등) 나머지 소스만으로 계속
// 진행되도록 Promise.allSettled로 개별 실패를 허용합니다.
//
// ⚠️ mustContainAll 키워드는 신한(shStrategy)·미래에셋(ehdwl)·유안타(tRadarnewsdesk)·
// 키움(KiwoomResearch) 채널 전부 ?debugRaw=1로 실제 확인됨. 새 채널을 추가할 땐
// 배포 후 ?debugRaw=1로 먼저 확인해주세요 — 메리츠증권·교보증권처럼 이 채널이 오늘
// 시황 형태 글 자체를 안 올렸거나(또는 전일 마감 시황을 다음날 올리는 등 발행
// 주기가 다르거나) 형식이 안 맞으면 자동으로 제외됩니다(위 fetchLatestPost 참고).
// ============================================================================
// 여러 증권사를 종합하니 시각 차이 비교 문장이 섞여 들어가 오히려 부자연스럽다는
// 피드백으로 신한투자증권 단독 소스로 되돌렸습니다.
const KR_TELEGRAM_CHANNELS = [
  { id: "shStrategy", firm: "신한투자증권" },
];
const US_TELEGRAM_CHANNELS = [
  { id: "ehdwl", firm: "미래에셋증권" },
];
const KR_RAW_KEYWORDS = ["코스피", "코스닥"];
const US_RAW_KEYWORDS = ["S&P", "나스닥"];

// 채널별 성공/실패 사유를 전부 담아 반환합니다(디버그용). 실제 소스로 쓸 것만
// 추리려면 onlySuccessful()을 거치세요.
async function fetchMarketSources(channels, mustContainAll) {
  const settled = await Promise.allSettled(channels.map((c) => fetchLatestPost(c.id, mustContainAll)));
  return channels.map((c, i) => {
    if (settled[i].status === "rejected") return { firm: c.firm, text: null, error: String(settled[i].reason) };
    if (settled[i].value === null) return { firm: c.firm, text: null, error: "오늘자 시황 형태 글을 찾지 못함(키워드 불일치)" };
    return { firm: c.firm, text: settled[i].value, error: null };
  });
}
function onlySuccessful(sources) {
  return sources.filter((s) => s.text);
}

// Claude 프롬프트에 넣을 "[증권사명]\n원문" 블록. 여러 소스일 때 Claude가 어느
// 내용이 어느 증권사 것인지 알아야 "시각이 갈리면 각각 표시"를 할 수 있습니다.
function formatSourcesBlock(sources) {
  return sources.map((s) => `[${s.firm}]\n${s.text}`).join("\n\n---\n\n");
}

async function summarize(sources, marketLabel) {
  const multi = sources.length > 1;
  const divergenceNote = multi
    ? ` 여러 증권사의 공통된 시각은 하나로 종합해서 쓰고, 같은 이슈에 대해 증권사별로 시각이 뚜렷하게 갈리는 부분이 있으면(업황 전망, 금리 영향 해석 등) "OO증권은 ~로 보는 반면 XX증권은 ~로 봄"처럼 구체적으로 대비해서 한 줄로 짚어주세요. 사소한 표현 차이까지 다 짚을 필요는 없고, 실제로 시각이 갈리는 중요한 지점만 다루면 됩니다.`
    : "";
  const prompt = `다음은 ${marketLabel} 시황을 다루는 증권사 리서치 텔레그램 채널${multi ? ` ${sources.length}곳` : ""}의 오늘자 글입니다.

${formatSourcesBlock(sources)}

이 내용을 참고해서 5줄 내외의 간결한 시황 요약을 작성해주세요.${divergenceNote}

스타일 규칙 (반드시 지켜주세요):
- 개조식(명사형 종결)으로 작성. 예: "고용 7만 건으로 컨센서스 6만 대비 상회" (O) / "고용이 7만 건으로 컨센서스 6만 대비 상회했습니다" (X)
- 각 줄은 <br> 태그로 구분해서 하나의 문자열로 작성 (예: "내용1<br>내용2<br>내용3<br>내용4<br>내용5")
- 핵심 수치와 종목명은 <strong>태그로 감싸서 강조
- 부연 설명이나 전제 문구 없이, 최종 결과 문자열만 출력하세요 (따옴표나 마크다운 코드블록도 넣지 마세요)`;

  // max_tokens 1000: 국내처럼 소스가 여러 곳(divergenceNote 포함)이면 "OO증권은 ~로 보는 반면
  // XX증권은 ~로 봄"류의 비교 문장까지 더해져서 5줄이어도 600으로는 가끔 중간에
  // 잘리는 문제가 실제로 있었습니다(예: 마지막 불릿이 "LG그룹(구광모·젠슨황 회동)"
  // 처럼 결과 없이 끊김). 에러 없이 "성공"으로 잡혀서 눈치채기 어려웠던 버그입니다.
  // 타임아웃 15초: 국내/해외 시황 생성(2단계)의 임계 경로라, 60초 함수 예산에 여유를
  // 남기려고 다른 Claude 호출(25초)보다 짧게 잡았습니다. 프롬프트가 작아서
  // (텔레그램 원문 몇 개) 정상적으론 몇 초면 끝납니다.
  const reply = await callClaude({ prompt, maxTokens: 1000, timeoutMs: 15000, model: MODEL_MAIN });
  return reply.text;
}

const US_MARKET_CLOSE_HOUR = 16; // 미국 정규장 마감 4:00pm ET (서머타임 여부와 무관하게 America/New_York 기준 시각으로 판단)

// 지금 크론은 UTC 22:30(vercel.json)에 돌아서 미국 정규장 마감(EST 21:00Z / EDT 20:00Z UTC)보다
// 항상 늦게 실행되니 이 체크가 걸릴 일이 원래는 없지만, 나중에 크론 시각이 바뀌어도 미국 업종
// 시황이 장중 값을 조용히 캡처하지 않도록 명시적으로 막아둡니다(국내 kr-sectors.js의
// candidateDates()와 같은 목적).
function isUsMarketClosedNow() {
  const nyNow = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = nyNow.getDay(); // 0=일 6=토
  if (day === 0 || day === 6) return true; // 주말은 이미 마감 상태
  return nyNow.getHours() >= US_MARKET_CLOSE_HOUR;
}

// KRX Open API에서 오늘 KOSPI 업종 TOP5/BOTTOM5를 직접 가져옵니다 (api/kr-sectors.js와
// 로직은 같지만, fetchIndexCloses()와 같은 이유로 자기 자신을 다시 호출하지 않습니다).
const KRX_AUTH_KEY = process.env.KRX_AUTH_KEY;
const KRX_KOSPI_ENDPOINT = "https://data-dbg.krx.co.kr/svc/apis/idx/kospi_dd_trd";
const KRX_EXCLUDE_NAME_KEYWORDS = [
  "코스피", "코스닥",
  "대형주", "중형주", "소형주",
  "200", "100", "50", "150",
  "고배당", "배당성장", "우량기업",
];

function isKrCompositeOrSizeIndex(name) {
  const trimmed = name.trim();
  if (trimmed === "코스피" || trimmed === "코스닥") return true;
  return KRX_EXCLUDE_NAME_KEYWORDS.some((kw) => trimmed.includes(kw));
}

function toBasDd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${dd}`;
}

const KR_MARKET_CLOSE_HOUR = 15;
const KR_MARKET_CLOSE_MINUTE = 30; // 코스피 정규장 마감 15:30 KST

// 오늘부터 하루씩 거슬러 올라가며 시도할 날짜 후보 목록 (주말은 건너뜀, KRX 데이터 처리 지연 대비).
// 업종 시황은 항상 "마감 기준"만 쓰므로, 오늘 장이 아직 안 끝났으면 오늘 날짜는 후보에서
// 빼고 전 거래일부터 찾습니다 (api/kr-sectors.js의 candidateDates()와 동일한 규칙).
function krxCandidateDates(maxDays = 7) {
  const nowKST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
  const marketClosedToday =
    nowKST.getHours() > KR_MARKET_CLOSE_HOUR ||
    (nowKST.getHours() === KR_MARKET_CLOSE_HOUR && nowKST.getMinutes() >= KR_MARKET_CLOSE_MINUTE);

  const d = nowKST;
  if (!marketClosedToday) d.setDate(d.getDate() - 1);

  const dates = [];
  while (dates.length < maxDays) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) dates.push(toBasDd(d));
    d.setDate(d.getDate() - 1);
  }
  return dates;
}

// ⚠️ 예전엔 최근 날짜부터 하나씩 순차로 시도(실패하면 다음 날짜)했는데, KRX가 그날
// 느리거나 응답이 없으면(각 호출 최대 8초) 최대 7번 × 8초 = 56초까지 순차로 쌓여서
// 크론 함수 전체(60초 예산)가 통째로 타임아웃나는 사고가 실제로 있었습니다
// (2026-08-18, #86의 개별 타임아웃을 넣은 뒤에도 재발). 후보 날짜를 전부 동시에
// 조회해서, 가장 느린 하나(최대 8초)로 전체 소요 시간을 묶습니다.
async function fetchKrSectors() {
  if (!KRX_AUTH_KEY) throw new Error("KRX_AUTH_KEY 환경변수가 설정되지 않았습니다.");

  const candidateDates = krxCandidateDates(7);
  const settled = await Promise.allSettled(candidateDates.map(async (basDd) => {
    const res = await fetchWithTimeout(`${KRX_KOSPI_ENDPOINT}?basDd=${basDd}`, { headers: { AUTH_KEY: KRX_AUTH_KEY } }, 8000);
    if (!res.ok) return [];
    const data = await res.json();
    return data.OutBlock_1 || [];
  }));

  // candidateDates는 최신순이므로, 그 순서 그대로 훑어서 데이터가 있는 첫 날짜를 채택합니다
  // (병렬로 돌았다고 응답이 먼저 온 걸 쓰면 더 오래된 날짜가 채택될 수 있어, 반드시
  // 원래 순서 기준으로 판단해야 "가장 최근 발표"라는 의미가 유지됩니다).
  let rows = [];
  for (const result of settled) {
    if (result.status === "fulfilled" && result.value.length > 0) { rows = result.value; break; }
  }
  if (rows.length === 0) throw new Error("최근 7일 이내 발표된 KRX 업종 데이터를 찾지 못했습니다.");

  const sectors = rows
    .filter((r) => r.IDX_NM && !isKrCompositeOrSizeIndex(r.IDX_NM))
    .map((r) => ({ name: r.IDX_NM.trim(), pct: Number(r.FLUC_RT), close: Number(r.CLSPRC_IDX) }))
    .filter((r) => !Number.isNaN(r.pct));
  sectors.sort((a, b) => b.pct - a.pct);

  return { top5: sectors.slice(0, 5), bottom5: sectors.slice(-5).reverse() };
}

// 업종 TOP5/BOTTOM5 각각에 대해 "왜 그렇게 움직였는지" 한 줄 이유를 Claude가 생성합니다.
// 텔레그램 원문에 그 업종을 구체적으로 다룬 내용이 있으면 원인→결과가 드러나는 풍부한
// 한 줄로, 없어서 업종 특성으로 추정한 경우엔 지금까지처럼 짧게 — 근거의 양에 따라
// 길이를 다르게 하도록 프롬프트에 명시합니다(원래는 항상 15~25자로 고정해서, 원문에
// 좋은 근거가 있어도 다 못 쓰고 잘려나간다는 피드백을 받았습니다).
async function generateSectorReasons(sources, sectors, marketLabel, budgetMs = SECTOR_REASONS_BUDGET_MS) {
  if (sectors.length === 0) return [];

  const sectorList = sectors.map((s) => `- ${s.name} (${s.pct > 0 ? "+" : ""}${s.pct}%)`).join("\n");
  const prompt = `다음은 오늘 ${marketLabel} 시황을 다루는 증권사 리서치 텔레그램 채널의 오늘자 글입니다.

${formatSourcesBlock(sources)}

아래는 오늘 실제로 상승·하락 상위로 집계된 업종 목록입니다. 각 업종별로 왜 그런 움직임을 보였는지 개조식(명사형 종결)으로 한 줄 이유를 작성해주세요. 원문에 담긴 근거의 구체성에 따라 길이를 다르게 하세요:
- 원문에 그 업종을 구체적으로 다룬 내용(원인이 된 사건·수치·발언·다른 종목이나 업종과의 연관 등)이 있으면, 그 내용을 살려 원인→결과가 논리적으로 이어지도록 30~45자 내외까지 풍부하게 쓰세요.
- 원문에 특별한 언급이 없어 업종 특성과 시황 전반만으로 추정하는 경우엔, 지금처럼 15~25자 내외로 간결하게만 쓰세요.
두 경우 모두 한 문장(한 줄)으로 끝내고, 여러 문장으로 나누지 마세요. 원문에 없는 내용을 지어내지 마세요.

업종 목록:
${sectorList}

아래 JSON 배열 형식으로만 출력하세요. 다른 설명, 마크다운 코드블록, 전제 문구 없이 JSON만 출력합니다:
[{"name":"업종명","reason":"이유"}, ...]`;

  // max_tokens 1400: 원문 근거가 풍부한 업종은 최대 45자까지 늘어날 수 있어(예전 15~25자
  // 고정 대비), 업종 10개(top5+bottom5) 전부 그런 경우까지 감안해 여유를 800→1400으로
  // 올렸습니다. 타임아웃 15초는 summarize()와 같은 이유(임계 경로, 프롬프트도 업종 10개
  // 이름·등락률 정도라 작음)입니다.
  // 2026-12-31: 생각이 켜진 채로 15초를 넘겨 해외 업종 이유가 전날 값으로 남았습니다.
  // 이제 생각을 끄고(짧은 형식 출력), 잘린 JSON은 닫힌 원소만 살리고, 예산 안에서 한 번 더 시도합니다.
  return callClaudeJsonArray({ prompt, maxTokens: 1400, budgetMs, label: "업종 이유", model: MODEL_MAIN });
}
// 해외 업종 이유 단계 시간 예산(1차 60% + 남은 시간 재시도). 시황 요약(15초)과 업종 지수 조회가
// 끝난 뒤에 이어지는 단계라, 합쳐도 60초 함수 한도 안에 넉넉히 들어오게 잡았습니다.
const SECTOR_REASONS_BUDGET_MS = 20000;

// S&P 500 공식 GICS 섹터 지수를 Yahoo Finance에서 직접 가져옵니다 (ETF 아님, 지수 자체).
// ⚠️ 이 심볼들(^SP500-XX)이 Yahoo에서 지금도 정상 작동하는지 직접 테스트는 못 해봤습니다.
// 배포 후 ?debugSectors=1 로 먼저 확인해주세요 — 심볼이 죽어있으면 그 업종만 조용히 빠집니다.
const US_SECTOR_INDEX_SYMBOLS = {
  "^SP500-45": "정보기술",
  "^SP500-40": "금융",
  "^SP500-35": "헬스케어",
  "^SP500-25": "임의소비재",
  "^SP500-30": "필수소비재",
  "^GSPE": "에너지",
  "^SP500-20": "산업재",
  "^SP500-15": "소재",
  "^SP500-55": "유틸리티",
  "^SP500-60": "부동산",
  "^SP500-50": "커뮤니케이션서비스",
};

async function fetchUsSectorIndices() {
  const symbols = Object.keys(US_SECTOR_INDEX_SYMBOLS);
  const settled = await Promise.allSettled(
    symbols.map(async (sym) => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`;
      const res = await fetchWithTimeout(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      }, 8000);
      if (!res.ok) throw new Error(`${sym} 응답 실패 (${res.status})`);
      const json = await res.json();
      const meta = json?.chart?.result?.[0]?.meta;
      if (!meta) throw new Error(`${sym} 데이터 없음`);
      const close = meta.regularMarketPrice;
      const prevClose = meta.chartPreviousClose ?? meta.previousClose;
      if (!Number.isFinite(close) || !Number.isFinite(prevClose)) throw new Error(`${sym} 필드 누락`);
      const pct = ((close - prevClose) / prevClose) * 100;
      return { name: US_SECTOR_INDEX_SYMBOLS[sym], pct: Number(pct.toFixed(2)) };
    })
  );

  const results = settled
    .filter((r) => r.status === "fulfilled")
    .map((r) => r.value);
  const failed = settled
    .map((r, i) => (r.status === "rejected" ? { symbol: symbols[i], error: String(r.reason) } : null))
    .filter(Boolean);

  if (results.length === 0) throw new Error("모든 섹터 지수 심볼이 실패했습니다: " + JSON.stringify(failed));

  results.sort((a, b) => b.pct - a.pct);
  return { top5: results.slice(0, 5), bottom5: results.slice(-5).reverse(), failed };
}

// ============================================================================
// 개별 종목 공시 요약 — DART(전자공시, opendart.fss.or.kr) 오픈 API로 그날 전체
// 시장 공시를 가져온 뒤, "시장에 영향 줄 만한 유형"만 기계적으로 1차 필터링하고
// 그 소수만 Claude로 최종 선별·한 줄 요약합니다.
//
// list.json 응답엔 공시유형 코드(pblntf_ty/pblntf_detail_ty)가 유상증자·자기주식·
// 합병 등을 전부 "B001 주요사항보고서" 하나로 뭉뚱그려서 줘서 코드만으로는 세부
// 구분이 안 됩니다 — 보고서 제목(report_nm) 키워드 매칭으로 구분합니다(공개된
// DART API 래퍼들도 공통적으로 쓰는 방식). 계약금액 등 숫자 데이터는 이 API에
// 아예 없어서(별도의 회사별 전용 API가 필요) 이번 버전에서는 제외했습니다.
// ============================================================================
const DART_API_KEY = process.env.DART_API_KEY;
const DART_LIST_ENDPOINT = "https://opendart.fss.or.kr/api/list.json";

// [라벨, 제목에 포함되면 "주목할 만함"으로 보는 정규식]. 새 유형을 더 잡고 싶으면
// 한 줄만 추가하면 됩니다.
const DART_NOTABLE_PATTERNS = [
  { label: "유상증자", pattern: /유상증자/ },
  { label: "무상증자", pattern: /무상증자/ },
  { label: "자기주식 취득", pattern: /자기주식.*취득/ },
  { label: "자기주식 처분", pattern: /자기주식.*처분/ },
  // "발행" 여부와 무관하게 사채 종류 키워드만 있으면 걸렸는데, 실제로는 "만기전취득"
  // (조기상환)ㆍ"재매각" 같은 발행과 반대되는 이벤트까지 전부 "발행"으로 잘못 분류되는
  // 문제가 있었습니다(예: "자기교환사채만기전취득결정"). 조기취득/상환/재매각 패턴을
  // 먼저 검사해서 우선 매칭되게 하고, 나머지만 "발행"으로 분류합니다.
  { label: "전환사채 조기취득·상환", pattern: /전환사채.*(만기전취득|조기상환|취득|상환)/ },
  { label: "전환사채 발행", pattern: /전환사채.*발행/ },
  { label: "신주인수권부사채 조기취득·재매각", pattern: /신주인수권부사채.*(만기전취득|조기상환|취득|재매각|매각)/ },
  { label: "신주인수권부사채 발행", pattern: /신주인수권부사채.*발행/ },
  { label: "교환사채 조기취득·상환", pattern: /교환사채.*(만기전취득|조기상환|취득|상환)/ },
  { label: "교환사채 발행", pattern: /교환사채.*발행/ },
  { label: "회사분할", pattern: /회사분할/ },
  { label: "회사합병", pattern: /회사합병|합병\s*결정/ },
  { label: "주식교환·이전", pattern: /주식교환|주식이전/ },
  { label: "영업양수도", pattern: /영업양수|영업양도/ },
  { label: "자산양수도", pattern: /자산양수|자산양도/ },
  { label: "타법인 지분 양수도", pattern: /타법인.*(양수|양도)/ },
  { label: "공급계약체결", pattern: /단일판매.*공급계약|공급계약체결/ },
  { label: "잠정실적", pattern: /잠정실적/ },
  { label: "손익구조 변경", pattern: /매출액.*변경|손익구조.*변경/ },
  { label: "부도·영업정지·회생절차", pattern: /부도발생|영업정지|회생절차|해산사유/ },
  { label: "소송", pattern: /소송/ },
  { label: "해외상장·상장폐지", pattern: /해외증권시장상장/ },
];

// [기재정정]/[첨부정정] 등은 원본 공시와 같은 사안에 대한 후속 정정일 뿐이라,
// 걸러내지 않으면 하나의 사건이 Claude 요약에 중복으로 들어갈 수 있습니다.
const DART_AMENDMENT_TITLE_PATTERN = /^\[(기재정정|첨부정정|첨부추가|정정신고)\]/;

// DART list.json은 한 번에 최대 100건씩만 주는데, 대시보드 "공시" 탭은 최근 1주일치를
// 가져와서 필터 없이 전체 시장 공시(하루 1천~2천 건)를 받으면 100페이지 안팎이 됩니다.
// 예전엔 이걸 한 페이지씩 순서대로 받다가 20초 예산에 걸려 앞쪽 11페이지만 담기는 일이
// 실제로 있었습니다(2026-12-30 아침 크론). 그래서 두 가지를 바꿨습니다.
//
// 1) 서버 쪽 필터로 받을 양 자체를 줄입니다. 우리가 보는 공시(유상증자·자기주식·
//    사채·합병·공급계약·잠정실적 등)는 DART 공시유형으로 B(주요사항보고)·I(거래소공시)·
//    E(기타공시: 자기주식 취득·처분 결과보고서 등)에만 있고, 시장도 코스피(Y)·코스닥(K)만
//    봅니다. 그래서 corp_cls × pblntf_ty 조합(2×3=6개)으로 나눠서 요청합니다 — 정기공시·
//    지분공시·펀드공시 같은 대량 유형을 아예 안 받습니다.
// 2) 조합마다 1페이지를 먼저 받아 total_page를 알아낸 뒤, 나머지 페이지는 동시에
//    (최대 DART_CONCURRENCY개씩) 받습니다.
//
// 그래도 예산(DART_PAGINATION_BUDGET_MS)을 넘기면 모은 것만 반환하되, 빠진 페이지 수를
// 경고로 남기고 결과에 complete:false를 표시합니다.
const DART_CORP_CLS_LIST = ["Y", "K"];
const DART_PBLNTF_TY_LIST = ["B", "I", "E"];
const DART_CONCURRENCY = 6;
const DART_PAGE_TIMEOUT_MS = 8000;
const DART_PAGINATION_BUDGET_MS = 25000;

function makeLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

async function fetchDartListPage(params, page, deadline) {
  const qs = new URLSearchParams({ crtfc_key: DART_API_KEY, ...params, page_no: String(page), page_count: "100" });
  const url = `${DART_LIST_ENDPOINT}?${qs}`;
  let lastErr;
  // 일시적 실패(타임아웃·5xx)는 예산 안에서 한 번만 다시 시도합니다.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (Date.now() > deadline) break;
    try {
      const res = await fetchWithTimeout(url, {}, Math.max(1000, Math.min(DART_PAGE_TIMEOUT_MS, deadline - Date.now())));
      if (!res.ok) throw new Error(`DART API 오류 (${res.status})`);
      const json = await res.json();
      if (json.status === "013") return { list: [], totalPage: 0 }; // 해당 조건 공시 없음(정상)
      if (json.status !== "000") {
        const err = new Error(`DART API 오류 (status ${json.status}): ${json.message || ""}`);
        err.fatal = true; // 키 오류·한도 초과 등은 다시 시도해도 같습니다.
        throw err;
      }
      const list = Array.isArray(json.list) ? json.list : json.list ? [json.list] : [];
      return { list, totalPage: Number(json.total_page) || 1, totalCount: Number(json.total_count) || list.length };
    } catch (err) {
      lastErr = err;
      if (err.fatal) throw err;
    }
  }
  throw lastErr || new Error("DART 예산 초과로 요청하지 못함");
}

// 반환: { rows, stats: [{corpCls, ty, totalPage, totalCount, fetchedPages, failedPages}], complete, elapsedMs }
async function fetchDartDisclosuresDetailed(bgnDe, endDe = bgnDe, opts = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + (opts.budgetMs || DART_PAGINATION_BUDGET_MS);
  const limit = makeLimiter(opts.concurrency || DART_CONCURRENCY);
  const combos = opts.combos || DART_CORP_CLS_LIST.flatMap((c) => DART_PBLNTF_TY_LIST.map((t) => ({ corp_cls: c, pblntf_ty: t })));

  const results = await Promise.all(combos.map(async (combo) => {
    const params = { bgn_de: bgnDe, end_de: endDe, ...combo };
    const stat = { corpCls: combo.corp_cls || "*", ty: combo.pblntf_ty || "*", totalPage: 0, totalCount: 0, fetchedPages: 0, failedPages: [] };
    let first;
    try {
      first = await limit(() => fetchDartListPage(params, 1, deadline));
    } catch (err) {
      if (err.fatal) throw err;
      stat.failedPages.push(1);
      stat.error = String(err.message || err);
      return { rows: [], stat };
    }
    stat.totalPage = first.totalPage;
    stat.totalCount = first.totalCount || 0;
    stat.fetchedPages = first.totalPage ? 1 : 0;
    let rows = first.list;
    // total_page가 비정상적으로 큰 경우를 막는 안전장치(실제로는 이보다 훨씬 적음).
    const lastPage = Math.min(first.totalPage, 100);
    const rest = [];
    for (let p = 2; p <= lastPage; p++) rest.push(p);
    const settled = await Promise.allSettled(rest.map((p) => limit(() => fetchDartListPage(params, p, deadline))));
    settled.forEach((s, i) => {
      if (s.status === "fulfilled") { rows = rows.concat(s.value.list); stat.fetchedPages++; }
      else { if (s.reason?.fatal) throw s.reason; stat.failedPages.push(rest[i]); }
    });
    return { rows, stat };
  }));

  // 같은 접수번호가 두 조합에 겹쳐 들어오는 일은 없어야 하지만, 혹시 몰라 중복 제거합니다.
  const seen = new Set();
  const rows = [];
  for (const r of results.flatMap((x) => x.rows)) {
    if (seen.has(r.rcept_no)) continue;
    seen.add(r.rcept_no);
    rows.push(r);
  }
  const stats = results.map((x) => x.stat);
  const missing = stats.reduce((n, s) => n + s.failedPages.length, 0);
  const complete = missing === 0;
  const elapsedMs = Date.now() - startedAt;
  if (!complete) {
    console.warn(`DART 공시 목록 일부 누락: ${missing}페이지를 못 받았습니다(${bgnDe}~${endDe}, ${elapsedMs}ms).`,
      JSON.stringify(stats.filter((s) => s.failedPages.length)));
  } else {
    console.log(`DART 공시 목록 ${rows.length}건 수집 완료(${bgnDe}~${endDe}, ${stats.reduce((n, s) => n + s.fetchedPages, 0)}페이지, ${elapsedMs}ms).`);
  }
  return { rows, stats, complete, elapsedMs };
}

async function fetchDartDisclosuresRaw(bgnDe, endDe = bgnDe) {
  const { rows } = await fetchDartDisclosuresDetailed(bgnDe, endDe);
  return rows;
}

// 기계적 1차 필터: 화이트리스트 유형만, 정정공시 제외, 같은 회사+같은 유형 하루 1건만.
// DART list.json이 주는 corp_cls(법인구분): Y=코스피(유가증권), K=코스닥,
// N=코넥스, E=기타(비상장 등). 코스피·코스닥 종목 공시만 다룹니다 — 코넥스·비상장
// 법인(외부감사 대상이라 DART엔 공시 의무가 있지만 대시보드가 다루는 시장이 아님)
// 공시가 섞여 들어오던 문제가 실제로 있었습니다.
const DART_LISTED_CORP_CLS = new Set(["Y", "K"]);

function filterNotableDisclosures(rows) {
  const seen = new Set();
  const result = [];
  // 같은 회사·같은 유형이 하루에 여러 건이면 첫 건만 남기므로, 어떤 건이 남을지가 받은
  // 순서에 따라 달라지지 않게 접수번호 역순(DART 목록 기본 순서와 같은 최신순)으로 정렬해 둡니다.
  rows = [...rows].sort((a, b) => String(b.rcept_no).localeCompare(String(a.rcept_no)));
  for (const r of rows) {
    if (!DART_LISTED_CORP_CLS.has(r.corp_cls)) continue;
    const title = (r.report_nm || "").trim();
    if (!title || DART_AMENDMENT_TITLE_PATTERN.test(title)) continue;
    const hit = DART_NOTABLE_PATTERNS.find((p) => p.pattern.test(title));
    if (!hit) continue;
    const dedupeKey = `${r.rcept_dt}|${r.corp_code}|${hit.label}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({ date: r.rcept_dt, corpName: r.corp_name, corpCode: r.corp_code, title, type: hit.label, rceptNo: r.rcept_no });
  }
  return result;
}

// 1차 필터를 통과한(보통 하루 수 건 수준) 후보만 Claude에 보내서, 그 중에서도 정말
// 중요한 것만 최종 선별하고 기존 "개별 종목 및 이슈" 스타일 한 줄로 요약합니다.
async function generateDisclosureSummaries(disclosures) {
  if (disclosures.length === 0) return [];

  const listText = disclosures.map((d) => `- [${d.type}] ${d.corpName}: ${d.title}`).join("\n");
  const prompt = `다음은 오늘 한국 상장기업들이 전자공시(DART)에 제출한 공시 중, 시장에 영향을 줄 수 있는 유형만 기계적으로 1차 필터링한 후보 목록입니다.

${listText}

이 중에서 실제로 시장/주가에 영향을 줄 만큼 중요한 것만 골라 개조식(명사형 종결)으로 한 줄 요약해주세요. 제목만으로 판단이 애매하면 회사명·유형을 참고해 합리적으로 판단하되, 절차적이거나 사소해 보이는 건 제외하세요. 최대 5개까지만 고르세요(전부 사소하면 빈 배열을 반환하세요).

아래 JSON 배열 형식으로만 출력하세요 (다른 설명, 마크다운 코드블록 없이):
[{"corpName":"회사명","summary":"한 줄 요약"}, ...]`;

  const reply = await callClaude({ prompt, maxTokens: 800, timeoutMs: NOTION_DISCLOSURE_SUMMARY_TIMEOUT_MS, label: "공시 요약", model: MODEL_LIGHT });
  const cleaned = stripJsonFence(reply.text);
  return JSON.parse(cleaned);
}

async function fetchAndSummarizeDisclosures(dateStr) {
  if (!DART_API_KEY) return [];
  const rawRows = await fetchDartDisclosuresRaw(dateStr);
  const notable = filterNotableDisclosures(rawRows);
  return generateDisclosureSummaries(notable);
}

function kstDateStrOffset(offsetDays) {
  const kst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
  kst.setDate(kst.getDate() + offsetDays);
  const y = kst.getFullYear(), m = String(kst.getMonth() + 1).padStart(2, "0"), d = String(kst.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

// 대시보드 "공시" 탭용 — 최근 1주일치를 기계적 1차 필터만 거쳐 전부 반환합니다
// (노션용과 달리 Claude 최종 선별은 안 함: 대시보드는 스크롤 가능한 목록이라
// 노션 노트 한 줄 길이 제약이 없고, 매일 조금씩 갱신되니 며칠 지켜보며
// 화이트리스트 자체를 다듬는 게 더 유용합니다). 최신 날짜가 먼저 오도록 정렬합니다.
async function fetchDisclosuresCalendar() {
  if (!DART_API_KEY) return [];
  const bgnDe = kstDateStrOffset(-7);
  const endDe = kstDateStrOffset(0);
  const rawRows = await fetchDartDisclosuresRaw(bgnDe, endDe);
  const notable = filterNotableDisclosures(rawRows);
  notable.sort((a, b) => b.date.localeCompare(a.date));
  return notable;
}

// ============================================================================
// 뉴스 — 국내는 네이버 뉴스 검색 API(고정 매크로 키워드)로, 해외는 Finnhub 일반
// 뉴스 피드로 후보를 모은 뒤, 둘 다 기계적으로 1차 필터링(최근 36시간·신뢰
// 언론사(국내만)·중복 제거)하고 그 후보군에서 Claude가 "오늘 정말 시장에
// 의미있는" 것만 최종 5개씩 골라줍니다(공시 파이프라인과 같은 철학 — 기계적
// 필터가 노이즈를 줄이고, Claude는 이미 걸러진 후보 중 최종 판단만 합니다).
// Claude는 후보 인덱스로만 선택하고 제목·링크·출처는 원문 그대로 씁니다(요약·
// 재구성 없음 — 실제 기사로 링크가 걸리는 헤드라인이라 왜곡 위험을 없애는 게
// 더 중요합니다).
// ============================================================================
// ⚠️ 2026-07-31부로 네이버 검색 API 신규 발급이 기존 개발자센터(openapi.naver.com)에서
// NAVER API HUB(NCP 콘솔)로 이관되어, 엔드포인트·인증 헤더가 예전과 다릅니다.
// (openapi.naver.com/v1/search/news.json + X-Naver-Client-Id/Secret 방식이 아니라
// naverapihub.apigw.ntruss.com/search/v1/news + X-NCP-APIGW-API-KEY-ID/KEY 방식.)
// 요금은 그대로 무료입니다(2027-01-25부터 하루 5,000건·초당 20건 한도) — NCP 콘솔 > NAVER API HUB에서 "뉴스"
// API를 신청하면 발급되는 Client ID/Secret을 아래 두 환경변수에 넣으면 됩니다.
const NAVER_CLIENT_ID = process.env.NAVER_CLIENT_ID;
const NAVER_CLIENT_SECRET = process.env.NAVER_CLIENT_SECRET;
const NAVER_NEWS_ENDPOINT = "https://naverapihub.apigw.ntruss.com/search/v1/news";

// 임의 종목명 전수 검색은 노이즈만 늘어나므로, 시장 전반에 영향 있는 고정
// 키워드로만 좁게 검색합니다. 더 넓히고 싶으면 이 배열에 키워드만 추가하세요.
const NAVER_NEWS_QUERIES = ["코스피", "코스닥", "원달러 환율"];

// 네이버 뉴스 검색은 "뉴스" 카테고리 전체가 대상이라 군소 매체·중복 송고 기사가
// 섞여 나옵니다. 주요 통신사·경제지 도메인만 화이트리스트로 통과시킵니다.
// (텔레그램 채널처럼, 새 도메인을 추가하면 ?debugNewsRaw=1로 실제 검색 결과에서
// 매칭되는 기사가 있는지 먼저 확인해주세요.)
const NEWS_TRUSTED_DOMAINS = [
  { domain: "yna.co.kr", name: "연합뉴스" },
  { domain: "hankyung.com", name: "한국경제" },
  { domain: "mk.co.kr", name: "매일경제" },
  { domain: "sedaily.com", name: "서울경제" },
  { domain: "edaily.co.kr", name: "이데일리" },
  { domain: "mt.co.kr", name: "머니투데이" },
  { domain: "news1.kr", name: "뉴스1" },
  { domain: "asiae.co.kr", name: "아시아경제" },
  { domain: "fnnews.com", name: "파이낸셜뉴스" },
  { domain: "newsis.com", name: "뉴시스" },
  { domain: "biz.chosun.com", name: "조선비즈" },
  { domain: "einfomax.co.kr", name: "연합인포맥스" },
];

const NEWS_LOOKBACK_HOURS = 36; // 하루 1번(아침) 크론이라 "오늘 0시부터"가 아니라 "최근 36시간"으로 봅니다.

function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

// 헤드라인 앞의 [속보]/[포토] 같은 태그·공백 차이만 다른 중복 기사를 걸러내기 위한 정규화.
function normalizeNewsTitle(title) {
  return title.replace(/^\[[^\]]*\]\s*/, "").replace(/\s+/g, "").toLowerCase();
}

// ⚠️ 2027-01-25 16:00 KST부터 네이버 검색 API(API HUB 뉴스 포함) 한도가 바뀝니다:
// display 최대 20, start 최대 181, sort=date(최신순) 미제공, total 최대 200,
// Client ID당 하루 5,000건·초당 20건. 그래서 예전처럼 "최신순 100건 한 번"으로 받지 않고,
// 기본 정렬(정확도순)로 20건씩 start=1,21,…,181까지 나눠 받은 뒤 아래에서 최근 36시간
// 기사만 남깁니다(바뀐 한도 안의 값이라 1/25 전에도 그대로 동작합니다).
// 하루 1번 크론 기준 검색어 3개 × 최대 10페이지 = 최대 30건/일로 5,000건 한도와 거리가 멉니다.
const NAVER_PAGE_SIZE = 20;      // 새 display 최대값
const NAVER_MAX_START = 181;     // 새 start 최대값 → 페이지 10개(1, 21, …, 181)
const NAVER_MAX_PER_SECOND = 10; // 초당 20건 한도의 절반만 씁니다
const NAVER_PAGE_TIMEOUT_MS = 6000;
const NAVER_TOTAL_BUDGET_MS = 20000; // 크론 전체 60초 한도 안에서 뉴스 단계가 오래 끌지 않게

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchNaverNewsPage(query, start) {
  const url = `${NAVER_NEWS_ENDPOINT}?query=${encodeURIComponent(query)}&display=${NAVER_PAGE_SIZE}&start=${start}`;
  const headers = {
    "X-NCP-APIGW-API-KEY-ID": NAVER_CLIENT_ID,
    "X-NCP-APIGW-API-KEY": NAVER_CLIENT_SECRET,
  };
  let res = await fetchWithTimeout(url, { headers }, NAVER_PAGE_TIMEOUT_MS);
  if (res.status === 429) { // 초당 한도 초과 → 1초 쉬고 한 번만 다시
    await sleep(1000);
    res = await fetchWithTimeout(url, { headers }, NAVER_PAGE_TIMEOUT_MS);
  }
  if (!res.ok) throw new Error(`네이버 뉴스 검색 실패 (${query}, start=${start}, ${res.status})`);
  const json = await res.json();
  return { items: json.items || [], total: Number(json.total) || 0 };
}

// 검색어마다 첫 페이지를 받아 total을 보고, 남은 페이지(최대 start=181)를 20건씩 받습니다.
// 초당 요청 수는 모든 검색어를 합쳐 NAVER_MAX_PER_SECOND 이하로 맞춥니다.
async function fetchNaverNewsAllPages(queries) {
  const deadline = Date.now() + NAVER_TOTAL_BUDGET_MS;
  const stats = queries.map((query) => ({ query, pages: 0, items: 0, total: null, errors: [] }));
  const items = [];
  const pending = queries.map((query, i) => ({ i, query, start: 1 }));

  while (pending.length && Date.now() < deadline) {
    const batch = pending.splice(0, NAVER_MAX_PER_SECOND);
    const batchStartedAt = Date.now();
    const settled = await Promise.allSettled(batch.map((j) => fetchNaverNewsPage(j.query, j.start)));
    settled.forEach((r, k) => {
      const job = batch[k];
      const st = stats[job.i];
      if (r.status !== "fulfilled") {
        st.errors.push(String(r.reason && r.reason.message || r.reason));
        return; // 첫 페이지가 실패하면 그 검색어는 다음 페이지를 요청하지 않습니다.
      }
      st.pages += 1;
      st.items += r.value.items.length;
      st.total = r.value.total;
      items.push(...r.value.items);
      // 첫 페이지에서 total을 알면 나머지 페이지(최대 181까지)를 한꺼번에 대기열에 넣어
      // 다음 묶음부터 병렬로 받습니다.
      if (job.start === 1 && r.value.items.length === NAVER_PAGE_SIZE) {
        const lastStart = Math.min(r.value.total, NAVER_MAX_START);
        for (let start = 1 + NAVER_PAGE_SIZE; start <= lastStart; start += NAVER_PAGE_SIZE) {
          pending.push({ i: job.i, query: job.query, start });
        }
      }
    });
    if (pending.length) {
      const wait = 1000 - (Date.now() - batchStartedAt);
      if (wait > 0) await sleep(wait);
    }
  }
  if (pending.length) {
    for (const j of pending) stats[j.i].errors.push(`시간 초과로 start=${j.start}부터 못 받음`);
  }
  return { items, stats };
}

async function fetchKrNewsCandidatesWithStats() {
  if (!NAVER_CLIENT_ID || !NAVER_CLIENT_SECRET) return { candidates: [], stats: [], failed: false };
  const { items, stats } = await fetchNaverNewsAllPages(NAVER_NEWS_QUERIES);
  const errorCount = stats.reduce((n, st) => n + st.errors.length, 0);
  if (errorCount) console.error("네이버 뉴스 검색 일부 실패:", JSON.stringify(stats.filter((st) => st.errors.length)));
  // 모든 검색어가 한 페이지도 못 받았으면 "뉴스 없음"이 아니라 "불러오기 실패"입니다.
  const failed = stats.length > 0 && stats.every((st) => st.pages === 0);

  const seen = new Set();
  const seenLinks = new Set();
  const candidates = [];
  for (const it of items) {
    const link = it.originallink || it.link;
    const domain = hostnameOf(link);
    const trusted = NEWS_TRUSTED_DOMAINS.find((t) => domain === t.domain || domain.endsWith(`.${t.domain}`));
    if (!trusted) continue;
    const pubDate = new Date(it.pubDate);
    if (!isWithinLookbackHours(pubDate, NEWS_LOOKBACK_HOURS)) continue;
    const title = stripHtml(it.title);
    const key = normalizeNewsTitle(title);
    if (seen.has(key) || seenLinks.has(link)) continue;
    seen.add(key);
    seenLinks.add(link);
    candidates.push({ title, source: trusted.name, link, pubDate: pubDate.toISOString() });
  }
  // 정확도순으로 받아서 순서가 시간순이 아니므로, 예전(최신순)처럼 최근 기사부터 정렬합니다.
  candidates.sort((a, b) => b.pubDate.localeCompare(a.pubDate));
  return { candidates, stats, failed };
}

async function fetchKrNewsCandidates() {
  return (await fetchKrNewsCandidatesWithStats()).candidates;
}

async function fetchFinnhubGeneralNews() {
  const url = `https://finnhub.io/api/v1/news?category=general&token=${FINNHUB_API_KEY}`;
  const res = await fetchWithTimeout(url, {}, 8000);
  if (!res.ok) throw new Error(`Finnhub 뉴스 조회 실패 (${res.status})`);
  const json = await res.json();
  return Array.isArray(json) ? json : [];
}

// Finnhub category=general은 "시장 뉴스"가 아니라 로이터 국제 와이어 전체(지정학·전쟁·
// 외교 등)를 그대로 줘서, 국내(검색어로 이미 관련성이 걸러지는 네이버)와 달리 관련성
// 필터가 전혀 없었습니다. 실제로 ?debugNews=1로 확인해보니 Claude가 "시장과 무관한 건
// 제외"하라고 해도 후보 풀에 진짜 시장 뉴스가 적어서 외교·군사 이슈까지 최종 5개에
// 섞여 들어오는 문제가 있었습니다. 헤드라인에 아래 키워드가 하나도 없으면 애초에
// 후보에서 제외해서, 국내처럼 "관련성 있는 후보만 Claude에게 넘기는" 구조로 맞춥니다.
const US_NEWS_KEYWORDS = [
  "stock", "shares", "equit", "market", "s&p", "nasdaq", "dow jones",
  "wall street", "fed", "federal reserve", "rate cut", "rate hike", "interest rate",
  "inflation", "cpi", "ppi", "gdp", "jobs report", "unemployment", "payroll",
  "earnings", "eps", "revenue", "guidance", "ipo", "merger", "acquisition",
  "buyback", "dividend", "tariff", "trade deal", "oil price", "crude", "opec",
  "treasury", "yield", "bond",
];
function isUsNewsRelevant(headline) {
  const lower = headline.toLowerCase();
  return US_NEWS_KEYWORDS.some((kw) => lower.includes(kw));
}

async function fetchUsNewsCandidates() {
  if (!FINNHUB_API_KEY) return [];
  const items = await fetchFinnhubGeneralNews();

  const seen = new Set();
  const candidates = [];
  for (const it of items) {
    if (!it.headline || !it.url || !Number.isFinite(it.datetime)) continue;
    if (!isUsNewsRelevant(it.headline)) continue;
    const pubDate = new Date(it.datetime * 1000);
    if (!isWithinLookbackHours(pubDate, NEWS_LOOKBACK_HOURS)) continue;
    const key = normalizeNewsTitle(it.headline);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ title: it.headline, source: it.source || "", link: it.url, pubDate: pubDate.toISOString() });
  }
  return candidates;
}

// 1차 필터를 통과한 후보(보통 국내·해외 각 수십 건 이내)를 Claude에 인덱스와 함께
// 보내서, 정말 중요한 것만 최종 5개씩 고르게 합니다. Claude는 제목을 다시 쓰지
// 않고 인덱스만 골라서 돌려주므로, 실제 기사 링크·제목·출처는 항상 원문 그대로
// 유지됩니다.
async function generateNewsSelections(krCandidates, usCandidates) {
  if (krCandidates.length === 0 && usCandidates.length === 0) return { kr: [], us: [] };

  const listText = (label, list) => list.length
    ? list.map((c, i) => `${label}-${i}: [${c.source}] ${c.title}`).join("\n")
    : "(후보 없음)";

  const prompt = `다음은 최근 신뢰 가능한 언론사 위주로 1차 필터링한 국내·해외 뉴스 헤드라인 후보입니다.

[국내 후보]
${listText("KR", krCandidates)}

[해외 후보]
${listText("US", usCandidates)}

이 중에서 실제로 시장에 영향을 줄 만큼 중요한 것만 국내·해외 각각 최대 5개씩 골라주세요. 같은 사안을 다루는 중복·유사 기사는 하나만, 단순 통계 재탕이나 시장과 무관한 사건은 제외하세요. 해외 후보는 미국 증시(S&P500·나스닥·다우)와 직접 관련되거나 미국 시장에 뚜렷한 영향을 주는 것만 고르고, 인도·중국·일본 등 다른 개별 국가 증시 소식은 미국 시장에 미치는 영향이 명시적으로 드러나지 않으면 제외하세요. 후보 인덱스(예: "KR-0")로만 답하고, 전부 사소하면 해당 배열은 비워도 됩니다.

아래 JSON 형식으로만 출력하세요 (다른 설명, 마크다운 코드블록 없이):
{"kr": ["KR-0", "KR-3", ...], "us": ["US-1", ...]}`;

  // max_tokens 4096: 후보가 국내만 60개를 넘기도 해서(다른 함수보다 입력이 훨씬 큼) 500으로는
  // 답변이 중간에 잘려 텍스트 블록 자체를 못 받는 경우가 실제로 있었습니다.
  // 인덱스만 고르는 작업이라 가벼운 모델(MODEL_LIGHT)로 충분합니다.
  const reply = await callClaude({ prompt, maxTokens: 4096, timeoutMs: 25000, label: "뉴스 선별", model: MODEL_LIGHT });
  const cleaned = stripJsonFence(reply.text);
  const picked = JSON.parse(cleaned); // { kr: ["KR-0", ...], us: ["US-1", ...] }

  const pickByIndex = (label, list, ids) => (ids || [])
    .map((id) => {
      const m = id.match(new RegExp(`^${label}-(\\d+)$`));
      return m ? list[Number(m[1])] : null;
    })
    .filter(Boolean);

  return {
    kr: pickByIndex("KR", krCandidates, picked.kr),
    us: pickByIndex("US", usCandidates, picked.us),
  };
}

// 대시보드 "뉴스" 탭용 — 국내·해외 각 최종 선별 결과를 하나의 목록으로 합쳐 반환합니다.
async function fetchNewsCalendar() {
  const [krResult, usCandidates] = await Promise.all([
    fetchKrNewsCandidatesWithStats(),
    fetchUsNewsCandidates(),
  ]);
  const krCandidates = krResult.candidates;
  const { kr, us } = await generateNewsSelections(krCandidates, usCandidates);
  const toEvent = (market) => (c) => ({
    date: c.pubDate.slice(0, 10),
    title: c.title,
    source: c.source,
    link: c.link,
    market,
  });
  const events = [...kr.map(toEvent("KR")), ...us.map(toEvent("US"))];
  events.sort((a, b) => b.date.localeCompare(a.date));
  // 네이버 검색이 통째로 실패한 날은 국내 뉴스가 조용히 비지 않도록 안내 한 줄을 맨 위에 둡니다.
  if (krResult.failed) {
    events.unshift({
      date: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10),
      title: "국내 뉴스를 불러오지 못했습니다 (네이버 검색 오류)",
      source: "알림",
      link: "",
      market: "KR",
      notice: true,
    });
  }
  return events;
}

// ============================================================================
// Notion 연동 — 매일 "시장" / "개별 종목 및 이슈" 항목을 노션 페이지 맨 위에 추가
// ============================================================================
const NOTION_API_KEY = process.env.NOTION_API_KEY;
const NOTION_PAGE_ID = process.env.NOTION_PAGE_ID;
const NOTION_ANCHOR_BLOCK_ID = process.env.NOTION_ANCHOR_BLOCK_ID;

// Notion 블록 ID는 대시(-) 포함 UUID 형식을 기대합니다. URL에서 복사한 값이
// 대시 없이 32자리로 오는 경우를 대비해 표준 형식으로 보정합니다.
function formatNotionId(id) {
  if (!id) return id;
  const hex = id.replace(/[^a-f0-9]/gi, "");
  if (hex.length !== 32) return id; // 이미 다른 형식이면 그대로 시도
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function notionInsertBlocks(children) {
  const pageId = formatNotionId(NOTION_PAGE_ID);
  const after = formatNotionId(NOTION_ANCHOR_BLOCK_ID);

  const res = await fetchWithTimeout(`https://api.notion.com/v1/blocks/${pageId}/children`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${NOTION_API_KEY}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ children, after }),
  }, 10000);

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Notion API 오류 (${res.status}): ${text}`);
  }
  return res.json();
}

function rt(text, bold = false) {
  return { type: "text", text: { content: text }, annotations: { bold } };
}

// "**굵게**" 마크다운이 섞인 문단을 Notion rich_text 배열로 변환합니다.
function parseBoldMarkdown(text) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
  return parts.map((p) => {
    const m = p.match(/^\*\*([^*]+)\*\*$/);
    return m ? rt(m[1], true) : rt(p, false);
  });
}

function heading2(text) {
  return { object: "block", type: "heading_2", heading_2: { rich_text: [rt(text)] } };
}
function heading3(text) {
  return { object: "block", type: "heading_3", heading_3: { rich_text: [rt(text)] } };
}
function paragraph(text) {
  return { object: "block", type: "paragraph", paragraph: { rich_text: parseBoldMarkdown(text) } };
}
function bullet(text) {
  return { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [rt(text)] } };
}

// 한쪽 시장 원문이 없는 날(국내만 휴장 등) 프롬프트 끝에 붙이는 안내. 둘 다 있으면 빈 문자열이라
// 평소 프롬프트는 예전과 똑같습니다.
function missingMarketNote(krSources, usSources) {
  if (krSources.length > 0 && usSources.length > 0) return "";
  const missing = krSources.length === 0 ? "국내" : "해외";
  return `\n\n※ 오늘은 ${missing} 시황 원문이 없습니다(휴장일 등). ${missing} 관련 항목은 빈 배열([])로 두고, 있는 원문만으로 작성하세요.`;
}

// 오늘의 "시장" 문단을 노트 스타일(국내/해외 굵게 리드인 + 서술형)로 생성합니다.
async function generateMarketSection(krSources, usSources) {
  const prompt = `아래는 오늘 국내·해외 시황을 다루는 증권사 리서치 텔레그램 채널 원문입니다.

[국내 시황 원문 — ${krSources.length}곳]
${formatSourcesBlock(krSources)}

[해외 시황 원문 — ${usSources.length}곳]
${formatSourcesBlock(usSources)}

이 내용을 참고해서, 매일 아침 운용팀 회의용으로 정리하는 "시장" 섹션을 작성해주세요. 대시보드용 5줄 요약보다 훨씬 자세하게, 등락 수치 나열이 아니라 "왜 그렇게 움직였는지" 배경과 논리 중심으로 불릿 형태로 작성합니다. 여러 증권사의 공통된 시각은 하나로 종합하고, 같은 이슈에 대해 증권사별로 시각이 뚜렷하게 갈리는 부분이 있으면 "OO증권은 ~로 보는 반면 XX증권은 ~로 봄"처럼 구체적으로 대비해서 다뤄주세요.

아래 예시 스타일 그대로 작성하세요 (실제 20260812 노트에서 발췌):

국내 예시:
- 개장은 지정학 리스크 심화, 미 국채금리·유가 상승, 뉴욕증시 기술주 약세 여파로 6,240선까지 밀리며 약세 출발
- 오후 들어 반도체 8월 수출 호조(약 100억 달러, YoY 155%)가 확인되며 메모리 가격 정점 통과 우려가 일부 완화
- 외국인·기관 동반 순매수(각각 446억·319억 원)에 힘입어 6,300선 재탈환, 개인은 724억 원 순매도
- 삼성전자 +4.13%, SK하이닉스 +0.35%로 반도체 대형주가 지수 견인
- 전일 급등했던 코스닥은 차익실현 매물에 상승폭 크게 둔화(+0.39%)

해외 예시:
- 미-이란 간 호르무즈 해협 재개 협상이 교착 국면에 빠지며(이란, 미군 철수·손해배상 요구) 유가가 배럴당 83달러 상회
- 유가 상승이 기술주 중심 매도 압력으로 이어지며 지수 2거래일 연속 하락
- 알파벳이 -2.9~3.6%대 급락하며 지수 낙폭 확대, 온홀딩은 실적 부진 가이던스로 20% 넘게 폭락
- 다음날 예정된 CPI 발표를 앞두고 리스크 회피 심리 부각
- 다만 샌디스크·SK하이닉스 ADR 등 메모리업체는 반등, 코어위브는 컨센서스 상회 실적에 애프터마켓 14% 상승

규칙:
- 개조식(명사형 종결), 각 불릿은 "왜 그런 흐름이 나왔는지" 인과관계·배경 설명 중심 (단순 "OO +X%" 나열 금지, 반드시 이유·맥락과 함께 서술)
- 등락 수치는 배경 설명을 뒷받침하는 용도로만 포함 (수치 자체가 불릿의 핵심이 되지 않게)
- 국내 정확히 5개, 해외 정확히 5개 불릿 (초과 금지). 각 불릿은 1문장 이내로 (대시보드 5줄 요약과 개수는 같게, 다만 등락 배경·이유는 대시보드보다 한 단계 더 자세히)
- 원문에 없는 내용은 지어내지 말 것
- 아래 JSON 형식으로만 출력 (다른 설명, 마크다운 코드블록 금지):
{"kr": ["불릿1", "불릿2", ...], "us": ["불릿1", "불릿2", ...]}${missingMarketNote(krSources, usSources)}`;

  // max_tokens 4096: 짧게 쓰라는 지시는 프롬프트로, 이 값은 잘림 방지용 여유분입니다.
  const reply = await callClaude({ prompt, maxTokens: 4096, timeoutMs: NOTION_MARKET_SECTION_TIMEOUT_MS, label: "시장 섹션", model: MODEL_MAIN });
  const cleaned = stripJsonFence(reply.text);
  try {
    return JSON.parse(cleaned); // { kr: [...], us: [...] }
  } catch (err) {
    throw new Error(`시장 섹션 JSON 파싱 실패: ${err.message} | stop_reason: ${reply.stopReason} | 응답 길이: ${cleaned.length} | 끝부분: ${cleaned.slice(-200)}`);
  }
}

// "개별 종목 및 이슈" 불릿 리스트 — 원문에 언급된 종목별 실적·공시·뉴스만 추립니다.
// (팀 내부 미팅/NDR 판단 내용은 원문에 없으므로 여기 포함되지 않습니다.)
async function generateStockNewsSection(krSources, usSources) {
  const prompt = `아래는 오늘 국내·해외 시황을 다루는 증권사 리서치 텔레그램 채널 원문입니다.

[국내 시황 원문 — ${krSources.length}곳]
${formatSourcesBlock(krSources)}

[해외 시황 원문 — ${usSources.length}곳]
${formatSourcesBlock(usSources)}

이 원문에서 "개별 종목별 실적 발표, 공시(공급계약·유상증자 등), 주가에 영향을 줄 만한 뉴스"만 뽑아서 불릿 목록으로 정리해주세요. 여러 채널에서 같은 뉴스가 중복으로 언급되면 한 번만 포함하세요. 아래 예시 스타일 그대로 작성하세요.

예시:
- KT, 2Q26 매출 6.7조(YoY 10%), 영업이익 6,483억(YoY -36%), 컨센서스 상회
- 메리츠금융지주 순이익 7,914억(YoY 7.3%) → 방어주 역할
- 코어위브 컨센서스 상회 실적 발표, 애프터마켓에서 14% 상승

규칙:
- 개조식(명사형 종결)
- 원문에 없는 내용(팀 내부 판단, 포트폴리오 비중 조절 등)은 절대 지어내지 말 것
- 원문에서 종목별 뉴스가 없으면 빈 배열([])을 반환
- 아래 JSON 배열 형식으로만 출력 (다른 설명, 마크다운 코드블록 금지):
["불릿 텍스트1", "불릿 텍스트2", ...]${missingMarketNote(krSources, usSources)}`;

  // 2026-12-31: 생각이 켜진 채 출력 한도 1000에 걸려 JSON이 잘렸고 노션 개별 종목 칸이 공시 한 줄만
  // 남았습니다. 생각을 끄고 한도를 늘리고, 잘려도 닫힌 줄까지는 씁니다. 시장 섹션(28초)과 병렬이라
  // 그보다 짧은 예산 안에서 재시도까지 끝냅니다.
  return callClaudeJsonArray({ prompt, maxTokens: 2000, budgetMs: NOTION_STOCK_NEWS_TIMEOUT_MS, label: "종목 이슈", model: MODEL_MAIN });
}

function todayKSTCompact() {
  const kst = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" }); // YYYY-MM-DD
  return kst.replace(/-/g, "");
}

// marketSection·stockNews·disclosureSummaries는 호출부에서 이미 병렬로 생성해서 넘겨받습니다
// (예전엔 이 함수 안에서 marketSection/stockNews만 병렬화하고, disclosureSummaries는 호출부에서
// 그 앞에 순차로 먼저 생성해서 Claude 호출 3개가 최대 25초×2(순차)+25초(병렬 2개)=최대 50초까지
// 쌓일 수 있었습니다 — 3개를 전부 동시에 시작하면 최대 25초로 끝납니다).
//
// marketSection·stockNews는 생성이 실패하면 호출부에서 null을 넘깁니다("완전한 노트가
// 아니면 안 올린다"는 원칙은 없고, 가끔 섹션이 빠지더라도 매일 확인하는 게 목적이라
// 실패한 섹션만 안내 문구로 대체하고 나머지는 그대로 올립니다. 2026-08-19 확인됨 —
// Anthropic API 응답이 느려지는 날 시장 섹션이 반복해서 타임아웃 나던 문제).
async function postToNotion(krSources, usSources, marketSection, stockNews, disclosureSummaries) {
  const marketSectionFailed = !marketSection;
  const marketFailedBullet = [bullet("(생성 실패로 이 섹션을 건너뛰었습니다 — 대시보드에서 확인해주세요)")];
  // 원문이 없는 시장(국내만 휴장 등)은 생성 결과와 무관하게 안내 한 줄로 둡니다.
  const marketBullets = (sources, generated, label) => {
    if (sources.length === 0) return [bullet(`(오늘은 ${label} 시황 원문이 없습니다 — 휴장일 등)`)];
    return marketSectionFailed ? marketFailedBullet : (generated || []).map(bullet);
  };
  const krBullets = marketBullets(krSources, marketSection && marketSection.kr, "국내");
  const usBullets = marketBullets(usSources, marketSection && marketSection.us, "해외");

  // 텔레그램 원문 기반 종목 뉴스에 DART 공시 요약을 더하되, 이미 같은 회사가
  // 텔레그램 쪽에서 언급됐으면 중복으로 추가하지 않습니다. 둘 다 활발한 날엔
  // 합쳐서 너무 길어질 수 있어서, 최종 개수를 MAX_STOCK_NEWS_BULLETS로 제한하고
  // 텔레그램(애널리스트가 이미 한 번 걸러서 언급한 것)을 우선 채운 뒤 남는
  // 자리만 DART 쪽으로 채웁니다.
  const stockNewsFailed = !stockNews;
  const safeStockNews = stockNews || [];
  const MAX_STOCK_NEWS_BULLETS = 5;
  const mentionedText = safeStockNews.join(" ");
  const dartOnly = (disclosureSummaries || []).filter((d) => !mentionedText.includes(d.corpName));
  const combinedStockNews = [
    ...safeStockNews,
    ...dartOnly.map((d) => `${d.corpName}, ${d.summary} (공시)`),
  ].slice(0, MAX_STOCK_NEWS_BULLETS);
  const stockBullets = combinedStockNews.length
    ? combinedStockNews.map(bullet)
    : [bullet(stockNewsFailed ? "(생성 실패로 이 섹션을 건너뛰었습니다 — 대시보드에서 확인해주세요)" : "(오늘은 원문에서 종목별 이슈를 찾지 못했습니다)")];

  const children = [
    heading2(todayKSTCompact()),
    heading3("시장"),
    paragraph("**국내(코스피·코스닥)**"),
    ...krBullets,
    paragraph("**미국(S&P·나스닥·다우)**"),
    ...usBullets,
    heading3("개별 종목 및 이슈"),
    ...stockBullets,
    heading3("일정"),
    bullet(""), // 직접 채워 넣을 빈 칸
  ];

  await notionInsertBlocks(children);
}

// ============================================================================
// 노션 단계 — 중복 방지·휴장일·실패 표시
// ============================================================================
// Upstash REST는 명령을 JSON 배열로 POST하면 그대로 실행합니다(SET ... NX EX 같은 옵션용).
// 같은 날짜 노트가 두 번 올라가지 않게 하는 표시. 크론이 한 번 더 호출되거나(재시도·지연
// 실행) 수동으로 다시 돌려도, 이 표시가 있으면 Claude 호출 없이 노션 단계를 건너뜁니다
// (2026-09-04에 같은 날짜가 두 번 올라간 적이 있음). 올리는 중 표시("posting")는 15분 뒤
// 자동으로 풀려서, 중간에 함수가 강제 종료돼도 다음 실행이 막히지 않습니다.
const NOTION_POSTED_TTL_SEC = 14 * 24 * 3600;
const NOTION_POSTING_LOCK_SEC = 15 * 60;
function notionPostedKey(dateStr) { return `notion:posted:${dateStr}`; }

// 노션 단계가 통째로 건너뛰어지면(시간 부족·노션 오류 등) 예전엔 그날 페이지에 아무것도
// 남지 않아서, 아침에 노트가 왜 없는지 알 수 없었습니다. 날짜 제목과 한 줄 안내만 짧게
// 남깁니다(같은 실행 안에서 노션 호출 1번). 다시 실행해서 정상 노트가 올라가면 이 안내는
// 그 아래에 남으니 지우셔도 됩니다.
async function postNotionNotice(reason) {
  await notionInsertBlocks([
    heading2(todayKSTCompact()),
    paragraph(`(오늘 자동 시황 정리를 올리지 못했습니다 — ${reason}. 대시보드에서 확인해주세요)`),
  ]);
}

async function runNotionStage({ krSources, usSources, notableDisclosuresThisWeek, elapsedBeforeNotionMs, force = false }) {
  if (!(NOTION_API_KEY && NOTION_PAGE_ID && NOTION_ANCHOR_BLOCK_ID)) {
    return { skipped: true, reason: "NOTION_API_KEY/NOTION_PAGE_ID/NOTION_ANCHOR_BLOCK_ID 미설정" };
  }
  // 원문이 둘 다 없는 날(월요일·일요일·양쪽 휴장)과 일요일은 안내 없이 건너뜁니다. 한쪽만 있는
  // 날(국내만·미국만 휴장)은 토요일 포함 있는 쪽만으로 씁니다. 규칙과 이유는 lib/notionSchedule.js.
  const skipReason = notionSkipReason({ krCount: krSources.length, usCount: usSources.length });
  if (skipReason) return { skipped: true, reason: skipReason };

  const today = todayKSTCompact();
  const postedKey = notionPostedKey(today);
  let haveLock = false;
  try {
    // force(?forceNotion=1, 크론 비밀값 필요): 이미 올렸어도 다시 쓰고 싶을 때(예: 원문이 늦게
    // 올라와 한쪽만 쓴 날) 중복 방지 표시를 무시하고 진행합니다.
    if (force) await redisCommand(["DEL", postedKey]);
    const claimed = await redisCommand(["SET", postedKey, "posting", "NX", "EX", NOTION_POSTING_LOCK_SEC]);
    if (claimed === null) {
      return { skipped: true, reason: `오늘(${today}) 노션 노트는 이미 올렸거나 올리는 중이라 건너뜁니다.` };
    }
    haveLock = true;
  } catch (err) {
    // 표시를 확인하지 못해도 노트가 빠지는 것보단 나으니 예전처럼 진행합니다.
    console.warn("노션 중복 방지 표시 확인 실패, 확인 없이 진행합니다:", err);
  }
  const releaseLock = async () => {
    if (!haveLock) return;
    try { await redisCommand(["DEL", postedKey]); } catch (err) { console.warn("노션 중복 방지 표시 해제 실패(15분 뒤 자동 해제):", err); }
  };

  // 이 시점 이전 단계(시황 생성·업종 조회 등)가 예상보다 오래 걸렸다면, 노션 단계까지
  // 시작했다가 maxDuration에 걸려 함수가 강제 종료되는 것보다는 이번 실행에서는
  // 노션 단계만 건너뛰는 게 낫습니다 — 핵심 데이터(payload)는 이미 저장 완료된 상태라
  // 대시보드에는 영향이 없습니다. 건너뛸 땐 페이지에 한 줄 안내를 남깁니다.
  if (elapsedBeforeNotionMs + NOTION_STAGE_ESTIMATED_MS > FUNCTION_MAX_DURATION_MS) {
    console.warn(`노션 단계 건너뜀: 이미 ${elapsedBeforeNotionMs}ms 경과, 예상 소요 ${NOTION_STAGE_ESTIMATED_MS}ms 더하면 maxDuration(${FUNCTION_MAX_DURATION_MS}ms) 초과 위험.`);
    await releaseLock();
    let noticePosted = false;
    try { await postNotionNotice("앞 단계가 오래 걸려 시간이 부족했습니다"); noticePosted = true; } catch (err) { console.warn("노션 안내 문구 작성 실패:", err); }
    return { skipped: true, noticePosted, reason: `시간 예산 부족으로 건너뜀 (경과 ${elapsedBeforeNotionMs}ms)` };
  }

  try {
    // 위에서 이미 가져온 이번 주 공시 중 오늘자만 추려서 재사용합니다(DART 재조회 없음).
    const todayNotable = notableDisclosuresThisWeek.filter((d) => d.date === today);
    // 노션 노트에 필요한 Claude 생성 3개(공시 요약·시장 섹션·종목 이슈)는 서로 독립적이라
    // 동시에 시작합니다. 하나가 실패해도 그 섹션만 안내 문구로 대체하고 나머지는 그대로
    // 올립니다(2026-08-19 확인 — 가끔 섹션이 빠지더라도 매일 아침 확인하는 게 목적).
    const [disclosureSummariesOutcome, marketSectionOutcome, stockNewsOutcome] = await Promise.allSettled([
      generateDisclosureSummaries(todayNotable),
      generateMarketSection(krSources, usSources),
      generateStockNewsSection(krSources, usSources),
    ]);
    let disclosureSummaries = [];
    if (disclosureSummariesOutcome.status === "rejected") {
      console.warn("공시 요약 생성 실패, 이 부분만 건너뜁니다:", disclosureSummariesOutcome.reason);
    } else {
      disclosureSummaries = disclosureSummariesOutcome.value;
    }
    let marketSection = null;
    if (marketSectionOutcome.status === "rejected") {
      console.warn("시장 섹션 생성 실패, 이 부분만 안내 문구로 대체하고 계속 진행합니다:", marketSectionOutcome.reason);
    } else {
      marketSection = marketSectionOutcome.value;
    }
    let stockNews = null;
    if (stockNewsOutcome.status === "rejected") {
      console.warn("종목 이슈 생성 실패, 이 부분만 안내 문구로 대체하고 계속 진행합니다:", stockNewsOutcome.reason);
    } else {
      stockNews = stockNewsOutcome.value;
    }
    await postToNotion(krSources, usSources, marketSection, stockNews, disclosureSummaries);
    if (haveLock) {
      try { await redisCommand(["SET", postedKey, "done", "EX", NOTION_POSTED_TTL_SEC]); } catch (err) { console.warn("노션 작성 완료 표시 저장 실패:", err); }
    }
    const failedSections = [
      marketSectionOutcome.status === "rejected" ? "시장 섹션" : null,
      stockNewsOutcome.status === "rejected" ? "종목 이슈" : null,
      disclosureSummariesOutcome.status === "rejected" ? "공시 요약" : null,
    ].filter(Boolean);
    const missingMarkets = [krSources.length === 0 ? "국내" : null, usSources.length === 0 ? "해외" : null].filter(Boolean);
    const result = { ok: true };
    if (failedSections.length > 0) { result.partial = true; result.failedSections = failedSections; }
    if (missingMarkets.length > 0) result.missingMarkets = missingMarkets;
    return result;
  } catch (err) {
    console.warn("Notion 업데이트 실패:", err);
    await releaseLock();
    let noticePosted = false;
    try { await postNotionNotice("노션 작성 중 오류가 났습니다"); noticePosted = true; } catch (e) { console.warn("노션 안내 문구 작성도 실패:", e); }
    return { ok: false, noticePosted, error: String(err) };
  }
}

// 대부분의 ?debug*=1 진단 라우트는 비용이 없어서(Claude·Notion 호출 없음) 인증 없이 열어둬도
// 안전하지만, debugMarket(Claude 호출)·debugNotion(실제 노션 쓰기)처럼 진짜 비용/부작용이 있는
// 라우트는 누구나 반복 호출해서 낭비시킬 수 있으므로 CRON_SECRET이 설정돼 있으면 요구합니다.
// (CRON_SECRET 자체를 아직 설정 안 하셨다면 이 보호는 적용되지 않습니다 — 파일 상단 안내 참고.)
function requireCronSecret(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    res.status(401).json({ error: "Unauthorized — 진단 주소는 CRON_SECRET 인증이 필요합니다." });
    return false;
  }
  return true;
}

module.exports = async function handler(req, res) {
  // 진단용 주소(?debug...)는 운영(CRON_SECRET 있음)에서는 크론 비밀값이 있어야 합니다.
  // 예전엔 일부가 인증 없이 열려 있어서, 누구나 ?debugMacro=1&save=1 처럼 캐시를 덮어쓰거나
  // DART·Finnhub 호출 한도를 쓰게 할 수 있었습니다(2026-12-30 수정). 미리보기 배포는
  // CRON_SECRET이 없어서 예전처럼 브라우저로 바로 열립니다.
  if (Object.keys(req.query || {}).some((k) => k.startsWith("debug")) && !requireCronSecret(req, res)) return;

  // 진단용: ?debugSectors=1 로 호출하면 Claude/Upstash 없이 Yahoo 섹터 지수 결과만 확인합니다
  // (비용 없음, 저장도 안 함 — CRON_SECRET 없이 브라우저로 바로 테스트 가능).
  if (req.query.debugSectors) {

    try {
      const result = await fetchUsSectorIndices();
      res.status(200).json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugRaw=1 로 호출하면 Claude 호출 없이 각 채널에서 실제로 가져온 원문과
  // 성공/실패 여부를 그대로 보여줍니다. 새로 채널을 추가하면 실제로
  // mustContainAll 키워드로 오늘자 시황 글을 잘 찾아내는지 이걸로 확인하세요 — 못
  // 찾으면 해당 채널의 KR_TELEGRAM_CHANNELS 항목 옆에 채널별 키워드를 따로 지정해야
  // 할 수 있습니다.
  if (req.query.debugRaw) {
    try {
      const [krSources, usSources] = await Promise.all([
        fetchMarketSources(KR_TELEGRAM_CHANNELS, KR_RAW_KEYWORDS),
        fetchMarketSources(US_TELEGRAM_CHANNELS, US_RAW_KEYWORDS),
      ]);
      const failedChannels = [...krSources, ...usSources]
        .filter((s) => !s.text)
        .map((s) => `${s.firm}: ${s.error}`);
      res.status(200).json({ kr: krSources, us: usSources, failedChannels });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugMarket=1 로 호출하면 새 "시장" 섹션 형식만 미리 확인합니다.
  // (Claude 호출은 발생하지만 노션에는 올리지 않습니다 — 형식 검증용. 비용이 발생하므로 인증 필요.)
  if (req.query.debugMarket) {
    if (!requireCronSecret(req, res)) return;
    try {
      const [krSources, usSources] = await Promise.all([
        fetchMarketSources(KR_TELEGRAM_CHANNELS, KR_RAW_KEYWORDS),
        fetchMarketSources(US_TELEGRAM_CHANNELS, US_RAW_KEYWORDS),
      ]);
      const marketSection = await generateMarketSection(onlySuccessful(krSources), onlySuccessful(usSources));
      res.status(200).json(marketSection);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // (예전 ?debugNotionEnv=1 점검 주소는 로그인 없이 노션 키 앞 10자와 페이지 ID를 보여줘서
  //  2026-12-22에 삭제했습니다. 이제 그 주소는 아래 본 실행 경로의 크론 비밀값 확인에 걸립니다.)

  // 진단용: ?debugNotion=1 로 호출하면 Claude 없이 테스트 블록 하나만 노션에 실제로 꼽아봅니다.
  // (연결·권한·앵커 블록 ID가 맞는지 확인용. 성공하면 노션 페이지에 테스트 항목이 실제로 생깁니다.
  //  실제로 페이지에 쓰기 때문에 인증 필요.)
  if (req.query.debugNotion) {
    if (!requireCronSecret(req, res)) return;
    try {
      await notionInsertBlocks([
        heading3(`테스트 — ${new Date().toISOString()}`),
        paragraph("이 블록이 보이면 Notion 연동이 정상 작동하는 거예요. 확인 후 삭제하셔도 됩니다."),
      ]);
      res.status(200).json({ ok: true, message: "노션 페이지를 확인해보세요." });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugHistory=1 로 호출하면 오늘자 지수 종가 조회만 확인합니다 (Upstash에 쓰지 않음, 비용 없음).
  if (req.query.debugHistory) {
    try {
      const { kr, us } = await fetchIndexCloses();
      res.status(200).json({
        kr: { asOfDate: kr.asOfDate, kospi: kr.kospi, kosdaq: kr.kosdaq, usdkrw: kr.usdkrw },
        us: { asOfDate: us.asOfDate, sp500: us.sp500, nasdaq: us.nasdaq, dow: us.dow },
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugKrSectors=1 로 호출하면 KRX에서 가져온 KOSPI 업종 TOP5/BOTTOM5만 확인합니다
  // (Upstash에 쓰지 않음, 비용 없음). fetchKrSectors()가 내부 자기 호출 대신 KRX를 직접
  // 부르도록 고친 뒤 실제로 잘 도는지 확인할 때 씁니다.
  if (req.query.debugKrSectors) {
    try {
      const { top5, bottom5 } = await fetchKrSectors();
      res.status(200).json({ top5, bottom5 });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugMacro=1 로 호출하면 FRED에서 가져온 다음 7일 매크로 일정만 확인합니다
  // (기본은 Upstash에 쓰지 않음, FRED_API_KEY 미설정이면 빈 배열이 정상입니다).
  // ?debugMacro=1&save=1 을 붙이면 대시보드가 실제로 읽는 캐시(macro:calendar)에도
  // 그 자리에서 바로 저장합니다 — 정식 크론(밤 22:30 KST)을 안 기다리고 지금 바로
  // 반영하고 싶을 때 씁니다. Claude 호출이 없어 비용은 들지 않습니다.
  if (req.query.debugMacro) {
    try {
      const events = await fetchMacroCalendar();
      let saved = false;
      if (req.query.save) {
        await redisSet("macro:calendar", events);
        saved = true;
      }
      res.status(200).json({ hasApiKey: !!FRED_API_KEY, saved, events });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugMacroRaw=1 로 호출하면 "정말 이번 주 발표가 없는 건지 vs 안전장치
  // (같은 release가 7일 창에 두 번 이상 뜨면 통째로 제외)가 실수로 지운 건지"를
  // 구분할 수 있게, 필터링 각 단계 결과를 전부 보여줍니다(2026-08-19, 산업생산 딱
  // 하나만 뜨는 게 정상인지 확인하다가 추가). Claude 호출 없음, 비용 없음.
  //   matched: 우리 키워드(MACRO_RELEASES)와 매칭된 전부 (dedup 전)
  //   deduped: 같은 날짜+원문명 중복 제거 후
  //   droppedBySafetyFilter: 안전장치에 걸려 최종 결과에서 빠진 것들 — 여기 뭔가
  //     있으면 실제 발표가 있는데 필터가 잘못 지운 것일 수 있음
  if (req.query.debugMacroRaw) {
    if (!FRED_API_KEY) { res.status(200).json({ hasApiKey: false }); return; }
    try {
      const realtimeStart = previousBusinessDayStr();
      const realtimeEnd = nyDateStr(5);
      const url = `https://api.stlouisfed.org/fred/releases/dates?api_key=${FRED_API_KEY}&file_type=json` +
        `&realtime_start=${realtimeStart}&realtime_end=${realtimeEnd}` +
        `&include_release_dates_with_no_data=true&sort_order=asc&limit=1000`;
      const rawRes = await fetchWithTimeout(url, {}, 20000);
      if (!rawRes.ok) throw new Error(`FRED API 오류 (${rawRes.status}): ${await rawRes.text().catch(() => "")}`);
      const rawJson = await rawRes.json();
      const rows = rawJson.release_dates || [];
      const { matched, deduped, filtered, droppedBySafetyFilter, droppedAsSameLabel } = matchAndFilterMacroReleases(rows);
      res.status(200).json({
        hasApiKey: true,
        window: { realtimeStart, realtimeEnd },
        totalReleaseDatesFromFred: rows.length,
        matched,
        dedupedCount: deduped.length,
        finalCount: filtered.length,
        droppedBySafetyFilter,
        droppedAsSameLabel,
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugEarnings=1 로 호출하면 이번 주 S&P 500 실적 캘린더만 확인합니다
  // (기본은 Upstash에 쓰지 않음, FINNHUB_API_KEY 미설정이면 빈 배열이 정상입니다).
  // ?debugEarnings=1&save=1 을 붙이면 대시보드가 실제로 읽는 캐시(earnings:calendar)에도
  // 그 자리에서 바로 저장합니다.
  // &from=YYYY-MM-DD&to=YYYY-MM-DD 로 지난 기간을, &comments=1 로 발표 후 코멘트까지 확인합니다
  // (기간을 바꾼 경우엔 저장하지 않습니다).
  if (req.query.debugEarnings) {
    try {
      const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
      const range = isDay(req.query.from) && isDay(req.query.to) ? { from: req.query.from, to: req.query.to } : null;
      if (range) req.query.save = "";
      const events = await fetchEarningsCalendar(!!req.query.save, range);
      let commentStats = null;
      if (req.query.comments || req.query.save) {
        const prevEvents = range ? [] : await redisGet("earnings:calendar").catch(() => null);
        commentStats = await addUsEarningsComments(events, { prevEvents, finnhubToken: FINNHUB_API_KEY, budgetMs: 25000 });
      }
      let saved = false;
      if (req.query.save) {
        await redisSet("earnings:calendar", events);
        saved = true;
      }
      res.status(200).json({ hasApiKey: !!FINNHUB_API_KEY, saved, commentStats, events });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugDisclosuresCalendar=1 로 호출하면 대시보드 "공시" 탭용 최근 1주일
  // 목록만 확인합니다(Claude 호출 없음, 비용 없음, 기본은 Upstash에 쓰지 않음).
  // ?debugDisclosuresCalendar=1&save=1 을 붙이면 대시보드가 실제로 읽는 캐시
  // (disclosures:calendar)에도 그 자리에서 바로 저장합니다.
  if (req.query.debugDisclosuresCalendar) {
    try {
      const events = await fetchDisclosuresCalendar();
      let saved = false;
      if (req.query.save) {
        await redisSet("disclosures:calendar", events);
        saved = true;
      }
      res.status(200).json({ hasApiKey: !!DART_API_KEY, saved, events });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugDartRaw=1 로 호출하면 오늘 DART 공시 중 1차 필터를 통과한 후보 목록만
  // 확인합니다 (Claude 호출 없음, 비용 없음, 저장도 안 함). 화이트리스트 정규식을
  // 튜닝할 때 Claude 비용 없이 반복 확인하는 용도입니다.
  if (req.query.debugDartRaw) {
    try {
      const dateStr = req.query.date || todayKSTCompact();
      const rawRows = await fetchDartDisclosuresRaw(dateStr);
      const notable = filterNotableDisclosures(rawRows);
      res.status(200).json({ hasApiKey: !!DART_API_KEY, date: dateStr, rawCount: rawRows.length, notable });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugDartStats=1[&bgn=YYYYMMDD&end=YYYYMMDD][&compare=1] 로 호출하면 공시 목록
  // 수집이 빠짐없이 됐는지(조합별 total_page·받은 페이지·실패 페이지·소요 시간)를 보여줍니다.
  // compare=1이면 같은 기간을 필터 없이 전체로도 받아서, 1차 필터 통과 공시가 서버 쪽
  // 필터(코스피·코스닥 × B/I/E 유형) 때문에 빠진 게 없는지 비교합니다. Claude 호출 없음,
  // 저장 안 함. DART 호출이 많아 운영에서는 CRON_SECRET 인증이 필요합니다.
  if (req.query.debugDartStats) {
    if (!requireCronSecret(req, res)) return;
    try {
      const bgnDe = req.query.bgn || kstDateStrOffset(-7);
      const endDe = req.query.end || kstDateStrOffset(0);
      const filtered = await fetchDartDisclosuresDetailed(bgnDe, endDe);
      const notableFiltered = filterNotableDisclosures(filtered.rows);
      const out = {
        hasApiKey: !!DART_API_KEY, bgnDe, endDe,
        filtered: { complete: filtered.complete, elapsedMs: filtered.elapsedMs, rawCount: filtered.rows.length, notableCount: notableFiltered.length, stats: filtered.stats },
      };
      if (req.query.compare) {
        const full = await fetchDartDisclosuresDetailed(bgnDe, endDe, { combos: [{}], budgetMs: 30000, concurrency: 8 });
        const notableFull = filterNotableDisclosures(full.rows);
        const keys = new Set(notableFiltered.map((d) => d.rceptNo));
        const fullKeys = new Set(notableFull.map((d) => d.rceptNo));
        out.full = { complete: full.complete, elapsedMs: full.elapsedMs, rawCount: full.rows.length, notableCount: notableFull.length, stats: full.stats };
        out.missingFromFiltered = notableFull.filter((d) => !keys.has(d.rceptNo));
        out.extraInFiltered = notableFiltered.filter((d) => !fullKeys.has(d.rceptNo)).length;
      }
      res.status(200).json(out);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugDart=1 로 호출하면 1차 필터 + Claude 최종 선별·요약까지 전체 파이프라인을
  // 확인합니다 (Claude 호출 발생, 비용 있음 — 인증 필요. 노션에는 쓰지 않습니다).
  if (req.query.debugDart) {
    if (!requireCronSecret(req, res)) return;
    try {
      const dateStr = req.query.date || todayKSTCompact();
      const summaries = await fetchAndSummarizeDisclosures(dateStr);
      res.status(200).json({ hasApiKey: !!DART_API_KEY, date: dateStr, summaries });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugNewsRaw=1 로 호출하면 네이버/Finnhub에서 가져와 기계적 1차 필터(신뢰
  // 언론사·최근 36시간·중복 제거)까지만 거친 후보 목록을 확인합니다 (Claude 호출 없음,
  // 비용 없음). naverStats에 검색어별 받은 페이지·건수·오류가 같이 나옵니다. 화이트리스트 도메인·검색어를 튜닝할 때 Claude 비용 없이 반복 확인하는 용도입니다.
  // 2027-01-25 네이버 한도 변경 대응으로 한 번 호출에 네이버 요청이 최대 30건 나가므로
  // (하루 5,000건 한도), 운영(CRON_SECRET 설정된 곳)에서는 인증을 요구합니다.
  if (req.query.debugNewsRaw) {
    if (!requireCronSecret(req, res)) return;
    try {
      const [krResult, us] = await Promise.all([fetchKrNewsCandidatesWithStats(), fetchUsNewsCandidates()]);
      res.status(200).json({
        hasNaverKey: !!(NAVER_CLIENT_ID && NAVER_CLIENT_SECRET),
        hasFinnhubKey: !!FINNHUB_API_KEY,
        naverStats: krResult.stats,
        naverFailed: krResult.failed,
        kr: krResult.candidates, us,
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 진단용: ?debugNews=1 로 호출하면 1차 필터 + Claude 최종 선별까지 전체 파이프라인을
  // 확인합니다 (Claude 호출 발생, 비용 있음 — 인증 필요). ?debugNews=1&save=1 을 붙이면
  // 대시보드가 실제로 읽는 캐시(news:calendar)에도 그 자리에서 바로 저장합니다.
  if (req.query.debugNews) {
    if (!requireCronSecret(req, res)) return;
    try {
      const events = await fetchNewsCalendar();
      let saved = false;
      if (req.query.save) {
        await redisSet("news:calendar", events);
        saved = true;
      }
      res.status(200).json({ saved, events });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // 수동 실행: ?archiveOnly=1 로 호출하면 시황 생성·노션 없이 날짜별 아카이브 단계만 돌립니다
  // (지난 기록의 국내 업종 채우기 + 아침 09시 전이면 오늘 기록 저장). 지난 기록을 채울 때
  // 업종 이유 생성에 Claude를 부를 수 있어서 인증이 필요합니다.
  if (req.query.archiveOnly) {
    if (!requireCronSecret(req, res)) return;
    try {
      const [liveResponses, briefingPayload, krSourcesRaw] = await Promise.all([
        captureLiveResponses(),
        redisGet("briefing:latest"),
        fetchMarketSources(KR_TELEGRAM_CHANNELS, KR_RAW_KEYWORDS),
      ]);
      const result = await runArchiveStep({
        liveResponses, briefingPayload, krSources: onlySuccessful(krSourcesRaw), generateSectorReasons,
      });
      res.status(200).json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // Vercel Cron 검증 (CRON_SECRET을 설정한 경우에만 강제)
  const auth = req.headers.authorization;
  if (process.env.CRON_SECRET && auth !== `Bearer ${process.env.CRON_SECRET}`) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  // ⚠️ 예전엔 여기서 "오늘이 국내 기준 주말/공휴일이면" 전체를 건너뛰는 게이트가
  // 있었는데, 국내 공휴일에 미국 시장은 정상 개장했는데도 미국 시황·지수까지 같이
  // 못 갱신되는 문제가 있었습니다(예: 광복절 대체공휴일). 지금은 요일과 무관하게
  // 매일 시도하되, 아래 국내/해외 각 섹션이 "오늘 실제로 새 원문을 찾았는지"를
  // 각자 독립적으로 판단해서, 새 내용이 없으면 그 쪽만 기존 저장값을 유지합니다
  // (텔레그램 채널에 오늘자 글이 없으면 자연히 스킵되므로, 주말·공휴일 여부를
  // 별도 목록으로 관리할 필요가 없어졌습니다 — Claude 호출도 새 원문이 있을 때만
  // 발생해서 비용이 늘지 않습니다).
  try {
    // 아래 노션 단계 직전에 "지금 시작해도 안전한지"를 판단하기 위한 기준 시각.
    const mainStartedAt = Date.now();

    // 날짜별 아카이브용 "실시간" 응답(지수·업종·등락 종목 수·원자재·국채)을 지금(국내 개장 전,
    // 미국 마감 후) 미리 받아둡니다. 다른 단계와 무관해서 병렬로 시작하고, 아래 아카이브
    // 단계에서 합류합니다. 실패해도 그 항목만 비어서 저장됩니다.
    const archiveLivePromise = captureLiveResponses().catch((err) => {
      console.warn("아카이브용 실시간 응답 수집 실패:", err);
      return {};
    });

    // ⚠️ 2026-08-18 세 번 연속 재발한 FUNCTION_INVOCATION_TIMEOUT을 겪으며 알게 된
    // 구조적 문제: 매크로/실적/공시/뉴스 캘린더·지수 히스토리("그룹 B")는 국내/해외
    // 시황 생성("2단계")에 전혀 필요 없는 데이터인데도, 이전 버전은 이 둘을 같은
    // Promise.allSettled 배치에 묶어서 2단계가 그룹 B(특히 DART 페이지네이션처럼
    // 느릴 수 있는 것들)까지 다 끝나야 시작됐습니다. 그룹 B는 2단계와 완전히
    // 독립이므로 따로 떼어 "동시에" 돌리고, 2단계는 텔레그램 원문(그룹 A)만
    // 준비되면 바로 시작하게 분리합니다.
    const groupBPromise = Promise.allSettled([
      (async () => {
        const { kr, us } = await fetchIndexCloses();
        await Promise.all([
          appendIndexHistory("KOSPI", kr.asOfDate, kr.kospi?.close),
          appendIndexHistory("KOSDAQ", kr.asOfDate, kr.kosdaq?.close),
          appendIndexHistory("USDKRW", kr.asOfDate, kr.usdkrw?.close),
          appendIndexHistory("SP500", us.asOfDate, us.sp500?.close),
          appendIndexHistory("NASDAQ", us.asOfDate, us.nasdaq?.close),
          appendIndexHistory("DOW", us.asOfDate, us.dow?.close),
        ]);
      })(),
      (async () => {
        const events = await fetchMacroCalendar();
        await redisSet("macro:calendar", events);
      })(),
      (async () => {
        const events = await fetchEarningsCalendar();
        // 발표 끝난 행의 한 줄 코멘트. 실패해도 캘린더는 그대로 저장합니다(코멘트만 빠짐).
        try {
          const prevEvents = await redisGet("earnings:calendar").catch(() => null);
          // 코멘트는 크론 시작 후 38초 안에 끝나게 예산을 줄입니다(캘린더 조회가 느린 날 노션 단계를 밀지 않게).
          const budgetMs = Math.min(20000, mainStartedAt + 38000 - Date.now());
          if (budgetMs >= 5000) await addUsEarningsComments(events, { prevEvents, finnhubToken: FINNHUB_API_KEY, budgetMs });
          else console.warn(`해외 실적 코멘트 건너뜀: 남은 예산 ${budgetMs}ms`);
        } catch (err) {
          console.warn("해외 실적 코멘트 생성 실패, 코멘트 없이 저장합니다:", err);
        }
        await redisSet("earnings:calendar", events);
      })(),
      (async () => {
        // 반환값(이 주의 공시 목록)은 아래 노션용 공시 요약이 오늘자 데이터를 DART에서
        // 또 한 번 가져오지 않고 재사용하도록 남겨둡니다(같은 날짜 데이터 중복 요청 방지).
        const notable = await fetchDisclosuresCalendar();
        await redisSet("disclosures:calendar", notable);
        return notable;
      })(),
      (async () => {
        const events = await fetchNewsCalendar();
        await redisSet("news:calendar", events);
      })(),
    ]);

    // 그룹 A(텔레그램 원문 + 기존 payload)만 먼저 기다립니다 — 2단계가 실제로 필요한
    // 건 이 둘뿐입니다.
    const [marketSourcesOutcome, existingPayloadOutcome] = await Promise.allSettled([
      // fetchMarketSources는 채널 하나가 그날 실패해도(휴가, 형식 변경, 시황 형태 글
      // 없음 등) 내부적으로 이미 Promise.allSettled를 쓰므로 이 바깥 Promise는
      // reject하지 않습니다. 국내·해외는 아래에서 완전히 독립적으로 처리합니다.
      Promise.all([
        fetchMarketSources(KR_TELEGRAM_CHANNELS, KR_RAW_KEYWORDS),
        fetchMarketSources(US_TELEGRAM_CHANNELS, US_RAW_KEYWORDS),
      ]),
      // 한쪽 시장만 오늘 새 원문이 없어도(주말·공휴일 등) 그 쪽만 기존 저장값을 그대로
      // 유지하고 나머지 쪽은 정상 갱신되도록, 기존 payload를 미리 읽어둡니다.
      redisGet("briefing:latest"),
    ]);

    let krSourcesRaw = [], usSourcesRaw = [];
    if (marketSourcesOutcome.status === "rejected") {
      console.warn("시황 원문 조회 실패, 이 부분만 건너뜁니다:", marketSourcesOutcome.reason);
    } else {
      [krSourcesRaw, usSourcesRaw] = marketSourcesOutcome.value;
    }
    krSourcesRaw.filter((s) => !s.text).forEach((s) => console.warn(`시황 소스 제외 (${s.firm}): ${s.error}`));
    usSourcesRaw.filter((s) => !s.text).forEach((s) => console.warn(`시황 소스 제외 (${s.firm}): ${s.error}`));
    const krSources = onlySuccessful(krSourcesRaw);
    const usSources = onlySuccessful(usSourcesRaw);

    let existingPayload = null;
    if (existingPayloadOutcome.status === "rejected") {
      console.warn("기존 briefing:latest 조회 실패(최초 실행이거나 일시적 오류일 수 있음):", existingPayloadOutcome.reason);
    } else {
      existingPayload = existingPayloadOutcome.value;
    }

    // 국내·해외 시황 생성도 서로 독립적이라(각자 다른 소스·다른 Claude 호출) 동시에
    // 진행합니다. 그룹 B(macroOutcome 등)는 여기서 기다리지 않고, 이 2단계와 별도로
    // 계속 백그라운드에서 진행됩니다 — 아래에서 한꺼번에 await합니다.
    const [krOutcome, usOutcome] = await Promise.allSettled([
      (async () => {
        if (krSources.length === 0) {
          console.warn("국내 시황 원문을 어느 채널에서도 가져오지 못했습니다 — 기존 값을 유지합니다.");
          return existingPayload?.kr || null;
        }
        const krBriefing = await summarize(krSources, "국내(코스피/코스닥)");
        // ⚠️ 2026-12-23: 국내 업종 이유는 여기서 만들지 않습니다. KRX가 전날 장 업종을 아침
        // 8시 이후(늦으면 더 나중)에 올려서, 07시대 크론이 받는 업종 목록은 시황 원문(전날 장)과
        // 다른 날 장이었고, 그 이유가 대시보드 업종 숫자와 엇갈려 보였습니다. 이제 대시보드가
        // 화면의 업종 숫자 기준일(basDd)을 넘겨 api/kr-sector-reasons.js가 그날 장 원문으로
        // 만들어 basDd별로 캐시합니다. 필드는 다른 코드 호환을 위해 빈 배열로 남겨둡니다.
        const krFirms = krSources.map(s => s.firm).join("·");
        return {
          briefing: krBriefing,
          briefingSource: `출처: ${krFirms}(국내 시황) · Claude 자동 종합`,
          sectorReasons: [],
        };
      })(),
      (async () => {
        if (usSources.length === 0) {
          console.warn("해외 시황 원문을 어느 채널에서도 가져오지 못했습니다 — 기존 값을 유지합니다.");
          return existingPayload?.us || null;
        }
        // isUsMarketClosedNow()는 동기 함수라 미리 확인해서, 장중이면 아예 섹터 조회를
        // 시도하지 않고 summarize()만 진행합니다(불필요한 대기 제거).
        const shouldFetchSectors = isUsMarketClosedNow();
        const [briefingOutcome, sectorsOutcome] = await Promise.allSettled([
          summarize(usSources, "해외(S&P500/나스닥/다우)"),
          shouldFetchSectors ? fetchUsSectorIndices() : Promise.reject(new Error("미국 정규장이 아직 마감 전이라(장중 값 캡처 방지) 이번 실행에서는 건너뜁니다.")),
        ]);
        if (briefingOutcome.status === "rejected") throw briefingOutcome.reason;
        const usBriefing = briefingOutcome.value;
        let usSectorsTop = existingPayload?.us?.sectorsTop || [];
        let usSectorsBottom = existingPayload?.us?.sectorsBottom || [];
        if (sectorsOutcome.status === "rejected") {
          console.warn("해외 업종 데이터 조회 실패/건너뜀, 이유 생성을 건너뜁니다:", sectorsOutcome.reason);
        } else {
          try {
            const { top5, bottom5 } = sectorsOutcome.value;
            const usSectorReasons = await generateSectorReasons(usSources, [...top5, ...bottom5], "미국 증시");
            const reasonMap = {};
            usSectorReasons.forEach(r => { reasonMap[r.name] = r.reason; });
            usSectorsTop = top5.map(s => ({ ...s, reason: reasonMap[s.name] || "" }));
            usSectorsBottom = bottom5.map(s => ({ ...s, reason: reasonMap[s.name] || "" }));
          } catch (err) {
            // 예전엔 이유가 실패하면 업종 표 전체(등락률 포함)를 전날 값으로 남겼습니다(2026-12-31).
            // 등락률은 이미 새로 받았으니 새 숫자를 쓰고, 이유만 비워 안내 문구를 넣습니다.
            console.warn("해외 업종별 이유 생성 실패, 등락률만 새 값으로 바꿉니다:", err);
            const { top5, bottom5 } = sectorsOutcome.value;
            const note = "사유 요약 생성 실패(등락률은 최신)";
            usSectorsTop = top5.map(s => ({ ...s, reason: note }));
            usSectorsBottom = bottom5.map(s => ({ ...s, reason: note }));
          }
        }
        const usFirms = usSources.map(s => s.firm).join("·");
        return {
          briefing: usBriefing,
          briefingSource: `출처: ${usFirms}(해외 시황) · Claude 자동 종합`,
          sectorsTop: usSectorsTop,
          sectorsBottom: usSectorsBottom,
          sectorsSource: "출처: Yahoo Finance(S&P 500 GICS 섹터 지수) · Claude 자동 요약",
        };
      })(),
    ]);

    // 2단계와 별도로 계속 진행되던 그룹 B를 이제 합류시킵니다. 대부분의 경우 그룹 B가
    // 2단계보다 먼저 끝나 있어서(DART 25초 예산 상한 vs 시황 생성) 여기서 추가로
    // 기다리는 시간은 거의 없습니다.
    const [indexHistoryOutcome, macroOutcome, earningsOutcome, disclosuresOutcome, newsOutcome] = await groupBPromise;
    if (indexHistoryOutcome.status === "rejected") console.warn("지수 히스토리 누적 실패, 이 부분만 건너뜁니다:", indexHistoryOutcome.reason);
    if (macroOutcome.status === "rejected") console.warn("매크로 캘린더 갱신 실패, 이 부분만 건너뜁니다:", macroOutcome.reason);
    if (earningsOutcome.status === "rejected") console.warn("실적 캘린더 갱신 실패, 이 부분만 건너뜁니다:", earningsOutcome.reason);
    let notableDisclosuresThisWeek = [];
    if (disclosuresOutcome.status === "rejected") {
      console.warn("공시 캘린더 갱신 실패, 이 부분만 건너뜁니다:", disclosuresOutcome.reason);
    } else {
      notableDisclosuresThisWeek = disclosuresOutcome.value;
    }
    if (newsOutcome.status === "rejected") console.warn("뉴스 캘린더 갱신 실패, 이 부분만 건너뜁니다:", newsOutcome.reason);

    let krResult = existingPayload?.kr || null;
    if (krOutcome.status === "rejected") {
      console.warn("국내 시황 생성 실패, 기존 값을 유지합니다:", krOutcome.reason);
    } else {
      krResult = krOutcome.value;
    }

    let usResult = existingPayload?.us || null;
    if (usOutcome.status === "rejected") {
      console.warn("해외 시황 생성 실패, 기존 값을 유지합니다:", usOutcome.reason);
    } else {
      usResult = usOutcome.value;
    }

    const payload = {
      kr: krResult || { briefing: "", briefingSource: "", sectorReasons: [] },
      us: usResult || { briefing: "", briefingSource: "", sectorsTop: [], sectorsBottom: [], sectorsSource: "" },
      generatedAt: new Date().toISOString(),
    };

    await redisSet("briefing:latest", payload);

    // 날짜별 아카이브: 오늘 아침 화면을 하루치 기록으로 남기고, 지난 기록 중 국내 업종이
    // 비어 있던 것(KRX가 다음 날 아침에 올림)을 채웁니다. 노션 단계와 병렬로 돌리고 응답
    // 직전에 합류합니다. 실패해도 대시보드·노션에는 영향이 없습니다.
    const archivePromise = (async () => {
      try {
        return await runArchiveStep({
          liveResponses: await archiveLivePromise,
          briefingPayload: payload,
          krSources,
          generateSectorReasons,
        });
      } catch (err) {
        console.warn("날짜별 아카이브 저장 실패(대시보드·노션과 무관):", err);
        return { error: String(err) };
      }
    })();

    // 노션 업데이트는 실패해도 대시보드 데이터 저장에는 영향 없도록 별도 함수·try/catch로 분리합니다.
    const notionResult = await runNotionStage({
      krSources, usSources, notableDisclosuresThisWeek,
      elapsedBeforeNotionMs: Date.now() - mainStartedAt,
      force: !!req.query.forceNotion,
    });

    const archiveResult = await archivePromise;
    res.status(200).json({ ok: true, notion: notionResult, archive: archiveResult, ...payload });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
