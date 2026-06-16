"""Score gaze projection against the calibration targets visible in the video.

For each stationary target run, take Neon gaze from 0.4 s after target onset
to target offset (fixation samples only), project it with several mount
rotations, and compare with the detected target pixel.
"""
import csv
import json
import sys

import numpy as np

sys.path.insert(0, '.')
from align_helpers import Rx, Ry, Rz, F, unity_euler_to_cv, cv_to_unity_euler  # noqa: E402

targets_path, neon_dir, aligned_path, cfg_path = sys.argv[1:5]
adj_path = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] != '-' else None
extra_cfgs = sys.argv[6:]
fx, fy, cx, cy = 610.57, 610.16, 511.92, 447.78
D2R = np.pi / 180

info = json.load(open(f'{neon_dir}/info.json'))
start_ns = int(info['start_time'])
with open(f'{neon_dir}/gaze.csv') as fh:
    r = csv.reader(fh)
    hdr = next(r)
    it, iaz, iel, ifx = (hdr.index(k) for k in ('timestamp [ns]', 'azimuth [deg]', 'elevation [deg]', 'fixation id'))
    g = [(int(row[it]), float(row[iaz]), float(row[iel]), row[ifx] != '') for row in r]
g = np.array(g, dtype=float)
gt = (g[:, 0] - start_ns) / 1e9
az, el, isfix = g[:, 1] * D2R, g[:, 2] * D2R, g[:, 3] > 0

al = np.load(aligned_path)
delta = float(al['delta'])
R_auto = al['R_cam_scene']
cfg = json.load(open(cfg_path))['sensorCalibration']['offset']
rc, pc = cfg['rotation'], cfg['position']
R_cfg = unity_euler_to_cv(rc['x'], rc['y'], rc['z'])
p_mount = np.array([pc['x'], -pc['y'], pc['z']])

# Target runs (same segmentation as find_targets.py).
arr = np.load(targets_path)
ok = np.isfinite(arr[:, 1]) & (arr[:, 4] < 15)
pos = arr[ok]
runs = []
s = 0
for i in range(1, len(pos) + 1):
    if i == len(pos) or np.hypot(*(pos[i, 1:3] - pos[i - 1, 1:3])) > 4 or pos[i, 0] - pos[i - 1, 0] > 0.2:
        if pos[i - 1, 0] - pos[s, 0] > 0.5:
            runs.append((pos[s, 0], pos[i - 1, 0], *pos[s:i, 1:3].mean(0)))
        s = i
runs = np.array(runs)

# Median gaze ray per run, in the Neon scene-camera frame (OpenCV axes).
rays, tgt = [], []
for ta, tb, u, v in runs:
    sel = (gt >= ta + 0.4 + delta) & (gt <= tb + delta) & isfix
    if sel.sum() < 40:
        continue
    a, e = np.median(az[sel]), np.median(el[sel])
    rays.append([np.cos(e) * np.sin(a), -np.sin(e), np.cos(e) * np.cos(a)])
    tgt.append([u, v])
rays, tgt = np.array(rays), np.array(tgt)
print(f'{len(rays)} target runs with enough fixation samples (sync delta {delta:+.3f} s)')


def project(R, offset2d=(0.0, 0.0), depth=1.0, pm=None):
    pm = p_mount if pm is None else pm
    d = rays @ R.T
    t = (depth - pm[2]) / d[:, 2]
    P = pm[None, :] + t[:, None] * d
    u = fx * P[:, 0] / P[:, 2] + cx + offset2d[0]
    v = fy * P[:, 1] / P[:, 2] + cy + offset2d[1]
    return np.stack([u, v], 1)


def report(name, uv):
    e = uv - tgt
    deg = np.hypot(e[:, 0] / fx, e[:, 1] / fy) / D2R
    print(f'{name:<44} mean err ({e[:, 0].mean():+6.1f}, {e[:, 1].mean():+6.1f}) px  '
          f'median {np.median(deg):4.2f} deg  RMS {np.sqrt(np.mean(deg ** 2)):4.2f} deg')
    return e


