// The allowlisted voice actions. Both the deterministic parser and the backend LLM classifier produce a VoiceAction;
// nothing else can reach the executor, and parameters are validated here, never trusted from the model.
import { ROUTES } from '../mobile/router'

export const INTENTS = [
  'UNKNOWN', 'OPEN_SCREEN', 'GO_BACK', 'NEW_JOURNEY', 'PLAN_JOURNEY', 'SELECT_OPTION', 'CONFIRM_JOURNEY', 'DECLINE',
  'YES', 'NO', 'GOAL_PLAN', 'SHOW_DEPARTURES', 'TRAIN_STATUS', 'REFRESH', 'CHECK_DELAY', 'NAVIGATE_TO', 'NAV_NEXT',
  'NAV_PREVIOUS', 'NAV_REPEAT', 'NAV_RESTART', 'NAV_STOP', 'SET_ACCESSIBILITY', 'TICKETING_QUESTION', 'TOUR_OPEN',
  'TOUR_CAMERA', 'TOUR_EXIT', 'STOP_SPEAKING', 'PAUSE', 'RESUME', 'REPEAT', 'SLOWER', 'FASTER', 'END_SESSION',
] as const
export type VoiceIntent = (typeof INTENTS)[number]

export const TOUR_CAMERA_ACTIONS = ['left', 'right', 'forward', 'back', 'zoom_in', 'zoom_out', 'reset', 'look_around'] as const
export type TourCameraAction = (typeof TOUR_CAMERA_ACTIONS)[number]
export const CRITERIA = ['cheapest', 'fastest', 'earliest', 'latest'] as const
export type Criterion = (typeof CRITERIA)[number]

export interface VoiceAction {
  intent: VoiceIntent
  parameters: Record<string, unknown>
  /** What the passenger said (kept for the planner, goal planner and ticketing agent, which take free text). */
  text: string
  source: 'rules' | 'llm'
}

const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null)

/** Per-intent parameter validators. A validator returns the cleaned parameters, or null when they are invalid. */
const PARAMS: Partial<Record<VoiceIntent, (p: Record<string, unknown>) => Record<string, unknown> | null>> = {
  OPEN_SCREEN: (p) => ((ROUTES as readonly string[]).includes(p.screen as string) ? { screen: p.screen } : null),
  SELECT_OPTION: (p) => {
    if (typeof p.index === 'number' && Number.isInteger(p.index) && p.index >= 1 && p.index <= 20) return { index: p.index }
    if ((CRITERIA as readonly string[]).includes(p.criterion as string)) return { criterion: p.criterion }
    return null
  },
  SHOW_DEPARTURES: (p) => ({ station: p.station == null ? null : str(p.station, 60) }),
  CHECK_DELAY: (p) => {
    const t = p.train_number == null ? null : String(p.train_number).trim()
    if (t !== null && !/^\d{4,5}$/.test(t)) return null
    return { train_number: t, use_confirmed_journey: t === null }
  },
  NAVIGATE_TO: (p) => {
    const d = str(p.destination, 60)
    return d ? { destination: d } : null
  },
  SET_ACCESSIBILITY: (p) => ({ avoid_stairs: p.avoid_stairs === true, wheelchair: p.wheelchair === true }),
  TOUR_CAMERA: (p) => ((TOUR_CAMERA_ACTIONS as readonly string[]).includes(p.action as string) ? { action: p.action } : null),
}

/** Validates an untrusted `{intent, parameters}` (for example from the LLM classifier). Anything invalid is rejected. */
export function validateAction(raw: unknown, text: string, source: VoiceAction['source']): VoiceAction | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { intent, parameters } = raw as { intent?: unknown; parameters?: unknown }
  if (typeof intent !== 'string' || !(INTENTS as readonly string[]).includes(intent) || intent === 'UNKNOWN') return null
  const params = typeof parameters === 'object' && parameters !== null ? (parameters as Record<string, unknown>) : {}
  const check = PARAMS[intent as VoiceIntent]
  const clean = check ? check(params) : {}
  return clean ? { intent: intent as VoiceIntent, parameters: clean, text, source } : null
}

export const action = (intent: VoiceIntent, text: string, parameters: Record<string, unknown> = {}): VoiceAction =>
  ({ intent, parameters, text, source: 'rules' })
