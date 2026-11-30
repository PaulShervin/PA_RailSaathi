import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../api/client'
import { DEFAULT_ENDPOINT, Endpointer } from './endpointer'
import { LocalRecognizer, MAX_CONSECUTIVE_FAILURES, sttLanguage, type LocalDeps } from './recognizer'
import { extensionFor, pickMimeType, type MediaRecorderLike } from './recorder'
import { LocalSpeaker, ttsLanguage, type AudioLike } from './speaker'

describe('recorder format negotiation', () => {
  it('prefers WebM/Opus (Chrome, Edge), then Ogg/Opus (Firefox), then MP4 (Safari)', () => {
    expect(pickMimeType((t) => t.startsWith('audio/webm'))).toBe('audio/webm;codecs=opus')
    expect(pickMimeType((t) => t.startsWith('audio/ogg'))).toBe('audio/ogg;codecs=opus')
    expect(pickMimeType((t) => t.startsWith('audio/mp4'))).toBe('audio/mp4;codecs=mp4a.40.2')
  })
  it('returns undefined when nothing is supported and survives isTypeSupported throwing', () => {
    expect(pickMimeType(() => false)).toBeUndefined()
    expect(pickMimeType(() => { throw new Error('boom') })).toBeUndefined()
  })
  it('names the upload by container', () => {
    expect(extensionFor('audio/webm;codecs=opus')).toBe('webm')
    expect(extensionFor('audio/ogg;codecs=opus')).toBe('ogg')
    expect(extensionFor('audio/mp4')).toBe('m4a')
    expect(extensionFor('')).toBe('bin')
  })
})

describe('Endpointer', () => {
  /** Feed a level for `ms` milliseconds in 50 ms steps; returns the first event that fired. */
  const run = (e: Endpointer, t0: number, level: number, ms: number) => {
    let t = t0
    const events: string[] = []
    for (; t < t0 + ms; t += 50) { const ev = e.feed(level, t); if (ev) events.push(ev) }
    return { t, events }
  }

  it('ends the utterance after speech followed by silence', () => {
    const e = new Endpointer()
    let r = run(e, 0, 0.005, 400) // noise floor
    r = run(e, r.t, 0.2, 800)
    expect(r.events).toContain('speech_start')
    r = run(e, r.t, 0.004, DEFAULT_ENDPOINT.endSilenceMs + 100)
    expect(r.events).toContain('utterance_end')
  })

  it('ignores a click shorter than the minimum speech time', () => {
    const e = new Endpointer()
    let r = run(e, 0, 0.005, 400)
    r = run(e, r.t, 0.3, 100)
    r = run(e, r.t, 0.004, 3000)
    expect(r.events).toEqual([])
    expect(e.heardSpeech).toBe(false)
  })

  it('discards a recording that stays silent', () => {
    const e = new Endpointer()
    const r = run(e, 0, 0.004, DEFAULT_ENDPOINT.idleMs + 500)
    expect(r.events).toContain('idle_timeout')
  })

  it('adapts to a noisy room: steady loud noise is not speech', () => {
    const e = new Endpointer()
    const r = run(e, 0, 0.08, 6000) // constant noise from the start
    expect(r.events).toEqual([])
  })

  it('caps one utterance', () => {
    const e = new Endpointer({ ...DEFAULT_ENDPOINT, maxUtteranceMs: 2000 })
    let r = run(e, 0, 0.005, 400)
    r = run(e, r.t, 0.3, 4000)
    expect(r.events).toContain('max_length')
  })
})

describe('language mapping', () => {
  it('maps locales to what the server accepts', () => {
    expect(sttLanguage('ta-IN')).toBe('ta')
    expect(sttLanguage('hi-IN')).toBe('hi')
    expect(sttLanguage('en-IN')).toBe('en')
    expect(sttLanguage('fr-FR')).toBe('auto')
    expect(ttsLanguage('ta-IN')).toBe('ta')
    expect(ttsLanguage('en-IN')).toBe('en')
    expect(ttsLanguage('fr-FR')).toBe('en')
  })
})

class FakeRecorder implements MediaRecorderLike {
  static all: FakeRecorder[] = []
  static mimes: string[] = []
  state = 'inactive'
  mimeType: string
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  constructor(_s: MediaStream, o?: { mimeType?: string }) { this.mimeType = o?.mimeType ?? ''; FakeRecorder.all.push(this) }
  static isTypeSupported(t: string) { FakeRecorder.mimes.push(t); return t === 'audio/ogg;codecs=opus' } // a Firefox-like browser
  start() { this.state = 'recording'; this.ondataavailable?.({ data: new Blob(['audio-bytes']) }) }
  stop() { this.state = 'inactive'; this.onstop?.() }
}

