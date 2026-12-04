import type { RecordKind, Source } from '@shared/types'
import { km } from './api'

const RATE = 16000
const FRAME = 320 // 20 ms
const FRAMES_PER_POST = 5 // A renderer wake-up per 100 ms instead of 20; the detector still sees every 20 ms frame.

// Inlined and loaded from a Blob to keep the build single-file and CSP-checked.
const WORKLET = `
class Pcm extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${FRAME * FRAMES_PER_POST}); this.n = 0 }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i]
      if (this.n === ${FRAME * FRAMES_PER_POST}) { this.port.postMessage(this.buf.slice(0)); this.n = 0 }
    }
    return true
  }
}
registerProcessor('km-pcm', Pcm)
`
let workletUrl: string | null = null

export interface VadConfig {
  startFrames: number
  hangoverFrames: number
  prerollFrames: number
  maxFrames: number
  partialEveryFrames: number
  minSpeechFrames: number
}

const VAD: VadConfig = {
  startFrames: 2,
  hangoverFrames: 35,
  prerollFrames: 15,
  maxFrames: 1000,
  // Every 2 s: a partial holds the GPU for about a second, and a final that arrives meanwhile has to wait for it.
  partialEveryFrames: 100,
  // 120 ms: "да" and "нет" barely reach 300 ms. Noise that slips through is Silero's job, right after this.
  minSpeechFrames: 6
}

export interface Utterance {
  id: string
  startAt: number
  pcm: Int16Array
}

/** Energy VAD with an adaptive noise floor: cheap, deterministic, good enough to cut turns for whisper. */
export class Vad {
  private noise = 0.003
  private run = 0
  private silence = 0
  private speech = 0
  private frames: Float32Array[] = []
  private preroll: Float32Array[] = []
  private active = false
  private sinceStart = 0
  private startAt = 0
  private id = ''
  private peak = 0

  constructor(
    private onPartial: (u: Utterance) => void,
    private onFinal: (u: Utterance) => void,
    private cfg: VadConfig = VAD
  ) {}

  push(frame: Float32Array, now: number): number {
    let sum = 0
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
    const rms = Math.sqrt(sum / frame.length)
    if (!this.active) this.noise = rms < this.noise ? this.noise * 0.9 + rms * 0.1 : this.noise * 0.998 + rms * 0.002
    // Low floors on purpose: a quiet remote voice peaks near 0.005 here, and a missed word can't be recovered later, while a false start only costs a Silero pass.
    const startThr = Math.max(0.002, this.noise * 3)
    // Relative to the voice too: room hum above the floor would otherwise hold a phrase open up to the 20 s limit.
    const keepThr = Math.max(0.0012, this.noise * 2, this.peak * 0.08)
    if (!this.active) {
      this.preroll.push(frame)
      if (this.preroll.length > this.cfg.prerollFrames) this.preroll.shift()
      this.run = rms > startThr ? this.run + 1 : 0
      if (this.run >= this.cfg.startFrames) {
        this.active = true
        this.frames = [...this.preroll]
        this.preroll = []
        this.speech = this.run
        this.silence = 0
        this.sinceStart = 0
        this.peak = rms
        this.startAt = now - this.frames.length * 20
        this.id = crypto.randomUUID()
      }
      return rms
    }
    this.frames.push(frame)
    this.sinceStart++
    this.peak = Math.max(this.peak, rms)
    if (rms > keepThr) {
      this.speech++
      this.silence = 0
    } else this.silence++
    if (this.silence >= this.cfg.hangoverFrames || this.frames.length >= this.cfg.maxFrames) {
      this.finish(this.silence >= this.cfg.hangoverFrames)
    } else if (this.sinceStart % this.cfg.partialEveryFrames === 0 && this.speech >= this.cfg.minSpeechFrames) {
      this.onPartial({ id: this.id, startAt: this.startAt, pcm: toInt16(this.frames) })
    }
    return rms
  }

  flush(): void {
    if (this.active) this.finish(false)
  }

