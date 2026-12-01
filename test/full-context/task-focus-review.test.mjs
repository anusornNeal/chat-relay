import assert from "node:assert/strict";
import test from "node:test";
import { taskFocus } from "../../packages/full-runtime/src/context/task-focus.mjs";
import { createContextService } from "../../packages/full-runtime/src/context/index.mjs";
import {
  laterGuardScenario, inlineFallbackScenario, sharedOutputsScenario, sameLineImportsScenario,
  metadataHeavyScenario, createReviewContext,
} from "../fixtures/task-focus-review.mjs";

const declarations = row => [row.content.declaration, ...(row.content.declarationAnchors ?? [])].filter(Boolean);
const representedCriteria = rows => [...new Set(rows.flatMap(row => [
  ...(row.content.pathCriteria ?? []),
  ...declarations(row).flatMap(anchor => anchor.criteria ?? []),
]))].sort((a, b) => a - b);

test("late criteria still contribute retrieval keywords when earlier criteria are long", () => {
  const scenario=sharedOutputsScenario();
  const late={path:"misc/opaque.ts",text:"export const result = lateGuardGate ? true : false;",fingerprint:"sha256:late-opaque"};
  const filler=Array.from({length:40},(_,i)=>"irrelevantToken"+i).join(" ");
  const sources={...scenario.files,files:[...scenario.files.files,late]};
  const query="generic lifecycle";
  const without=taskFocus({...scenario,files:sources,query,requirements:[filler]});
  const withLate=taskFocus({...scenario,files:sources,query,requirements:[filler,"lateGuardGate must remain guarded"]});
  assert.ok(!without.rows.some(row=>row.content.path===late.path));
  assert.ok(withLate.rows.some(row=>row.content.path===late.path),"later criterion must survive the fixed term budget");
  const many=Array.from({length:32},(_,i)=>"distinctRequirement"+i+" remains unchanged");
  many[31]="lateGuardGate must remain guarded";
  assert.ok(taskFocus({...scenario,files:sources,query,requirements:many}).rows.some(row=>row.content.path===late.path),
    "the final requirement is sampled even when there are more than 24");
  assert.ok(withLate.rows.length<=6);
});

test("a later criterion declaration exposes its cancellation guard despite a title-only class winner", () => {
  const scenario = laterGuardScenario();
  const result = taskFocus(scenario);
  const row = result.rows[0];
  assert.equal(row.content.declaration.name, "DeliveryWorkflow");
  const guard = row.content.nearbyControlFlow?.find(line => line.preview.includes("!approved"));
  assert.ok(guard, "the preserve guard is outside the class winner's first fourteen lines");
  assert.equal(guard.anchor.name, "withdrawManifest");
  assert.equal(guard.anchor.kind, "fun");
  assert.ok(guard.line > guard.anchor.line);
  assert.ok(guard.syntax.length > 0);
  assert.ok(row.content.nearbyControlFlow.length <= 2);
  assert.deepEqual(result.meta.reviewCriteria.anchored, [1, 2, 3]);
  assert.deepEqual(result.meta.reviewCriteria.unanchored, [4]);
  assert.equal(result.meta.reviewCriteria.basis, "selected-candidates");
  assert.match(result.meta.reviewCriteria.meaning, /unverified/i);
  assert.equal(row.source.authority, false);
});

test("same-line cancellation and fallback remain visible as navigation evidence", () => {
  const result = taskFocus(inlineFallbackScenario());
  const row = result.rows[0];
  const inline = row.content.nearbyControlFlow?.find(line => line.line === 1);
  assert.ok(inline);
  assert.equal(inline.anchor.name, "readOccupancy");
  assert.equal(inline.anchor.line, 1);
  assert.match(inline.preview, /catch/);
  assert.match(inline.preview, /cancelled/);
  assert.match(inline.preview, /previous/);
  assert.ok(inline.syntax.length > 0);
  assert.deepEqual(result.meta.reviewCriteria.anchored, [1, 2]);
  assert.match(result.meta.reviewCriteria.meaning, /unverified/i);
});

