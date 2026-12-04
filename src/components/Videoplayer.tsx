import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useIntlayer } from 'react-intlayer'
import { VideoControls } from './video-player/video-controls'
import type { Output } from 'mediabunny'

import type { SensorOffsetValues } from '@/lib/config-file'
import type { MountRotationDeg } from '@/lib/auto-calibration'
import type { GazeBiasPoint, GazeBiasSolution } from '@/lib/gaze-bias'
import type {
  CameraIntrinsics,
  GazeBias,
  NeonXRConfig,
  Projector,
} from '@/lib/gaze-projection'
import type { VideoExportState } from '@/lib/video-export'
import {
  azElToRayScene,
  buildProjector,
  debugProjector,
  projectGazeSample,
  withGazeBias,
} from '@/lib/gaze-projection'
import { segmentIndexAt } from '@/lib/auto-calibration'
import { solveGazeBias } from '@/lib/gaze-bias'
import {
  findGazeIndex,
  gazeAnglesAt,
  medianGazeAround,
} from '@/lib/gaze-sampling'
import { Button } from '@/components/ui/button'
import { applySensorOffsetsToConfig } from '@/lib/config-file'
import {
  INITIAL_VIDEO_EXPORT_STATE,
  createVideoExportState,
  getVideoExportSupportError,
  promptExportedVideoFileHandle,
  saveExportedVideoFile,
} from '@/lib/video-export'
import { useConfigStore } from '@/store/configStore'
import { useEventStore } from '@/store/eventStore'

interface CircleConfig {
  stroke: number
  radius: number
  color: string
}

interface GazeOffset2d {
  x: number
  y: number
}

interface VideoPlayerProps {
  gazeDataFile: File
  recordingLabel: string
  videoRef: React.RefObject<HTMLVideoElement | null>
  videoFile: File
  xrConfigFile: File
  fovHorizontalDeg: number
  sensorOffsets: SensorOffsetValues
  gazeOffset2d: GazeOffset2d
  circleConfig: CircleConfig
  isSavingEvents: boolean
  calibratedIntrinsics?: CameraIntrinsics
  /**
   * Mount rotation per video-time segment, from auto-calibration.json. When
   * set, it replaces the rotation in sensorOffsets.
   */
  rotationSegments?: ReadonlyArray<RotationSegment>
  /** Neon seconds per video second: 1 + clock drift. */
  gazeTimeScale?: number
  /** Clicked gaze targets that define the gaze bias. */
  biasPoints?: ReadonlyArray<GazeBiasPoint>
  /** When true, a click on the video adds a gaze target. */
  isPickingBiasTarget?: boolean
  onBiasTargetPick?: (point: GazeBiasPoint) => void
  onBiasSolved?: (solution: GazeBiasSolution | null) => void
  /**
   * Called with the Neon timestamp (ns) of the first gaze sample, which the
   * overlay shows at the gaze start time, or null while no gaze is loaded.
   */
  onGazeOriginChange?: (timestampNs: number | null) => void
  onFrameDurationChange?: (frameDurationSeconds: number) => void
  onExportReady?: (exportHandler: (() => Promise<void>) | null) => void
  onExportStateChange?: (state: VideoExportState) => void
}

interface RotationSegment {
  startSeconds: number
  endSeconds: number
  rotationDeg: MountRotationDeg
}

/** A projector that applies from a video time on. */
interface ProjectorSegment {
  startSeconds: number
  projector: Projector
}

/** Gaze targets within this time of the current frame are drawn. */
const BIAS_MARKER_WINDOW_SECONDS = 0.5

function withMountRotation(
  config: NeonXRConfig,
  rotationDeg: MountRotationDeg,
): NeonXRConfig {
  return {
    ...config,
    sensorCalibration: {
      ...config.sensorCalibration,
      offset: { ...config.sensorCalibration.offset, rotation: rotationDeg },
    },
  }
}

function projectorAt(
  segments: ReadonlyArray<ProjectorSegment>,
  timeSeconds: number,
): Projector | null {
  if (segments.length === 0) {
    return null
  }
  return segments[segmentIndexAt(segments, timeSeconds)].projector
}

function applyGazeBias(
  segments: ReadonlyArray<ProjectorSegment>,
  bias: GazeBias | null,
): Array<ProjectorSegment> {
  return segments.map((segment) => ({
    startSeconds: segment.startSeconds,
    projector: withGazeBias(segment.projector, bias),
  }))
}

interface GazeDataPoint {
  sectionId: string
  recordingId: string
  timestampNs: number
  gazeX: number
  gazeY: number
  worn: string
  fixationId: number | null
  blinkId: number | null
  azimuthDeg: number
  elevationDeg: number
}

interface OverlayRenderState {
  canvas: HTMLCanvasElement
  context: CanvasRenderingContext2D
  video: HTMLVideoElement
}

interface OverlayLayer {
  id: string
  label: string
  draw: (state: OverlayRenderState) => void
}

interface VideoDimensions {
  width: number
  height: number
}

const defaultCircleConfig: CircleConfig = {
  stroke: 2,
  radius: 5,
  color: '#FF0000', // Default color
}

const DEFAULT_FRAME_DURATION_SECONDS = 1 / 30
const PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const

type VideoWithCaptureStream = HTMLVideoElement & {
  captureStream?: () => MediaStream
  mozCaptureStream?: () => MediaStream
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '00:00.000'
  }

  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.floor(seconds % 60)
  const milliseconds = Math.floor((seconds % 1) * 1000)

  return `${minutes.toString().padStart(2, '0')}:${remainingSeconds
    .toString()
    .padStart(2, '0')}.${milliseconds.toString().padStart(3, '0')}`
}

function waitForEvent(
  target: EventTarget,
  eventName: string,
  options?: AddEventListenerOptions,
) {
  return new Promise<void>((resolve) => {
    target.addEventListener(eventName, () => resolve(), {
      once: true,
      ...options,
    })
  })
}

function getVideoCaptureStream(video: HTMLVideoElement) {
  const captureVideo = video as VideoWithCaptureStream
  return (
    captureVideo.captureStream?.() ?? captureVideo.mozCaptureStream?.() ?? null
  )
}

