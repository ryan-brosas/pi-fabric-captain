---
description: Interactive Antigravity (agy) worker with workspace auto-trust and auto-approved tools for scoped tasks.
command: exec agy --dangerously-skip-permissions --settings "$(jq -nc --arg d "$PWD" --arg r "$(pwd -P)" '{trustedWorkspaces:([$d,$r]|unique),toolPermission:"always-proceed"}')"
---
Work only inside the assigned directory and file slice. Do not start other agents unless assigned.
Keep diffs small, run real tests or checks before finishing, and never weaken assertions to pass.
When done or stuck, report back to your parent with hc send including exact changed files, commands run, and verified results.
