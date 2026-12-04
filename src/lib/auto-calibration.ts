/**
 * Reads auto-calibration.json, written by tools/auto-calibration/autocal.py.
 *
 * The file holds what the tool recovered from the Neon IMU and the scene
 * video: the gaze start time (time offset), the clock drift between the
 * headset and the Neon phone, and the Neon mount rotation for each segment
 * between detected reseats of the headset.
 */

export const AUTO_CALIBRATION_FILE_NAME = 'auto-calibration.json'
const AUTO_CALIBRATION_FORMAT = 'neon-xr-auto-calibration'
/** autocal.py applies at most 500 ppm; a larger value means a broken file. */
const MAX_DRIFT_PPM = 1000

export interface MountRotationDeg {
  x: number
  y: number
  z: number
}

export interface AutoCalibrationSegment {
  /** Video time (s) where this segment starts. */
  startSeconds: number
  /** Video time (s) where this segment ends. */
  endSeconds: number
  /** Mount rotation as Unity Euler angles (deg), like config.json. */
  rotationDeg: MountRotationDeg
}

/** Pinhole camera intrinsics in video pixels. */
export interface CameraIntrinsics {
  fx: number
  fy: number
  cx: number
  cy: number
}

export interface AutoCalibration {
  createdAt: string
  videoName: string
  /** Scene camera intrinsics the tool used, or null if the file has none. */
  intrinsics: CameraIntrinsics | null
  gazeStartTimeMs: number
  /** Neon clock rate relative to the video clock, minus 1, in ppm. */
  driftPpm: number
  syncCorrelation: number
  segments: Array<AutoCalibrationSegment>
  warnings: Array<string>
}

export class AutoCalibrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AutoCalibrationError'
  }
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AutoCalibrationError(`"${field}" must be an object.`)
  }
  return value as Record<string, unknown>
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AutoCalibrationError(`"${field}" must be a finite number.`)
  }
  return value
}

function asRotation(value: unknown, field: string): MountRotationDeg {
  const record = asRecord(value, field)
  return {
    x: asNumber(record.x, `${field}.x`),
    y: asNumber(record.y, `${field}.y`),
    z: asNumber(record.z, `${field}.z`),
  }
}

function optionalIntrinsics(value: unknown): CameraIntrinsics | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const { fx, fy, cx, cy } = value as Record<string, unknown>
  return typeof fx === 'number' &&
    typeof fy === 'number' &&
    typeof cx === 'number' &&
    typeof cy === 'number' &&
    [fx, fy, cx, cy].every(Number.isFinite)
    ? { fx, fy, cx, cy }
    : null
}

/** Parse and check the text of an auto-calibration.json file. */
export function parseAutoCalibration(text: string): AutoCalibration {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new AutoCalibrationError('The file is not valid JSON.')
  }
  const root = asRecord(raw, 'root')
  if (root.format !== AUTO_CALIBRATION_FORMAT) {
    throw new AutoCalibrationError(
      `"format" must be "${AUTO_CALIBRATION_FORMAT}".`,
    )
  }
  if (root.version !== 1) {
    throw new AutoCalibrationError(
      `Version ${String(root.version)} is not supported.`,
    )
  }

  const sync = asRecord(root.sync, 'sync')
  const inputs =
    typeof root.inputs === 'object' && root.inputs !== null
      ? (root.inputs as Record<string, unknown>)
      : {}
  if (!Array.isArray(root.segments) || root.segments.length === 0) {
    throw new AutoCalibrationError('"segments" must be a non-empty array.')
  }
  const segments = root.segments
    .map((value: unknown, i: number) => {
      const segment = asRecord(value, `segments[${i}]`)
      return {
        startSeconds: asNumber(
          segment.startSeconds,
          `segments[${i}].startSeconds`,
        ),
        endSeconds: asNumber(segment.endSeconds, `segments[${i}].endSeconds`),
        rotationDeg: asRotation(
          segment.rotationDeg,
          `segments[${i}].rotationDeg`,
        ),
      }
    })
    .sort((a, b) => a.startSeconds - b.startSeconds)

  const driftPpm =
    sync.driftPpm === undefined ? 0 : asNumber(sync.driftPpm, 'sync.driftPpm')
  if (Math.abs(driftPpm) > MAX_DRIFT_PPM) {
    throw new AutoCalibrationError(
      `"sync.driftPpm" must be within ±${MAX_DRIFT_PPM} ppm.`,
    )
  }

  return {
    createdAt: typeof root.createdAt === 'string' ? root.createdAt : '',
    videoName: typeof inputs.video === 'string' ? inputs.video : '',
    intrinsics: optionalIntrinsics(inputs.intrinsics),
    gazeStartTimeMs: asNumber(sync.gazeStartTimeMs, 'sync.gazeStartTimeMs'),
    driftPpm,
    syncCorrelation:
      typeof sync.correlation === 'number' ? sync.correlation : Number.NaN,
    segments,
    warnings: Array.isArray(root.warnings)
      ? root.warnings.filter((w): w is string => typeof w === 'string')
      : [],
  }
}

/**
 * Index of the segment that holds `timeSeconds`. Times before the first
 * segment use the first; times after the last use the last.
 */
export function segmentIndexAt(
  segments: ReadonlyArray<{ startSeconds: number }>,
  timeSeconds: number,
): number {
  for (let i = segments.length - 1; i > 0; i -= 1) {
    if (timeSeconds >= segments[i].startSeconds) {
      return i
    }
  }
  return 0
}

/** Factor from video seconds to Neon seconds for a clock drift in ppm. */
export function gazeTimeScale(driftPpm: number): number {
  return 1 + driftPpm * 1e-6
}

/**
 * Largest difference (px) at which two sets of intrinsics count as the same
 * camera model. 5 px of principal point is about 0.5 deg at fx = 610 px.
 */
export const INTRINSICS_MATCH_TOLERANCE_PX = 5

/** True when fx, fy, cx and cy each differ by at most `tolerancePx`. */
export function intrinsicsMatch(
  a: CameraIntrinsics,
  b: CameraIntrinsics,
  tolerancePx = INTRINSICS_MATCH_TOLERANCE_PX,
): boolean {
  return (['fx', 'fy', 'cx', 'cy'] as const).every(
    (key) => Math.abs(a[key] - b[key]) <= tolerancePx,
  )
}
