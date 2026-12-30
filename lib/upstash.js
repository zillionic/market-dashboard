// lib/upstash.js
// -----------------------------------------------------------------------------
// Upstash Redis REST 공통 호출. 예전엔 cron-briefing.js·history.js·calendar.js·briefing.js·
// kr-sector-reasons.js·archive.js·krEarnings.js가 같은 fetch 코드를 각자 들고 있었고, 그중
// 몇 곳은 타임아웃이 없었습니다(Upstash가 멈추면 함수 시간 전체를 잡아먹음).
//
//   redisGet(key)          → 저장된 JSON 값(없으면 null)
//   redisSet(key, value)   → JSON으로 저장
//   redisCommand(["SET", key, "v", "NX", "EX", 60]) → 원시 명령 결과
// 모든 호출은 8초 타임아웃입니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");

const TIMEOUT_MS = 8000;
const url = () => process.env.UPSTASH_REDIS_REST_URL;
const auth = () => ({ Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` });
const hasRedis = () => !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);

async function redisGet(key) {
  const res = await fetchWithTimeout(`${url()}/get/${encodeURIComponent(key)}`, { headers: auth() }, TIMEOUT_MS);
  if (!res.ok) throw new Error(`Upstash 조회 실패 (${key}, ${res.status})`);
  const json = await res.json();
  return json.result ? JSON.parse(json.result) : null;
}

async function redisSet(key, value) {
  const res = await fetchWithTimeout(`${url()}/set/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: auth(),
    body: JSON.stringify(value),
  }, TIMEOUT_MS);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Upstash 저장 실패 (${key}, ${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
}

async function redisCommand(args) {
  const res = await fetchWithTimeout(url(), {
    method: "POST",
    headers: auth(),
    body: JSON.stringify(args),
  }, TIMEOUT_MS);
  if (!res.ok) throw new Error(`Upstash 명령 실패 (${args[0]}, ${res.status})`);
  const json = await res.json();
  if (json.error) throw new Error(`Upstash 명령 오류 (${args[0]}): ${json.error}`);
  return json.result;
}

module.exports = { redisGet, redisSet, redisCommand, hasRedis };
