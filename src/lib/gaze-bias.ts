/**
 * Per-wearer gaze bias from known fixations.
 *
 * Even with the right mount rotation, Neon's gaze misses a fixated point by a
 * few degrees per wearer. One fixation on a known point fixes that: the user
 * pauses where the participant looks at a known target and clicks the target.
 * The bias is the pitch and yaw rotation of the gaze ray (Neon scene camera
 * frame) that best moves the projected gaze onto the clicked points.
 */

import type { vec3 } from 'gl-matrix'
import type { GazeBias, Projector } from '@/lib/gaze-projection'
import { projectSceneRay, withGazeBias } from '@/lib/gaze-projection'

/** A clicked target: video time and video pixel position. */
export interface GazeBiasPoint {
  videoTimeMs: number
  x: number
  y: number
}

export interface GazeBiasObservation {
  /** Gaze ray in the Neon scene camera frame. */
  ray: vec3
  /** Where the projected gaze should land, in video pixels. */
  target: { x: number; y: number }
  /** Projector at the observation time, without bias. */
  projector: Projector
}

export interface GazeBiasSolution {
  bias: GazeBias
  /** Remaining distance per observation, in video pixels. */
  residualsPx: Array<number>
}

function residualVector(
  observations: ReadonlyArray<GazeBiasObservation>,
  bias: GazeBias,
): Array<number> | null {
  const out: Array<number> = []
  for (const o of observations) {
    const p = projectSceneRay(withGazeBias(o.projector, bias), o.ray)
    if (!p.valid || p.x === null || p.y === null) {
      return null
    }
    out.push(p.x - o.target.x, p.y - o.target.y)
  }
  return out
}

/**
 * Least-squares pitch and yaw bias (Gauss-Newton). One observation fits
 * exactly; more observations give the best compromise. Returns null if a ray
 * cannot be projected.
 */
export function solveGazeBias(
  observations: ReadonlyArray<GazeBiasObservation>,
): GazeBiasSolution | null {
  if (observations.length === 0) {
    return null
  }
  const h = 1e-3
  let bias: GazeBias = { pitchDeg: 0, yawDeg: 0 }
  for (let iteration = 0; iteration < 25; iteration += 1) {
    const r0 = residualVector(observations, bias)
    const rp = residualVector(observations, {
      pitchDeg: bias.pitchDeg + h,
      yawDeg: bias.yawDeg,
    })
    const ry = residualVector(observations, {
      pitchDeg: bias.pitchDeg,
      yawDeg: bias.yawDeg + h,
    })
    if (!r0 || !rp || !ry) {
      return null
    }
    let a11 = 0
    let a12 = 0
    let a22 = 0
    let b1 = 0
    let b2 = 0
    for (let k = 0; k < r0.length; k += 1) {
      const j1 = (rp[k] - r0[k]) / h
      const j2 = (ry[k] - r0[k]) / h
      a11 += j1 * j1
      a12 += j1 * j2
      a22 += j2 * j2
      b1 += j1 * r0[k]
      b2 += j2 * r0[k]
    }
    const det = a11 * a22 - a12 * a12
    if (Math.abs(det) < 1e-12) {
      return null
    }
    const stepPitch = -(a22 * b1 - a12 * b2) / det
    const stepYaw = -(a11 * b2 - a12 * b1) / det
    bias = {
      pitchDeg: bias.pitchDeg + stepPitch,
      yawDeg: bias.yawDeg + stepYaw,
    }
    if (Math.abs(stepPitch) + Math.abs(stepYaw) < 1e-7) {
      break
    }
  }
  const r = residualVector(observations, bias)
  if (!r) {
    return null
  }
  return {
    bias,
    residualsPx: observations.map((_, k) => Math.hypot(r[2 * k], r[2 * k + 1])),
  }
}
