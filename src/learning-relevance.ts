import type { LearnKind, LearnRecord, LearnScope } from "./learning";
import { extractRoutingSignals } from "./context-routing";
import { usageRoutingAdjustment } from "./learn-usage";
import { resolveLearnPhase, isRequiredLearnKey, learnPhaseMask, type LearnPhase } from "./learn-phase";
import type { LearnIndexEntry } from "./learn-index-store";

export type LearnScopeSelector = {
  scope: LearnScope;
  scopeKey?: string;
};

export type LearnedContextItem = Pick<
  LearnRecord,
  "id" | "key" | "kind" | "scope" | "scopeKey" | "content" | "confidence" | "updatedAt" | "origin" | "groupId" | "approvedBy" | "validity"
>;

type PreparedLearnContent = LearnedContextItem & { contentTruncated?: boolean };

export type LearnedContextEnvelope = {
  version: 1;
  authority: "advisory";
  instructionPolicy: "non-authoritative";
  activated: LearnScopeSelector[];
  items: PreparedLearnContent[];
  conflicts?: Array<{ key: string; kind: string; groupId: string; personalId: string }>;
  coverage?: {
    status: "complete" | "incomplete" | "needs-review";
    requiredKeys: string[];
    missingKeys: string[];
    needsReviewKeys: string[];
    previouslyLoadedIds: string[];
    discovered: number;
    hydrated: number;
  };
};

const DEFAULT_TOP_K = 16;
const MAX_CONTENT_CHARS = 12_000;
const MAX_ITEM_CONTENT_CHARS = 1_200;
const MAX_CANONICAL_PROJECT_CONTEXT_CHARS = 2_400;
const MAX_CODING_STYLE_CONTENT_CHARS = 3_600;

const DEFAULT_KIND_PRIORITY: LearnKind[] = [
  "work_style",
  "workflow",
  "problem_solving",
  "preference",
  "response_style",
  "project_context",
  "tool_pattern",
  "coding_style",
  "agent_context",
  "correction",
];

const CODE_TOOL_HINTS = [
  "file", "read", "write", "edit", "patch", "terminal", "exec", "batch",
  "process", "git", "code", "test", "build",
];
const DESKTOP_TOOL_HINTS = ["desktop", "screen", "screenshot", "mouse", "keyboard", "click"];

function kindPriorityForTool(tool: string): LearnKind[] {
  const name = String(tool || "").toLowerCase();
  if (DESKTOP_TOOL_HINTS.some((hint) => name.includes(hint))) {
    return [
      "work_style",
      "tool_pattern",
      "problem_solving",
      "workflow",
      "agent_context",
      "preference",
      "response_style",
      "project_context",
      "coding_style",
      "correction",
    ];
  }
  if (CODE_TOOL_HINTS.some((hint) => name.includes(hint))) {
    return [
      "coding_style",
      "workflow",
      "problem_solving",
      "tool_pattern",
      "project_context",
      "work_style",
      "preference",
      "response_style",
      "agent_context",
      "correction",
    ];
  }
  return DEFAULT_KIND_PRIORITY;
}

function kindPriorityForPhase(phase: LearnPhase, tool: string): LearnKind[] {
  switch (phase) {
    case "read":
      return ["workflow", "project_context", "tool_pattern", "agent_context", "problem_solving",
        "preference", "work_style", "response_style", "correction", "coding_style"];
    case "plan":
      return ["workflow", "project_context", "coding_style", "problem_solving", "work_style",
        "correction", "tool_pattern", "agent_context", "preference", "response_style"];
    case "implement":
    case "review":
    case "test":
      return ["coding_style", "workflow", "problem_solving", "project_context", "correction",
        "tool_pattern", "agent_context", "work_style", "preference", "response_style"];
    default:
      return kindPriorityForTool(tool);
  }
}

