#!/bin/sh
# 4.3 prereq probe: does `hc run` pass the caller's environment to template terminals? (answer, hc 0.1.23: no)
# Manual only; no test runs it. It starts its own `hc` core under a scratch HC_SESSION and XDG_* in
# /tmp/captain-envprobe-XXXX, never the user's server or terminals. Stop that scratch core afterwards
# with the same HC_SESSION and XDG_* it prints.
set -u
S=$(mktemp -d /tmp/captain-envprobe-XXXX)
mkdir -p $S/config/herdr-core/templates $S/state $S/runtime && chmod 700 $S/runtime
cat > $S/config/herdr-core/templates/probe.md <<EOF
---
description: env probe
command: sh
ready: quiet
---
printf '%s|%s\n' "\${PROBE:-unset}" "\${PI_CODING_AGENT_SESSION_DIR:-unset}" >> $S/out.txt
EOF
cat $S/config/herdr-core/templates/probe.md
export HC_SESSION=capenv-$$ XDG_CONFIG_HOME=$S/config XDG_STATE_HOME=$S/state XDG_RUNTIME_DIR=$S/runtime
unset HC_TERMINAL_ID HC_SOCKET
echo "--- start server with PROBE=server"
PROBE=server PI_CODING_AGENT_SESSION_DIR=$S/sess-server hc server start 2>&1
hc server status 2>&1 | head -5
echo "--- run 1 caller PROBE=caller1"
PROBE=caller1 PI_CODING_AGENT_SESSION_DIR=$S/sess-caller1 timeout 30 hc run --bg --no-parent --name probe1 probe x 2>&1
sleep 4
echo "--- run 2 caller PROBE=caller2"
PROBE=caller2 PI_CODING_AGENT_SESSION_DIR=$S/sess-caller2 timeout 30 hc run --bg --no-parent --name probe2 probe x 2>&1
sleep 4
echo "--- out"; cat $S/out.txt 2>&1
echo "--- screen"; hc read probe2 2>&1 | tail -5
ls $S/runtime
echo "SCRATCH=$S HC_SESSION=$HC_SESSION"
