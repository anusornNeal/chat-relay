import { createHash } from "node:crypto";

const fingerprint = text => "sha256:" + createHash("sha256").update(text).digest("hex");
export const reviewScope = { accountId: "review-account", agentId: "review-agent", projectId: "review-project", workspaceId: "review-workspace" };
const revision = { workspaceId: reviewScope.workspaceId, generation: 7, fingerprint: fingerprint("independent-review-fixture-v1"), coverage: "complete" };
const file = (path, text) => ({ path, text, fingerprint: fingerprint(text) });
const declaration = (file, name, kind = "function") => {
  const offset = file.text.indexOf(name);
  if (offset < 0) throw Error("fixture declaration absent: " + name);
  return { name, kind, confidence: "syntax", source: {
    path: file.path, fingerprint: file.fingerprint, offset,
    line: file.text.slice(0, offset).split("\n").length,
  } };
};
function capture(name, sources, symbols, edges, query, requirements) {
  return {
    name, query, requirements, phase: "implement",
    files: { scope: reviewScope, state: "current", revision, files: sources },
    graph: { scope: reviewScope, state: "partial", coverage: "partial", revision, symbols, edges },
  };
}

export function laterGuardScenario() {
  const target = file("dispatch/src/main/kotlin/dispatch/DeliveryWorkflow.kt", [
    "package dispatch",
    "class DeliveryWorkflow {",
    ' fun renderSummary(value: String?) = if (value == null) "Waiting" else value',
    ...Array.from({ length: 22 }, (_, i) => " // display formatting note " + i),
    " suspend fun withdrawManifest(approved: Boolean, priority: Int?) {",
    "  if (!approved) return",
    "  if (priority == null) return",
    "  api.withdraw()",
    " }",
    " fun resumeManifest() = Unit",
    "}",
  ].join("\n"));
  return capture("later-cancellation", [target], [
    declaration(target, "DeliveryWorkflow", "class"),
    declaration(target, "renderSummary", "fun"),
    declaration(target, "withdrawManifest", "fun"),
    declaration(target, "resumeManifest", "fun"),
  ], [], "DeliveryWorkflow", [
    "withdrawManifest accepts an absent priority value.",
    "Cancellation in withdrawManifest must not call the API.",
    "Preserve resumeManifest behavior.",
    "Requests retain the audit trail.",
  ]);
}

export function inlineFallbackScenario() {
  const target = file("remote/CacheCounter.ts",
    "export async function readOccupancy(previous, load) {try{return await load();}catch(e){if(e.cancelled) throw e;return previous;}}\n");
  return capture("inline-fallback", [target], [declaration(target, "readOccupancy")], [], "readOccupancy", [
    "readOccupancy preserves the previous count on transport failure.",
    "readOccupancy must rethrow cancellation and preserve a successful zero count.",
  ]);
}

export function sharedOutputsScenario() {
  const shared = file("policy/ShipmentPolicy.ts", [
    "export function canDispatch(item) { return item.kind === 'parcel'; }",
    "export function dispatchLabel(kind) { return kind === 'parcel' ? 'Parcel' : 'Unknown'; }",
    "export function dispatchDestination(item) { return item.destination ?? 'depot'; }",
  ].join("\n"));
  const legacy = file("archive/ShipmentPolicy.ts", shared.text);
  const consumer = file("desk/DispatchPanel.ts",
    "import {canDispatch as allowDispatch, dispatchLabel as label} from '../policy/ShipmentPolicy';\nexport function createPanel(item) {return {enabled:allowDispatch(item),title:label(item.kind)};}\n");
  const audit = file("history/AuditEntry.ts",
    "import {dispatchLabel} from '../policy/ShipmentPolicy';\nexport function auditTitle(item) {return dispatchLabel(item.kind);}\n");
  const preview = file("preview/DispatchPreview.ts",
    "import {dispatchLabel} from '../archive/ShipmentPolicy';\nexport const sample = dispatchLabel('parcel');\n");
  const edge = (from, to, specifier) => ({ from: from.path, to: to.path, candidates: [to.path],
    specifier, resolution: "relative-path", source: { path: from.path, fingerprint: from.fingerprint, line: 1, offset: 0 } });
  return capture("shared-output-consistency", [shared, legacy, consumer, audit, preview], [
    ...[shared, legacy].flatMap(f => ["canDispatch", "dispatchLabel", "dispatchDestination"].map(name => declaration(f, name))),
    declaration(consumer, "createPanel"), declaration(audit, "auditTitle"),
  ], [
    edge(consumer, shared, "../policy/ShipmentPolicy"),
    edge(audit, shared, "../policy/ShipmentPolicy"),
    edge(preview, legacy, "../archive/ShipmentPolicy"),
  ], "ShipmentPolicy createPanel", [
    "Card A: canDispatch permits the additional freight kind.",
    "Card A: dispatchLabel reports Freight and dispatchDestination keeps the depot fallback.",
    "Card B: createPanel reuses the shared policy outputs; do not duplicate them.",
    "ShipmentPolicy preserves unknown kinds and parcel behavior.",
  ]);
}


