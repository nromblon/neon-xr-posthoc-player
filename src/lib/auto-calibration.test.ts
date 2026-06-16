import { describe, expect, it } from 'vitest'

import {
  AutoCalibrationError,
  gazeTimeScale,
  intrinsicsMatch,
  parseAutoCalibration,
  segmentIndexAt,
} from './auto-calibration'

// Shape of autocal.py output (abridged) for a session with one reseat.
const sample = {
  format: 'neon-xr-auto-calibration',
  version: 1,
  createdAt: '2026-12-04T10:00:00+00:00',
  inputs: {
    video: 'scene.mp4',
    neonRecording: 'data_1',
    intrinsics: { fx: 610.57, fy: 610.16, cx: 511.92, cy: 447.78 },
  },
  sync: {
    gazeStartTimeMs: 8833.4,
    driftPpm: -45.04,
    videoZeroNeonTimestampNs: '1744618300000000000',
    correlation: 0.92,
  },
  segments: [
    {
      startSeconds: 448.2,
      endSeconds: 890.1,
      rotationDeg: { x: 6.89, y: 0.57, z: 0.61 },
    },
    {
      startSeconds: 0,
      endSeconds: 448.2,
      rotationDeg: { x: 4.32, y: -0.94, z: 0.81 },
    },
  ],
  warnings: [
    'Possible reseat at 448 s: the mount rotation changes by 3.0 deg.',
  ],
  status: 'check',
}

describe('parseAutoCalibration', () => {
  it('reads the sync, drift and segments, sorted by time', () => {
    const parsed = parseAutoCalibration(JSON.stringify(sample))
    expect(parsed.gazeStartTimeMs).toBe(8833.4)
    expect(parsed.driftPpm).toBe(-45.04)
    expect(parsed.videoName).toBe('scene.mp4')
    expect(parsed.segments.map((s) => s.startSeconds)).toEqual([0, 448.2])
    expect(parsed.segments[1].rotationDeg).toEqual({
      x: 6.89,
      y: 0.57,
      z: 0.61,
    })
    expect(parsed.warnings).toHaveLength(1)
  })

  it('reads the intrinsics, or null when they are missing', () => {
    expect(parseAutoCalibration(JSON.stringify(sample)).intrinsics).toEqual({
      fx: 610.57,
      fy: 610.16,
      cx: 511.92,
      cy: 447.78,
    })
    const inputs = { video: 'scene.mp4', intrinsics: { fx: 600 } }
    expect(
      parseAutoCalibration(JSON.stringify({ ...sample, inputs })).intrinsics,
    ).toBeNull()
  })

  it('treats a missing drift as zero', () => {
    const { driftPpm: _drop, ...sync } = sample.sync
    expect(
      parseAutoCalibration(JSON.stringify({ ...sample, sync })).driftPpm,
    ).toBe(0)
  })

  it('rejects other files', () => {
    expect(() => parseAutoCalibration('not json')).toThrow(AutoCalibrationError)
    expect(() =>
      parseAutoCalibration(JSON.stringify({ ...sample, format: 'other' })),
    ).toThrow(/format/)
    expect(() =>
      parseAutoCalibration(JSON.stringify({ ...sample, segments: [] })),
    ).toThrow(/segments/)
    expect(() =>
      parseAutoCalibration(
        JSON.stringify({ ...sample, sync: { gazeStartTimeMs: 'soon' } }),
      ),
    ).toThrow(/gazeStartTimeMs/)
    expect(() =>
      parseAutoCalibration(
        JSON.stringify({ ...sample, sync: { ...sample.sync, driftPpm: 1e6 } }),
      ),
    ).toThrow(/driftPpm/)
  })
})

describe('segmentIndexAt', () => {
  const segments = [{ startSeconds: 0 }, { startSeconds: 448.2 }]

  it('picks the segment that holds the time', () => {
    expect(segmentIndexAt(segments, 10)).toBe(0)
    expect(segmentIndexAt(segments, 448.2)).toBe(1)
    expect(segmentIndexAt(segments, 2000)).toBe(1)
    expect(segmentIndexAt(segments, -5)).toBe(0)
  })
})

describe('gazeTimeScale', () => {
  it('converts ppm to a rate factor', () => {
    expect(gazeTimeScale(-40)).toBeCloseTo(0.99996, 10)
    expect(gazeTimeScale(0)).toBe(1)
  })
})

describe('intrinsicsMatch', () => {
  const session = { fx: 610.57, fy: 610.16, cx: 511.92, cy: 447.78 }

  it('matches the bundled left-eye preset', () => {
    const preset = { fx: 610.77, fy: 609.18, cx: 513.02, cy: 448.31 }
    expect(intrinsicsMatch(session, preset)).toBe(true)
  })

  it('rejects the FOV estimate, whose principal point is the image centre', () => {
    const fovEstimate = { fx: 588.99, fy: 588.99, cx: 512, cy: 512 }
    expect(intrinsicsMatch(session, fovEstimate)).toBe(false)
  })
})
