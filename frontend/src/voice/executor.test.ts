import { describe, expect, it } from 'vitest'
import type { Place } from '../api/types'
import { followUpAction, resolveStationCode } from './executor'

const place = (id: string, label: string, kind: 'city' | 'station', codes: string[]): Place => ({ id, label, kind, station_codes: codes })
const PLACES = [
  place('chennai', 'Chennai', 'city', ['MAS', 'MS']), place('MAS', 'Chennai Central (MAS)', 'station', ['MAS']), place('MS', 'Chennai Egmore (MS)', 'station', ['MS']),
  place('coimbatore', 'Coimbatore', 'city', ['CBE']), place('CBE', 'Coimbatore Junction (CBE)', 'station', ['CBE']),
]

describe('resolveStationCode', () => {
  it('a full station name resolves to that station only', () => {
    expect(resolveStationCode(PLACES, 'Chennai Central')).toEqual({ code: 'MAS', ambiguous: [] })
    expect(resolveStationCode(PLACES, 'chennai egmore station')).toEqual({ code: 'MS', ambiguous: [] })
  })
  it('a city with one station resolves; a city with several asks', () => {
    expect(resolveStationCode(PLACES, 'Coimbatore')).toEqual({ code: 'CBE', ambiguous: [] })
    const r = resolveStationCode(PLACES, 'Chennai')
    expect(r.code).toBeNull()
    expect(r.ambiguous).toEqual(['Chennai Central', 'Chennai Egmore'])
  })
  it('an unknown name is neither guessed nor ambiguous', () => {
    expect(resolveStationCode(PLACES, 'Atlantis')).toEqual({ code: null, ambiguous: [] })
  })
})

describe('followUpAction', () => {
  it('a bare number answers a platform question', () => {
    expect(followUpAction('nine', 'platform')).toMatchObject({ intent: 'NAVIGATE_TO', parameters: { destination: 'platform 9' } })
    expect(followUpAction('platform 10', 'platform')?.parameters).toEqual({ destination: 'platform 10' })
  })
  it('a train number answers a train question', () => {
    expect(followUpAction('it is 12658', 'train_number')?.parameters).toMatchObject({ train_number: '12658' })
  })
  it('a station name answers a station question', () => {
    expect(followUpAction('Chennai Central please', 'station')?.parameters).toEqual({ station: 'Chennai Central' })
  })
  it('nothing pending, nothing inferred', () => expect(followUpAction('nine', null)).toBeNull())
})