test("all named shared outputs and the alias consumer remain distinct review obligations", () => {
  const scenario = sharedOutputsScenario();
  const result = taskFocus(scenario);
  const shared = result.rows.find(row => row.content.path === "policy/ShipmentPolicy.ts");
  const consumer = result.rows.find(row => row.content.path === "desk/DispatchPanel.ts");
  assert.ok(shared && consumer);
  assert.equal(shared.content.role, "imported-implementation-candidate");
  assert.equal(shared.content.observedImporters, 2);
  const anchors = declarations(shared);
  for (const [name, criterion] of [["canDispatch", 1], ["dispatchLabel", 2], ["dispatchDestination", 2]]) {
    assert.ok(anchors.some(anchor => anchor.name === name && anchor.criteria?.includes(criterion)));
  }
  assert.ok(shared.content.pathCriteria.includes(4));
  const dependency = consumer.content.related.find(link => link.path === shared.content.path && link.direction === "dependency");
  assert.equal(dependency.specifier, "../policy/ShipmentPolicy");
  assert.equal(dependency.observedImport, true);
  assert.equal(dependency.resolution, "relative-path");
  assert.ok(!result.rows.some(row => row.content.path === "archive/ShipmentPolicy.ts"));
  assert.ok(result.meta.deferredReferences.some(row => row.path === "archive/ShipmentPolicy.ts"));
  assert.deepEqual(result.meta.reviewCriteria.anchored, [1, 2, 3, 4]);
});

test("stale graph or stale source fingerprints cannot assert declaration anchoring", () => {
  const scenario = laterGuardScenario();
  for (const graph of [
    { ...scenario.graph, revision: { ...scenario.graph.revision, generation: 6 } },
    { ...scenario.graph, symbols: scenario.graph.symbols.map(symbol => ({ ...symbol, source: { ...symbol.source, fingerprint: "sha256:" + "0".repeat(64) } })) },
  ]) {
    const result = taskFocus({ ...scenario, graph });
    assert.equal(result.rows[0].content.declaration, undefined);
    assert.equal(result.rows[0].content.declarationAnchors, undefined);
    assert.deepEqual(result.meta.reviewCriteria.anchored, []);
    assert.deepEqual(result.meta.reviewCriteria.unanchored, [1, 2, 3, 4]);
  }
});

test("ambiguous import targets remain advisory and stale import observations disappear", () => {
  const scenario = sharedOutputsScenario();
  const consumer = "desk/DispatchPanel.ts", primary = "policy/ShipmentPolicy.ts", secondary = "archive/ShipmentPolicy.ts";
  const candidate = scenario.graph.edges.find(edge => edge.from === consumer);
  const ambiguous = { ...candidate, to: null, candidates: [primary, secondary], resolution: "ambiguous" };
  const result = taskFocus({ ...scenario, graph: { ...scenario.graph, edges: [ambiguous] } });
  const links = result.rows.find(row => row.content.path === consumer).content.related;
  assert.ok(links.some(link => link.path === primary && link.observedImport === false));
  assert.ok(links.every(link => link.observedImport === false));
  assert.ok(result.rows.every(row => row.content.observedImporters === undefined));
  const stale = taskFocus({ ...scenario, graph: { ...scenario.graph, edges: [
    { ...candidate, source: { ...candidate.source, fingerprint: "sha256:" + "0".repeat(64) } },
  ] } });
  assert.equal(stale.rows.find(row => row.content.path === consumer).content.related, undefined);
});

test("source/edge ordering is deterministic and expanded mode preserves compact access", () => {
  const scenario = sharedOutputsScenario();
  const compact = taskFocus(scenario), expanded = taskFocus({ ...scenario, detail: "expanded" });
  const reversed = taskFocus({
    ...scenario, files: { ...scenario.files, files: [...scenario.files.files].reverse() },
    graph: { ...scenario.graph, symbols: [...scenario.graph.symbols].reverse(), edges: [...scenario.graph.edges].reverse() },
  });
  assert.deepEqual(reversed, compact);
  assert.ok(compact.rows.every(row => expanded.rows.some(candidate => candidate.content.path === row.content.path)));
  assert.ok(expanded.rows.some(row => row.content.path === "archive/ShipmentPolicy.ts"));
  assert.ok(compact.rows.length <= 6 && expanded.rows.length <= 12);
  assert.match(expanded.meta.reviewCriteria.meaning, /unverified/i);
});


test("same-line literals resolving to one target choose identical provenance under reversed edges", () => {
  const scenario = sameLineImportsScenario();
  const forward = taskFocus(scenario);
  const reversed = taskFocus({ ...scenario, graph: { ...scenario.graph, edges: [...scenario.graph.edges].reverse() } });
  assert.deepEqual(reversed, forward);
  const consumer = forward.rows.find(row => row.content.path === "desk/DispatchPanel.ts");
  const shared = forward.rows.find(row => row.content.path === "policy/ShipmentPolicy.ts");
  const dependency = consumer.content.related.find(link => link.path === shared.content.path && link.direction === "dependency");
  const reverseLink = shared.content.related.find(link => link.path === consumer.content.path && link.direction === "consumer");
  assert.equal(dependency.line, 1);
  assert.equal(dependency.specifier, "../policy/ShipmentPolicy");
  assert.equal(reverseLink.specifier, dependency.specifier);
  assert.equal(dependency.observedImport, true);
  assert.equal(shared.content.observedImporters, 2, "two literals are still one distinct importer");
});

