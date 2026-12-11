import { type Lens, type Risk, requiredLenses } from "./kernel.js";
import type { RiskClassification } from "./types.js";

const SECURITY_PATH_PATTERN =
  /(?:^|\/)(?:auth|login|session|token|jwt|oauth|secret|crypto|password|key|middleware|rbac|permission|billing|stripe|payment|webhook|sql|migration|schema|security|policy|sandbox|eval|exec)/i;

/**
 * Code that keeps workers in bounds: the service-only actions, the spawn fence, the runners that honor it,
 * the hc client and worker host, report.json parsing, and the `run` entry point. Also any `.gitattributes`,
 * which changes what git shows reviewers and checks (`-diff` and `binary` hide a file's diff).
 */
const BOUNDARY_PATH_PATTERN =
  /(?:^|\/)(?:captain\/provider|captain\/step\/hc-host|herdr\/spawn-fence|herdr\/runner-factory|herdr\/settlement|herdr\/hc-client|herdr-runners|src\/cli)\.ts$|(?:^|\/)\.gitattributes$/;

/**
 * Bend and law files, Captain's own gate code (kernel wrapper, compiled kernel, proof gate, lens table,
 * caps, scope leases, the store's claims and transitions, the merge gate, the step core), and stateful names.
 */
const FORMAL_PATH_PATTERN =
  /(?:\.bend$|\.laws\.ts$|(?:^|\/)kernel(?:\.d)?\.m?[jt]s$|(?:^|\/)check-kernel\.ts$|(?:^|\/)captain\/(?:risk|caps|scope|store|store-workers|git-refinery|proof-check|process-group|step\/decide|step\/runner)\.ts$|(?:^|\/).*(?:quota|budget|rate[-_]?limit|ledger|state[-_]?machine))/i;

const LAW_PATH_PATTERN = /(?:^|\/)(?:SPEC|LAWS)\.bend$|(?:^|\/)laws\/[^/]+\.laws\.ts$/;

/** Each review lens runs the herdr template of the same name. */
export const LENS_TEMPLATES: Record<Lens, { template: string; runner: string }> = {
  reviewer: { template: "reviewer", runner: "herdr.reviewer" },
  "agy-reviewer": { template: "agy-reviewer", runner: "herdr.agy-reviewer" },
  "security-reviewer": { template: "security-reviewer", runner: "herdr.security-reviewer" },
  "law-guard": { template: "law-guard", runner: "herdr.law-guard" },
  "bend-prover": { template: "bend-prover", runner: "herdr.bend-prover" },
};

/**
 * The kernel risk facts for a diff, the paths behind each, and the lenses the kernel requires.
 * `lawEdits` are files whose law lines the diff removed or changed (`proof-check.lawEdits`): they count as
 * law-file edits (escalate, 4.2a) and as stateful (law-guard).
 */
export function classifyRisk(
  changedFiles: string[],
  diffLines: number,
  lawEdits: readonly string[] = [],
): RiskClassification {
  const securityPaths = changedFiles.filter(
    (f) => SECURITY_PATH_PATTERN.test(f) || BOUNDARY_PATH_PATTERN.test(f),
  );
  const formalPaths = changedFiles.filter((f) => FORMAL_PATH_PATTERN.test(f));
  const bendPaths = formalPaths.filter((f) => f.endsWith(".bend"));
  const join = (a: string[], b: readonly string[]) => [...new Set([...a, ...b])];
  const statefulPaths = join(
    formalPaths.filter((f) => !f.endsWith(".bend")),
    lawEdits,
  );
  const lawPaths = join(
    changedFiles.filter((f) => LAW_PATH_PATTERN.test(f)),
    lawEdits,
  );
  const risk: Risk = {
    lines: diffLines,
    security: securityPaths.length > 0,
    stateful: statefulPaths.length > 0,
    bend: bendPaths.length > 0,
    laws: lawPaths.length > 0,
  };
  return {
    ...risk,
    changedFiles,
    securityPaths,
    statefulPaths,
    bendPaths,
    lawPaths,
    lenses: requiredLenses(risk),
  };
}
