"""Visual gyroscope for a Quest eye-buffer recording.

Estimates the head (render camera) angular velocity from consecutive video
frames: patch phase correlation gives local image shifts, and a robust
least-squares fit of the rotational optical-flow model turns them into an
angular velocity in the camera frame (OpenCV axes: x right, y down, z forward).

Usage: python visual_gyro.py VIDEO OUT.npz fx fy cx cy [t_start t_end]
Intrinsics are for the full-resolution video.
"""
import sys
import time

import numpy as np

S = 4            # downsample factor
P = 64           # patch size (low-res px)
STRIDE = 32      # patch stride (low-res px)
MIN_STD = 3.0    # minimum patch texture (grey levels)
MIN_PEAK = 0.08  # minimum phase-correlation peak
MIN_INLIERS = 10


class VisualGyro:
    def __init__(self, W0, H0, fx, fy, cx, cy):
        self.fx, self.fy = fx, fy
        self.W, self.H = W0 // S, H0 // S
        starts_y = np.arange(0, self.H - P + 1, STRIDE)
        starts_x = np.arange(0, self.W - P + 1, STRIDE)
        gy, gx = np.meshgrid(starts_y, starts_x, indexing='ij')
        gy, gx = gy.ravel(), gx.ravel()
        # Patch centres in full-resolution pixels, then normalised coordinates.
        u_full = (gx + P / 2) * S - 0.5
        v_full = (gy + P / 2) * S - 0.5
        xn = (u_full - cx) / fx
        yn = (v_full - cy) / fy
        # Rotational flow model: shift = A @ theta, theta = omega * dt.
        self.A_x = np.stack([xn * yn, -(1 + xn ** 2), yn], axis=1)
        self.A_y = np.stack([1 + yn ** 2, -xn * yn, -xn], axis=1)
        self.win = np.outer(np.hanning(P), np.hanning(P)).astype(np.float32)
        self.idx_y = gy[:, None] + np.arange(P)[None, :]
        self.idx_x = gx[:, None] + np.arange(P)[None, :]

    def patches_fft(self, img):
        p = img[self.idx_y[:, :, None], self.idx_x[:, None, :]]  # (N, P, P)
        std = p.std(axis=(1, 2))
        p = (p - p.mean(axis=(1, 2), keepdims=True)) * self.win
        return np.fft.fft2(p), std

    @staticmethod
    def phase_shift(F_prev, F_cur):
        """Shift of content from prev to cur, per patch (low-res px)."""
        R = F_cur * np.conj(F_prev)
        R /= np.abs(R) + 1e-9
        r = np.fft.ifft2(R).real  # (N, P, P)
        flat = r.reshape(r.shape[0], -1)
        k = flat.argmax(axis=1)
        iy, ix = np.unravel_index(k, (P, P))
        n = np.arange(len(k))
        peak = flat[n, k]

        def parabolic(c0, cm, cp):
            den = cm - 2 * c0 + cp
            off = np.where(np.abs(den) > 1e-9, 0.5 * (cm - cp) / den, 0.0)
            return np.clip(off, -0.5, 0.5)

        dy = iy + parabolic(r[n, iy, ix], r[n, (iy - 1) % P, ix], r[n, (iy + 1) % P, ix])
        dx = ix + parabolic(r[n, iy, ix], r[n, iy, (ix - 1) % P], r[n, iy, (ix + 1) % P])
        dy = np.where(dy > P / 2, dy - P, dy)
        dx = np.where(dx > P / 2, dx - P, dx)
        return dx, dy, peak

    def fit_rotation(self, dx_px, dy_px, mask):
        """Robust fit of theta (rad) from low-res pixel shifts."""
        dxn = dx_px * S / self.fx
        dyn = dy_px * S / self.fy
        use = mask.copy()
        theta = None
        res = None
        for _ in range(5):
            if use.sum() < MIN_INLIERS:
                return None, int(use.sum()), np.inf
            A = np.concatenate([self.A_x[use], self.A_y[use]])
            b = np.concatenate([dxn[use], dyn[use]])
            theta, *_ = np.linalg.lstsq(A, b, rcond=None)
            res = np.hypot(self.A_x @ theta - dxn, self.A_y @ theta - dyn) * self.fx / S
            mad = np.median(res[use])
            thr = max(0.75, 3.0 * 1.4826 * mad)
            new_use = mask & (res < thr)
            if (new_use == use).all():
                break
            use = new_use
        if use.sum() < MIN_INLIERS:
            return None, int(use.sum()), np.inf
        rms = float(np.sqrt(np.mean(res[use] ** 2)))
        return theta, int(use.sum()), rms

    def pair(self, prev, cur):
        """theta (rad) between two prepared frames, or None."""
        dx, dy, peak = self.phase_shift(prev[0], cur[0])
        mask = (prev[1] > MIN_STD) & (cur[1] > MIN_STD) & (peak > MIN_PEAK)
        theta, n_in, rms = self.fit_rotation(dx, dy, mask)
        return theta, n_in, rms, int(mask.sum())


