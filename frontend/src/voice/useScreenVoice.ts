// Voice control of the ticketing guidance and goal planner screens. Both run the screen's own request function, so the
// answer, the citations and the official links are shown on screen exactly as for a typed question; only the key facts are
// spoken. Replies are built from the real response.
import { useRef } from 'react'
import type { GoalPlanRequest, GoalPlanResponse, TicketingResponse } from '../api/types'
import { formatDay, formatTime } from '../utils/format'
import { useVoiceHandler, type BridgeResult, type VoiceBridge } from './bridge'

/** The first sentences of `text`, at most `max` characters, never cut mid-sentence. */
export function briefly(text: string, max = 320): string {
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?।])\s+/)
  let out = ''
  for (const s of sentences) {
    if ((out + ' ' + s).trim().length > max && out) break
    out = `${out} ${s}`.trim()
  }
  return out.length > max ? `${out.slice(0, max - 1).trim()}…` : out
}

export function ticketingSpeech(res: TicketingResponse): string {
  if (res.status === 'unavailable') return 'The ticketing assistant is not available right now. I have shown the official links on screen.'
  const cited = res.sources.length > 0 ? ` I have shown ${res.sources.length === 1 ? 'the source' : 'the sources'} on screen.` : ''
  const weak = res.evidence_sufficient ? '' : ' I am not fully sure about this, so please check the official site.'
  return `${briefly(res.answer)}${weak}${cited} This is guidance, not official advice, and I cannot book tickets or check PNR.`
}

export function useTicketingVoice(bridge: VoiceBridge | null, run: (q: string) => Promise<TicketingResponse | null>, errorText: (e: unknown) => string) {
  const live = useRef({ run, errorText })
  live.current = { run, errorText }
  useVoiceHandler(bridge, 'ticketing', async (type, params): Promise<BridgeResult> => {
    if (type !== 'ask') return { ok: false, code: 'unsupported', speech: 'I cannot do that on this screen.' }
    const res = await live.current.run(String(params.question ?? ''))
    if (!res) return { ok: false, code: 'unavailable', speech: 'I could not reach the ticketing assistant. Please try again.' }
    return { ok: res.status !== 'unavailable', speech: ticketingSpeech(res) }
  })
}

// ---- Goal planner ----

export function goalSpeech(plan: GoalPlanResponse, alternative: GoalPlanResponse['best_match'] = null): string {
  if (plan.clarification_question) return `I need a little more detail. ${plan.clarification_question}`
  const ev = alternative ?? plan.best_match
  if (!ev) return `${briefly(plan.summary, 240)} I could not find a train that fits.`
  const c = ev.candidate
  const fit = ev.is_feasible
    ? `It arrives ${ev.actual_arrival_buffer_minutes} minutes before your required arrival time.`
    : `It would miss your deadline: ${ev.hard_constraint_violations[0] ?? 'the buffer is not enough'}.`
  const lm = ev.last_mile_duration_minutes === null ? ' The walk from the station to the venue is not included.' : ` The last mile is about ${ev.last_mile_duration_minutes} minutes, estimated.`
  const tradeoff = plan.tradeoff_explanation ? ` ${briefly(plan.tradeoff_explanation, 160)}` : ''
  return `${alternative ? 'Another option' : 'Best match'}: ${c.train_number} ${c.train_name}, departing ${formatTime(c.departure)} on ${formatDay(c.departure)}, arriving ${formatTime(c.arrival)}. ${fit}${lm}${tradeoff}`
}

export function useGoalVoice(bridge: VoiceBridge | null, run: (body: GoalPlanRequest) => Promise<GoalPlanResponse | null>, errorText: (e: unknown) => string) {
  const live = useRef({ run, errorText })
  live.current = { run, errorText }
  const last = useRef<{ prompt: string; plan: GoalPlanResponse | null; shown: number }>({ prompt: '', plan: null, shown: 0 })
  useVoiceHandler(bridge, 'goal', async (type, params): Promise<BridgeResult> => {
    if (type !== 'plan') return { ok: false, code: 'unsupported', speech: 'I cannot do that on this screen.' }
    const state = last.current
    if (params.alternative === true && state.plan) {
      const alts = [...state.plan.feasible_alternatives, ...state.plan.infeasible_options]
      const next = alts[state.shown]
      if (!next) return { ok: false, code: 'no_alternative', speech: 'I have no other option for this plan.' }
      state.shown += 1
      return { ok: true, speech: goalSpeech(state.plan, next) }
    }
    // A reply to a clarification question continues the same request.
    const prompt = params.append === true && state.prompt ? `${state.prompt}. ${String(params.prompt)}` : String(params.prompt ?? '')
    const plan = await live.current.run({ prompt })
    if (!plan) return { ok: false, code: 'unavailable', speech: 'I could not reach the goal planner. Please try again.' }
    last.current = { prompt, plan, shown: 0 }
    const asks = plan.clarification_question !== null
    return { ok: !asks && plan.provenance.mode !== 'unavailable', speech: goalSpeech(plan), ...(asks ? { needs: 'clarification' as const } : {}) }
  })
}
