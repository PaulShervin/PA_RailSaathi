// Local speech-to-text client: MediaRecorder + getUserMedia on this side, Faster Whisper on the backend. It follows the
// same one-utterance-per-session lifecycle as the browser recognizer: listening starts, the level-based endpointer decides
// when the passenger has finished, that recording is uploaded, and listening resumes at once (it keeps listening while the
// upload is transcribed). Silence and cancellation are never failures; a server that keeps failing makes the provider
// stop itself so the chain can fall back to the next one.
import { ApiError } from '../../../api/client'
import type { MicErrorCode } from '../../../hooks/useSpeech'
import type { Recognizer, RecognizerHandlers } from '../types'
import { DEFAULT_ENDPOINT, Endpointer, type EndpointConfig } from './endpointer'
import { extensionFor, getMediaRecorderCtor, pickMimeType, type MediaRecorderCtor, type MediaRecorderLike } from './recorder'

export type SttLang = 'en' | 'ta' | 'hi' | 'auto'
export type Transcribe = (audio: Blob, language: SttLang, filename: string, signal: AbortSignal) => Promise<{ text: string; no_speech: boolean }>

/** After this many consecutive server failures the provider gives up (and the chain falls back). */
export const MAX_CONSECUTIVE_FAILURES = 2
const POLL_MS = 50

export const sttLanguage = (lang: string): SttLang => {
  const p = lang.toLowerCase().split('-')[0]
  return p === 'ta' || p === 'hi' || p === 'en' ? p : 'auto'
}

/** Outcomes that are about one utterance, not about the provider's health. */
const isTransient = (e: unknown) => e instanceof ApiError && (e.code === 'invalid_audio' || e.code === 'voice_busy' || e.code === 'unsupported_audio')

export interface LocalDeps {
  transcribe: Transcribe
  /** `undefined` = the browser's MediaRecorder; `null` = none (tests). */
  mediaRecorder?: MediaRecorderCtor | null
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>
  createAnalyser?: (stream: MediaStream) => { read(): number; close(): void } | null
  now?: () => number
  endpoint?: EndpointConfig
}

function micError(e: unknown): MicErrorCode {
  const name = (e as { name?: string })?.name
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'not_allowed'
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') return 'no_microphone'
  return 'start_failed'
}

/** A real analyser on the same stream: RMS of the time-domain signal, 0..1. */
function browserAnalyser(stream: MediaStream): { read(): number; close(): void } | null {
  const w = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }
  const Ctor = w.AudioContext ?? w.webkitAudioContext
  if (!Ctor) return null
  const ctx = new Ctor()
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 1024
  ctx.createMediaStreamSource(stream).connect(analyser)
  const buf = new Uint8Array(analyser.fftSize)
  return {
    read() {
      analyser.getByteTimeDomainData(buf)
      let sum = 0
      for (const v of buf) { const x = (v - 128) / 128; sum += x * x }
      return Math.sqrt(sum / buf.length)
    },
    close() { void ctx.close().catch(() => undefined) },
  }
}

export class LocalRecognizer implements Recognizer {
  private wanted = false
  private lang: SttLang
  private stream: MediaStream | null = null
  private opening = false
  private analyser: { read(): number; close(): void } | null = null
  private recorder: MediaRecorderLike | null = null
  private chunks: Blob[] = []
  private endpointer: Endpointer | null = null
  private poll: ReturnType<typeof setInterval> | null = null
  private epoch = 0 // bumped by stop(): results of earlier recordings are dropped
  private inflight: AbortController | null = null
  private failures = 0
  private mime: string | undefined

  constructor(lang: string, private h: RecognizerHandlers, private deps: LocalDeps) {
    this.lang = sttLanguage(lang)
  }

  private now(): number { return (this.deps.now ?? Date.now)() }

  setLang(lang: string) { this.lang = sttLanguage(lang) }

  start() {
    if (this.wanted) return
    this.wanted = true
    void this.open()
  }

  /** Mic closed (the app is speaking, or the conversation ended): drop the recording and any upload in flight. */
  stop() {
    this.wanted = false
    this.epoch += 1
    this.inflight?.abort()
    this.inflight = null
    this.h.onBusy?.(false)
    this.h.onLevel?.(0)
    this.discardRecording()
    this.stream?.getAudioTracks().forEach((t) => { t.enabled = false })
  }

  /** End of the conversation: release the microphone. */
  dispose() {
    this.stop()
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.analyser?.close()
    this.analyser = null
  }

