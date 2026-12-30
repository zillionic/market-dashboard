// lib/zipText.js
// -----------------------------------------------------------------------------
// DART document.xml(공시 원문)은 zip으로 옵니다. 새 패키지 없이 Node 내장 zlib만으로
// zip 안의 파일들을 텍스트로 꺼내는 최소 구현입니다(중앙 디렉터리 → 로컬 헤더 → 압축 해제).
// 저장(0)·deflate(8) 방식만 지원하며, DART 원문은 이 둘 중 하나입니다.
// -----------------------------------------------------------------------------
const zlib = require("zlib");

function unzipEntries(buf) {
  // 끝에서 End of Central Directory(0x06054b50)를 찾습니다.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip 형식이 아닙니다");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else continue;
    out.push({ name, data });
  }
  return out;
}

// DART 원문은 대부분 UTF-8이지만, 문서 안 meta가 euc-kr이라고 적혀 있어도 실제로는
// UTF-8인 경우가 있어 선언을 믿지 않고 UTF-8로 먼저 엄격하게 읽어보고, 깨지면 EUC-KR로 읽습니다.
function decodeXml(data) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { return new TextDecoder("euc-kr").decode(data); }
}

module.exports = { unzipEntries, decodeXml };
