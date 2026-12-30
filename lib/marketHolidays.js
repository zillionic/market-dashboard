// lib/marketHolidays.js
// -----------------------------------------------------------------------------
// 국내(KRX)·미국(NYSE) 증시 휴장일 목록 — 한 곳에서만 관리합니다.
// 예전엔 index.html(2026년만), api/kr-indices.js(빈 배열), api/us-indices.js(빈 배열)에
// 따로 있어서 해가 바뀌면 일부만 고쳐지거나 아예 빠졌습니다(2027년 누락, 2026-12-30 발견).
//
// 브라우저(index.html이 <script src="/lib/marketHolidays.js">로 읽음 → window.MARKET_HOLIDAYS)와
// 서버(require("../lib/marketHolidays"))가 같은 파일을 씁니다. 주말은 넣지 않아도 됩니다.
//
// 해마다 12월에 다음 해 날짜를 추가하세요.
//   국내: 우주항공청 '월력요항'의 공휴일·대체공휴일 + 한국거래소 연말 휴장일(12/31).
//   미국: NYSE Holidays & Trading Hours (토요일 공휴일은 금요일, 일요일은 월요일에 쉼. 단 1/1이 토요일이면 안 쉼).
// -----------------------------------------------------------------------------
(function (root) {
  const KR = [
    // 2026
    "2026-01-01", // 신정
    "2026-02-16", "2026-02-17", "2026-02-18", // 설 연휴
    "2026-03-02", // 삼일절 대체공휴일
    "2026-05-05", // 어린이날
    "2026-05-25", // 부처님오신날 대체공휴일
    "2026-06-03", // 전국동시지방선거일
    "2026-07-17", // 제헌절
    "2026-08-17", // 광복절 대체공휴일
    "2026-09-24", "2026-09-25", // 추석 연휴
    "2026-10-05", // 개천절 대체공휴일
    "2026-10-09", // 한글날
    "2026-12-25", // 성탄절
    "2026-12-31", // 연말 휴장
    // 2027 (2027년도 월력요항 기준, 평일만)
    "2027-01-01", // 신정
    "2027-02-08", "2027-02-09", // 설 연휴·대체공휴일
    "2027-03-01", // 삼일절
    "2027-05-03", // 노동절(5/1 토) 대체공휴일
    "2027-05-05", // 어린이날
    "2027-05-13", // 부처님오신날
    "2027-07-19", // 제헌절(7/17 토) 대체공휴일
    "2027-08-16", // 광복절(8/15 일) 대체공휴일
    "2027-09-14", "2027-09-15", "2027-09-16", // 추석 연휴
    "2027-10-04", // 개천절(10/3 일) 대체공휴일
    "2027-10-11", // 한글날(10/9 토) 대체공휴일
    "2027-12-27", // 성탄절(12/25 토) 대체공휴일
    "2027-12-31", // 연말 휴장
  ];

  const US = [
    // 2026
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
    "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    // 2027
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
    "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  ];

  // 그 시장 현지 날짜("YYYY-MM-DD")와 요일. 브라우저가 어느 시간대에 있든 같은 답을 냅니다.
  // (예전 index.html은 요일은 기기 시간, 날짜는 UTC로 봐서 한국 아침 9시 전엔 전날 날짜로 판정했습니다.)
  function localParts(timeZone, date) {
    const d = date || new Date();
    const iso = d.toLocaleDateString("en-CA", { timeZone });
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(d);
    return { iso, weekend: weekday === "Sat" || weekday === "Sun" };
  }

  function isKrHoliday(date) {
    const p = localParts("Asia/Seoul", date);
    return p.weekend || KR.includes(p.iso);
  }
  function isUsHoliday(date) {
    const p = localParts("America/New_York", date);
    return p.weekend || US.includes(p.iso);
  }

  const api = { KR_HOLIDAYS: KR, US_HOLIDAYS: US, isKrHoliday, isUsHoliday };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MARKET_HOLIDAYS = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
