// Same frozen source fixtures and budgets for baseline/candidate, no inference.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { reviewScenarios, createReviewContext } from "./fixtures/task-focus-review.mjs";

const root = path.resolve(process.argv[2] || ".");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const files = {
  focus: path.join(root, "packages/full-runtime/src/context/task-focus.mjs"),
  context: path.join(root, "packages/full-runtime/src/context/index.mjs"),
  fixture: fileURLToPath(new URL("./fixtures/task-focus-review.mjs", import.meta.url)),
};
const hashes = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([kind, file]) => [kind, hash(await fs.readFile(file))])));
const { taskFocus } = await import(pathToFileURL(files.focus));
const { createContextService } = await import(pathToFileURL(files.context));
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const results = [];
for (const scenario of reviewScenarios()) {
  for (const detail of ["compact", "expanded"]) {
    const budgetBytes = detail === "expanded" ? 16000 : 12000;
    const { service, args } = createReviewContext(createContextService, scenario);
    for (let index = 0; index < 20; index++) {
      taskFocus({ ...scenario, detail });
      await service.compose({ ...args, detail, budgetBytes });
    }
    const focusMs = [], composeMs = [];
    let pack;
    for (let index = 0; index < 100; index++) {
      const startFocus = performance.now();
      taskFocus({ ...scenario, detail });
      focusMs.push(performance.now() - startFocus);
      const startCompose = performance.now();
      pack = await service.compose({ ...args, detail, budgetBytes });
      composeMs.push(performance.now() - startCompose);
    }
    const requirements = pack.items.filter(row => row.kind === "user-requirement").map(row => row.content);
    const unchangedRequirements = JSON.stringify(requirements) === JSON.stringify(scenario.requirements) &&
      pack.items.some(row => row.kind === "recorded-requirement" && row.content === "Keep transport authorization intact.");
    results.push({
      scenario: scenario.name, detail, iterations: 100, warmups: 20,
      focusMedianMs: percentile(focusMs, 0.5), focusP95Ms: percentile(focusMs, 0.95),
      composeMedianMs: percentile(composeMs, 0.5), composeP95Ms: percentile(composeMs, 0.95),
      payloadBytes: Buffer.byteLength(JSON.stringify(pack), "utf8"), budgetBytes,
      selectedFiles: pack.taskFocus.selectedFiles, deliveredFiles: pack.taskFocus.deliveredFiles,
      unchangedRequirements, requiredContextUnavailable: pack.requiredContextUnavailable,
      guardSnippets: pack.items.filter(row => row.kind === "code-candidate").reduce((sum, row) => sum + (row.content.nearbyControlFlow?.length ?? 0), 0),
    });
  }
}
console.log(JSON.stringify({
  sourceRoot: root, hashes, node: process.version, platform: process.platform, results,
  limitations: [
    "Local deterministic retrieval/composition only, with frozen immutable fixtures and no disk/index/model work inside timing.",
    "Measurements do not establish native Instant, High or Extra High task completion or quality.",
    "Compact/expanded are context detail options available to every model, not imposed reasoning tiers.",
    "Synthetic regression fixtures, not untouched model-quality holdouts; source and fixture hashes accompany every run.",
  ],
}, null, 2));
if (results.some(row => !row.unchangedRequirements || row.requiredContextUnavailable !== false || row.payloadBytes > row.budgetBytes)) process.exitCode = 1;
