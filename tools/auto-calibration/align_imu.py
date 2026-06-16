"""Recover video<->Neon time offset and the Neon->headset mount rotation.

Inputs: visual-gyro npz (from visual_gyro.py), a Neon recording folder, and
optionally the session's config.json for comparison.

Model: omega_cam(t) = R_cam<-imu @ omega_imu(t + delta), with
neon_time = video_time + delta. The camera frame is the Quest left-eye render
camera (OpenCV axes). R_imu<-scene = Rx(-102 deg) (Pupil Labs IMU docs).

Usage: python align_imu.py VG.npz NEON_DIR [config.json] [gazeStartTimeMs]
"""
import csv
import json
import sys

import numpy as np

vg_path, neon_dir = sys.argv[1], sys.argv[2]
config_path = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != '-' else None
gaze_start_ms = float(sys.argv[4]) if len(sys.argv) > 4 else None

D2R = np.pi / 180


def Rx(a):
    c, s = np.cos(a), np.sin(a)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


def Ry(a):
    c, s = np.cos(a), np.sin(a)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def Rz(a):
    c, s = np.cos(a), np.sin(a)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


F = np.diag([1.0, -1.0, 1.0])
R_IMU_SCENE = Rx(-102 * D2R)


def unity_euler_to_cv(x, y, z):
    """Unity Quaternion.Euler(x,y,z) -> R_head<-scene in OpenCV axes."""
    Q = Ry(y * D2R) @ Rx(x * D2R) @ Rz(z * D2R)
    return F @ Q @ F


def cv_to_unity_euler(R):
    Q = F @ R @ F
    x = np.arcsin(np.clip(-Q[1, 2], -1, 1))
    y = np.arctan2(Q[0, 2], Q[2, 2])
    z = np.arctan2(Q[1, 0], Q[1, 1])
    return np.degrees([x, y, z])


def rot_angle_deg(Ra, Rb):
    c = (np.trace(Ra.T @ Rb) - 1) / 2
    return np.degrees(np.arccos(np.clip(c, -1, 1)))


def kabsch(a, b, w=None):
    """R minimising sum w |a - R b|^2."""
    if w is None:
        w = np.ones(len(a))
    H = (b * w[:, None]).T @ a
    U, _, Vt = np.linalg.svd(H)
    d = np.sign(np.linalg.det(Vt.T @ U.T))
    return Vt.T @ np.diag([1, 1, d]) @ U.T


# ---------- load ----------
info = json.load(open(f'{neon_dir}/info.json'))
start_ns = int(info['start_time'])
with open(f'{neon_dir}/imu.csv') as fh:
    r = csv.reader(fh)
    hdr = next(r)
    i_ts = hdr.index('timestamp [ns]')
    i_g = [hdr.index(f'gyro {a} [deg/s]') for a in 'xyz']
    i_a = [hdr.index(f'acceleration {a} [g]') for a in 'xyz']
    ts, gyro, acc = [], [], []
    for row in r:
        ts.append(int(row[i_ts]))
        gyro.append([float(row[i]) for i in i_g])
        acc.append([float(row[i]) for i in i_a])
tn = (np.array(ts) - start_ns) / 1e9
gyro = np.radians(np.array(gyro))
acc = np.array(acc)
order = np.argsort(tn)
tn, gyro, acc = tn[order], gyro[order], acc[order]
# Cumulative integral for exact interval means.
C = np.zeros_like(gyro)
C[1:] = np.cumsum(0.5 * (gyro[1:] + gyro[:-1]) * np.diff(tn)[:, None], axis=0)

with open(f'{neon_dir}/gaze.csv') as fh:
    r = csv.reader(fh)
    hdr = next(r)
    gaze_ts0 = int(next(r)[hdr.index('timestamp [ns]')])
tn_gaze0 = (gaze_ts0 - start_ns) / 1e9