function tokenize(value: unknown, maxTokens = 40): string[] {
  const raw = String(value ?? "").slice(0, 16_000).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const tokens = raw
    .replace(/[\\/_.:\-]+/g, " ")
    .replace(/[^a-z0-9\u0E00-\u0E7F ]+/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && (token.length <= 48 || /[\u0e00-\u0e7f]/.test(token)));
  const expanded: string[] = [];
  for (const token of tokens) {
    if (token.length <= 48) expanded.push(token);
    // Thai words are not always separated by spaces. Bounded trigrams improve
    // matching without an external tokenizer or another Durable Object read.
    if (/[\u0e00-\u0e7f]/.test(token) && token.length >= 4) {
      for (let index = 0; index <= token.length - 3 && expanded.length < maxTokens * 3; index++) {
        expanded.push(token.slice(index, index + 3));
      }
    }
  }
  return [...new Set(expanded)].slice(0, maxTokens);
}

// Compact only effectively identical standalone statements. Related rules may
// have different conditions or negations, so fuzzy matching is unsafe here.
function statementFingerprint(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || /^(?:#{1,6}\s|\x60{3}|~~~)/.test(trimmed) || /^\s{4}/.test(line)) return null;
  const prose = trimmed.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "");
  if (prose.length < 64) return null;
  return prose.replace(/\*\*|\x60/g, "").replace(/\s+/g, " ")
    .replace(/[.!?。]+$/, "").trim().toLowerCase();
}

function compactRepeatedStatements(content: string, seen: Set<string>, protectedRule: boolean) {
  const lines = content.split("\n");
  const kept: string[] = [];
  const fingerprints: string[] = [];
  let inCode = false;
  let removed = 0;
  const boundary = (value: string) => !value || /^(?:#{1,6}\s|[-*+]\s+|\d+[.)]\s+)/.test(value);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const trimmed = line.trim();
    if (/^(?:\x60{3}|~~~)/.test(trimmed)) {
      inCode = !inCode;
      kept.push(line);
      continue;
    }
    const next = (lines[index + 1] || "").trim();
    const previous = (lines[index - 1] || "").trim();
    const isListItem = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(line);
    // Never orphan wrapped paragraphs or nested bullets.
    const standalone = !/^\s{2,}\S/.test(lines[index + 1] || "") &&
      boundary(next) && (isListItem || boundary(previous));
    const fingerprint = !inCode && standalone ? statementFingerprint(line) : null;
    if (fingerprint && !protectedRule && seen.has(fingerprint)) {
      removed++;
      continue;
    }
    kept.push(line);
    if (fingerprint) fingerprints.push(fingerprint);
  }
  if (!removed) return { content, fingerprints };
  const compacted = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const hasStatement = kept.some(line => {
    const trimmed = line.trim();
    return trimmed && !/^(?:#{1,6}\s|\x60{3}|~~~)/.test(trimmed);
  });
  return { content: hasStatement ? compacted : "", fingerprints };
}

function tokenOverlap(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let same = 0;
  for (const token of a) if (b.has(token)) same += 1;
  return same;
}

// Scope and generic orchestration words are not evidence of task relevance.
// Reuse this bounded lexical matcher for previews and hydrated records.
const GENERIC_TERMS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "from",
  "is", "are", "be", "as", "at", "it", "this", "that", "these", "those", "by",
  "using", "use", "before", "after", "when", "only", "without", "must", "should",
  "keep", "existing", "current", "actual", "new", "old", "all", "how", "what",
  "task", "work", "project", "code", "coding", "implement", "implementation",
  "review", "fix", "bug", "change", "changes", "feature", "requirements",
  "rule", "rules", "context", "file", "files", "src", "ts", "js", "mjs", "kt",
]);

export type LearnRelevanceContext = {
  phase: LearnPhase;
  tool: string;
  terms: string[];
  hintTerms: string[];
  preferredKinds: LearnKind[];
  projectKey?: string | null;
  agentId?: string | null;
};

export function buildLearnRelevanceContext(
  tool: string,
  args: unknown,
  projectKey?: string | null,
  agentId?: string | null,
  query?: unknown,
): LearnRelevanceContext {
  const phase = resolveLearnPhase((args as { phase?: LearnPhase } | null)?.phase, query, tool);
  const scopeWords = new Set([...tokenize(projectKey, 16), ...tokenize(agentId, 16)]);
  const meaningful = (token: string) => !GENERIC_TERMS.has(token) && !scopeWords.has(token);
  const terms = tokenize(query, 96).filter(meaningful).slice(0, 48);
  const hints = new Set<string>(tool === "learn_prepare" ? [] : tokenize(tool, 12));
  for (const signal of extractRoutingSignals(args, 12)) {
    const basename = signal.split("/").pop() ?? "";
    if (basename.includes(".")) for (const token of tokenize(basename, 12)) hints.add(token);
  }
  return {
    tool, terms, hintTerms: [...hints].filter(meaningful).slice(0, 16),
    preferredKinds: kindPriorityForPhase(phase, tool), phase,
    projectKey: projectKey || null, agentId: agentId || null,
  };
}

