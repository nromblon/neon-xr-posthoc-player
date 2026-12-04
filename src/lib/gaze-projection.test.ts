import { quat } from 'gl-matrix'
import { describe, expect, it } from 'vitest'

import {
  buildProjector,
  projectGazeSample,
  unityEulerToQuat,
} from './gaze-projection'

// MQ3 Left Eye 1:1 preset (src/data/frustum-calibrations).
const intrinsics = {
  fx: 610.7652402190282,
  fy: 609.1785014024488,
  cx: 513.0205671831113,
  cy: 448.3073298903687,
}

// config.json of the 2026-06-11 XR mount sample session.
const config = {
  sensorCalibration: {
    offset: {
      rotation: {
        x: 4.736955642700195,
        y: 0.7065747380256653,
        z: 1.4899568557739258,
      },
      position: { x: 0, y: 0, z: 0.012000000104308128 },
    },
  },
}

const video = { videoWidth: 1024, videoHeight: 1024, fovHorizontalDeg: 82 }

const toRad = (deg: number) => (deg * Math.PI) / 180

describe('unityEulerToQuat', () => {
  it('matches Unity Quaternion.Euler (rotate z, then x, then y)', () => {
    const [x, y, z] = [12, -30, 7]
    const qx = quat.setAxisAngle(quat.create(), [1, 0, 0], toRad(x))
    const qy = quat.setAxisAngle(quat.create(), [0, 1, 0], toRad(y))
    const qz = quat.setAxisAngle(quat.create(), [0, 0, 1], toRad(z))
    const expected = quat.multiply(
      quat.create(),
      quat.multiply(quat.create(), qy, qx),
      qz,
    )
    const actual = unityEulerToQuat(x, y, z)
    for (let i = 0; i < 4; i += 1) {
      expect(actual[i]).toBeCloseTo(expected[i], 6)
    }
  })
})

describe('projectGazeSample', () => {
  // Reference pixels from numpy (tools/auto-calibration/align_helpers.py),
  // which builds the rotation as Ry(y) Rx(x) Rz(z) like Unity. gl-matrix
  // computes in float32, hence the 0.0005 px tolerance.
  it.each([
    [0, 0, 520.4625514481965, 498.1845574872206],
    [10, -5, 629.6112902728986, 549.8125901920403],
    [-12, 8, 391.34324874021735, 415.52004254091236],
    [25, 15, 792.709423875486, 315.6212626283726],
  ])('projects az %d, el %d like the Python reference', (az, el, u, v) => {
    const projected = projectGazeSample(
      buildProjector(config, video, intrinsics),
      az,
      el,
    )
    expect(projected.valid).toBe(true)
    expect(projected.x).toBeCloseTo(u, 3)
    expect(projected.y).toBeCloseTo(v, 3)
  })

  it('applies the gaze bias in the Neon frame, before the mount rotation', () => {
    const projector = buildProjector(config, video, intrinsics, {
      pitchDeg: 7,
      yawDeg: 1.5,
    })
    const straight = projectGazeSample(projector, 0, 0)
    expect(straight.x).toBeCloseTo(534.2441141875886, 3)
    expect(straight.y).toBeCloseTo(424.1093126346946, 3)
    const offAxis = projectGazeSample(projector, 10, -5)
    expect(offAxis.x).toBeCloseTo(642.6473872454143, 3)
    expect(offAxis.y).toBeCloseTo(474.68459148758086, 3)
  })
})
