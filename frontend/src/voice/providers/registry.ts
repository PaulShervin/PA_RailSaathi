// Provider selection and fallback. The server reports which speech providers are configured and ready and in what order
// (`GET /api/voice/providers`: STT and TTS are ordered independently). This file turns that into two chains:
//   RecognizerChain: uses the first usable provider; when it reports repeated failure it moves to the next.
//   SpeakerChain:    tries each provider in order for every reply; a provider that keeps failing is skipped for a while.
// Text input on every screen is the last fallback and needs no provider.
// To add a provider (for example the hosted gateway, P1): implement `RecognizerProvider` / `SpeechOutput` and add it to
// `recognizerProviders` / `outputProviders` below. Nothing else changes. See providers/gateway/README.md.
import type { ApiClient } from '../../api/client'
import type { SpeechProviderGroup } from '../../api/types'
import { Speaker, type SpeakOutcome } from '../speaker'
import { browserRecognizerProvider } from './browser/recognizer'
import { LocalRecognizer } from './local/recognizer'
import { canRecord } from './local/recorder'
import { LocalSpeaker } from './local/speaker'
import type { ProviderId, Recognizer, RecognizerHandlers, RecognizerProvider, SpeechOutput } from './types'

/**
 * Ids the client can run. `gateway` (P1) is deliberately absent: the server-side registry already chains gateway -> local
 * inside the same /api/voice/transcribe and /api/voice/synthesize endpoints, so once a gateway is registered on the server
 * the client's `local` adapter uses it with no client change (the dock label for `local` reads "server" for that reason).
 */
const KNOWN: ProviderId[] = ['local', 'browser']

/**
 * The provider ids to use, in order. A server provider needs to be configured and ready; the browser provider is the
 * final fallback and is always present. If the server could not be asked (`group` undefined) only the browser remains.
 */
export function resolveOrder(group: SpeechProviderGroup | undefined): ProviderId[] {
  if (!group) return ['browser']
  const ok = new Set(group.providers.filter((p) => p.configured && p.ready).map((p) => p.id))
  const out: ProviderId[] = []
  for (const raw of group.order) {
    const id = raw as ProviderId
    if (!KNOWN.includes(id) || out.includes(id)) continue
    if (id === 'browser' || ok.has(id)) out.push(id)
  }
  // A ready gateway is served through the same server endpoints as `local`, so it makes the server adapter usable
  // even if local itself is not ready; the position of the first server provider in the order is kept.
  if (!out.includes('local') && ok.has('gateway')) {
    const at = group.order.indexOf('gateway')
    const before = group.order.slice(0, at).filter((o) => out.includes(o as ProviderId)).length
    out.splice(before, 0, 'local')
  }
  if (!out.includes('browser')) out.push('browser')
  return out
}

export interface ChainHandlers extends RecognizerHandlers {
  /** Which provider is listening now (null: none left). Shown in the dock for diagnosis. */
  onActiveChange?: (id: ProviderId | null) => void
  /** The chain moved to the next provider after a failure. */
  onSwitched?: (from: ProviderId, to: ProviderId) => void
  /** Every provider failed: only typing remains. */
  onExhausted?: () => void
}

export class RecognizerChain implements Recognizer {
  private idx = 0
  private current: Recognizer | null = null
  private wanted = false

  constructor(private providers: RecognizerProvider[], private lang: string, private h: ChainHandlers) {}

  get activeId(): ProviderId | null { return this.providers[this.idx]?.id ?? null }
  get empty(): boolean { return this.providers.length === 0 }

  private ensure(): Recognizer | null {
    if (this.current) return this.current
    const p = this.providers[this.idx]
    if (!p) return null
    this.current = p.create(this.lang, { ...this.h, onProviderFailed: (reason) => this.fail(reason) })
    this.h.onActiveChange?.(p.id)
    return this.current
  }

  start() { this.wanted = true; this.ensure()?.start() }
  stop() { this.wanted = false; this.current?.stop() }
  setLang(lang: string) { this.lang = lang; this.current?.setLang(lang) }
  dispose() { this.wanted = false; this.current?.dispose(); this.current = null }

  private fail(_reason: string) {
    const from = this.activeId
    this.current?.dispose()
    this.current = null
    this.idx += 1
    const next = this.providers[this.idx]
    if (!next || !from) { this.h.onActiveChange?.(null); this.h.onExhausted?.(); return }
    const rec = this.ensure()
    this.h.onSwitched?.(from, next.id)
    if (this.wanted) rec?.start()
  }
}