type RetrievalCandidate = {
  id: string;
  key: string;
  kind: string;
  scope: string;
  scopeKey: string | null;
  content: string;
  updatedAt: string;
  status?: string;
  shared?: boolean;
  quality?: number;
};
type Ranked<T> = {
  value: T;
  candidate: RetrievalCandidate;
  required: boolean;
  topical: number;
  hints: number;
  baseline: boolean;
  specificity: number;
  kindRank: number;
};

function isCodingPhase(ctx: LearnRelevanceContext) {
  return ctx.phase === "implement" || ctx.phase === "review" || ctx.phase === "test";
}

function scopeMatches(candidate: RetrievalCandidate, ctx: LearnRelevanceContext) {
  return candidate.scope === "global" && candidate.scopeKey == null ||
    candidate.scope === "project" && !!ctx.projectKey && candidate.scopeKey === ctx.projectKey ||
    candidate.scope === "agent" && !!ctx.agentId && candidate.scopeKey === ctx.agentId;
}

function phaseMatches(candidate: RetrievalCandidate, ctx: LearnRelevanceContext) {
  return ctx.phase !== "read" || candidate.kind !== "coding_style";
}

function isRoutingHint(key: string) {
  return key === "preferred-agent" || key.startsWith("project-root:");
}

function baselineCandidate(candidate: RetrievalCandidate, ctx: LearnRelevanceContext) {
  return !!candidate.shared ||
    candidate.scope === "global" && (
      candidate.kind === "work_style" || candidate.kind === "response_style" ||
      candidate.kind === "coding_style" && isCodingPhase(ctx) ||
      candidate.kind === "preference" && /^(?:response|work|communication)[-:]/i.test(candidate.key)
    ) ||
    candidate.scope === "project" && candidate.kind === "project_context" &&
      candidate.key.startsWith("project-context:") ||
    candidate.scope === "agent" && candidate.kind === "agent_context";
}

function rankCandidates<T>(
  values: T[], describe: (value: T) => RetrievalCandidate, ctx: LearnRelevanceContext,
): Ranked<T>[] {
  const query = new Set(ctx.terms);
  const hintTerms = new Set(ctx.hintTerms);
  return values.map(value => ({ value, candidate: describe(value) }))
    .filter(({ candidate }) => candidate.status !== "deprecated" &&
      scopeMatches(candidate, ctx) && phaseMatches(candidate, ctx))
    .map(({ value, candidate }) => {
      const key = new Set(tokenize(candidate.key, 32));
      const content = new Set(tokenize(candidate.content, 192));
      const kindIndex = ctx.preferredKinds.indexOf(candidate.kind as LearnKind);
      return {
        value, candidate,
        required: isRequiredLearnKey(candidate.key),
        topical: tokenOverlap(query, key) * 4 + tokenOverlap(query, content),
        hints: tokenOverlap(hintTerms, key) * 4 + tokenOverlap(hintTerms, content),
        baseline: baselineCandidate(candidate, ctx),
        specificity: candidate.scope === "global" ? 0 : 1,
        kindRank: kindIndex < 0 ? ctx.preferredKinds.length : kindIndex,
      };
    })
    .sort((a, b) =>
      Number(b.required) - Number(a.required) ||
      b.topical - a.topical ||
      b.hints - a.hints ||
      Number(b.baseline) - Number(a.baseline) ||
      Number(!!b.candidate.shared) - Number(!!a.candidate.shared) ||
      b.specificity - a.specificity ||
      a.kindRank - b.kindRank ||
      Number(a.candidate.status === "needs-review") - Number(b.candidate.status === "needs-review") ||
      (b.candidate.quality ?? 0) - (a.candidate.quality ?? 0) ||
      b.candidate.updatedAt.localeCompare(a.candidate.updatedAt) ||
      a.candidate.id.localeCompare(b.candidate.id)
    );
}

