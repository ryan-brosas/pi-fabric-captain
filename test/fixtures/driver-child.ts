import { takeDriverLock } from "../../src/captain/service/driver-lock.js";
import { main } from "../cli-harness.js";
import { FakeHost, type Plan } from "../step-fixtures.js";

/**
 * A separate Captain process for test/captain-driver-lock.test.ts. `fg <repo> <slug>` is a foreground run,
 * `unit <repo>` is `run --unit` (systemctl stubbed), `lock <repo>` takes the driver lock directly, drops
 * every reference to it and forces garbage collection. Workers are FakeHost's; CAPTAIN_TEST_PLANS sets them.
 */
const [mode, repo = "", slug = ""] = process.argv.slice(2);
if (mode === "lock") {
  const r = takeDriverLock(repo, { unit: false, slug: null });
  Bun.gc(true);
  console.log(r.ok ? "ready" : "refused");
  setInterval(() => Bun.gc(true), 50);
} else {
  const plans = JSON.parse(process.env.CAPTAIN_TEST_PLANS ?? "{}") as Record<string, Plan>;
  const argv =
    mode === "unit"
      ? ["run", "--unit", "pi-fabric-captain@test.service", "--interval", "0.05", repo]
      : ["run", repo, slug, "--interval", "0.05"];
  const code = await main(argv, {
    host: new FakeHost(plans),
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
