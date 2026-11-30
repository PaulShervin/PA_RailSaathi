// The action executor: an allowlisted registry from a validated VoiceAction to the application's existing handlers.
// Voice uses exactly what the buttons use: planner.send/select/confirm/reassess (backend session), the route (screens),
// and the bridge (screens that own their state: navigation, alerts, goal planner, ticketing, tour). Every reply is built
// from the real result of the action. If an action fails, the reply says so; it never reports success it did not see.
import type { ApiClient } from '../api/client'
import type { Language, Place, Recommendation, SessionState } from '../api/types'
import type { Planner } from '../hooks/usePlanner'
import { parseRoute, routeHref, type Route } from '../mobile/router'
import { selectedRecommendation } from '../mobile/ui'
import { formatTime } from '../utils/format'
import type { BridgeResult, VoiceBridge } from './bridge'
import type { Criterion, VoiceAction, VoiceIntent } from './intents'
import { numberIn } from './parser'
import { say, screenName } from './strings'
import { canSelect, isSearchCommand } from './planBrief'
import { briefly } from './useScreenVoice'

export interface ExecDeps {
  planner: Planner
  client: ApiClient
  bridge: VoiceBridge
  lang: Language
  go: (route: Route) => void
  back: () => void
}
/** Deps are read through a getter so a long action never works from a stale render. */
export type DepsGetter = () => ExecDeps

export interface ExecResult {
  ok: boolean
  speech: string
}

type Handler = (a: VoiceAction, d: DepsGetter, signal: AbortSignal) => Promise<ExecResult>

const done = (speech: string, ok = true): ExecResult => ({ ok, speech })
const tick = () => new Promise<void>((r) => setTimeout(r, 0))

/** Switches screen and reports whether the app really is on it afterwards. */
async function openScreen(d: ExecDeps, screen: Route): Promise<boolean> {
  d.go(screen)
  await tick()
  return parseRoute(window.location.hash) === screen
}

const confirmed = (s: SessionState | null) => (s?.confirmation ? selectedRecommendation(s) : null)
const firstLeg = (r: Recommendation) => r.option.legs[0]
const lastLeg = (r: Recommendation) => r.option.legs[r.option.legs.length - 1]

const fareText = (lang: Language, r: Recommendation) => (r.fare_per_passenger !== null
  ? say(lang, 'fare', { amount: Math.round(r.fare_per_passenger) }) : say(lang, 'fareUnknown'))

const trainLabel = (r: Recommendation) => r.option.legs.map((l) => `${l.train_no} ${l.train_name}`).join(' then ')

/** Resolves a spoken station name against the planner's reference places (stations first, then cities). */
export function resolveStationCode(places: Place[] | undefined, name: string): { code: string | null; ambiguous: string[] } {
  const full = name.toLowerCase().replace(/\b(station|junction|railway)\b/g, '').replace(/\s+/g, ' ').trim()
  if (!full || !places) return { code: null, ambiguous: [] }
  const bare = (p: Place) => p.label.toLowerCase().replace(/\s*\([a-z0-9]+\)\s*$/, '')
  const stations = places.filter((p) => p.kind === 'station' && p.station_codes.length > 0)
  const exact = stations.filter((p) => bare(p) === full)
  if (exact.length === 1) return { code: exact[0].station_codes[0], ambiguous: [] }
  const partial = stations.filter((p) => bare(p).includes(full) || full.includes(bare(p)))
  if (partial.length === 1) return { code: partial[0].station_codes[0], ambiguous: [] }
  const cities = places.filter((p) => p.kind === 'city' && p.station_codes.length === 1 && p.label.toLowerCase() === full)
  if (cities.length === 1) return { code: cities[0].station_codes[0], ambiguous: [] }
  const options = (partial.length > 0 ? partial : places.filter((p) => p.station_codes.length > 0 && p.label.toLowerCase().includes(full.split(' ')[0]))).map((p) => bare(p))
  return { code: null, ambiguous: [...new Set(options)].slice(0, 4).map((n) => n.replace(/\b\w/g, (c) => c.toUpperCase())) }
}

