// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import { clearPrefixLength, decryptFrame, encryptFrame, HEADER_SIZE, parseFrameHeader } from './mediaE2EEFrame'

const subtle = webcrypto.subtle as unknown as SubtleCrypto

async function key() {
  return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as Promise<CryptoKey>
}

function fakeVP8Keyframe(size = 64): ArrayBuffer {
  const b = new Uint8Array(size)
  // VP8 keyframe：payload header 3 字节（P 位为 0）+ 起始码 9d 01 2a + 宽高
  b.set([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01], 0)
  for (let i = 10; i < size; i++) b[i] = i & 0xff
  return b.buffer as ArrayBuffer
}

describe('媒体帧加密格式', () => {
  it('明文前缀：视频关键帧 10 字节、非关键帧 3 字节、音频 1 字节，且不超过帧长', () => {
    expect(clearPrefixLength('video', 'key', 100)).toBe(10)
    expect(clearPrefixLength('video', 'delta', 100)).toBe(3)
    expect(clearPrefixLength('audio', undefined, 100)).toBe(1)
    expect(clearPrefixLength('video', 'key', 4)).toBe(4)
  })

  it('关键帧的 VP8 头部字节保持明文（浏览器据此识别关键帧），正文被加密，解密后逐字节还原', async () => {
    const k = await key()
    const frame = fakeVP8Keyframe()
    const prefix = clearPrefixLength('video', 'key', frame.byteLength)
    const encrypted = await encryptFrame(frame, k, 1, 7, prefix, subtle)

    const enc = new Uint8Array(encrypted)
    expect(Array.from(enc.subarray(0, 10))).toEqual(Array.from(new Uint8Array(frame).subarray(0, 10)))
    expect(encrypted.byteLength).toBe(frame.byteLength + HEADER_SIZE + 16)
    const header = parseFrameHeader(encrypted, prefix)
    expect(header).toMatchObject({ epoch: 1, counter: 7, payloadOffset: prefix + HEADER_SIZE })
    // 正文不应以明文出现
    expect(Array.from(enc.subarray(prefix + HEADER_SIZE, prefix + HEADER_SIZE + 8))).not.toEqual(
      Array.from(new Uint8Array(frame).subarray(10, 18)),
    )

    const decrypted = await decryptFrame(encrypted, k, prefix, subtle)
    expect(decrypted).not.toBeNull()
    expect(Array.from(new Uint8Array(decrypted!))).toEqual(Array.from(new Uint8Array(frame)))
  })

  it('篡改明文前缀或帧头即认证失败；错误的前缀长度无法解析', async () => {
    const k = await key()
    const frame = fakeVP8Keyframe()
    const encrypted = await encryptFrame(frame, k, 2, 1, 10, subtle)

    const tamperedPrefix = encrypted.slice(0)
    new Uint8Array(tamperedPrefix)[1] ^= 0xff
    expect(await decryptFrame(tamperedPrefix, k, 10, subtle)).toBeNull()

    const tamperedCounter = encrypted.slice(0)
    new Uint8Array(tamperedCounter)[10 + 12] ^= 0x01
    expect(await decryptFrame(tamperedCounter, k, 10, subtle)).toBeNull()

    expect(parseFrameHeader(encrypted, 3)).toBeNull()
    expect(await decryptFrame(encrypted, k, 3, subtle)).toBeNull()
  })

  it('音频帧（1 字节 TOC 明文）与非关键帧（3 字节）同样可往返', async () => {
    const k = await key()
    for (const [kind, type] of [['audio', undefined], ['video', 'delta']] as const) {
      const frame = new Uint8Array(40).map((_, i) => (i * 7) & 0xff).buffer as ArrayBuffer
      const prefix = clearPrefixLength(kind, type, frame.byteLength)
      const encrypted = await encryptFrame(frame, k, 1, 1, prefix, subtle)
      const decrypted = await decryptFrame(encrypted, k, prefix, subtle)
      expect(Array.from(new Uint8Array(decrypted!))).toEqual(Array.from(new Uint8Array(frame)))
    }
  })
})
