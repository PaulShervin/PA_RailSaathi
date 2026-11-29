// The voice session state machine. Pure and synchronous so every transition is unit-tested; the controller owns the
// side effects (recognition, requests, speech) and feeds events in.
export type VoicePhase = 'idle' | 'listening' | 'understanding' | 'processing' | 'speaking' | 'error'

export interface VoiceMachine {
  phase: VoicePhase
  /** The conversation is on (the passenger pressed the mic once); false only in `idle` and after a fatal `error`. */
  active: boolean
  paused: boolean
  /** The newest request. A response carrying an older id is stale and dropped. */
  requestId: number
  /** Recognition may run (active and not speaking). Paused keeps the mic open: only resume, stop and end are acted on. */
  micOpen: boolean
}

export type VoiceEvent =
  | { type: 'start' }
  | { type: 'end' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'utterance' }
  | { type: 'understood' }
  | { type: 'speak_start' }
  | { type: 'speak_end' }
  | { type: 'fail'; fatal: boolean }
  | { type: 'interrupt' }

export const INITIAL_MACHINE: VoiceMachine = { phase: 'idle', active: false, paused: false, requestId: 0, micOpen: false }

const settle = (m: VoiceMachine): VoiceMachine => ({ ...m, micOpen: m.active && m.phase !== 'speaking' && m.phase !== 'error' })

export function step(m: VoiceMachine, e: VoiceEvent): VoiceMachine {
  switch (e.type) {
    case 'start': return m.active ? m : settle({ ...m, phase: 'listening', active: true, paused: false })
    case 'end': return { ...INITIAL_MACHINE, requestId: m.requestId + 1 } // also invalidates anything in flight
    case 'pause': return m.active ? settle({ ...m, paused: true, phase: m.phase === 'speaking' ? m.phase : 'listening' }) : m
    case 'resume': return m.active ? settle({ ...m, paused: false, phase: m.phase === 'speaking' ? m.phase : 'listening' }) : m
    case 'utterance': return m.active ? settle({ ...m, phase: 'understanding', requestId: m.requestId + 1 }) : m
    case 'understood': return m.phase === 'understanding' ? settle({ ...m, phase: 'processing' }) : m
    case 'speak_start': return m.active ? settle({ ...m, phase: 'speaking' }) : m
    case 'speak_end': return m.active && m.phase === 'speaking' ? settle({ ...m, phase: 'listening' }) : m
    case 'interrupt': return m.active ? settle({ ...m, phase: 'listening', requestId: m.requestId + 1 }) : m
    case 'fail': return e.fatal ? { ...m, phase: 'error', active: false, micOpen: false } : m.active ? settle({ ...m, phase: 'listening' }) : m
  }
}

/** A response is current only while it carries the newest request id and the session is still active. */
export const isCurrent = (m: VoiceMachine, id: number) => m.active && m.requestId === id
