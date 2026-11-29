import { describe, expect, it } from 'vitest'
import type { DelayPrediction, DepartureBoard } from '../api/types'
import { boardSpeech, delaySpeech, statusSpeech } from './alertsSpeech'

const prov = (mode: string) => ({ mode, source: 'x', as_of: '2026-10-20T08:00:00+05:30' }) as never
const pred = (over: Partial<DelayPrediction> = {}): DelayPrediction => ({
  train_number: '12658', station_code: 'MAS', train_class: 'SL', live_input_delay_minutes: 0, historical_mean_delay_minutes: 20, historical_scope: 'pair',
  predicted_delay_minutes: 32.4, on_time_probability: 0.31, on_time_threshold_minutes: 15, risk_level: 'HIGH', model_version: 'v1', mae_minutes: 40,
  baseline_mae_minutes: 45, basis: 'trained_model', provenance: prov('fallback'), insights: ['Night trains on this line run late.'], ...over,
})
const board = (over: Partial<DepartureBoard> = {}): DepartureBoard => ({
  station: { code: 'MAS', name: 'Chennai Central' }, window_start: '', window_end: '', neighbours_checked: [], complete: true, reason: null, provenance: prov('live'),
  departures: [{ train_no: '12658', train_name: 'Bengaluru Mail', scheduled_departure: '2026-10-20T09:00:00+05:30', towards: [], delay_minutes: 12, cancelled: false, status_as_of: null }], ...over,
} as DepartureBoard)

describe('delaySpeech', () => {
  it('states the estimate, the measured MAE and that it is not live', () => {
    const s = delaySpeech(pred())
    expect(s).toContain('about 32 minutes late')
    expect(s).toContain('about 40 minutes on average')
    expect(s).toContain('not live running status')
    expect(s).toContain('Delay risk is high')
    expect(s).not.toMatch(/live (data|observation)s? (is|are) (used|included)/i)
  })
  it('history-only basis says so', () => expect(delaySpeech(pred({ basis: 'history_only', mae_minutes: null }))).toContain('only the historical average'))
  it('no data is reported plainly, not estimated', () => {
    const s = delaySpeech(pred({ predicted_delay_minutes: null, provenance: prov('unavailable') }))
    expect(s).toContain('no delay estimate')
  })
  it('explains with the model insights on request', () => expect(delaySpeech(pred(), { explain: true })).toContain('Night trains on this line run late.'))
})

describe('live board speech', () => {
  it('lists the next departures with delay', () => expect(boardSpeech(board())).toContain('Bengaluru Mail at 09:00, 12 minutes late'))
  it('says cached and stale honestly', () => {
    expect(boardSpeech(board({ provenance: prov('cached') }))).toContain('cached')
    expect(boardSpeech(board({ provenance: prov('stale') }))).toContain('out of date')
  })
  it('unavailable gives the reason and no trains', () => {
    const s = boardSpeech(board({ provenance: prov('unavailable'), departures: [], reason: 'NTES did not answer.' }))
    expect(s).toContain('not available')
    expect(s).toContain('NTES did not answer.')
    expect(s).not.toContain('Bengaluru')
  })
})

describe('status speech', () => {
  it('reports delay and cancellation from the feed, never a platform', () => {
    const s = statusSpeech(board(), '12658', true)
    expect(s).toContain('12 minutes late')
    expect(s).toContain('not reported cancelled')
    expect(s).toContain('platform number is not in the live data')
  })
  it('a train missing from the board is not invented', () => expect(statusSpeech(board(), '99999', false)).toContain('is not on the Chennai Central departure board'))
  it('a cancelled train is reported cancelled', () => {
    const b = board()
    b.departures[0].cancelled = true
    expect(statusSpeech(b, '12658', false)).toContain('reported cancelled')
  })
  it('unknown cancellation stays unknown', () => {
    const b = board()
    b.departures[0].cancelled = null
    expect(statusSpeech(b, '12658', false)).toContain('cancellation status is unknown')
  })
})
