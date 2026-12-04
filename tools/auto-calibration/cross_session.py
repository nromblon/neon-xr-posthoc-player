"""Does a per-wearer gaze bias transfer across seatings when the mount
rotation comes from the IMU?

For each session with calibration targets in the video:
  R_auto  = mount rotation from video/IMU alignment (no gaze used)
  R_fit   = rotation fitted to the target fixations (robust inliers)
  R_bias  = R_auto^T R_fit  (residual, expressed in the Neon scene frame)
Then for each pair A -> B, score session B's targets with
  (1) R_fit_A            : reuse A's gaze calibration after a reseat (today)
  (2) R_auto_B           : IMU geometry only
  (3) R_auto_B @ R_bias_A: IMU geometry + A's per-wearer bias
  (4) R_fit_B            : B's own gaze calibration (in-sample ceiling)
"""
import csv
import json
import sys

import numpy as np

from align_helpers import cv_to_unity_euler

fx, fy, cx, cy = 610.57, 610.16, 511.92, 447.78
D2R = np.pi / 180
S = 'E:/NeilRomblon/Projects/neon-xr-posthoc-player/Sample Data'
SESSIONS = {
    'NR Mar23 official': ('targets_mrtkoffset.npy', f'{S}/posthoc_mrtk-offset_square/posthoc_mrtk-offset_square-f78f1583', 'vg_mrtkoffset_aligned.npz'),
    'NR Jun11 official': ('targets_june11.npy', f'{S}/xr-mount_recording-frustum-calibration_2026-06-11/data_2026-06-11_16-09-26-75ad6642', 'vg_june11_aligned.npz'),
}
if len(sys.argv) > 1:
    SESSIONS['NR Apr13 readysetgo'] = ('targets_rsg0413.npy', f'{S}/posthoc_readysetgo_mrtk-and-hideye/2026-04-13_17-13-01-532f01d4', 'vg_rsg0413_aligned.npz')
P_MOUNT = np.array([0.0, 0.0, 0.012])


def load(targets_path, neon_dir, aligned_path):
    info = json.load(open(f'{neon_dir}/info.json'))
    start_ns = int(info['start_time'])
    with open(f'{neon_dir}/gaze.csv') as fh:
        r = csv.reader(fh)
        hdr = next(r)
        it, iaz, iel = (hdr.index(k) for k in ('timestamp [ns]', 'azimuth [deg]', 'elevation [deg]'))
        g = np.array([(int(x[it]), float(x[iaz]), float(x[iel])) for x in r])
    gt = (g[:, 0] - start_ns) / 1e9
    al = np.load(aligned_path)
    delta = float(al['delta'])
    arr = np.load(targets_path)
    ok = np.isfinite(arr[:, 1]) & (arr[:, 4] < 15)
    pos = arr[ok]
    runs, s = [], 0
    for i in range(1, len(pos) + 1):
        if i == len(pos) or np.hypot(*(pos[i, 1:3] - pos[i - 1, 1:3])) > 4 or pos[i, 0] - pos[i - 1, 0] > 0.2:
            if pos[i - 1, 0] - pos[s, 0] > 0.5:
                runs.append((pos[s, 0], pos[i - 1, 0], *pos[s:i, 1:3].mean(0)))
            s = i
    rays, tgt = [], []
    for ta, tb, u, v in runs:
        sel = (gt >= ta + 0.4 + delta) & (gt <= tb + delta)
        if sel.sum() < 40:
            continue
        a, e = np.median(g[sel, 1]) * D2R, np.median(g[sel, 2]) * D2R
        rays.append([np.cos(e) * np.sin(a), -np.sin(e), np.cos(e) * np.cos(a)])
        tgt.append([u, v])
    return np.array(rays), np.array(tgt), al['R_cam_scene'], str(info.get('gaze_offset'))


def project(R, rays):
    d = rays @ R.T
    t = (1.0 - P_MOUNT[2]) / d[:, 2]
    P = P_MOUNT[None, :] + t[:, None] * d
    return np.stack([fx * P[:, 0] / P[:, 2] + cx, fy * P[:, 1] / P[:, 2] + cy], 1)


def err_deg(R, rays, tgt):
    e = project(R, rays) - tgt
    return np.hypot(e[:, 0] / fx, e[:, 1] / fy) / D2R


def skew(w):
    return np.array([[0, -w[2], w[1]], [w[2], 0, -w[0]], [-w[1], w[0], 0]])


def expm(w):
    th = np.linalg.norm(w)
    if th < 1e-12:
        return np.eye(3)
    K = skew(w / th)
    return np.eye(3) + np.sin(th) * K + (1 - np.cos(th)) * K @ K


def fit_rotation(rays, tgt, R0):
    R = R0.copy()
    for _ in range(30):
        r0 = (project(R, rays) - tgt).ravel()
        J = np.stack([((project(expm(np.eye(3)[k] * 1e-6) @ R, rays) - tgt).ravel() - r0) / 1e-6
                      for k in range(3)], 1)
        step = -np.linalg.lstsq(J, r0, rcond=None)[0]
        R = expm(step) @ R
        if np.linalg.norm(step) < 1e-10:
            break
    return R