def compute(video_path, fx, fy, cx, cy, t_start=0.0, t_end=float('inf'), progress_every=None):
    """Angular velocity per frame pair. Returns a dict of arrays.

    progress_every: print progress to stderr every this many seconds of video.
    """
    import av
    container = av.open(str(video_path))
    stream = container.streams.video[0]
    stream.thread_type = 'AUTO'
    W0, H0 = stream.codec_context.width, stream.codec_context.height
    vg = VisualGyro(W0, H0, fx, fy, cx, cy)
    rows = []
    prev = None
    prev_t = None
    prev_img = None
    clock = time.time()
    n_frames = 0
    next_report = t_start + progress_every if progress_every else float('inf')
    if t_start > 0:
        container.seek(int(t_start / stream.time_base), stream=stream, backward=True)
    for frame in container.decode(stream):
        t = float(frame.time)
        if t < t_start:
            continue
        if t > t_end:
            break
        if t >= next_report:
            print(f'  visual gyro: {t:.0f} s of video, {time.time() - clock:.0f} s elapsed',
                  file=sys.stderr, flush=True)
            next_report += progress_every
        img = frame.reformat(width=vg.W, height=vg.H, format='gray',
                             interpolation='AREA').to_ndarray().astype(np.float32)
        n_frames += 1
        if prev_img is not None and np.abs(img - prev_img).mean() < 0.15:
            continue  # duplicate frame: keep the earlier one so dt stays right
        cur = vg.patches_fft(img)
        if prev is not None:
            theta, n_in, rms, n_tex = vg.pair(prev, cur)
            dt = t - prev_t
            om = theta / dt if (theta is not None and dt > 0) else [np.nan] * 3
            rows.append([prev_t, t, *om, n_in, rms, n_tex])
        prev, prev_t, prev_img = cur, t, img
    container.close()
    arr = np.array(rows).reshape(-1, 8)
    return dict(t0=arr[:, 0], t1=arr[:, 1], omega=arr[:, 2:5], n_inliers=arr[:, 5],
                rms=arr[:, 6], n_textured=arr[:, 7], intrinsics=np.array([fx, fy, cx, cy]),
                video_size=np.array([W0, H0]), n_frames=n_frames, seconds=time.time() - clock)


def run(video_path, out_path, fx, fy, cx, cy, t_start=0.0, t_end=float('inf')):
    d = compute(video_path, fx, fy, cx, cy, t_start, t_end)
    np.savez(out_path, **{k: v for k, v in d.items() if k not in ('n_frames', 'seconds')})
    valid = np.isfinite(d['omega'][:, 0])
    print(f'frames {d["n_frames"]}, pairs {len(valid)}, valid {valid.sum()} ({valid.mean():.0%}), '
          f'median |omega| {np.degrees(np.nanmedian(np.linalg.norm(d["omega"][valid], axis=1))):.1f} deg/s, '
          f'{d["seconds"]:.0f} s')


if __name__ == '__main__':
    args = sys.argv
    run(args[1], args[2], *(float(v) for v in args[3:7]),
        *(float(v) for v in args[7:9]))
