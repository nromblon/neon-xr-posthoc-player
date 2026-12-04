/**
 * Checks the player's own projection code on real data.
 *
 * Loads an auto-calibration.json, projects gaze with the player's modules
 * (src/lib), and scores it against calibration-target runs found in the video
 * (find_targets.py). Prints the median error with the IMU geometry alone and
 * with a one-target gaze bias (each run in turn is the target; the others are
 * scored), for all runs and for the runs that agree with one common bias
 * within 2.5 deg (the set the README tables use).
 *
 * Run from the repository root:
 *   npx tsx tools/auto-calibration/check_player.ts AUTO.json NEON_DIR CONFIG.json RUNS.json NAME FX FY CX CY
 *
 * RUNS.json maps NAME to [{ ta, tb, u, v }]: run start and end (video s) and
 * the target pixel.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  gazeTimeScale,
  parseAutoCalibration,
  segmentIndexAt,
} from '../../src/lib/auto-calibration'
import { solveGazeBias } from '../../src/lib/gaze-bias'
import {
  azElToRayScene,
  buildProjector,
  projectSceneRay,
  withGazeBias,
} from '../../src/lib/gaze-projection'
import { medianGazeAround } from '../../src/lib/gaze-sampling'
import type { vec3 } from 'gl-matrix'
import type { NeonXRConfig, Projector } from '../../src/lib/gaze-projection'

interface Run {
  ta: number
  tb: number
  u: number
  v: number
}

interface Observation {
  ray: vec3
  biasRay: vec3
  target: { x: number; y: number }
  projector: Projector
}

const [autoPath, neonDir, configPath, runsPath, name, fx, fy, cx, cy] =
  process.argv.slice(2)
const K = { fx: Number(fx), fy: Number(fy), cx: Number(cx), cy: Number(cy) }
const auto = parseAutoCalibration(readFileSync(autoPath, 'utf8'))
const config = JSON.parse(readFileSync(configPath, 'utf8')) as NeonXRConfig
const runs = (
  JSON.parse(readFileSync(runsPath, 'utf8')) as Record<string, Array<Run>>
)[name]

// gaze.csv, parsed and filtered like Videoplayer.tsx does.
const lines = readFileSync(join(neonDir, 'gaze.csv'), 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
const headers = lines[0].split(',').map((h) => h.trim().toLowerCase())
const [iTs, iAz, iEl, iFix] = [
  'timestamp [ns]',
  'azimuth [deg]',
  'elevation [deg]',
  'fixation id',
].map((h) => headers.indexOf(h))
const gaze = lines
  .slice(1)
  .map((line) => {
    const c = line.split(',')
    return {
      timestampNs: Number(c[iTs]),
      azimuthDeg: Number(c[iAz]),
      elevationDeg: Number(c[iEl]),
      fixationId: c[iFix] ? Number(c[iFix]) : null,
    }
  })
  .filter(
    (g) =>
      Number.isFinite(g.timestampNs) &&
      Number.isFinite(g.azimuthDeg) &&
      Number.isFinite(g.elevationDeg),
  )
  .sort((a, b) => a.timestampNs - b.timestampNs)

// The player's time model: gaze start offset, then clock drift.
const gazeStart = gaze[0].timestampNs
const scale = gazeTimeScale(auto.driftPpm)
const toNs = (t: number) =>
  gazeStart + (t - auto.gazeStartTimeMs / 1000) * scale * 1e9

const video = { videoWidth: 1024, videoHeight: 1024, fovHorizontalDeg: 82 }
const projectors = auto.segments.map((segment) => ({
  startSeconds: segment.startSeconds,
  projector: buildProjector(
    {
      ...config,
      sensorCalibration: {
        ...config.sensorCalibration,
        offset: {
          ...config.sensorCalibration.offset,
          rotation: segment.rotationDeg,
        },
      },
    },
    video,
    K,
  ),
}))

const median = (values: Array<number>) => {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const quantile = (values: Array<number>, q: number) => {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]
}

const observations: Array<Observation> = []
for (const run of runs) {
  // Fixation samples from 0.4 s after target onset, as eval_targets.py.
  const lo = toNs(run.ta + 0.4)
  const hi = toNs(run.tb)
  const sel = gaze.filter(
    (g) => g.timestampNs >= lo && g.timestampNs <= hi && g.fixationId !== null,
  )
  if (sel.length < 40) continue
  const tMid = (run.ta + 0.4 + run.tb) / 2
  // What the player's bias tool uses for a click at tMid.
  const atClick = medianGazeAround(gaze, toNs(tMid))
  const ray = azElToRayScene(
    median(sel.map((g) => g.azimuthDeg)),
    median(sel.map((g) => g.elevationDeg)),
  )
  observations.push({
    ray,
    biasRay: atClick
      ? azElToRayScene(atClick.azimuthDeg, atClick.elevationDeg)
      : ray,
    target: { x: run.u, y: run.v },
    projector: projectors[segmentIndexAt(projectors, tMid)].projector,
  })
}

const errorDeg = (projector: Projector, o: Observation) => {
  const p = projectSceneRay(projector, o.ray)
  if (p.x === null || p.y === null) return Number.NaN
  return (
    (Math.hypot((p.x - o.target.x) / K.fx, (p.y - o.target.y) / K.fy) * 180) /
    Math.PI
  )
}

/** Leave-one-out: solve the bias from one run, score the other runs. */
const oneTarget = (set: Array<Observation>, rayOf: (o: Observation) => vec3) =>
  set.map((o, k) => {
    const solution = solveGazeBias([
      { ray: rayOf(o), target: o.target, projector: o.projector },
    ])
    if (!solution) return Number.NaN
    const rest = set.filter((_, j) => j !== k)
    return median(
      rest.map((r) => errorDeg(withGazeBias(r.projector, solution.bias), r)),
    )
  })

/** Runs that agree with one common bias within 2.5 deg (as the Python tables). */
const agreeing = () => {
  let set = observations
  for (let pass = 0; pass < 10; pass += 1) {
    const fit = solveGazeBias(
      set.map((o) => ({
        ray: o.ray,
        target: o.target,
        projector: o.projector,
      })),
    )
    if (!fit) return set
    const next = observations.filter(
      (o) => errorDeg(withGazeBias(o.projector, fit.bias), o) <= 2.5,
    )
    if (next.length === set.length) return next
    set = next
  }
  return set
}

const summary = (values: Array<number>) =>
  `median ${median(values).toFixed(2)} deg ` +
  `(IQR ${quantile(values, 0.25).toFixed(2)}-${quantile(values, 0.75).toFixed(2)})`

const report = (label: string, set: Array<Observation>) => {
  console.log(`  ${label} (${set.length} runs)`)
  console.log(
    `    IMU only:                     ${summary(set.map((o) => errorDeg(o.projector, o)))}`,
  )
  console.log(
    `    IMU + 1 target, player click: ${summary(oneTarget(set, (o) => o.biasRay))}`,
  )
  console.log(
    `    IMU + 1 target, run median:   ${summary(oneTarget(set, (o) => o.ray))}`,
  )
}

console.log(
  `${name}: ${observations.length}/${runs.length} target runs, ` +
    `gaze start ${auto.gazeStartTimeMs} ms, drift ${auto.driftPpm} ppm, ` +
    `${auto.segments.length} segment(s)`,
)
report('all runs', observations)
report('runs within 2.5 deg of one bias', agreeing())