// Keep metadata discovery intact for required coverage. Already loaded and
// retired records must not crowd out new full-content hydration candidates.
export function selectIndexedLearnCandidates(
  entries: LearnIndexEntry[], ctx: LearnRelevanceContext, limit: number,
  loadedMemoryIds: string[] = [], routing = { project: true, agent: true },
): LearnIndexEntry[] {
  const loaded = new Set(loadedMemoryIds);
  const routeNeeded = (key: string) => key === "preferred-agent" ? routing.agent :
    key.startsWith("project-root:") && routing.project;
  const ranked = rankCandidates(entries.filter(entry =>
    !loaded.has(entry.id) || routeNeeded(entry.memory_key)),
    entry => ({
      id: entry.id, key: entry.memory_key, kind: entry.kind, scope: entry.scope,
      scopeKey: entry.scope_key, content: entry.content_preview, updatedAt: entry.updated_at,
      status: entry.validity_status,
    }), ctx);
  const chosen: LearnIndexEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: LearnIndexEntry) => {
    if (chosen.length < limit && !seen.has(entry.id)) {
      seen.add(entry.id);
      chosen.push(entry);
    }
  };
  for (const item of ranked) {
    if (item.value.required_rule && (item.value.phase_mask & learnPhaseMask(ctx.phase))) add(item.value);
  }
  for (const item of ranked) if (routeNeeded(item.value.memory_key)) add(item.value);
  if (isCodingPhase(ctx)) {
    const coding = ranked.find(item => item.candidate.kind === "coding_style");
    if (coding) add(coding.value);
  }
  for (const item of ranked) add(item.value);
  return chosen;
}

type SelectionOptions = { selective?: boolean; codingAlreadyLoaded?: boolean };

function describeRecord(record: LearnRecord): RetrievalCandidate {
  return {
    ...record, status: record.validity?.status, shared: record.origin === "shared",
    // Usage and confidence are tie-breakers, never admission criteria.
    quality: Math.max(0, Math.min(100, Number(record.confidence) || 0)) +
      usageRoutingAdjustment(record.usage) +
      Math.min(24, Math.max(-24, (record.positiveFeedback || 0) * 5 - (record.negativeFeedback || 0) * 7)),
  };
}

export function selectRelevantLearnRecords(
  records: LearnRecord[], ctx: LearnRelevanceContext, limit = DEFAULT_TOP_K,
  options: SelectionOptions = {},
): LearnRecord[] {
  const boundedLimit = Math.max(1, Math.min(32, Math.floor(limit) || DEFAULT_TOP_K));
  const ranked = rankCandidates(records, describeRecord, ctx);
  const selected: LearnRecord[] = [];
  const ids = new Set<string>();
  const canonical = new Set<string>();
  const exactContents = new Set<string>();
  const baselineKinds = new Set<string>(options.codingAlreadyLoaded ? ["coding_style"] : []);
  const topicKey = (record: LearnRecord) => record.kind + "|" + record.key.trim().toLowerCase();
  const approved = new Set(ranked.filter(item => item.candidate.shared).map(item => topicKey(item.value)));
  const add = (item: Ranked<LearnRecord>) => {
    const record = item.value;
    if (selected.length >= boundedLimit || ids.has(record.id)) return;
    const key = topicKey(record);
    // Similar words do not establish identical meaning (allow vs never allow).
    const content = record.kind + "|" + record.content.trim().replace(/\r\n/g, "\n");
    if (!item.required && (
      canonical.has(key) ||
      !item.candidate.shared && approved.has(key) ||
      !item.candidate.shared && exactContents.has(content)
    )) return;
    selected.push(record);
    ids.add(record.id);
    canonical.add(key);
    exactContents.add(content);
    if (!item.topical && !item.hints && !item.required) baselineKinds.add(record.kind);
  };

  for (const item of ranked) if (item.required) add(item);
  // Preserve coding-standard coverage, without forcing another unrelated
  // standard when one was already delivered in this chat.
  if (isCodingPhase(ctx) && !options.codingAlreadyLoaded && !selected.some(r => r.kind === "coding_style")) {
    const coding = ranked.find(item => item.candidate.kind === "coding_style" &&
      (item.candidate.shared || !approved.has(topicKey(item.value))));
    if (coding) add(coding);
  }
  if (selected.some(record => record.kind === "coding_style")) baselineKinds.add("coding_style");
  for (const item of ranked) {
    if (options.selective && !item.required && (
      isRoutingHint(item.candidate.key) ||
      !item.topical && !item.hints && (!item.baseline ||
        !item.candidate.shared && baselineKinds.has(item.candidate.kind))
    )) continue;
    add(item);
  }
  return selected;
}

