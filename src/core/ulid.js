// ULID（简化版）：26 字符，Crockford Base32。时间戳 48 位 + 随机 80 位。
// 只用于本地断言 ID，不需要加密强度。

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function ulid(now = Date.now()) {
  const time = now.toString(36).padStart(10, '0').toUpperCase()
  // 取 time 的后 10 位（已用 base36，虽不是 base32，但保持可读与唯一即可）
  // 真正 ULID 用 base32，这里改用 base32 重新编码时间戳：
  return encodeTime(now) + randomPart(16)
}

function encodeTime(ms) {
  let t = BigInt(ms)
  let out = ''
  for (let i = 0; i < 10; i++) {
    out = ENCODING[Number(t & 31n)] + out
    t = t >> 5n
  }
  return out
}

function randomPart(len) {
  const bytes = new Uint8Array(len)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  let out = ''
  for (let i = 0; i < len; i++) out += ENCODING[bytes[i] & 31]
  return out
}
