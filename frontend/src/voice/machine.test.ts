import { describe, expect, it } from 'vitest'
import { INITIAL_MACHINE, isCurrent, step, type VoiceEvent } from './machine'

const run = (...events: VoiceEvent[]) => events.reduce(step, INITIAL_MACHINE)

describe('voice machine', () => {
  it('start opens the mic and is idempotent (rapid double activation)', () => {
    const a = run({ type: 'start' })
    expect(a).toMatchObject({ phase: 'listening', active: true, micOpen: true })
    expect(step(a, { type: 'start' })).toBe(a)
  })
  it('full turn: listen, understand, process, speak, listen again', () => {
    expect(run({ type: 'start' }, { type: 'utterance' })).toMatchObject({ phase: 'understanding', micOpen: true })
    expect(run({ type: 'start' }, { type: 'utterance' }, { type: 'understood' }).phase).toBe('processing')
    const speaking = run({ type: 'start' }, { type: 'utterance' }, { type: 'understood' }, { type: 'speak_start' })
    expect(speaking).toMatchObject({ phase: 'speaking', micOpen: false }) // the mic is closed so the app cannot hear itself
    expect(step(speaking, { type: 'speak_end' })).toMatchObject({ phase: 'listening', micOpen: true })
  })
  it('a newer utterance makes the older request stale', () => {
    const first = run({ type: 'start' }, { type: 'utterance' })
    const second = step(first, { type: 'utterance' })
    expect(isCurrent(second, first.requestId)).toBe(false)
    expect(isCurrent(second, second.requestId)).toBe(true)
  })
  it('end invalidates in-flight work and returns to idle', () => {
    const m = run({ type: 'start' }, { type: 'utterance' })
    const ended = step(m, { type: 'end' })
    expect(ended).toMatchObject({ phase: 'idle', active: false, micOpen: false })
    expect(isCurrent(ended, m.requestId)).toBe(false)
  })
  it('pause mutes commands but keeps the mic open so "resume" can be heard; events while idle are ignored', () => {
    const paused = run({ type: 'start' }, { type: 'pause' })
    expect(paused).toMatchObject({ paused: true, micOpen: true })
    expect(step(paused, { type: 'resume' })).toMatchObject({ paused: false, micOpen: true })
    expect(step(INITIAL_MACHINE, { type: 'utterance' })).toBe(INITIAL_MACHINE)
    expect(step(INITIAL_MACHINE, { type: 'speak_start' })).toBe(INITIAL_MACHINE)
  })
  it('interrupt while speaking goes back to listening and invalidates the request', () => {
    const speaking = run({ type: 'start' }, { type: 'utterance' }, { type: 'understood' }, { type: 'speak_start' })
    const i = step(speaking, { type: 'interrupt' })
    expect(i).toMatchObject({ phase: 'listening', micOpen: true })
    expect(isCurrent(i, speaking.requestId)).toBe(false)
  })
  it('fatal failure stops the session; a non-fatal one keeps listening', () => {
    expect(run({ type: 'start' }, { type: 'fail', fatal: true })).toMatchObject({ phase: 'error', active: false, micOpen: false })
    expect(run({ type: 'start' }, { type: 'utterance' }, { type: 'fail', fatal: false })).toMatchObject({ phase: 'listening', active: true })
  })
})
