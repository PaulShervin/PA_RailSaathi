// The global voice controller. It lives above every screen (mounted once in App), so changing screens never ends the
// conversation. Pipeline per utterance:
//   microphone -> speech-to-text -> understand (deterministic parser, then the backend LLM classifier) -> validated
//   VoiceAction -> allowlisted executor (existing handlers, UI updates) -> text-to-speech -> listening again.
// The microphone is closed while the assistant speaks, so it cannot hear and act on its own voice. Each utterance gets a
// request id: a slow response for an older utterance is dropped, never spoken, never applied.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MicErrorCode } from '../hooks/useSpeech'
import { useApp } from '../mobile/PlannerContext'
import { parseRoute } from '../mobile/router'
import { selectedRecommendation } from '../mobile/ui'
import { VoiceBridge } from './bridge'
import { executeAction, followUpAction, type ExecDeps } from './executor'
import { validateAction, type VoiceAction } from './intents'
import { startLevelMeter, type LevelMeter } from './levelMeter'
import { INITIAL_MACHINE, isCurrent, step, type VoiceEvent, type VoiceMachine, type VoicePhase } from './machine'
import { parseCommand, type ParseContext } from './parser'
import { canSelect, loadBriefPref, planBrief, recommendationsKey, saveBriefPref } from './planBrief'
import { getRecognitionCtor } from './recognizer'
import { Speaker } from './speaker'
import { canRecord } from './providers/local/recorder'
import { buildRecognizerChain, buildSpeakerChain, SwitchableOutput, type RecognizerChain } from './providers/registry'
import type { ProviderId } from './providers/types'
import type { SpeechProviderGroup } from '../api/types'
import { say, speechLocale } from './strings'

export type ListenLang = 'en-IN' | 'ta-IN' | 'hi-IN'
export const LISTEN_LANGS: { code: ListenLang; label: string }[] = [
  { code: 'en-IN', label: 'English' }, { code: 'ta-IN', label: 'தமிழ்' }, { code: 'hi-IN', label: 'हिन्दी' },
]
const INTERPRET_TIMEOUT_MS = 8000
/** After the assistant finishes speaking, wait a moment so the tail of its own audio is not picked up. */
export const ECHO_TAIL_MS = 350

export interface VoiceUi {
  supported: boolean
  phase: VoicePhase
  active: boolean
  paused: boolean
  /** Interim words while the passenger is speaking, then the final transcript of the last utterance. */
  transcript: string
  /** True while `transcript` holds words still being spoken (not yet sent). */
  interim: boolean
  /** What the assistant last said (also shown, so detail is readable while only the key facts are spoken). */
  reply: string
  /** Live microphone level, 0..1. */
  level: number
  levelAvailable: boolean
  error: MicErrorCode | null
  /** A recording is being transcribed by the server (local speech-to-text). */
  transcribing: boolean
  /** No speech recognition provider is usable (server and browser both failed or are missing): typing remains. */
  engineMissing: boolean
  /** Providers in use now, for diagnosis: who listens and who speaks. */
  activeStt: ProviderId | null
  activeTts: ProviderId | null
  rate: number
  listenLang: ListenLang
  setListenLang: (l: ListenLang) => void
  toggle: () => void
  /** Stop speaking now (the supported way to interrupt: the mic is closed while the assistant talks). */
  interrupt: () => void
  /** Run typed text through the same pipeline (the text fallback). */
  submitText: (text: string) => void
  /** Speak a short brief of the recommended plan when new options arrive while voice is on (any screen). */
  briefOn: boolean
  setBriefOn: (on: boolean) => void
  bridge: VoiceBridge
}

const VoiceCtx = createContext<VoiceUi | null>(null)

/** Null outside the provider (isolated tests of single screens). */
export const useVoiceOptional = () => useContext(VoiceCtx)
export function useVoiceBridge(): VoiceBridge | null {
  return useContext(VoiceCtx)?.bridge ?? null
}

const errorSpeech = (code: MicErrorCode): 'micDenied' | 'micUnsupported' | 'micFailed' | 'networkDown' =>
  code === 'not_allowed' || code === 'service_unavailable' || code === 'insecure' ? 'micDenied'
    : code === 'network' ? 'networkDown' : code === 'language_unsupported' ? 'micUnsupported' : 'micFailed'

