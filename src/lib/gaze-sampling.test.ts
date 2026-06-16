import { describe, expect, it } from 'vitest'

import { findGazeIndex, gazeAnglesAt, medianGazeAround } from './gaze-sampling'

const MS = 1_000_000

const samples = [
  { timestampNs: 0, azimuthDeg: 0, elevationDeg: 0, fixationId: null },
  { timestampNs: 5 * MS, azimuthDeg: 10, elevationDeg: -2, fixationId: 1 },
  { timestampNs: 10 * MS, azimuthDeg: 11, elevationDeg: -2, fixationId: 1 },
  { timestampNs: 15 * MS, azimuthDeg: 12, elevationDeg: -1, fixationId: 1 },
  { timestampNs: 200 * MS, azimuthDeg: 30, elevationDeg: 5, fixationId: null },
]

describe('findGazeIndex', () => {
  it('returns the last sample at or before the time', () => {
    expect(findGazeIndex(samples, 7 * MS)).toBe(1)
    expect(findGazeIndex(samples, 10 * MS)).toBe(2)
    expect(findGazeIndex(samples, 500 * MS)).toBe(4)
  })

  it('returns 0 before the first sample and -1 without samples', () => {
    expect(findGazeIndex(samples, -MS)).toBe(0)
    expect(findGazeIndex([], 0)).toBe(-1)
  })
})

describe('gazeAnglesAt', () => {
  it('interpolates between neighbouring samples', () => {
    expect(gazeAnglesAt(samples, 0, 2.5 * MS)).toEqual({
      azimuthDeg: 5,
      elevationDeg: -1,
    })
  })

  it('holds the earlier sample across a long gap', () => {
    expect(gazeAnglesAt(samples, 3, 100 * MS)).toEqual({
      azimuthDeg: 12,
      elevationDeg: -1,
    })
  })

  it('holds the last sample at the end', () => {
    expect(gazeAnglesAt(samples, 4, 300 * MS)).toEqual({
      azimuthDeg: 30,
      elevationDeg: 5,
    })
  })
})

describe('medianGazeAround', () => {
  it('uses the whole fixation that contains the time', () => {
    expect(medianGazeAround(samples, 9 * MS)).toEqual({
      azimuthDeg: 11,
      elevationDeg: -2,
      count: 3,
    })
  })

  it('uses a time window outside fixations', () => {
    expect(medianGazeAround(samples, 199 * MS, 20 * MS)).toEqual({
      azimuthDeg: 30,
      elevationDeg: 5,
      count: 1,
    })
  })

  it('returns null far from any sample', () => {
    expect(medianGazeAround(samples, 120 * MS, 50 * MS)).toBeNull()
  })
})
