import { describe, expect, it } from 'vitest'
import type { StationNode } from '../api/types'
import { resolveTarget } from './navTargets'

const node = (id: string, type: string, name: string): StationNode => ({ id, type, name, position: { x: 0, y: 0 }, step_free: 'unknown' } as unknown as StationNode)
const PLACES = [
  node('platform_9', 'platform', 'Platform 9'), node('platform_10', 'platform', 'Platform 10'), node('platform_7', 'platform', 'Platform 7'),
  node('t1', 'toilet', 'Toilet (west)'), node('t2', 'toilet', 'Toilet (east)'),
  node('e1', 'entrance', 'Main Entrance'), node('e2', 'entrance', 'Parking Entrance'),
  node('c', 'concourse', 'Main Concourse (Waiting Area)'), node('l', 'other_facility', 'Reserved Lounge (AC Waiting Area)'),
  node('i', 'information_desk', 'Information Desk'),
]

describe('resolveTarget', () => {
  it('finds a traced platform by number, exactly (9 is not 10)', () => {
    const r = resolveTarget('platform 9', PLACES)
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.candidates.map((n) => n.id)).toEqual(['platform_9'])
  })
  it('never invents a platform the plan does not trace, and says which exist', () => {
    const r = resolveTarget('platform 4', PLACES)
    expect(r).toMatchObject({ ok: false, reason: 'no_platform', platforms: ['7', '9', '10'] })
  })
  it('facilities map to every matching node so the nearest can be chosen', () => {
    expect(resolveTarget('toilet', PLACES).ok && (resolveTarget('toilet', PLACES) as { candidates: StationNode[] }).candidates).toHaveLength(2)
    const wait = resolveTarget('waiting_room', PLACES)
    expect(wait.ok && wait.candidates.map((n) => n.id)).toEqual(['c', 'l'])
    const out = resolveTarget('exit', PLACES)
    expect(out.ok && out.candidates.map((n) => n.id)).toEqual(['e1', 'e2'])
  })
  it('a facility the plan lacks is reported, not guessed', () => {
    expect(resolveTarget('shop', PLACES)).toMatchObject({ ok: false, reason: 'no_facility' })
    expect(resolveTarget('helipad', PLACES)).toMatchObject({ ok: false })
  })
})
