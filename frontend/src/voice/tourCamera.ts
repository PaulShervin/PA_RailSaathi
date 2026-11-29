// Camera maths for voice control of the 3D tour: a requested move becomes a new CameraPose that the scene then jumps to,
// the same mechanism the existing "reset view" and route-step buttons use. Pure and unit-tested.
import type { CameraPose } from '../tour/cameraPath'
import type { Vec3 } from '../tour/sceneSpec'
import type { TourCameraAction } from './intents'

export interface CameraLimits { minDistance: number; maxDistance: number }

const TURN = (30 * Math.PI) / 180

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2])

/** Rotates the camera around the vertical axis through the target (the user turns their head left or right). */
function orbit(pose: CameraPose, radians: number): CameraPose {
  const [dx, dy, dz] = sub(pose.position, pose.target)
  const c = Math.cos(radians)
  const s = Math.sin(radians)
  return { target: pose.target, position: add(pose.target, [dx * c - dz * s, dy, dx * s + dz * c]) }
}

/** Moves the camera along its line to the target by `factor` of the current distance (positive: closer). */
function dolly(pose: CameraPose, factor: number, limits: CameraLimits): CameraPose {
  const offset = sub(pose.position, pose.target)
  const dist = len(offset)
  if (dist === 0) return pose
  const next = Math.min(limits.maxDistance, Math.max(limits.minDistance, dist * (1 - factor)))
  const k = next / dist
  return { target: pose.target, position: add(pose.target, [offset[0] * k, offset[1] * k, offset[2] * k]) }
}

/** The pose after one voice camera action. `reset` and `look_around` are handled by the caller. */
export function moveCamera(pose: CameraPose, action: TourCameraAction, limits: CameraLimits): CameraPose {
  switch (action) {
    case 'left': return orbit(pose, TURN) // the view turns left: the camera swings to the right of the target
    case 'right': return orbit(pose, -TURN)
    case 'forward': return dolly(pose, 0.2, limits)
    case 'back': return dolly(pose, -0.25, limits)
    case 'zoom_in': return dolly(pose, 0.3, limits)
    case 'zoom_out': return dolly(pose, -0.4, limits)
    default: return pose
  }
}

/** Four 90 degree turns that together look all the way around. */
export const lookAroundPoses = (pose: CameraPose): CameraPose[] => [1, 2, 3, 4].map((i) => orbit(pose, (Math.PI / 2) * i))

export const SPOKEN: Record<TourCameraAction, string> = {
  left: 'Turning left.', right: 'Turning right.', forward: 'Moving forward.', back: 'Moving back.', zoom_in: 'Zooming in.', zoom_out: 'Zooming out.',
  reset: 'View reset.', look_around: 'Looking around.',
}
