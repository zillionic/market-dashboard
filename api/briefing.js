// api/briefing.js
// -----------------------------------------------------------------------------
// 대시보드가 페이지 로드 시 호출하는 "읽기 전용" 엔드포인트입니다.
// cron-briefing.js가 매일 아침 저장해둔 요약을 Upstash에서 그대로 읽어오기만 해서,
// 여기엔 Claude API 호출이 없습니다 (몇 번을 새로고침해도 비용 0원).
//
// 호출: GET https://<your-project>.vercel.app/api/briefing
//
// 날짜별 아카이브(지난 시황 다시 보기)도 함수 개수 제한(Hobby 12개) 때문에 여기서 같이 읽습니다:
//   GET /api/briefing?archive=list         → { entries: [{ date, krDate, usDate, krComplete }, ...] } (최신순)
//   GET /api/briefing?date=YYYY-MM-DD      → 그날 기록 하나 (저장 구조는 lib/archive.js 참고)
// -----------------------------------------------------------------------------

const archive = require("../lib/archive");
const { DATE_RE } = archive;

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

// [미리보기 전용 — main에 합치지 않음] 미리보기 배포엔 Upstash 연결이 없어서, 날짜별 화면을
// 볼 수 있도록 lib/archivePreviewFixture.js의 예시 기록을 대신 읽습니다.
const fixture = !UPSTASH_URL ? require("../lib/archivePreviewFixture") : null;
const readIndex = async () => (fixture ? fixture.index : archive.readIndex());
const readDay = async (date) => (fixture ? fixture.days[date] || null : archive.readDay(date));

module.exports = async function handler(req, res) {
  if (req.query.archive === "list") {
    try {
      const entries = await readIndex();
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ entries });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  if (req.query.date !== undefined) {
    if (!DATE_RE.test(req.query.date)) {
      res.status(400).json({ error: "date는 YYYY-MM-DD 형식이어야 합니다." });
      return;
    }
    try {
      const entry = await readDay(req.query.date);
      if (!entry) {
        res.status(404).json({ error: `${req.query.date} 기록이 없습니다.` });
        return;
      }
      // 지난 기록은 다음 날 국내 업종이 한 번 채워지는 것 말고는 바뀌지 않아서 잠깐 캐시해도 됩니다.
      res.setHeader("Cache-Control", entry.krComplete ? "public, s-maxage=3600" : "no-store");
      res.status(200).json(entry);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  try {
    const r = await fetch(`${UPSTASH_URL}/get/briefing:latest`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
    });
    if (!r.ok) throw new Error(`Upstash 조회 실패: ${r.status}`);

    const json = await r.json();
    if (!json.result) {
      res.status(404).json({ error: "아직 생성된 시황 요약이 없습니다. cron-briefing이 한 번은 실행돼야 합니다." });
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(JSON.parse(json.result));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
