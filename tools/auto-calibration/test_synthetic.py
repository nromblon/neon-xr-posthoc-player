"""Check visual_gyro on frames rendered from a known camera rotation."""
import av, numpy as np
from scipy.ndimage import map_coordinates
from scipy.spatial.transform import Rotation as Rot
from visual_gyro import VisualGyro

video = r'E:/NeilRomblon/Projects/neon-xr-posthoc-player/Sample Data/xr-mount_recording-frustum-calibration_2026-06-11/scene_com.oculus.vrshell-20260611-160921-0.mp4'
c = av.open(video); s = c.streams.video[0]
c.seek(int(8 / s.time_base), stream=s, backward=True)
for f in c.decode(s):
    if f.time >= 8: I0 = f.to_ndarray(format='gray').astype(np.float32); break
fx, fy, cx, cy = 610.57, 610.16, 511.92, 447.78
K = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1.0]]); Ki = np.linalg.inv(K)
vs, us = np.mgrid[0:1024, 0:1024].astype(np.float64)
pix = np.stack([us.ravel(), vs.ravel(), np.ones(us.size)])

def render(R_ref_cam):
    r = R_ref_cam @ (Ki @ pix)
    p = K @ r
    u, v = p[0] / p[2], p[1] / p[2]
    out = map_coordinates(I0, [v, u], order=1, cval=0.0).reshape(1024, 1024)
    return out

vg = VisualGyro(1024, 1024, fx, fy, cx, cy)
def low(img): return img.reshape(256, 4, 256, 4).mean(axis=(1, 3))
dt = 1 / 30
rng = np.random.default_rng(0)
errs = []
for trial in range(6):
    w = rng.normal(size=3); w = w / np.linalg.norm(w) * np.radians(rng.uniform(20, 120))  # rad/s
    R0 = Rot.from_rotvec(rng.normal(size=3) * 0.03).as_matrix()
    R1 = R0 @ Rot.from_rotvec(w * dt).as_matrix()   # body-frame angular velocity
    a = vg.patches_fft(low(render(R0))); b = vg.patches_fft(low(render(R1)))
    theta, n_in, rms, n_tex = vg.pair(a, b)
    est = theta / dt
    ang = np.degrees(np.arccos(np.clip(est @ w / np.linalg.norm(est) / np.linalg.norm(w), -1, 1)))
    print(f'true {np.degrees(w).round(1)} deg/s  est {np.degrees(est).round(1)}  dir err {ang:.2f} deg  '
          f'mag ratio {np.linalg.norm(est)/np.linalg.norm(w):.3f}  inliers {n_in}/{n_tex} rms {rms:.2f}px')