/** Consecutive failures after which a speech output is skipped, and for how long. */
export const OUTPUT_MAX_FAILURES = 2
export const OUTPUT_COOLDOWN_MS = 60_000

export class SpeakerChain implements SpeechOutput {
  private failures = new Map<ProviderId, { n: number; until: number }>()
  private _rate = 1
  /** The provider that spoke the last reply. */
  active: ProviderId | null = null

  constructor(private outputs: { id: ProviderId; output: SpeechOutput }[], private now: () => number = () => Date.now(),
    private onActive?: (id: ProviderId | null) => void) {}

  get rate() { return this._rate }
  set rate(v: number) { this._rate = v; this.outputs.forEach((o) => { o.output.rate = v }) }

  canSpeak(locale: string) { return this.outputs.some((o) => o.output.canSpeak(locale)) }
  slower() { this.rate = this.outputs[0]?.output.slower() ?? this._rate; return this._rate }
  faster() { this.rate = this.outputs[0]?.output.faster() ?? this._rate; return this._rate }
  cancel() { this.outputs.forEach((o) => o.output.cancel()) }

  private skipped(id: ProviderId) { const f = this.failures.get(id); return Boolean(f && f.n >= OUTPUT_MAX_FAILURES && this.now() < f.until) }
  private fail(id: ProviderId) { const n = (this.failures.get(id)?.n ?? 0) + 1; this.failures.set(id, { n, until: this.now() + OUTPUT_COOLDOWN_MS }) }

  async speak(text: string, locale: string, onStart?: () => void): Promise<SpeakOutcome> {
    this.cancel()
    let last: SpeakOutcome = 'skipped'
    for (const { id, output } of this.outputs) {
      if (this.skipped(id) || !output.canSpeak(locale)) continue
      let heard = false
      const outcome = await output.speak(text, locale, () => { heard = true; onStart?.() })
      if (outcome === 'ended') { this.failures.delete(id); this.active = id; this.onActive?.(id); return outcome }
      if (outcome === 'cancelled') return outcome
      if (outcome === 'error') {
        this.fail(id)
        if (heard) return 'error' // part of it was spoken: do not repeat it with another voice
      }
      last = outcome
    }
    return last
  }
}

// ---- Wiring ------------------------------------------------------------------------------------------------------

export function localRecognizerProvider(client: ApiClient): RecognizerProvider {
  return {
    id: 'local',
    supported: canRecord,
    create: (lang, h) => new LocalRecognizer(lang, h, {
      transcribe: (audio, language, filename, signal) => client.voiceTranscribe(audio, language, filename, { signal }),
    }),
  }
}

export function buildRecognizerChain(client: ApiClient, group: SpeechProviderGroup | undefined, lang: string, h: ChainHandlers): RecognizerChain {
  const all: Record<string, RecognizerProvider> = { local: localRecognizerProvider(client), browser: browserRecognizerProvider }
  const usable = resolveOrder(group).map((id) => all[id]).filter((p): p is RecognizerProvider => Boolean(p) && p.supported())
  return new RecognizerChain(usable, lang, h)
}

export function buildSpeakerChain(client: ApiClient, group: SpeechProviderGroup | undefined, rate: number, onActive?: (id: ProviderId | null) => void): SpeakerChain {
  const all: Record<string, SpeechOutput> = {
    local: new LocalSpeaker({ synthesize: (text, language, r, signal) => client.voiceSynthesize(text, language, r, { signal }) }),
    browser: new Speaker(),
  }
  const outputs = resolveOrder(group).map((id) => ({ id, output: all[id] })).filter((o) => Boolean(o.output))
  const chain = new SpeakerChain(outputs, undefined, onActive)
  chain.rate = rate
  return chain
}

/** A stable `SpeechOutput` whose implementation can be swapped (the chain is rebuilt each time voice starts, from fresh server status). */
export class SwitchableOutput implements SpeechOutput {
  constructor(private inner: SpeechOutput) {}
  swap(next: SpeechOutput) { this.inner.cancel(); next.rate = this.inner.rate; this.inner = next }
  get rate() { return this.inner.rate }
  set rate(v: number) { this.inner.rate = v }
  canSpeak(l: string) { return this.inner.canSpeak(l) }
  slower() { return this.inner.slower() }
  faster() { return this.inner.faster() }
  cancel() { this.inner.cancel() }
  speak(text: string, locale: string, onStart?: () => void) { return this.inner.speak(text, locale, onStart) }
}
