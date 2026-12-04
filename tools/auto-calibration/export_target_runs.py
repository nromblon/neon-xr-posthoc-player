"""Group target detections from find_targets.py into fixation runs, as JSON.

A run is a stretch where the target stays within 4 px with no gap over 0.2 s,
lasting more than 0.5 s (the rule in cross_session.py and eval_targets.py).
check_player.ts reads the output.

Usage:
  python export_target_runs.py OUT.json NAME=targets.npy [NAME=targets.npy ...]

OUT.json maps NAME to [{ta, tb, u, v}]: run start and end (video s) and the
mean target pixel.
"""
import json
import sys

import numpy as np


def target_runs(arr):
    ok = np.isfinite(arr[:, 1]) & (arr[:, 4] < 15)
    pos = arr[ok]
    runs, s = [], 0
    for i in range(1, len(pos) + 1):
        if i == len(pos) or np.hypot(*(pos[i, 1:3] - pos[i - 1, 1:3])) > 4 or pos[i, 0] - pos[i - 1, 0] > 0.2:
            if pos[i - 1, 0] - pos[s, 0] > 0.5:
                u, v = pos[s:i, 1:3].mean(0)
                runs.append({'ta': float(pos[s, 0]), 'tb': float(pos[i - 1, 0]), 'u': float(u), 'v': float(v)})
            s = i
    return runs


if __name__ == '__main__':
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    out = {}
    for item in sys.argv[2:]:
        name, path = item.split('=', 1)
        out[name] = target_runs(np.load(path))
        print(f'{name}: {len(out[name])} runs')
    with open(sys.argv[1], 'w', encoding='utf-8') as fh:
        json.dump(out, fh, indent=1)