function fakeStream() {
  const track = { enabled: true, stop: vi.fn() }
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream
  return { stream, track }
}

describe('LocalRecognizer', () => {
  let level = 0.005
  let clock = 0
  beforeEach(() => { vi.useFakeTimers(); FakeRecorder.all = []; FakeRecorder.mimes = []; level = 0.005; clock = 0 })
  afterEach(() => vi.useRealTimers())

  const make = (transcribe: LocalDeps['transcribe'], getUserMedia?: LocalDeps['getUserMedia']) => {
    const s = fakeStream()
    const h = { onInterim: vi.fn(), onFinal: vi.fn(), onFatal: vi.fn(), onBusy: vi.fn(), onUtteranceFailed: vi.fn(), onProviderFailed: vi.fn(), onLevel: vi.fn() }
    const analyser = { read: () => level, close: vi.fn() }
    const r = new LocalRecognizer('en-IN', h, {
      transcribe, mediaRecorder: FakeRecorder, getUserMedia: getUserMedia ?? (() => Promise.resolve(s.stream)),
      createAnalyser: () => analyser, now: () => clock,
    })
    return { r, h, s, analyser }
  }
  /** Advance fake time in 50 ms ticks (the recognizer polls the level every 50 ms). */
  const advance = async (ms: number) => { for (let i = 0; i < ms / 50; i += 1) { clock += 50; await vi.advanceTimersByTimeAsync(50) } }
  /** One spoken utterance: quiet, speech, then silence long enough to end it. */
  const speak = async () => { level = 0.005; await advance(400); level = 0.2; await advance(800); level = 0.004; await advance(DEFAULT_ENDPOINT.endSilenceMs + 200) }

  it('records one utterance, uploads it with the negotiated format and delivers the transcript', async () => {
    const transcribe = vi.fn().mockResolvedValue({ text: ' take me to platform nine ', no_speech: false })
    const { r, h } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    expect(transcribe).toHaveBeenCalledTimes(1)
    const [blob, lang, filename] = transcribe.mock.calls[0]
    expect(blob.size).toBeGreaterThan(0)
    expect(lang).toBe('en')
    expect(filename).toBe('utterance.ogg') // Firefox-like recorder
    expect(FakeRecorder.mimes[0]).toBe('audio/webm;codecs=opus') // negotiation tried the preferred format first
    expect(h.onFinal).toHaveBeenCalledWith('take me to platform nine')
    expect(h.onBusy).toHaveBeenCalledWith(true)
    expect(h.onBusy).toHaveBeenLastCalledWith(false)
    r.dispose()
  })

  it('keeps listening while the upload is transcribed (a new recording starts at once)', async () => {
    let resolve: (v: { text: string; no_speech: boolean }) => void = () => {}
    const transcribe = vi.fn().mockReturnValue(new Promise((res) => { resolve = res }))
    const { r } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    expect(FakeRecorder.all.length).toBe(2)
    expect(FakeRecorder.all[1].state).toBe('recording')
    resolve({ text: 'hello', no_speech: false })
    r.dispose()
  })

  it('each recording is a whole file: the previous recorder\'s late final chunk never leaks into the next one', async () => {
    // Real browsers deliver the last chunk asynchronously after stop(), then fire onstop.
    class LateFlushRecorder extends FakeRecorder {
      static n = 0
      id = (LateFlushRecorder.n += 1)
      start() { this.state = 'recording'; this.ondataavailable?.({ data: new Blob([`HEADER${this.id}|`]) }) }
      stop() {
        this.state = 'inactive'
        setTimeout(() => { this.ondataavailable?.({ data: new Blob([`TAIL${this.id}`]) }); this.onstop?.() }, 10)
      }
    }
    const transcribe = vi.fn().mockResolvedValue({ text: '', no_speech: true })
    const s = fakeStream()
    const h = { onInterim: vi.fn(), onFinal: vi.fn(), onFatal: vi.fn(), onBusy: vi.fn(), onUtteranceFailed: vi.fn(), onProviderFailed: vi.fn(), onLevel: vi.fn() }
    const r = new LocalRecognizer('en-IN', h, {
      transcribe, mediaRecorder: LateFlushRecorder, getUserMedia: () => Promise.resolve(s.stream),
      createAnalyser: () => ({ read: () => level, close: vi.fn() }), now: () => clock,
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    await speak()
    await vi.advanceTimersByTimeAsync(50)
    r.dispose()
    vi.useRealTimers() // FileReader runs on real timers
    const read = (b: Blob) => new Promise<string>((resolve) => { const f = new FileReader(); f.onload = () => resolve(String(f.result)); f.readAsText(b) })
    const texts = await Promise.all(transcribe.mock.calls.map(([blob]) => read(blob as Blob)))
    expect(texts.length).toBeGreaterThanOrEqual(2)
    for (const t of texts) {
      const id = /^HEADER(\d+)\|/.exec(t)?.[1]
      expect(id).toBeTruthy() // starts with its own header
      expect(t).toBe(`HEADER${id}|TAIL${id}`) // and ends with its own tail, nothing from another recording
    }
  })

  it('never has two recordings at once', async () => {
    const { r } = make(vi.fn().mockResolvedValue({ text: '', no_speech: true }))
    r.start(); r.start(); r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeRecorder.all.filter((x) => x.state === 'recording')).toHaveLength(1)
    r.dispose()
  })

  it('treats silence as neither a transcript nor an error', async () => {
    const { r, h } = make(vi.fn().mockResolvedValue({ text: '', no_speech: true }))
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    expect(h.onFinal).not.toHaveBeenCalled()
    expect(h.onUtteranceFailed).not.toHaveBeenCalled()
    expect(h.onProviderFailed).not.toHaveBeenCalled()
    r.dispose()
  })

  it('uploads nothing when the recording never contained speech', async () => {
    const transcribe = vi.fn()
    const { r } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await advance(DEFAULT_ENDPOINT.idleMs + 500)
    expect(transcribe).not.toHaveBeenCalled()
    expect(FakeRecorder.all.length).toBeGreaterThan(1) // restarted, not left growing
    r.dispose()
  })

  it('asks to repeat after one server failure and gives up the provider after repeated ones', async () => {
    const transcribe = vi.fn().mockRejectedValue(new ApiError(503, 'speech_unavailable', 'down', {}, 'r'))
    const { r, h } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    expect(h.onUtteranceFailed).toHaveBeenCalledTimes(1)
    expect(h.onProviderFailed).not.toHaveBeenCalled()
    for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i += 1) await speak()
    expect(h.onProviderFailed).toHaveBeenCalledWith('speech_unavailable')
    r.dispose()
  })

  it('does not blame the provider for undecodable audio or a busy queue', async () => {
    const transcribe = vi.fn().mockRejectedValue(new ApiError(400, 'invalid_audio', 'bad', {}, 'r'))
    const { r, h } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 4; i += 1) await speak()
    expect(h.onProviderFailed).not.toHaveBeenCalled()
    expect(h.onUtteranceFailed).toHaveBeenCalled()
    r.dispose()
  })

  it('reports a denied microphone as a fatal error, not a provider failure', async () => {
    const denied = Object.assign(new Error('no'), { name: 'NotAllowedError' })
    const { r, h } = make(vi.fn(), () => Promise.reject(denied))
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onFatal).toHaveBeenCalledWith('not_allowed')
    expect(h.onProviderFailed).not.toHaveBeenCalled()
  })

  it('reports a missing microphone device', async () => {
    const none = Object.assign(new Error('none'), { name: 'NotFoundError' })
    const { r, h } = make(vi.fn(), () => Promise.reject(none))
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onFatal).toHaveBeenCalledWith('no_microphone')
  })

  it('cancels an upload in flight when the microphone closes, and drops its result', async () => {
    let resolve: (v: { text: string; no_speech: boolean }) => void = () => {}
    const seen: AbortSignal[] = []
    const transcribe = vi.fn().mockImplementation((_b, _l, _f, signal: AbortSignal) => { seen.push(signal); return new Promise((res) => { resolve = res }) })
    const { r, h } = make(transcribe)
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    r.stop() // the app starts speaking
    expect(seen[0].aborted).toBe(true)
    resolve({ text: 'too late', no_speech: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onFinal).not.toHaveBeenCalled()
    r.dispose()
  })

  it('stop() mutes the microphone, start() resumes with the same stream, dispose() releases it', async () => {
    const { r, s, analyser } = make(vi.fn().mockResolvedValue({ text: '', no_speech: true }))
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(s.track.enabled).toBe(true)
    r.stop()
    expect(s.track.enabled).toBe(false)
    expect(s.track.stop).not.toHaveBeenCalled()
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(s.track.enabled).toBe(true)
    r.dispose()
    expect(s.track.stop).toHaveBeenCalled()
    expect(analyser.close).toHaveBeenCalled()
  })

  it('passes the selected language to the server', async () => {
    const transcribe = vi.fn().mockResolvedValue({ text: 'x', no_speech: false })
    const { r } = make(transcribe)
    r.setLang('ta-IN')
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await speak()
    expect(transcribe.mock.calls[0][1]).toBe('ta')
    r.dispose()
  })
})

