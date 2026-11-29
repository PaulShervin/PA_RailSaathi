import { describe, expect, it, vi } from 'vitest'
import type { SpeechProviderGroup } from '../../api/types'
import type { SpeakOutcome } from '../speaker'
import { OUTPUT_COOLDOWN_MS, RecognizerChain, resolveOrder, SpeakerChain, SwitchableOutput } from './registry'
import type { ProviderId, Recognizer, RecognizerHandlers, RecognizerProvider, SpeechOutput } from './types'

const group = (order: string[], over: Partial<Record<ProviderId, { configured?: boolean; ready?: boolean }>> = {}): SpeechProviderGroup => ({
  order,
  providers: (['gateway', 'local', 'browser'] as ProviderId[]).map((id) => ({
    id, kind: id === 'browser' ? 'client' : 'server',
    configured: over[id]?.configured ?? (id !== 'gateway'), ready: over[id]?.ready ?? (id !== 'gateway'), reason: null,
  })),
})

describe('resolveOrder', () => {
  it('skips the unconfigured gateway and uses local then browser', () => {
    expect(resolveOrder(group(['gateway', 'local', 'browser']))).toEqual(['local', 'browser'])
  })
  it('skips a local provider that is not ready (model missing) and falls to the browser', () => {
    expect(resolveOrder(group(['gateway', 'local', 'browser'], { local: { ready: false } }))).toEqual(['browser'])
  })
  it('honours an independent order (browser voice first, local second)', () => {
    expect(resolveOrder(group(['gateway', 'browser', 'local']))).toEqual(['browser', 'local'])
  })
  it('always keeps the browser as the final fallback, even if the server forgot it', () => {
    expect(resolveOrder(group(['local']))).toEqual(['local', 'browser'])
  })
  it('ignores unknown ids and duplicates', () => {
    expect(resolveOrder(group(['nope', 'local', 'local', 'browser']))).toEqual(['local', 'browser'])
  })
  it('uses only the browser when the server cannot be asked', () => {
    expect(resolveOrder(undefined)).toEqual(['browser'])
  })
  it('serves a ready gateway through the same server adapter as local (the server chains gateway -> local itself)', () => {
    expect(resolveOrder(group(['gateway', 'local', 'browser'], { gateway: { configured: true, ready: true } }))).toEqual(['local', 'browser'])
    expect(resolveOrder(group(['gateway', 'local', 'browser'], { gateway: { configured: true, ready: true }, local: { ready: false } }))).toEqual(['local', 'browser'])
  })
})

class FakeRec implements Recognizer {
  started = 0
  stopped = 0
  disposed = 0
  lang = ''
  constructor(public id: ProviderId, public h: RecognizerHandlers, lang: string) { this.lang = lang }
  start() { this.started += 1 }
  stop() { this.stopped += 1 }
  setLang(l: string) { this.lang = l }
  dispose() { this.disposed += 1 }
}

describe('RecognizerChain', () => {
  const setup = () => {
    const made: FakeRec[] = []
    const mk = (id: ProviderId): RecognizerProvider => ({ id, supported: () => true, create: (lang, h) => { const r = new FakeRec(id, h, lang); made.push(r); return r } })
    const h = { onInterim: vi.fn(), onFinal: vi.fn(), onFatal: vi.fn(), onActiveChange: vi.fn(), onSwitched: vi.fn(), onExhausted: vi.fn() }
    const chain = new RecognizerChain([mk('local'), mk('browser')], 'en-IN', h)
    return { chain, made, h }
  }

  it('starts the first provider and reports it', () => {
    const { chain, made, h } = setup()
    chain.start()
    expect(made).toHaveLength(1)
    expect(made[0].id).toBe('local')
    expect(made[0].started).toBe(1)
    expect(h.onActiveChange).toHaveBeenCalledWith('local')
  })

  it('falls back to the browser when the local provider fails, and starts listening again', () => {
    const { chain, made, h } = setup()
    chain.start()
    made[0].h.onProviderFailed?.('speech_unavailable')
    expect(made[0].disposed).toBe(1)
    expect(made).toHaveLength(2)
    expect(made[1].id).toBe('browser')
    expect(made[1].started).toBe(1)
    expect(h.onSwitched).toHaveBeenCalledWith('local', 'browser')
    expect(chain.activeId).toBe('browser')
  })

  it('does not restart a provider that is not wanted (mic closed while speaking)', () => {
    const { chain, made } = setup()
    chain.start()
    chain.stop()
    made[0].h.onProviderFailed?.('x')
    expect(made[1].started).toBe(0)
  })

  it('does not retry forever: when every provider has failed it reports exhaustion once', () => {
    const { chain, made, h } = setup()
    chain.start()
    made[0].h.onProviderFailed?.('a')
    made[1].h.onProviderFailed?.('b')
    expect(h.onExhausted).toHaveBeenCalledTimes(1)
    expect(h.onActiveChange).toHaveBeenLastCalledWith(null)
    expect(made).toHaveLength(2)
  })

  it('passes microphone errors straight through without switching provider', () => {
    const { chain, made, h } = setup()
    chain.start()
    made[0].h.onFatal('not_allowed')
    expect(h.onFatal).toHaveBeenCalledWith('not_allowed')
    expect(made).toHaveLength(1)
  })

  it('forwards the language to the active provider and to a fallback', () => {
    const { chain, made } = setup()
    chain.start()
    chain.setLang('ta-IN')
    expect(made[0].lang).toBe('ta-IN')
    made[0].h.onProviderFailed?.('x')
    expect(made[1].lang).toBe('ta-IN')
  })

  it('dispose() releases the active provider', () => {
    const { chain, made } = setup()
    chain.start()
    chain.dispose()
    expect(made[0].disposed).toBe(1)
  })

  it('reports empty when no provider is usable in this browser', () => {
    const h = { onInterim: vi.fn(), onFinal: vi.fn(), onFatal: vi.fn() }
    expect(new RecognizerChain([], 'en-IN', h).empty).toBe(true)
  })
})

