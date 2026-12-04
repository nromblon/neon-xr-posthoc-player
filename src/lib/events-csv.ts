import type { Event as AnnotationEvent } from '@/types/annotations'
import { parseCsvLine } from '@/lib/utils'

export interface ParsedEventsCsv {
  /** Events sorted with recording.begin and recording.end first. */
  events: Array<AnnotationEvent>
  recordingId: string
  /**
   * recording.begin, or the first event without one. Event markers use it as
   * the origin until the gaze data is loaded.
   */
  fallbackOriginNs: number
}

function normalizeHeaderName(header: string) {
  return header
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .toLowerCase()
}

function getPinnedEventSortRank(name: string) {
  if (name === 'recording.begin') {
    return 0
  }

  if (name === 'recording.end') {
    return 1
  }

  return 2
}

/**
 * Parse a Neon events.csv. Each event's `timestamp_ns` is its Neon timestamp
 * until positionEvents (event-time.ts) places it on the video timeline.
 */
export function parseEventsCsv(text: string): ParsedEventsCsv {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0)

  if (lines.length < 2) {
    return { events: [], recordingId: '', fallbackOriginNs: 0 }
  }

  const headers = parseCsvLine(lines[0]).map(normalizeHeaderName)
  const col = (name: string) => headers.indexOf(name)

  const idxRecordingId = col('recording id')
  const idxType = col('type')
  const idxTimestamp = col('timestamp [ns]')
  const idxName = col('name')

  if (idxTimestamp === -1 || idxName === -1) {
    throw new Error(
      `events.csv missing required columns. Found headers: ${headers.join(', ')}`,
    )
  }

  const events = lines
    .slice(1)
    .map((line) => {
      const cols = parseCsvLine(line).map((value) => value.trim())
      const utx_timestamp_ns = Number(cols[idxTimestamp])
      const name = cols[idxName] ?? ''

      if (!name || !Number.isFinite(utx_timestamp_ns)) {
        return null
      }

      return {
        recording_id: cols[idxRecordingId] ?? '',
        type: cols[idxType] ?? '',
        name,
        timestamp_ns: utx_timestamp_ns,
        utx_timestamp_ns,
      }
    })
    .filter((event): event is AnnotationEvent => event !== null)
    .sort((a, b) => {
      const rankDifference =
        getPinnedEventSortRank(a.name) - getPinnedEventSortRank(b.name)

      if (rankDifference !== 0) {
        return rankDifference
      }

      return a.timestamp_ns - b.timestamp_ns
    })

  const recordingBegin = events.find(
    (event) => event.name === 'recording.begin',
  )

  return {
    events,
    recordingId: events[0]?.recording_id ?? '',
    fallbackOriginNs: recordingBegin
      ? recordingBegin.utx_timestamp_ns
      : (events[0]?.utx_timestamp_ns ?? 0),
  }
}
