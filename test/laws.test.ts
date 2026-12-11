import { describe, expect, test } from "bun:test";
import { proveSteps } from "gdp-wired";
import * as budget from "../laws/budget.laws.ts";
import * as driver from "../laws/driver.laws.ts";
import * as slice from "../laws/slice.laws.ts";
import * as slots from "../laws/slots.laws.ts";

// Each law file exports the real rule, a mutant (negative control), optionally more mutants, and its laws.
// Typed loosely here because each file's rule has its own state shape.
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous gdp-wired rules
type LawFile = {
  name: string;
  real: any;
  mutant: any;
  mutants?: any[];
  lawsOf: (r: any) => { laws: any[]; stepLaws: any[] };
};

const files: LawFile[] = [budget, slots, driver, slice];

describe("gdp-wired laws (laws/*.laws.ts)", () => {
  for (const f of files) {
    test(`${f.name}: every law is proven and kernel-checked`, () => {
      const { laws, stepLaws } = f.lawsOf(f.real);
      const v = proveSteps(f.real, laws, stepLaws);
      expect({ proven: v.proven, checked: v.checked, why: v.why }).toEqual({
        proven: true,
        checked: true,
        why: undefined,
      });
    });

    for (const m of f.mutants ?? [f.mutant]) {
      test(`${m.name}: the mutant is refuted by a real run`, () => {
        const { laws, stepLaws } = f.lawsOf(m);
        const v = proveSteps(m, laws, stepLaws);
        expect(v.proven).toBe(false);
        expect(v.run?.trace.length ?? 0).toBeGreaterThan(0);
      });
    }
  }
});
