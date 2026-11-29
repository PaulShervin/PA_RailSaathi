// Voice control of the 3D tour camera. Commands become a new pose that the scene jumps to (the same path the Reset view
// and step buttons use), relative to the camera the passenger actually sees (TourScene keeps `cameraRef` current).
import { useRef, type MutableRefObject } from 'react'
import type { CameraPose } from '../tour/cameraPath'
import type { TourCameraAction } from './intents'
import { useVoiceHandler, type BridgeResult, type VoiceBridge } from './bridge'
import { lookAroundPoses, moveCamera, SPOKEN } from './tourCamera'

export interface TourVoiceInput {
  bridge: VoiceBridge | null
  /** The scene is on screen and its camera is known. */
  ready: boolean
  cameraRef: MutableRefObject<CameraPose | null>
  home: CameraPose | null
  limits: { minDistance: number; maxDistance: number } | null
  setPose: (p: CameraPose) => void
  stopFlying: () => void
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function useTourVoice(input: TourVoiceInput) {
  const live = useRef(input)
  live.current = input
  useVoiceHandler(input.bridge, 'tour', async (type, params, signal): Promise<BridgeResult> => {
    const L = live.current
    if (type !== 'camera') return { ok: false, code: 'unsupported', speech: 'I cannot do that in the tour.' }
    const action = params.action as TourCameraAction
    if (!L.ready || !L.home || !L.limits) return { ok: false, code: 'not_ready', speech: 'The 3D view is not ready, or this device cannot show it.' }
    L.stopFlying()
    const current = L.cameraRef.current ?? L.home
    if (action === 'reset') { L.setPose({ ...L.home }); return { ok: true, speech: SPOKEN.reset } }
    if (action === 'look_around') {
      for (const p of lookAroundPoses(current)) {
        if (signal.aborted) break
        L.setPose(p)
        await sleep(700)
      }
      return { ok: true, speech: SPOKEN.look_around }
    }
    L.setPose(moveCamera(current, action, L.limits))
    return { ok: true, speech: SPOKEN[action] }
  })
}
