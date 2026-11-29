import { describe, expect, it } from 'vitest'
import type { CameraPose } from '../tour/cameraPath'
import { lookAroundPoses, moveCamera } from './tourCamera'

const pose: CameraPose = { position: [100, 40, 0], target: [0, 0, 0] }
const limits = { minDistance: 5, maxDistance: 400 }
const dist = (p: CameraPose) => Math.hypot(p.position[0] - p.target[0], p.position[1] - p.target[1], p.position[2] - p.target[2])

describe('tour camera', () => {
  it('turning keeps the distance and height and moves sideways', () => {
    const left = moveCamera(pose, 'left', limits)
    expect(dist(left)).toBeCloseTo(dist(pose))
    expect(left.position[1]).toBe(40)
    expect(left.position[2]).not.toBeCloseTo(0)
    const right = moveCamera(pose, 'right', limits)
    expect(right.position[2]).toBeCloseTo(-left.position[2])
  })
  it('left then right returns to the start', () => {
    const back = moveCamera(moveCamera(pose, 'left', limits), 'right', limits)
    back.position.forEach((v, i) => expect(v).toBeCloseTo(pose.position[i]))
  })
  it('zoom and forward get closer, back and zoom out get farther', () => {
    expect(dist(moveCamera(pose, 'zoom_in', limits))).toBeLessThan(dist(pose))
    expect(dist(moveCamera(pose, 'forward', limits))).toBeLessThan(dist(pose))
    expect(dist(moveCamera(pose, 'zoom_out', limits))).toBeGreaterThan(dist(pose))
    expect(dist(moveCamera(pose, 'back', limits))).toBeGreaterThan(dist(pose))
  })
  it('never goes past the existing orbit limits', () => {
    let p = pose
    for (let i = 0; i < 30; i++) p = moveCamera(p, 'zoom_in', limits)
    expect(dist(p)).toBeCloseTo(5)
    for (let i = 0; i < 30; i++) p = moveCamera(p, 'zoom_out', limits)
    expect(dist(p)).toBeCloseTo(400)
  })
  it('look around covers a full turn and ends where it started', () => {
    const poses = lookAroundPoses(pose)
    expect(poses).toHaveLength(4)
    poses[3].position.forEach((v, i) => expect(v).toBeCloseTo(pose.position[i]))
  })
})
