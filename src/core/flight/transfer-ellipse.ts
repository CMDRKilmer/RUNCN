interface Point {
  x: number;
  y: number;
}

// 16-point Gauss-Legendre positive nodes and weights on [-1, 1] (symmetric).
const GL16_T = [
  0.09501250983763744, 0.2816035507792589, 0.45801677765722737, 0.6178762444026438,
  0.755404408355003, 0.8656312023878318, 0.9445750230732326, 0.9894009349916499,
];
const GL16_W = [
  0.1894506104550685, 0.18260341504492358, 0.16915651939500254, 0.14959598881657674,
  0.12462897125553388, 0.09515851168249279, 0.062253523938647894, 0.0271524594117541,
];

export function ellipseBetween(origin: Point, destination: Point) {
  const dx = destination.x - origin.x;
  const dy = destination.y - origin.y;
  const chord = Math.hypot(dx, dy);
  if (!(chord > 0)) {
    throw new RangeError('Transfer endpoints must have distinct planar coordinates');
  }
  const ex = dx / chord;
  const ey = dy / chord;
  const projection = ((origin.x + destination.x) * ex + (origin.y + destination.y) * ey) / 2;
  const a = (Math.hypot(origin.x, origin.y) + Math.hypot(destination.x, destination.y)) / 2;
  const b2 = a * a - projection * projection;
  const b = Math.sqrt(b2);
  if (!(b > 0)) {
    throw new RangeError('Transfer ellipse is degenerate');
  }
  const height = Math.abs(-ey * origin.x + ex * origin.y);
  const angle = Math.atan2(height / b, chord / (2 * a));
  // The short arc is symmetric; 16-point Gauss-Legendre integrates half of it to ~1e-13.
  const mid = (Math.PI / 2 + angle) * 0.5;
  const half = (Math.PI / 2 - angle) * 0.5;
  const k2 = 1 - b2 / (a * a);
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const dt = half * GL16_T[i];
    const c1 = Math.cos(mid - dt);
    const c2 = Math.cos(mid + dt);
    sum += GL16_W[i] * (Math.sqrt(1 - k2 * c1 * c1) + Math.sqrt(1 - k2 * c2 * c2));
  }
  return { a, b, length: 2 * a * half * sum };
}
