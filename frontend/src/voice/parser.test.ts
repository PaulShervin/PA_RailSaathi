import { describe, expect, it } from 'vitest'
import { parseCommand, type ParseContext } from './parser'

const base: ParseContext = { screen: 'home', navigationActive: false, hasOptions: false, pendingConfirmation: false, tourActive: false }
const p = (t: string, c: Partial<ParseContext> = {}) => parseCommand(t, { ...base, ...c })
const i = (t: string, c: Partial<ParseContext> = {}) => p(t, c)?.intent ?? null

describe('voice parser: controls', () => {
  it.each([
    ['stop', 'STOP_SPEAKING'], ['Stop talking', 'STOP_SPEAKING'], ['pause', 'PAUSE'], ['repeat that', 'REPEAT'],
    ['speak slower', 'SLOWER'], ['end the conversation', 'END_SESSION'], ['நிறுத்து', 'STOP_SPEAKING'], ['dheere bolo', 'SLOWER'],
  ])('%s -> %s', (text, intent) => expect(i(text)).toBe(intent))

  it('repeat that instruction is a navigation repeat only while navigating', () => {
    expect(i('repeat that instruction', { navigationActive: true })).toBe('NAV_REPEAT')
    expect(i('repeat that instruction')).toBe('REPEAT')
  })
  it('yes and no need a pending confirmation', () => {
    expect(i('yes', { pendingConfirmation: true })).toBe('YES')
    expect(i('no thanks', { pendingConfirmation: true })).toBe('NO')
    expect(i('haan', { pendingConfirmation: true })).toBe('YES')
    expect(i('yes')).toBeNull()
  })
})

describe('voice parser: navigation', () => {
  it('platform commands in five languages', () => {
    for (const t of ['Take me to platform four', 'Platform four ku route sollu', 'platform 4', 'प्लेटफॉर्म चार का रास्ता', 'platform chaar ka route batao', 'நடைமேடை நான்கு வழி']) {
      expect(p(t), t).toMatchObject({ intent: 'NAVIGATE_TO', parameters: { destination: 'platform 4' } })
    }
  })
  it('my platform has no number', () => {
    expect(p('How do I reach my platform?')).toMatchObject({ intent: 'NAVIGATE_TO', parameters: { destination: 'my_platform' } })
  })
  it('facilities', () => {
    expect(p('Where is the nearest restroom?')?.parameters).toEqual({ destination: 'toilet' })
    expect(p('Find the waiting room')?.parameters).toEqual({ destination: 'waiting_room' })
    expect(p('Take me to the exit')?.parameters).toEqual({ destination: 'exit' })
  })
  it('stairs and wheelchair', () => {
    expect(p('Avoid stairs')).toMatchObject({ intent: 'SET_ACCESSIBILITY', parameters: { avoid_stairs: true, wheelchair: false } })
    expect(i('Stairs avoid pannunga')).toBe('SET_ACCESSIBILITY')
    expect(p('I use a wheelchair')?.parameters).toMatchObject({ wheelchair: true })
  })
  it('step commands', () => {
    expect(i('next step', { navigationActive: true })).toBe('NAV_NEXT')
    expect(i('Agla step batao', { navigationActive: true })).toBe('NAV_NEXT')
    expect(i('previous step', { navigationActive: true })).toBe('NAV_PREVIOUS')
    expect(i('restart navigation')).toBe('NAV_RESTART')
    expect(i('stop navigation')).toBe('NAV_STOP')
  })
  it('a bare "next" is not a navigation step outside navigation', () => {
    expect(i('next')).toBeNull()
  })
})

