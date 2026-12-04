// Compare gl-matrix fromEuler default order with Unity Quaternion.Euler (q = qy*qx*qz).
const { quat, vec3, glMatrix } = require('E:/NeilRomblon/Projects/neon-xr-posthoc-player/node_modules/gl-matrix/cjs/index.js');
const deg = Math.PI / 180;
function unityEuler(x, y, z) {
  const qx = quat.setAxisAngle(quat.create(), [1, 0, 0], x * deg);
  const qy = quat.setAxisAngle(quat.create(), [0, 1, 0], y * deg);
  const qz = quat.setAxisAngle(quat.create(), [0, 0, 1], z * deg);
  const q = quat.create();
  quat.multiply(q, qy, qx);
  quat.multiply(q, q, qz);
  return q;
}
const angle = (a, b) => quat.getAngle(a, b) / deg;
console.log('default ANGLE_ORDER =', glMatrix.ANGLE_ORDER);
const cases = {
  'June 11 official mount': [4.736955642700195, 0.7065747380256653, 1.4899568557739258],
  'P1 Apr 14': [1.487, 1.198, 351.647],
  'readysetgo Apr 13': [13.19, 0.97, 3.23],
  'mrtk-and-hideye modified': [26, 0.79, 1.49],
};
for (const [name, [x, y, z]] of Object.entries(cases)) {
  const u = unityEuler(x, y, z);
  const gDefault = quat.fromEuler(quat.create(), x, y, z);
  const gYXZ = quat.fromEuler(quat.create(), x, y, z, 'yxz');
  // Pixel effect at the image centre: rotate the forward ray, project with fx = 610.
  const fwd = [0, 0, 1];
  const a = vec3.transformQuat(vec3.create(), fwd, u);
  const b = vec3.transformQuat(vec3.create(), fwd, gDefault);
  const px = [610 * (b[0] / b[2] - a[0] / a[2]), 610 * (b[1] / b[2] - a[1] / a[2])];
  console.log(`${name}: |default - unity| = ${angle(gDefault, u).toFixed(3)} deg, |yxz - unity| = ${angle(gYXZ, u).toExponential(1)} deg, centre shift = (${px[0].toFixed(1)}, ${px[1].toFixed(1)}) px`);
}
