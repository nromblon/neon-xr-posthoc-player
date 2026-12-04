# Auto-calibration

`autocal.py` calibrates a recording after the session. The participant does no calibration step. The tool writes `auto-calibration.json` into the recording folder, and the player applies it when it opens the folder.

Research tool, December 2026. It was tested only on the recordings in `Sample Data` (results below).

## What it recovers

1. **Time offset** between the Quest video and the Neon recording. It replaces the manual gaze start time (`gazeStartTimeMs`).
2. **Clock drift**: the Neon phone's clock runs at a slightly different rate from the headset's. Drift is given in ppm (parts per million). The sample recordings measured −17.6 to −45.0 ppm. At −43 ppm, gaze slips about 155 ms per hour of recording.
3. **Mount rotation**: the Neon module's orientation relative to the headset camera (`sensorCalibration.offset.rotation` in `config.json`). The tool fits one rotation per segment between detected reseats of the headset.

It cannot recover the **gaze bias**: the angle by which Neon's gaze misses a fixated target even when the geometry is right. Set the bias in the player with one click on a known fixation target (step 3 below).

## Use

1. Run the tool on the recording folder:

   ```
   python tools/auto-calibration/autocal.py "RECORDING_FOLDER"
   ```

   RECORDING_FOLDER is the folder the player opens. It holds the scene video (`scene*.mp4`), the Neon `data*` folder (`info.json`, `imu.csv`, `gaze.csv`) and `config.json`.
2. Open the folder in the player (Setup > Recording Folder). The player reads `auto-calibration.json` and sets the gaze start time, the clock drift and the mount rotation of each segment. If the Recording Mode is still "Using FOV estimate" and a preset matches the file's camera intrinsics, the player selects that preset.
3. Find a moment when the participant looks at a known point, for example a calibration target. Pause there. Click Adjustments > Gaze bias > Pick Target, then click the point in the video. The player solves the bias from the median gaze of the fixation at that moment. More points average out noise.
4. Save the adjustments. `adjustments-config.json` keeps the clicked points, and the player solves the bias again on the next load.

Clear "Use auto-calibration" to return to the manual gaze start time and the rotation in `config.json`. Saving the adjustments while auto-calibration is on stores the auto gaze start time in `adjustments-config.json`.

The run takes about a third of the video length. Most of it is the visual gyroscope. Dependencies: Python 3, numpy, scipy, PyAV (`av`) and Pillow. OpenCV is not needed.

| Option | Use |
| --- | --- |
| `--frustum FILE` | Frustum calibration JSON from the player. Default: the "MQ3 Left Eye 1:1" preset |
| `--intrinsics FX FY CX CY` | Camera intrinsics in pixels, instead of a file |
| `--video FILE`, `--neon DIR` | Inputs outside the standard folder layout |
| `--config FILE`, `--adjustments FILE` | Files to compare with. They only add a `comparison` section |
| `--out FILE` | Output path. Default: `RECORDING_FOLDER/auto-calibration.json` |
| `--cache FILE.npz` | Keeps the visual-gyroscope result for reruns |
| `--reseat-threshold DEG` | Smallest rotation change reported as a reseat. Default: 3° |
| `--no-reseats` | Fit one rotation for the whole recording |

Use the intrinsics of the recording's camera mode. The player's "Using FOV estimate" puts the principal point at the image centre (cy = 512 px instead of about 448 px). On the 11 Jun targets, that raised the error without a bias click from 5.9° to 12.1°. With one bias click, both settings gave 1.4–1.5°.

## Output

`auto-calibration.json` has the format `neon-xr-auto-calibration`, version 1.

| Field | Meaning |
| --- | --- |
| `sync.gazeStartTimeMs` | Video time of the first gaze sample. Negative when Neon started first |
| `sync.driftPpm` | Neon clock rate relative to the video clock, minus 1, in ppm. 0 when not applied |
| `sync.correlation`, `sync.nextPeakCorrelation` | Head-motion match at the chosen offset, and at the best other offset more than 1 s away |
| `sync.drift` | Drift fit: windows used, standard error, residual, and whether it was applied |
| `segments[]` | Per segment: `startSeconds`, `endSeconds` (video time) and `rotationDeg` (Unity Euler angles, as in `config.json`) |
| `rotation` | One rotation for the whole recording |
| `windows[]` | Rotation per 60 s window, to spot slippage |
| `comparison` | Differences from `config.json` and the manual gaze start time, when given |
| `inputs` | Video name and size, Neon recording, and the intrinsics used |
| `warnings[]`, `status` | `status` is `check` when there is a warning, else `ok` |