data = {}
for name, paths in SESSIONS.items():
    rays, tgt, R_auto, off = load(*paths)
    # Robust inliers: runs consistent with one common rotation (iterate fit + 2.5 deg gate).
    inl = np.ones(len(rays), bool)
    R_fit = R_auto
    for _ in range(5):
        R_fit = fit_rotation(rays[inl], tgt[inl], R_fit)
        new = err_deg(R_fit, rays, tgt) < 2.5
        if (new == inl).all():
            break
        inl = new
    R_bias = R_auto.T @ R_fit
    fwd = R_bias @ np.array([0, 0, 1.0])
    data[name] = dict(rays=rays[inl], tgt=tgt[inl], R_auto=R_auto, R_fit=R_fit, R_bias=R_bias)
    print(f'{name}: {inl.sum()}/{len(inl)} target runs used; Companion offset {off}')
    print(f'   R_auto Unity Euler {cv_to_unity_euler(R_auto).round(2)}, R_fit {cv_to_unity_euler(R_fit).round(2)}')
    print(f'   bias in Neon scene frame: az {np.degrees(np.arctan2(fwd[0], fwd[2])):+.2f}, '
          f'el {-np.degrees(np.arcsin(fwd[1])):+.2f} deg (angle {np.degrees(np.arccos((np.trace(R_bias) - 1) / 2)):.2f})')

print('\nmedian error on target B (deg)        reuse fit_A | IMU only | IMU + bias_A | own fit_B')
names = list(data)
for A in names:
    for B in names:
        if A == B:
            continue
        a, b = data[A], data[B]
        m = [np.median(err_deg(R, b['rays'], b['tgt'])) for R in
             (a['R_fit'], b['R_auto'], b['R_auto'] @ a['R_bias'], b['R_fit'])]
        print(f'{A:>20} -> {B:<20}  {m[0]:8.2f}   {m[1]:8.2f}   {m[2]:10.2f}   {m[3]:8.2f}')

print('\nIn-session bias from k target fixations (IMU geometry + bias), scored on the other runs:')
rng = np.random.default_rng(0)
for name, d in data.items():
    n = len(d['rays'])
    out = []
    for k in (1, 3):
        meds = []
        for _ in range(200):
            pick = rng.choice(n, size=k, replace=False)
            rest = np.setdiff1d(np.arange(n), pick)
            Rb = fit_rotation(d['rays'][pick], d['tgt'][pick], d['R_auto']) if k >= 3 else None
            if k == 1:
                # One fixation fixes 2 DOF: shift the forward bias so this ray lands on its target.
                e = project(d['R_auto'], d['rays'][pick]) - d['tgt'][pick]
                w = np.array([e[0, 1] / fy, -e[0, 0] / fx, 0.0])  # small rotation about x (pitch) and y (yaw)
                Rb = expm(w) @ d['R_auto']
            meds.append(np.median(err_deg(Rb, d['rays'][rest], d['tgt'][rest])))
        out.append(f'k={k}: median {np.median(meds):.2f} deg (IQR {np.percentile(meds, 25):.2f}-{np.percentile(meds, 75):.2f})')
    print(f'  {name}: ' + '; '.join(out))

# Final table on the same inlier fixations for every column.
from align_helpers import unity_euler_to_cv
CFG = {'NR Mar23 official': f'{S}/[XR Config] posthoc-march20ish-calibration data/config.json',
       'NR Jun11 official': f'{S}/xr-mount_recording-frustum-calibration_2026-06-11/config.json',
       'NR Apr13 readysetgo': f'{S}/[XR Config] posthoc_readysetgo_april13_calibration/config.json'}
print('\nsession                saved config | IMU only | IMU + 1 fixation | IMU + bias other session (same frame) | in-session fit')
for name, d in data.items():
    o = json.load(open(CFG[name]))['sensorCalibration']['offset']
    Rc = unity_euler_to_cv(o['rotation']['x'], o['rotation']['y'], o['rotation']['z'])
    pm = np.array([o['position']['x'], -o['position']['y'], o['position']['z']])
    dd = d['rays'] @ Rc.T
    t = (1.0 - pm[2]) / dd[:, 2]
    P = pm[None, :] + t[:, None] * dd
    e = np.stack([fx * P[:, 0] / P[:, 2] + cx, fy * P[:, 1] / P[:, 2] + cy], 1) - d['tgt']
    saved = np.median(np.hypot(e[:, 0] / fx, e[:, 1] / fy) / D2R)
    imu = np.median(err_deg(d['R_auto'], d['rays'], d['tgt']))
    one = []
    for k in range(len(d['rays'])):
        ek = project(d['R_auto'], d['rays'][k:k + 1]) - d['tgt'][k:k + 1]
        Rb = expm(np.array([ek[0, 1] / fy, -ek[0, 0] / fx, 0.0])) @ d['R_auto']
        rest = np.setdiff1d(np.arange(len(d['rays'])), [k])
        one.append(np.median(err_deg(Rb, d['rays'][rest], d['tgt'][rest])))
    others = [o_ for o_ in data if o_ != name and (('official' in o_) == ('official' in name))]
    xfer = [np.median(err_deg(d['R_auto'] @ data[o_]['R_bias'], d['rays'], d['tgt'])) for o_ in others]
    fit = np.median(err_deg(d['R_fit'], d['rays'], d['tgt']))
    print(f'{name:<22} {saved:8.2f}   {imu:8.2f}   {np.median(one):10.2f} (IQR {np.percentile(one, 25):.2f}-{np.percentile(one, 75):.2f})'
          f'   {", ".join(f"{x:.2f}" for x in xfer) or "n/a":>10}   {fit:8.2f}')