d = np.load(vg_path)
t0, t1, om = d['t0'], d['t1'], d['omega']
valid = np.isfinite(om).all(axis=1) & (d['n_inliers'] >= 12) & (d['rms'] < 1.0)
print(f'IMU {len(tn)} samples ({1 / np.median(np.diff(tn)):.0f} Hz), Neon span {tn[0]:.1f}..{tn[-1]:.1f} s')
print(f'video intervals {len(t0)}, valid {valid.sum()}, video span {t0[0]:.1f}..{t1[-1]:.1f} s')


def imu_mean(delta, a=t0, b=t1):
    lo, hi = a + delta, b + delta
    out = np.stack([(np.interp(hi, tn, C[:, k]) - np.interp(lo, tn, C[:, k])) for k in range(3)], 1)
    out /= (b - a)[:, None]
    inside = (lo >= tn[0]) & (hi <= tn[-1])
    return out, inside


# ---------- coarse lag: correlate |omega| (frame-independent) ----------
mag_v = np.linalg.norm(om, axis=1)


def mag_corr(delta):
    m_i, inside = imu_mean(delta)
    use = valid & inside
    if use.sum() < 200:
        return -1
    x, y = mag_v[use], np.linalg.norm(m_i[use], axis=1)
    return np.corrcoef(x, y)[0, 1]


import os
RANGE = float(os.environ.get("LAG_RANGE", "60"))
deltas = np.arange(-RANGE, RANGE, 0.05)
cc = np.array([mag_corr(dl) for dl in deltas])
k = int(np.argmax(cc))
second = np.max(cc[np.abs(deltas - deltas[k]) > 1.0])
print(f'coarse delta {deltas[k]:+.2f} s, |omega| corr {cc[k]:.3f} (next best peak >1 s away: {second:.3f})')
if cc[k] < 0.6 or cc[k] - second < 0.2:
    print('WARNING: no clear sync peak. The recordings may start further apart than LAG_RANGE; widen it.')

# ---------- fine lag: minimise vector misfit after Kabsch ----------
THR = 15 * D2R


def vec_fit(delta):
    m_i, inside = imu_mean(delta)
    use = valid & inside & (mag_v > THR) & (np.linalg.norm(m_i, axis=1) > THR)
    a, b = om[use], m_i[use]
    R = kabsch(a, b)
    res = np.linalg.norm(a - b @ R.T, axis=1)
    return np.median(res), R, use, m_i


fine = np.arange(deltas[k] - 0.3, deltas[k] + 0.3, 0.002)
costs = np.array([vec_fit(dl)[0] for dl in fine])
delta = fine[int(np.argmin(costs))]
print(f'fine delta {delta:+.3f} s')

# ---------- robust rotation at the best lag ----------
_, R, use, m_i = vec_fit(delta)
a_all, b_all = om, m_i
for _ in range(5):
    a, b = a_all[use], b_all[use]
    R = kabsch(a, b)
    cosang = np.sum(a * (b @ R.T), 1) / np.linalg.norm(a, axis=1) / np.linalg.norm(b, axis=1)
    ang = np.degrees(np.arccos(np.clip(cosang, -1, 1)))
    keep = ang < max(5.0, 3 * 1.4826 * np.median(ang))
    if keep.all():
        break
    idx = np.flatnonzero(use)
    use = use.copy()
    use[idx[~keep]] = False
a, b = a_all[use], b_all[use]
cosang = np.sum(a * (b @ R.T), 1) / np.linalg.norm(a, axis=1) / np.linalg.norm(b, axis=1)
ang = np.degrees(np.arccos(np.clip(cosang, -1, 1)))
gain = np.sum(np.linalg.norm(a, axis=1)) / np.sum(np.linalg.norm(b, axis=1))
print(f'rotation fit on {use.sum()} intervals: median direction error {np.median(ang):.2f} deg, '
      f'visual/IMU speed ratio {gain:.3f}')
if np.median(ang) > 4 or abs(gain - 1) > 0.1:
    print('WARNING: poor rotation fit. Check the intrinsics and the sync.')

