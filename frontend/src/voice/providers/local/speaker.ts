// Local text-to-speech client: the backend (eSpeak NG) renders a WAV for each sentence-sized chunk, the browser plays it.
// Same contract as the browser Speaker: speak() resolves when speech ends, is cancelled, or fails; a later speak() or
// cancel() supersedes an earlier one, so audio never overlaps. The next chunk is fetched while the current one plays.
// A failure before anything was heard returns 'error', so the chain can try the next provider; it never re-runs an action.
import { MAX_RATE, MIN_RATE, chunkText, type SpeakOutcome } from '../../speaker'
import type { SpeechOutput } from '../types'

export type Synthesize = (text: string, language: 'en' | 'ta' | 'hi', rate: number, signal: AbortSignal) => Promise<Blob>

export const ttsLanguage = (locale: string): 'en' | 'ta' | 'hi' => {
  const p = locale.toLowerCase().split('-')[0]
  return p === 'ta' || p === 'hi' ? p : 'en'
}

/** The server accepts 500 characters; stay well inside so a long word never makes a request fail. */
// Small pieces: a cloud voice renders a whole piece before it is sent (several seconds for a long one), and the next
// piece is fetched while this one plays.
const CHUNK_CHARS = 120

/** Joins sentence chunks into requests of at most `max` characters: fewer round trips, same words, same order. */
export function packChunks(chunks: string[], max: number): string[] {
  const out: string[] = []
  for (const c of chunks) {
    const last = out.length - 1
    if (last >= 0 && out[last].length + 1 + c.length <= max) out[last] = `${out[last]} ${c}`
    else out.push(c)
  }
  return out
}

export interface AudioLike {
  onended: (() => void) | null
  onerror: (() => void) | null
  play(): Promise<void>
  pause(): void
}

export interface LocalSpeakerDeps {
  synthesize: Synthesize
  createAudio?: (url: string) => AudioLike
  objectUrl?: { create(b: Blob): string; revoke(u: string): void }
}

export class LocalSpeaker implements SpeechOutput {
  private token = 0
  private ctl: AbortController | null = null
  private audio: AudioLike | null = null
  /** Settles the clip that is playing right now (so cancel() never leaves speak() hanging). */
  private settle: (() => void) | null = null
  rate = 1

  constructor(private deps: LocalSpeakerDeps) {}

  /** The server decides per language; a failing server is handled by the chain, not here. */
  canSpeak(): boolean { return true }

  slower() { this.rate = Math.max(MIN_RATE, Math.round((this.rate - 0.15) * 100) / 100); return this.rate }
  faster() { this.rate = Math.min(MAX_RATE, Math.round((this.rate + 0.15) * 100) / 100); return this.rate }

  cancel() {
    this.token += 1
    this.ctl?.abort()
    this.ctl = null
    const a = this.audio
    const settle = this.settle
    this.audio = null
    this.settle = null
    if (a) { a.onended = null; a.onerror = null; try { a.pause() } catch { /* already stopped */ } }
    settle?.()
  }

  async speak(text: string, locale: string, onStart?: () => void): Promise<SpeakOutcome> {
    this.cancel()
    const mine = this.token
    // The first request is only the first sentence, so speech starts quickly; the rest are packed and fetched while the
    // previous piece plays (cloud voices take seconds per sentence; a long single request would time out).
    const pieces = chunkText(text, CHUNK_CHARS)
    const chunks = pieces.length > 1 ? [pieces[0], ...packChunks(pieces.slice(1), CHUNK_CHARS)] : pieces
    if (chunks.length === 0) return 'skipped'
    const lang = ttsLanguage(locale)
    const ctl = new AbortController()
    this.ctl = ctl
    const fetchChunk = (i: number) => this.deps.synthesize(chunks[i], lang, this.rate, ctl.signal)
    let pending: Promise<Blob> = fetchChunk(0)
    pending.catch(() => undefined) // handled where it is awaited; avoids an unhandled rejection if cancelled first
    for (let i = 0; i < chunks.length; i += 1) {
      let blob: Blob
      try { blob = await pending } catch { return mine !== this.token ? 'cancelled' : 'error' }
      if (mine !== this.token) return 'cancelled'
      if (i + 1 < chunks.length) { pending = fetchChunk(i + 1); pending.catch(() => undefined) }
      const played = await this.play(blob, mine, i === 0 ? onStart : undefined)
      if (played !== 'ended') return played
    }
    return 'ended'
  }

  private play(blob: Blob, mine: number, onStart?: () => void): Promise<SpeakOutcome> {
    const urls = this.deps.objectUrl ?? { create: (b: Blob) => URL.createObjectURL(b), revoke: (u: string) => URL.revokeObjectURL(u) }
    const url = urls.create(blob)
    const audio = (this.deps.createAudio ?? ((u: string) => new Audio(u) as unknown as AudioLike))(url)
    this.audio = audio
    return new Promise<SpeakOutcome>((resolve) => {
      const done = (o: SpeakOutcome) => { urls.revoke(url); if (this.audio === audio) { this.audio = null; this.settle = null } resolve(mine !== this.token ? 'cancelled' : o) }
      this.settle = () => done('cancelled')
      audio.onended = () => done('ended')
      audio.onerror = () => done('error')
      audio.play().then(() => { if (mine === this.token) onStart?.() }, () => done('error'))
    })
  }
}