  private async open() {
    if (this.opening) return
    this.opening = true
    try {
      if (!this.stream) {
        if (typeof window !== 'undefined' && window.isSecureContext === false) { this.fatal('insecure'); return }
        const gum = this.deps.getUserMedia ?? navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices)
        if (!gum) { this.fatal('no_microphone'); return }
        let stream: MediaStream
        try {
          stream = await gum({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } })
        } catch (e) { this.fatal(micError(e)); return }
        if (!this.wanted) { stream.getTracks().forEach((t) => t.stop()); return } // stopped while the permission prompt was open
        this.stream = stream
        this.analyser = (this.deps.createAnalyser ?? browserAnalyser)(stream)
      }
      this.stream.getAudioTracks().forEach((t) => { t.enabled = true })
      if (this.wanted) this.beginRecording()
    } finally {
      this.opening = false
    }
  }

  private fatal(code: MicErrorCode) {
    this.wanted = false
    this.h.onFatal(code)
  }

  private beginRecording() {
    if (!this.stream || this.recorder) return // never two overlapping recordings
    const Rec = this.deps.mediaRecorder === undefined ? getMediaRecorderCtor() : this.deps.mediaRecorder
    if (!Rec) { this.fatal('start_failed'); return }
    this.mime ??= pickMimeType((t) => Rec.isTypeSupported?.(t) ?? false)
    let rec: MediaRecorderLike
    try {
      rec = new Rec(this.stream, this.mime ? { mimeType: this.mime } : undefined)
    } catch { this.fatal('start_failed'); return }
    // Each recording owns its chunks. The previous recorder flushes its last chunk asynchronously after stop(); writing
    // into a shared array put that headerless tail at the start of the next recording (an invalid WebM file).
    const chunks: Blob[] = []
    this.chunks = chunks
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data) }
    rec.onerror = () => { this.discardRecording(); this.providerFailure('recorder_error') }
    this.recorder = rec
    this.endpointer = new Endpointer(this.deps.endpoint ?? DEFAULT_ENDPOINT)
    try { rec.start(500) } catch { this.recorder = null; this.fatal('start_failed'); return }
    this.poll = setInterval(() => this.tick(), POLL_MS)
  }

  private tick() {
    if (!this.endpointer || !this.recorder) return
    const rms = this.analyser ? this.analyser.read() : 1
    if (this.analyser) this.h.onLevel?.(Math.min(1, rms * 4)) // scaled so ordinary speech reaches about 0.5 to 1
    const ev = this.endpointer.feed(rms, this.now())
    if (ev === 'utterance_end' || ev === 'max_length') this.finishRecording(true)
    else if (ev === 'idle_timeout') this.finishRecording(false)
  }

  private clearPoll() { if (this.poll) { clearInterval(this.poll); this.poll = null } }

  /** Throws away the current recording without uploading it. */
  private discardRecording() {
    this.clearPoll()
    const rec = this.recorder
    this.recorder = null
    this.endpointer = null
    this.chunks = []
    if (rec) {
      rec.ondataavailable = null; rec.onstop = null; rec.onerror = null
      try { if (rec.state !== 'inactive') rec.stop() } catch { /* already stopped */ }
    }
  }

  private finishRecording(upload: boolean) {
    const rec = this.recorder
    if (!rec) return
    this.clearPoll()
    this.recorder = null
    this.endpointer = null
    const epoch = this.epoch
    const chunks = this.chunks // keeps receiving this recorder's final flush until onstop
    this.chunks = []
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: rec.mimeType || this.mime || 'audio/webm' })
      if (upload && epoch === this.epoch && blob.size > 0) void this.send(blob, epoch)
    }
    try { rec.stop() } catch { rec.onstop?.() }
    if (this.wanted && epoch === this.epoch) this.beginRecording() // keep listening while the upload is transcribed
  }

  private async send(blob: Blob, epoch: number) {
    const ctl = new AbortController()
    this.inflight = ctl
    this.h.onBusy?.(true)
    try {
      const res = await this.deps.transcribe(blob, this.lang, `utterance.${extensionFor(blob.type)}`, ctl.signal)
      if (epoch !== this.epoch) return // the session moved on (the app is speaking, or the conversation ended)
      this.failures = 0
      const text = res.text.trim()
      if (res.no_speech || !text) return // silence or unintelligible: not an error, keep listening
      this.h.onFinal(text)
    } catch (e) {
      if (epoch !== this.epoch || ctl.signal.aborted) return // cancelled
      if (isTransient(e)) { this.h.onUtteranceFailed?.(); return }
      this.failures += 1
      if (this.failures >= MAX_CONSECUTIVE_FAILURES) this.providerFailure(e instanceof ApiError ? e.code : 'network')
      else this.h.onUtteranceFailed?.()
    } finally {
      if (this.inflight === ctl) { this.inflight = null; this.h.onBusy?.(false) }
    }
  }

  private providerFailure(reason: string) {
    if (!this.wanted) return
    this.stop()
    this.h.onProviderFailed?.(reason)
  }
}
