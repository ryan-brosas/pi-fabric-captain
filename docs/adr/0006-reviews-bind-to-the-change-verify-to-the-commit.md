# Reviews bind to the change, verify binds to the commit
Verify results are tied to the commit SHA. Review passes are tied to `git patch-id --verbatim`, the stable patch-id with whitespace kept, which also counts file modes from git 2.41 on, so an indentation or `chmod` change needs new reviews. The Refinery refuses older git. A slice that rebases cleanly onto the integration branch keeps its reviews and re-runs verify, so a stale base doesn't cost a new round of reviews.
- Status: accepted (2026-12-11) | Considered Options: SHA-pinned reviews (v0.1; every rebase means new reviews); sending every conflict to a builder; escalating every conflict.
- Revisit if: a cleanly rebased change ever merges with reviews that would have failed against the new base.