function pickByCriterion(recs: Recommendation[], c: Criterion): Recommendation | null {
  const by = (key: (r: Recommendation) => number | null, dir: 1 | -1) => {
    const ranked = recs.map((r) => ({ r, k: key(r) })).filter((x): x is { r: Recommendation; k: number } => x.k !== null)
    ranked.sort((a, b) => dir * (a.k - b.k))
    return ranked[0]?.r ?? null
  }
  if (c === 'cheapest') return by((r) => r.fare_per_passenger, 1) ?? recs.find((r) => r.labels.includes('lowest_cost')) ?? null
  if (c === 'fastest') return by((r) => r.option.duration_minutes, 1)
  if (c === 'earliest') return by((r) => Date.parse(r.option.departure), 1)
  return by((r) => Date.parse(r.option.departure), -1)
}

/** One spoken summary of fresh recommendations. */
function summariseOptions(lang: Language, s: SessionState): string {
  const recs = s.recommendations?.recommendations ?? []
  const top = recs[0]
  if (!top) return say(lang, 'noFeasible', { message: s.recommendations?.notes[0] ?? '' })
  return say(lang, 'foundOptions', {
    n: recs.length, train: trainLabel(top), time: formatTime(top.option.departure), arrival: formatTime(top.option.arrival), reason: briefly(top.explanation, 110),
  })
}

// ---------------------------------------------------------------------------------------------------------------------

const planJourney: Handler = async (a, d) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  await openScreen(deps, 'plan')
  // "Search trains": run the search with the details already collected (they live in the backend session).
  if (isSearchCommand(a.text)) {
    if (canSelect(planner.state)) {
      await openScreen(deps, 'options')
      return done(summariseOptions(lang, planner.state as SessionState))
    }
    if (planner.state && planner.state.missing_fields.length === 0) {
      const searched = await planner.recommend(a.text)
      const r = planner.latest()
      if (!searched || !r) return done(say(lang, 'planFailed', { message: planner.errorMessage(planner.latestError()) }), false)
      bridge.patch({ pendingClarification: r.state.pending_question })
      if (canSelect(r.state)) {
        await openScreen(deps, 'options')
        return done(summariseOptions(lang, r.state))
      }
      return done(r.assistant_message || say(lang, 'noFeasible', { message: '' }), r.state.status !== 'no_feasible_options')
    }
  }
  const ok = await planner.send(a.text)
  const res = planner.latest()
  if (!ok || !res) return done(say(lang, 'planFailed', { message: planner.errorMessage(planner.latestError()) }), false)
  bridge.patch({ pendingClarification: res.state.pending_question })
  const status = res.state.status
  if (status === 'presenting_recommendations' || status === 'awaiting_confirmation') {
    await openScreen(deps, 'options')
    return done(summariseOptions(lang, res.state))
  }
  if (status === 'no_feasible_options') return done(say(lang, 'noFeasible', { message: res.assistant_message }), false)
  return done(res.assistant_message) // a clarification question or the planner's own reply
}

const selectOption: Handler = async (a, d, signal) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  // No open list to choose from (still collecting details, or already confirmed): the planner handles the sentence.
  if (!canSelect(planner.state)) return planJourney(a, d, signal)
  const recs = planner.state?.recommendations?.recommendations ?? []
  if (recs.length === 0) return done(say(lang, 'noOptions'), false)
  const idx = a.parameters.index as number | undefined
  const pick = idx !== undefined ? recs[idx - 1] : pickByCriterion(recs, a.parameters.criterion as Criterion)
  if (!pick) return done(say(lang, 'noSuchOption', { n: recs.length }), false)
  await openScreen(deps, 'options')
  const ok = await planner.select(pick.option.option_id, a.text)
  if (!ok) return done(say(lang, 'planFailed', { message: planner.errorMessage(planner.latestError()) }), false)
  bridge.patch({ pendingConfirmation: { kind: 'confirm_journey', optionId: pick.option.option_id } })
  return done(say(lang, 'selected', { train: trainLabel(pick), time: formatTime(pick.option.departure), fare: fareText(lang, pick) }))
}

