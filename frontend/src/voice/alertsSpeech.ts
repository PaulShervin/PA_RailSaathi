// Spoken summaries of the delay estimate and the live departure board. Pure functions of the real API results.
// Rules: say the model's measured error; never say the delay is live or that live observations feed the model; say when
// data is cached, stale or unavailable; never state a platform (no data source has it).
import type { DelayPrediction, DepartureBoard } from '../api/types'
import { formatTime } from '../utils/format'

const approx = (n: number) => Math.round(n)

export function delaySpeech(p: DelayPrediction, opts: { explain?: boolean } = {}): string {
  if (p.provenance.mode === 'unavailable' || p.predicted_delay_minutes === null) {
    return `I have no delay estimate for train ${p.train_number} at ${p.station_code}. There is no history for that train and station. Check live status on NTES or at the station.`
  }
  const parts: string[] = []
  const mins = approx(p.predicted_delay_minutes)
  parts.push(mins <= 0 ? `Train ${p.train_number}: the model expects it on time at ${p.station_code}.` : `Train ${p.train_number}: the model estimates about ${mins} minutes late at ${p.station_code}.`)
  if (p.mae_minutes !== null) parts.push(`This estimate is rough: on past trains it was off by about ${approx(p.mae_minutes)} minutes on average.`)
  if (p.risk_level) parts.push(`Delay risk is ${p.risk_level.toLowerCase()}.`)
  if (p.on_time_probability !== null) parts.push(`Chance of arriving within ${p.on_time_threshold_minutes} minutes of time: ${Math.round(p.on_time_probability * 100)} percent.`)
  parts.push(p.basis === 'trained_model' ? 'It is a statistical estimate from past records, not live running status.' : 'It uses only the historical average, not live running status.')
  if (opts.explain && p.insights.length > 0) parts.push(`Why: ${p.insights.slice(0, 3).join(' ')}`)
  return parts.join(' ')
}

const freshness = (b: DepartureBoard): string => (b.provenance.mode === 'cached' ? ' This is cached data.' : b.provenance.mode === 'stale' ? ' This data is out of date.' : '')

export function boardSpeech(b: DepartureBoard): string {
  if (b.provenance.mode === 'unavailable') return `Live departures for ${b.station.name} are not available right now. ${b.reason ?? ''} Check the station display.`.trim()
  if (b.departures.length === 0) return `No departures listed for ${b.station.name} in the next window.${freshness(b)}`
  const next = b.departures.slice(0, 3).map((d) => `${d.train_name} at ${formatTime(d.scheduled_departure)}${d.cancelled ? ', cancelled' : d.delay_minutes ? `, ${d.delay_minutes} minutes late` : ''}`)
  const more = b.departures.length > 3 ? ` and ${b.departures.length - 3} more on screen` : ''
  const partial = b.complete ? '' : ' Some trains may be missing.'
  return `${b.departures.length} departures from ${b.station.name}. Next: ${next.join('; ')}${more}.${partial}${freshness(b)}`
}

export function statusSpeech(b: DepartureBoard, train: string, askedPlatform: boolean): string {
  if (b.provenance.mode === 'unavailable') return `I cannot get live status for train ${train} right now. ${b.reason ?? ''} Check NTES or the station display.`.trim()
  const d = b.departures.find((x) => x.train_no === train)
  const platform = askedPlatform ? ' The platform number is not in the live data I have. Please check the station display.' : ''
  if (!d) return `Train ${train} is not on the ${b.station.name} departure board for the next window.${platform}${freshness(b)}`
  const cancelled = d.cancelled === true ? 'It is reported cancelled.' : d.cancelled === false ? 'It is not reported cancelled.' : 'Its cancellation status is unknown.'
  const delay = d.delay_minutes === null ? 'Its running status is not known.' : d.delay_minutes > 0 ? `It is running ${d.delay_minutes} minutes late.` : 'It is running on time.'
  return `${d.train_name} departs ${b.station.name} at ${formatTime(d.scheduled_departure)}. ${delay} ${cancelled}${platform}${freshness(b)}`
}
