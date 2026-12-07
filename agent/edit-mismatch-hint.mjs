// Bounded recovery hints for exact-edit mismatches.
// Advisory metadata only: never auto-applies fuzzy edits or widens file access.

const MAX_HINT_SCAN_BYTES = 256 * 1024;
const MAX_HINT_SCAN_LINES = 5000;
const MAX_MATCH_LINES = 10;
const MAX_LINE_PREVIEW_CHARS = 120;
const MAX_SNIPPET_CHARS = 1200;
const MAX_MISMATCH_BYTES = 2048;
const MAX_WINDOW_LINES = 40;
const MAX_CANDIDATE_STARTS = 500;
const MIN_CANDIDATE_SIMILARITY = 0.55;

export const MAX_BATCH_MISMATCH_BYTES = 8 * 1024;

export class EditMismatchError extends Error {
  constructor(actual, mismatch) {
    const code = "replacement_count_mismatch:" + actual;
    super(code);
    this.name = "EditMismatchError";
    this.code = code;
    this.mismatch = mismatch;
  }
}

function byteSize(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function normalizeLine(line) {
  return line.trim().replace(/\s+/g, " ");
}

function tokenize(line) {
  const matches = line.match(/[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]/g);
  return matches ? new Set(matches) : new Set();
}

function lineSimilarity(fileNorm, fileTokens, needleNorm, needleTokens) {
  if (fileNorm === needleNorm) return fileNorm.length === 0 ? 0.5 : 1;
  if (fileTokens.size === 0 || needleTokens.size === 0) return 0;
  let common = 0;
  const [smaller, larger] = fileTokens.size <= needleTokens.size
    ? [fileTokens, needleTokens]
    : [needleTokens, fileTokens];
  for (const token of smaller) {
    if (larger.has(token)) common++;
  }
  if (common === 0) return 0;
  let score = (2 * common) / (fileTokens.size + needleTokens.size);
  if (fileNorm.includes(needleNorm) || needleNorm.includes(fileNorm)) {
    score = Math.min(0.95, score + 0.15);
  }
  return score;
}

function collectMatchLines(text, oldText, maxItems = MAX_MATCH_LINES) {
  const results = [];
  const step = Math.max(1, oldText.length);
  let searchFrom = 0;
  let line = 1;
  let countedUntil = 0;

  while (results.length < maxItems) {
    const found = text.indexOf(oldText, searchFrom);
    if (found < 0) break;
    let pos = countedUntil - 1;
    while ((pos = text.indexOf("\n", pos + 1)) !== -1 && pos < found) {
      line++;
    }
    countedUntil = found;

    const lineStart = text.lastIndexOf("\n", found - 1) + 1;
    let lineEnd = text.indexOf("\n", found);
    if (lineEnd < 0) lineEnd = text.length;
    const rawLine = text.slice(lineStart, lineEnd).replace(/\r$/, "");
    const preview = rawLine.length > MAX_LINE_PREVIEW_CHARS
      ? rawLine.slice(0, MAX_LINE_PREVIEW_CHARS - 1) + "…"
      : rawLine;
    results.push({ line, preview });
    searchFrom = found + step;
  }
  return results;
}

function findNearestCandidate(text, oldText) {
  if (Buffer.byteLength(text, "utf8") > MAX_HINT_SCAN_BYTES) {
    return { candidate: null, hintSkippedReason: "file_too_large_for_hint" };
  }
  const fileLines = text.split(/\r?\n/);
  if (fileLines.length > MAX_HINT_SCAN_LINES) {
    return { candidate: null, hintSkippedReason: "file_too_large_for_hint" };
  }
  const needleLines = oldText.split(/\r?\n/);
  if (needleLines.length === 0) return { candidate: null };

  const compareLen = Math.min(needleLines.length, MAX_WINDOW_LINES, fileLines.length);
  if (compareLen <= 0) return { candidate: null };

  const fileNorms = fileLines.map(normalizeLine);
  const fileTokens = fileNorms.map(tokenize);
  const needleNorms = needleLines.slice(0, compareLen).map(normalizeLine);
  const needleTokens = needleNorms.map(tokenize);

  const nonEmptyNeedleIndexes = [];
  for (let i = 0; i < compareLen; i++) {
    if (needleNorms[i].length > 0) nonEmptyNeedleIndexes.push(i);
  }
  if (nonEmptyNeedleIndexes.length === 0) return { candidate: null };

  const maxStart = fileLines.length - compareLen;
  const candidateStarts = new Set();

  // Pick up to 3 anchor lines (first, middle, last non-empty) to keep scan O(N) on large files.
  const anchorIndices = Array.from(new Set([
    nonEmptyNeedleIndexes[0],
    nonEmptyNeedleIndexes[Math.floor(nonEmptyNeedleIndexes.length / 2)],
    nonEmptyNeedleIndexes[nonEmptyNeedleIndexes.length - 1],
  ]));

  for (let lineIdx = 0; lineIdx < fileLines.length; lineIdx++) {
    const fNorm = fileNorms[lineIdx];
    const fTok = fileTokens[lineIdx];
    if (fNorm.length === 0) continue;
    for (const anchorIdx of anchorIndices) {
      if (lineSimilarity(fNorm, fTok, needleNorms[anchorIdx], needleTokens[anchorIdx]) >= 0.4) {
        const start = Math.min(Math.max(0, lineIdx - anchorIdx), maxStart);
        candidateStarts.add(start);
        if (candidateStarts.size >= MAX_CANDIDATE_STARTS) break;
      }
    }
    if (candidateStarts.size >= MAX_CANDIDATE_STARTS) break;
  }

  if (candidateStarts.size === 0 && fileLines.length <= 400) {
    for (let start = 0; start <= maxStart && candidateStarts.size < MAX_CANDIDATE_STARTS; start++) {
      candidateStarts.add(start);
    }
  }

  let bestStart = -1;
  let bestScore = 0;

  for (const start of candidateStarts) {
    let exactNormMatches = 0;
    let weightedSum = 0;
    let totalWeight = 0;

    for (let j = 0; j < compareLen; j++) {
      const nNorm = needleNorms[j];
      const nTok = needleTokens[j];
      const weight = nNorm.length === 0 ? 0.2 : 1.0;
      totalWeight += weight;

      const fIdx = start + j;
      let sim = lineSimilarity(fileNorms[fIdx], fileTokens[fIdx], nNorm, nTok);
      if (sim === 1 && fileNorms[fIdx] === nNorm) {
        exactNormMatches++;
      } else if (compareLen > 1 && nNorm.length > 0 && sim < 0.85) {
        // Tolerate a 1-line insertion/deletion shift inside the target block.
        if (fIdx > 0) {
          sim = Math.max(sim, lineSimilarity(fileNorms[fIdx - 1], fileTokens[fIdx - 1], nNorm, nTok) * 0.9);
        }
        if (fIdx + 1 < fileLines.length) {
          sim = Math.max(sim, lineSimilarity(fileNorms[fIdx + 1], fileTokens[fIdx + 1], nNorm, nTok) * 0.9);
        }
      }
      weightedSum += sim * weight;
    }

    let score = totalWeight > 0 ? weightedSum / totalWeight : 0;
    if (exactNormMatches === compareLen) {
      // All lines match once whitespace/indentation is normalized.
      score = 0.98;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  const rounded = Math.round(bestScore * 100) / 100;
  if (bestStart < 0 || rounded < MIN_CANDIDATE_SIMILARITY) {
    return { candidate: null };
  }

  const snippetStart = Math.max(0, bestStart - 1);
  const snippetEnd = Math.min(fileLines.length, bestStart + Math.max(needleLines.length, 1) + 1);
  let snippet = fileLines.slice(snippetStart, snippetEnd).join("\n");
  let snippetTruncated = false;
  if (snippet.length > MAX_SNIPPET_CHARS) {
    snippet = snippet.slice(0, MAX_SNIPPET_CHARS - 1) + "…";
    snippetTruncated = true;
  }

  return {
    candidate: {
      startLine: snippetStart + 1,
      endLine: snippetEnd,
      similarity: rounded,
      snippet,
      ...(snippetTruncated ? { snippetTruncated: true } : {}),
    },
  };
}

export function buildEditMismatchHint({ text, oldText, expected, actual, editIndex = 0 }) {
  const hint = {
    editIndex,
    expected,
    actual,
    sourceState: editIndex === 0 ? "disk" : "in_memory_intermediate",
    matchLines: null,
    candidate: null,
  };

  if (actual > 0) {
    hint.matchLines = collectMatchLines(text, oldText, MAX_MATCH_LINES);
    if (actual > hint.matchLines.length) {
      hint.totalMatches = actual;
    }
  } else {
    const found = findNearestCandidate(text, oldText);
    hint.candidate = found.candidate;
    if (found.hintSkippedReason) {
      hint.hintSkippedReason = found.hintSkippedReason;
    }
  }

  // Strictly enforce per-entry byte budget.
  if (byteSize(hint) > MAX_MISMATCH_BYTES && hint.candidate?.snippet) {
    const maxChars = Math.max(120, Math.floor(hint.candidate.snippet.length * 0.5));
    hint.candidate.snippet = hint.candidate.snippet.slice(0, maxChars) + "…";
    hint.candidate.snippetTruncated = true;
    while (byteSize(hint) > MAX_MISMATCH_BYTES && hint.candidate.snippet.length > 64) {
      hint.candidate.snippet = hint.candidate.snippet.slice(0, Math.floor(hint.candidate.snippet.length * 0.7)) + "…";
    }
  }
  if (byteSize(hint) > MAX_MISMATCH_BYTES && Array.isArray(hint.matchLines)) {
    while (byteSize(hint) > MAX_MISMATCH_BYTES && hint.matchLines.length > 1) {
      hint.matchLines.pop();
    }
  }

  return hint;
}
