# Captain | Words for planning, running and landing unattended missions. Draft written by the agent from the v0.2 design; you own this file, so edit it before merging.

## Language

**Mission**: A goal in one repo, broken into **slices** and run by the **Captain service** until it is **landed**, discarded or ended. | _Avoid_: run, job, project
**Slice**: One unit of work in a **mission**, with its own file scope, worktree and branch. | _Avoid_: task, ticket, bead
**Captain service**: The background process for one repo, and that repo's only **driver**. | _Avoid_: daemon, captain actor
**Driver**: The one process allowed to claim **slices**, start **workers** and merge in a repo. | _Avoid_: owner, controller
**Step**: One pass of the **Captain service** that reads state, reconciles it, and advances each **mission** as far as the **kernel** allows. | _Avoid_: tick, wake, cycle
**Worker**: Any agent the **Captain service** starts for a **mission**: a **builder**, a **reviewer** or a **judge**. | _Avoid_: seat, actor, runner
**Builder**: A **worker** that writes a **slice**'s change. | _Avoid_: implementer, coder
**Reviewer**: A **worker** that reviews one **slice** for one **lens**, without seeing other reviews. | _Avoid_: auditor
**Lens**: One kind of review a **slice** can require, run by exactly one template. | _Avoid_: reviewer type, review kind
**Judge**: A one-shot **worker** that decides whether a failed **slice** is retried, split or **escalated**. | _Avoid_: planner, supervisor
**Verify**: The checks run on a **slice**'s exact commit before it may merge. | _Avoid_: test run, CI
**Integration branch**: The branch where a **mission**'s **slices** merge, and the only shared branch Captain writes. | _Avoid_: target branch, staging
**Land**: Merging a finished **mission**'s **integration branch** into main, which only you do. | _Avoid_: ship, release, promote
**Accept Card**: A question Captain raises when it needs you. | _Avoid_: decision, ticket, alert
**Escalate**: Stop a **slice** or **mission** and raise an **Accept Card**. | _Avoid_: page, flag
**Budget**: The set of **caps** on one **mission**. | _Avoid_: quota
**Cap**: One hard limit in a **budget**, on tokens, worker-minutes or, optionally, dollars. | _Avoid_: ceiling, limit
**Grace**: The bounded amount a running **worker** may spend past a **cap** before it is stopped. | _Avoid_: overdraft, buffer
**Slot**: Permission for one **worker** to run, drawn from one pool shared by every repo on the machine. | _Avoid_: seat, concurrency
**Kernel**: The proven functions that make every one-step **driver** decision. | _Avoid_: gate laws, core
**Law**: A rule that the **kernel**, or any sequence of **steps**, must always obey, written down and machine-checked. | _Avoid_: invariant, policy