export function VoiceProvider({ children }: { children: ReactNode }) {
  const app = useApp()
  const { planner, go, back } = app
  const lang = planner.language
  const bridge = useMemo(() => new VoiceBridge(), [])
  // The speech output is swapped for a fresh provider chain each time voice starts (see `toggle`).
  const speaker = useMemo(() => new SwitchableOutput(new Speaker()), [])
  const Ctor = getRecognitionCtor()
  // Voice can listen with the browser's engine or by recording to the local speech server.
  const supported = Boolean(Ctor) || canRecord()

  const [machine, setMachine] = useState<VoiceMachine>(INITIAL_MACHINE)
  const machineRef = useRef(machine)
  const [transcript, setTranscript] = useState('')
  const [interim, setInterim] = useState(false)
  const [reply, setReply] = useState('')
  const [level, setLevel] = useState(0)
  const [levelAvailable, setLevelAvailable] = useState(false)
  const [error, setError] = useState<MicErrorCode | null>(null)
  const [rate, setRate] = useState(1)
  const [transcribing, setTranscribing] = useState(false)
  const [engineMissing, setEngineMissing] = useState(false)
  const [activeStt, setActiveStt] = useState<ProviderId | null>(null)
  const [activeTts, setActiveTts] = useState<ProviderId | null>(null)
  const [listenLang, setListenLangState] = useState<ListenLang>(() => (lang === 'ta' ? 'ta-IN' : 'en-IN'))
  const listenLangRef = useRef<ListenLang>(listenLang)
  listenLangRef.current = listenLang
  const abortRef = useRef<AbortController | null>(null)
  const recRef = useRef<RecognizerChain | null>(null)
  const meterRef = useRef<LevelMeter | null>(null)
  const echoTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const starting = useRef(false)
  const [briefOn, setBriefOnState] = useState<boolean>(loadBriefPref)
  const briefOnRef = useRef(briefOn)
  briefOnRef.current = briefOn
  const setBriefOn = useCallback((on: boolean) => { setBriefOnState(on); saveBriefPref(on) }, [])

  // Everything async reads the newest app state through this ref, never a stale render.
  const depsRef = useRef<ExecDeps>({ planner, client: planner.client, bridge, lang, go, back })
  depsRef.current = { planner, client: planner.client, bridge, lang, go, back }
  const routeRef = useRef(app.route)
  routeRef.current = app.route

  const send = useCallback((e: VoiceEvent): VoiceMachine => {
    const prev = machineRef.current
    const next = step(prev, e)
    machineRef.current = next
    setMachine(next)
    if (next.micOpen !== prev.micOpen) {
      if (next.micOpen) recRef.current?.start()
      else recRef.current?.stop()
    }
    return next
  }, [])

  const parseCtx = useCallback((): ParseContext => {
    const d = depsRef.current
    const route = parseRoute(window.location.hash)
    return {
      screen: route,
      navigationActive: bridge.ctx.navigation.step !== null,
      hasOptions: canSelect(d.planner.state),
      pendingConfirmation: bridge.ctx.pendingConfirmation !== null,
      tourActive: route === 'tour',
    }
  }, [bridge])

  /** Speak (and show) a reply, then reopen the microphone. Silent no-op if a newer request replaced this one. */
  const respond = useCallback(async (text: string, id: number) => {
    if (!isCurrent(machineRef.current, id) || !text) { if (isCurrent(machineRef.current, id)) send({ type: 'speak_end' }); return }
    bridge.patch({ lastSpoken: text })
    setReply(text)
    send({ type: 'speak_start' })
    // Text without Tamil script (most live-data replies) is spoken with the English voice, not a Tamil voice reading English.
    const ui = depsRef.current.lang
    const locale = ui === 'ta' && !/[஀-௿]/.test(text) ? 'en-IN' : speechLocale(ui)
    const outcome = await speaker.speak(text, locale)
    if (outcome === 'cancelled') return // interrupted or replaced: whoever cancelled moves the machine on
    if (echoTimer.current) clearTimeout(echoTimer.current)
    echoTimer.current = setTimeout(() => { if (isCurrent(machineRef.current, id)) send({ type: 'speak_end' }) }, outcome === 'ended' ? ECHO_TAIL_MS : 0)
  }, [bridge, send, speaker])

  /** Parser first, then the backend LLM classifier, then the planner (which does its own multilingual extraction). */
  const understand = useCallback(async (text: string, signal: AbortSignal): Promise<VoiceAction> => {
    const ctx = parseCtx()
    const fu = followUpAction(text, bridge.ctx.pendingClarification)
    if (fu) return fu
    const local = parseCommand(text, ctx)
    if (local) return local
    // A planner question is pending ("Where are you travelling from?"): the answer belongs to the planner.
    const pending = bridge.ctx.pendingClarification
    if (pending === 'goal') return { intent: 'GOAL_PLAN', parameters: {}, text, source: 'rules' }
    if (pending && pending !== 'platform' && pending !== 'train_number') return { intent: 'PLAN_JOURNEY', parameters: {}, text, source: 'rules' }
    const d = depsRef.current
    try {
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), INTERPRET_TIMEOUT_MS)
      signal.addEventListener('abort', () => timeout.abort(), { once: true })
      const res = await d.client.voiceInterpret({
        text, language: d.lang,
        context: { screen: ctx.screen, has_confirmed_journey: Boolean(d.planner.state?.confirmation), navigation_active: ctx.navigationActive, has_options: ctx.hasOptions },
      }, { signal: timeout.signal }).finally(() => clearTimeout(timer))
      const v = validateAction({ intent: res.intent, parameters: res.parameters }, text, 'llm')
      if (v) return v
    } catch { /* classifier unavailable: fall through to the planner */ }
    return { intent: 'PLAN_JOURNEY', parameters: {}, text, source: 'rules' }
  }, [bridge, parseCtx])

  const handleControl = useCallback(async (a: VoiceAction, id: number): Promise<boolean> => {
    const d = depsRef.current
    switch (a.intent) {
      case 'STOP_SPEAKING': speaker.cancel(); send({ type: 'interrupt' }); return true
      case 'PAUSE': send({ type: 'pause' }); await respond(say(d.lang, 'paused'), id); return true
      case 'RESUME': send({ type: 'resume' }); await respond(say(d.lang, 'resumed'), id); return true
      case 'SLOWER': setRate(speaker.slower()); await respond(say(d.lang, 'slower'), id); return true
      case 'FASTER': setRate(speaker.faster()); await respond(say(d.lang, 'faster'), id); return true
      case 'REPEAT': {
        const last = bridge.ctx.lastSpoken
        await respond(last || say(d.lang, 'nothingToRepeat'), id)
        return true
      }
      case 'END_SESSION': {
        send({ type: 'end' })
        recRef.current?.dispose(); meterRef.current?.stop(); meterRef.current = null
        speaker.cancel()
        void speaker.speak(say(d.lang, 'voiceOff'), speechLocale(d.lang))
        return true
      }
      default: return false
    }
  }, [bridge, respond, send, speaker])

  const handleUtterance = useCallback(async (text: string) => {
    const before = machineRef.current
    if (!before.active) return
    const parsedEarly = parseCommand(text, parseCtx())
    // While paused only resume / stop / end are acted on.
    if (before.paused && !(parsedEarly && ['RESUME', 'END_SESSION', 'STOP_SPEAKING'].includes(parsedEarly.intent))) return
    abortRef.current?.abort()
    const ctl = new AbortController()
    abortRef.current = ctl
    speaker.cancel()
    const after = send({ type: 'utterance' })
    const id = after.requestId
    setTranscript(text)
    setInterim(false)
    try {
      const a = await understand(text, ctl.signal)
      if (!isCurrent(machineRef.current, id)) return
      send({ type: 'understood' })
      if (await handleControl(a, id)) return
      const r = await executeAction(a, () => depsRef.current, ctl.signal)
      if (!isCurrent(machineRef.current, id)) return // stale: a newer utterance owns the screen now
      await respond(r.speech || say(depsRef.current.lang, 'didntCatch'), id)
    } catch {
      if (isCurrent(machineRef.current, id)) await respond(say(depsRef.current.lang, 'networkDown'), id)
    }
  }, [understand, handleControl, respond, send, speaker, parseCtx])

  // The recognizer always calls the newest handler.
  const handlerRef = useRef(handleUtterance)
  handlerRef.current = handleUtterance

  /** Speak a short notice (a recognition problem) without a request: only when nothing else is going on, and never an action. */
  const notify = useCallback(async (text: string) => {
    setReply(text)
    if (machineRef.current.phase !== 'listening' || !machineRef.current.active) return
    send({ type: 'speak_start' })
    const ui = depsRef.current.lang
    const outcome = await speaker.speak(text, speechLocale(ui))
    if (outcome === 'cancelled') return
    if (echoTimer.current) clearTimeout(echoTimer.current)
    echoTimer.current = setTimeout(() => send({ type: 'speak_end' }), outcome === 'ended' ? ECHO_TAIL_MS : 0)
  }, [send, speaker])

  const stopMeter = useCallback(() => { meterRef.current?.stop(); meterRef.current = null }, [])
  /** The browser recognizer does not expose the microphone, so a separate meter reads it; the local one reports its own level. */
  const startMeter = useCallback(() => {
    if (meterRef.current) return
    void startLevelMeter(setLevel, () => {}).then((meter) => {
      if (!machineRef.current.active || meterRef.current) { meter?.stop(); return }
      meterRef.current = meter
      setLevelAvailable(meter !== null)
    })
  }, [])

  const buildProviders = useCallback(async (): Promise<RecognizerChain> => {
    let stt: SpeechProviderGroup | undefined
    let tts: SpeechProviderGroup | undefined
    try {
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), 2500)
      const res = await depsRef.current.client.voiceProviders({ signal: timeout.signal }).finally(() => clearTimeout(timer))
      stt = res.stt
      tts = res.tts
    } catch { /* server status unavailable: browser providers only */ }
    const client = depsRef.current.client
    speaker.swap(buildSpeakerChain(client, tts, speaker.rate, setActiveTts))
    return buildRecognizerChain(client, stt, listenLangRef.current, {
      onInterim: (t) => { setTranscript(t); setInterim(Boolean(t)) },
      onFinal: (t) => { void handlerRef.current(t) },
      onFatal: (code) => {
        setError(code)
        send({ type: 'fail', fatal: true })
        recRef.current?.dispose(); stopMeter()
        void speaker.speak(say(depsRef.current.lang, errorSpeech(code)), speechLocale(depsRef.current.lang))
      },
      onLevel: (l) => { setLevel(l); setLevelAvailable(true) },
      onBusy: setTranscribing,
      onUtteranceFailed: () => { void notify(say(depsRef.current.lang, 'sttFailed')) },
      onActiveChange: setActiveStt,
      onSwitched: (_from, to) => {
        if (to === 'browser') startMeter() // the browser engine has no level of its own
        void notify(say(depsRef.current.lang, 'sttSwitched'))
      },
      onExhausted: () => {
        setEngineMissing(true)
        setError('start_failed')
        send({ type: 'fail', fatal: true })
        recRef.current?.dispose(); stopMeter()
        void speaker.speak(say(depsRef.current.lang, 'sttNone'), speechLocale(depsRef.current.lang))
      },
    })
  }, [notify, send, speaker, startMeter, stopMeter])

  useEffect(() => { recRef.current?.setLang(listenLang) }, [listenLang])
  useEffect(() => () => { speaker.cancel(); recRef.current?.dispose(); meterRef.current?.stop(); abortRef.current?.abort() }, [speaker])

  // A new session cannot reuse the old plan's pending questions; also keep the bridge in step with the planner.
  const confirmedKey = planner.state?.confirmation?.confirmation_id ?? null
  useEffect(() => { if (confirmedKey) bridge.patch({ pendingConfirmation: null }) }, [confirmedKey, bridge])
  const selected = selectedRecommendation(planner.state)
  useEffect(() => { bridge.patchAlerts({ trainNo: selected?.option.legs[0]?.train_no ?? bridge.ctx.alerts.trainNo }) }, [selected, bridge])

  // Fresh recommendations while voice is on: brief the top plan, wherever the passenger is in the app (a typed request,
  // a button or another screen). A spoken request that produced them speaks its own summary, so it is not repeated.
  const briefedKey = useRef<string | null>(recommendationsKey(planner.state))
  const recKey = recommendationsKey(planner.state)
  useEffect(() => {
    if (!recKey || recKey === briefedKey.current) return
    briefedKey.current = recKey
    const m = machineRef.current
    if (!m.active || m.paused || !briefOnRef.current || m.phase !== 'listening') return
    const state = depsRef.current.planner.state
    const text = state ? planBrief(depsRef.current.lang, state) : null
    if (!text) return
    bridge.patch({ lastSpoken: text })
    void notify(text)
  }, [recKey, bridge, notify])

  const toggle = useCallback(() => {
    const m = machineRef.current
    if (m.active) {
      send({ type: 'end' })
      recRef.current?.dispose(); stopMeter()
      speaker.cancel(); abortRef.current?.abort()
      setTranscript(''); setInterim(false); setTranscribing(false)
      return
    }
    if (!supported) { setError('start_failed'); return }
    if (typeof window !== 'undefined' && window.isSecureContext === false) { setError('insecure'); return }
    if (starting.current) return
    starting.current = true
    setError(null); setEngineMissing(false)
    // Fresh provider status each time voice starts, so a speech model that finished warming up is used.
    void buildProviders().then((chain) => {
      starting.current = false
      recRef.current?.dispose()
      recRef.current = chain
      if (chain.empty) { setEngineMissing(true); setError('start_failed'); return }
      send({ type: 'start' }) // opens the microphone through the chain
      if (chain.activeId === 'browser') startMeter()
    })
  }, [buildProviders, send, speaker, startMeter, stopMeter, supported])

  const interrupt = useCallback(() => {
    speaker.cancel()
    if (machineRef.current.phase === 'speaking') send({ type: 'interrupt' })
  }, [send, speaker])

  const submitText = useCallback((text: string) => {
    if (machineRef.current.active) void handlerRef.current(text) // text never opens the microphone by itself
  }, [])

  const value: VoiceUi = {
    supported, phase: machine.phase, active: machine.active, paused: machine.paused, transcript, interim, reply, level, levelAvailable,
    error, transcribing, engineMissing, activeStt, activeTts, rate, listenLang, setListenLang: setListenLangState, toggle, interrupt, submitText,
    briefOn, setBriefOn, bridge,
  }
  return <VoiceCtx.Provider value={value}>{children}</VoiceCtx.Provider>
}