const confirmJourney: Handler = async (a, d) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  const optionId = bridge.ctx.pendingConfirmation?.kind === 'confirm_journey' ? bridge.ctx.pendingConfirmation.optionId : planner.state?.selected_option_id
  if (!optionId) return done(say(lang, 'nothingToConfirm'), false)
  const ok = await planner.confirm(optionId, a.text)
  bridge.patch({ pendingConfirmation: null })
  const s = planner.latest()?.state ?? null
  const rec = ok ? confirmed(s) : null
  if (!ok || !rec) return done(say(lang, 'planFailed', { message: planner.errorMessage(planner.latestError()) }), false)
  await openScreen(deps, 'confirmation')
  return done(say(lang, 'confirmed', { train: trainLabel(rec), from: firstLeg(rec).from_name, to: lastLeg(rec).to_name, time: formatTime(rec.option.departure) }))
}

const yes: Handler = async (a, d, s) => {
  const { bridge, lang, planner, go } = d()
  const pending = bridge.ctx.pendingConfirmation
  if (pending?.kind === 'confirm_journey') return confirmJourney(a, d, s)
  if (pending?.kind === 'reassess') {
    bridge.patch({ pendingConfirmation: null })
    const ok = await planner.reassess(null)
    if (!ok) return done(planner.errorMessage(planner.latestError()), false)
    go('options')
    await tick()
    return done(say(lang, 'reassessDone'))
  }
  return done(say(lang, 'nothingToConfirm'), false)
}

const no: Handler = async (_a, d) => {
  const { bridge, lang } = d()
  bridge.patch({ pendingConfirmation: null })
  return done(say(lang, 'notConfirming'))
}

const checkDelay: Handler = async (a, d, signal) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  const rec = confirmed(planner.state) ?? selectedRecommendation(planner.state)
  const given = a.parameters.train_number as string | null
  const train = given ?? (rec ? firstLeg(rec).train_no : null)
  const station = rec ? lastLeg(rec).to_code : bridge.ctx.alerts.station
  if (!train) {
    bridge.patch({ pendingClarification: 'train_number' })
    return done(say(lang, 'askTrain'), false)
  }
  bridge.patch({ pendingClarification: null })
  bridge.patchAlerts({ station, trainNo: train })
  await openScreen(deps, 'alerts')
  const r: BridgeResult = await bridge.dispatch('alerts', 'delay', { train, station, explain: /\b(why|reason|kyun|kyon)\b|ஏன்|क्यों/i.test(a.text), journeyConfirmed: Boolean(confirmed(planner.state)), language: lang }, signal)
  if (r.code === 'offer_reassess') bridge.patch({ pendingConfirmation: { kind: 'reassess', optionId: '' } })
  return done(r.speech, r.ok)
}

const showDepartures: Handler = async (a, d, signal) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  const name = a.parameters.station as string | null
  let code = bridge.ctx.alerts.station
  if (name) {
    const r = resolveStationCode(planner.reference?.places, name)
    if (!r.code) {
      if (r.ambiguous.length === 0) return done(`I do not have a station called ${name}.`, false)
      bridge.patch({ pendingClarification: 'station' })
      return done(`Which station: ${r.ambiguous.join(', or ')}?`, false)
    }
    bridge.patch({ pendingClarification: null })
    code = r.code
  } else {
    const rec = confirmed(planner.state)
    if (rec) code = firstLeg(rec).from_code
  }
  bridge.patchAlerts({ station: code })
  await openScreen(deps, 'alerts')
  const r = await bridge.dispatch('alerts', 'board', { station: code, language: lang }, signal)
  return done(r.speech, r.ok)
}

