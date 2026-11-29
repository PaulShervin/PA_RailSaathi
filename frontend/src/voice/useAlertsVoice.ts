// Voice control of the live trains and delay screen (Alerts). It calls the screen's own board and prediction functions,
// so the passenger sees exactly what is spoken, with the same provenance badges and budgets as the buttons.
import { useRef } from 'react'
import type { DelayPrediction, DepartureBoard, Language } from '../api/types'
import { useVoiceHandler, type BridgeResult, type VoiceBridge } from './bridge'
import { boardSpeech, delaySpeech, statusSpeech } from './alertsSpeech'
import { say } from './strings'

export interface AlertsVoiceInput {
  bridge: VoiceBridge | null
  station: string
  setStation: (code: string) => void
  setTrain: (train: string) => void
  /** The screen's delay prediction; resolves to the result or the failure text. */
  predict: (train: string, station: string) => Promise<DelayPrediction | string>
}

/** The Alerts screen keeps its latest board request here so voice can await the one the screen already started. */
export interface BoardAccess {
  current: () => Promise<DepartureBoard | null>
  refresh: () => Promise<DepartureBoard | null>
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const unavailable = (what: string): BridgeResult => ({ ok: false, code: 'unavailable', speech: `I could not load ${what}. Check your connection, or look at the station display.` })

export function useAlertsVoice(input: AlertsVoiceInput, board: BoardAccess) {
  const live = useRef(input)
  live.current = input
  const boards = useRef(board)
  boards.current = board

  useVoiceHandler(input.bridge, 'alerts', async (type, params): Promise<BridgeResult> => {
    const lang = (params.language as Language | undefined) ?? 'en'
    const L = live.current
    const station = typeof params.station === 'string' ? params.station : L.station

    if (type === 'delay') {
      const train = String(params.train)
      if (station !== L.station) { L.setStation(station); await sleep(80) } // the screen clears the old station's result and loads its board
      L.setTrain(train)
      const r = await L.predict(train, station)
      if (typeof r === 'string') return { ok: false, code: 'unavailable', speech: `I could not get a delay estimate. ${r}` }
      let speech = delaySpeech(r, { explain: params.explain === true })
      if (r.risk_level === 'HIGH' && params.journeyConfirmed === true) {
        speech += ` ${say(lang, 'reassessAsk')}`
        return { ok: true, speech, code: 'offer_reassess' }
      }
      return { ok: true, speech }
    }

    if (type === 'board' || type === 'status' || type === 'refresh') {
      let b: DepartureBoard | null
      if (type === 'refresh' || station === L.station) {
        b = await boards.current.refresh()
      } else {
        L.setStation(station)
        await sleep(80) // the screen starts the new station's board itself; wait for that one rather than asking twice
        b = await boards.current.current()
      }
      if (!b) return unavailable('live departures')
      if (type === 'status') return { ok: b.provenance.mode !== 'unavailable', speech: statusSpeech(b, String(params.train), params.askedPlatform === true) }
      return { ok: b.provenance.mode !== 'unavailable', speech: boardSpeech(b) }
    }
    return { ok: false, code: 'unsupported', speech: 'I cannot do that on this screen.' }
  })
}
