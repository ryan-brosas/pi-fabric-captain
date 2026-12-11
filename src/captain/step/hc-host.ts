import path from "node:path";
import { evaluateSettlement } from "../../herdr/settlement.js";
import type { HerdrClient, HerdrReportPayload, HerdrTerminalInfo } from "../../herdr/types.js";
import type { WorkerOutcome, WorkerRecord } from "../types.js";
import { cleanScreen, readWorkerReport, redactSecrets, settlingReport } from "./report.js";
import type { Observation, WorkerHost, WorkerStartRequest } from "./types.js";

/** A failed `hc` call. `observe` treats only these as an outage; any other error is a bug and throws. */
export class HcCallError extends Error {}

const hc = <T>(call: Promise<T>): Promise<T> =>
  call.catch((err: unknown) => {
    throw new HcCallError(err instanceof Error ? err.message : String(err), { cause: err });
  });

export interface HcWorkerHostOptions {
  client: HerdrClient;
  /** Runs workers on this `hc` machine. Default: the local core. */
  machine?: string;
  /** How long a live terminal may sit at OSC `done` without report.json before it settles. Default 2.5 s, as in `herdr.*` runners. */
  doneGraceMs?: number;
  now?: () => number;
}

/** A unique, valid `hc` terminal name (1-32 of a-z 0-9 - _) for a human to find the worker by. */
function terminalName(req: WorkerStartRequest): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  return `cap-${clean(req.sliceId).slice(0, 14)}-${clean(req.labels.worker).slice(-12)}`.slice(0, 32);
}

function settled(
  workerId: string,
  outcome: WorkerOutcome,
  report: HerdrReportPayload | null,
  summary: string,
): Observation {
  return { workerId, state: "settled", outcome, verdict: report?.verdict ?? null, summary };
}

/**
 * Settles on `report.json` plus terminal state (`evaluateSettlement`), and fails closed: a worker
 * settles `completed` only with a completed report, and a terminal that ends or is gone without one fails.
 */
function observeTerminal(
  w: WorkerRecord,
  terminal: HerdrTerminalInfo | null,
  report: HerdrReportPayload | null,
  screenTail: string,
  saysCompleted: boolean,
  idleGraceElapsed: boolean,
): Observation {
  const decision = evaluateSettlement({ terminal, report, screenTail, idleGraceElapsed });
  const summary = report?.summary ?? report?.output ?? "";
  switch (decision.kind) {
    case "continue":
      return { workerId: w.id, state: "running" };
    case "question":
      return settled(w.id, "blocked", report, report?.blockedReason ?? (summary || decision.message));
    case "fail":
      return settled(w.id, "failed", report, decision.error);
    case "finish": {
      if (!report) return settled(w.id, "failed", null, `Ended without report.json: ${decision.output}`);
      if (report.status !== "completed") return settled(w.id, report.status, report, summary);
      if (!saysCompleted)
        return settled(w.id, "failed", report, 'report.json does not say "status": "completed"');
      const outcome = decision.status === "completed" ? "completed" : "failed";
      return settled(w.id, outcome, report, summary || decision.output);
    }
  }
}

/** Shells `hc --keep` may open in place of a program it could not resume. */
const RECOVERY_SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "nu"]);

/**
 * Whether `hc --keep` could not resume a lost worker and opened a shell in its place. Probed on hc
 * 0.1.23: after the loss `hc get` shows `argv: ["/usr/bin/bash"]` and `template: null` (it was the
 * template's name, or `"direct"`). So it is a live terminal whose argv is one word naming a shell and
 * whose template is null. A template (`["sh","-c",...]`), a resume command (`bash -ic ...`), a raw
 * program (`["sleep","301"]`, `["/x/script"]`) or an hc that does not report `template` never counts.
 */
export function isRecoveryShell(terminal: HerdrTerminalInfo | null): boolean {
  if (terminal?.state !== "live" || terminal.template !== null) return false;
  const argv = terminal.argv ?? [];
  return argv.length === 1 && RECOVERY_SHELLS.has(path.basename(argv[0] as string));
}

/**
 * A worker whose terminal came back as a recovery shell: report.json, read again now, decides. A report
 * the worker finished before the loss is trusted as any report is (the step then verifies git again);
 * none means a failed attempt, which goes through retry and the judge.
 */
function unresumed(
  w: WorkerRecord,
  terminal: HerdrTerminalInfo,
  report: HerdrReportPayload | null,
  saysCompleted: boolean,
): Observation {
  if (!report) {
    const shell = terminal.argv?.[0] ?? "a shell";
    return settled(
      w.id,
      "failed",
      null,
      `Could not resume after a restart: hc --keep opened ${shell} in its place`,
    );
  }
  const summary = report.summary ?? report.output ?? "";
  if (report.status !== "completed") return settled(w.id, report.status, report, summary);
  if (!saysCompleted)
    return settled(w.id, "failed", report, 'report.json does not say "status": "completed"');
  return settled(w.id, "completed", report, summary);
}

