import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ellipseBetween } from '@src/core/flight/transfer-ellipse';

describe('core/flight/transfer-ellipse', () => {
  // Invariant: arc length is symmetric, rotation-invariant, and >= straight-line chord.
  it('is symmetric, rotation-invariant, and never shorter than the chord', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1e6, max: 5e8, noNaN: true }),
        fc.double({ min: 1e6, max: 5e8, noNaN: true }),
        fc.double({ min: 0, max: Math.PI * 2, noNaN: true }),
        fc.double({ min: 0.1, max: Math.PI - 0.1, noNaN: true }),
        fc.double({ min: 0, max: Math.PI * 2, noNaN: true }),
        (r1, r2, a1, delta, rot) => {
          const p1 = { x: r1 * Math.cos(a1), y: r1 * Math.sin(a1) };
          const p2 = { x: r2 * Math.cos(a1 + delta), y: r2 * Math.sin(a1 + delta) };
          const q1 = { x: r1 * Math.cos(a1 + rot), y: r1 * Math.sin(a1 + rot) };
          const q2 = { x: r2 * Math.cos(a1 + delta + rot), y: r2 * Math.sin(a1 + delta + rot) };

          const forward = ellipseBetween(p1, p2);
          const reverse = ellipseBetween(p2, p1);
          const rotated = ellipseBetween(q1, q2);
          const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);

          expect(forward.length).toBeGreaterThanOrEqual(chord - 1e-6);
          expect(Math.abs(forward.length - reverse.length) / forward.length).toBeLessThan(1e-11);
          expect(Math.abs(forward.length - rotated.length) / forward.length).toBeLessThan(1e-11);
        },
      ),
    );
  });
});
