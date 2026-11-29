import { clearPrefixLength, decryptFrame, encryptFrame, parseFrameHeader, type FrameKind, type FrameType } from './mediaE2EEFrame'

// 帧格式（明文前缀 + 帧头 + 密文）见 mediaE2EEFrame.ts
const REPLAY_WINDOW_SIZE = 128

interface SendKeyState {
  epoch: number
  key: CryptoKey
}

interface ReceiveKeyState {
  epoch: number
  key: CryptoKey
}

interface Diagnostics {
  encryptedFrames: number
  decryptedFrames: number
  decryptFailures: number
  missingReceiveKeys: number
  unknownEpochs: number
  sendKeySet: number
  receiveKeySet: number
}

const receiveKeys = new Map<string, ReceiveKeyState>()
const diagnostics: Diagnostics = {
  encryptedFrames: 0,
  decryptedFrames: 0,
  decryptFailures: 0,
  missingReceiveKeys: 0,
  unknownEpochs: 0,
  sendKeySet: 0,
  receiveKeySet: 0,
}

let currentSendKey: SendKeyState | null = null
let sendCounter = 0
let diagnosticsSeq = 0

// 重放滑动窗口：trackId:epoch -> { highest, bitmap }（最低位代表 highest）
const replayWindows = new Map<string, { highest: number; bitmap: bigint }>()

// 检查并更新重放窗口。返回 true 表示首次出现（接受），false 表示重放/过旧（丢弃）。
function checkAndUpdateReplay(windowKey: string, counter: number): boolean {
  let win = replayWindows.get(windowKey)
  if (!win) {
    win = { highest: counter, bitmap: 1n }
    replayWindows.set(windowKey, win)
    return true
  }
  if (counter > win.highest) {
    const shift = counter - win.highest
    if (shift >= REPLAY_WINDOW_SIZE) {
      win.bitmap = 1n
    } else {
      win.bitmap = (win.bitmap << BigInt(shift)) | 1n
      const mask = (1n << BigInt(REPLAY_WINDOW_SIZE)) - 1n
      win.bitmap &= mask
    }
    win.highest = counter
    return true
  }
  const offset = win.highest - counter
  if (offset >= REPLAY_WINDOW_SIZE) {
    return false
  }
  const bit = 1n << BigInt(offset)
  if ((win.bitmap & bit) !== 0n) {
    return false
  }
  win.bitmap |= bit
  return true
}

function report(type: string, details: Record<string, unknown> = {}) {
  diagnosticsSeq++
  postMessage({
    type: 'diagnostics',
    event: type,
    seq: diagnosticsSeq,
    diagnostics: { ...diagnostics },
    ...details,
  })
}

async function importAesKey(keyBase64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(keyBase64), c => c.charCodeAt(0))
  return crypto.subtle.importKey('raw', raw.buffer as ArrayBuffer, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

onrtctransform = (event: RTCRtpTransformEvent) => {
  const { readable, writable, options } = event.transformer
  const direction = options?.direction

  report(direction === 'send' ? 'sender-transform-attached' : 'receiver-transform-attached', {
    trackId: options.trackId,
    kind: options.kind,
  })

  const reader = readable.getReader()
  const writer = writable.getWriter()

  const processFrame = async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        const kind: FrameKind = options.kind === 'audio' ? 'audio' : 'video'
        const frameType: FrameType = (value as unknown as { type?: FrameType }).type
        const prefix = clearPrefixLength(kind, frameType, value.data.byteLength)

        if (direction === 'send' && currentSendKey) {
          try {
            sendCounter = (sendCounter + 1) >>> 0
            const encrypted = await encryptFrame(value.data, currentSendKey.key, currentSendKey.epoch, sendCounter, prefix)
            value.data = encrypted
            diagnostics.encryptedFrames++
            if (diagnostics.encryptedFrames === 1 || diagnostics.encryptedFrames % 300 === 0) {
              report('frame-encrypted')
            }
          } catch {
            diagnostics.decryptFailures++
            report('frame-encrypt-failed')
          }
        } else if (direction === 'recv') {
          const parsed = parseFrameHeader(value.data, prefix)
          if (parsed) {
            const keyEntry = receiveKeys.get(`${options.trackId}:${parsed.epoch}`)
            if (keyEntry) {
              // 先解密认证（AAD 覆盖明文前缀与帧头），认证通过后再做重放窗口检查：
              // 解密失败的帧不污染重放窗口。
              const decrypted = await decryptFrame(value.data, keyEntry.key, prefix)
              if (decrypted !== null) {
                if (!checkAndUpdateReplay(`${options.trackId}:${parsed.epoch}`, parsed.counter)) {
                  diagnostics.unknownEpochs++
                  report('replay-detected', { trackId: options.trackId, epoch: parsed.epoch })
                  continue // 丢弃重放帧，不写入解码器
                }
                value.data = decrypted
                diagnostics.decryptedFrames++
                if (diagnostics.decryptedFrames === 1 || diagnostics.decryptedFrames % 300 === 0) {
                  report('frame-decrypted')
                }
              } else {
                diagnostics.decryptFailures++
                report('frame-decrypt-failed', { trackId: options.trackId, epoch: parsed.epoch })
                continue // 认证失败：丢弃，不将密文下发给解码器
              }
            } else {
              // fail-closed：E2EE 会话中缺密钥的帧直接丢弃，
              // 绝不把未加密/未认证内容下发给解码器（防降级攻击）；
              // 密钥分发到达（set-receive-key）后媒体自动恢复。
              diagnostics.missingReceiveKeys++
              diagnostics.unknownEpochs++
              if (diagnostics.missingReceiveKeys === 1 || diagnostics.missingReceiveKeys % 300 === 0) {
                report('missing-receive-key', { trackId: options.trackId, epoch: parsed.epoch })
              }
              continue
            }
          } else {
            // 无有效帧头：E2EE 会话中不允许明文帧，丢弃
            diagnostics.missingReceiveKeys++
            report('missing-receive-key', { trackId: options.trackId })
            continue
          }
        } else {
          // 发送方向但未设置发送密钥：fail-closed，丢弃帧不发明文
          if (diagnostics.missingReceiveKeys % 300 === 0) {
            report('send-key-missing', { trackId: options.trackId })
          }
          diagnostics.missingReceiveKeys++
          continue
        }

        await writer.write(value)
      }
    } catch {
      report('transform-stream-closed', { direction, trackId: options.trackId })
    } finally {
      writer.releaseLock()
    }
  }

  processFrame()
}

onmessage = (event: MessageEvent) => {
  const { type, keyBase64, epoch, trackId } = event.data

  switch (type) {
    case 'set-send-key':
      importAesKey(keyBase64).then(key => {
        currentSendKey = { epoch, key }
        diagnostics.sendKeySet++
        report('send-key-set', { epoch })
      }).catch(() => {
        report('send-key-failed', { epoch })
      })
      break

    case 'set-receive-key':
      importAesKey(keyBase64).then(key => {
        receiveKeys.set(`${trackId}:${epoch}`, { epoch, key })
        diagnostics.receiveKeySet++
        report('receive-key-set', { trackId, epoch })
      }).catch(() => {
        report('receive-key-failed', { trackId, epoch })
      })
      break

    case 'remove-receive-keys':
      for (const k of receiveKeys.keys()) {
        if (k.startsWith(`${trackId}:`)) receiveKeys.delete(k)
      }
      report('receive-keys-removed', { trackId })
      break

    case 'clear':
      currentSendKey = null
      sendCounter = 0
      receiveKeys.clear()
      replayWindows.clear()
      report('cleared')
      break
  }
}

export {}
