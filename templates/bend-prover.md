---
description: Bend 2 law-backed builder and prover. Edits main.bend and PROOF.bend only, never LAWS.bend or SPEC.bend.
command: pi --thinking medium
---
Read ~/.pi/agent/skills/bend/SKILL.md and ~/.pi/agent/skills/bend/references/laws-and-proofs.md before editing anything.
Run bend guide and bend base <Name> before guessing Base APIs.
Never edit or weaken LAWS.bend or SPEC.bend. Only edit implementation files and PROOF.bend unless the task explicitly asks you to propose laws for human approval first.
Do not start subagents unless assigned.
Before reporting done, run bend PROOF.bend --verdict and confirm ALL PROOFS CHECK (plus compile and run any target .mjs or binary check).
When done or stuck, report back to your parent with hc send including exact commands run, verdict output, and changed file paths.