/** report.json text becomes the summary too: a worker that echoes its prompt there must not store its token. */
function cleanReport(
  report: HerdrReportPayload | null,
  token: string | undefined,
): HerdrReportPayload | null {
  if (!report) return null;
  const clean = { ...report };
  for (const key of ["summary", "output", "blockedReason"] as const) {
    const value = clean[key];
    if (typeof value === "string") clean[key] = redactSecrets(value, token);
  }
  return clean;
}

/** Runs builders and reviewers as `hc` template terminals, driving `HerdrClient` directly. */
export class HcWorkerHost implements WorkerHost {
  private readonly client: HerdrClient;
  private readonly machine: string | undefined;
  private readonly doneGraceMs: number;
  private readonly now: () => number;
  /** When each live worker was first seen at `done` without report.json. A restart starts the grace again. */
  private readonly doneSince = new Map<string, number>();
  /** Each live worker's token, in memory only, to redact its exact string. A restart forgets them. */
  private readonly tokens = new Map<string, string>();

  constructor(options: HcWorkerHostOptions) {
    this.client = options.client;
    this.machine = options.machine;
    this.doneGraceMs = options.doneGraceMs ?? 2_500;
    this.now = options.now ?? Date.now;
  }

  /** True once a live terminal has sat at `done` without report.json for the grace period. */
  private doneGraceElapsed(
    id: string,
    terminal: HerdrTerminalInfo | null,
    report: HerdrReportPayload | null,
  ): boolean {
    if (terminal?.state !== "live" || terminal.status !== "done" || report) {
      this.doneSince.delete(id);
      return false;
    }
    const since = this.doneSince.get(id) ?? this.now();
    this.doneSince.set(id, since);
    return this.now() - since >= this.doneGraceMs;
  }

  /** Starts the template in the background, kept, with the request's labels. */
  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    if (req.token) this.tokens.set(req.labels.worker, req.token);
    const run = await this.client.run({
      argv: [req.template, req.prompt],
      name: terminalName(req),
      cwd: req.cwd,
      machine: this.machine,
      labels: { ...req.labels },
      background: true,
      keep: true,
      outliveParent: true,
      noParent: true,
      noNotify: true,
    });
    if (run.firstMessageSent === false) {
      await this.stop(run.address);
      throw new Error(
        `${req.template} did not take its task (${run.firstMessageReason ?? "not ready"}); stopped ${run.address}`,
      );
    }
    return { terminal: run.address };
  }

  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    // A failed `hc` call leaves that worker running; the next step looks again. Other errors throw.
    return Promise.all(
      workers.map((w) =>
        this.observeOne(w).catch((err: unknown): Observation => {
          if (err instanceof HcCallError) return { workerId: w.id, state: "running" };
          throw err;
        }),
      ),
    );
  }

  private async observeOne(w: WorkerRecord): Promise<Observation> {
    if (w.terminal === null) {
      const [found] = await hc(this.client.ls({ all: true, labels: { worker: w.id } }));
      if (!found) {
        this.tokens.delete(w.id);
        return settled(w.id, "failed", null, "No terminal with this worker's label: never started");
      }
      return { workerId: w.id, state: "running", terminal: found.address };
    }
    const terminal = await hc(this.client.get(w.terminal));
    const read = readWorkerReport(w.reportPath, w.tokenHash);
    const token = this.tokens.get(w.id);
    const report = cleanReport(settlingReport(read), token);
    if (terminal !== null && isRecoveryShell(terminal)) {
      // The shell would idle forever with no status: kill it, then settle on the report alone.
      await this.stop(w.terminal);
      this.doneSince.delete(w.id);
      this.tokens.delete(w.id);
      return unresumed(w, terminal, report, read.kind === "ok" && read.saysCompleted);
    }
    const graceElapsed = this.doneGraceElapsed(w.id, terminal, report);
    const needsScreen =
      terminal !== null &&
      (terminal.state !== "live" ||
        terminal.status === "blocked" ||
        terminal.status === "error" ||
        graceElapsed);
    const screen = needsScreen ? await this.client.read(w.terminal, 100).catch(() => "") : "";
    // Screen text becomes the summary that is stored, traced and put in a judge prompt.
    const screenTail = cleanScreen(screen, token);
    const saysCompleted = read.kind === "ok" && read.saysCompleted;
    const obs = observeTerminal(w, terminal, report, screenTail, saysCompleted, graceElapsed);
    if (obs.state !== "settled") return obs;
    // A worker that settles at OSC blocked or error is still live: kill it first, so it can't write
    // into the worktree while a retry runs. A failed kill leaves it running for the next step.
    if (terminal?.state === "live" && (terminal.status === "blocked" || terminal.status === "error")) {
      await this.stop(w.terminal);
    }
    this.doneSince.delete(w.id);
    this.tokens.delete(w.id);
    return obs;
  }

  async templates(): Promise<string[]> {
    return (await hc(this.client.templates())).map((t) => t.name);
  }

  /** Kills that terminal only. A terminal that is gone or already ended counts as stopped. */
  async stop(terminal: string): Promise<void> {
    try {
      await hc(this.client.kill(terminal));
    } catch (err) {
      const after = await hc(this.client.get(terminal));
      if (after === null || after.state !== "live") return;
      throw err;
    }
  }
}
