// The voice bridge: a typed command channel from the voice executor to screens that own their own state (navigation,
// alerts, goal planner, ticketing, tour), plus a small shared context the screens publish and the executor reads.
// A screen registers one handler while mounted. A command for a screen that is not mounted yet (the executor has just
// switched route) waits in a queue and runs when the screen registers, so voice and manual use run the same handlers.
import { useEffect, useRef } from 'react'

export type BridgeScreen = 'navigation' | 'alerts' | 'goal' | 'ticketing' | 'tour'

export interface BridgeResult {
  ok: boolean
  /** What to say. Always derived from the screen's real result, never from the command. */
  speech: string
  /** A machine-readable reason when ok is false (for example `ambiguous`, `unavailable`, `no_route`). */
  code?: string
  /** Set when the passenger must answer (clarification) before the action can complete. */
  needs?: 'clarification'
}

export type BridgeHandler = (type: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<BridgeResult>

/** What screens publish so any later command can use it (the "one conversation" state). */
export interface SharedVoiceContext {
  navigation: {
    stationId: string | null
    stationName: string | null
    destination: string | null
    step: number | null
    stepCount: number
    instruction: string | null
    avoidStairs: boolean
    wheelchair: boolean
    routingEnabled: boolean
  }
  alerts: { station: string; trainNo: string | null }
  lastSpoken: string
  lastAction: string | null
  pendingConfirmation: { kind: 'confirm_journey' | 'reassess'; optionId: string } | null
  pendingClarification: string | null
  activeIntent: string | null
}

export const EMPTY_CONTEXT: SharedVoiceContext = {
  navigation: { stationId: null, stationName: null, destination: null, step: null, stepCount: 0, instruction: null, avoidStairs: false, wheelchair: false, routingEnabled: false },
  alerts: { station: 'MAS', trainNo: null },
  lastSpoken: '', lastAction: null, pendingConfirmation: null, pendingClarification: null, activeIntent: null,
}

interface Queued { type: string; params: Record<string, unknown>; resolve: (r: BridgeResult) => void; signal: AbortSignal }

export class VoiceBridge {
  private handlers = new Map<BridgeScreen, BridgeHandler>()
  private queue = new Map<BridgeScreen, Queued[]>()
  ctx: SharedVoiceContext = EMPTY_CONTEXT
  private listeners = new Set<() => void>()

  register(screen: BridgeScreen, handler: BridgeHandler): () => void {
    this.handlers.set(screen, handler)
    const waiting = this.queue.get(screen) ?? []
    this.queue.delete(screen)
    for (const q of waiting) void this.run(handler, q)
    return () => { if (this.handlers.get(screen) === handler) this.handlers.delete(screen) }
  }

  /** Runs a command on a screen, waiting up to `timeoutMs` for the screen to mount and finish. Never rejects. */
  dispatch(screen: BridgeScreen, type: string, params: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs = 20_000): Promise<BridgeResult> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    signal?.addEventListener('abort', () => ctl.abort(), { once: true })
    return new Promise<BridgeResult>((resolve) => {
      const done = (r: BridgeResult) => { clearTimeout(timer); resolve(r) }
      ctl.signal.addEventListener('abort', () => done({ ok: false, speech: '', code: signal?.aborted ? 'cancelled' : 'timeout' }), { once: true })
      const q: Queued = { type, params, resolve: done, signal: ctl.signal }
      const handler = this.handlers.get(screen)
      if (handler) void this.run(handler, q)
      else this.queue.set(screen, [...(this.queue.get(screen) ?? []), q])
    })
  }

  private async run(handler: BridgeHandler, q: Queued) {
    if (q.signal.aborted) return
    try {
      q.resolve(await handler(q.type, q.params, q.signal))
    } catch {
      q.resolve({ ok: false, speech: '', code: 'handler_error' })
    }
  }

  /** Immutable update of the shared context; subscribers (the dock) are notified. */
  patch(next: Partial<SharedVoiceContext>) {
    this.ctx = { ...this.ctx, ...next }
    this.listeners.forEach((l) => l())
  }
  patchNavigation(next: Partial<SharedVoiceContext['navigation']>) {
    this.patch({ navigation: { ...this.ctx.navigation, ...next } })
  }
  patchAlerts(next: Partial<SharedVoiceContext['alerts']>) {
    this.patch({ alerts: { ...this.ctx.alerts, ...next } })
  }
  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l) } }
}

/** Screens call this to receive voice commands while mounted. Without a bridge (isolated tests) it does nothing. */
export function useVoiceHandler(bridge: VoiceBridge | null, screen: BridgeScreen, handler: BridgeHandler) {
  const ref = useRef(handler)
  ref.current = handler
  useEffect(() => {
    if (!bridge) return undefined
    return bridge.register(screen, (type, params, signal) => ref.current(type, params, signal))
  }, [bridge, screen])
}
