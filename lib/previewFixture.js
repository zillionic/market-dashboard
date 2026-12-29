// lib/previewFixture.js
// -----------------------------------------------------------------------------
// Vercel "미리보기" 배포 전용 예시 데이터. KRX_AUTH_KEY·Upstash 키는 운영(production)에만
// 들어 있어서 미리보기에서는 업종 로테이션·주간 요약의 KRX/저장소 부분을 실제로 불러올 수
// 없습니다. 화면 모양을 확인할 수 있도록 그때만 이 값을 쓰고, 응답에 sample:true를 붙여
// 화면에 "미리보기 예시 숫자"라고 표시합니다. 운영(VERCEL_ENV=production)에서는 절대 쓰지 않습니다.
//
// - 업종 종가: KOSPI 업종 이름 24개에 고정 시드 난수로 만든 가짜 흐름 (실제 숫자 아님)
// - 일별 기록: 운영 아카이브 2026-12-29 기록(12/28 장)에서 옮긴 실제 시황 요약·뉴스 일부
// -----------------------------------------------------------------------------
const { weekdaysBack } = require("./krxSectors");

const isPreviewEnv = () => process.env.VERCEL_ENV !== "production";

const KOSPI_SECTORS = [
  "음식료·담배", "섬유·의류", "종이·목재", "화학", "제약", "비금속", "금속", "기계·장비",
  "전기전자", "의료·정밀기기", "운송장비·부품", "유통", "전기·가스", "건설", "운송·창고", "통신",
  "금융", "증권", "보험", "일반서비스", "제조", "부동산", "IT 서비스", "오락·문화",
];
const FIXTURE_HOLIDAYS = new Set(["20261225", "20261231", "20270101"]);

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// fetchSectorHistory()와 같은 모양: { days: [{ basDd, composite, sectors }], errors, tried } (최신순)
function sampleSectorHistory(anchorBasDd, weekdays = 34) {
  const dates = weekdaysBack(weekdays, anchorBasDd).filter((b) => !FIXTURE_HOLIDAYS.has(b)).reverse(); // 오래된 순
  const rand = rng(20261229);
  const drift = KOSPI_SECTORS.map(() => (rand() - 0.5) * 0.6);
  let comp = 5000;
  const levels = KOSPI_SECTORS.map(() => 1000 + rand() * 4000);
  const days = dates.map((basDd, t) => {
    const mkt = (rand() - 0.5) * 2.2;
    comp *= 1 + mkt / 100;
    const sectors = {};
    KOSPI_SECTORS.forEach((name, i) => {
      // 후반부에 일부 업종의 추세가 바뀌도록 해서 4가지 분류가 모두 보이게 합니다.
      const flip = t > dates.length - 7 && i % 3 === 0 ? -1.5 : 1;
      const r = mkt * (0.6 + (i % 5) * 0.15) + drift[i] * flip + (rand() - 0.5) * 1.6;
      levels[i] *= 1 + r / 100;
      sectors[name] = Math.round(levels[i] * 100) / 100;
    });
    return { basDd, composite: Math.round(comp * 100) / 100, sectors };
  });
  return { days: days.reverse(), errors: 0, tried: dates.length };
}

// 운영 아카이브 2026-12-29 기록(국내 12/28 장)에서 옮긴 실제 값 일부.
const SAMPLE_ARCHIVE_DAYS = [
  {
    date: "2026-12-29", krDate: "2026-12-28", usDate: "2026-12-28",
    kospiPct: -2.05, kosdaqPct: 0.06, spPct: -0.16, nasdaqPct: -0.38,
    krBriefing: "<strong>코스피 5,139.09(-2.05%)</strong>, <strong>코스닥 737.70(+0.06%)</strong>, 반도체 약세 속 5,200선 이탈<br>Trump, 반도체 수출통제법 서명 보류하나 거부권 미행사로 자동 발효 전망, <strong>삼성전자 -2.7%</strong>·<strong>하이닉스 -3.7%</strong> 동반 약세<br>中 대응 기대감에 희토류·광트랜시버·로봇 관련주 강세",
    usBriefing: "미 증시, 반도체 수출규제 발효 및 <strong>OpenAI</strong> 매출 성장 둔화 우려, 쿠바 공습 지정학적 불안에 하락 출발 후 낙폭 축소(다우 <strong>-0.11%</strong>, 나스닥 <strong>-0.38%</strong>, S&P500 <strong>-0.16%</strong>)",
    news: [
      { title: "코스피, 반도체 하락에 5140선 아래로…2%대 하락 마감[fn마감시황]", source: "파이낸셜뉴스", link: "https://www.fnnews.com/news/202612281553229969" },
      { title: "쿠바 공습에 원/달러 환율 1,340원 돌파", source: "연합뉴스", link: "https://www.yna.co.kr/view/AKR20261228135100002?input=1195m" },
      { title: "美 반도체 규제 강화 우려에 코스피 2%↓…삼전닉스 동반 하락", source: "한국경제", link: "https://www.hankyung.com/article/2026122860626" },
    ],
  },
];

module.exports = { isPreviewEnv, sampleSectorHistory, SAMPLE_ARCHIVE_DAYS, KOSPI_SECTORS };