The player uses `sync.gazeStartTimeMs`, `sync.driftPpm`, `segments`, `inputs.video`, `inputs.intrinsics` and `warnings`.

### Warnings

- **No clear sync peak**: correlation below 0.6, or less than 0.2 above the next peak.
- **Neon starts before the video**: the gaze start time is negative. Check the sync.
- **Poor rotation fit**: median direction error above 4°, or a visual/IMU speed ratio more than 10% from 1. Check the intrinsics.
- **Possible reseat**: the time of a split between segments and the size of the rotation change.
- **Intrinsics size mismatch**: the intrinsics were made for another video size.

The sample recordings had a correlation of 0.81–1.00 and a next peak of 0.26–0.55.

## How it works

1. `visual_gyro.py` measures how fast the head turns from the headset video. It measures image shifts between frames in a grid of patches and fits the shifts to a camera rotation. This is a "visual gyroscope".
2. The Neon IMU (inertial measurement unit, the gyroscope in the module) measures the same head rotation.
3. **Sync**: the tool correlates the two rotation speeds at every offset with at least 30 s of overlap, by FFT cross-correlation. It then refines the 5 best peaks.
4. **Drift**: it measures the offset again in 120 s windows and fits a line through them. It applies the slope when at least 4 windows fit, the slope is more than 3 standard errors from 0, and it is below 500 ppm.
5. **Rotation**: it fits the rotation between the two angular-velocity signals with the Kabsch method [1] and outlier rejection. The IMU-to-scene-camera rotation is fixed at Rx(−102°), from the [Pupil Labs IMU transformations guide](https://docs.pupil-labs.com/alpha-lab/imu-transformations/). Combining the two gives the mount rotation.
6. **Reseats**: it splits the recording where two rotations fit much better than one. This is binary segmentation: find the best split, then repeat on each side. A split stays only if robust fits on both sides differ by at least 3° and each side has at least 120 s.

[1] W. Kabsch, "A solution for the best rotation to relate two sets of vectors", *Acta Crystallographica* A32 (1976) 922–923. https://doi.org/10.1107/S0567739476001873

## Checks

- **Synthetic reseats** (`test_reseat.py`): the script adds a known rotation to the IMU data after a set time, then runs the reseat search. Results on P2 (rotation added at 300 s) and the 9 Jan recording (at 250 s):
  - No split without an added rotation.
  - Changes of 4° or more: all 8 found, within 9 s (P2) and 2 s (9 Jan) of the true time.
  - Changes of 3°, the threshold: 3 of 4 found. Changes of 2°: 1 of 4 found.
  - The recovered change differed from the added one by 1.3° (P2) and 0.7–0.9° (9 Jan). The halves of these recordings differ by about that much without an added rotation.
- **Player code** (`check_player.ts`): the script projects gaze with the player's TypeScript modules and the tool's output, then scores it on the calibration targets. It reproduced the Python results below within 0.2°.
- **Unit tests**: `src/lib/*.test.ts` cover the Euler order, projection against Python reference values, gaze sampling, the bias solve and file parsing. Run `npm test`.

## Results on Sample Data

Wearer A is the same Neon wearer ID in every recording. P1 and P2 are two other participants on 14 Apr: P1 is the 17:11 recording, P2 the 17:33 recording.

### autocal.py

"Match / next peak" is the correlation of video and IMU rotation speed at the chosen offset, and at the best other offset.

| Recording | Gaze start | Match / next peak | Clock drift (ppm ± SE) | Mount rotation (x, y, z) | Status |
| --- | --- | --- | --- | --- | --- |
| A, 23 Mar, mrtk-offset | 14.620 s | 0.95 / 0.42 | −29.2 ± 5.6 | (6.4, 0.4, 0.8) | ok |
| A, 23 Mar, whiteboard | 6.288 s | 1.00 / 0.38 | not applied (2 windows) | (7.1, 0.7, 0.5) | ok |
| A, 7 Apr | 4.984 s | 0.93 / 0.36 | −17.6 ± 5.0 | (7.9, 0.2, 0.7) | ok |
| A, 8 Apr | 8.159 s | 0.89 / 0.55 | not applied (3 windows) | (7.3, 1.0, 0.9) | ok |
| A, 11 Jun | 5.082 s | 0.90 / 0.30 | −43.0 ± 0.9 | (8.7, 0.0, 0.8) | ok |
| A, 13 Apr | 105.793 s | 0.90 / 0.42 | not applied (3 windows) | (19.6, −1.7, 2.4) | ok |
| P1, 14 Apr | 8.833 s | 0.92 / 0.39 | −45.0 ± 3.0 | 0–448 s: (4.3, −0.9, 0.8); 448–890 s: (6.9, 0.6, 0.6) | check: possible reseat (3.0°) |
| P2, 14 Apr | 10.123 s | 0.94 / 0.26 | −40.6 ± 3.0 | (22.2, 0.4, −3.5) | ok |
| A, 9 Jan | 72.653 s | 0.81 / 0.38 | not significant (7 windows) | (12.8, 0.8, 0.4) | check: poor fit (5.8°, speed ratio 1.16) |

- The auto gaze start differed from the manual one by −111.5 ms (11 Jun), −167 ms (P1) and +995.5 ms (P2). Head motion matched better at the auto offset in all three: 0.90 vs 0.77 (11 Jun), 0.92 vs 0.74 (P1) and 0.94 vs 0.24 (P2).
- The 11 Jun drift fit had a residual of 0.16 ms over 4 windows.
- P1's split at 448 s is at the 3° threshold. I did not check whether the headset was reseated then.
- The 9 Jan recording is the only one at 59 fps. Its poor fit is unexplained (see the prototype notes below).

### Prototype: time offset and mount rotation

"Head-motion match" is the correlation of video and IMU rotation speed at the chosen offset. "—" means no `config.json` was compared.

| Session | Frame | Offset vs manual | Head-motion match, auto / manual | Auto mount rotation (x, y, z) | Saved `config.json` |
| --- | --- | --- | --- | --- | --- |
| A, 23 Mar, mrtk-offset | Quest 3 XR mount | no manual value | 0.95 | (6.5, 0.4, 0.8) | (5.8, 2.0, 0.4), ~20 Mar |
| A, 23 Mar, whiteboard | Quest 3 XR mount | no manual value | 1.00 | (7.1, 0.7, 0.5) | — |
| A, 7 Apr | Quest 3 XR mount | no manual value | 0.92 | (7.9, 0.1, 0.7) | — |
| A, 8 Apr | Quest 3 XR mount | no manual value | 0.89 | (7.2, 1.0, 0.9) | — |
| A, 11 Jun | Quest 3 XR mount | 100 ms | 0.90 / 0.78 | (8.7, 0.0, 0.9) | (4.7, 0.7, 1.5) |
| A, 13 Apr | Ready set go | no manual value | 0.90 | (19.5, −1.7, 2.5) | (13.2, 1.0, 3.2) |
| P1, 14 Apr | Ready set go | 144 ms | 0.92 / 0.74 | (6.5, 0.2, 0.7) | (1.5, 1.2, −8.4) |
| P2, 14 Apr | Ready set go | 1006 ms | 0.94 / 0.24 | (22.2, 0.3, −3.6) | (6, 0, 0), package default |

- The bootstrap SD of the auto rotation had a median of 0.2° and a maximum of 0.7° per axis.
- With the XR mount, wearer A's auto pitch (x) stayed within 6.5–8.7° over five sessions. With Ready set go, the three seatings gave 6.5°, 19.5° and 22.2°.
- The Neon XR package default is (6, 0, 0) ([`configDefaults.json`](https://github.com/pupil-labs/neon-xr/blob/main/com.pupil-labs.neon-xr.core/Runtime/Addressables/configDefaults.json)).
- The 9 Jan session (wearer A) aligned only with `LAG_RANGE=450`: Neon started 72 s into the video. Its fit was poor: direction error 5.7°, speed ratio 1.16, rotation (12.8, 0.9, 0.4). Its video is 1024×1024 like the others but runs at 59 fps instead of 30. The speed ratio points to a different field of view or bad frame timing. I did not check which.

Values in this table come from the prototype `align_imu.py`. They differ from `autocal.py` by 0.1° or less per axis, except P1, which `autocal.py` splits in two.

### Accuracy on the calibration targets

Three sessions show the PL_Calibration targets in the video. Each cell is the median angular error over the target fixations that fit one common rotation within 2.5°: 34 of 40 (23 Mar), 38 of 41 (11 Jun) and 37 of 40 (13 Apr).

| Session | Saved config | IMU only | IMU + 1 fixation | IMU + bias from other session | In-session fit |
| --- | --- | --- | --- | --- | --- |
| A, 23 Mar, XR mount | 5.3° | 7.4° | 0.8° | 1.8° | 0.6° |
| A, 11 Jun, XR mount | 2.0° | 5.9° | 1.4° | 1.8° | 1.0° |
| A, 13 Apr, Ready set go | 4.5° | 11.3° | 1.6° | 4.2–5.9° (other frame) | 1.0° |

- "IMU + 1 fixation" corrects the bias with one target fixation and scores the rest. Three fixations gave 0.8°, 1.2° and 1.3°.
- Reusing the other session's full calibration gave 3.9–4.0° within the XR mount, and 6.0–9.9° across frames.
- The residual bias for wearer A was 5.5–7° vertical with the XR mount and 10° with Ready set go.
- Wearer A's Neon Companion offset correction differed between sessions: (3.7, 58.5) px on 23 Mar, (−4.7, 44.1) px on 11 Jun and 13 Apr.
- P1 did not follow the targets: only 6 of 32 fixations agreed on one offset. P1's saved calibration has −8.4° roll; the IMU measures 0.7°.
- The saved 2D offset (0, −78) of 11 Jun raised the median error on all 41 targets from 2.0° to 5.7° with the frustum intrinsics.
- With `autocal.py` output and the player's code (`check_player.ts`, same 2.5° inlier rule), "IMU only" and "IMU + 1 fixation" were 7.3° / 0.9° (23 Mar), 5.9° / 1.3° (11 Jun) and 11.5° / 1.5° (13 Apr).

## Scripts

| Script | Purpose |
| --- | --- |
| `autocal.py` | Main tool: writes `auto-calibration.json` |
| `visual_gyro.py` | Visual gyroscope. `autocal.py` imports it |
| `align_helpers.py` | Rotation helpers (Unity Euler angles to and from the OpenCV frame) |
| `test_reseat.py` | Synthetic reseat test: `python test_reseat.py CACHE.npz NEON_DIR [T]` |
| `check_player.ts` | Scores the player's projection code on target runs |
| `export_target_runs.py` | Groups `find_targets.py` detections into runs for `check_player.ts` |
| `align_imu.py` | Prototype sync and rotation fit (±60 s scan; set `LAG_RANGE` in seconds for more) |
| `test_synthetic.py` | Checks `visual_gyro.py` on frames rendered from a known rotation |
| `find_targets.py` | Finds the blue PL_Calibration target in the video (scoring only) |
| `eval_targets.py`, `diag_targets.py`, `cross_session.py` | Score gaze projections against those targets |
| `euler_check.cjs` | Compares gl-matrix `fromEuler` with Unity's Euler order |
| `grab_frames.py` | Makes contact sheets of video frames |

Hardcoded values:

- `eval_targets.py` and `cross_session.py` use the 11 Jun frustum intrinsics `610.57 610.16 511.92 447.78` (`Sample Data/xr-mount_recording-frustum-calibration_2026-06-11/LeftEye-frustum.json`). They differ from the preset by about 1 px.
- `cross_session.py` reads `Sample Data` paths. It reads the intermediate files from the current folder.
- `euler_check.cjs` loads gl-matrix from this repo's `node_modules` by absolute path.

## Reproduce

### autocal.py and the player check

Run these from the repository root. Set `W` to an empty work folder. `--out` keeps the output out of `Sample Data`.

```bash
T=tools/auto-calibration
S="Sample Data"
J="$S/xr-mount_recording-frustum-calibration_2026-06-11"
M="$S/posthoc_mrtk-offset_square"
R="$S/posthoc_readysetgo_mrtk-and-hideye"
python $T/autocal.py "$J" --frustum "$J/LeftEye-frustum.json" --out $W/june11.json --cache $W/cache_june11.npz
python $T/autocal.py --video "$M/posthoc_mrtk-offset_square.mp4" --neon "$M/posthoc_mrtk-offset_square-f78f1583" --out $W/mrtkoffset.json --cache $W/cache_mrtkoffset.npz
python $T/autocal.py --video "$R/posthoc_readysetgo_mrtk-and-hideye.mp4" --neon "$R/2026-04-13_17-13-01-532f01d4" --out $W/rsg0413.json --cache $W/cache_rsg0413.npz
python $T/find_targets.py "$J/scene_com.oculus.vrshell-20260611-160921-0.mp4" $W/targets_june11.npy 55 175
python $T/find_targets.py "$M/posthoc_mrtk-offset_square.mp4" $W/targets_mrtkoffset.npy 60 245
python $T/find_targets.py "$R/posthoc_readysetgo_mrtk-and-hideye.mp4" $W/targets_rsg0413.npy 105 258
python $T/export_target_runs.py $W/runs.json june11=$W/targets_june11.npy mrtkoffset=$W/targets_mrtkoffset.npy rsg0413=$W/targets_rsg0413.npy
K="610.57 610.16 511.92 447.78"
npx tsx $T/check_player.ts $W/june11.json "$J/data_2026-06-11_16-09-26-75ad6642" "$J/config.json" $W/runs.json june11 $K
npx tsx $T/check_player.ts $W/mrtkoffset.json "$M/posthoc_mrtk-offset_square-f78f1583" "$J/config.json" $W/runs.json mrtkoffset $K
npx tsx $T/check_player.ts $W/rsg0413.json "$R/2026-04-13_17-13-01-532f01d4" "$J/config.json" $W/runs.json rsg0413 $K
```

`check_player.ts` takes the 11 Jun `config.json` for all three recordings. Only its mount position (0, 0, 12 mm) is used; the rotation comes from the tool. That matches the Python scoring.

`test_reseat.py` takes a cache from `autocal.py` and the Neon folder, for example `python $T/test_reseat.py $W/cache_rsg0413.npz "$R/2026-04-13_17-13-01-532f01d4" 200`.

### Prototype analysis

The intermediate files (`vg_*.npz`, `targets_*.npy`) are not saved here. Run these commands from an empty work folder. Set `S` to the `Sample Data` folder and `T` to this folder.

```bash
K="610.77 609.18 513.02 448.31"
M="$S/posthoc_mrtk-offset_square"
J="$S/xr-mount_recording-frustum-calibration_2026-06-11"
R="$S/posthoc_readysetgo_mrtk-and-hideye"
python "$T/visual_gyro.py" "$M/posthoc_mrtk-offset_square.mp4" vg_mrtkoffset.npz $K
python "$T/visual_gyro.py" "$J/scene_com.oculus.vrshell-20260611-160921-0.mp4" vg_june11.npz 610.57 610.16 511.92 447.78
python "$T/visual_gyro.py" "$R/posthoc_readysetgo_mrtk-and-hideye.mp4" vg_rsg0413.npz $K
python "$T/align_imu.py" vg_mrtkoffset.npz "$M/posthoc_mrtk-offset_square-f78f1583" "$S/[XR Config] posthoc-march20ish-calibration data/config.json"
python "$T/align_imu.py" vg_june11.npz "$J/data_2026-06-11_16-09-26-75ad6642" "$J/config.json" 5193
LAG_RANGE=200 python "$T/align_imu.py" vg_rsg0413.npz "$R/2026-04-13_17-13-01-532f01d4" "$S/[XR Config] posthoc_readysetgo_april13_calibration/config.json"
python "$T/find_targets.py" "$M/posthoc_mrtk-offset_square.mp4" targets_mrtkoffset.npy 60 245
python "$T/find_targets.py" "$J/scene_com.oculus.vrshell-20260611-160921-0.mp4" targets_june11.npy 55 175
python "$T/find_targets.py" "$R/posthoc_readysetgo_mrtk-and-hideye.mp4" targets_rsg0413.npy 105 258
python "$T/cross_session.py" with_rsg
python "$T/eval_targets.py" targets_june11.npy "$J/data_2026-06-11_16-09-26-75ad6642" vg_june11_aligned.npz "$J/config.json" "$J/adjustments-config.json"
```

The other sessions follow the same pattern with `$K`. The 14 Apr folder names contain the participants' names, so they are not listed here.

## Caveats

- Only wearer A has usable target data. P1 did not follow the targets. P2 was not scored.
- One fixation only works if the participant really looks at the known point.
- The cause of the gaze bias is unknown. Candidates: Neon's error under the headset, the nominal −102° IMU angle, and the eye's offset from the module.
- Scores are in the left-eye image with the player's 1 m depth plane. That favours fits made in the image.
- The reseat search was tested with synthetic rotations only. No sample recording has a documented reseat.
- Drift needs head motion spread over the recording. Recordings with few motion windows get no drift correction.