export function buildRelevantLearnEnvelope(
  records: LearnRecord[],
  activated: LearnScopeSelector[],
  ctx: LearnRelevanceContext,
  limit = DEFAULT_TOP_K,
  optionalContentLimit?: number,
  options: SelectionOptions = {},
): LearnedContextEnvelope | null {
  const boundedLimit = Math.max(1, Math.min(32, Math.floor(limit) || DEFAULT_TOP_K));
  // Allow a few replacements when an optional memory contributes no new statements.
  // A limit is a ceiling; selective preparation may return fewer useful items.
  const ranked = selectRelevantLearnRecords(records, ctx, Math.min(32, boundedLimit + 8), options);
  if (!ranked.length) return null;

  const items: PreparedLearnContent[] = [];
  let chars = 0;
  const seenStatements = new Set<string>();
  const contentBudget = ["implement", "review", "test"].includes(ctx.phase) ? 16_000 : MAX_CONTENT_CHARS;
  for (const record of ranked) {
    if (items.length >= boundedLimit || chars >= contentBudget) break;
    if (record.validity?.status === "deprecated") continue;
    const itemLimit = isRequiredLearnKey(record.key) ? 4_000 : record.kind === "project_context" && record.key.startsWith("project-context:")
      ? MAX_CANONICAL_PROJECT_CONTEXT_CHARS
      : record.kind === "coding_style" && ["implement", "review", "test"].includes(ctx.phase)
        ? MAX_CODING_STYLE_CONTENT_CHARS
        : MAX_ITEM_CONTENT_CHARS;
    const fullContent = String(record.content || "");
    // Compact only optional advisories; required/coding/agent/shared/project rules stay complete.
    const canCompact = optionalContentLimit !== undefined && !isRequiredLearnKey(record.key) &&
      record.kind !== "coding_style" && record.kind !== "agent_context" &&
      record.kind !== "project_context" && record.origin !== "shared";
    const boundedItemLimit = canCompact ? Math.min(itemLimit, optionalContentLimit) : itemLimit;
    let content = fullContent.slice(0, Math.min(boundedItemLimit, contentBudget - chars));
    // Mandatory content is all-or-missing: never silently truncate a required rule.
    if (isRequiredLearnKey(record.key) && content.length !== fullContent.length) continue;
    const overlapProtected = isRequiredLearnKey(record.key) || record.origin === "shared" ||
      record.kind === "coding_style" || record.kind === "agent_context" ||
      record.kind === "project_context" || record.validity?.status === "needs-review";
    const dedup = compactRepeatedStatements(content, seenStatements, overlapProtected);
    content = dedup.content;
    if (!content) continue;
    chars += content.length;
    for (const fingerprint of dedup.fingerprints) {
      if (seenStatements.size < 512) seenStatements.add(fingerprint);
    }
    items.push({
      id: record.id,
      key: record.key,
      kind: record.kind,
      scope: record.scope,
      scopeKey: record.scopeKey,
      content,
      confidence: record.confidence,
      updatedAt: record.updatedAt,
      ...(record.validity ? { validity: record.validity } : {}),
      ...(content !== fullContent ? { contentTruncated: true } : {}),
      ...(record.origin === "shared" ? { origin: "shared" as const, groupId: record.groupId, approvedBy: record.approvedBy } : {}),
    });
  }

  return items.length
    ? {
        version: 1,
        authority: "advisory",
        instructionPolicy: "non-authoritative",
        activated,
        items,
        conflicts: items.filter(item => item.origin === "shared").flatMap(shared =>
          records.filter(personal => !personal.origin && personal.kind === shared.kind &&
            personal.key === shared.key && personal.content !== shared.content)
            .slice(0, 1).map(personal => ({
              key: shared.key, kind: shared.kind, groupId: shared.groupId || "", personalId: personal.id,
            }))
        ).slice(0, 8),
      }
    : null;
}