const trainStatus: Handler = async (a, d, signal) => {
  const deps = d()
  const { planner, lang, bridge } = deps
  const rec = confirmed(planner.state) ?? selectedRecommendation(planner.state)
  if (!rec) return done(say(lang, 'noJourney'), false)
  const station = firstLeg(rec).from_code
  bridge.patchAlerts({ station, trainNo: firstLeg(rec).train_no })
  await openScreen(deps, 'alerts')
  const r = await bridge.dispatch('alerts', 'status', { train: firstLeg(rec).train_no, station, askedPlatform: /platform/i.test(a.text), language: lang }, signal)
  return done(r.speech, r.ok)
}

const refresh: Handler = async (a, d, signal) => {
  const deps = d()
  if (parseRoute(window.location.hash) === 'alerts') {
    const r = await deps.bridge.dispatch('alerts', 'refresh', { language: deps.lang }, signal)
    return done(r.speech, r.ok)
  }
  return trainStatus(a, d, signal)
}

const NAV_TYPES: Partial<Record<VoiceIntent, string>> = {
  NAVIGATE_TO: 'route', NAV_NEXT: 'next', NAV_PREVIOUS: 'previous', NAV_REPEAT: 'repeat', NAV_RESTART: 'restart', NAV_STOP: 'stop', SET_ACCESSIBILITY: 'accessibility',
}

const navigation: Handler = async (a, d, signal) => {
  const deps = d()
  const { bridge, lang } = deps
  const type = NAV_TYPES[a.intent] as string
  const destination = a.parameters.destination as string | undefined
  if (type === 'route' && destination === 'my_platform') {
    // The platform is not in any data source RailSaathi has, so it is asked for rather than guessed.
    bridge.patch({ pendingClarification: 'platform' })
    return done(say(lang, 'askPlatform'), false)
  }
  if (type === 'route') bridge.patch({ pendingClarification: null })
  if (type === 'next' || type === 'previous' || type === 'repeat' || type === 'stop') {
    if (bridge.ctx.navigation.step === null && type !== 'stop') {
      // not navigating: say so instead of opening the screen to do nothing
      if (parseRoute(window.location.hash) !== 'navigation') return done('Navigation has not started. Tell me where you want to go.', false)
    }
  }
  await openScreen(deps, 'navigation')
  const r = await bridge.dispatch('navigation', type, { ...a.parameters, destination, language: lang }, signal, 25_000)
  return done(r.speech, r.ok)
}

const ticketing: Handler = async (a, d, signal) => {
  const deps = d()
  await openScreen(deps, 'ticketing')
  const r = await deps.bridge.dispatch('ticketing', 'ask', { question: a.text, language: deps.lang }, signal, 45_000)
  return done(r.speech, r.ok)
}

const goalPlan: Handler = async (a, d, signal) => {
  const deps = d()
  const { bridge } = deps
  const answering = bridge.ctx.pendingClarification === 'goal' // this utterance answers the planner's question
  const alternative = /\b(alternative|another|other option|next best|something else)\b/i.test(a.text) && parseRoute(window.location.hash) === 'goal'
  await openScreen(deps, 'goal')
  const r = await bridge.dispatch('goal', 'plan', { prompt: a.text, language: deps.lang, append: answering, alternative }, signal, 45_000)
  bridge.patch({ pendingClarification: r.needs === 'clarification' ? 'goal' : null })
  return done(r.speech, r.ok)
}

const openScreenHandler: Handler = async (a, d) => {
  const deps = d()
  const screen = a.parameters.screen as Route
  const ok = await openScreen(deps, screen)
  const name = screenName(deps.lang, screen)
  return done(say(deps.lang, ok ? 'opening' : 'openFailed', { screen: name }), ok)
}

const goBack: Handler = async (_a, d) => {
  const deps = d()
  deps.back()
  await tick()
  return done(say(deps.lang, 'back'))
}

