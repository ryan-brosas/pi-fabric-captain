# Captain merges only into the integration branch; you land
Unattended merges go only into `captain/<slug>/integration`. Captain never writes `main` and never pushes. A "Ready to land" Accept Card shows the merge command you run yourself, and cleanup waits until `main` really contains the integration SHA.
- Status: accepted (2026-12-11) | Considered Options: merging into `main` locally when checks pass; Captain landing on a click; an Accept Card for every merge (stops unattended runs).
- Revisit if: you want Captain to open pull requests on a remote.
