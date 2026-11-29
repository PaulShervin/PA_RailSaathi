// Voice control of the station navigation screen. It drives the screen's own state (the same useStationNav hook the
// buttons use, so the map, the route and the step indicator are the real ones) and answers from the route the backend
// engine returned. Nothing here computes a route or invents a place.
import { useEffect, useRef } from 'react'
import type { ApiClient } from '../api/client'
import type { Language, RoutePreferencesBody, StationSummary } from '../api/types'
import { accessibilityPrefs, type StationNav } from '../navigation/useStationNav'
import { useVoiceHandler, type BridgeResult, type VoiceBridge } from './bridge'
import { resolveTarget } from './navTargets'

export interface NavVoiceInput {
  bridge: VoiceBridge | null
  client: ApiClient
  lang: Language
  nav: StationNav
  stationId: string
  stationName: string | null
  stations: StationSummary[]
  pickStation: (id: string) => void
  showMap: () => void
  applyPrefs: (p: RoutePreferencesBody) => void
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const fail = (speech: string, code: string): BridgeResult => ({ ok: false, speech, code })

async function until(cond: () => boolean, signal: AbortSignal, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end && !signal.aborted) {
    if (cond()) return true
    await sleep(40)
  }
  return cond()
}

const metres = (m: number | null | undefined, estimated: boolean) => (m == null ? '' : `, about ${Math.round(m / 5) * 5} metres${estimated ? ' (estimated from the plan scale)' : ''}`)

