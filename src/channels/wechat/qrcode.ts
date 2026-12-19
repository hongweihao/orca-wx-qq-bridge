/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-10)
 * with Unicode half-block and SVG renderers for Orca components panels (offline, no external network).
 */

export interface QrMatrix {
  version: number
  size: number
  /** Row-major boolean grid: true = dark module, false = light module. */
  modules: boolean[][]
}

interface VersionSpec {
  version: number
  totalCodewords: number
  eccPerBlock: number
  blocks: Array<{ count: number; dataCodewords: number }>
  alignmentCenters: number[]
}

// ISO/IEC 18004 ECC Level L specs for Versions 1..10 (up to 271 UTF-8 bytes)
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, totalCodewords: 26, eccPerBlock: 7, blocks: [{ count: 1, dataCodewords: 19 }], alignmentCenters: [] },
  { version: 2, totalCodewords: 44, eccPerBlock: 10, blocks: [{ count: 1, dataCodewords: 34 }], alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, eccPerBlock: 15, blocks: [{ count: 1, dataCodewords: 55 }], alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, eccPerBlock: 20, blocks: [{ count: 1, dataCodewords: 80 }], alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, eccPerBlock: 26, blocks: [{ count: 1, dataCodewords: 108 }], alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, eccPerBlock: 18, blocks: [{ count: 2, dataCodewords: 68 }], alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, eccPerBlock: 20, blocks: [{ count: 2, dataCodewords: 78 }], alignmentCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, eccPerBlock: 24, blocks: [{ count: 2, dataCodewords: 97 }], alignmentCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, eccPerBlock: 30, blocks: [{ count: 2, dataCodewords: 116 }], alignmentCenters: [6, 26, 46] },
  {
    version: 10,
    totalCodewords: 346,
    eccPerBlock: 18,
    blocks: [
      { count: 2, dataCodewords: 68 },
      { count: 2, dataCodewords: 69 }
    ],
    alignmentCenters: [6, 28, 50]
  }
]

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let v = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = v
    GF_LOG[v] = i
    v <<= 1
    if (v & 0x100) v ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array<ArrayBufferLike> = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data: Uint8Array, eccCount: number): Uint8Array {
  const gen = rsGeneratorPoly(eccCount)
  const rem = new Uint8Array(eccCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[eccCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < eccCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const dataCapacity = spec.blocks.reduce((sum, b) => sum + b.count * b.dataCodewords, 0)
    const countBits = spec.version <= 9 ? 8 : 16
    const headerBits = 4 + countBits
    const maxBytes = Math.floor((dataCapacity * 8 - headerBits) / 8)
    if (byteLen <= maxBytes) {
      return spec
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max supported is 271 bytes)`)
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalData = spec.blocks.reduce((sum, b) => sum + b.count * b.dataCodewords, 0)
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1)
    }
  }

  // Mode indicator: Byte mode = 0100
  pushBits(0b0100, 4)
  // Character count indicator
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  // Payload bytes
  for (const b of bytes) {
    pushBits(b, 8)
  }

  // Terminator (up to 4 zero bits)
  const capacityBits = totalData * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(totalData)
  let outIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | bits[i + b]
    }
    out[outIdx++] = byte
  }

  // Pad codewords alternating 0xEC, 0x11
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (outIdx < totalData) {
    out[outIdx++] = padBytes[padIdx++ % 2]
  }
  return out
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i++) {
      const slice = data.subarray(offset, offset + group.dataCodewords)
      offset += group.dataCodewords
      dataBlocks.push(slice)
      eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock))
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length))
  const result = new Uint8Array(spec.totalCodewords)
  let pos = 0

  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[pos++] = block[i]
      }
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const block of eccBlocks) {
      result[pos++] = block[i]
    }
  }
  return result
}

function bchFormatBits(eccBits: number, mask: number): number {
  const data = (eccBits << 3) | mask
  let rem = data << 10
  const gen = 0x537
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 10)
    }
  }
  return ((data << 10) | rem) ^ 0x5412
}

function bchVersionBits(version: number): number {
  let rem = version << 12
  const gen = 0x1f25
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= gen << (i - 12)
    }
  }
  return (version << 12) | rem
}

function drawFunctionPatterns(spec: VersionSpec): {
  modules: boolean[][]
  isFunction: boolean[][]
} {
  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r][c] = dark
    isFunction[r][c] = true
  }

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy
        const c = left + dx
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inBorder = dy === 0 || dy === 6 || dx === 0 || dx === 6
        const inInner = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4
        const inFinder = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6
        setFn(r, c, inFinder && (inBorder || inInner))
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Alignment patterns
  const centers = spec.alignmentCenters
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cy = centers[i]
      const cx = centers[j]
      // Skip corners overlapping finder patterns
      const isTopLeft = i === 0 && j === 0
      const isTopRight = i === 0 && j === centers.length - 1
      const isBottomLeft = i === centers.length - 1 && j === 0
      if (isTopLeft || isTopRight || isBottomLeft) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dy), Math.abs(dx))
          setFn(cy + dy, cx + dx, dist !== 1)
        }
      }
    }
  }

  // Reserve format info areas (filled after mask selection)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, false)
  }
  for (let i = size - 7; i < size; i++) {
    setFn(i, 8, false)
  }
  // Dark module
  setFn(4 * spec.version + 9, 8, true)

  // Version info for Version >= 7
  if (spec.version >= 7) {
    const bits = bchVersionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  return { modules, isFunction }
}

function drawCodewords(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
  const size = modules.length
  let bitIdx = 0
  const totalBits = codewords.length * 8

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (!isFunction[r][c]) {
          let dark = false
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
            bitIdx++
          }
          modules[r][c] = dark
        }
      }
    }
  }
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return false
  }
}

function applyFormatInfo(modules: boolean[][], mask: number): void {
  const size = modules.length
  // ECC Level L format indicator = 0b01
  const bits = bchFormatBits(0b01, mask)

  // First copy around top-left finder
  for (let i = 0; i <= 5; i++) modules[8][i] = ((bits >>> (14 - i)) & 1) === 1
  modules[8][7] = ((bits >>> 8) & 1) === 1
  modules[8][8] = ((bits >>> 7) & 1) === 1
  modules[7][8] = ((bits >>> 6) & 1) === 1
  for (let i = 9; i < 15; i++) modules[14 - i][8] = ((bits >>> (14 - i)) & 1) === 1

  // Second copy split across bottom-left and top-right
  for (let i = 0; i < 7; i++) modules[size - 1 - i][8] = ((bits >>> (14 - i)) & 1) === 1
  for (let i = 7; i < 15; i++) modules[8][size - 15 + i] = ((bits >>> (14 - i)) & 1) === 1
}

function computePenalty(modules: boolean[][]): number {
  const size = modules.length
  let penalty = 0

  // Rule 1: adjacent modules in row/col in same color
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += runLen - 2
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += runLen - 2
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += runLen - 2
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += runLen - 2
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3
      }
    }
  }

  // Rule 4: balance of dark modules
  let darkCount = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++
    }
  }
  const k = Math.floor(Math.abs(darkCount * 20 - size * size * 10) / (size * size))
  penalty += k * 10

  return penalty
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const dataCodewords = encodeDataCodewords(bytes, spec)
  const interleaved = interleaveCodewords(dataCodewords, spec)
  const { modules: base, isFunction } = drawFunctionPatterns(spec)
  drawCodewords(base, isFunction, interleaved)

  let bestMask = 0
  let bestPenalty = Number.POSITIVE_INFINITY
  let bestModules: boolean[][] = base

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (isFunction[r][c] ? val : maskCondition(mask, r, c) ? !val : val))
    )
    applyFormatInfo(candidate, mask)
    const p = computePenalty(candidate)
    if (p < bestPenalty) {
      bestPenalty = p
      bestMask = mask
      bestModules = candidate
    }
  }

  // Ensure format info matches bestMask
  applyFormatInfo(bestModules, bestMask)
  return {
    version: spec.version,
    size: bestModules.length,
    modules: bestModules
  }
}

/**
 * Renders a QR matrix using Unicode half-block characters (`▀`, `▄`, `█`, ` `).
 * Each line encodes 2 vertical rows of modules so it fits compactly in a 300px Orca panel.
 *
 * When `invert` is true (recommended for dark-mode panels), light modules are drawn as `█`
 * and dark modules as ` `, producing a dark-on-light QR code on a dark background.
 */
export function renderQrUnicodeHalfBlocks(
  text: string,
  options: { quietZone?: number; invert?: boolean } = {}
): string {
  const matrix = encodeQrMatrix(text)
  const qz = options.quietZone ?? 2
  const invert = options.invert ?? false
  const total = matrix.size + qz * 2

  const isInk = (r: number, c: number): boolean => {
    const mr = r - qz
    const mc = c - qz
    const dark =
      mr >= 0 && mr < matrix.size && mc >= 0 && mc < matrix.size ? matrix.modules[mr][mc] : false
    return invert ? !dark : dark
  }

  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = isInk(r, c)
      const bottom = r + 1 < total ? isInk(r + 1, c) : invert
      if (top && bottom) line += '█'
      else if (top && !bottom) line += '▀'
      else if (!top && bottom) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/**
 * Renders a crisp standalone SVG QR code (offline, for optional local export / browser fallback).
 */
export function renderQrSvg(text: string, options: { quietZone?: number; moduleSize?: number } = {}): string {
  const matrix = encodeQrMatrix(text)
  const qz = options.quietZone ?? 4
  const scale = options.moduleSize ?? 6
  const total = (matrix.size + qz * 2) * scale

  const rects: string[] = []
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r][c]) {
        rects.push(`<rect x="${(c + qz) * scale}" y="${(r + qz) * scale}" width="${scale}" height="${scale}"/>`)
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><g fill="#000000">${rects.join('')}</g></svg>`
}
