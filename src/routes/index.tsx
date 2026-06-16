import { Label } from '@radix-ui/react-label'
import { createFileRoute } from '@tanstack/react-router'
import React, { useRef } from 'react'
import { useIntlayer } from 'react-intlayer'
import Color from 'color'
import {
  BookXIcon,
  CrosshairIcon,
  FileUpIcon,
  HistoryIcon,
  SaveIcon,
  SkipBackIcon,
  SkipForwardIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import type { FolderPickEntry } from '@/components/ui/folder-picker'
import type { AutoCalibration } from '@/lib/auto-calibration'
import type { AdjustmentsConfigFile } from '@/lib/config-file'
import type { GazeBiasPoint, GazeBiasSolution } from '@/lib/gaze-bias'
import type { FrustumCalibrationFile } from '@/lib/frustum-calibration'
import type { VideoExportState } from '@/lib/video-export'
import { FolderPicker } from '@/components/ui/folder-picker'
import { Input } from '@/components/ui/input'
import {
  ColorPicker,
  ColorPickerAlpha,
  ColorPickerEyeDropper,
  ColorPickerFormat,
  ColorPickerHue,
  ColorPickerOutput,
  ColorPickerSelection,
} from '@/components/ui/shadcn-io/color-picker'
import { SliderNumberInput } from '@/components/ui/slider-number-input'
import VideoPlayer from '@/components/Videoplayer'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  listUploadedFrustumCalibrations,
  parseFrustumCalibrationFile,
  saveUploadedFrustumCalibration,
} from '@/lib/frustum-calibration'
import { PRESET_FRUSTUM_CALIBRATIONS } from '@/data/frustum-calibrations'
import {
  AUTO_CALIBRATION_FILE_NAME,
  gazeTimeScale,
  intrinsicsMatch,
  parseAutoCalibration,
} from '@/lib/auto-calibration'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Button } from '@/components/ui/button'
import { useEventPersistence } from '@/hooks/use-event-persistence'
import {
  formatTruncatedDecimals,
  readAdjustmentsConfig,
  readConfigOffsets,
  saveAdjustmentsConfigFile,
  saveModifiedConfigFile,
} from '@/lib/config-file'
import {
  INITIAL_VIDEO_EXPORT_STATE,
  createVideoExportState,
} from '@/lib/video-export'
import { useConfigStore } from '@/store/configStore'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'

export const Route = createFileRoute('/')({ component: App })

const DEFAULT_FRAME_DURATION_MS = 1000 / 30
// Sentinel select value for the "no calibration / FOV-derived intrinsics" option.
const FOV_ESTIMATE_VALUE = '__fov_estimate__'

/** One decimal, without a "-0.0" for small negative angles. */
const formatDegrees = (value: number) =>
  (Math.abs(value) < 0.05 ? 0 : value).toFixed(1)
const SCENE_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'm4v',
  'avi',
  'mkv',
  'webm',
])

