"""Per-target diagnostics: gaze spread within each run and rigid vs affine fit."""
import sys, json, csv, numpy as np
from align_helpers import unity_euler_to_cv, cv_to_unity_euler
targets_path, neon_dir, aligned_path = sys.argv[1:4]
fx, fy, cx, cy = 610.57, 610.16, 511.92, 447.78
D2R = np.pi / 180
info = json.load(open(f'{neon_dir}/info.json')); start_ns = int(info['start_time'])
with open(f'{neon_dir}/gaze.csv') as fh:
    r = csv.reader(fh); hdr = next(r)
    it, iaz, iel, ifx, iw = (hdr.index(k) for k in ('timestamp [ns]', 'azimuth [deg]', 'elevation [deg]', 'fixation id', 'worn'))
    g = np.array([(int(x[it]), float(x[iaz]), float(x[iel]), x[ifx] != '', float(x[iw])) for x in r])
gt = (g[:, 0] - start_ns) / 1e9
al = np.load(aligned_path); delta = float(al['delta']); R = al['R_cam_scene']
arr = np.load(targets_path)
ok = np.isfinite(arr[:, 1]) & (arr[:, 4] < 15); pos = arr[ok]
runs = []; s = 0
for i in range(1, len(pos) + 1):
    if i == len(pos) or np.hypot(*(pos[i, 1:3] - pos[i - 1, 1:3])) > 4 or pos[i, 0] - pos[i - 1, 0] > 0.2:
        if pos[i - 1, 0] - pos[s, 0] > 0.5: runs.append((pos[s, 0], pos[i - 1, 0], *pos[s:i, 1:3].mean(0)))
        s = i
def proj(az, el):
    a, e = az * D2R, el * D2R
    d = np.stack([np.cos(e) * np.sin(a), -np.sin(e), np.cos(e) * np.cos(a)], -1) @ R.T
    return np.stack([fx * d[..., 0] / d[..., 2] + cx, fy * d[..., 1] / d[..., 2] + cy], -1)
G, T = [], []
print(' video t     target (px)      gaze median (px)    within-run spread (px)  fix%  worn%')
for ta, tb, u, v in runs:
    sel = (gt >= ta + 0.4 + delta) & (gt <= tb + delta)
    if sel.sum() < 40: continue
    p = proj(g[sel, 1], g[sel, 2]); m = np.median(p, 0)
    spread = np.median(np.hypot(*(p - m).T))
    print(f'{ta:7.1f}  ({u:6.1f},{v:6.1f})   ({m[0]:6.1f},{m[1]:6.1f})   {spread:6.1f}   {g[sel,3].mean():5.0%} {g[sel,4].mean():5.0%}')
    G.append(m); T.append([u, v])
G, T = np.array(G), np.array(T)
# Rigid-ish (translation only) vs affine fit of gaze -> target.
def resid(Gm): return np.median(np.hypot(*(Gm - T).T))
print(f'translation-only fit median residual {resid(G - (G - T).mean(0)):.1f} px')
A = np.c_[G, np.ones(len(G))]; M, *_ = np.linalg.lstsq(A, T, rcond=None)
print(f'affine fit median residual {resid(A @ M):.1f} px; affine matrix (gain/shear):\n{M[:2].T.round(3)}')
print(f'target spread SD (px): {T.std(0).round(1)}, gaze spread SD (px): {G.std(0).round(1)}')
# Robust (RANSAC-style) translation offset: which runs agree on one common offset?
E = G - T
tol = 2.5 * D2R * fx  # 2.5 deg in px
best = max(range(len(E)), key=lambda k: (np.hypot(*(E - E[k]).T) < tol).sum())
inl = np.hypot(*(E - E[best]).T) < tol
for _ in range(3):
    off = np.median(E[inl], 0); inl = np.hypot(*(E - off).T) < tol
err_in = np.hypot(*(E[inl] - off).T) / fx / D2R
print(f'robust offset: {inl.sum()}/{len(E)} runs agree within 2.5 deg; AUTO bias = ({off[0]:+.1f}, {off[1]:+.1f}) px '
      f'= ({off[0]/fx/D2R:+.2f}, {off[1]/fy/D2R:+.2f}) deg; inlier median error after offset {np.median(err_in):.2f} deg')
