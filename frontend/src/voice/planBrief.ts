// The spoken brief of a recommended plan, and the small helpers the voice controller uses to decide when to say it.
// The brief is spoken whenever fresh recommendations arrive while voice is on (from a spoken request, a typed message
// or a button), even if the passenger has moved to another screen; the passenger can switch it off in the voice dock.
import type { Language, SessionState } from '../api/types'
import { formatDuration, formatTime } from '../utils/format'
import { say } from './strings'

const SELECTABLE = new Set(['presenting_recommendations', 'awaiting_confirmation'])

/** Options can be chosen only while the planner is presenting them (a confirmed plan keeps its list but is closed). */
export function canSelect(state: SessionState | null | undefined): boolean {
  return Boolean(state && SELECTABLE.has(state.status) && (state.recommendations?.recommendations.length ?? 0) > 0)
}

/** Identity of the current recommendation set, or null when there is none to brief. */
export function recommendationsKey(state: SessionState | null | undefined): string | null {
  if (!state || state.status !== 'presenting_recommendations') return null
  const set = state.recommendations
  if (!set || set.recommendations.length === 0) return null
  return `${set.computed_at}|${set.constraints_hash}|${set.recommendations.map((r) => r.option.option_id).join(',')}`
}

/** One short spoken summary of the top recommendation (detail stays on screen). */
export function planBrief(lang: Language, state: SessionState): string | null {
  const top = state.recommendations?.recommendations[0]
  if (!top) return null
  const legs = top.option.legs
  const train = legs.map((l) => `${l.train_no} ${l.train_name}`).join(' then ')
  const fare = top.fare_per_passenger !== null
    ? say(lang, 'fare', { amount: Math.round(top.fare_per_passenger) }) : say(lang, 'fareUnknown')
  return say(lang, 'planBrief', {
    train, from: legs[0]?.from_name ?? '', to: legs[legs.length - 1]?.to_name ?? '',
    time: formatTime(top.option.departure), arrival: formatTime(top.option.arrival),
    duration: formatDuration(top.option.duration_minutes), fare,
  })
}

// ---- The passenger's choice to hear the brief (per browser; default on) -------------------------------------------
const BRIEF_KEY = 'railsaathi.voice.brief.v1'

export function loadBriefPref(): boolean {
  try {
    return window.localStorage.getItem(BRIEF_KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveBriefPref(on: boolean): void {
  try {
    window.localStorage.setItem(BRIEF_KEY, on ? 'on' : 'off')
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
}

/** "search", "find trains", "show me the trains": run the search with what the planner already has. */
export function isSearchCommand(text: string): boolean {
  const t = text.toLowerCase().replace(/[.,!?]/g, ' ').replace(/\s+/g, ' ').trim()
  return /^(please )?(search|search now|search trains?|find trains?|find the trains?|show (me )?(the )?trains?|show results|search for trains?|go ahead and search|start (the )?search|thedu|dhundo|train dhundo)( now| please)?$/.test(t)
}
