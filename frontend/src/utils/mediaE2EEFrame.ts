// 媒体帧加密格式（Worker 与单元测试共用，纯函数，不依赖 DOM）。
//
// 帧布局：[明文前缀 N 字节][帧头 25 字节][AES-GCM 密文(含 16 字节 tag)]
//
// 【为什么要留明文前缀】浏览器接收端在把帧交给解码器之前，会先读编码帧开头的几个字节判断
// 这是不是关键帧（VP8 payload header 的 P 位、起始码与尺寸）。如果把整帧全部加密，这些字节
// 变成随机数，Chromium 要么等不到"关键帧"要么把花帧喂给解码器，远端画面永远是黑的——这正是
// 完整 E2E 里"视频元素存在但 videoWidth 一直为 0"的原因。做法与 Jitsi/libwebrtc 的 frame
// encryptor 一致：视频关键帧留 10 字节、非关键帧留 3 字节、音频留 1 字节（Opus TOC）不加密。
// 前缀只暴露帧类型/尺寸等元数据，不含画面内容；它与帧头一起作为 AAD 参与认证，篡改即丢弃。

export const MAGIC = new Uint8Array([0x4d, 0x45, 0x32, 0x45]) // "ME2E"
export const VERSION = 3
// 头部：magic(4) + version(1) + epoch(4) + counter(4) + iv(12) = 25 字节
// counter 为发送方单调递增序号，接收方据此做重放防护（滑动窗口）
export const HEADER_SIZE = 4 + 1 + 4 + 4 + 12
// AAD 覆盖的帧头长度：magic+version+epoch+counter（不含 IV）
const AAD_HEADER_BYTES = 13

export type FrameKind = 'audio' | 'video'
export type FrameType = 'key' | 'delta' | 'empty' | undefined

export function clearPrefixLength(kind: FrameKind, frameType: FrameType, frameLength: number): number {
  let n: number
  if (kind === 'video') {
    n = frameType === 'key' ? 10 : 3
  } else {
    n = 1
  }
  return Math.min(n, frameLength)
}

export interface ParsedHeader {
  epoch: number
  counter: number
  iv: Uint8Array
  payloadOffset: number
}

export function encodeFrameHeader(epoch: number, counter: number, iv: Uint8Array): Uint8Array {
  const header = new Uint8Array(HEADER_SIZE)
  header.set(MAGIC, 0)
  header[4] = VERSION
  const view = new DataView(header.buffer)
  view.setUint32(5, epoch, false)
  view.setUint32(9, counter, false)
  header.set(iv, 13)
  return header
}

// 从 offset（明文前缀长度）处解析帧头；不是本格式的帧返回 null
export function parseFrameHeader(data: ArrayBuffer, offset: number): ParsedHeader | null {
  if (data.byteLength < offset + HEADER_SIZE) return null
  const bytes = new Uint8Array(data, offset, HEADER_SIZE)
  if (bytes[0] !== MAGIC[0] || bytes[1] !== MAGIC[1] || bytes[2] !== MAGIC[2] || bytes[3] !== MAGIC[3]) return null
  if (bytes[4] !== VERSION) return null
  const view = new DataView(data, offset, HEADER_SIZE)
  const epoch = view.getUint32(5, false)
  const counter = view.getUint32(9, false)
  const iv = bytes.slice(13, 25)
  return { epoch, counter, iv, payloadOffset: offset + HEADER_SIZE }
}

function buildAAD(prefix: Uint8Array, headerBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // 显式用 ArrayBuffer 分配：TS 5.7+ 的 Uint8Array<ArrayBufferLike> 不能直接作为 BufferSource
  const aad = new Uint8Array(new ArrayBuffer(prefix.length + AAD_HEADER_BYTES))
  aad.set(prefix, 0)
  aad.set(headerBytes.subarray(0, AAD_HEADER_BYTES), prefix.length)
  return aad
}

export async function encryptFrame(
  frameData: ArrayBuffer,
  key: CryptoKey,
  epoch: number,
  counter: number,
  prefixLength: number,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<ArrayBuffer> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const header = encodeFrameHeader(epoch, counter, iv)
  const prefix = new Uint8Array(frameData, 0, prefixLength)
  const body = new Uint8Array(frameData, prefixLength)
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: buildAAD(prefix, header), tagLength: 128 },
    key,
    body,
  )
  const result = new Uint8Array(prefixLength + header.length + ciphertext.byteLength)
  result.set(prefix, 0)
  result.set(header, prefixLength)
  result.set(new Uint8Array(ciphertext), prefixLength + header.length)
  return result.buffer as ArrayBuffer
}

// 解密成功返回原始帧（明文前缀 + 解密后的正文）；认证失败返回 null
export async function decryptFrame(
  frameData: ArrayBuffer,
  key: CryptoKey,
  prefixLength: number,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<ArrayBuffer | null> {
  const parsed = parseFrameHeader(frameData, prefixLength)
  if (!parsed) return null
  const prefix = new Uint8Array(frameData, 0, prefixLength)
  const header = new Uint8Array(frameData, prefixLength, HEADER_SIZE)
  const ciphertext = new Uint8Array(frameData, parsed.payloadOffset)
  try {
    const plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(parsed.iv) as Uint8Array<ArrayBuffer>, additionalData: buildAAD(prefix, header), tagLength: 128 },
      key,
      ciphertext,
    )
    const result = new Uint8Array(prefixLength + plaintext.byteLength)
    result.set(prefix, 0)
    result.set(new Uint8Array(plaintext), prefixLength)
    return result.buffer as ArrayBuffer
  } catch {
    return null
  }
}