def fit_rotation(idx, R0):
    """Rotation minimising pixel error on runs idx (Gauss-Newton on so(3))."""
    R = R0.copy()
    for _ in range(20):
        J, res = [], []
        for k in idx:
            def f(Rm):
                d = Rm @ rays[k]
                tt = (1.0 - p_mount[2]) / d[2]
                P = p_mount + tt * d
                return np.array([fx * P[0] / P[2] + cx, fy * P[1] / P[2] + cy]) - tgt[k]
            r0 = f(R)
            Jk = []
            for ax in range(3):
                w = np.zeros(3)
                w[ax] = 1e-6
                W = np.array([[0, -w[2], w[1]], [w[2], 0, -w[0]], [-w[1], w[0], 0]])
                Jk.append((f((np.eye(3) + W) @ R) - r0) / 1e-6)
            J.append(np.array(Jk).T)
            res.append(r0)
        J, res = np.concatenate(J), np.concatenate(res)
        step = -np.linalg.lstsq(J, res, rcond=None)[0]
        th = np.linalg.norm(step)
        if th < 1e-9:
            break
        kx = step / th
        Kx = np.array([[0, -kx[2], kx[1]], [kx[2], 0, -kx[0]], [-kx[1], kx[0], 0]])
        R = (np.eye(3) + np.sin(th) * Kx + (1 - np.cos(th)) * Kx @ Kx) @ R
    return R


adj = (0.0, 0.0)
if adj_path:
    _a = json.load(open(adj_path))['gazeOffset2d']
    adj = (float(_a['x']), float(_a['y']))
print(f'config.json (MRTK) rotation {tuple(round(rc[k], 2) for k in "xyz")}; auto {tuple(cv_to_unity_euler(R_auto).round(2))}')
report('MRTK rotation, no 2D offset', project(R_cfg))
if adj != (0.0, 0.0):
    report(f'MRTK rotation + saved 2D offset {adj}', project(R_cfg, adj))
for xc in extra_cfgs:
    o = json.load(open(xc))['sensorCalibration']['offset']
    Rx_ = unity_euler_to_cv(o['rotation']['x'], o['rotation']['y'], o['rotation']['z'])
    pm_ = np.array([o['position']['x'], -o['position']['y'], o['position']['z']])
    report(f"{xc.split('/')[-1]} rot {tuple(o['rotation'].values())} pos {tuple(o['position'].values())}", project(Rx_, adj, pm=pm_))
e_auto = report('AUTO (IMU) rotation, no 2D offset', project(R_auto))

# Cross-validated: fit on even runs, test on odd runs, and vice versa.
idx = np.arange(len(rays))
cv_off, cv_rot = [], []
for tr, te in ((idx[::2], idx[1::2]), (idx[1::2], idx[::2])):
    off = -(project(R_auto)[tr] - tgt[tr]).mean(0)
    cv_off.append((te, project(R_auto, off)[te]))
    Rf = fit_rotation(tr, R_cfg)
    cv_rot.append((te, project(Rf)[te]))
for name, parts in (('AUTO rotation + 2D offset fitted on other half', cv_off),
                    ('rotation fitted to video targets, other half', cv_rot)):
    uv = np.zeros_like(tgt)
    for te, p in parts:
        uv[te] = p
    report(name + ' (CV)', uv)

R_fit = fit_rotation(idx, R_cfg)
report('rotation fitted to all video targets (in-sample)', project(R_fit))
print(f'  fitted rotation Unity Euler {tuple(cv_to_unity_euler(R_fit).round(2))}')
# How much of the auto-vs-fit difference is a pure gaze bias? Express it in the scene frame.
Rd = R_auto.T @ R_fit
print(f'  auto->fit residual rotation {np.degrees(np.arccos((np.trace(Rd) - 1) / 2)):.2f} deg')
