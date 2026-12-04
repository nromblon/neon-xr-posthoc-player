/**
 * Maps event times between the Neon clock (events.csv) and the video timeline.
 *
 * The gaze overlay shows the first gaze sample (`originNs`, Neon clock) at the
 * video time `gazeStartMs`, then advances `timeScale` Neon seconds per video
 * second (1 + clock drift). Events use the same map, so an event marker sits
 * where the gaze of that moment is drawn.
 */

export interface EventTimeMap {
  /** Neon timestamp (ns) shown at gazeStartMs: the first gaze sample. */
  originNs: number
  /** Video time (ms) of the first gaze sample. */
  gazeStartMs: number
  /** Neon seconds per video second: 1 + clock drift. */
  timeScale: number
}

const NS_PER_MS = 1_000_000

/** Video timeline time (ns) of a Neon timestamp (ns). */
export function neonToTimelineNs(map: EventTimeMap, neonNs: number): number {
  return map.gazeStartMs * NS_PER_MS + (neonNs - map.originNs) / map.timeScale
}

/** Neon timestamp (ns) at a video timeline time (ns). */
export function timelineToNeonNs(
  map: EventTimeMap,
  timelineNs: number,
): number {
  return Math.round(
    map.originNs + (timelineNs - map.gazeStartMs * NS_PER_MS) * map.timeScale,
  )
}

/** Timeline position (ns) of a Neon timestamp, never before the video starts. */
export function timelinePositionNs(map: EventTimeMap, neonNs: number): number {
  return Math.max(Math.round(neonToTimelineNs(map, neonNs)), 0)
}

/**
 * Events with their timeline positions (`timestamp_ns`) recomputed from their
 * Neon timestamps (`utx_timestamp_ns`). Returns the same array when no
 * position changes, so callers can skip a state update.
 */
export function positionEvents<
  T extends { timestamp_ns: number; utx_timestamp_ns: number },
>(events: Array<T>, map: EventTimeMap): Array<T> {
  const next = events.map((event) => {
    const timestamp_ns = timelinePositionNs(map, event.utx_timestamp_ns)
    return timestamp_ns === event.timestamp_ns
      ? event
      : { ...event, timestamp_ns }
  })
  return next.some((event, i) => event !== events[i]) ? next : events
}