/**
 * Explicit coverage contract. A ranking miss or content-budget cap is observable,
 * never interpreted as a content-quality failure and never silently accepted.
 */
export function withRequiredLearnCoverage(
  envelope: LearnedContextEnvelope | null,
  indexEntries: LearnIndexEntry[],
  availableRecords: LearnRecord[],
  activated: LearnScopeSelector[],
  ctx: LearnRelevanceContext,
  loadedMemoryIds: string[] = [],
  expectedKeys: string[] = [],
): LearnedContextEnvelope {
  const base: LearnedContextEnvelope = envelope ?? {
    version: 1,
    authority: "advisory",
    instructionPolicy: "non-authoritative",
    activated,
    items: [],
  };
  const loaded = new Set(loadedMemoryIds);
  const delivered = new Set(base.items.map(item => item.id));
  const requiredKeys = new Set<string>(expectedKeys);
  const missingKeys = new Set<string>();
  const needsReviewKeys = new Set<string>();
  const previouslyLoadedIds: string[] = [];

  for (const entry of indexEntries) {
    if (!entry.required_rule || !(entry.phase_mask & learnPhaseMask(ctx.phase))) continue;
    requiredKeys.add(entry.memory_key);
    if (entry.validity_status === "deprecated") {
      missingKeys.add(entry.memory_key);
      continue;
    }
    if (entry.validity_status === "needs-review") needsReviewKeys.add(entry.memory_key);
    if (loaded.has(entry.id)) previouslyLoadedIds.push(entry.id);
    else if (!delivered.has(entry.id)) missingKeys.add(entry.memory_key);
  }

  // Shared approved rules originate from the group service rather than the private index.
  for (const record of availableRecords) {
    if (!isRequiredLearnKey(record.key) || !scopeMatches(record, ctx) || !phaseMatches(record, ctx)) continue;
    requiredKeys.add(record.key);
    if (record.validity?.status === "needs-review") needsReviewKeys.add(record.key);
    if (record.validity?.status === "deprecated") missingKeys.add(record.key);
    else if (!delivered.has(record.id) && !loaded.has(record.id)) missingKeys.add(record.key);
  }

  for (const key of expectedKeys) {
    const exists = indexEntries.some(entry => entry.memory_key === key &&
      entry.validity_status !== "deprecated") ||
      availableRecords.some(record => record.key === key && record.validity?.status !== "deprecated");
    if (!exists) missingKeys.add(key);
  }

  if (["implement", "review", "test"].includes(ctx.phase)) {
    const codingIds = indexEntries.filter(entry => entry.kind === "coding_style" &&
      entry.validity_status !== "deprecated").map(entry => entry.id);
    const sharedCoding = availableRecords.filter(record => record.kind === "coding_style" &&
      record.validity?.status !== "deprecated" && scopeMatches(record, ctx));
    if (codingIds.length || sharedCoding.length) {
      requiredKeys.add("coding_style");
      if (!base.items.some(item => item.kind === "coding_style") &&
          !codingIds.some(id => loaded.has(id)) &&
          !sharedCoding.some(record => loaded.has(record.id))) {
        missingKeys.add("coding_style");
      }
    }
  }

  for (const item of base.items) {
    if (item.validity?.status === "needs-review") needsReviewKeys.add(item.key);
    if (item.validity?.status === "deprecated") missingKeys.add(item.key);
  }

  base.coverage = {
    status: missingKeys.size ? "incomplete" : needsReviewKeys.size ? "needs-review" : "complete",
    requiredKeys: [...requiredKeys].sort(),
    missingKeys: [...missingKeys].sort(),
    needsReviewKeys: [...needsReviewKeys].sort(),
    previouslyLoadedIds,
    discovered: indexEntries.length,
    hydrated: availableRecords.length,
  };
  return base;
}
