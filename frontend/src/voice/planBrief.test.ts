import { afterEach, describe, expect, it } from 'vitest'
import { baseState, rec, withRecs } from '../test/fixtures'
import type { SessionState } from '../api/types'
import { canSelect, isSearchCommand, loadBriefPref, planBrief, recommendationsKey, saveBriefPref } from './planBrief'

const presenting = { ...baseState, ...withRecs } as SessionState

describe('plan brief', () => {
  afterEach(() => { try { window.localStorage.clear() } catch { /* no storage */ } })

  it('options can be chosen only while they are presented', () => {
    expect(canSelect(presenting)).toBe(true)
    expect(canSelect({ ...presenting, status: 'awaiting_confirmation' })).toBe(true)
    expect(canSelect({ ...presenting, status: 'confirmed' })).toBe(false)
    expect(canSelect({ ...presenting, status: 'collecting_details' })).toBe(false)
    expect(canSelect(baseState)).toBe(false)
    expect(canSelect(null)).toBe(false)
  })

  it('a recommendation set has a stable key that changes with new results', () => {
    const key = recommendationsKey(presenting)
    expect(key).toBeTruthy()
    expect(recommendationsKey({ ...presenting })).toBe(key)
    const fresh = { ...presenting, recommendations: { ...presenting.recommendations!, computed_at: '2026-10-10T11:00:00+05:30' } }
    expect(recommendationsKey(fresh)).not.toBe(key)
    expect(recommendationsKey(baseState)).toBeNull()
    expect(recommendationsKey({ ...presenting, status: 'confirmed' })).toBeNull()
  })

  it('the brief names the train, stations, times, duration and fare', () => {
    const text = planBrief('en', presenting) ?? ''
    expect(text).toContain(`${rec.option.legs[0].train_no} ${rec.option.legs[0].train_name}`)
    expect(text).toContain('Coimbatore Junction')
    expect(text).toContain('Chennai Central')
    expect(text).toContain('295 rupees')
    expect(planBrief('ta', presenting)).toContain('D103')
    expect(planBrief('en', baseState)).toBeNull()
  })

  it('the passenger can turn the brief off, and the choice is remembered', () => {
    expect(loadBriefPref()).toBe(true)
    saveBriefPref(false)
    expect(loadBriefPref()).toBe(false)
    saveBriefPref(true)
    expect(loadBriefPref()).toBe(true)
  })

  it('recognises a plain search command only', () => {
    for (const t of ['search', 'Search trains', 'find trains', 'show me the trains', 'search now please', 'train dhundo']) expect(isSearchCommand(t)).toBe(true)
    for (const t of ['search trains from Agra to Jaipur', 'find me a train to Pune', 'hello']) expect(isSearchCommand(t)).toBe(false)
  })
})