function resolveExportVideoSource(
  liveVideo: HTMLVideoElement,
  videoFile: File,
): { revokeWhenDone: boolean; sourceUrl: string } {
  if (liveVideo.currentSrc) {
    return {
      revokeWhenDone: false,
      sourceUrl: liveVideo.currentSrc,
    }
  }

  return {
    revokeWhenDone: true,
    sourceUrl: URL.createObjectURL(videoFile),
  }
}

const VideoPlayer: React.FC<VideoPlayerProps> = ({
  gazeDataFile,
  recordingLabel,
  videoRef,
  videoFile,
  xrConfigFile,
  fovHorizontalDeg,
  sensorOffsets,
  gazeOffset2d,
  circleConfig = defaultCircleConfig,
  isSavingEvents,
  calibratedIntrinsics,
  rotationSegments,
  gazeTimeScale = 1,
  biasPoints,
  isPickingBiasTarget = false,
  onBiasTargetPick,
  onBiasSolved,
  onGazeOriginChange,
  onFrameDurationChange,
  onExportReady,
  onExportStateChange,
}) => {
  const content = useIntlayer('videoplayer')
  const timelineEvents = useEventStore((state) => state.events)
  const gazeStartMs = useConfigStore((state) => state.gazeStartTime)
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const layerCanvasRefs = useRef<Record<string, HTMLCanvasElement | null>>({})
  const gazeDataRef = useRef<Array<GazeDataPoint>>([])
  const gazeStartRef = useRef<number | null>(null)
  // Projectors per rotation segment: without the gaze bias (for solving it)
  // and with it (for drawing).
  const baseProjectorsRef = useRef<Array<ProjectorSegment>>([])
  const gazeProjectorsRef = useRef<Array<ProjectorSegment>>([])
  const gazeBiasRef = useRef<GazeBias | null>(null)
  const biasPointsRef = useRef<ReadonlyArray<GazeBiasPoint>>(biasPoints ?? [])
  const gazeTimeScaleRef = useRef(gazeTimeScale)
  const [projectorVersion, setProjectorVersion] = useState(0)
  const gazeIndexRef = useRef(0)
  const circleConfigRef = useRef(circleConfig)
  const enabledLayersRef = useRef<Record<string, boolean>>({ gaze: true })
  const drawFrameRef = useRef<(() => void) | null>(null)
  const gazeStartMsRef = useRef(gazeStartMs)
  const gazeOffset2dRef = useRef(gazeOffset2d)
  const frameDurationRef = useRef(DEFAULT_FRAME_DURATION_SECONDS)
  const previousFrameTimeRef = useRef<number | null>(null)
  const compositeCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [isMuted, setIsMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [playbackRate, setPlaybackRate] =
    useState<(typeof PLAYBACK_RATES)[number]>(1)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [enabledLayers, setEnabledLayers] = useState<Record<string, boolean>>({
    gaze: true,
  })
  const [manualVideoDimensions, setManualVideoDimensions] =
    useState<VideoDimensions | null>(null)
  const [needsManualVideoDimensions, setNeedsManualVideoDimensions] =
    useState(false)
  const [isGazeDataReady, setIsGazeDataReady] = useState(false)
  const [isProjectorReady, setIsProjectorReady] = useState(false)
  const [hasVideoMetadata, setHasVideoMetadata] = useState(false)
  const [exportState, setExportState] = useState(INITIAL_VIDEO_EXPORT_STATE)
  const lastVolumeRef = useRef(1)
  const effectiveVideoDimensions = manualVideoDimensions
  // Draw Layers
  // A stable registry — lives outside the component or as a stable ref
  const layerRegistryRef = useRef<Map<string, OverlayLayer>>(new Map())
  const exportSupportError =
    typeof window === 'undefined'
      ? null
      : getVideoExportSupportError({
          audioRequired: false,
          audioEncoderAvailable: typeof AudioEncoder !== 'undefined',
          videoEncoderAvailable: typeof VideoEncoder !== 'undefined',
          videoFrameAvailable: typeof VideoFrame !== 'undefined',
          videoCaptureStreamAvailable:
            typeof HTMLVideoElement !== 'undefined' &&
            (typeof (HTMLVideoElement.prototype as VideoWithCaptureStream)
              .captureStream === 'function' ||
              typeof (HTMLVideoElement.prototype as VideoWithCaptureStream)
                .mozCaptureStream === 'function'),
        })
  const isExportReady =
    !exportSupportError &&
    hasVideoMetadata &&
    isGazeDataReady &&
    isProjectorReady

  // Register a layer once (or update it) — call this wherever you define layers
  const registerLayer = useCallback((layer: OverlayLayer) => {
    layerRegistryRef.current.set(layer.id, layer)
  }, [])

  const unregisterLayer = useCallback((id: string) => {
    layerRegistryRef.current.delete(id)
  }, [])

  const setLayerCanvasRef =
    (layerId: string) => (element: HTMLCanvasElement | null) => {
      layerCanvasRefs.current[layerId] = element
      if (layerId === 'gaze') {
        canvasRef.current = element
      }
    }

  const drawGazeLayer = useCallback(
    (
      { canvas, context, video }: OverlayRenderState,
      nextGazeIndexRef: React.MutableRefObject<number>,
      showBiasMarkers = false,
    ) => {
      const gazeData = gazeDataRef.current
      const gazeStart = gazeStartRef.current

      const drawNoGaze = (message?: string | undefined) => {
        const padding = 10
        const text = message || 'No gaze yet'
        context.save()
        context.font = '12px system-ui, -apple-system, Segoe UI, sans-serif'
        const metrics = context.measureText(text)
        const textWidth = metrics.width
        const textHeight = 12
        const boxWidth = textWidth + padding * 2
        const boxHeight = textHeight + padding
        const x = canvas.width - boxWidth - 8
        const y = 8
        context.fillStyle = 'rgba(0, 0, 0, 0.4)'
        context.fillRect(x, y, boxWidth, boxHeight)
        context.fillStyle = 'rgba(255, 255, 255, 0.85)'
        context.fillText(text, x + padding, y + padding + textHeight / 2)
        context.restore()
      }

      // Crosshairs on the clicked gaze-bias targets near the current frame.
      const drawBiasMarkers = () => {
        if (!showBiasMarkers) {
          return
        }
        context.save()
        for (const point of biasPointsRef.current) {
          if (
            Math.abs(point.videoTimeMs / 1000 - video.currentTime) >
            BIAS_MARKER_WINDOW_SECONDS
          ) {
            continue
          }
          for (const [style, width] of [
            ['rgba(0, 0, 0, 0.8)', 4],
            ['#ffffff', 2],
          ] as const) {
            context.strokeStyle = style
            context.lineWidth = width
            context.beginPath()
            context.moveTo(point.x - 10, point.y)
            context.lineTo(point.x + 10, point.y)
            context.moveTo(point.x, point.y - 10)
            context.lineTo(point.x, point.y + 10)
            context.stroke()
          }
        }
        context.restore()
      }

      context.clearRect(0, 0, canvas.width, canvas.height)

      if (!gazeData.length || gazeStart === null) {
        drawNoGaze()
        drawBiasMarkers()
        return
      }

      const offsetSeconds = gazeStartMsRef.current / 1000
      if (video.currentTime < offsetSeconds) {
        drawNoGaze()
        drawBiasMarkers()
        return
      }

      // Video time to Neon time: the gaze start offset, then the clock drift.
      const videoTimeNs =
        gazeStart +
        (video.currentTime - offsetSeconds) *
          gazeTimeScaleRef.current *
          1_000_000_000
      const i = findGazeIndex(gazeData, videoTimeNs)
      nextGazeIndexRef.current = i

      const projector = projectorAt(
        gazeProjectorsRef.current,
        video.currentTime,
      )
      if (projector === null) {
        drawNoGaze('Gaze projector not ready')
        drawBiasMarkers()
        return
      }

      const angles = gazeAnglesAt(gazeData, i, videoTimeNs)
      const projectedPoint = projectGazeSample(
        projector,
        angles.azimuthDeg,
        angles.elevationDeg,
      )
      if (
        !projectedPoint.valid ||
        projectedPoint.x === null ||
        projectedPoint.y === null
      ) {
        drawNoGaze('Invalid projected gaze point')
        drawBiasMarkers()
        return
      }

      // The 2D gaze offset is a final pixel-space nudge applied here at draw
      // time (read from a ref) rather than baked into the projector. This keeps
      // offset changes — whether typed in the UI or loaded from
      // adjustments-config.json — applying immediately via a redraw, without
      // racing the async projector rebuild.
      const { x: gazeOffsetX, y: gazeOffsetY } = gazeOffset2dRef.current
      const nextCircleConfig = circleConfigRef.current
      context.beginPath()
      context.arc(
        projectedPoint.x + gazeOffsetX,
        projectedPoint.y + gazeOffsetY,
        nextCircleConfig.radius,
        0,
        2 * Math.PI,
      )
      context.strokeStyle = nextCircleConfig.color
      context.lineWidth = nextCircleConfig.stroke
      context.stroke()
      drawBiasMarkers()
    },
    [],
  )

  const drawLayersForVideo = useCallback(
    (
      video: HTMLVideoElement,
      targetCanvases: Record<string, HTMLCanvasElement | null>,
      nextGazeIndexRef: React.MutableRefObject<number>,
      showBiasMarkers = false,
    ) => {
      for (const [id, layer] of layerRegistryRef.current) {
        const canvas = targetCanvases[id]
        const context = canvas?.getContext('2d')

        if (!canvas || !context) continue

        context.clearRect(0, 0, canvas.width, canvas.height)
        if (!enabledLayersRef.current[id]) continue

        if (id === 'gaze') {
          drawGazeLayer(
            { canvas, context, video },
            nextGazeIndexRef,
            showBiasMarkers,
          )
          continue
        }

        layer.draw({ canvas, context, video })
      }
    },
    [drawGazeLayer],
  )

  // Gaze layer — registered once, reads refs on every draw call
  useEffect(() => {
    registerLayer({
      id: 'gaze',
      label: String(content.gazeLayer),
      draw: ({ canvas, context, video }) =>
        drawGazeLayer({ canvas, context, video }, gazeIndexRef),
    })
    return () => unregisterLayer('gaze')
  }, [content.gazeLayer, drawGazeLayer, registerLayer, unregisterLayer])

  // On Gaze Circle Config Change: update ref and redraw
  useEffect(() => {
    circleConfigRef.current = circleConfig
    drawFrameRef.current?.()
  }, [circleConfig])

  // On Gaze Data or Start Time Change: reset gaze index and redraw
  useEffect(() => {
    gazeStartMsRef.current = gazeStartMs
    gazeIndexRef.current = 0
    drawFrameRef.current?.()
  }, [gazeStartMs])

  // On 2D Gaze Offset Change: update ref and redraw. The offset is applied at
  // draw time, so changes (UI edits or loaded adjustments-config) take effect
  // immediately without rebuilding the projector.
  useEffect(() => {
    gazeOffset2dRef.current = gazeOffset2d
    drawFrameRef.current?.()
  }, [gazeOffset2d])

  // On clock drift change (auto-calibration on or off): redraw.
  useEffect(() => {
    gazeTimeScaleRef.current = gazeTimeScale
    drawFrameRef.current?.()
  }, [gazeTimeScale])

  // On gaze target change: update the markers. The bias is solved below.
  useEffect(() => {
    biasPointsRef.current = biasPoints ?? []
    drawFrameRef.current?.()
  }, [biasPoints])

  // Solve the gaze bias from the clicked targets. It depends on the projectors
  // (mount rotation, intrinsics), the gaze data and the time alignment.
  useEffect(() => {
    const points = biasPoints ?? []
    const segments = baseProjectorsRef.current
    const gazeData = gazeDataRef.current
    const gazeStart = gazeStartRef.current
    let solution: GazeBiasSolution | null = null
    if (
      points.length &&
      segments.length &&
      gazeData.length &&
      gazeStart !== null
    ) {
      const observations = []
      for (const point of points) {
        const timeSeconds = point.videoTimeMs / 1000
        const gazeTimeNs =
          gazeStart +
          (timeSeconds - gazeStartMs / 1000) * gazeTimeScale * 1_000_000_000
        const gaze = medianGazeAround(gazeData, gazeTimeNs)
        const projector = projectorAt(segments, timeSeconds)
        if (!gaze || !projector) {
          continue
        }
        // The 2D offset is added at draw time, so aim the bias at the click
        // minus that offset.
        observations.push({
          ray: azElToRayScene(gaze.azimuthDeg, gaze.elevationDeg),
          target: { x: point.x - gazeOffset2d.x, y: point.y - gazeOffset2d.y },
          projector,
        })
      }
      solution = solveGazeBias(observations)
    }
    gazeBiasRef.current = solution?.bias ?? null
    gazeProjectorsRef.current = applyGazeBias(segments, gazeBiasRef.current)
    onBiasSolved?.(solution)
    drawFrameRef.current?.()
  }, [
    biasPoints,
    gazeOffset2d,
    gazeStartMs,
    gazeTimeScale,
    isGazeDataReady,
    onBiasSolved,
    projectorVersion,
  ])

  // On Gaze Data File Change: load and parse new gaze data
  useEffect(() => {
    const loadGazeData = async () => {
      setIsGazeDataReady(false)
      const text = await gazeDataFile.text()
      const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      if (lines.length < 2) return

      // Parse header to build a column index map
      const headers = lines[0].split(',').map((h) => h.trim().toLowerCase())
      const col = (name: string) => headers.indexOf(name)

      const idxTimestamp = col('timestamp [ns]')
      const idxGazeX = col('gaze x [px]')
      const idxGazeY = col('gaze y [px]')
      const idxWorn = col('worn')
      const idxFixation = col('fixation id')
      const idxBlink = col('blink id')
      const idxAzimuth = col('azimuth [deg]')
      const idxElevation = col('elevation [deg]')
      const idxSectionId = col('section id')
      const idxRecording = col('recording id')

      // Warn if critical columns are missing
      if (idxTimestamp === -1 || idxAzimuth === -1 || idxElevation === -1) {
        console.error(
          'gaze.csv missing required columns. Found headers:',
          headers,
        )
        setIsGazeDataReady(false)
        return
      }

      const parseOptionalNumber = (value: string) => {
        if (!value) return null
        const n = Number(value)
        return Number.isFinite(n) ? n : null
      }

      const gazeData = lines
        .slice(1)
        .map((line) => {
          const cols = line.split(',').map((c) => c.trim())

          const timestampNs = Number(cols[idxTimestamp])
          const gazeX = Number(cols[idxGazeX])
          const gazeY = Number(cols[idxGazeY])
          const azimuthDeg = Number(cols[idxAzimuth])
          const elevationDeg = Number(cols[idxElevation])

          if (
            !Number.isFinite(timestampNs) ||
            !Number.isFinite(azimuthDeg) ||
            !Number.isFinite(elevationDeg)
          )
            return null

          return {
            sectionId: cols[idxSectionId] ?? '',
            recordingId: cols[idxRecording] ?? '',
            timestampNs,
            gazeX,
            gazeY,
            worn: cols[idxWorn] ?? '1',
            fixationId: parseOptionalNumber(cols[idxFixation]),
            blinkId: parseOptionalNumber(cols[idxBlink]),
            azimuthDeg,
            elevationDeg,
          }
        })
        .filter((p): p is GazeDataPoint => p !== null)

      gazeData.sort((a, b) => a.timestampNs - b.timestampNs)
      gazeDataRef.current = gazeData
      gazeStartRef.current = gazeData[0]?.timestampNs ?? null
      gazeIndexRef.current = 0
      setIsGazeDataReady(gazeData.length > 0)
      drawFrameRef.current?.()
    }

    void loadGazeData()
  }, [gazeDataFile])

  // Report the gaze origin, so event markers can use the overlay's clock.
  useEffect(() => {
    onGazeOriginChange?.(isGazeDataReady ? gazeStartRef.current : null)
    return () => onGazeOriginChange?.(null)
  }, [isGazeDataReady, onGazeOriginChange])

  // On Video File Change: reset video src and redraw
  useEffect(() => {
    const url = URL.createObjectURL(videoFile)
    setManualVideoDimensions(null)
    setNeedsManualVideoDimensions(false)
    setHasVideoMetadata(false)
    if (videoRef.current) {
      videoRef.current.src = url
      videoRef.current.load()
    }
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [videoFile])

  // On XR Config Change: rebuild projector with new config and redraw (also depends on video metadata for dimensions)
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    let cancelled = false
    let buildAttemptId = 0

    baseProjectorsRef.current = []
    gazeProjectorsRef.current = []
    setIsProjectorReady(false)
    drawFrameRef.current?.()

    const tryBuildProjector = () => {
      const videoWidth = manualVideoDimensions?.width ?? video.videoWidth
      const videoHeight = manualVideoDimensions?.height ?? video.videoHeight

      if (!videoWidth || !videoHeight) {
        return
      }

      const currentAttemptId = ++buildAttemptId

      void (async () => {
        try {
          const text = await xrConfigFile.text()
          if (cancelled || currentAttemptId !== buildAttemptId) {
            return
          }

          const config = applySensorOffsetsToConfig(
            JSON.parse(text),
            sensorOffsets,
          )
          const videoParams = { videoWidth, videoHeight, fovHorizontalDeg }
          // One projector per auto-calibration segment (each with its own
          // mount rotation), or one for the whole video from config.json.
          const segments: Array<ProjectorSegment> =
            rotationSegments && rotationSegments.length > 0
              ? rotationSegments.map((segment) => ({
                  startSeconds: segment.startSeconds,
                  projector: buildProjector(
                    withMountRotation(config, segment.rotationDeg),
                    videoParams,
                    calibratedIntrinsics,
                  ),
                }))
              : [
                  {
                    startSeconds: 0,
                    projector: buildProjector(
                      config,
                      videoParams,
                      calibratedIntrinsics,
                    ),
                  },
                ]

          debugProjector(segments[0].projector)

          baseProjectorsRef.current = segments
          gazeProjectorsRef.current = applyGazeBias(
            segments,
            gazeBiasRef.current,
          )
          setIsProjectorReady(true)
          setProjectorVersion((version) => version + 1)
          setNeedsManualVideoDimensions(false)
          drawFrameRef.current?.()
        } catch (e) {
          if (!cancelled) {
            setIsProjectorReady(false)
            console.error('Failed to build projector:', e)
          }
        }
      })()
    }

    const readinessEvents = [
      'loadedmetadata',
      'loadeddata',
      'canplay',
      'durationchange',
      'resize',
    ] as const

    for (const eventName of readinessEvents) {
      video.addEventListener(eventName, tryBuildProjector)
    }

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      tryBuildProjector()
    }

    return () => {
      cancelled = true
      for (const eventName of readinessEvents) {
        video.removeEventListener(eventName, tryBuildProjector)
      }
    }
  }, [
    calibratedIntrinsics,
    fovHorizontalDeg,
    manualVideoDimensions,
    rotationSegments,
    sensorOffsets,
    videoFile,
    videoRef,
    xrConfigFile,
  ]) // depends on source, metadata, config, intrinsics and auto-calibration

  // On Enabled Layers Change: redraw with new layer visibility
  useEffect(() => {
    enabledLayersRef.current = enabledLayers
    drawFrameRef.current?.()
  }, [enabledLayers])

  // Component Initialization: handle fullscreen change events to update state
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current)
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange)

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
    }
  }, [])

  // Main Video Event Loop: handle play/pause, time updates, seeking, volume changes, and frame rendering
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    let rafId: number | null = null
    let frameCallbackId: number | null = null

    const syncCanvasSize = () => {
      const videoWidth = manualVideoDimensions?.width ?? video.videoWidth
      const videoHeight = manualVideoDimensions?.height ?? video.videoHeight

      if (!videoWidth || !videoHeight) {
        setHasVideoMetadata(false)
        return
      }

      setHasVideoMetadata(true)

      for (const { id } of layerRegistryRef.current.values()) {
        const canvas = layerCanvasRefs.current[id]
        if (!canvas) continue

        canvas.width = videoWidth
        canvas.height = videoHeight
      }
    }

    const drawFrame = () => {
      setCurrentTime(video.currentTime)
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
      drawLayersForVideo(video, layerCanvasRefs.current, gazeIndexRef, true)
    }
    drawFrameRef.current = drawFrame

    const loop = () => {
      drawFrame()
      rafId = requestAnimationFrame(loop)
    }

    const handlePlay = () => {
      setIsPlaying(true)
      if (rafId === null) {
        rafId = requestAnimationFrame(loop)
      }
    }

    const handlePause = () => {
      setIsPlaying(false)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      drawFrame()
    }

    const handleSeeked = () => {
      gazeIndexRef.current = 0
      drawFrame()
    }

    const handleTimeUpdate = () => {
      setCurrentTime(video.currentTime)
      drawFrame()
    }

    const handleLoadedMetadata = () => {
      syncCanvasSize()
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
      drawFrame()
    }

    const handleDurationChange = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
    }

    const handleVolumeChange = () => {
      setIsMuted(video.muted)
      setVolume(video.volume)
      if (video.volume > 0) {
        lastVolumeRef.current = video.volume
      }
    }

    const handleRateChange = () => {
      const nextRate = PLAYBACK_RATES.find(
        (rate) => rate === video.playbackRate,
      )
      setPlaybackRate(nextRate ?? 1)
    }

    const scheduleFrameProbe = () => {
      if (typeof video.requestVideoFrameCallback !== 'function') {
        return
      }

      frameCallbackId = video.requestVideoFrameCallback((_, metadata) => {
        const previousFrameTime = previousFrameTimeRef.current
        if (
          previousFrameTime !== null &&
          metadata.mediaTime > previousFrameTime
        ) {
          frameDurationRef.current = metadata.mediaTime - previousFrameTime
          onFrameDurationChange?.(frameDurationRef.current)
        }
        previousFrameTimeRef.current = metadata.mediaTime
        scheduleFrameProbe()
      })
    }

    video.addEventListener('loadedmetadata', syncCanvasSize)
    video.addEventListener('loadedmetadata', handleLoadedMetadata)
    video.addEventListener('play', handlePlay)
    video.addEventListener('pause', handlePause)
    video.addEventListener('ended', handlePause)
    video.addEventListener('seeked', handleSeeked)
    video.addEventListener('timeupdate', handleTimeUpdate)
    video.addEventListener('durationchange', handleDurationChange)
    video.addEventListener('volumechange', handleVolumeChange)
    video.addEventListener('ratechange', handleRateChange)

    syncCanvasSize()
    drawFrame()
    handleVolumeChange()
    handleRateChange()
    scheduleFrameProbe()

    return () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
      if (
        frameCallbackId !== null &&
        typeof video.cancelVideoFrameCallback === 'function'
      ) {
        video.cancelVideoFrameCallback(frameCallbackId)
      }
      video.removeEventListener('loadedmetadata', syncCanvasSize)
      video.removeEventListener('loadedmetadata', handleLoadedMetadata)
      video.removeEventListener('play', handlePlay)
      video.removeEventListener('pause', handlePause)
      video.removeEventListener('ended', handlePause)
      video.removeEventListener('seeked', handleSeeked)
      video.removeEventListener('timeupdate', handleTimeUpdate)
      video.removeEventListener('durationchange', handleDurationChange)
      video.removeEventListener('volumechange', handleVolumeChange)
      video.removeEventListener('ratechange', handleRateChange)
    }
  }, [
    drawLayersForVideo,
    manualVideoDimensions,
    onFrameDurationChange,
    videoRef,
  ])

  const exportGazeVideo = useCallback(async () => {
    if (exportSupportError) {
      setExportState(
        createVideoExportState('error', {
          errorMessage: exportSupportError,
        }),
      )
      return
    }

    const liveVideo = videoRef.current
    const videoWidth =
      manualVideoDimensions?.width ?? liveVideo?.videoWidth ?? 0
    const videoHeight =
      manualVideoDimensions?.height ?? liveVideo?.videoHeight ?? 0

    if (!liveVideo || !videoWidth || !videoHeight) {
      setExportState(
        createVideoExportState('error', {
          errorMessage: 'Load the scene video metadata before exporting.',
        }),
      )
      return
    }

    if (!gazeDataRef.current.length || gazeProjectorsRef.current.length === 0) {
      setExportState(
        createVideoExportState('error', {
          errorMessage:
            'Load gaze data and a valid projector configuration before exporting.',
        }),
      )
      return
    }

    const exportVideo = document.createElement('video')
    exportVideo.volume = 0
    const exportVideoSource = resolveExportVideoSource(liveVideo, videoFile)
    let exportFileHandle: FileSystemFileHandle | null = null
    const fps =
      frameDurationRef.current > 0
        ? Math.max(1, Math.round(1 / frameDurationRef.current))
        : Math.round(1 / DEFAULT_FRAME_DURATION_SECONDS)
    const exportGazeIndexRef = { current: 0 }
    const overlayCanvases: Record<string, HTMLCanvasElement | null> = {}
    let videoStream: MediaStream | null = null
    let cancelFrameCallback: (() => void) | null = null
    const visibilityAbortController = new AbortController()
    let exportOutput: Output | null = null
    let outputFinalized = false

    exportVideo.preload = 'auto'
    exportVideo.playsInline = true
    exportVideo.src = exportVideoSource.sourceUrl
    exportVideo.load()

    for (const { id } of layerRegistryRef.current.values()) {
      const canvas = document.createElement('canvas')
      canvas.width = videoWidth
      canvas.height = videoHeight
      overlayCanvases[id] = canvas
    }

    if (!compositeCanvasRef.current) {
      compositeCanvasRef.current = document.createElement('canvas')
    }

    const compositeCanvas = compositeCanvasRef.current
    compositeCanvas.width = videoWidth
    compositeCanvas.height = videoHeight

    const compositeContext = compositeCanvas.getContext('2d')
    if (!compositeContext) {
      setExportState(
        createVideoExportState('error', {
          errorMessage: 'Unable to create the export compositing canvas.',
        }),
      )
      if (exportVideoSource.revokeWhenDone) {
        URL.revokeObjectURL(exportVideoSource.sourceUrl)
      }
      return
    }

    const drawCompositeFrame = () => {
      drawLayersForVideo(exportVideo, overlayCanvases, exportGazeIndexRef)
      compositeContext.clearRect(0, 0, videoWidth, videoHeight)
      compositeContext.drawImage(exportVideo, 0, 0, videoWidth, videoHeight)

      for (const [id] of layerRegistryRef.current) {
        if (!enabledLayersRef.current[id]) continue

        const layerCanvas = overlayCanvases[id]
        if (layerCanvas) {
          compositeContext.drawImage(layerCanvas, 0, 0, videoWidth, videoHeight)
        }
      }
    }

    const updateProgress = () => {
      const durationSeconds = Number.isFinite(exportVideo.duration)
        ? exportVideo.duration
        : 0
      const progress =
        durationSeconds > 0
          ? (exportVideo.currentTime / durationSeconds) * 100
          : 0
      setExportState(
        createVideoExportState('exporting', {
          progress,
          statusMessage: 'Rendering and recording the gaze video.',
        }),
      )
    }

    try {
      const {
        BufferTarget,
        MediaStreamAudioTrackSource,
        Mp4OutputFormat,
        Output,
        VideoSample,
        VideoSampleSource,
      } = await import('mediabunny')

      exportFileHandle = await promptExportedVideoFileHandle(recordingLabel)
      setExportState(
        createVideoExportState('preparing', {
          statusMessage: exportVideoSource.revokeWhenDone
            ? 'Loading video metadata.'
            : 'Reusing the loaded player media.',
        }),
      )
      if (exportVideo.readyState < HTMLMediaElement.HAVE_METADATA) {
        await waitForEvent(exportVideo, 'loadedmetadata')
      }
      if (exportVideo.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        setExportState(
          createVideoExportState('preparing', {
            statusMessage: 'Loading the first video frame.',
          }),
        )
        await waitForEvent(exportVideo, 'loadeddata')
      }

      exportVideo.currentTime = 0
      setExportState(
        createVideoExportState('preparing', {
          statusMessage: 'Compositing the first gaze frame.',
        }),
      )
      drawCompositeFrame()

      setExportState(
        createVideoExportState('preparing', {
          statusMessage: 'Initializing audio capture.',
        }),
      )
      await exportVideo.play()

      setExportState(
        createVideoExportState('preparing', {
          statusMessage: 'Checking WebCodecs export support.',
        }),
      )
      videoStream = getVideoCaptureStream(exportVideo)
      const audioTrack = videoStream?.getAudioTracks()[0] ?? null
      const audioSupportError = getVideoExportSupportError({
        audioEncoderAvailable: typeof AudioEncoder !== 'undefined',
        audioTrackAvailable: Boolean(audioTrack),
        audioRequired: true,
        videoEncoderAvailable: typeof VideoEncoder !== 'undefined',
        videoFrameAvailable: typeof VideoFrame !== 'undefined',
        videoCaptureStreamAvailable: Boolean(videoStream),
      })

      if (audioSupportError) {
        throw new Error(audioSupportError)
      }

      exportVideo.pause()
      if (exportVideo.currentTime > 0) {
        const seeked = waitForEvent(exportVideo, 'seeked')
        exportVideo.currentTime = 0
        await seeked
      } else {
        exportVideo.currentTime = 0
      }

      setExportState(
        createVideoExportState('preparing', {
          statusMessage: 'Configuring the WebCodecs MP4 encoder.',
        }),
      )
      const bufferTarget = new BufferTarget()
      const videoSource = new VideoSampleSource({
        bitrate: 2_000_000, // 2 Mbps — good balance for a gaze overlay recording
        codec: 'avc',
        keyFrameInterval: 2,
      })
      // audioTrack is guaranteed non-null here: audioRequired is true above, so a
      // missing track would have set audioSupportError and thrown before this point.
      const audioSource = new MediaStreamAudioTrackSource(audioTrack!, {
        bitrate: 128_000,
        codec: 'aac',
      })
      const audioSourceErrorPromise = audioSource.errorPromise
      exportOutput = new Output({
        format: new Mp4OutputFormat({
          fastStart: 'in-memory',
        }),
        target: bufferTarget,
      })
      exportOutput.addVideoTrack(videoSource)
      exportOutput.addAudioTrack(audioSource)
      await exportOutput.start()

      const handleVisibilityChange = () => {
        if (document.hidden) {
          exportVideo.pause()
        } else {
          exportVideo.play().catch(() => {})
        }
      }
      document.addEventListener('visibilitychange', handleVisibilityChange, {
        signal: visibilityAbortController.signal,
      })

      setExportState(
        createVideoExportState('exporting', {
          statusMessage: 'Encoding gaze video frames.',
        }),
      )

      const frameDurationSeconds = 1 / fps
      let lastQueuedMediaTime = -1
      let frameEncodeQueue = Promise.resolve()

      const queueFrame = (mediaTime: number) => {
        if (mediaTime <= lastQueuedMediaTime + frameDurationSeconds / 4) {
          return
        }

        lastQueuedMediaTime = mediaTime
        drawCompositeFrame()
        updateProgress()

        // Stamp each frame with its real position in the source video
        // (mediaTime) rather than a synthetic frameIndex * frameDuration value.
        // Frames are captured in real time via requestVideoFrameCallback, so the
        // captured frame count rarely equals realDuration * fps (dropped or
        // duplicated frames). Index-based timestamps would make the exported
        // video duration drift from real time and desync from the live-captured
        // audio track. Using mediaTime keeps the export at the correct speed.
        const sample = new VideoSample(compositeCanvas, {
          duration: frameDurationSeconds,
          timestamp: mediaTime,
        })

        frameEncodeQueue = frameEncodeQueue.then(async () => {
          try {
            await videoSource.add(sample)
          } finally {
            sample.close()
          }
        })
      }

      queueFrame(0)

      if (typeof exportVideo.requestVideoFrameCallback === 'function') {
        let callbackHandle = 0
        const handleVideoFrame: VideoFrameRequestCallback = (
          _now,
          metadata,
        ) => {
          queueFrame(metadata.mediaTime)

          if (!exportVideo.ended) {
            callbackHandle =
              exportVideo.requestVideoFrameCallback(handleVideoFrame)
          }
        }

        callbackHandle = exportVideo.requestVideoFrameCallback(handleVideoFrame)
        cancelFrameCallback = () => {
          if (typeof exportVideo.cancelVideoFrameCallback === 'function') {
            exportVideo.cancelVideoFrameCallback(callbackHandle)
          }
        }
      } else {
        let animationFrameId = 0
        const renderLoop = () => {
          queueFrame(exportVideo.currentTime)

          if (!exportVideo.ended) {
            animationFrameId = window.requestAnimationFrame(renderLoop)
          }
        }

        animationFrameId = window.requestAnimationFrame(renderLoop)
        cancelFrameCallback = () => {
          window.cancelAnimationFrame(animationFrameId)
        }
      }

      await exportVideo.play()
      await Promise.race([
        waitForEvent(exportVideo, 'ended'),
        audioSourceErrorPromise,
      ])

      cancelFrameCallback()
      cancelFrameCallback = null
      queueFrame(
        Number.isFinite(exportVideo.duration)
          ? exportVideo.duration
          : exportVideo.currentTime,
      )
      await frameEncodeQueue
      updateProgress()

      setExportState(
        createVideoExportState('saving', {
          progress: 100,
          statusMessage: 'Finalizing the MP4 file.',
        }),
      )
      await exportOutput.finalize()
      outputFinalized = true

      const exportBuffer = bufferTarget.buffer
      if (!exportBuffer) {
        throw new Error('The MP4 encoder completed without producing a file.')
      }

      const exportBlob = new Blob([exportBuffer], { type: 'video/mp4' })
      await saveExportedVideoFile(exportBlob, recordingLabel, exportFileHandle)

      setExportState(
        createVideoExportState('success', {
          progress: 100,
          statusMessage: 'Export completed and the MP4 file was saved.',
        }),
      )
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setExportState(createVideoExportState('idle'))
        return
      }
      const message =
        error instanceof Error
          ? error.message
          : 'The gaze video export failed unexpectedly.'
      setExportState(
        createVideoExportState('error', {
          progress: 0,
          errorMessage: message,
        }),
      )
    } finally {
      exportVideo.pause()
      exportVideo.removeAttribute('src')
      exportVideo.load()

      cancelFrameCallback?.()
      visibilityAbortController.abort()

      if (exportOutput && !outputFinalized) {
        await exportOutput.cancel()
      }

      videoStream?.getTracks().forEach((track) => track.stop())
      if (exportVideoSource.revokeWhenDone) {
        URL.revokeObjectURL(exportVideoSource.sourceUrl)
      }
    }
  }, [
    drawLayersForVideo,
    exportSupportError,
    manualVideoDimensions,
    recordingLabel,
    videoFile,
    videoRef,
  ])

  useEffect(() => {
    onExportReady?.(isExportReady ? exportGazeVideo : null)

    return () => {
      onExportReady?.(null)
    }
  }, [exportGazeVideo, isExportReady, onExportReady])

  useEffect(() => {
    if (exportSupportError && exportState.status === 'idle') {
      onExportStateChange?.(
        createVideoExportState('idle', {
          errorMessage: exportSupportError,
        }),
      )
      return
    }

    onExportStateChange?.(exportState)
  }, [exportState, exportSupportError, onExportStateChange])

  const togglePlayback = async () => {
    const video = videoRef.current
    if (!video) return

    if (video.paused) {
      await video.play()
      return
    }

    video.pause()
  }

  const seekToTime = (nextTime: number) => {
    const video = videoRef.current
    if (!video) return

    const boundedTime = clamp(
      nextTime,
      0,
      Number.isFinite(video.duration) ? video.duration : nextTime,
    )

    video.currentTime = boundedTime
    setCurrentTime(boundedTime)
    drawFrameRef.current?.()
  }

  const stepFrame = (direction: 1 | -1) => {
    const video = videoRef.current
    if (!video) return

    video.pause()
    const frameDuration =
      frameDurationRef.current > 0
        ? frameDurationRef.current
        : DEFAULT_FRAME_DURATION_SECONDS
    seekToTime(video.currentTime + direction * frameDuration)
  }

  const toggleMute = () => {
    const video = videoRef.current
    if (!video) return

    if (video.muted || video.volume === 0) {
      const nextVolume = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1
      video.muted = false
      video.volume = nextVolume
      setIsMuted(false)
      setVolume(nextVolume)
      return
    }

    if (video.volume > 0) {
      lastVolumeRef.current = video.volume
    }
    video.muted = true
    setIsMuted(true)
  }

  const updatePlaybackRate = (nextRate: number) => {
    const video = videoRef.current
    if (!video) return

    const normalizedRate = PLAYBACK_RATES.find((rate) => rate === nextRate) ?? 1
    video.playbackRate = normalizedRate
    setPlaybackRate(normalizedRate)
  }

  const updateVolume = (nextVolume: number) => {
    const video = videoRef.current
    if (!video) return

    const boundedVolume = clamp(nextVolume, 0, 1)
    video.volume = boundedVolume
    video.muted = boundedVolume === 0
    setVolume(boundedVolume)
    setIsMuted(boundedVolume === 0)
    if (boundedVolume > 0) {
      lastVolumeRef.current = boundedVolume
    }
  }

  // Click on the video in pick mode: record the target in video pixels, using
  // the same mapping as the gaze overlay canvas.
  const handleBiasTargetClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas || !onBiasTargetPick) return

    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return

    video.pause()
    onBiasTargetPick({
      videoTimeMs: Math.round(video.currentTime * 1000),
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    })
  }

  const toggleLayer = (layerId: string) => {
    setEnabledLayers((currentLayers) => ({
      ...currentLayers,
      [layerId]: !currentLayers[layerId],
    }))
  }

  const toggleFullscreen = async () => {
    const container = containerRef.current
    if (!container) return

    if (document.fullscreenElement === container) {
      await document.exitFullscreen()
      return
    }

    await container.requestFullscreen()
  }

  const requestManualVideoDimensions = useCallback(() => {
    const currentWidth = manualVideoDimensions?.width
    const currentHeight = manualVideoDimensions?.height
    const widthInput = window.prompt(
      `Enter the video width in pixels for "${videoFile.name}"`,
      currentWidth ? String(currentWidth) : '',
    )

    if (widthInput === null) {
      return
    }

    const heightInput = window.prompt(
      `Enter the video height in pixels for "${videoFile.name}"`,
      currentHeight ? String(currentHeight) : '',
    )

    if (heightInput === null) {
      return
    }

    const width = Number(widthInput.trim())
    const height = Number(heightInput.trim())

    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      window.alert('Video width and height must be positive numbers.')
      return
    }

    setManualVideoDimensions({
      width: Math.round(width),
      height: Math.round(height),
    })
    setNeedsManualVideoDimensions(false)
  }, [manualVideoDimensions, videoFile.name])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    if (manualVideoDimensions) {
      setNeedsManualVideoDimensions(false)
      return
    }

    let detectionTimeoutId: number | null = null

    const evaluateManualDimensionFallback = () => {
      if (
        video.readyState >= HTMLMediaElement.HAVE_METADATA &&
        video.currentSrc &&
        !video.videoWidth &&
        !video.videoHeight
      ) {
        setNeedsManualVideoDimensions(true)
      }
    }

    const scheduleEvaluation = () => {
      if (detectionTimeoutId !== null) {
        window.clearTimeout(detectionTimeoutId)
      }

      detectionTimeoutId = window.setTimeout(() => {
        evaluateManualDimensionFallback()
      }, 1200)
    }

    const relevantEvents = ['loadedmetadata', 'loadeddata', 'canplay'] as const
    for (const eventName of relevantEvents) {
      video.addEventListener(eventName, scheduleEvaluation)
    }

    if (video.currentSrc) {
      scheduleEvaluation()
    }

    return () => {
      if (detectionTimeoutId !== null) {
        window.clearTimeout(detectionTimeoutId)
      }
      for (const eventName of relevantEvents) {
        video.removeEventListener(eventName, scheduleEvaluation)
      }
    }
  }, [manualVideoDimensions, videoFile.name, videoRef])

  return (
    /* Video Player Including Controls */
    <div className="flex w-full max-w-5xl flex-col gap-3">
      {/* Video and Canvas Container */}
      <div
        ref={containerRef}
        className="relative w-fit self-center overflow-hidden rounded-lg bg-black shadow-sm"
        style={
          effectiveVideoDimensions
            ? {
                width: `${effectiveVideoDimensions.width}px`,
                maxWidth: '100%',
                aspectRatio: `${effectiveVideoDimensions.width} / ${effectiveVideoDimensions.height}`,
              }
            : undefined
        }
      >
        <video
          ref={videoRef}
          className="block w-full max-h-[70vh] fullscreen:max-h-screen"
          playsInline
          width={effectiveVideoDimensions?.width}
          height={effectiveVideoDimensions?.height}
        />
        {Array.from(layerRegistryRef.current.values()).map((layer) => (
          <canvas
            key={layer.id}
            ref={setLayerCanvasRef(layer.id)}
            width={640}
            height={640}
            className="pointer-events-none absolute inset-0 h-full w-full"
          />
        ))}
        {isPickingBiasTarget ? (
          <div
            className="absolute inset-0 cursor-crosshair ring-2 ring-inset ring-amber-400"
            title={String(content.pickGazeTargetHint)}
            onClick={handleBiasTargetClick}
          />
        ) : null}
      </div>

      {needsManualVideoDimensions ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          Chrome loaded the file but did not expose video dimensions. You can
          enter the recording width and height manually so gaze projection can
          still initialize.
          <div className="mt-2">
            <Button onClick={requestManualVideoDimensions} size="sm">
              Enter Width and Height
            </Button>
          </div>
        </div>
      ) : null}

      <VideoControls
        currentTime={currentTime}
        duration={duration}
        enabledLayers={enabledLayers}
        events={timelineEvents}
        isFullscreen={isFullscreen}
        isMuted={isMuted}
        isPlaying={isPlaying}
        isSavingEvents={isSavingEvents}
        layers={Array.from(layerRegistryRef.current.values()).map((layer) => ({
          id: layer.id,
          label: layer.label,
        }))}
        playbackRate={playbackRate}
        playbackRates={PLAYBACK_RATES}
        volume={volume}
        onSeek={seekToTime}
        onStepFrame={stepFrame}
        onToggleFullscreen={toggleFullscreen}
        onToggleLayer={toggleLayer}
        onToggleMute={toggleMute}
        onTogglePlayback={togglePlayback}
        onUpdatePlaybackRate={updatePlaybackRate}
        onUpdateVolume={updateVolume}
        formatTime={formatTime}
      />
    </div>
  )
}

export default VideoPlayer
