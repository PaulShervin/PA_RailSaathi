// Cancellable text-to-speech on the browser's speechSynthesis (the same provider as the existing read-aloud).
// speak() resolves when the speech ends, is cancelled or fails; a later speak() or cancel() supersedes an earlier one, so
// overlapping audio cannot happen and a stale callback never fires. Long text is spoken in sentence-sized chunks
// because some engines cut an utterance off after about 15 seconds.
import { hasVoiceFor } from '../hooks/useSpeech'

export type SpeakOutcome = 'ended' | 'cancelled' | 'skipped' | 'error'

export const MIN_RATE = 0.6
export const MAX_RATE = 1.4

/** Splits into chunks of at most `max` characters at sentence ends (then at spaces); never drops text. */
export function chunkText(text: string, max = 180): string[] {
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?।])\s+/).filter(Boolean)
  const out: string[] = []
  for (const s of sentences) {
    let rest = s
    while (rest.length > max) {
      const cut = rest.lastIndexOf(' ', max)
      const at = cut > 40 ? cut : max
      out.push(rest.slice(0, at).trim())
      rest = rest.slice(at).trim()
    }
    if (rest) out.push(rest)
  }
  return out
}

export class Speaker {
  private token = 0
  rate = 1

  get supported() { return typeof window !== 'undefined' && 'speechSynthesis' in window }

  /** Is there a voice for this language? Unknown (voices not listed yet) counts as available. */
  canSpeak(lang: string): boolean {
    if (!this.supported) return false
    const voices = window.speechSynthesis.getVoices()
    return voices.length === 0 || hasVoiceFor(voices, lang)
  }

  slower() { this.rate = Math.max(MIN_RATE, Math.round((this.rate - 0.15) * 100) / 100); return this.rate }
  faster() { this.rate = Math.min(MAX_RATE, Math.round((this.rate + 0.15) * 100) / 100); return this.rate }

  cancel() {
    this.token += 1
    if (this.supported) window.speechSynthesis.cancel()
  }

  speak(text: string, lang: string, onStart?: () => void): Promise<SpeakOutcome> {
    this.cancel()
    const mine = this.token
    const chunks = chunkText(text)
    if (!this.supported || chunks.length === 0 || !this.canSpeak(lang)) return Promise.resolve('skipped')
    return new Promise<SpeakOutcome>((resolve) => {
      let i = 0
      const next = () => {
        if (mine !== this.token) { resolve('cancelled'); return }
        if (i >= chunks.length) { resolve('ended'); return }
        const u = new SpeechSynthesisUtterance(chunks[i])
        i += 1
        u.lang = lang
        u.rate = this.rate
        if (i === 1) u.onstart = () => { if (mine === this.token) onStart?.() }
        u.onend = next
        u.onerror = (e) => {
          // cancel() makes engines report 'canceled' / 'interrupted'; that is our own supersede, not a failure.
          if (mine !== this.token || e.error === 'canceled' || e.error === 'interrupted') resolve('cancelled')
          else resolve('error')
        }
        window.speechSynthesis.speak(u)
      }
      next()
    })
  }
}
