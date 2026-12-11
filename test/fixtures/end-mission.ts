// Ends a mission from a second process, as another run of the same mission would: `bun end-mission.ts <repo> <slug>`.
import { CaptainStore } from "../../src/captain/store.ts";

const [repo, slug] = process.argv.slice(2);
if (!repo || !slug) throw new Error("usage: end-mission.ts <repo> <slug>");
const store = new CaptainStore(repo);
try {
  if (!store.meter.end(slug, "another run", Date.now())) process.exit(3);
} finally {
  store.close();
}
