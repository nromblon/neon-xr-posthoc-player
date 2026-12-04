import * as React from 'react'

import type { EventTimeMap } from '@/lib/event-time'
import { positionEvents } from '@/lib/event-time'
import { parseEventsCsv } from '@/lib/events-csv'
import { serializeEventsCsv, writeEventsCsv } from '@/lib/utils'
import { useEventStore } from '@/store/eventStore'

interface UseEventPersistenceParams {
  eventsDirectoryHandle: FileSystemDirectoryHandle | null
  eventsFile: File | null
  gazeStartMs: number
  /**
   * Neon timestamp (ns) of the first gaze sample, which the player shows at
   * gazeStartMs. Null until gaze.csv is parsed; recording.begin stands in.
   */
  gazeOriginNs: number | null
  /** Neon seconds per video second: 1 + clock drift. */
  gazeTimeScale: number
}

interface UseEventPersistenceResult {
  isLoading: boolean
  isSaving: boolean
  loadError: Error | null
  saveError: Error | null
}

export function useEventPersistence({
  eventsDirectoryHandle,
  eventsFile,
  gazeStartMs,
  gazeOriginNs,
  gazeTimeScale,
}: UseEventPersistenceParams): UseEventPersistenceResult {
  const events = useEventStore((state) => state.events)
  const removeEvents = useEventStore((state) => state.removeEvents)
  const setEventOriginTimestampNs = useEventStore(
    (state) => state.setEventOriginTimestampNs,
  )
  const setEventTimeScale = useEventStore((state) => state.setEventTimeScale)
  const setEvents = useEventStore((state) => state.setEvents)
  const setRecordingId = useEventStore((state) => state.setRecordingId)
  // recording.begin (or the first event) until the gaze origin is known.
  const [fallbackOriginNs, setFallbackOriginNs] = React.useState(0)
  // Event markers use the gaze overlay's clock (see event-time.ts).
  const timeMap = React.useMemo<EventTimeMap>(
    () => ({
      originNs: gazeOriginNs ?? fallbackOriginNs,
      gazeStartMs,
      timeScale: gazeTimeScale > 0 ? gazeTimeScale : 1,
    }),
    [fallbackOriginNs, gazeOriginNs, gazeStartMs, gazeTimeScale],
  )
  const persistedEventsCsvRef = React.useRef(serializeEventsCsv([]))
  const skipNextSaveRef = React.useRef(false)
  const [isLoading, setIsLoading] = React.useState(false)
  const [isSaving, setIsSaving] = React.useState(false)
  const [loadError, setLoadError] = React.useState<Error | null>(null)
  const [saveError, setSaveError] = React.useState<Error | null>(null)

  React.useEffect(() => {
    setEventOriginTimestampNs(timeMap.originNs)
    setEventTimeScale(timeMap.timeScale)
  }, [setEventOriginTimestampNs, setEventTimeScale, timeMap])

  React.useEffect(() => {
    let cancelled = false

    const resetEvents = () => {
      skipNextSaveRef.current = true
      persistedEventsCsvRef.current = serializeEventsCsv([])
      setRecordingId('')
      setFallbackOriginNs(0)
      removeEvents()
    }

    resetEvents()
    setLoadError(null)

    if (!eventsFile) {
      setIsLoading(false)
      return
    }

    const loadEvents = async () => {
      setIsLoading(true)

      try {
        const text = await eventsFile.text()
        if (cancelled) {
          return
        }

        const parsed = parseEventsCsv(text)
        skipNextSaveRef.current = true
        persistedEventsCsvRef.current = serializeEventsCsv(parsed.events)
        setRecordingId(parsed.recordingId)
        setFallbackOriginNs(parsed.fallbackOriginNs)
        // The positioning effect below places them on the timeline.
        setEvents(parsed.events)
      } catch (error) {
        if (!cancelled) {
          const nextError =
            error instanceof Error
              ? error
              : new Error('Failed to load events.csv')
          setLoadError(nextError)
          setRecordingId('')
          setFallbackOriginNs(0)
          skipNextSaveRef.current = true
          persistedEventsCsvRef.current = serializeEventsCsv([])
          setEvents([])
          console.error('Failed to load events.csv:', nextError)
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
        }
      }
    }

    void loadEvents()

    return () => {
      cancelled = true
    }
  }, [eventsFile, removeEvents, setEvents, setRecordingId])

  // Timeline positions follow the gaze clock. Recompute them from the saved
  // Neon timestamps when events load or the gaze origin, gaze start time or
  // drift changes. The Neon timestamps, and so events.csv, stay as they are.
  React.useEffect(() => {
    const positioned = positionEvents(events, timeMap)
    if (positioned !== events) {
      setEvents(positioned)
    }
  }, [events, setEvents, timeMap])

  React.useEffect(() => {
    if (!eventsDirectoryHandle) {
      return
    }

    const nextEventsCsv = serializeEventsCsv(events)

    if (nextEventsCsv === persistedEventsCsvRef.current) {
      skipNextSaveRef.current = false
      return
    }

    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false
      return
    }

    let cancelled = false

    const syncEventsFile = async () => {
      setIsSaving(true)
      setSaveError(null)

      try {
        await writeEventsCsv(eventsDirectoryHandle, events)
        persistedEventsCsvRef.current = nextEventsCsv
      } catch (error) {
        if (!cancelled) {
          const nextError =
            error instanceof Error
              ? error
              : new Error('Failed to update events.csv')
          setSaveError(nextError)
          console.error('Failed to update events.csv:', nextError)
        }
      } finally {
        if (!cancelled) {
          setIsSaving(false)
        }
      }
    }

    void syncEventsFile()

    return () => {
      cancelled = true
    }
  }, [events, eventsDirectoryHandle])

  return { isLoading, isSaving, loadError, saveError }
}