  private finish(trimTail: boolean): void {
    const keep = trimTail ? this.frames.slice(0, this.frames.length - Math.floor(this.cfg.hangoverFrames * 0.6)) : this.frames
    const u = { id: this.id, startAt: this.startAt, pcm: toInt16(keep) }
    const enough = this.speech >= this.cfg.minSpeechFrames
    this.active = false
    this.frames = []
    this.run = 0
    this.speech = 0
    this.silence = 0
    if (enough) this.onFinal(u)
  }
}

function toInt16(frames: Float32Array[]): Int16Array {
  const out = new Int16Array(frames.length * FRAME)
  let o = 0
  for (const f of frames) for (let i = 0; i < f.length; i++) out[o++] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767)))
  return out
}

interface Channel {
  stream: MediaStream
  ctx: AudioContext
  node: AudioWorkletNode
  vad: Vad
  level: number
  levelTimer: number
  tap: MediaStreamAudioSourceNode | null
}

export interface CaptureOptions {
  sessionId: string
  micDeviceId: string | null
  captureMic: boolean
  captureSystem: boolean
  record: RecordKind | null
}

const AUDIO_TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus']
const VIDEO_TYPES = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm']

/** Mixes both sides into one file. Chunks go to main every few seconds, so a crash loses seconds, not the interview. */
class SessionRecorder {
  private ctx = new AudioContext({ sampleRate: 48000 })
  private dest = this.ctx.createMediaStreamDestination()
  private rec: MediaRecorder
  private done: Promise<void>

  static async create(sessionId: string, kind: RecordKind): Promise<SessionRecorder> {
    // The overlay is excluded from capture, so the hints never end up in the video.
    const screen =
      kind === 'video'
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15, width: { max: 1920 }, height: { max: 1200 } }, audio: false }).catch(() => {
            throw new Error('нет доступа к экрану')
          })
        : null
    return new SessionRecorder(sessionId, kind, screen)
  }

  private constructor(
    readonly sessionId: string,
    readonly kind: RecordKind,
    private screen: MediaStream | null
  ) {
    const types = kind === 'video' ? VIDEO_TYPES : AUDIO_TYPES
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) ?? ''
    const stream = new MediaStream([...(screen?.getVideoTracks() ?? []), ...this.dest.stream.getAudioTracks()])
    this.rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 96000, videoBitsPerSecond: 2_500_000 })
    const mp4 = this.rec.mimeType.includes('mp4')
    km.sendRecord({ sessionId, op: 'begin', ext: kind === 'video' ? (mp4 ? 'mp4' : 'webm') : mp4 ? 'm4a' : 'webm' })
    let chain = Promise.resolve()
    this.rec.ondataavailable = (e) => {
      if (!e.data.size) return
      chain = chain.then(async () => km.sendRecord({ sessionId, op: 'data', data: await e.data.arrayBuffer() }))
    }
    this.done = new Promise((resolve) => {
      this.rec.onstop = () => void chain.then(() => km.sendRecord({ sessionId, op: 'end' })).then(resolve)
    })
    for (const t of screen?.getVideoTracks() ?? [])
      t.addEventListener('ended', () => km.sendRecord({ sessionId, op: 'fail', message: 'захват экрана прервался' }))
    this.rec.start(5000)
  }

  tap(stream: MediaStream): MediaStreamAudioSourceNode {
    const n = this.ctx.createMediaStreamSource(stream)
    n.connect(this.dest)
    return n
  }

  pause(): void {
    if (this.rec.state === 'recording') this.rec.pause()
  }

  resume(): void {
    if (this.rec.state === 'paused') this.rec.resume()
  }

  async finish(): Promise<void> {
    if (this.rec.state !== 'inactive') this.rec.stop()
    await this.done
    for (const t of this.screen?.getTracks() ?? []) t.stop()
    await this.ctx.close().catch(() => {})
  }
}

export class CaptureController {
  private channels: Partial<Record<Source, Channel>> = {}
  private opts: CaptureOptions | null = null
  private restarts: Record<Source, number> = { user: 0, remote: 0 }
  private outputSig: string | null = null
  private recorder: SessionRecorder | null = null
  private paused = false
  private recQueue: Promise<void> = Promise.resolve()
  private onDeviceChange = () => void this.handleDeviceChange()

