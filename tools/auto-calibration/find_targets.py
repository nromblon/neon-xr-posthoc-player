"""Detect the blue PL_Calibration target dot in each frame of a time window."""
import sys, av, numpy as np
video, out, ta, tb = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4])
c = av.open(video); s = c.streams.video[0]; s.thread_type = 'AUTO'
c.seek(int(ta / s.time_base), stream=s, backward=True)
rows = []
for f in c.decode(s):
    t = float(f.time)
    if t < ta: continue
    if t > tb: break
    img = f.to_ndarray(format='rgb24').astype(np.int16)
    r, g, b = img[..., 0], img[..., 1], img[..., 2]
    blue = (b > 90) & (b > r + 50) & (b > g + 50)
    n = int(blue.sum())
    if 15 <= n <= 4000:
        vs, us = np.nonzero(blue)
        spread = max(us.std(), vs.std())
        rows.append([t, us.mean(), vs.mean(), n, spread])
    else:
        rows.append([t, np.nan, np.nan, n, np.nan])
arr = np.array(rows)
np.save(out, arr)
ok = np.isfinite(arr[:, 1]) & (arr[:, 4] < 15)
print(f'frames {len(arr)}, target found in {ok.sum()}; area px median {np.median(arr[ok, 3]):.0f}')
# Print the distinct target positions (stationary runs).
pos = arr[ok]
runs = []
start = 0
for i in range(1, len(pos) + 1):
    if i == len(pos) or np.hypot(*(pos[i, 1:3] - pos[i - 1, 1:3])) > 4 or pos[i, 0] - pos[i - 1, 0] > 0.2:
        if pos[i - 1, 0] - pos[start, 0] > 0.5:
            runs.append((pos[start, 0], pos[i - 1, 0], *pos[start:i, 1:3].mean(0)))
        start = i
for rr in runs:
    print(f'  {rr[0]:7.2f}-{rr[1]:7.2f} s  target at ({rr[2]:6.1f}, {rr[3]:6.1f}) px')
