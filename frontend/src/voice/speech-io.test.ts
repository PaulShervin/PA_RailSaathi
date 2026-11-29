import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DUPLICATE_WINDOW_MS, MAX_RAPID_RESTARTS, UtteranceRecognizer, type RecCtor } from './recognizer'
import { chunkText, Speaker } from './speaker'

class FakeRec {
  static all: FakeRec[] = []
  lang = ''
  interimResults = false
  continuous = true
  started = false
  aborted = false
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string; confidence: number }> & { isFinal: boolean }> }) => void) | null = null
  onerror: ((e: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  constructor() { FakeRec.all.push(this) }
  start() { this.started = true }
  stop() { this.onend?.() }
  abort() { this.aborted = true }
  say(text: string, isFinal = true) {
    const r = Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal })
    this.onresult?.({ results: [r] })
  }
}

describe('UtteranceRecognizer', () => {
  beforeEach(() => { FakeRec.all = []; vi.useFakeTimers() })
  afterEach(() => vi.useRealTimers())
  const make = (clock = { t: 0 }) => {
    const h = { onInterim: vi.fn(), onFinal: vi.fn(), onFatal: vi.fn() }
    const r = new UtteranceRecognizer(FakeRec as unknown as RecCtor, 'en-IN', h, () => clock.t)
    return { r, h, clock }
  }

  it('delivers one final transcript per utterance and one utterance per session', () => {
    const { r, h } = make()
    r.start()
    const s = FakeRec.all[0]
    expect(s.continuous).toBe(false)
    s.say('find me a', false)
    s.say('find me a train')
    expect(h.onInterim).toHaveBeenCalledWith('find me a')
    expect(h.onFinal).toHaveBeenCalledExactlyOnceWith('find me a train')
  })

  it('restarts after the engine ends on its own while the conversation is on', () => {
    const { r, clock } = make()
    r.start()
    clock.t = 5000
    FakeRec.all[0].onend?.()
    vi.runOnlyPendingTimers()
    expect(FakeRec.all).toHaveLength(2)
    expect(FakeRec.all[1].started).toBe(true)
  })

  it('does not restart after stop(), and a stopped session cannot deliver', () => {
    const { r, h } = make()
    r.start()
    const s = FakeRec.all[0]
    r.stop()
    expect(s.aborted).toBe(true)
    s.say('late event')
    s.onend?.()
    vi.runOnlyPendingTimers()
    expect(FakeRec.all).toHaveLength(1)
    expect(h.onFinal).not.toHaveBeenCalled()
  })

  it('ignores a duplicate final event but accepts the same words later', () => {
    const { r, h, clock } = make()
    r.start()
    FakeRec.all[0].say('next step')
    FakeRec.all[0].say('next step')
    expect(h.onFinal).toHaveBeenCalledTimes(1)
    clock.t = DUPLICATE_WINDOW_MS + 1
    FakeRec.all[0].say('next step')
    expect(h.onFinal).toHaveBeenCalledTimes(2)
  })

  it('ignores empty transcripts', () => {
    const { r, h } = make()
    r.start()
    FakeRec.all[0].say('   ')
    expect(h.onFinal).not.toHaveBeenCalled()
    expect(h.onInterim).not.toHaveBeenCalled()
  })

  it('reports permission denial as fatal and stops restarting', () => {
    const { r, h } = make()
    r.start()
    FakeRec.all[0].onerror?.({ error: 'not-allowed' })
    expect(h.onFatal).toHaveBeenCalledWith('not_allowed')
    vi.runOnlyPendingTimers()
    expect(FakeRec.all).toHaveLength(1)
  })

  it('treats no-speech as harmless', () => {
    const { r, h, clock } = make()
    r.start()
    FakeRec.all[0].onerror?.({ error: 'no-speech' })
    clock.t = 8000
    FakeRec.all[0].onend?.()
    vi.runOnlyPendingTimers()
    expect(h.onFatal).not.toHaveBeenCalled()
    expect(FakeRec.all).toHaveLength(2)
  })

  it('gives up when the engine ends instantly again and again', () => {
    const { r, h } = make()
    r.start()
    for (let i = 0; i <= MAX_RAPID_RESTARTS + 1; i++) {
      FakeRec.all[FakeRec.all.length - 1]?.onend?.()
      vi.runOnlyPendingTimers()
    }
    expect(h.onFatal).toHaveBeenCalledWith('restart_limit')
  })

  it('start() twice does not open two sessions (rapid activation)', () => {
    const { r } = make()
    r.start()
    r.start()
    expect(FakeRec.all).toHaveLength(1)
  })
})

describe('chunkText', () => {
  it('splits at sentence ends and keeps every word', () => {
    const text = 'Platform four is on the left. Take the lift. Then walk straight for fifty metres past the bookstall and the waiting hall until you see the sign.'
    const chunks = chunkText(text, 60)
    expect(chunks.every((c) => c.length <= 60)).toBe(true)
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(text)
  })
  it('handles empty text', () => expect(chunkText('  ')).toEqual([]))
})

describe('Speaker', () => {
  let spoken: { text: string; u: SpeechSynthesisUtterance }[]
  beforeEach(() => {
    spoken = []
    class U { text: string; lang = ''; rate = 1; onstart: (() => void) | null = null; onend: (() => void) | null = null; onerror: ((e: { error: string }) => void) | null = null
      constructor(t: string) { this.text = t } }
    vi.stubGlobal('SpeechSynthesisUtterance', U)
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ lang: 'en-IN' }],
      speak: (u: SpeechSynthesisUtterance) => spoken.push({ text: (u as unknown as { text: string }).text, u }),
      cancel: vi.fn(),
    })
    Object.defineProperty(window, 'speechSynthesis', { value: globalThis.speechSynthesis, configurable: true })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('resolves ended after the last chunk', async () => {
    const sp = new Speaker()
    const p = sp.speak('One. Two.', 'en-IN')
    spoken[0].u.onend?.(new Event('end') as never)
    spoken[1].u.onend?.(new Event('end') as never)
    await expect(p).resolves.toBe('ended')
  })

  it('a new speak supersedes the old one, which resolves cancelled', async () => {
    const sp = new Speaker()
    const first = sp.speak('Old text.', 'en-IN')
    const second = sp.speak('New text.', 'en-IN')
    spoken[0].u.onerror?.({ error: 'interrupted' } as never)
    await expect(first).resolves.toBe('cancelled')
    spoken[1].u.onend?.(new Event('end') as never)
    await expect(second).resolves.toBe('ended')
  })

  it('cancel() resolves cancelled and a late end callback does nothing', async () => {
    const sp = new Speaker()
    const p = sp.speak('Hello there.', 'en-IN')
    sp.cancel()
    spoken[0].u.onerror?.({ error: 'canceled' } as never)
    await expect(p).resolves.toBe('cancelled')
  })

  it('skips (does not read with the wrong voice) when the language has no voice', async () => {
    await expect(new Speaker().speak('வணக்கம்', 'ta-IN')).resolves.toBe('skipped')
    expect(spoken).toHaveLength(0)
  })

  it('slower and faster stay inside the allowed range', () => {
    const sp = new Speaker()
    for (let i = 0; i < 10; i++) sp.slower()
    expect(sp.rate).toBe(0.6)
    for (let i = 0; i < 10; i++) sp.faster()
    expect(sp.rate).toBe(1.4)
  })
})