const newJourney: Handler = async (_a, d) => {
  const deps = d()
  deps.bridge.patch({ pendingConfirmation: null, pendingClarification: null })
  await openScreen(deps, 'plan')
  const ok = await deps.planner.restart()
  return done(ok ? (deps.planner.latest()?.assistant_message || say(deps.lang, 'newJourney')) : deps.planner.errorMessage(deps.planner.latestError()), ok)
}

const tourOpen: Handler = async (_a, d) => {
  const deps = d()
  const stationId = 'chennai_central' // the only traced station; other stations have no tour yet
  window.location.hash = routeHref('tour', { station: stationId }).slice(1)
  await tick()
  const ok = parseRoute(window.location.hash) === 'tour'
  return done(say(deps.lang, ok ? 'tourOpen' : 'tourUnavailable', { station: 'Chennai Central' }), ok)
}

const tourCamera: Handler = async (a, d, signal) => {
  const deps = d()
  if (parseRoute(window.location.hash) !== 'tour') return done(say(deps.lang, 'tourNeeds'), false)
  const r = await deps.bridge.dispatch('tour', 'camera', a.parameters, signal)
  return done(r.speech, r.ok)
}

const tourExit: Handler = async (_a, d) => {
  const deps = d()
  const ok = await openScreen(deps, 'home')
  return done(say(deps.lang, ok ? 'opening' : 'openFailed', { screen: screenName(deps.lang, 'home') }), ok)
}

const unsupported: Handler = async (_a, d) => done(say(d().lang, 'notSupported'), false)

/** The allowlist. An intent that is not a key here cannot execute, whatever produced it. */
export const REGISTRY: Partial<Record<VoiceIntent, Handler>> = {
  OPEN_SCREEN: openScreenHandler, GO_BACK: goBack, NEW_JOURNEY: newJourney, PLAN_JOURNEY: planJourney, SELECT_OPTION: selectOption,
  CONFIRM_JOURNEY: confirmJourney, YES: yes, NO: no, DECLINE: no, GOAL_PLAN: goalPlan, SHOW_DEPARTURES: showDepartures, TRAIN_STATUS: trainStatus,
  REFRESH: refresh, CHECK_DELAY: checkDelay, NAVIGATE_TO: navigation, NAV_NEXT: navigation, NAV_PREVIOUS: navigation, NAV_REPEAT: navigation,
  NAV_RESTART: navigation, NAV_STOP: navigation, SET_ACCESSIBILITY: navigation, TICKETING_QUESTION: ticketing, TOUR_OPEN: tourOpen,
  TOUR_CAMERA: tourCamera, TOUR_EXIT: tourExit,
}

export async function executeAction(a: VoiceAction, d: DepsGetter, signal: AbortSignal): Promise<ExecResult> {
  const handler = REGISTRY[a.intent] ?? unsupported
  d().bridge.patch({ activeIntent: a.intent })
  try {
    const r = await handler(a, d, signal)
    if (r.ok) d().bridge.patch({ lastAction: a.intent })
    return r
  } catch (e) {
    return done(d().planner.errorMessage(e), false)
  }
}

/** Short replies that answer a question the assistant just asked (a platform number, a train number). */
export function followUpAction(text: string, pending: string | null): VoiceAction | null {
  if (pending === 'platform') {
    const n = numberIn(text.toLowerCase())
    if (n !== null) return { intent: 'NAVIGATE_TO', parameters: { destination: `platform ${n}` }, text, source: 'rules' }
  }
  if (pending === 'station') {
    const name = text.replace(/\b(the|station|please|show|departures?|from|at)\b/gi, ' ').replace(/\s+/g, ' ').trim()
    if (name) return { intent: 'SHOW_DEPARTURES', parameters: { station: name }, text, source: 'rules' }
  }
  if (pending === 'train_number') {
    const m = /\b(\d{5})\b/.exec(text.replace(/(\d)\s+(?=\d)/g, '$1')) // "1 2 6 5 8" spoken digit by digit joins up
    if (m) return { intent: 'CHECK_DELAY', parameters: { train_number: m[1], use_confirmed_journey: false }, text, source: 'rules' }
  }
  return null
}