export function useNavigationVoice(input: NavVoiceInput) {
  const live = useRef(input)
  live.current = input
  const { bridge, nav, stationId, stationName } = input
  const nodeName = nav.nodeName

  // Publish the screen's state so any later command ("next", "repeat") and the parser see the same truth as the UI,
  // including when the passenger used the buttons.
  const route = nav.route?.status === 'ok' ? nav.route : null
  const instruction = route && nav.navStep !== null ? route.instructions[nav.navStep]?.text ?? null : null
  useEffect(() => {
    bridge?.patchNavigation({
      stationId: stationId || null, stationName, destination: nav.to ? nodeName(nav.to) : null, step: nav.navStep, stepCount: nav.stepCount,
      instruction, avoidStairs: nav.prefs.avoid_stairs, wheelchair: nav.prefs.wheelchair, routingEnabled: Boolean(nav.details?.routing_enabled),
    })
  }, [bridge, stationId, stationName, nav.to, nav.navStep, nav.stepCount, instruction, nav.prefs.avoid_stairs, nav.prefs.wheelchair, nav.details?.routing_enabled, nodeName])

  useVoiceHandler(bridge, 'navigation', async (type, params, signal): Promise<BridgeResult> => {
    const L = () => live.current
    const stepSpeech = (): string => {
      const n = L().nav
      const r = n.route?.status === 'ok' ? n.route : null
      if (!r || n.navStep === null) return ''
      const text = r.instructions[n.navStep]?.text ?? ''
      return `Step ${n.navStep + 1} of ${n.stepCount}: ${text}`
    }

    if (type === 'route' || type === 'accessibility') {
      // A station must be selected and its graph loaded before anything can be routed.
      if (!L().stationId) {
        const pick = L().stations.find((s) => s.station_id === 'chennai_central') ?? L().stations[0]
        if (!pick) await until(() => L().stations.length > 0, signal, 6000)
        const again = L().stations.find((s) => s.station_id === 'chennai_central') ?? L().stations[0]
        if (!again) return fail('Station information is not available right now.', 'unavailable')
        L().pickStation(again.station_id)
      }
      const loaded = await until(() => Boolean(L().nav.details && L().nav.details?.station.station_id === L().stationId) || Boolean(L().nav.detailsError), signal)
      if (!loaded || L().nav.detailsError || !L().nav.details) return fail('I could not load this station.', 'unavailable')
      if (!L().nav.details?.routing_enabled) {
        return fail(`Routing is only traced for Chennai Central. ${L().stationName ?? 'This station'} has a plan but no route calculation yet.`, 'routing_unavailable')
      }
    }

    if (type === 'accessibility') {
      const wheelchair = params.wheelchair === true
      const avoid = params.avoid_stairs === true
      const wasNavigating = L().nav.navStep !== null // read before the change resets it
      L().applyPrefs(accessibilityPrefs(wheelchair, avoid))
      const note = wheelchair ? 'Wheelchair routing is on.' : 'Avoiding stairs.'
      const n = () => L().nav
      if (!n().to) return { ok: true, speech: `${note} I will use it for your next route. Step-free access is not verified on site at any station.` }
      await sleep(80)
      const ready = await until(() => !n().routing && (n().route !== null || n().routeError !== null), signal)
      const r = n().route?.status === 'ok' ? n().route : null
      if (!ready || !r) return fail(`${note} But I could not find a route with that setting. ${n().route?.reason ?? ''}`.trim(), 'no_route')
      if (wasNavigating) {
        n().startNavigation() // a recalculated route starts from its first step again
        await until(() => L().nav.navStep === 0, signal, 2000)
      }
      const verified = r.accessibility_confidence === 'verified'
      return { ok: true, speech: `${note} New route to ${n().nodeName(n().to)}. ${wasNavigating ? stepSpeech() : ''} ${verified ? '' : 'I cannot verify step-free access: this plan is schematic and has not been checked on site.'}`.trim() }
    }

    if (type === 'route') {
      const target = resolveTarget(String(params.destination ?? ''), L().nav.places)
      if (!target.ok) {
        if (target.reason === 'no_platform') {
          const list = target.platforms.length ? ` The traced platforms are ${target.platforms.join(', ')}.` : ''
          return fail(`I do not have ${target.label} on this station plan.${list} Which platform do you want?`, 'unknown_platform')
        }
        return fail(`I cannot find ${target.label} on this station plan.`, 'unknown_place')
      }
      const from = L().nav.from
      const candidates = target.candidates.filter((c) => c.id !== from)
      if (candidates.length === 0) return fail(`You are already at ${target.label} on the plan.`, 'same_place')
      let best = candidates[0]
      if (candidates.length > 1) {
        // "Nearest": ask the routing engine for each candidate and keep the shortest. No guessing from coordinates.
        const scored = await Promise.all(candidates.map(async (c) => {
          try {
            const r = await L().client.stationRoute({ station_id: L().stationId, source: from, destination: c.id, preferences: L().nav.prefs, apply_disruptions: true }, { signal })
            return { c, d: r.status === 'ok' ? r.distance_m ?? r.estimated_distance_m ?? Infinity : Infinity }
          } catch { return { c, d: Infinity } }
        }))
        scored.sort((a, b) => a.d - b.d)
        if (scored[0].d === Infinity) return fail(`I could not find a route to ${target.label}.`, 'no_route')
        best = scored[0].c
      }
      L().nav.setTo(best.id)
      const ready = await until(() => L().nav.to === best.id && !L().nav.routing && (L().nav.route !== null || L().nav.routeError !== null), signal)
      const r = L().nav.route?.status === 'ok' ? L().nav.route : null
      if (!ready || !r) {
        const why = L().nav.route?.reason ?? L().nav.routeError?.message ?? ''
        return fail(`I could not find a route to ${best.name}. ${why}`.trim(), 'no_route')
      }
      L().showMap()
      L().nav.startNavigation()
      await until(() => L().nav.navStep === 0, signal, 2000)
      const closure = r.warnings.length > 0 ? ` Note: ${r.warnings[0]}` : ''
      const accessibility = L().nav.prefs.avoid_stairs || L().nav.prefs.wheelchair
      const caveat = accessibility && r.accessibility_confidence !== 'verified' ? ' I cannot verify step-free access: this plan is schematic.' : ''
      return {
        ok: true,
        speech: `Route to ${best.name} from ${L().nav.nodeName(from)}: ${r.instructions.length} steps${metres(r.distance_m ?? r.estimated_distance_m, r.distance_basis !== 'measured')}. ${stepSpeech()}${closure}${caveat}`,
      }
    }

    // Stepping through an active route.
    const n = L().nav
    if (n.navStep === null || !n.route || n.route.status !== 'ok') {
      if (type === 'stop') return { ok: true, speech: 'Navigation is not running.' }
      return fail('Navigation has not started. Tell me where you want to go.', 'not_navigating')
    }
    if (type === 'next') {
      if (n.navStep >= n.stepCount - 1) return { ok: true, speech: `That was the last step: ${stepSpeech().replace(/^Step \d+ of \d+: /, '')} When you arrive, say stop navigation.` }
      n.nextStep()
      await until(() => L().nav.navStep === n.navStep! + 1, signal, 2000)
      return { ok: true, speech: stepSpeech() }
    }
    if (type === 'previous') {
      if (n.navStep === 0) return { ok: true, speech: `This is the first step. ${stepSpeech()}` }
      n.prevStep()
      await until(() => L().nav.navStep === n.navStep! - 1, signal, 2000)
      return { ok: true, speech: stepSpeech() }
    }
    if (type === 'repeat') return { ok: true, speech: stepSpeech() }
    if (type === 'restart') {
      n.startNavigation()
      await until(() => L().nav.navStep === 0, signal, 2000)
      return { ok: true, speech: `Starting again. ${stepSpeech()}` }
    }
    if (type === 'stop') {
      n.exitNavigation()
      await until(() => L().nav.navStep === null, signal, 2000)
      return { ok: true, speech: 'Navigation stopped.' }
    }
    return fail('I cannot do that on the navigation screen.', 'unsupported')
  })
}
