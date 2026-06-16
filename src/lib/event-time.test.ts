import { describe, expect, it } from 'vitest'

import { neonToTimelineNs, timelineToNeonNs } from './event-time'

const S = 1_000_000_000

// 11 Jun sample: gaze starts 1.269 s after recording.begin and is shown at
// video time 5.082 s; the Neon clock runs 43 ppm slow.
const recordingBeginNs = 1_781_161_757_000_000_000
const firstGazeNs = recordingBeginNs + 1_269_100_000
const map = { originNs: firstGazeNs, gazeStartMs: 5082, timeScale: 1 }

describe('event time map', () => {
  it('shows the first gaze sample at the gaze start time', () => {
    expect(neonToTimelineNs(map, firstGazeNs)).toBe(5_082_000_000)
  })

  it('shows recording.begin before the gaze start, by the gap', () => {
    expect(neonToTimelineNs(map, recordingBeginNs) / S).toBeCloseTo(
      5.082 - 1.2691,
      6,
    )
  })

  it('applies the clock drift', () => {
    const drifting = { ...map, timeScale: 1 - 43e-6 }
    // 600 Neon seconds after the first sample take 600 / (1 - 43e-6) video s.
    expect(
      neonToTimelineNs(drifting, firstGazeNs + 600 * S) / S - 5.082,
    ).toBeCloseTo(600.0258, 4)
  })

  it('round-trips within the float resolution of a Neon timestamp', () => {
    const drifting = { ...map, timeScale: 1 - 43e-6 }
    for (const neonNs of [recordingBeginNs, firstGazeNs + 123.456 * S]) {
      const back = timelineToNeonNs(
        drifting,
        neonToTimelineNs(drifting, neonNs),
      )
      // Timestamps near 1.8e18 ns are stored as doubles: 256 ns apart.
      expect(Math.abs(back - neonNs)).toBeLessThanOrEqual(512)
    }
  })
})
