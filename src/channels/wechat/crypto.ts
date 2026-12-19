import { createCipheriv, createDecipheriv } from 'node:crypto'

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/** Encrypt buffer using AES-128-ECB with PKCS7 padding (WeChat iLink CDN format). */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128-ECB key must be 16 bytes, got ${key.length}`)
  }
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/** Decrypt buffer using AES-128-ECB with PKCS7 padding. */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`AES-128-ECB key must be 16 bytes, got ${key.length}`)
  }
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Compute PKCS7-padded ciphertext length for AES-128-ECB. */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

/**
 * Parse CDNMedia.aes_key (base64 string) into a raw 16-byte AES-128 key.
 * Supports both wire encodings used by WeChat iLink:
 * 1) base64(16 raw bytes)
 * 2) base64(32 ASCII hex chars) -> hex-decoded to 16 raw bytes
 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64.trim(), 'base64')
  if (decoded.length === 16) {
    return decoded
  }
  if (decoded.length === 32) {
    const ascii = decoded.toString('ascii')
    if (/^[0-9a-fA-F]{32}$/.test(ascii)) {
      return Buffer.from(ascii, 'hex')
    }
  }
  throw new Error(
    `Invalid WeChat CDN aes_key: expected 16 raw bytes or 32-char hex string after base64 decode, got ${decoded.length} bytes`
  )
}

/**
 * Losslessly quote uint64 numeric ID fields (message_id, msg_id, svr_id) before JSON.parse
 * so 64-bit WeChat message IDs never lose precision as JS IEEE-754 numbers.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  let out = ''
  let i = 0
  const len = rawText.length

  while (i < len) {
    if (rawText[i] !== '"') {
      out += rawText[i++]
      continue
    }

    const strStart = i
    i++
    let escaped = false
    while (i < len) {
      const ch = rawText[i++]
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        break
      }
    }
    const token = rawText.slice(strStart, i)
    out += token

    let cursor = i
    while (cursor < len && /\s/.test(rawText[cursor])) cursor++
    if (rawText[cursor] !== ':') continue

    let key: unknown
    try {
      key = JSON.parse(token)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

    out += rawText.slice(i, cursor + 1)
    cursor++
    while (cursor < len && /\s/.test(rawText[cursor])) {
      out += rawText[cursor++]
    }

    const numStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (cursor < len && /\d/.test(rawText[cursor])) cursor++

    if (cursor > numStart && !(cursor === numStart + 1 && rawText[numStart] === '-')) {
      out += `"${rawText.slice(numStart, cursor)}"`
      i = cursor
    } else {
      i = numStart
    }
  }

  return JSON.parse(out) as T
}

export function buildCdnDownloadUrl(encryptedQueryParam: string, cdnBaseUrl: string): string {
  const base = cdnBaseUrl.replace(/\/+$/, '')
  return `${base}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

export function buildCdnUploadUrl(params: {
  cdnBaseUrl: string
  uploadParam: string
  filekey: string
}): string {
  const base = params.cdnBaseUrl.replace(/\/+$/, '')
  return `${base}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`
}