describe('voice parser: delay, live data, screens', () => {
  it.each(['Will my train be late?', 'En train late ah?', 'Meri train kitni late hai?', 'How much delay should I expect?'])('%s', (t) => {
    expect(p(t)).toMatchObject({ intent: 'CHECK_DELAY', parameters: { train_number: null, use_confirmed_journey: true } })
  })
  it('delay with an explicit train number', () => {
    expect(p('delay of train 12658')?.parameters).toEqual({ train_number: '12658', use_confirmed_journey: false })
  })
  it('live information', () => {
    expect(i('Where is my train right now?')).toBe('TRAIN_STATUS')
    expect(i('What is the platform number?')).toBe('TRAIN_STATUS')
    expect(i('Is my train cancelled?')).toBe('TRAIN_STATUS')
    expect(i('Refresh the train status')).toBe('REFRESH')
    expect(p('Show departures from Chennai Central')).toMatchObject({ intent: 'SHOW_DEPARTURES', parameters: { station: 'chennai central' } })
  })
  it('screens', () => {
    expect(p('Open home')?.parameters).toEqual({ screen: 'home' })
    expect(p('Show my journey')?.parameters).toEqual({ screen: 'confirmation' })
    expect(p('Open recommendations')?.parameters).toEqual({ screen: 'options' })
    expect(p('Open station navigation')?.parameters).toEqual({ screen: 'navigation' })
    expect(i('Go back')).toBe('GO_BACK')
    expect(i('Close this screen')).toBe('GO_BACK')
    expect(i('Start a new journey')).toBe('NEW_JOURNEY')
  })
})

describe('voice parser: choosing, goals, ticketing, tour, planning', () => {
  it('select by ordinal or criterion needs options', () => {
    expect(p('Select the second train', { hasOptions: true })).toMatchObject({ intent: 'SELECT_OPTION', parameters: { index: 2 } })
    expect(p('Show me the cheapest suitable train', { hasOptions: true })?.parameters).toEqual({ criterion: 'cheapest' })
    expect(i('select the second train')).toBeNull()
  })
  it('goal planning and ticketing', () => {
    expect(i('I have a meeting in Chennai at 11 AM tomorrow')).toBe('GOAL_PLAN')
    expect(i('How do I cancel my ticket?')).toBe('TICKETING_QUESTION')
    expect(i('What are the railway refund rules?')).toBe('TICKETING_QUESTION')
    expect(i('How does Tatkal booking work?')).toBe('TICKETING_QUESTION')
  })
  it('journey cues are left to the planner', () => {
    expect(i('Find me a train from Coimbatore to Chennai tomorrow')).toBe('PLAN_JOURNEY')
    expect(i('Chennai jaana hai kal morning')).toBe('PLAN_JOURNEY')
    expect(i('Something earlier')).toBe('PLAN_JOURNEY')
  })
  it('tour', () => {
    expect(i('Show me Chennai Central in 3D')).toBe('TOUR_OPEN')
    expect(i('Exit the virtual tour')).toBe('TOUR_EXIT')
    expect(p('Turn left', { screen: 'tour' })?.parameters).toEqual({ action: 'left' })
    expect(p('zoom out', { screen: 'tour' })?.parameters).toEqual({ action: 'zoom_out' })
    expect(i('Turn left')).toBeNull()
  })
  it('noise is not a command', () => {
    expect(i('uh hello there')).toBeNull()
    expect(i('')).toBeNull()
  })
})

describe('voice parser: planning sentences are not option picks', () => {
  const opts = { hasOptions: true }
  it.each([
    'I want a train from Chennai to Bangalore, one passenger',
    'Find the cheapest train from Agra to Jaipur tomorrow',
    'book a ticket to Madurai on 5th December for two people',
    'Bangalore to Chennai one passenger tomorrow morning',
    'I want to go to Lucknow on 12 Dec',
  ])('%s -> planner', (text) => {
    const r = p(text, opts)
    expect(r?.intent ?? 'PLAN_JOURNEY').not.toBe('SELECT_OPTION')
  })
  it('still picks options from short choices', () => {
    expect(p('the second one', opts)).toMatchObject({ intent: 'SELECT_OPTION', parameters: { index: 2 } })
    expect(p('option 3', opts)).toMatchObject({ intent: 'SELECT_OPTION', parameters: { index: 3 } })
    expect(p('take the first', opts)).toMatchObject({ intent: 'SELECT_OPTION', parameters: { index: 1 } })
    expect(p('the cheapest', opts)?.parameters).toEqual({ criterion: 'cheapest' })
  })
  it('a route sentence is planning, not a departure board', () => {
    expect(i('show me trains from Agra to Jaipur')).toBe('PLAN_JOURNEY')
    expect(i('trains from Varanasi to Delhi tomorrow')).toBe('PLAN_JOURNEY')
    expect(p('show departures from Chennai Central')?.intent).toBe('SHOW_DEPARTURES')
  })
})
