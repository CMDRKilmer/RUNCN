import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { incompleteLogLevel, RoutePushGate } from '@src/features/basic/sfc-route-push-gate';

describe('sfc-route-push-gate', () => {
  // Regression 4477b72e: same (key, sig) never runs twice consecutively; complete locks key until key changes.
  it('never allows duplicate runs for the same (key, signature) and locks settled complete keys', () => {
    type Op =
      | { type: 'begin'; key: string; sig: string }
      | { type: 'finish'; key: string; sig: string; complete: boolean };

    const keyArb = fc.constantFrom('K1', 'K2', 'K3');
    const sigArb = fc.constantFrom('S1', 'S2', 'S3');
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ type: fc.constant('begin' as const), key: keyArb, sig: sigArb }),
      fc.record({
        type: fc.constant('finish' as const),
        key: keyArb,
        sig: sigArb,
        complete: fc.boolean(),
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 40 }), ops => {
        const gate = new RoutePushGate();
        let activeKey: string | undefined;
        let activeSig: string | undefined;
        let pending = false;
        let complete = false;

        for (const op of ops) {
          if (op.type === 'begin') {
            const decision = gate.begin(op.key, op.sig);
            if (activeKey === op.key && complete) {
              expect(decision).toBe('settled');
            } else if (activeKey === op.key && activeSig === op.sig) {
              expect(decision).toBe(pending ? 'pending' : 'settled');
            } else {
              expect(decision).toBe('run');
              activeKey = op.key;
              activeSig = op.sig;
              pending = true;
              complete = false;
            }
          } else {
            gate.finish(op.key, op.sig, op.complete);
            if (activeKey === op.key && activeSig === op.sig) {
              pending = false;
              complete = op.complete;
            }
          }
        }
      }),
    );
  });

  it('incompleteLogLevel maps serverPlanSeen to warn/debug', () => {
    expect(incompleteLogLevel(true)).toBe('warn');
    expect(incompleteLogLevel(false)).toBe('debug');
  });
});