test("actual byte-trimmed packs describe delivered anchors and retain required text for either detail mode", async () => {
  const scenario = sharedOutputsScenario();
  for (const detail of ["compact", "expanded"]) {
    const { service, args } = createReviewContext(createContextService, scenario);
    const selectedCriteria = representedCriteria(taskFocus({ ...scenario, detail }).rows);
    for (const budgetBytes of [4096, 12000, 16000]) {
      const pack = await service.compose({ ...args, detail, budgetBytes });
      assert.ok(Buffer.byteLength(JSON.stringify(pack), "utf8") <= budgetBytes);
      assert.equal(pack.requiredContextUnavailable, false);
      const required = pack.items.filter(row => row.kind === "user-requirement").map(row => row.content);
      assert.deepEqual(required, scenario.requirements);
      assert.ok(pack.items.some(row => row.kind === "recorded-requirement" && row.content === "Keep transport authorization intact."));
      const delivered = pack.items.filter(row => row.kind === "code-candidate");
      const expected = representedCriteria(delivered);
      assert.equal(pack.taskFocus.reviewCriteria.basis, "delivered-candidates");
      assert.deepEqual(pack.taskFocus.reviewCriteria.anchored, expected);
      assert.equal(pack.taskFocus.reviewCriteria.anchoredCriteriaOmitted, selectedCriteria.filter(id => !expected.includes(id)).length);
      assert.deepEqual(pack.taskFocus.reviewCriteria.unanchored, [1, 2, 3, 4].filter(id => !expected.includes(id)));
      assert.equal(pack.taskFocus.deliveredFiles, delivered.length);
      assert.equal(pack.taskFocus.acknowledgmentSupported, false);
      assert.equal(pack.retainedByModel, false);
    }
    await assert.rejects(service.compose({ ...args, principal: { ...args.principal, accountId: "foreign" } }), /unauthorized/);
  }
});


test("final exact-byte trimming of an optional compact row keeps required availability boolean false", async () => {
  const scenario = metadataHeavyScenario();
  const { service, args } = createReviewContext(createContextService, scenario, {
    taskSessionId: "t".repeat(128), consumerId: "c".repeat(128),
  });
  const roomy = await service.compose({ ...args, detail: "compact", budgetBytes: 48000 });
  assert.equal(roomy.requiredContextUnavailable, false);
  assert.equal(roomy.omissions.essential, 0);
  assert.equal(roomy.omissions.optional, 0);
  assert.equal(roomy.taskFocus.deferredReferences.length, 3);
  assert.ok(roomy.items.some(row => row.kind === "code-candidate"));
  const byteSize = value => Buffer.byteLength(JSON.stringify(value), "utf8");
  const budgetBytes = byteSize(roomy) - 64;
  assert.ok(budgetBytes >= 4096 && budgetBytes <= 48000);
  // Every row must fit the first selection pass. Metadata then makes the
  // *actual* response too large, so only the final exact-byte loop can trim it.
  const firstPassBytes = 1800 + roomy.items.reduce((sum, row) => sum + byteSize(row) + 2, 0);
  assert.ok(firstPassBytes <= budgetBytes, "fixture must reach the final size loop with all rows selected");
  assert.ok(byteSize({ ...roomy, budget: { ...roomy.budget, limit: budgetBytes } }) > budgetBytes);
  const tight = await service.compose({ ...args, detail: "compact", budgetBytes });
  assert.ok(byteSize(tight) <= budgetBytes);
  assert.ok(tight.items.length < roomy.items.length);
  assert.ok(tight.omissions.optional > 0);
  assert.equal(tight.omissions.essential, 0);
  assert.equal(tight.requiredContextUnavailable, false);
  assert.deepEqual(tight.items.filter(row => row.essential), roomy.items.filter(row => row.essential));
  assert.deepEqual(tight.items.filter(row => row.kind === "user-requirement").map(row => row.content), scenario.requirements);
  const delivered = tight.items.filter(row => row.kind === "code-candidate");
  assert.deepEqual(tight.taskFocus.reviewCriteria.anchored, representedCriteria(delivered));
});

test("oversized required input remains explicitly unavailable instead of a false coverage pass", async () => {
  const scenario = laterGuardScenario();
  const { service, args } = createReviewContext(createContextService, scenario);
  const requirements = Array.from({ length: 32 }, (_, index) => "Constraint " + index + ": " + "ก".repeat(400));
  const pack = await service.compose({ ...args, requirements, budgetBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(pack), "utf8") <= 4096);
  assert.equal(pack.requiredContextUnavailable, true);
  assert.ok(pack.omissions.essential > 0);
  assert.equal(pack.taskFocus.reviewCriteria.count, 32);
  assert.match(pack.taskFocus.reviewCriteria.meaning, /unverified/i);
});
