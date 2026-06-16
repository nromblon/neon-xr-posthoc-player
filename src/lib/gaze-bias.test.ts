import { describe, expect, it } from 'vitest'

import { solveGazeBias } from './gaze-bias'
import {
  azElToRayScene,
  buildProjector,
  projectSceneRay,
  withGazeBias,
} from './gaze-projection'

const intrinsics = { fx: 610.8, fy: 609.2, cx: 513, cy: 448.3 }
const video = { videoWidth: 1024, videoHeight: 1024, fovHorizontalDeg: 82 }

function projectorFor(rotation: { x: number; y: number; z: number }) {
  return buildProjector(
    {
      sensorCalibration: {
        offset: { rotation, position: { x: 0, y: 0, z: 0.012 } },
      },
    },
    video,
    intrinsics,
  )
}

function observe(
  projector: ReturnType<typeof projectorFor>,
  az: number,
  el: number,
  bias: { pitchDeg: number; yawDeg: number },
) {
  const ray = azElToRayScene(az, el)
  const target = projectSceneRay(withGazeBias(projector, bias), ray)
  return {
    ray,
    target: { x: target.x ?? Number.NaN, y: target.y ?? Number.NaN },
    projector,
  }
}

describe('solveGazeBias', () => {
  const truth = { pitchDeg: 6.5, yawDeg: 1.6 }
  const projector = projectorFor({ x: 8.7, y: 0, z: 0.9 })

  it('recovers the bias from one fixation', () => {
    const solution = solveGazeBias([observe(projector, 4, -3, truth)])
    expect(solution?.bias.pitchDeg).toBeCloseTo(truth.pitchDeg, 5)
    expect(solution?.bias.yawDeg).toBeCloseTo(truth.yawDeg, 5)
    expect(solution?.residualsPx[0]).toBeLessThan(1e-4)
  })

  it('recovers the bias across segments with different mount rotations', () => {
    const other = projectorFor({ x: 19.5, y: -1.7, z: 2.5 })
    const solution = solveGazeBias([
      observe(projector, -10, 5, truth),
      observe(other, 12, -8, truth),
      observe(other, 0, 15, truth),
    ])
    expect(solution?.bias.pitchDeg).toBeCloseTo(truth.pitchDeg, 5)
    expect(solution?.bias.yawDeg).toBeCloseTo(truth.yawDeg, 5)
  })

  it('returns null without observations', () => {
    expect(solveGazeBias([])).toBeNull()
  })
})
