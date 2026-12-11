# Caps count tokens and worker-minutes, not dollars
Each mission has a token cap and a worker-minute cap, and running workers get a bounded grace allowance past them. The models used through cliproxyapi report a cost of $0, so a dollar cap would never trip. It stays optional and off by default.
- Status: accepted (2026-12-11) | Considered Options: a dollar cap only (v0.1's was never incremented and reads $0); minutes only (blind to token-heavy runs); hard-stopping running workers at the cap (throws away work in flight).
- Revisit if: providers start reporting real per-call cost.
