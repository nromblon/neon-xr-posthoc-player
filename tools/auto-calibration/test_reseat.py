"""Synthetic reseat test for autocal.py.

Takes a real session, rotates the IMU angular velocity by a known rotation from
time T on (as if the Neon module had moved on the head), and checks that the
reseat detection finds T and recovers the rotation change.

Usage: python test_reseat.py VG_CACHE.npz NEON_DIR [T_seconds]
"""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import autocal  # noqa: E402
from align_helpers import Rx  # noqa: E402


def axis_angle(axis, deg):
    axis = np.asarray(axis, float) / np.linalg.norm(axis)
    K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
    th = np.radians(deg)
    return np.eye(3) + np.sin(th) * K + (1 - np.cos(th)) * K @ K


def main():
    cache, neon_dir = Path(sys.argv[1]), Path(sys.argv[2])
    vg = dict(np.load(cache))
    al = autocal.Aligner(vg, autocal.load_neon(neon_dir))
    delta, corr, _ = al.sync()
    _, a, b = (lambda s: (s[0], s[1], s[2]))(al.motion_pairs(delta))
    t = al.tm[al.motion_pairs(delta)[0]]
    T = float(sys.argv[3]) if len(sys.argv) > 3 else float(np.median(t))
    print(f'{cache.name}: sync {delta:+.3f} s (corr {corr:.3f}), {len(t)} motion samples over '
          f'{t.min():.0f}-{t.max():.0f} s, reseat injected at {T:.0f} s')
    rng = np.random.default_rng(0)
    print(' change  axis       found split (s)   segments   error of recovered change (deg)')
    for deg in (0, 2, 3, 4, 6, 10, 16):
        for name, axis in (('pitch', [1, 0, 0]), ('random', rng.normal(size=3))):
            if deg == 0 and name == 'random':
                continue
            Re = axis_angle(axis, deg)
            bb = b.copy()
            after = t >= T
            bb[after] = bb[after] @ Re  # b' = Re^T b, written for row vectors
            clean = autocal.clean_pairs(t, a, bb)
            splits = autocal.find_splits(t[clean], a[clean], bb[clean], autocal.RESEAT_THRESHOLD_DEG)
            bounds = [0.0, *splits, float(t.max()) + 1]
            Rs = [autocal.robust_rotation(a[(t >= s) & (t < e)], bb[(t >= s) & (t < e)])[0]
                  for s, e in zip(bounds[:-1], bounds[1:])]
            err = ''
            if len(Rs) == 2:
                err = f'{autocal.rot_angle_deg(Rs[0].T @ Rs[1], Re):.2f}'
            found = ', '.join(f'{s:.0f}' for s in splits) or '-'
            print(f'{deg:6d}  {name:<8}   {found:<16}  {len(Rs):5d}      {err}')


if __name__ == '__main__':
    main()
