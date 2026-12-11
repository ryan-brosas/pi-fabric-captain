// Runs a step start's merge recovery from a second process, as another run of the same mission would:
// `bun recover-merges.ts <repo> <slug>`. Prints what it found as JSON.
import { recoverMerges } from "../../src/captain/git-merge-undo.ts";
import { CaptainStore } from "../../src/captain/store.ts";

const [repo, slug] = process.argv.slice(2);
if (!repo || !slug) throw new Error("usage: recover-merges.ts <repo> <slug>");
const store = new CaptainStore(repo);
try {
  console.log(JSON.stringify(recoverMerges(store, slug, Date.now())));
} finally {
  store.close();
}
