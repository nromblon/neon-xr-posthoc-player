import numpy as np
D2R = np.pi / 180
def Rx(a):
    c, s = np.cos(a), np.sin(a); return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
def Ry(a):
    c, s = np.cos(a), np.sin(a); return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
def Rz(a):
    c, s = np.cos(a), np.sin(a); return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])
F = np.diag([1.0, -1.0, 1.0])
def unity_euler_to_cv(x, y, z):
    return F @ (Ry(y * D2R) @ Rx(x * D2R) @ Rz(z * D2R)) @ F
def cv_to_unity_euler(R):
    Q = F @ R @ F
    return np.degrees([np.arcsin(np.clip(-Q[1, 2], -1, 1)), np.arctan2(Q[0, 2], Q[2, 2]), np.arctan2(Q[1, 0], Q[1, 1])])