export function sameLineImportsScenario() {
  const scenario = sharedOutputsScenario();
  const sourcePath = "desk/DispatchPanel.ts";
  const original = scenario.files.files.find(row => row.path === sourcePath);
  const first = "../policy/ShipmentPolicy", second = first + ".ts";
  const consumer = file(sourcePath, original.text.replace(
    "import {canDispatch as allowDispatch, dispatchLabel as label} from '../policy/ShipmentPolicy';",
    "import {canDispatch as allowDispatch} from '" + first + "'; import {dispatchLabel as label} from '" + second + "';",
  ));
  const originalEdge = scenario.graph.edges.find(edge => edge.from === sourcePath);
  return {
    ...scenario, name: "same-line-distinct-literals",
    files: { ...scenario.files, files: scenario.files.files.map(row => row.path === sourcePath ? consumer : row) },
    graph: {
      ...scenario.graph,
      symbols: scenario.graph.symbols.map(symbol => symbol.source.path === sourcePath ? declaration(consumer, symbol.name, symbol.kind) : symbol),
      edges: [
        ...scenario.graph.edges.filter(edge => edge.from !== sourcePath),
        ...[first, second].map((specifier, index) => ({
          ...originalEdge, specifier,
          source: { ...originalEdge.source, fingerprint: consumer.fingerprint, line: 1,
            offset: index ? consumer.text.indexOf("import ", 1) : 0 },
        })),
      ],
    },
  };
}

// More valid response metadata than the initial estimate can reserve. This
// allows an exact-byte-loop regression without exposing or monkey-patching it.
export function metadataHeavyScenario() {
  const scenario = sharedOutputsScenario();
  const legacy = scenario.files.files.find(row => row.path === "archive/ShipmentPolicy.ts");
  const references = Array.from({ length: 3 }, (_, index) => file(
    "archive/" + "reference".repeat(15) + index + "/ShipmentPolicy.ts", legacy.text,
  ));
  const removed = new Set(["archive/ShipmentPolicy.ts", "preview/DispatchPreview.ts"]);
  return {
    ...scenario, name: "metadata-heavy-exact-trim",
    requirements: Array.from({ length: 32 }, (_, index) => "Preserve canDispatch constraint " + (index + 1) + "."),
    files: { ...scenario.files, files: [...scenario.files.files.filter(row => !removed.has(row.path)), ...references] },
    graph: {
      ...scenario.graph,
      symbols: [
        ...scenario.graph.symbols.filter(symbol => !removed.has(symbol.source.path)),
        ...references.flatMap(row => ["canDispatch", "dispatchLabel", "dispatchDestination"].map(name => declaration(row, name))),
      ],
      edges: scenario.graph.edges.filter(edge => !removed.has(edge.from) && !removed.has(edge.to)),
    },
  };
}

export function reviewScenarios() {
  return [laterGuardScenario(), inlineFallbackScenario(), sharedOutputsScenario()];
}

// Focused context uses immutable admitted snapshots; no store I/O or model.
export function createReviewContext(createContextService, scenario, {
  taskSessionId = "independent-review-task", consumerId = "independent-review",
} = {}) {
  const task = {
    session: { taskSessionId, revision: 1, status: "in-progress", facts: { requirements: ["Keep transport authorization intact."] } },
    cursor: { sequence: 1, producerEpoch: "review-epoch" },
    workspace: { workspaceId: reviewScope.workspaceId, mode: "isolated", state: "ready", workspaceKind: "git" },
  };
  const service = createContextService({
    scope: reviewScope,
    store: { snapshot() { throw Error("focused retrieval must not create a second delivery protocol"); } },
    taskRuntime: { read: async () => task },
    graph: { capture: async () => scenario.graph },
    fileIndex: { capture: async () => scenario.files },
  });
  return { service, args: {
    principal: reviewScope, taskSessionId, consumerId,
    focused: true, query: scenario.query, requirements: scenario.requirements, phase: scenario.phase,
  } };
}
