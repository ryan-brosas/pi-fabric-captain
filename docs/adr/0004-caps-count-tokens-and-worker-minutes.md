# Caps count tokens and worker-minutes, not dollars
Each mission has a token cap and a worker-minute cap, and running workers get a bounded grace allowance past them. The models used through cliproxyapi report a cost of $0, so a dollar cap would never trip. It stays optional and off by default.
- Status: accepted (2026-12-11) | Considered Options: a dollar cap only (v0.1's was never incremented and reads $0); minutes only (blind to token-heavy runs); hard-stopping running workers at the cap (throws away work in flight).
- Consequences: judge runs count toward both caps and start only when a worker could. A judge runs inside a step, so while it runs nothing is metered: the overrun window of one observation stretches by up to the step's judged failures × the judge timeout (10 minutes plus 5 s grace each). A judge cut off by a Captain crash is not charged.
- Revisit if: providers start reporting real per-call cost.
