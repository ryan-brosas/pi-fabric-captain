import fs from "node:fs";
import { driverHolder, takeDriverLock, withDriverLock } from "../../src/captain/service/driver-lock.js";
import type { Observation } from "../../src/captain/step/types.js";
import type { WorkerRecord } from "../../src/captain/types.js";
import { main } from "../cli-harness.js";
import { FakeHost, type Plan } from "../step-fixtures.js";

/**
 * A separate Captain process for test/captain-driver-lock*.test.ts. `fg <repo> <slug>` is a foreground run,
 * `unit <repo>` is `run --unit` (systemctl stubbed), `lock <repo>` takes the driver lock directly, then
 * does what a holder may do with its own lock (driverHolder, a second take, an empty withDriverLock), drops
 * every reference to it and forces garbage collection. Workers are FakeHost's; CAPTAIN_TEST_PLANS sets them.
 * With CAPTAIN_TEST_ADOPT=<file>, a worker another process started reads as running, as real `hc --keep`
 * workers outlive a Ctrl-C'd run, and settles completed once <file> exists.
 */
class AdoptHost extends FakeHost {
  constructor(
    plans: Record<string, Plan>,
    private readonly done: string,
  ) {
    super(plans);
  }
  override async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    const mine = new Set(this.started.map((r) => r.labels.worker));
    const own = await super.observe(workers.filter((w) => mine.has(w.id)));
    const adopted = workers
      .filter((w) => !mine.has(w.id))
      .map(
        (w): Observation =>
          fs.existsSync(this.done)
            ? { workerId: w.id, state: "settled", outcome: "completed", verdict: null, summary: "adopted" }
            : { workerId: w.id, state: "running" },
      );
    return [...own, ...adopted];
  }
}

const [mode, repo = "", slug = ""] = process.argv.slice(2);
if (mode === "lock") {
  const role = { unit: false, slug: null };
  const r = takeDriverLock(repo, role);
  // Review N1: none of these may drop the lock this process holds.
  driverHolder(repo);
  const again = takeDriverLock(repo, role);
  await withDriverLock(repo, role, async () => {});
  Bun.gc(true);
  console.log(r.ok && !again.ok ? "ready" : "refused");
  setInterval(() => Bun.gc(true), 50);
} else {
  const plans = JSON.parse(process.env.CAPTAIN_TEST_PLANS ?? "{}") as Record<string, Plan>;
  const argv =
    mode === "unit"
      ? ["run", "--unit", "pi-fabric-captain@test.service", "--interval", "0.05", repo]
      : ["run", repo, slug, "--interval", "0.05"];
  const code = await main(argv, {
    host: process.env.CAPTAIN_TEST_ADOPT
      ? new AdoptHost(plans, process.env.CAPTAIN_TEST_ADOPT)
      : new FakeHost(plans),
    envFile: "/nonexistent-captain-test-env",
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    run: (file, args) => {
      console.log(`ran ${file} ${args.join(" ")}`);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  process.exit(code);
}
