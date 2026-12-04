"""Correct event times that the posthoc player saved before 4 December 2026.

Until then the player placed events relative to recording.begin instead of the
first gaze sample, which is what the gaze start time refers to. Events added in
the player (type "posthoc player") were therefore saved too early, by the time
from recording.begin to the first gaze sample (0.2-1.9 s in the sample
recordings). This script adds that time to those events. Other events
(recording.begin, recording.end, events from other tools) stay as they are.

Usage:
  python fix_player_event_times.py PATH [PATH ...]          # list the changes
  python fix_player_event_times.py PATH [PATH ...] --apply  # write them

PATH is an events.csv file or a folder to search. Each events.csv needs the
gaze.csv of the same Neon recording in its folder. --apply keeps the original
file as events.csv.orig and skips files that already have one. --paths prints
full paths instead of folder names.

Run it once per recording, before adding events with the fixed player: it
cannot tell old player events from new ones.
"""
from __future__ import annotations

import argparse
import codecs
import csv
import io
import math
from pathlib import Path

PLAYER_TYPE = 'posthoc player'
BACKUP_SUFFIX = '.orig'


def first_gaze_ns(gaze_csv: Path) -> int | None:
    """Earliest timestamp with finite azimuth and elevation: the player's rule."""
    with gaze_csv.open(newline='', encoding='utf-8-sig') as fh:
        reader = csv.reader(fh)
        header = [h.strip().lower() for h in next(reader)]
        it, iaz, iel = (header.index(k) for k in ('timestamp [ns]', 'azimuth [deg]', 'elevation [deg]'))
        first = None
        for row in reader:
            try:
                ts, az, el = int(row[it]), float(row[iaz]), float(row[iel])
            except (ValueError, IndexError):
                continue
            if math.isfinite(az) and math.isfinite(el) and (first is None or ts < first):
                first = ts
    return first


def read_events(path: Path):
    raw = path.read_bytes()
    has_bom = raw.startswith(codecs.BOM_UTF8)
    text = raw.decode('utf-8-sig')
    newline = '\r\n' if '\r\n' in text else '\n'
    rows = list(csv.reader(io.StringIO(text, newline='')))
    return rows, newline, has_bom, text.endswith(('\n', '\r'))


def write_events(path: Path, rows, newline: str, has_bom: bool, trailing_newline: bool):
    out = io.StringIO(newline='')
    csv.writer(out, lineterminator=newline).writerows(rows)
    text = out.getvalue()
    if not trailing_newline:
        text = text[: -len(newline)]
    path.write_bytes((codecs.BOM_UTF8 if has_bom else b'') + text.encode('utf-8'))


def plan(path: Path):
    """Return (gap_ns, changes, note). changes: list of (row index, name, old, new)."""
    gaze = path.with_name('gaze.csv')
    if not gaze.exists():
        return None, [], 'no gaze.csv next to it; skipped'
    rows, *_ = read_events(path)
    if len(rows) < 2:
        return None, [], 'no events'
    header = [h.strip().strip('"\'`').lower() for h in rows[0]]
    try:
        its, iname, itype = (header.index(k) for k in ('timestamp [ns]', 'name', 'type'))
    except ValueError:
        return None, [], f'unexpected columns {rows[0]}; skipped'
    begin = [int(r[its]) for r in rows[1:] if len(r) > iname and r[iname].strip() == 'recording.begin']
    if not begin:
        return None, [], 'no recording.begin; skipped'
    first = first_gaze_ns(gaze)
    if first is None:
        return None, [], 'no valid gaze sample; skipped'
    gap = first - begin[0]
    changes = [
        (i, r[iname], int(r[its]), int(r[its]) + gap)
        for i, r in enumerate(rows)
        if i > 0 and len(r) > itype and r[itype].strip() == PLAYER_TYPE
    ]
    return gap, changes, ''


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('paths', nargs='+', type=Path)
    p.add_argument('--apply', action='store_true', help='write the changes (keeps events.csv.orig)')
    p.add_argument('--paths', dest='full_paths', action='store_true', help='print full paths')
    args = p.parse_args()

    files = []
    for path in args.paths:
        found = [path] if path.is_file() else sorted(path.rglob('events.csv'))
        files += [f.resolve() for f in found if f.resolve() not in files]

    total = 0
    for path in files:
        label = str(path) if args.full_paths else path.parent.name
        backup = path.with_name(path.name + BACKUP_SUFFIX)
        if backup.exists():
            print(f'{label}: already corrected ({backup.name} exists); skipped')
            continue
        gap, changes, note = plan(path)
        if note:
            print(f'{label}: {note}')
            continue
        if not changes:
            print(f'{label}: no player events (first gaze sample {gap / 1e9:+.3f} s after recording.begin)')
            continue
        print(f'{label}: {len(changes)} player event(s), shift {gap / 1e9:+.3f} s '
              f'(first gaze sample after recording.begin)')
        for _, name, old, new in changes:
            print(f'    {name!r}: {old} -> {new}')
        total += len(changes)
        if args.apply:
            rows, newline, has_bom, trailing = read_events(path)
            header = [h.strip().strip('"\'`').lower() for h in rows[0]]
            its = header.index('timestamp [ns]')
            for i, _, _, new in changes:
                rows[i][its] = str(new)
            backup.write_bytes(path.read_bytes())
            write_events(path, rows, newline, has_bom, trailing)
            print(f'    written; original kept as {backup.name}')

    verb = 'shifted' if args.apply else 'to shift (dry run; add --apply to write)'
    print(f'{total} player event(s) {verb} in {len(files)} events.csv file(s).')


if __name__ == '__main__':
    main()
