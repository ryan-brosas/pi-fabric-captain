import { describe, expect, test } from "bun:test";
import { proveSteps } from "gdp-wired";
import * as budget from "../laws/budget.laws.ts";
import * as driver from "../laws/driver.laws.ts";
import * as slice from "../laws/slice.laws.ts";
import * as slots from "../laws/slots.laws.ts";

// Each law file exports the real rule, a mutant (negative control) and its laws. A file may also export
// `mutants`, each naming the one law that alone must refute it.
// Typed loosely here because each file's rule has its own state shape.
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous gdp-wired rules
type Loose = any;
type LawFile = {
  name: string;
  real: Loose;
  mutant: Loose;
  mutants?: { rule: Loose; refutedBy: string | null }[];
  lawsOf: (r: Loose) => { laws: Loose[]; stepLaws: Loose[] };
};
};

const files: LawFile[] = [budget, slots, driver, slice];
// Proving the slice lifecycle takes 4-7 s on a loaded machine, past bun's 5 s default.
const PROOF_TIMEOUT_MS = 60_000;

describe("gdp-wired laws (laws/*.laws.ts)", () => {
  for (const f of files) {
    test(
      `${f.name}: every law is proven and kernel-checked`,
      () => {
        const { laws, stepLaws } = f.lawsOf(f.real);
        const v = proveSteps(f.real, laws, stepLaws);
        expect({ proven: v.proven, checked: v.checked, why: v.why }).toEqual({
          proven: true,
          checked: true,
          why: undefined,
        });
      },
      PROOF_TIMEOUT_MS,
    );

    for (const m of f.mutants ?? [{ rule: f.mutant, refutedBy: null }]) {
      test(
        `${m.rule.name}: the mutant is refuted by a real run`,
        () => {
          const { laws, stepLaws } = f.lawsOf(m.rule);
          const v = proveSteps(m.rule, laws, stepLaws);
          expect(v.proven).toBe(false);
          expect(v.run?.trace.length ?? 0).toBeGreaterThan(0);
          if (m.refutedBy === null) return;
          const law = laws.find((l) => l.name === m.refutedBy);
          const stepLaw = stepLaws.find((l) => l.name === m.refutedBy);
          expect(law ?? stepLaw).toBeDefined();
          const alone = proveSteps(m.rule, law ? [law] : [], stepLaw ? [stepLaw] : []);
          expect(alone.proven).toBe(false);
          expect(alone.run?.trace.length ?? 0).toBeGreaterThan(0);
        },
        PROOF_TIMEOUT_MS,
      );
    }
  }
});