  async start(opts: CaptureOptions): Promise<void> {
    await this.stopChannels()
    if (this.recorder && this.recorder.sessionId !== opts.sessionId) await this.finishRecording()
    this.paused = false
    this.opts = opts
    this.restarts = { user: 0, remote: 0 }
    navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange)
    if (opts.captureMic) await this.open('user')
    else km.sendAudioStatus({ source: 'user', state: 'off', label: 'выключен в настройках' })
    if (opts.captureSystem) await this.open('remote')
    else km.sendAudioStatus({ source: 'remote', state: 'off', label: 'выключен в настройках' })
    await this.setRecording(opts.record)
    this.recorder?.resume()
  }

  /** Turns recording on, off or to another kind mid-session; each run is its own file. */
  setRecording(kind: RecordKind | null): Promise<void> {
    this.recQueue = this.recQueue.then(async () => {
      const o = this.opts
      if (o) o.record = kind
      if (this.recorder && this.recorder.kind !== kind) await this.finishRecording()
      if (!kind || this.recorder || !o) return
      try {
        const r = await SessionRecorder.create(o.sessionId, kind)
        for (const ch of Object.values(this.channels)) if (ch) ch.tap = r.tap(ch.stream)
        if (this.paused) r.pause()
        this.recorder = r
      } catch (e) {
        km.sendRecord({ sessionId: o.sessionId, op: 'fail', message: e instanceof Error ? e.message : String(e) })
      }
    })
    return this.recQueue
  }

  async pause(): Promise<void> {
    const o = this.opts
    await this.stopChannels()
    this.paused = true
    this.recorder?.pause()
    this.opts = o
    km.sendAudioStatus({ source: 'user', state: 'off', label: 'пауза' })
    km.sendAudioStatus({ source: 'remote', state: 'off', label: 'пауза' })
  }

  async resume(): Promise<void> {
    if (this.opts) await this.start(this.opts)
  }

  async stop(): Promise<void> {
    await this.stopChannels()
    await this.finishRecording()
  }

  private async stopChannels(): Promise<void> {
    navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange)
    for (const src of Object.keys(this.channels) as Source[]) await this.close(src, true)
    this.opts = null
  }

  private async finishRecording(): Promise<void> {
    const r = this.recorder
    this.recorder = null
    for (const ch of Object.values(this.channels)) {
      ch?.tap?.disconnect()
      if (ch) ch.tap = null
    }
    await r?.finish()
  }

  /** IPC keeps order, so main sees the acknowledgement after the finals this produced. */
  flush(sources: Source[]): void {
    for (const src of sources) this.channels[src]?.vad.flush()
    km.sendAudioFlushed()
  }

  private async open(source: Source): Promise<void> {
    const o = this.opts
    if (!o) return
    try {
      const stream = source === 'user' ? await openMic(o.micDeviceId) : await openLoopback()
      const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' })
      if (!workletUrl) workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
      await ctx.audioWorklet.addModule(workletUrl)
      const node = new AudioWorkletNode(ctx, 'km-pcm')
      ctx.createMediaStreamSource(stream).connect(node)
      const send = (u: Utterance, final: boolean) =>
        km.sendAudio({ sessionId: o.sessionId, utteranceId: u.id, source, pcm: u.pcm.buffer, startAt: u.startAt, endAt: Date.now(), final })
      const vad = new Vad(
        (u) => send(u, false),
        (u) => send(u, true)
      )
      const ch: Channel = { stream, ctx, node, vad, level: 0, levelTimer: 0, tap: this.recorder?.tap(stream) ?? null }
      node.port.onmessage = (e: MessageEvent<Float32Array>) => {
        for (let i = 0; i < e.data.length; i += FRAME) {
          const rms = vad.push(e.data.subarray(i, i + FRAME), Date.now())
          ch.level = Math.max(ch.level * 0.85, rms)
        }
      }
      ch.levelTimer = window.setInterval(() => km.sendLevel({ source, rms: ch.level }), 100)
      for (const t of stream.getAudioTracks()) t.addEventListener('ended', () => void this.reopen(source, 'устройство отключено'))
      this.channels[source] = ch
      this.restarts[source] = 0 // only consecutive failures should count toward the reopen cap
      if (source === 'remote') this.outputSig = outputSignature(await navigator.mediaDevices.enumerateDevices())
      const label = stream.getAudioTracks()[0]?.label || (source === 'user' ? 'микрофон' : 'системный звук')
      km.sendAudioStatus({ source, state: 'ok', label: source === 'remote' ? 'весь системный звук (loopback)' : label })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      km.sendAudioStatus({
        source,
        state: 'error',
        label: source === 'user' ? `микрофон недоступен: ${msg}. Выберите другое устройство в настройках` : `системный звук недоступен: ${msg}`
      })
    }
  }

  private async close(source: Source, flush: boolean): Promise<void> {
    const ch = this.channels[source]
    if (!ch) return
    delete this.channels[source]
    if (source === 'remote') this.outputSig = null
    if (flush) ch.vad.flush()
    clearInterval(ch.levelTimer)
    ch.node.port.onmessage = null
    ch.tap?.disconnect()
    for (const t of ch.stream.getTracks()) t.stop()
    await ch.ctx.close().catch(() => {})
    km.sendLevel({ source, rms: 0 })
  }

  private async reopen(source: Source, why: string): Promise<void> {
    if (!this.opts || this.restarts[source]++ > 5) return
    await this.close(source, true)
    km.sendAudioStatus({ source, state: 'warn', label: `${why} — переподключаюсь…` })
    await new Promise((r) => setTimeout(r, 500))
    await this.open(source)
  }

  private async handleDeviceChange(): Promise<void> {
    if (!this.opts) return
    const devices = await navigator.mediaDevices.enumerateDevices()
    const mic = this.channels.user
    if (mic) {
      const id = mic.stream.getAudioTracks()[0]?.getSettings().deviceId
      const gone = !devices.some((d) => d.kind === 'audioinput' && d.deviceId === id)
      if (gone || !this.opts.micDeviceId) await this.reopen('user', 'смена микрофона')
    }
    // Loopback binds to the default output at open time; follow Windows when it switches (speakers → headphones).
    if (this.channels.remote) {
      const sig = outputSignature(devices)
      if (this.outputSig !== null && sig !== this.outputSig) await this.reopen('remote', 'смена устройства вывода')
      this.outputSig = sig
    }
  }
}

