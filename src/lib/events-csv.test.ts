import { describe, expect, it } from 'vitest'

import { parseEventsCsv } from './events-csv'
import { positionEvents } from './event-time'

// Gaze starts 1.27 s after recording.begin; the player event is 10 s after
// the first gaze sample. Small timestamps keep the arithmetic exact.
const BEGIN_NS = 1_000_000_000_000
const FIRST_GAZE_NS = 1_001_270_000_000
const EVENT_NS = 1_011_270_000_000
const END_NS = 1_100_000_000_000

const csv = [
  'recording id,timestamp [ns],name,type',
  `rec1,${EVENT_NS},"task, start",posthoc player`,
  `rec1,${END_NS},recording.end,recording`,
  `rec1,${BEGIN_NS},recording.begin,recording`,
].join('\r\n')

const at = (events: Array<{ name: string; timestamp_ns: number }>) =>
  Object.fromEntries(events.map((e) => [e.name, e.timestamp_ns]))

describe('parseEventsCsv', () => {
  it('reads the events, recording.begin first, as the fallback origin', () => {
    const parsed = parseEventsCsv(csv)
    expect(parsed.events.map((e) => e.name)).toEqual([
      'recording.begin',
      'recording.end',
      'task, start',
    ])
    expect(parsed.recordingId).toBe('rec1')
    expect(parsed.fallbackOriginNs).toBe(BEGIN_NS)
    expect(parsed.events[2]).toMatchObject({
      type: 'posthoc player',
      utx_timestamp_ns: EVENT_NS,
    })
  })

  it('falls back to the first event without recording.begin', () => {
    const lines = csv.split('\r\n').slice(0, 3).join('\n')
    expect(parseEventsCsv(lines).fallbackOriginNs).toBe(END_NS)
  })

  it('handles empty files and rejects missing columns', () => {
    expect(parseEventsCsv('recording id,timestamp [ns],name,type')).toEqual({
      events: [],
      recordingId: '',
      fallbackOriginNs: 0,
    })
    expect(() => parseEventsCsv('a,b\n1,2')).toThrow(/missing required/)
  })
})

describe('positionEvents', () => {
  const { events } = parseEventsCsv(csv)
  const map = { originNs: FIRST_GAZE_NS, gazeStartMs: 5000, timeScale: 1 }

  it('places the first gaze sample at the gaze start time', () => {
    expect(at(positionEvents(events, map))).toEqual({
      'recording.begin': 3_730_000_000,
      'task, start': 15_000_000_000,
      'recording.end': 103_730_000_000,
    })
  })

  it('places events late when recording.begin is the origin (the old bug)', () => {
    const old = positionEvents(events, { ...map, originNs: BEGIN_NS })
    expect(at(old)['task, start']).toBe(16_270_000_000)
  })

  it('applies the clock drift and follows the gaze start time', () => {
    const drift = { ...map, timeScale: 1 - 50e-6 }
    // 10 Neon seconds take 10 / (1 - 50e-6) video seconds.
    expect(at(positionEvents(events, drift))['task, start']).toBe(
      15_000_500_025,
    )
    expect(
      at(positionEvents(events, { ...drift, gazeStartMs: 6000 }))[
        'task, start'
      ],
    ).toBe(16_000_500_025)
  })

  it('keeps Neon timestamps, and returns the same array when nothing moves', () => {
    const placed = positionEvents(events, map)
    expect(placed.map((e) => e.utx_timestamp_ns)).toEqual(
      events.map((e) => e.utx_timestamp_ns),
    )
    expect(positionEvents(placed, map)).toBe(placed)
  })

  it('never places an event before the video starts', () => {
    const late = { ...map, gazeStartMs: 500 }
    expect(at(positionEvents(events, late))['recording.begin']).toBe(0)
  })
})