class FakeAudio implements AudioLike {
  static all: FakeAudio[] = []
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  paused = false
  constructor(public url: string) { FakeAudio.all.push(this) }
  play() { return Promise.resolve() }
  pause() { this.paused = true }
}

describe('LocalSpeaker', () => {
  beforeEach(() => { FakeAudio.all = [] })
  const make = (synthesize: (t: string, l: 'en' | 'ta' | 'hi', r: number, s: AbortSignal) => Promise<Blob>) =>
    new LocalSpeaker({ synthesize, createAudio: (u) => new FakeAudio(u), objectUrl: { create: () => 'blob:x', revoke: () => undefined } })
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('synthesises, plays and resolves when the clip ends', async () => {
    const synth = vi.fn().mockResolvedValue(new Blob(['wav']))
    const sp = make(synth)
    const onStart = vi.fn()
    const p = sp.speak('Platform nine.', 'en-IN', onStart)
    await tick(); await tick()
    FakeAudio.all[0].onended?.()
    expect(await p).toBe('ended')
    expect(synth).toHaveBeenCalledWith('Platform nine.', 'en', 1, expect.any(AbortSignal))
    expect(onStart).toHaveBeenCalled()
  })

  it('speaks Tamil text with the Tamil voice', async () => {
    const synth = vi.fn().mockResolvedValue(new Blob(['wav']))
    const sp = make(synth)
    const p = sp.speak('வணக்கம்', 'ta-IN')
    await tick(); await tick()
    FakeAudio.all[0].onended?.()
    await p
    expect(synth.mock.calls[0][1]).toBe('ta')
  })

  it('plays long text as several clips in order', async () => {
    const synth = vi.fn().mockResolvedValue(new Blob(['wav']))
    const sp = make(synth)
    const long = `${'First sentence is here. '.repeat(3)}${'Another one follows right after it. '.repeat(10)}`
    const p = sp.speak(long, 'en-IN')
    for (let i = 0; i < 8; i += 1) { await tick(); await tick(); FakeAudio.all[FakeAudio.all.length - 1]?.onended?.() }
    expect(await p).toBe('ended')
    expect(synth.mock.calls.length).toBeGreaterThan(1)
  })

  it('cancel() stops playback and settles the pending speak as cancelled', async () => {
    const sp = make(vi.fn().mockResolvedValue(new Blob(['wav'])))
    const p = sp.speak('Hello there.', 'en-IN')
    await tick(); await tick()
    sp.cancel()
    expect(FakeAudio.all[0].paused).toBe(true)
    expect(await p).toBe('cancelled')
  })

  it('a newer speak() supersedes an older one', async () => {
    const sp = make(vi.fn().mockResolvedValue(new Blob(['wav'])))
    const first = sp.speak('One.', 'en-IN')
    await tick(); await tick()
    const second = sp.speak('Two.', 'en-IN')
    expect(await first).toBe('cancelled')
    await tick(); await tick()
    FakeAudio.all[FakeAudio.all.length - 1]?.onended?.()
    expect(await second).toBe('ended')
  })

  it('reports a failing server as an error so the chain can fall back', async () => {
    const sp = make(vi.fn().mockRejectedValue(new Error('503')))
    expect(await sp.speak('Hello.', 'en-IN')).toBe('error')
  })

  it('reports a playback failure as an error', async () => {
    const sp = make(vi.fn().mockResolvedValue(new Blob(['wav'])))
    const p = sp.speak('Hello.', 'en-IN')
    await tick(); await tick()
    FakeAudio.all[0].onerror?.()
    expect(await p).toBe('error')
  })

  it('empty text is skipped', async () => {
    expect(await make(vi.fn()).speak('   ', 'en-IN')).toBe('skipped')
  })

  it('speed control stays in range and is sent to the server', async () => {
    const synth = vi.fn().mockResolvedValue(new Blob(['wav']))
    const sp = make(synth)
    for (let i = 0; i < 10; i += 1) sp.slower()
    expect(sp.rate).toBe(0.6)
    for (let i = 0; i < 10; i += 1) sp.faster()
    expect(sp.rate).toBe(1.4)
    const p = sp.speak('Quick.', 'en-IN')
    await tick(); await tick()
    FakeAudio.all[0].onended?.()
    await p
    expect(synth.mock.calls[0][2]).toBe(1.4)
  })
})

describe('packChunks', () => {
  it('joins short sentences into one request without losing or reordering words', async () => {
    const { packChunks } = await import('./speaker')
    const out = packChunks(['One.', 'Two.', 'Three.'], 20)
    expect(out).toEqual(['One. Two. Three.'])
    expect(packChunks(['a'.repeat(15), 'b'.repeat(15)], 20)).toEqual(['a'.repeat(15), 'b'.repeat(15)])
    expect(packChunks([], 20)).toEqual([])
  })
})