class FakeOut implements SpeechOutput {
  rate = 1
  spoken: string[] = []
  constructor(public id: string, public outcome: SpeakOutcome, public can = true, public startsFirst = false) {}
  canSpeak() { return this.can }
  slower() { this.rate -= 0.15; return this.rate }
  faster() { this.rate += 0.15; return this.rate }
  cancel() { /* nothing playing */ }
  speak(text: string, _l: string, onStart?: () => void) { this.spoken.push(text); if (this.startsFirst) onStart?.(); return Promise.resolve(this.outcome) }
}

describe('SpeakerChain', () => {
  it('uses the first provider that can speak the language', async () => {
    const browser = new FakeOut('browser', 'ended', false) // no Tamil voice installed
    const local = new FakeOut('local', 'ended')
    const chain = new SpeakerChain([{ id: 'browser', output: browser }, { id: 'local', output: local }])
    expect(await chain.speak('வணக்கம்', 'ta-IN')).toBe('ended')
    expect(browser.spoken).toEqual([])
    expect(local.spoken).toEqual(['வணக்கம்'])
    expect(chain.active).toBe('local')
  })

  it('falls back when a provider fails before anything was heard', async () => {
    const local = new FakeOut('local', 'error')
    const browser = new FakeOut('browser', 'ended')
    const chain = new SpeakerChain([{ id: 'local', output: local }, { id: 'browser', output: browser }])
    expect(await chain.speak('Hello', 'en-IN')).toBe('ended')
    expect(browser.spoken).toEqual(['Hello'])
  })

  it('does not repeat a reply that was partly spoken before the failure', async () => {
    const local = new FakeOut('local', 'error', true, true)
    const browser = new FakeOut('browser', 'ended')
    const chain = new SpeakerChain([{ id: 'local', output: local }, { id: 'browser', output: browser }])
    expect(await chain.speak('Hello', 'en-IN')).toBe('error')
    expect(browser.spoken).toEqual([])
  })

  it('skips a provider that keeps failing, for a cool-down, then tries it again', async () => {
    let t = 0
    const local = new FakeOut('local', 'error')
    const browser = new FakeOut('browser', 'ended')
    const chain = new SpeakerChain([{ id: 'local', output: local }, { id: 'browser', output: browser }], () => t)
    await chain.speak('a', 'en-IN')
    await chain.speak('b', 'en-IN')
    const before = local.spoken.length
    await chain.speak('c', 'en-IN') // skipped now
    expect(local.spoken.length).toBe(before)
    t += OUTPUT_COOLDOWN_MS + 1
    await chain.speak('d', 'en-IN')
    expect(local.spoken.length).toBe(before + 1)
  })

  it('a cancelled speech is not a failure and does not fall through', async () => {
    const local = new FakeOut('local', 'cancelled')
    const browser = new FakeOut('browser', 'ended')
    const chain = new SpeakerChain([{ id: 'local', output: local }, { id: 'browser', output: browser }])
    expect(await chain.speak('Hello', 'en-IN')).toBe('cancelled')
    expect(browser.spoken).toEqual([])
  })

  it('returns skipped when no provider can speak (the reply is still shown on screen)', async () => {
    const chain = new SpeakerChain([{ id: 'browser', output: new FakeOut('browser', 'ended', false) }])
    expect(await chain.speak('Hello', 'en-IN')).toBe('skipped')
  })

  it('propagates speed to every provider', () => {
    const a = new FakeOut('a', 'ended'); const b = new FakeOut('b', 'ended')
    const chain = new SpeakerChain([{ id: 'local', output: a }, { id: 'browser', output: b }])
    chain.rate = 1.3
    expect(a.rate).toBe(1.3)
    expect(b.rate).toBe(1.3)
  })
})

describe('SwitchableOutput', () => {
  it('delegates, and swapping keeps the speed and cancels the old output', async () => {
    const a = new FakeOut('a', 'ended'); const b = new FakeOut('b', 'ended')
    const cancel = vi.spyOn(a, 'cancel')
    const sw = new SwitchableOutput(a)
    sw.rate = 1.2
    sw.swap(b)
    expect(cancel).toHaveBeenCalled()
    expect(b.rate).toBe(1.2)
    await sw.speak('hi', 'en-IN')
    expect(b.spoken).toEqual(['hi'])
  })
})
