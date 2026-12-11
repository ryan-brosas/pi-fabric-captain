# Gate decisions run as a proven Bend kernel
One-step gate decisions are written in Bend, proven with `bend PROOF.bend --verdict`, and compiled to the `kernel.mjs` that actually runs, so the proof covers the shipped function and not a model of it. gdp-wired law files check sequences of steps. `SPEC.bend` and `LAWS.bend` belong to the human, and any slice that edits them escalates.
- Status: accepted (2026-12-11) | Considered Options: TypeScript gates plus committed gdp-wired law files (model and code can drift); Bend only (no checks across interleaved steps, leases and restarts); v0.1's gdp-wired proofs (never committed, so they can't be re-run).
- Revisit if: the kernel milestone can't prove all five decisions. Then switch to TypeScript gates plus gdp-wired and record the switch here.