R_cam_scene = R @ R_IMU_SCENE
eul = cv_to_unity_euler(R_cam_scene)
print(f'R_cam<-imu angle {np.degrees(np.arccos((np.trace(R) - 1) / 2)):.2f} deg')
print(f'Auto mount rotation (Unity Euler x,y,z): ({eul[0]:.2f}, {eul[1]:.2f}, {eul[2]:.2f}) deg')

# Bootstrap over 10 s blocks for uncertainty.
rng = np.random.default_rng(1)
tm = 0.5 * (t0 + t1)[use]
blocks = np.floor((tm - tm.min()) / 10).astype(int)
ub = np.unique(blocks)
boot = []
for _ in range(300):
    pick = rng.choice(ub, size=len(ub), replace=True)
    sel = np.concatenate([np.flatnonzero(blocks == p) for p in pick])
    Rb = kabsch(a[sel], b[sel])
    boot.append(cv_to_unity_euler(Rb @ R_IMU_SCENE))
boot = np.array(boot)
print(f'bootstrap SD (x,y,z): ({boot[:, 0].std():.2f}, {boot[:, 1].std():.2f}, {boot[:, 2].std():.2f}) deg')

if config_path:
    cfg = json.load(open(config_path))['sensorCalibration']['offset']['rotation']
    R_cfg = unity_euler_to_cv(cfg['x'], cfg['y'], cfg['z'])
    print(f'config.json rotation: ({cfg["x"]:.2f}, {cfg["y"]:.2f}, {cfg["z"]:.2f}); '
          f'angle between auto and config: {rot_angle_deg(R_cam_scene, R_cfg):.2f} deg')
    fwd = np.array([0, 0, 1.0])
    da, dc = R_cam_scene @ fwd, R_cfg @ fwd
    print(f'  forward-ray difference: {np.degrees(np.arccos(np.clip(da @ dc, -1, 1))):.2f} deg '
          f'(x {610 * (da[0] / da[2] - dc[0] / dc[2]):+.0f} px, y {610 * (da[1] / da[2] - dc[1] / dc[2]):+.0f} px at fx=610)')

print(f'video time of Neon recording start: auto {-delta:.3f} s', end='')
if gaze_start_ms is not None:
    d_manual = tn_gaze0 - gaze_start_ms / 1000
    print(f', manual {-d_manual:.3f} s (gazeStartTimeMs {gaze_start_ms:.0f}); '
          f'auto gazeStartTimeMs = {1000 * (tn_gaze0 - delta):.0f}')
    print(f'  |omega| corr: auto {mag_corr(delta):.3f}, manual {mag_corr(d_manual):.3f}; '
          f'median vector misfit: auto {np.degrees(vec_fit(delta)[0]):.1f} deg/s, '
          f'manual {np.degrees(vec_fit(d_manual)[0]):.1f} deg/s')
else:
    print(f'; auto gazeStartTimeMs = {1000 * (tn_gaze0 - delta):.0f}')

# Sliding-window stability (reseat detection).
print('window (video s)   n   Unity Euler x, y, z      angle to full-session')
t_use = 0.5 * (t0 + t1)
for w0 in np.arange(np.floor(t_use[use].min()), t_use[use].max(), 60):
    sel = use & (t_use >= w0) & (t_use < w0 + 60)
    if sel.sum() < 60:
        continue
    Rw = kabsch(a_all[sel], b_all[sel])
    e = cv_to_unity_euler(Rw @ R_IMU_SCENE)
    print(f'{w0:6.0f}-{w0 + 60:<6.0f} {sel.sum():5d}  ({e[0]:6.2f}, {e[1]:6.2f}, {e[2]:6.2f})   '
          f'{rot_angle_deg(Rw, R):.2f}')

np.savez(vg_path.replace('.npz', '_aligned.npz'), delta=delta, R_cam_imu=R, R_cam_scene=R_cam_scene,
         euler=eul, deltas=deltas, cc=cc, fine=fine, costs=costs, use=use, imu_mean=m_i)