// Signature of the current default output + the set of outputs; it changes when Windows switches playback device.
function outputSignature(devices: MediaDeviceInfo[]): string {
  const outs = devices.filter((d) => d.kind === 'audiooutput')
  const def = outs.find((d) => d.deviceId === 'default')
  const ids = outs
    .map((d) => d.deviceId)
    .sort()
    .join(',')
  return `${def?.groupId ?? ''}|${ids}`
}

async function openMic(deviceId: string | null): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  })
}

async function openLoopback(): Promise<MediaStream> {
  const s = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true }).catch((e: unknown) => {
    if (km.platform !== 'darwin') throw e
    throw new Error('нет разрешения. Системные настройки → Конфиденциальность → «Запись экрана и системного звука» → включите Copilot и перезапустите его')
  })
  for (const v of s.getVideoTracks()) {
    v.stop()
    s.removeTrack(v)
  }
  if (!s.getAudioTracks().length) throw new Error('система не отдала аудиодорожку')
  return s
}

export async function probeLevel(source: Source, deviceId: string | null, ms = 4000, onLevel?: (v: number) => void): Promise<number> {
  const stream = source === 'user' ? await openMic(deviceId) : await openLoopback()
  const ctx = new AudioContext()
  const an = ctx.createAnalyser()
  an.fftSize = 1024
  ctx.createMediaStreamSource(stream).connect(an)
  const buf = new Float32Array(an.fftSize)
  let max = 0
  const end = Date.now() + ms
  while (Date.now() < end) {
    an.getFloatTimeDomainData(buf)
    let sum = 0
    for (const v of buf) sum += v * v
    const rms = Math.sqrt(sum / buf.length)
    max = Math.max(max, rms)
    onLevel?.(rms)
    await new Promise((r) => setTimeout(r, 80))
  }
  for (const t of stream.getTracks()) t.stop()
  await ctx.close()
  return max
}