function App() {
  const content = useIntlayer('app')
  const [radius, setRadius] = React.useState(14)
  const [stroke, setStroke] = React.useState(5)
  const [color, setColor] = React.useState('#FF0000')
  const [gazeOffset2d, setGazeOffset2d] = React.useState({ x: 0, y: 0 })
  const [adjustmentsConfigFile, setAdjustmentsConfigFile] =
    React.useState<File | null>(null)
  // Auto-calibration (auto-calibration.json from autocal.py).
  const [autoCalibration, setAutoCalibration] =
    React.useState<AutoCalibration | null>(null)
  const [isAutoCalibrationEnabled, setIsAutoCalibrationEnabled] =
    React.useState(true)
  const [autoCalibrationFile, setAutoCalibrationFile] =
    React.useState<File | null>(null)
  const autoCalibrationInputRef = useRef<HTMLInputElement | null>(null)
  // Gaze start time from adjustments or the UI, restored when auto-calibration
  // is turned off.
  const manualGazeStartMsRef = useRef(0)
  // Gaze bias from clicked targets.
  const [biasPoints, setBiasPoints] = React.useState<Array<GazeBiasPoint>>([])
  const [isPickingBiasTarget, setIsPickingBiasTarget] = React.useState(false)
  const [biasSolution, setBiasSolution] =
    React.useState<GazeBiasSolution | null>(null)

  const folderPickerRef = useRef<HTMLInputElement | null>(null)
  const [folderPickerKey, setFolderPickerKey] = React.useState(0)
  const packagePickerRef = useRef<HTMLInputElement | null>(null)
  const [packagePickerKey, setPackagePickerKey] = React.useState(0)
  const videoInputRef = useRef<HTMLInputElement | null>(null)
  const configInputRef = useRef<HTMLInputElement | null>(null)
  const frustumUploadInputRef = useRef<HTMLInputElement | null>(null)
  const adjustmentsInputRef = useRef<HTMLInputElement | null>(null)
  const xTranslateOffsetRef = useRef<HTMLInputElement | null>(null)
  const yTranslateOffsetRef = useRef<HTMLInputElement | null>(null)
  const zTranslateOffsetRef = useRef<HTMLInputElement | null>(null)
  const xRotationOffsetRef = useRef<HTMLInputElement | null>(null)
  const yRotationOffsetRef = useRef<HTMLInputElement | null>(null)
  const zRotationOffsetRef = useRef<HTMLInputElement | null>(null)

  // File-related states
  // Gaze Data
  const [gazeFile, setGazeFile] = React.useState<File | null>(null)
  const [eventsFile, setEventsFile] = React.useState<File | null>(null)
  const [eventsDirectoryHandle, setEventsDirectoryHandle] =
    React.useState<FileSystemDirectoryHandle | null>(null)
  const [recordingDirectoryHandle, setRecordingDirectoryHandle] =
    React.useState<FileSystemDirectoryHandle | null>(null)
  const [recordingFolderLabel, setRecordingFolderLabel] = React.useState('')
  const [selectedGazeFolderLabel, setSelectedGazeFolderLabel] =
    React.useState('')
  // Scene Video Data
  const [videoFile, setVideoFile] = React.useState<File | null>(null)
  // Calibration Config Data
  const [configFile, setConfigFile] = React.useState<File | null>(null)
  // Horizontal FOV for projection calculations
  const [fovHorizontalDeg, setFovHorizontalDeg] = React.useState(82)
  // Frustum calibration selection.
  // The select offers a "Use FOV estimate" default plus every available
  // calibration (bundled presets + user uploads), keyed by the calibration name.
  const [selectedFrustumName, setSelectedFrustumName] =
    React.useState<string>(FOV_ESTIMATE_VALUE)
  const [uploadedCalibrations, setUploadedCalibrations] = React.useState<
    Array<FrustumCalibrationFile>
  >([])
  const [exportGazeVideo, setExportGazeVideo] = React.useState<
    (() => Promise<void>) | null
  >(null)
  const [videoExportState, setVideoExportState] =
    React.useState<VideoExportState>(INITIAL_VIDEO_EXPORT_STATE)
  const handleExportReady = React.useCallback(
    (exportHandler: (() => Promise<void>) | null) => {
      setExportGazeVideo(() => exportHandler)
    },
    [],
  )

  const videoRef = useRef<HTMLVideoElement>(null)
  const gazeStartMs = useConfigStore((state) => state.gazeStartTime)
  const sensorOffsets = useConfigStore((state) => state.sensorOffsets)
  const setGazeStartTimeInStore = useConfigStore(
    (state) => state.setGazeStartTime,
  )
  const setRotationOffset = useConfigStore((state) => state.setRotationOffset)
  const setSensorOffsets = useConfigStore((state) => state.setSensorOffsets)
  const setTranslationOffset = useConfigStore(
    (state) => state.setTranslationOffset,
  )
  // Align-related state
  const [frameDurationMs, setFrameDurationMs] = React.useState<number>(
    DEFAULT_FRAME_DURATION_MS,
  )
  // The gaze start time is negative when the Neon recording starts before the
  // video. The fields show its magnitude; a minus sign shows the direction.
  const gazeStartSign = gazeStartMs < 0 ? -1 : 1
  const gazeStartAbsMs = Math.abs(gazeStartMs)
  const gazeStartMinutes = Math.floor(gazeStartAbsMs / 60000)
  const gazeStartSeconds = Math.floor((gazeStartAbsMs % 60000) / 1000)
  const gazeStartMilliseconds = gazeStartAbsMs % 1000
  const isAutoCalibrationActive = Boolean(
    autoCalibration && isAutoCalibrationEnabled,
  )
  // Neon seconds per video second, shared by the gaze overlay and events.
  const activeGazeTimeScale =
    isAutoCalibrationActive && autoCalibration
      ? gazeTimeScale(autoCalibration.driftPpm)
      : 1
  // Neon timestamp of the first gaze sample, reported by the video player.
  const [gazeOriginNs, setGazeOriginNs] = React.useState<number | null>(null)
  const { isSaving: isSavingEvents } = useEventPersistence({
    eventsDirectoryHandle,
    eventsFile,
    gazeStartMs,
    gazeOriginNs,
    gazeTimeScale: activeGazeTimeScale,
  })

  const findGazeFile = (file: FileList) => {
    for (let i = 0; i < file.length; i++) {
      const f = file.item(i)
      if (f && f.name.endsWith('gaze.csv')) {
        return f
      }
    }
    return null
  }

  const findEventsFile = (file: FileList) => {
    for (let i = 0; i < file.length; i++) {
      const f = file.item(i)
      if (f && f.name.endsWith('events.csv')) {
        return f
      }
    }
    return null
  }

  const findConfigEntry = (entries: Array<FolderPickEntry>) =>
    entries.find((entry) => {
      const segments = entry.relativePath.split('/')
      return segments.length === 2 && entry.file.name === 'config_modified.json'
    }) ??
    entries.find((entry) => {
      const segments = entry.relativePath.split('/')
      return segments.length === 2 && entry.file.name === 'config.json'
    })

  const findAdjustmentsEntry = (entries: Array<FolderPickEntry>) =>
    entries.find((entry) => {
      const segments = entry.relativePath.split('/')
      return (
        segments.length === 2 && entry.file.name === 'adjustments-config.json'
      )
    })

  const findAutoCalibrationEntry = (entries: Array<FolderPickEntry>) =>
    entries.find((entry) => {
      const segments = entry.relativePath.split('/')
      return (
        segments.length === 2 && entry.file.name === AUTO_CALIBRATION_FILE_NAME
      )
    })

  const findSceneVideoEntry = (entries: Array<FolderPickEntry>) =>
    entries.find((entry) => {
      const segments = entry.relativePath.split('/')
      if (segments.length !== 2) {
        return false
      }

      const fileName = entry.file.name.toLowerCase()
      const extension = fileName.split('.').pop() ?? ''

      return (
        fileName.startsWith('scene') &&
        (entry.file.type.startsWith('video/') ||
          SCENE_VIDEO_EXTENSIONS.has(extension))
      )
    })

  const findDataFolderName = (entries: Array<FolderPickEntry>) => {
    const folderNames = new Set(
      entries
        .map((entry) => entry.relativePath.split('/')[1])
        .filter((segment): segment is string => Boolean(segment)),
    )

    return Array.from(folderNames).find((name) =>
      name.toLowerCase().startsWith('data'),
    )
  }

  const showSelectionError = (message: string) => {
    toast.error(content.toastSelectionError, {
      description: message,
    })
  }

  const setInputFiles = (
    input: HTMLInputElement | null,
    files: Array<File>,
  ) => {
    if (!input) {
      return
    }

    const dataTransfer = new DataTransfer()
    for (const file of files) {
      dataTransfer.items.add(file)
    }
    input.files = dataTransfer.files
  }

  const setAdjustmentsInputElement = React.useCallback(
    (input: HTMLInputElement | null) => {
      adjustmentsInputRef.current = input
      if (input && adjustmentsConfigFile) {
        setInputFiles(input, [adjustmentsConfigFile])
      }
    },
    [adjustmentsConfigFile],
  )

  const setAutoCalibrationInputElement = React.useCallback(
    (input: HTMLInputElement | null) => {
      autoCalibrationInputRef.current = input
      if (input && autoCalibrationFile) {
        setInputFiles(input, [autoCalibrationFile])
      }
    },
    [autoCalibrationFile],
  )

  const resetDataFolderPicker = () => {
    setFolderPickerKey((k) => k + 1)
    setSelectedGazeFolderLabel('')
    if (folderPickerRef.current) {
      folderPickerRef.current.value = ''
    }
  }

  const handleGazeFolderPick = (
    files: FileList,
    _folderName: string,
    directoryHandle?: FileSystemDirectoryHandle,
  ) => {
    setEventsDirectoryHandle(directoryHandle ?? null)
    const gf = findGazeFile(files)
    const ef = findEventsFile(files)
    setSelectedGazeFolderLabel(_folderName)
    if (gf) {
      setGazeFile(gf)
    }
    setEventsFile(ef)

    if (!gf || files.length === 0) {
      setGazeFile(null)
      setEventsFile(null)
      showSelectionError(String(content.toastGazeFileNotFound))
      resetDataFolderPicker()
    }
  }

  const handlePackageFolderPick = async (
    files: FileList,
    folderName: string,
    directoryHandle?: FileSystemDirectoryHandle,
    entries?: Array<FolderPickEntry>,
  ) => {
    const normalizedEntries =
      entries ??
      Array.from(files).map((file) => ({
        file,
        relativePath: file.webkitRelativePath || `${folderName}/${file.name}`,
      }))

    const sceneEntry = findSceneVideoEntry(normalizedEntries)
    const configEntry = findConfigEntry(normalizedEntries)
    const adjustmentsEntry = findAdjustmentsEntry(normalizedEntries)
    const autoCalibrationEntry = findAutoCalibrationEntry(normalizedEntries)
    const dataFolderName = findDataFolderName(normalizedEntries)

    setRecordingDirectoryHandle(directoryHandle ?? null)

    if (!sceneEntry || !configEntry || !dataFolderName) {
      showSelectionError(String(content.toastAutoSelectFailed))
      setPackagePickerKey((k) => k + 1)
      if (packagePickerRef.current) {
        packagePickerRef.current.value = ''
      }
      return
    }

    const dataFolderFiles = normalizedEntries
      .filter((entry) => entry.relativePath.split('/')[1] === dataFolderName)
      .map((entry) => entry.file)

    setRecordingFolderLabel(folderName)

    const dataTransfer = new DataTransfer()
    for (const file of dataFolderFiles) {
      dataTransfer.items.add(file)
    }

    const nextGazeFile = findGazeFile(dataTransfer.files)
    const nextEventsFile = findEventsFile(dataTransfer.files)

    if (!nextGazeFile) {
      showSelectionError(
        `${String(content.toastDataFolderMissingGazePre)}${dataFolderName}${String(content.toastDataFolderMissingGazeSuf)}`,
      )
      return
    }

    setVideoFile(sceneEntry.file)
    setConfigFile(configEntry.file)
    setGazeFile(nextGazeFile)
    setEventsFile(nextEventsFile)
    setInputFiles(videoInputRef.current, [sceneEntry.file])
    setInputFiles(configInputRef.current, [configEntry.file])
    setInputFiles(folderPickerRef.current, dataFolderFiles)
    setSelectedGazeFolderLabel(dataFolderName)

    // A new recording: drop the previous gaze targets and auto-calibration.
    setBiasPoints([])
    setIsPickingBiasTarget(false)
    manualGazeStartMsRef.current = 0
    let nextAutoCalibration: AutoCalibration | null = null
    if (autoCalibrationEntry) {
      try {
        nextAutoCalibration = parseAutoCalibration(
          await autoCalibrationEntry.file.text(),
        )
      } catch (error) {
        console.error('Failed to parse auto-calibration.json:', error)
        toast.error(content.toastAutoCalibrationLoadFailed, {
          description: error instanceof Error ? error.message : String(error),
        })
      }
    }
    setAutoCalibration(nextAutoCalibration)
    setAutoCalibrationFile(
      nextAutoCalibration ? (autoCalibrationEntry?.file ?? null) : null,
    )
    setInputFiles(
      autoCalibrationInputRef.current,
      nextAutoCalibration && autoCalibrationEntry
        ? [autoCalibrationEntry.file]
        : [],
    )

    if (adjustmentsEntry) {
      setAdjustmentsConfigFile(adjustmentsEntry.file)
      setInputFiles(adjustmentsInputRef.current, [adjustmentsEntry.file])
      try {
        const adjustments = await readAdjustmentsConfig(adjustmentsEntry.file)
        applyAdjustmentsConfig(adjustments)
        toast.success(content.toastAdjustmentsLoaded, {
          description: content.toastAdjustmentsLoadedFromFolder,
        })
      } catch (error) {
        console.error('Failed to parse adjustments-config.json:', error)
        toast.error(content.toastAdjustmentsLoadFailed, {
          description: content.toastAdjustmentsLoadFailedFromFolder,
        })
      }
    }

    // Applied after the adjustments, so its gaze start time wins.
    if (nextAutoCalibration) {
      applyAutoCalibration(nextAutoCalibration, sceneEntry.file.name)
    }

    if (directoryHandle) {
      try {
        const dataDirectoryHandle =
          await directoryHandle.getDirectoryHandle(dataFolderName)
        setEventsDirectoryHandle(dataDirectoryHandle)
      } catch {
        setEventsDirectoryHandle(null)
      }
    } else {
      setEventsDirectoryHandle(null)
    }
  }

  // Negative values are allowed: the Neon recording started before the video.
  const setGazeStartTime = (nextGazeStartMs: number) => {
    setGazeStartTimeInStore(Math.round(nextGazeStartMs))
  }

  const setCurrentTimeAsGazeStart = () => {
    if (videoRef.current) {
      setGazeStartTime(videoRef.current.currentTime * 1000)
    }
  }

  const recomputeGazeStartMs = () => {
    const minInput = document.getElementById('m-gst') as HTMLInputElement
    const secInput = document.getElementById('s-gst') as HTMLInputElement
    const msInput = document.getElementById('ms-gst') as HTMLInputElement
    const minutes = parseInt(minInput.value) || 0
    const seconds = parseInt(secInput.value) || 0
    const milliseconds = parseInt(msInput.value) || 0
    const totalMs = minutes * 60 * 1000 + seconds * 1000 + milliseconds
    setGazeStartTime(gazeStartSign * totalMs)
  }

  const shiftGazeStartByFrame = (direction: 1 | -1) => {
    setGazeStartTime(gazeStartMs + direction * frameDurationMs)
  }

  const handleOffsetInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { id, value } = e.currentTarget

    if (value === '' || value === '-' || value.endsWith('.')) {
      return
    }

    const numericValue = Number(value)
    if (!Number.isFinite(numericValue)) {
      return
    }

    const nextValue = parseFloat(formatTruncatedDecimals(numericValue, 2))

    if (id === 'x-translate-offset') {
      setTranslationOffset('x', nextValue)
      return
    }
    if (id === 'y-translate-offset') {
      setTranslationOffset('y', nextValue)
      return
    }
    if (id === 'z-translate-offset') {
      setTranslationOffset('z', nextValue)
      return
    }
    if (id === 'x-rotation-offset') {
      setRotationOffset('x', nextValue)
      return
    }
    if (id === 'y-rotation-offset') {
      setRotationOffset('y', nextValue)
      return
    }
    if (id === 'z-rotation-offset') {
      setRotationOffset('z', nextValue)
    }
  }

  const handleOffsetInputBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const { id } = e.currentTarget

    if (id === 'x-translate-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.translationMm.x,
        2,
      )
      return
    }
    if (id === 'y-translate-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.translationMm.y,
        2,
      )
      return
    }
    if (id === 'z-translate-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.translationMm.z,
        2,
      )
      return
    }
    if (id === 'x-rotation-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.rotationDeg.x,
        2,
      )
      return
    }
    if (id === 'y-rotation-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.rotationDeg.y,
        2,
      )
      return
    }
    if (id === 'z-rotation-offset') {
      e.currentTarget.value = formatTruncatedDecimals(
        sensorOffsets.rotationDeg.z,
        2,
      )
    }
  }

  const handleConfigSave = async () => {
    if (!configFile) {
      return
    }

    try {
      const modifiedConfigFile = await saveModifiedConfigFile(
        configFile,
        sensorOffsets,
        recordingDirectoryHandle,
      )
      setConfigFile(modifiedConfigFile)
      setInputFiles(configInputRef.current, [modifiedConfigFile])
      toast.success(content.toastConfigSaved, {
        description: content.toastConfigSavedDesc,
      })
    } catch (error) {
      console.error('Failed to save config_modified.json:', error)
    }
  }

  const handleConfigReset = async () => {
    if (!configFile) {
      return
    }
    try {
      const offsets = await readConfigOffsets(configFile)
      setSensorOffsets(offsets)
      toast.success(content.toastConfigReset, {
        description: content.toastConfigResetDesc,
      })
    } catch (error) {
      console.error('Failed to parse config.json offsets:', error)
      toast.error(content.toastConfigResetFailed, {
        description: content.toastConfigResetFailedDesc,
      })
    }
  }

  const handleGazeOffset2dChange =
    (axis: 'x' | 'y') => (e: React.ChangeEvent<HTMLInputElement>) => {
      const { value } = e.currentTarget

      if (value === '' || value === '-' || value.endsWith('.')) {
        return
      }

      const numericValue = Number(value)
      if (!Number.isFinite(numericValue)) {
        return
      }

      const nextValue = parseFloat(formatTruncatedDecimals(numericValue, 2))
      setGazeOffset2d((current) => ({
        ...current,
        [axis]: nextValue,
      }))
    }

  const handleGazeOffset2dBlur =
    (axis: 'x' | 'y') => (e: React.FocusEvent<HTMLInputElement>) => {
      e.currentTarget.value = formatTruncatedDecimals(gazeOffset2d[axis], 2)
    }

  const applyAdjustmentsConfig = (adjustments: AdjustmentsConfigFile) => {
    manualGazeStartMsRef.current = adjustments.gazeStartTimeMs
    setGazeStartTime(adjustments.gazeStartTimeMs)
    setBiasPoints(adjustments.gazeBias?.points ?? [])
    setGazeOffset2d({
      x: adjustments.gazeOffset2d.x,
      y: adjustments.gazeOffset2d.y,
    })
    setRadius(adjustments.gazeVisualizerStyle.radius)
    setStroke(adjustments.gazeVisualizerStyle.stroke)
    setColor(adjustments.gazeVisualizerStyle.color)
  }

  const handleAdjustmentsUpload = async (file: File) => {
    try {
      const adjustments = await readAdjustmentsConfig(file)
      applyAdjustmentsConfig(adjustments)
      setAdjustmentsConfigFile(file)
      setInputFiles(adjustmentsInputRef.current, [file])
      toast.success(content.toastAdjustmentsLoaded, {
        description: content.toastAdjustmentsLoadedDesc,
      })
    } catch (error) {
      console.error('Failed to parse adjustments-config.json:', error)
      toast.error(content.toastAdjustmentsLoadFailed, {
        description: content.toastAdjustmentsLoadFailedDesc,
      })
      if (adjustmentsInputRef.current) {
        adjustmentsInputRef.current.value = ''
      }
      setAdjustmentsConfigFile(null)
    }
  }

  const applyAutoCalibration = (auto: AutoCalibration, videoName: string) => {
    if (isAutoCalibrationEnabled) {
      setGazeStartTime(auto.gazeStartTimeMs)
    }
    // Project with the intrinsics the tool used. Only replace the FOV
    // estimate: a frustum calibration the user chose stays.
    const autoIntrinsics = auto.intrinsics
    const matchingCalibration =
      autoIntrinsics && selectedFrustumName === FOV_ESTIMATE_VALUE
        ? frustumOptions.find((option) =>
            intrinsicsMatch(option.intrinsics, autoIntrinsics),
          )
        : undefined
    if (matchingCalibration) {
      setSelectedFrustumName(matchingCalibration.name)
    }
    const isOtherVideo = Boolean(
      auto.videoName && videoName && auto.videoName !== videoName,
    )
    if (isOtherVideo) {
      toast.warning(content.toastAutoCalibrationLoaded, {
        description: `${String(content.toastAutoCalibrationOtherVideo)} ${auto.videoName}`,
      })
      return
    }
    toast.success(content.toastAutoCalibrationLoaded, {
      description: matchingCalibration
        ? `${String(content.toastAutoCalibrationLoadedDesc)} ${String(content.toastAutoCalibrationIntrinsics)} ${matchingCalibration.name}`
        : content.toastAutoCalibrationLoadedDesc,
    })
  }

  const handleAutoCalibrationUpload = async (file: File) => {
    try {
      const auto = parseAutoCalibration(await file.text())
      if (!isAutoCalibrationActive) {
        manualGazeStartMsRef.current = gazeStartMs
      }
      setAutoCalibration(auto)
      setAutoCalibrationFile(file)
      applyAutoCalibration(auto, videoFile?.name ?? '')
    } catch (error) {
      console.error('Failed to parse auto-calibration.json:', error)
      toast.error(content.toastAutoCalibrationLoadFailed, {
        description: error instanceof Error ? error.message : String(error),
      })
      if (autoCalibrationInputRef.current) {
        autoCalibrationInputRef.current.value = ''
      }
    }
  }

  const handleAutoCalibrationToggle = (enabled: boolean) => {
    setIsAutoCalibrationEnabled(enabled)
    if (!autoCalibration || enabled === isAutoCalibrationEnabled) {
      return
    }
    if (enabled) {
      manualGazeStartMsRef.current = gazeStartMs
      setGazeStartTime(autoCalibration.gazeStartTimeMs)
    } else {
      setGazeStartTime(manualGazeStartMsRef.current)
    }
  }

  const handleBiasTargetPick = (point: GazeBiasPoint) => {
    setBiasPoints((points) => [...points, point])
    setIsPickingBiasTarget(false)
  }

  const biasSummary = (() => {
    if (biasPoints.length === 0) {
      return String(content.gazeBiasNone)
    }
    if (!biasSolution) {
      return String(content.gazeBiasUnsolved)
    }
    const { pitchDeg, yawDeg } = biasSolution.bias
    const horizontal = `${Math.abs(yawDeg).toFixed(1)}° ${String(yawDeg >= 0 ? content.gazeBiasRight : content.gazeBiasLeft)}`
    const vertical = `${Math.abs(pitchDeg).toFixed(1)}° ${String(pitchDeg >= 0 ? content.gazeBiasUp : content.gazeBiasDown)}`
    const residuals = biasSolution.residualsPx
    const rms = Math.sqrt(
      residuals.reduce((sum, r) => sum + r * r, 0) / residuals.length,
    )
    const spread = residuals.length > 1 ? `, RMS ${rms.toFixed(0)} px` : ''
    const unit =
      biasPoints.length === 1 ? content.gazeBiasTarget : content.gazeBiasTargets
    return `${horizontal}, ${vertical} (${biasPoints.length} ${String(unit)}${spread})`
  })()

  const handleAdjustmentsSave = async () => {
    const adjustmentsConfig: AdjustmentsConfigFile = {
      gazeStartTimeMs: gazeStartMs,
      gazeOffset2d,
      gazeVisualizerStyle: {
        radius,
        stroke,
        color,
      },
      gazeBias: {
        points: biasPoints,
        pitchDeg: biasSolution?.bias.pitchDeg,
        yawDeg: biasSolution?.bias.yawDeg,
      },
    }

    try {
      await saveAdjustmentsConfigFile(
        adjustmentsConfig,
        recordingDirectoryHandle,
      )
      toast.success(content.toastAdjustmentsSaved, {
        description: content.toastAdjustmentsSavedDesc,
      })
    } catch (error) {
      console.error('Failed to save adjustments-config.json:', error)
      toast.error(content.toastSaveFailed, {
        description: content.toastSaveFailedDesc,
      })
    }
  }

  // Available frustum calibrations: bundled presets + user uploads.
  const frustumOptions = React.useMemo(
    () => [...PRESET_FRUSTUM_CALIBRATIONS, ...uploadedCalibrations],
    [uploadedCalibrations],
  )
  const selectedCalibration =
    frustumOptions.find((c) => c.name === selectedFrustumName) ?? null
  const calibratedIntrinsics = selectedCalibration?.intrinsics ?? null
  const autoIntrinsics = autoCalibration?.intrinsics ?? null
  const isAutoIntrinsicsMismatch = Boolean(
    isAutoCalibrationActive &&
    autoIntrinsics &&
    !(
      calibratedIntrinsics &&
      intrinsicsMatch(calibratedIntrinsics, autoIntrinsics)
    ),
  )

  const handleFrustumUpload = (file: File) => {
    const reader = new FileReader()
    reader.onload = (e) => {
      try {
        const calibration = parseFrustumCalibrationFile(
          e.target?.result as string,
        )
        const next = saveUploadedFrustumCalibration(calibration)
        setUploadedCalibrations(next)
        setSelectedFrustumName(calibration.name)
        toast.success(content.toastFrustumLoaded, {
          description: content.toastFrustumLoadedDesc,
        })
      } catch (error) {
        console.error('Failed to parse frustum calibration file:', error)
        toast.error(content.toastFrustumLoadFailed, {
          description: error instanceof Error ? error.message : String(error),
        })
      }
    }
    reader.readAsText(file)
  }

  const sectionLabelClassName = 'text-sm font-medium'
  const sectionContentClassName = 'flex flex-col gap-2'
  const isExportBusy =
    videoExportState.status === 'preparing' ||
    videoExportState.status === 'exporting' ||
    videoExportState.status === 'saving'
  const canExportVideo =
    Boolean(videoFile && gazeFile && configFile && exportGazeVideo) &&
    !isExportBusy
  const exportButtonLabel =
    videoExportState.status === 'preparing'
      ? content.exportPreparing
      : videoExportState.status === 'exporting'
        ? `${String(content.exportInProgress)} ${videoExportState.progress}%`
        : videoExportState.status === 'saving'
          ? content.exportSaving
          : content.exportGazeVideo
  const exportStatusMessage =
    videoExportState.status === 'success'
      ? content.exportSuccess
      : videoExportState.status === 'error'
        ? videoExportState.errorMessage
        : videoExportState.statusMessage
          ? videoExportState.statusMessage
          : !videoFile || !gazeFile || !configFile
            ? content.exportLoadFilesHint
            : content.exportUsesSettings

  React.useEffect(() => {
    const updateOffsetInputValues = async () => {
      if (!configFile) {
        return
      }

      try {
        const offsets = await readConfigOffsets(configFile)
        setSensorOffsets(offsets)
      } catch (error) {
        console.error('Failed to parse config.json offsets:', error)
      }
    }

    void updateOffsetInputValues()
  }, [configFile, setSensorOffsets])

  React.useEffect(() => {
    if (!videoFile || !gazeFile || !configFile) {
      setVideoExportState(createVideoExportState('idle'))
      setExportGazeVideo(null)
    }
  }, [configFile, gazeFile, videoFile])

  React.useEffect(() => {
    if (
      exportGazeVideo &&
      videoExportState.status === 'error' &&
      videoExportState.errorMessage ===
        'Load the scene video metadata before exporting.'
    ) {
      setVideoExportState(createVideoExportState('idle'))
    }
  }, [exportGazeVideo, videoExportState.errorMessage, videoExportState.status])

  // Load user-uploaded calibrations from localStorage on mount.
  React.useEffect(() => {
    setUploadedCalibrations(listUploadedFrustumCalibrations())
  }, [])

  return (
    <div className="flex justify-between items-start min-h-screen my-4 pt-12">
      <div
        id="video-div"
        className="flex items-center justify-center h-full flex-1"
      >
        {gazeFile && videoFile && configFile ? (
          <VideoPlayer
            videoRef={videoRef}
            gazeDataFile={gazeFile}
            recordingLabel={recordingFolderLabel}
            videoFile={videoFile}
            xrConfigFile={configFile}
            fovHorizontalDeg={fovHorizontalDeg}
            sensorOffsets={sensorOffsets}
            gazeOffset2d={gazeOffset2d}
            circleConfig={{ stroke, radius, color }}
            isSavingEvents={isSavingEvents}
            calibratedIntrinsics={calibratedIntrinsics ?? undefined}
            rotationSegments={
              isAutoCalibrationActive ? autoCalibration?.segments : undefined
            }
            gazeTimeScale={activeGazeTimeScale}
            biasPoints={biasPoints}
            isPickingBiasTarget={isPickingBiasTarget}
            onBiasTargetPick={handleBiasTargetPick}
            onBiasSolved={setBiasSolution}
            onGazeOriginChange={setGazeOriginNs}
            onFrameDurationChange={(frameDurationSeconds) => {
              if (frameDurationSeconds > 0) {
                setFrameDurationMs(frameDurationSeconds * 1000)
              }
            }}
            onExportReady={handleExportReady}
            onExportStateChange={setVideoExportState}
          />
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookXIcon />
              </EmptyMedia>
              <EmptyTitle>{content.noData}</EmptyTitle>
              <EmptyDescription>{content.chooseFiles}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
      <div
        id="settings-div"
        className="flex flex-col align-top gap-2 p-5 mx-5 border h-max w-96 rounded-lg"
      >
        <Accordion type="multiple">
          <AccordionItem value="setup">
            <AccordionTrigger className="text-lg font-semibold">
              {content.setup}
            </AccordionTrigger>
            <AccordionContent className={sectionContentClassName}>
              <Label
                className={sectionLabelClassName}
                htmlFor="recording-folder-upload"
              >
                {content.recordingFolder}
              </Label>
              <FolderPicker
                key={packagePickerKey}
                inputRef={packagePickerRef}
                buttonLabel={String(content.chooseFolderButton)}
                placeholder={String(content.chooseRecordingFolderPlaceholder)}
                onPick={(files, folderName, directoryHandle, entries) => {
                  void handlePackageFolderPick(
                    files,
                    folderName,
                    directoryHandle,
                    entries,
                  )
                }}
              />

              <div
                id="setup-specifics"
                className="flex flex-col gap-2 p-4 border-2 border-accent rounded-md"
              >
                <Label className={'text-xs'} htmlFor="xr-file-upload">
                  {content.xrVideoLabel}
                </Label>
                <Input
                  ref={videoInputRef}
                  id="xr-file-upload"
                  type="file"
                  className="text-muted-foreground"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) {
                      setVideoFile(file)
                    }
                  }}
                />
                <Label className={'text-xs'} htmlFor="neon-gaze-upload">
                  {content.neonGazeData}
                </Label>
                <FolderPicker
                  key={folderPickerKey}
                  inputRef={folderPickerRef}
                  selectedLabel={selectedGazeFolderLabel}
                  onPick={handleGazeFolderPick}
                />
              </div>
              <div className="flex w-full items-center justify-between">
                <Label
                  className={sectionLabelClassName}
                  htmlFor="recording-fov"
                >
                  {content.projectorSettings}
                </Label>
                <div className="flex space-x-2">
                  <Button
                    id="config-reset"
                    variant={'outline'}
                    size={'icon'}
                    title={String(content.resetConfigTitle)}
                    disabled={!configFile}
                    onClick={() => {
                      void handleConfigReset()
                    }}
                  >
                    <HistoryIcon className="h-2 w-2" />
                  </Button>
                  <Button
                    id="config-save"
                    variant={'outline'}
                    size={'icon'}
                    title={String(content.saveConfigTitle)}
                    disabled={!configFile}
                    onClick={() => {
                      void handleConfigSave()
                    }}
                  >
                    <SaveIcon className="h-2 w-2" />
                  </Button>
                </div>
              </div>
              <div
                id="projector-settings"
                className="flex flex-col gap-2 p-4 border-2 border-accent rounded-md"
              >
                <div
                  id="recording-mode-select-wrapper"
                  className="flex justify-between"
                >
                  <div
                    id="recording-mode-selection"
                    className="flex flex-col justify-start items-start gap-2"
                  >
                    <Label className="text-xs " htmlFor="recording-mode-select">
                      {content.recordingMode}
                    </Label>
                    <Select
                      value={selectedFrustumName}
                      onValueChange={setSelectedFrustumName}
                    >
                      <SelectTrigger
                        id="recording-mode-select"
                        className="h-8 text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent id="recording-mode-select-content">
                        <SelectItem value={FOV_ESTIMATE_VALUE}>
                          {content.usingFovEstimate}
                        </SelectItem>
                        {frustumOptions.map((calibration) => (
                          <SelectItem
                            key={calibration.name}
                            value={calibration.name}
                          >
                            {calibration.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <Button
                    id="recording-frustum-upload"
                    variant={'outline'}
                    size={'icon'}
                    title={String(content.uploadFrustumCalibrationTitle)}
                    onClick={() => frustumUploadInputRef.current?.click()}
                  >
                    <FileUpIcon className="h-2 w-2" />
                  </Button>
                  <input
                    ref={frustumUploadInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) {
                        handleFrustumUpload(file)
                      }
                      e.target.value = ''
                    }}
                  />
                </div>
                {selectedCalibration ? (
                  <Badge
                    variant="secondary"
                    className="text-xs w-fit text-green-700 dark:text-green-400"
                  >
                    {content.calibratedIntrinsicsLoaded}{' '}
                    {`(${String(content.meanError)}: ${selectedCalibration.meanReprojectionError.toFixed(1)} px)`}
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="text-xs w-fit text-muted-foreground"
                  >
                    {content.usingFovEstimate}
                  </Badge>
                )}
                <Label className={'text-xs'} htmlFor="calibration-file-upload">
                  {content.calibrationFile}
                </Label>
                <Input
                  ref={configInputRef}
                  id="calibration-file-upload"
                  type="file"
                  className="text-muted-foreground"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) {
                      setConfigFile(file)
                    }
                  }}
                />
                <Label className="text-sm" htmlFor="recording-fov">
                  {content.horizontalFov}
                </Label>
                <SliderNumberInput
                  id="recording-fov"
                  value={fovHorizontalDeg}
                  onValueChange={setFovHorizontalDeg}
                  sliderTitle={String(content.fovSliderHint)}
                  min={45}
                  max={120}
                />
                <Label
                  className={sectionLabelClassName}
                  htmlFor="sensor-offsets"
                >
                  {content.sensorOffsets}
                </Label>
                <Label className="text-sm" htmlFor="sensor-translation-offsets">
                  {content.translationMm}
                </Label>
                <div
                  id="sensor-translation-offsets"
                  className="flex flex-row items-center justify-center gap-2 text-xs"
                >
                  x
                  <Input
                    ref={xTranslateOffsetRef}
                    id="x-translate-offset"
                    type="number"
                    value={sensorOffsets.translationMm.x}
                    step="0.1"
                    min={-50}
                    max={50}
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                  y
                  <Input
                    ref={yTranslateOffsetRef}
                    id="y-translate-offset"
                    type="number"
                    value={sensorOffsets.translationMm.y}
                    step="0.1"
                    min={-50}
                    max={50}
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                  z
                  <Input
                    ref={zTranslateOffsetRef}
                    id="z-translate-offset"
                    type="number"
                    value={sensorOffsets.translationMm.z}
                    step="0.1"
                    min={-50}
                    max={50}
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                </div>
                <Label className="text-sm" htmlFor="sensor-rotation-offsets">
                  {content.rotationDeg}
                </Label>
                <div
                  id="sensor-rotation-offsets"
                  className="flex flex-row items-center justify-center gap-2 text-xs"
                >
                  x
                  <Input
                    ref={xRotationOffsetRef}
                    id="x-rotation-offset"
                    type="number"
                    disabled={isAutoCalibrationActive}
                    value={sensorOffsets.rotationDeg.x}
                    min={0}
                    max={360}
                    step="0.01"
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                  y
                  <Input
                    ref={yRotationOffsetRef}
                    id="y-rotation-offset"
                    type="number"
                    disabled={isAutoCalibrationActive}
                    value={sensorOffsets.rotationDeg.y}
                    min={0}
                    max={360}
                    step="0.01"
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                  z
                  <Input
                    ref={zRotationOffsetRef}
                    id="z-rotation-offset"
                    type="number"
                    disabled={isAutoCalibrationActive}
                    value={sensorOffsets.rotationDeg.z}
                    min={0}
                    max={360}
                    step="0.01"
                    className="h-8 w-18 text-xs p-1.5"
                    onChange={handleOffsetInputChange}
                    onBlur={handleOffsetInputBlur}
                  />
                </div>
                {isAutoCalibrationActive ? (
                  <p className="text-xs text-muted-foreground">
                    {content.rotationFromAutoCalibration}
                  </p>
                ) : null}
              </div>
              <Label
                className={sectionLabelClassName}
                htmlFor="auto-calibration-upload"
              >
                {content.autoCalibration}
              </Label>
              <div
                id="auto-calibration"
                className="flex flex-col gap-2 p-4 border-2 border-accent rounded-md"
              >
                <Input
                  ref={setAutoCalibrationInputElement}
                  id="auto-calibration-upload"
                  type="file"
                  accept=".json,application/json"
                  className="text-muted-foreground"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) {
                      void handleAutoCalibrationUpload(file)
                    }
                  }}
                />
                {autoCalibration ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <label className="flex items-center gap-2 text-xs">
                        <input
                          id="auto-calibration-enabled"
                          type="checkbox"
                          checked={isAutoCalibrationEnabled}
                          onChange={(e) =>
                            handleAutoCalibrationToggle(e.target.checked)
                          }
                        />
                        {content.useAutoCalibration}
                      </label>
                      <Badge
                        variant="outline"
                        className={
                          autoCalibration.warnings.length
                            ? 'text-xs text-amber-700 dark:text-amber-400'
                            : 'text-xs text-green-700 dark:text-green-400'
                        }
                      >
                        {autoCalibration.warnings.length
                          ? content.autoStatusCheck
                          : content.autoStatusOk}
                      </Badge>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                      <dt className="text-muted-foreground">
                        {content.autoSyncLabel}
                      </dt>
                      <dd>
                        {(autoCalibration.gazeStartTimeMs / 1000).toFixed(3)} s
                        {Number.isFinite(autoCalibration.syncCorrelation)
                          ? ` (r = ${autoCalibration.syncCorrelation.toFixed(2)})`
                          : ''}
                      </dd>
                      <dt className="text-muted-foreground">
                        {content.autoDriftLabel}
                      </dt>
                      <dd>{autoCalibration.driftPpm.toFixed(1)} ppm</dd>
                      <dt className="text-muted-foreground">
                        {content.autoRotationLabel}
                      </dt>
                      <dd className="flex flex-col">
                        {autoCalibration.segments.map((segment) => (
                          <span key={segment.startSeconds}>
                            {autoCalibration.segments.length > 1
                              ? `${segment.startSeconds.toFixed(0)}–${segment.endSeconds.toFixed(0)} s: `
                              : ''}
                            {`(${formatDegrees(segment.rotationDeg.x)}, ${formatDegrees(segment.rotationDeg.y)}, ${formatDegrees(segment.rotationDeg.z)})°`}
                          </span>
                        ))}
                      </dd>
                    </dl>
                    {isAutoIntrinsicsMismatch ? (
                      <p
                        id="auto-intrinsics-mismatch"
                        className="text-xs text-amber-700 dark:text-amber-400"
                      >
                        {content.autoIntrinsicsMismatch}
                      </p>
                    ) : null}
                    {autoCalibration.warnings.length ? (
                      <ul className="list-disc pl-4 text-xs text-amber-700 dark:text-amber-400">
                        {autoCalibration.warnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {content.autoCalibrationHint}
                  </p>
                )}
              </div>
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="adjust">
            <AccordionTrigger className="text-lg font-semibold">
              {content.adjustments}
            </AccordionTrigger>
            <AccordionContent className={sectionContentClassName}>
              <Label
                className={sectionLabelClassName}
                htmlFor="adjustments-file-upload"
              >
                {content.adjustmentsMetadata}
              </Label>
              <div className="flex w-full items-center gap-2 justify-between">
                <Input
                  ref={setAdjustmentsInputElement}
                  id="adjustments-file-upload"
                  type="file"
                  className="text-muted-foreground"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) {
                      void handleAdjustmentsUpload(file)
                    }
                  }}
                />
                <Button
                  id="save-adjustment-btn"
                  size="icon"
                  variant="outline"
                  title={String(content.saveAdjustmentsTitle)}
                  disabled={!configFile}
                  onClick={() => {
                    void handleAdjustmentsSave()
                  }}
                >
                  <SaveIcon className="h-4 w-4" />
                </Button>
              </div>
              <Label
                className={sectionLabelClassName}
                htmlFor="gaze-start-time"
              >
                {content.gazeStartTime}
              </Label>
              <div
                id="gaze-start-time"
                className="flex flex-row items-center gap-2"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  title={String(content.gazeBackOneFrame)}
                  onClick={() => shiftGazeStartByFrame(-1)}
                  disabled={!videoFile || !gazeFile || !configFile}
                >
                  <SkipBackIcon />
                </Button>
                {gazeStartSign < 0 ? (
                  <span
                    className="text-sm"
                    title="Neon started before the video"
                  >
                    −
                  </span>
                ) : null}
                <Input
                  id="m-gst"
                  type="number"
                  value={gazeStartMinutes}
                  placeholder="min"
                  disabled={!videoFile || !gazeFile}
                  min={0}
                  max={9999}
                  onChange={recomputeGazeStartMs}
                  className="w-18"
                />
                :
                <Input
                  id="s-gst"
                  type="number"
                  value={gazeStartSeconds}
                  placeholder="sec"
                  disabled={!videoFile || !gazeFile || !configFile}
                  min={0}
                  max={59}
                  onChange={recomputeGazeStartMs}
                  className="w-16"
                />
                :
                <Input
                  id="ms-gst"
                  type="number"
                  value={gazeStartMilliseconds}
                  placeholder="ms"
                  disabled={!videoFile || !gazeFile || !configFile}
                  min={0}
                  max={999}
                  onChange={recomputeGazeStartMs}
                  className="w-17"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  title={String(content.gazeForwardOneFrame)}
                  onClick={() => shiftGazeStartByFrame(1)}
                  disabled={!videoFile || !gazeFile || !configFile}
                >
                  <SkipForwardIcon />
                </Button>
              </div>
              <Button
                onClick={setCurrentTimeAsGazeStart}
                disabled={!videoFile || !gazeFile || !configFile}
                className="w-full"
              >
                {content.setCurrentTimeAsGazeStart}
              </Button>
              <Label
                className={sectionLabelClassName}
                htmlFor="player-gaze-offset"
              >
                {content.gazeOffset2d}
              </Label>
              <div
                id="player-gaze-offset"
                className="flex flex-row items-center gap-2 text-xs"
              >
                x
                <Input
                  id="x-2dgaze-offset"
                  value={gazeOffset2d.x}
                  type="number"
                  step="1"
                  className="h-8 w-22 text-xs p-1.5"
                  onChange={handleGazeOffset2dChange('x')}
                  onBlur={handleGazeOffset2dBlur('x')}
                />
                y
                <Input
                  id="y-2dgaze-offset"
                  value={gazeOffset2d.y}
                  type="number"
                  step="1"
                  className="h-8 w-22 text-xs p-1.5"
                  onChange={handleGazeOffset2dChange('y')}
                  onBlur={handleGazeOffset2dBlur('y')}
                />
              </div>
              <Label className={sectionLabelClassName} htmlFor="gaze-bias">
                {content.gazeBias}
              </Label>
              <div id="gaze-bias" className="flex flex-col gap-2">
                <p className="text-xs text-muted-foreground">
                  {content.gazeBiasHint}
                </p>
                <div className="flex flex-row items-center gap-2">
                  <Button
                    id="pick-gaze-target"
                    type="button"
                    size="sm"
                    variant={isPickingBiasTarget ? 'default' : 'outline'}
                    disabled={!videoFile || !gazeFile || !configFile}
                    onClick={() => setIsPickingBiasTarget((value) => !value)}
                  >
                    <CrosshairIcon />
                    {isPickingBiasTarget
                      ? content.pickingGazeTarget
                      : content.pickGazeTarget}
                  </Button>
                  <Button
                    id="clear-gaze-targets"
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={biasPoints.length === 0}
                    onClick={() => {
                      setBiasPoints([])
                      setIsPickingBiasTarget(false)
                    }}
                  >
                    {content.clearGazeTargets}
                  </Button>
                </div>
                <p id="gaze-bias-summary" className="text-xs">
                  {biasSummary}
                </p>
              </div>
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="export-gaze-video">
            <AccordionTrigger className="text-lg font-semibold">
              {content.exportGazeVideo}
            </AccordionTrigger>
            <AccordionContent className={sectionContentClassName}>
              <p className="text-sm text-muted-foreground">
                {content.exportDescription}
              </p>
              <Button
                disabled={!canExportVideo}
                onClick={() => {
                  void exportGazeVideo?.()
                }}
              >
                {exportButtonLabel}
              </Button>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-primary transition-[width]"
                  style={{ width: `${videoExportState.progress}%` }}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {exportStatusMessage}
              </p>
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="visualizer-style">
            <AccordionTrigger className="text-lg font-semibold">
              {content.gazeVisualizerStyle}
            </AccordionTrigger>
            <AccordionContent className={sectionContentClassName}>
              <Label className={sectionLabelClassName} htmlFor="gaze-radius">
                {content.radius}
              </Label>
              <SliderNumberInput
                id="gaze-radius"
                value={radius}
                onValueChange={setRadius}
                min={1}
                max={100}
              />
              <Label className={sectionLabelClassName} htmlFor="gaze-stroke">
                {content.strokeWidth}
              </Label>
              <SliderNumberInput
                id="gaze-stroke"
                value={stroke}
                onValueChange={setStroke}
                min={1}
                max={100}
              />
              <Label className={sectionLabelClassName} htmlFor="gaze-color">
                {content.color}
              </Label>
              <ColorPicker
                id="gaze-color"
                defaultValue={color}
                color={color}
                onChange={(v) => {
                  const c = Color(v)
                  setColor(c.hexa())
                }}
                className="max-w-sm h-70 rounded-md border bg-background p-4 shadow-sm"
              >
                <ColorPickerSelection />
                <div className="flex items-center gap-4">
                  <ColorPickerEyeDropper />
                  <div className="grid w-full gap-1">
                    <ColorPickerHue />
                    <ColorPickerAlpha />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <ColorPickerOutput />
                  <ColorPickerFormat />
                </div>
              </ColorPicker>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    </div>
  )
}
