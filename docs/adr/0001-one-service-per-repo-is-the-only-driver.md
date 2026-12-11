# One Captain service per repo is the only driver
v0.1 let any Pi session claim, spawn and merge by following `actor-protocol.md`. In v0.2 one systemd user service per repo runs the mission loop in code, and Pi sessions can only plan, watch, pause and answer Accept Cards, so no two drivers can race on one repo.
- Status: accepted (2026-12-11) | Considered Options: Pi sessions driving the loop (dies when Pi closes, two drivers race); one machine-wide service with a repo registry (one crash stops every repo); a durable actor inside pi-fabric's daemon (depends on internals we don't control, and the daemon exits when idle).
- Revisit if: pi-fabric ships a supported, restart-durable host for code-owned loops.
