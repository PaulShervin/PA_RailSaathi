// Utterance-based speech recognition on the browser's Web Speech API (the same provider the dictation hook uses).
// Each recognition session ends by itself when the passenger stops speaking (the engine's own endpointing), delivers one
// final transcript, and is then restarted while the conversation is on. Handles empty transcripts, duplicate final
// events, engines that end unexpectedly, and a broken engine that would otherwise restart in a tight loop.
// The mic is closed while the app speaks (see the state machine), so the app cannot hear and act on its own voice.
import type { MicErrorCode } from '../hooks/useSpeech'

interface Alternative { transcript: string; confidence: number }
type ResultList = ArrayLike<ArrayLike<Alternative> & { isFinal: boolean }>
interface Rec {
  lang: string
  interimResults: boolean
  continuous: boolean
  maxAlternatives?: number
  start(): void
  stop(): void
  abort(): void
  onresult: ((e: { resultIndex?: number; results: ResultList }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
export type RecCtor = new () => Rec

const FATAL: Record<string, MicErrorCode> = {
  'not-allowed': 'not_allowed', 'service-not-allowed': 'service_unavailable', 'audio-capture': 'no_microphone',
  network: 'network', 'language-not-supported': 'language_unsupported',
}

export const getRecognitionCtor = (): RecCtor | null => {
  const w = globalThis as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** Sessions shorter than this that produced nothing count as "rapid" (an engine failing instantly). */
const RAPID_MS = 400
/** After this many rapid, empty sessions in a row the recognizer gives up instead of looping. */
export const MAX_RAPID_RESTARTS = 8
/** The same final transcript within this window is a duplicate event, not a second command. */
export const DUPLICATE_WINDOW_MS = 1500

export interface RecognizerHandlers {
  onInterim: (text: string) => void
  onFinal: (text: string) => void
  onFatal: (code: MicErrorCode) => void
}

export class UtteranceRecognizer {
  private rec: Rec | null = null
  private wanted = false
  private rapid = 0
  private startedAt = 0
  private heard = false
  private lastFinal = { text: '', at: 0 }
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private lang: string

  constructor(private Ctor: RecCtor, lang: string, private h: RecognizerHandlers, private now: () => number = () => Date.now()) {
    this.lang = lang
  }

  setLang(lang: string) {
    if (lang === this.lang) return
    this.lang = lang
    if (this.wanted) { this.close(); this.open() } // restart with the new language
  }

  /** Begin (or continue) listening. Safe to call repeatedly. */
  start() {
    if (this.wanted && this.rec) return
    this.wanted = true
    this.rapid = 0
    this.open()
  }

  /** Stop listening and drop anything in flight. */
  stop() {
    this.wanted = false
    this.close()
  }

  private close() {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    const rec = this.rec
    this.rec = null
    if (rec) { rec.onresult = null; rec.onerror = null; rec.onend = null; try { rec.abort() } catch { /* already stopped */ } }
  }

  private open() {
    if (!this.wanted || this.rec) return
    const rec = new this.Ctor()
    rec.lang = this.lang
    rec.interimResults = true
    rec.continuous = false // one utterance per session: the engine decides when the passenger has finished speaking
    rec.maxAlternatives = 1
    this.heard = false
    this.startedAt = this.now()
    rec.onresult = (e) => {
      let interim = ''
      let final = ''
      for (const r of Array.from(e.results)) {
        const text = (r[0]?.transcript ?? '').trim()
        if (!text) continue
        if (r.isFinal) final = `${final} ${text}`.trim()
        else interim = `${interim} ${text}`.trim()
      }
      if (interim) this.h.onInterim(interim)
      if (final) this.deliver(final)
    }
    rec.onerror = (e) => {
      const code = FATAL[e.error]
      if (code) { this.wanted = false; this.close(); this.h.onFatal(code) }
      // 'no-speech' and 'aborted' are normal: onend restarts.
    }
    rec.onend = () => {
      if (this.rec !== rec) return // a replaced session
      this.rec = null
      if (!this.wanted) return
      const lasted = this.now() - this.startedAt
      this.rapid = !this.heard && lasted < RAPID_MS ? this.rapid + 1 : 0
      if (this.rapid > MAX_RAPID_RESTARTS) { this.wanted = false; this.h.onFatal('restart_limit'); return }
      this.restartTimer = setTimeout(() => { this.restartTimer = null; this.open() }, this.rapid > 0 ? Math.min(2000, 150 * this.rapid) : 0)
    }
    this.rec = rec
    try {
      rec.start()
    } catch {
      this.rec = null
      this.wanted = false
      this.h.onFatal('start_failed')
    }
  }

  private deliver(text: string) {
    this.heard = true
    const t = this.now()
    if (text === this.lastFinal.text && t - this.lastFinal.at < DUPLICATE_WINDOW_MS) return // duplicate final event
    this.lastFinal = { text, at: t }
    this.h.onFinal(text)
  }
}
