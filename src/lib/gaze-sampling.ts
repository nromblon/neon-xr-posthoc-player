/**
 * Gaze sample lookup for a video time.
 *
 * Neon records gaze at about 200 Hz and the scene video runs at about 30 fps,
 * so a frame time usually falls between two gaze samples.
 */

export interface GazeAngleSample {
  timestampNs: number
  azimuthDeg: number
  elevationDeg: number
  fixationId?: number | null
}

export interface GazeAngles {
  azimuthDeg: number
  elevationDeg: number
}

/** Longest gap (ns) that interpolation bridges. Longer gaps hold the earlier sample. */
export const MAX_INTERPOLATION_GAP_NS = 50_000_000

/**
 * Index of the last sample at or before `tNs`, or 0 when `tNs` is before the
 * first sample. Returns -1 for an empty array. `data` must be sorted by time.
 */
export function findGazeIndex(
  data: ReadonlyArray<GazeAngleSample>,
  tNs: number,
): number {
  if (data.length === 0) {
    return -1
  }
  if (data[0].timestampNs > tNs) {
    return 0
  }
  let lo = 0
  let hi = data.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (data[mid].timestampNs <= tNs) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return lo
}

/**
 * Gaze angles at `tNs`: linear interpolation between the sample at `index`
 * (from findGazeIndex) and the next one, unless they are further apart than
 * `maxGapNs`.
 */
export function gazeAnglesAt(
  data: ReadonlyArray<GazeAngleSample>,
  index: number,
  tNs: number,
  maxGapNs = MAX_INTERPOLATION_GAP_NS,
): GazeAngles {
  const a = data[index]
  const b = index + 1 < data.length ? data[index + 1] : null
  if (
    b === null ||
    tNs <= a.timestampNs ||
    b.timestampNs - a.timestampNs > maxGapNs
  ) {
    return { azimuthDeg: a.azimuthDeg, elevationDeg: a.elevationDeg }
  }
  const w = Math.min(1, (tNs - a.timestampNs) / (b.timestampNs - a.timestampNs))
  return {
    azimuthDeg: a.azimuthDeg + w * (b.azimuthDeg - a.azimuthDeg),
    elevationDeg: a.elevationDeg + w * (b.elevationDeg - a.elevationDeg),
  }
}

function median(values: Array<number>) {
  const sorted = [...values].sort((x, y) => x - y)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Median gaze angles of the fixation that contains `tNs`. Without a fixation
 * there, it uses the samples within ±`windowNs`. Returns null when no sample
 * lies within `windowNs` of `tNs`.
 */
export function medianGazeAround(
  data: ReadonlyArray<GazeAngleSample>,
  tNs: number,
  windowNs = 100_000_000,
): (GazeAngles & { count: number }) | null {
  const i = findGazeIndex(data, tNs)
  if (i < 0) {
    return null
  }
  const nearest = [i, i + 1]
    .filter((k) => k < data.length)
    .reduce((best, k) =>
      Math.abs(data[k].timestampNs - tNs) <
      Math.abs(data[best].timestampNs - tNs)
        ? k
        : best,
    )
  if (Math.abs(data[nearest].timestampNs - tNs) > windowNs) {
    return null
  }

  const fixationId = data[nearest].fixationId
  let lo = nearest
  let hi = nearest
  if (fixationId !== null && fixationId !== undefined) {
    while (lo > 0 && data[lo - 1].fixationId === fixationId) lo -= 1
    while (hi + 1 < data.length && data[hi + 1].fixationId === fixationId) {
      hi += 1
    }
  } else {
    while (lo > 0 && data[lo - 1].timestampNs >= tNs - windowNs) lo -= 1
    while (hi + 1 < data.length && data[hi + 1].timestampNs <= tNs + windowNs) {
      hi += 1
    }
  }

  const slice = data.slice(lo, hi + 1)
  return {
    azimuthDeg: median(slice.map((s) => s.azimuthDeg)),
    elevationDeg: median(slice.map((s) => s.elevationDeg)),
    count: slice.length,
  }
}
