"""Automatic post-hoc calibration for the Neon XR posthoc player.

From the headset scene video and the Neon recording (IMU and gaze), it recovers:

1. the time offset between the two recordings, as the player's gaze start time;
2. the clock drift between the Neon phone and the headset;
3. the Neon mount rotation (sensorCalibration.offset.rotation in config.json),
   one per segment between detected reseats of the headset.

It writes auto-calibration.json. The player loads that file from the recording
folder. It cannot recover the per-wearer gaze bias: set that in the player with
one fixation on a known point (Adjustments > Gaze bias).

Usage:
  python autocal.py RECORDING_FOLDER [--frustum FILE | --intrinsics FX FY CX CY]
  python autocal.py --video VIDEO --neon NEON_DIR --out FILE [options]

RECORDING_FOLDER is the folder the player opens. It holds the scene video
(scene*.mp4), the Neon data folder (data*) and config.json.
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from align_helpers import Rx, cv_to_unity_euler, unity_euler_to_cv  # noqa: E402

FORMAT = 'neon-xr-auto-calibration'
VERSION = 1
D2R = np.pi / 180
DEFAULT_FRUSTUM = HERE.parent.parent / 'src' / 'data' / 'frustum-calibrations' / 'q3_left-eye-square_intrinsics.json'
VIDEO_EXTENSIONS = {'.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm'}

# IMU frame -> Neon scene-camera frame (Pupil Labs, "IMU transformations").
R_IMU_SCENE = Rx(-102 * D2R)

# Visual-gyro samples that are used at all.
MIN_INLIERS = 12
MAX_RMS = 1.0
# Samples used for rotation fits: both rotation speeds above this.
MOTION_THRESHOLD = 15 * D2R
# Coarse sync grid, and the shortest overlap a sync candidate may have.
GRID_S = 0.05
MIN_OVERLAP_S = 30.0
# Reseat detection.
RESEAT_THRESHOLD_DEG = 3.0
MIN_SEGMENT_S = 120.0
MIN_SEGMENT_SAMPLES = 200
WINDOW_S = 60.0
# Clock drift between the headset and the Neon phone (applied when > 3 SE).
DRIFT_WINDOW_S = 120.0
MAX_DRIFT = 500e-6
# Quality thresholds (see README, "Warnings").
MIN_SYNC_CORR = 0.6
MIN_PEAK_MARGIN = 0.2
MAX_DIRECTION_ERROR_DEG = 4.0
MAX_SPEED_RATIO_ERROR = 0.1


# ---------------------------------------------------------------- rotations

def kabsch_h(H):
    """Rotation R maximising tr(R H). With H = sum(b a^T) it minimises sum |a - R b|^2.

    H may be a stack of 3x3 matrices.
    """
    U, _, Vt = np.linalg.svd(H)
    V = np.swapaxes(Vt, -1, -2)
    Ut = np.swapaxes(U, -1, -2)
    D = np.zeros(np.shape(H))
    D[..., 0, 0] = 1
    D[..., 1, 1] = 1
    D[..., 2, 2] = np.sign(np.linalg.det(V @ Ut))
    return V @ D @ Ut


def rot_angle_deg(Ra, Rb):
    c = (np.trace(Ra.T @ Rb) - 1) / 2
    return float(np.degrees(np.arccos(np.clip(c, -1, 1))))


def direction_errors_deg(a, b, R):
    """Angle between each a_i and R b_i."""
    rb = b @ R.T
    c = np.sum(a * rb, 1) / (np.linalg.norm(a, axis=1) * np.linalg.norm(rb, axis=1))
    return np.degrees(np.arccos(np.clip(c, -1, 1)))


def robust_rotation(a, b, iterations=5):
    """Kabsch fit that drops samples whose direction error is far above the median."""
    use = np.ones(len(a), bool)
    R = kabsch_h(b.T @ a)
    for _ in range(iterations):
        R = kabsch_h(b[use].T @ a[use])
        ang = direction_errors_deg(a[use], b[use], R)
        keep = ang < max(5.0, 3 * 1.4826 * np.median(ang))
        if keep.all():
            break
        idx = np.flatnonzero(use)
        use[idx[~keep]] = False
    R = kabsch_h(b[use].T @ a[use])
    ang = direction_errors_deg(a[use], b[use], R)
    speed_ratio = float(np.sum(np.linalg.norm(a[use], axis=1)) / np.sum(np.linalg.norm(b[use], axis=1)))
    return R, use, float(np.median(ang)), speed_ratio


def euler_dict(R_cam_imu):
    """Mount rotation as Unity Euler angles (deg), from the camera<-IMU rotation."""
    e = cv_to_unity_euler(R_cam_imu @ R_IMU_SCENE)
    return {'x': round(float(e[0]), 3), 'y': round(float(e[1]), 3), 'z': round(float(e[2]), 3)}


def bootstrap_sd(a, b, t, n_boot=200, block_s=10.0, seed=1):
    """Per-axis SD (deg) of the mount rotation over a 10 s block bootstrap."""
    blocks = np.floor((t - t.min()) / block_s).astype(int)
    labels = np.unique(blocks)
    if len(labels) < 3:
        return None
    members = [np.flatnonzero(blocks == lab) for lab in labels]
    rng = np.random.default_rng(seed)
    eul = []
    for _ in range(n_boot):
        sel = np.concatenate([members[i] for i in rng.integers(0, len(labels), len(labels))])
        eul.append(cv_to_unity_euler(kabsch_h(b[sel].T @ a[sel]) @ R_IMU_SCENE))
    sd = np.std(np.array(eul), axis=0)
    return {'x': round(float(sd[0]), 3), 'y': round(float(sd[1]), 3), 'z': round(float(sd[2]), 3)}


# ---------------------------------------------------------------- inputs

def find_inputs(folder: Path):
    """Pick the scene video, Neon data folder, config and adjustments like the player does."""
    files = [p for p in folder.iterdir() if p.is_file()]
    videos = [p for p in files if p.suffix.lower() in VIDEO_EXTENSIONS]
    scene = [p for p in videos if p.name.lower().startswith('scene')]
    if len(scene) == 1:
        video = scene[0]
    elif not scene and len(videos) == 1:
        video = videos[0]
    else:
        raise SystemExit(f'Cannot choose the scene video in {folder}: {[p.name for p in videos]}. Use --video.')

    def is_neon(p):
        return p.is_dir() and all((p / n).exists() for n in ('info.json', 'imu.csv', 'gaze.csv'))

    data = [p for p in folder.iterdir() if is_neon(p) and p.name.lower().startswith('data')]
    if len(data) != 1:
        data = [p for p in folder.iterdir() if is_neon(p)]
    if len(data) != 1:
        raise SystemExit(f'Cannot choose the Neon data folder in {folder}. Use --neon.')

    config = next((folder / n for n in ('config_modified.json', 'config.json', 'configDefaults.json')
                   if (folder / n).exists()), None)
    adjustments = folder / 'adjustments-config.json'
    return video, data[0], config, adjustments if adjustments.exists() else None


def load_neon(neon_dir: Path):
    info = json.loads((neon_dir / 'info.json').read_text(encoding='utf-8'))
    start_ns = int(info['start_time'])

    ts, gyro = [], []
    with open(neon_dir / 'imu.csv', newline='', encoding='utf-8') as fh:
        reader = csv.reader(fh)
        header = [h.strip() for h in next(reader)]
        i_ts = header.index('timestamp [ns]')
        i_g = [header.index(f'gyro {axis} [deg/s]') for axis in 'xyz']
        for row in reader:
            try:
                ts.append(int(row[i_ts]))
                gyro.append([float(row[i]) for i in i_g])
            except (ValueError, IndexError):
                continue
    ts = np.array(ts, dtype=np.int64)
    gyro = np.radians(np.array(gyro, dtype=float))
    order = np.argsort(ts, kind='stable')
    ts, gyro = ts[order], gyro[order]
    keep = np.concatenate([[True], np.diff(ts) > 0])
    ts, gyro = ts[keep], gyro[keep]
    tn = (ts - start_ns) / 1e9
    C = np.zeros_like(gyro)
    C[1:] = np.cumsum(0.5 * (gyro[1:] + gyro[:-1]) * np.diff(tn)[:, None], axis=0)

    # First gaze sample, by the player's rule: the earliest row with a finite
    # timestamp, azimuth and elevation.
    first_ns = None
    with open(neon_dir / 'gaze.csv', newline='', encoding='utf-8') as fh:
        reader = csv.reader(fh)
        header = [h.strip().lower() for h in next(reader)]
        i_ts, i_az, i_el = (header.index(k) for k in ('timestamp [ns]', 'azimuth [deg]', 'elevation [deg]'))
        for row in reader:
            try:
                t = int(row[i_ts])
                if not (np.isfinite(float(row[i_az])) and np.isfinite(float(row[i_el]))):
                    continue
            except (ValueError, IndexError):
                continue
            if first_ns is None or t < first_ns:
                first_ns = t
    if first_ns is None:
        raise SystemExit(f'No valid gaze samples in {neon_dir / "gaze.csv"}.')
    return {'start_ns': start_ns, 'tn': tn, 'C': C, 'gaze_first_ns': first_ns,
            'gaze_first_s': (first_ns - start_ns) / 1e9}


def load_intrinsics(args):
    if args.intrinsics:
        return np.array(args.intrinsics, dtype=float), 'command line', None
    path = Path(args.frustum) if args.frustum else DEFAULT_FRUSTUM
    data = json.loads(path.read_text(encoding='utf-8'))
    k = data['intrinsics']
    size = (data.get('videoWidth'), data.get('videoHeight'))
    return np.array([k['fx'], k['fy'], k['cx'], k['cy']], dtype=float), data.get('name', path.name), size


def run_visual_gyro(video: Path, K, cache: Path | None):
    if cache and cache.exists():
        d = dict(np.load(cache, allow_pickle=False))
        if np.allclose(d['intrinsics'], K) and str(d.get('video_name', '')) == video.name:
            print(f'Visual gyro: cached in {cache}')
            return d
    from visual_gyro import compute
    print(f'Visual gyro: {video.name} (about a third of the video length)')
    d = compute(video, *K, progress_every=60)
    print(f'  {d["n_frames"]} frames in {d["seconds"]:.0f} s')
    if cache:
        np.savez(cache, video_name=video.name, **{k: v for k, v in d.items() if k not in ('n_frames', 'seconds')})
    return d


# ---------------------------------------------------------------- alignment

def xcorr(a, b):
    """c[L] = sum_j a[j] b[j + L] for L = -(len(a)-1) .. len(b)-1, via FFT."""
    n = len(a) + len(b) - 1
    nfft = 1 << (n - 1).bit_length()
    c = np.fft.irfft(np.conj(np.fft.rfft(a, nfft)) * np.fft.rfft(b, nfft), nfft)
    lags = np.arange(-(len(a) - 1), len(b))
    return lags, c[lags % nfft]


class Aligner:
    """Pairs visual-gyro intervals with IMU interval means.

    Time model: neon_time = video_time + delta + drift * (video_time - t_ref),
    with neon_time in seconds from info.json start_time.
    """

    def __init__(self, vg, neon):
        self.t0, self.t1 = vg['t0'], vg['t1']
        self.tm = 0.5 * (self.t0 + self.t1)
        self.om = np.nan_to_num(vg['omega'])
        self.valid = (np.isfinite(vg['omega']).all(1) & (vg['n_inliers'] >= MIN_INLIERS)
                      & (vg['rms'] < MAX_RMS))
        self.mag = np.linalg.norm(self.om, axis=1)
        self.tn, self.C = neon['tn'], neon['C']
        self.drift, self.t_ref = 0.0, 0.0

    def imu_mean(self, delta, idx=slice(None)):
        a, b = self.t0[idx], self.t1[idx]
        lo = a + delta + self.drift * (a - self.t_ref)
        hi = b + delta + self.drift * (b - self.t_ref)
        out = np.stack([np.interp(hi, self.tn, self.C[:, k]) - np.interp(lo, self.tn, self.C[:, k])
                        for k in range(3)], 1) / (hi - lo)[:, None]
        inside = (lo >= self.tn[0]) & (hi <= self.tn[-1])
        return out, inside

    def mag_corr(self, delta):
        m_i, inside = self.imu_mean(delta)
        use = self.valid & inside
        if use.sum() < 200 or np.ptp(self.tm[use]) < min(MIN_OVERLAP_S, 0.5 * np.ptp(self.tm[self.valid])):
            return -1.0
        return float(np.corrcoef(self.mag[use], np.linalg.norm(m_i[use], axis=1))[0, 1])

    def motion_pairs(self, delta, idx=None):
        """Video and IMU angular velocities where both move fast enough."""
        idx = np.arange(len(self.t0)) if idx is None else idx
        m_i, inside = self.imu_mean(delta, idx)
        use = (self.valid[idx] & inside & (self.mag[idx] > MOTION_THRESHOLD)
               & (np.linalg.norm(m_i, axis=1) > MOTION_THRESHOLD))
        return idx[use], self.om[idx[use]], m_i[use]

    def misfit(self, delta, R=None, idx=None):
        """Median vector misfit |a - R b| (rad/s) and the rotation used."""
        sel, a, b = self.motion_pairs(delta, idx)
        if len(a) < 30:
            return np.inf, R
        if R is None:
            R = kabsch_h(b.T @ a)
        return float(np.median(np.linalg.norm(a - b @ R.T, axis=1))), R

    def coarse_scan(self):
        """Pearson correlation of rotation speeds at every offset with enough overlap (FFT)."""
        h = GRID_S
        v = self.valid
        g0 = np.floor(self.tm[v].min() / h) * h
        cell = np.round((self.tm[v] - g0) / h).astype(int)
        count = np.bincount(cell).astype(float)
        x = np.bincount(cell, weights=self.mag[v]) / np.maximum(count, 1)
        m = (count > 0).astype(float)

        gi = np.arange(self.tn[0] + h / 2, self.tn[-1] - h / 2, h)
        mean = np.stack([(np.interp(gi + h / 2, self.tn, self.C[:, k]) - np.interp(gi - h / 2, self.tn, self.C[:, k])) / h
                         for k in range(3)], 1)
        n = np.ones(len(gi))
        gaps = np.flatnonzero(np.diff(self.tn) > 0.1)
        for g in gaps:
            n[(gi + h / 2 > self.tn[g]) & (gi - h / 2 < self.tn[g + 1])] = 0
        y = np.linalg.norm(mean, axis=1) * n

        lags, N = xcorr(m, n)
        _, Sx = xcorr(x * m, n)
        _, Sy = xcorr(m, y)
        _, Sxy = xcorr(x * m, y)
        _, Sxx = xcorr(x * x * m, n)
        _, Syy = xcorr(m, y * y)
        with np.errstate(invalid='ignore', divide='ignore'):
            r = (N * Sxy - Sx * Sy) / np.sqrt((N * Sxx - Sx ** 2) * (N * Syy - Sy ** 2))
        min_n = min(MIN_OVERLAP_S / h, 0.5 * m.sum())
        r[(N < min_n - 0.5) | ~np.isfinite(r)] = -np.inf
        deltas = (gi[0] - g0) + lags * h
        return deltas, r

    def sync(self, n_candidates=5):
        deltas, r = self.coarse_scan()
        work = r.copy()
        candidates = []
        for _ in range(n_candidates):
            k = int(np.argmax(work))
            if not np.isfinite(work[k]):
                break
            candidates.append(deltas[k])
            work[np.abs(deltas - deltas[k]) <= 1.0] = -np.inf
        if not candidates:
            raise SystemExit('The video and the Neon recording do not overlap by 30 s.')
        best = (-np.inf, None)
        for c in candidates:
            grid = np.arange(c - 0.3, c + 0.3 + 1e-9, 0.01)
            cc = [self.mag_corr(d) for d in grid]
            k = int(np.argmax(cc))
            if cc[k] > best[0]:
                best = (cc[k], grid[k])
        corr, delta = best
        grid = np.arange(delta - 0.15, delta + 0.15 + 1e-9, 0.002)
        costs = [self.misfit(d)[0] for d in grid]
        delta = float(grid[int(np.argmin(costs))])
        far = np.abs(deltas - delta) > 1.0
        next_peak = float(np.max(r[far])) if np.any(far & np.isfinite(r)) else float('nan')
        return delta, self.mag_corr(delta), next_peak

    def window_lags(self, delta, R, window=DRIFT_WINDOW_S):
        """Best offset per window, with the rotation fixed: for clock drift."""
        out = []
        tm = self.tm
        start, stop = tm[self.valid].min(), tm[self.valid].max()
        for w0 in np.arange(start, stop - window / 2, window / 2):
            idx = np.flatnonzero((tm >= w0) & (tm < w0 + window))
            grid = np.arange(delta - 0.1, delta + 0.1 + 1e-9, 0.002)
            costs = np.array([self.misfit(d, R, idx)[0] for d in grid])
            if not np.isfinite(costs).all() or len(self.motion_pairs(delta, idx)[0]) < 100:
                continue
            k = int(np.argmin(costs))
            if 0 < k < len(grid) - 1:
                out.append((float(np.mean(tm[idx])), float(grid[k])))
        return np.array(out).reshape(-1, 2)


def fit_drift(lags, span_s):
    """Linear clock drift from per-window offsets. Returns (drift, t_ref, delta_at_ref, info)."""
    info = {'windows': int(len(lags))}
    if len(lags) < 4:
        return 0.0, None, None, info | {'applied': False, 'reason': 'fewer than 4 windows'}
    t, d = lags[:, 0], lags[:, 1]
    keep = np.ones(len(t), bool)
    for _ in range(3):
        A = np.stack([np.ones(keep.sum()), t[keep] - t[keep].mean()], 1)
        coef, *_ = np.linalg.lstsq(A, d[keep], rcond=None)
        res = d - (coef[0] + coef[1] * (t - t[keep].mean()))
        mad = 1.4826 * np.median(np.abs(res[keep]))
        new = np.abs(res) < max(0.01, 3 * mad)
        if (new == keep).all():
            break
        keep = new
    t_ref = float(t[keep].mean())
    A = np.stack([np.ones(keep.sum()), t[keep] - t_ref], 1)
    coef, *_ = np.linalg.lstsq(A, d[keep], rcond=None)
    res = d[keep] - A @ coef
    dof = max(1, keep.sum() - 2)
    s2 = float(res @ res) / dof
    se_slope = float(np.sqrt(s2 / np.sum((t[keep] - t_ref) ** 2)))
    drift = float(coef[1])
    info |= {'ppm': round(drift * 1e6, 2), 'sePpm': round(se_slope * 1e6, 2),
             'residualMs': round(float(np.sqrt(s2)) * 1000, 2), 'used': int(keep.sum()),
             'effectMs': round(abs(drift) * span_s * 1000, 1)}
    if keep.sum() >= 4 and abs(drift) > 3 * se_slope and abs(drift) < MAX_DRIFT:
        return drift, t_ref, float(coef[0]), info | {'applied': True}
    return 0.0, None, None, info | {'applied': False, 'reason': 'not significant (|drift| < 3 SE)'}


# ---------------------------------------------------------------- reseats

def clean_pairs(t, a, b, window_s=WINDOW_S):
    """Mask of samples that fit the rotation of their own 60 s window.

    Gating per window, not against one global rotation, keeps the samples after
    a reseat while it drops visual-gyro outliers.
    """
    keep = np.zeros(len(t), bool)
    R_global = robust_rotation(a, b)[0]
    for w0 in np.arange(t.min(), t.max() + 1e-9, window_s):
        sel = np.flatnonzero((t >= w0) & (t < w0 + window_s))
        if len(sel) >= 60:
            keep[sel[robust_rotation(a[sel], b[sel])[1]]] = True
        elif len(sel):
            keep[sel[direction_errors_deg(a[sel], b[sel], R_global) < 15]] = True
    return keep


def find_splits(t, a, b, threshold_deg, min_seg_s=MIN_SEGMENT_S, min_n=MIN_SEGMENT_SAMPLES):
    """Binary segmentation of the rotation over time. Returns split times (video s).

    The split point maximises the fit improvement. It is kept only if robust
    fits on both sides differ by at least threshold_deg.
    """
    splits = []

    def recurse(lo, hi, depth):
        n = hi - lo
        if depth > 6 or n < 2 * min_n or t[hi - 1] - t[lo] < 2 * min_seg_s:
            return
        tt = t[lo:hi]
        outer = b[lo:hi, :, None] * a[lo:hi, None, :]
        cum = np.cumsum(outer, axis=0)
        total = cum[-1]
        ks = np.arange(min_n, n - min_n + 1)
        ks = ks[(tt[ks] - tt[0] >= min_seg_s) & (tt[-1] - tt[ks - 1] >= min_seg_s)]
        if len(ks) == 0:
            return
        HL = cum[ks - 1]
        HR = total - HL
        RL, RR = kabsch_h(HL), kabsch_h(HR)
        gain = (np.einsum('nij,nji->n', RL, HL) + np.einsum('nij,nji->n', RR, HR)
                - np.trace(kabsch_h(total) @ total))
        j = int(np.argmax(gain))
        k = ks[j]
        if rot_angle_deg(RL[j], RR[j]) < threshold_deg:
            return
        R_left = robust_rotation(a[lo:lo + k], b[lo:lo + k])[0]
        R_right = robust_rotation(a[lo + k:hi], b[lo + k:hi])[0]
        if rot_angle_deg(R_left, R_right) < threshold_deg:
            return
        splits.append(float(0.5 * (tt[k - 1] + tt[k])))
        recurse(lo, lo + k, depth + 1)
        recurse(lo + k, hi, depth + 1)

    recurse(0, len(t), 0)
    return sorted(splits)


def describe_segment(t, a, b, start, end):
    sel = (t >= start) & (t < end)
    R, use, err, ratio = robust_rotation(a[sel], b[sel])
    return R, {
        'startSeconds': round(float(start), 3),
        'endSeconds': round(float(end), 3),
        'rotationDeg': euler_dict(R),
        'bootstrapSdDeg': bootstrap_sd(a[sel][use], b[sel][use], t[sel][use]),
        'samples': int(use.sum()),
        'medianDirectionErrorDeg': round(err, 2),
        'speedRatio': round(ratio, 3),
    }


# ---------------------------------------------------------------- main

def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split('\n\n')[0],
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('folder', nargs='?', help='recording folder (scene video, data* folder, config.json)')
    p.add_argument('--video', help='scene video (default: scene* video in the folder)')
    p.add_argument('--neon', help='Neon recording folder with info.json, imu.csv and gaze.csv')
    p.add_argument('--config', help='config.json to compare with (optional)')
    p.add_argument('--adjustments', help='adjustments-config.json to compare with (optional)')
    p.add_argument('--frustum', help='frustum calibration JSON from the player (default: MQ3 Left Eye 1:1)')
    p.add_argument('--intrinsics', nargs=4, type=float, metavar=('FX', 'FY', 'CX', 'CY'))
    p.add_argument('--out', help='output file (default: FOLDER/auto-calibration.json)')
    p.add_argument('--cache', help='visual-gyro cache (.npz) to reuse between runs')
    p.add_argument('--reseat-threshold', type=float, default=RESEAT_THRESHOLD_DEG,
                   help=f'rotation change (deg) that splits the recording (default {RESEAT_THRESHOLD_DEG})')
    p.add_argument('--no-reseats', action='store_true', help='fit one rotation for the whole recording')
    args = p.parse_args(argv)

    folder = Path(args.folder) if args.folder else None
    video = neon_dir = config = adjustments = None
    if folder:
        video, neon_dir, config, adjustments = find_inputs(folder)
    video = Path(args.video) if args.video else video
    neon_dir = Path(args.neon) if args.neon else neon_dir
    config = Path(args.config) if args.config else config
    adjustments = Path(args.adjustments) if args.adjustments else adjustments
    if video is None or neon_dir is None:
        p.error('give a recording folder, or both --video and --neon')
    out = Path(args.out) if args.out else (folder / 'auto-calibration.json' if folder else None)
    if out is None:
        p.error('--out is required without a recording folder')

    K, k_source, k_size = load_intrinsics(args)
    neon = load_neon(neon_dir)
    vg = run_visual_gyro(video, K, Path(args.cache) if args.cache else None)
    warnings = []
    video_size = [int(v) for v in vg['video_size']]
    if k_size and all(k_size) and list(k_size) != video_size:
        warnings.append(f'The intrinsics are for {k_size[0]}x{k_size[1]} video but the video is '
                        f'{video_size[0]}x{video_size[1]}.')

    al = Aligner(vg, neon)
    if al.valid.sum() < 200:
        raise SystemExit('Too few usable video frames for the visual gyro.')

    # 1. Time offset.
    delta, corr, next_peak = al.sync()
    _, R_all = al.misfit(delta)
    lags = al.window_lags(delta, R_all)
    span = float(np.ptp(al.tm[al.valid]))
    drift, t_ref, delta_ref, drift_info = fit_drift(lags, span)
    if drift:
        al.drift, al.t_ref = drift, t_ref
        grid = np.arange(delta_ref - 0.02, delta_ref + 0.02 + 1e-9, 0.001)
        delta = float(grid[int(np.argmin([al.misfit(d)[0] for d in grid]))])
        corr = al.mag_corr(delta)
    else:
        t_ref = 0.0
    # Player time model: gaze_time = first_gaze + (video_time - gazeStart) * (1 + drift).
    gaze_start_s = (neon['gaze_first_s'] - delta + drift * t_ref) / (1 + drift)
    video_zero_ns = neon['start_ns'] + int(round((delta - drift * t_ref) * 1e9))
    if corr < MIN_SYNC_CORR or corr - next_peak < MIN_PEAK_MARGIN:
        warnings.append(f'No clear sync peak (correlation {corr:.2f}, next peak {next_peak:.2f}).')
    if gaze_start_s < 0:
        warnings.append(f'The Neon recording starts {-gaze_start_s:.1f} s before the video.')

    # 2. Mount rotation, per segment between reseats.
    sel, a, b = al.motion_pairs(delta)
    t = al.tm[sel]
    if len(a) < MIN_SEGMENT_SAMPLES:
        raise SystemExit(f'Only {len(a)} video intervals with head motion above 15 deg/s; '
                         'the rotation cannot be fitted.')
    R_all, use_all, err_all, ratio_all = robust_rotation(a, b)
    whole = {
        'rotationDeg': euler_dict(R_all),
        'bootstrapSdDeg': bootstrap_sd(a[use_all], b[use_all], t[use_all]),
        'samples': int(use_all.sum()),
        'medianDirectionErrorDeg': round(err_all, 2),
        'speedRatio': round(ratio_all, 3),
    }
    if args.no_reseats:
        splits = []
    else:
        clean = clean_pairs(t, a, b)
        splits = find_splits(t[clean], a[clean], b[clean], args.reseat_threshold)
    video_end = float(al.t1[-1])
    bounds = [0.0, *splits, video_end]
    segments, seg_R = [], []
    for start, end in zip(bounds[:-1], bounds[1:]):
        R, info = describe_segment(t, a, b, start, end)
        seg_R.append(R)
        segments.append(info)
    for s in segments:
        if s['medianDirectionErrorDeg'] > MAX_DIRECTION_ERROR_DEG or abs(s['speedRatio'] - 1) > MAX_SPEED_RATIO_ERROR:
            warnings.append(f'Poor rotation fit in {s["startSeconds"]:.0f}-{s["endSeconds"]:.0f} s '
                            f'(direction error {s["medianDirectionErrorDeg"]:.1f} deg, speed ratio {s["speedRatio"]:.2f}). '
                            'Check the intrinsics.')
    for i, split in enumerate(splits):
        warnings.append(f'Possible reseat at {split:.0f} s: the mount rotation changes by '
                        f'{rot_angle_deg(seg_R[i], seg_R[i + 1]):.1f} deg.')

    windows = []
    for w0 in np.arange(0.0, video_end, WINDOW_S):
        sel_w = (t >= w0) & (t < w0 + WINDOW_S)
        if sel_w.sum() < 60:
            continue
        Rw = kabsch_h(b[sel_w].T @ a[sel_w])
        seg = min(np.searchsorted(bounds, w0 + WINDOW_S / 2) - 1, len(seg_R) - 1)
        windows.append({'startSeconds': round(float(w0), 1), 'endSeconds': round(float(w0 + WINDOW_S), 1),
                        'rotationDeg': euler_dict(Rw), 'samples': int(sel_w.sum()),
                        'angleToSegmentDeg': round(rot_angle_deg(Rw, seg_R[seg]), 2)})

    comparison = {}
    if config and config.exists():
        try:
            rot = json.loads(config.read_text(encoding='utf-8'))['sensorCalibration']['offset']['rotation']
            R_cfg = unity_euler_to_cv(rot['x'], rot['y'], rot['z'])
            comparison['config'] = {'file': config.name, 'rotationDeg': rot,
                                    'angleToFirstSegmentDeg': round(rot_angle_deg(R_cfg, seg_R[0] @ R_IMU_SCENE), 2)}
        except (KeyError, TypeError, ValueError):
            pass
    if adjustments and adjustments.exists():
        try:
            manual_ms = float(json.loads(adjustments.read_text(encoding='utf-8'))['gazeStartTimeMs'])
            d_manual = neon['gaze_first_s'] - manual_ms / 1000
            comparison['manualSync'] = {'gazeStartTimeMs': manual_ms,
                                        'differenceMs': round(gaze_start_s * 1000 - manual_ms, 1),
                                        'correlationAtManual': round(al.mag_corr(d_manual), 3)}
        except (KeyError, TypeError, ValueError):
            pass

    result = {
        'format': FORMAT,
        'version': VERSION,
        'createdAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'inputs': {'video': video.name, 'videoSize': video_size, 'neonRecording': neon_dir.name,
                   'intrinsics': {k: round(float(v), 4) for k, v in zip(('fx', 'fy', 'cx', 'cy'), K)},
                   'intrinsicsSource': k_source},
        'sync': {
            'gazeStartTimeMs': round(gaze_start_s * 1000, 1),
            'driftPpm': round(drift * 1e6, 3),
            'videoZeroNeonTimestampNs': str(video_zero_ns),
            'correlation': round(corr, 3),
            'nextPeakCorrelation': round(next_peak, 3),
            'drift': drift_info,
        },
        'rotation': whole,
        'segments': segments,
        'windows': windows,
        'comparison': comparison,
        'warnings': warnings,
        'status': 'check' if warnings else 'ok',
    }
    out.write_text(json.dumps(result, indent=2), encoding='utf-8')

    print(f'Gaze start time: {gaze_start_s * 1000:.0f} ms (sync correlation {corr:.3f}, next peak {next_peak:.3f}; '
          f'drift {drift * 1e6:+.1f} ppm{"" if drift else ", not applied"})')
    for s in segments:
        r = s['rotationDeg']
        print(f'Mount rotation {s["startSeconds"]:7.1f}-{s["endSeconds"]:7.1f} s: ({r["x"]:.2f}, {r["y"]:.2f}, {r["z"]:.2f}) deg, '
              f'{s["samples"]} samples, direction error {s["medianDirectionErrorDeg"]:.2f} deg, speed ratio {s["speedRatio"]:.3f}')
    for key, value in comparison.items():
        print(f'Compared with {key}: {value}')
    for w in warnings:
        print(f'WARNING: {w}')
    print(f'Wrote {out}')
    return result


if __name__ == '__main__':
    main()
