// Resolves a spoken destination ("platform 9", "toilet", "exit") to node ids of the traced station graph.
// Pure: it only reads the station's own nodes, so it can never name a place the plan does not contain.
import type { StationNode } from '../api/types'

export type TargetResult =
  | { ok: true; candidates: StationNode[]; label: string }
  | { ok: false; reason: 'no_platform' | 'no_facility'; platforms: string[]; label: string }

const FACILITY_LABEL: Record<string, string> = {
  toilet: 'a toilet', waiting_room: 'a waiting area', exit: 'an exit', ticket_counter: 'the ticket counter', information_desk: 'the information desk', shop: 'a food stall or shop',
}

const platformNumber = (name: string) => /platform\s*(\d+)/i.exec(name)?.[1] ?? null

export function resolveTarget(destination: string, places: StationNode[]): TargetResult {
  const plat = /^platform\s+(\d+)$/i.exec(destination.trim())
  if (plat) {
    const platforms = places.filter((n) => n.type === 'platform')
    const hit = platforms.filter((n) => platformNumber(n.name) === plat[1])
    const available = platforms.map((n) => platformNumber(n.name)).filter((n): n is string => n !== null).sort((a, b) => Number(a) - Number(b))
    return hit.length > 0 ? { ok: true, candidates: hit, label: `platform ${plat[1]}` } : { ok: false, reason: 'no_platform', platforms: available, label: `platform ${plat[1]}` }
  }
  const byType = (t: string) => places.filter((n) => n.type === t)
  let candidates: StationNode[] = []
  switch (destination) {
    case 'toilet': candidates = byType('toilet'); break
    case 'exit': candidates = byType('entrance'); break
    case 'ticket_counter': candidates = byType('ticket_counter'); break
    case 'information_desk': candidates = byType('information_desk'); break
    case 'shop': candidates = byType('shop'); break
    case 'waiting_room': candidates = places.filter((n) => /waiting|lounge/i.test(n.name)); break
    default: break
  }
  const label = FACILITY_LABEL[destination] ?? destination
  return candidates.length > 0 ? { ok: true, candidates, label } : { ok: false, reason: 'no_facility', platforms: [], label }
}
