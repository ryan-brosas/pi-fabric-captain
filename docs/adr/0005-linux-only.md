# v0.2 supports Linux only
The service is a systemd user unit. `captain start` refuses on macOS, and CI runs Linux only. A launchd path could only be tested offline here, and untested code shouldn't carry unattended merges.
- Status: accepted (2026-12-11) | Considered Options: generating launchd agents tested only offline; keeping the macOS CI job.
- Revisit if: a macOS machine is available for a live launchd test.
