import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { deduplicateSearchPreviews } from "./fs-batch-preview.mjs";
import {captureActivityBefore,recordActivityEdit} from "./activity-capture.mjs";
import { EditMismatchError, MAX_BATCH_MISMATCH_BYTES, buildEditMismatchHint } from "./edit-mismatch-hint.mjs";
import { BoundedRegexPool, validateRegexPatterns } from "./regex-search-worker.mjs";

const MAX_READ_BYTES = 256 * 1024;
const DEFAULT_READ_RESPONSE_BYTES = 32 * 1024;
const DEFAULT_MULTI_READ_RESPONSE_BYTES = 48 * 1024;
const DEFAULT_BATCH_RESPONSE_BYTES = 48 * 1024;
const MAX_BATCH_OPERATIONS = 20;
const MAX_BATCH_SEARCHES = 8;
const MAX_BATCH_EDIT_BYTES = 48 * 1024;
const MAX_BATCH_EDITS = 100;
const MAX_ARTIFACT_BYTES = 40 * 1024;
const ARTIFACT_MIME_TYPES = new Map([
  [".txt", "text/plain; charset=utf-8"],
  [".log", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
]);

const MAX_READ_RESPONSE_BYTES = 48 * 1024;
const MIN_READ_RESPONSE_BYTES = 1024;
const TAIL_CHUNK_BYTES = 16 * 1024;
const MAX_TAIL_SCAN_BYTES = 512 * 1024;
const MAX_TAIL_LINES = 1000;
const MAX_WRITE_BYTES = 256 * 1024;
const MAX_SEARCH_FILES = 5000;
const MAX_SEARCH_FIRST_PAGE_RESULTS = 20;
const MAX_SEARCH_FIRST_PAGE_BYTES = 16 * 1024;
const MAX_SEARCH_SESSIONS = 64;
const SEARCH_SESSION_TTL_MS = 15 * 60 * 1000;
const GENERATED_SEARCH_DIRS = new Set(["build", "dist", "coverage", "out", "__pycache__"]);
const SEARCH_BINARY_EXTENSIONS = new Set([
  ".apk", ".aab", ".class", ".dex", ".jar", ".so", ".dll", ".exe", ".bin",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz",
  ".mp3", ".mp4", ".woff", ".woff2", ".ttf", ".otf", ".db", ".sqlite",
]);
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_RESPONSE_BYTES = 48 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".gradle", ".idea", ".wrangler"]);
const ALLOWED_DOT_DIRS = new Set([".github"]);

function skipWalkDirectory(name) {
  return SKIP_DIRS.has(name) || (name.startsWith(".") && !ALLOWED_DOT_DIRS.has(name));
}

function skipSearchDirectory(name) {
  return skipWalkDirectory(name) || GENERATED_SEARCH_DIRS.has(name.toLowerCase());
}

const SEARCH_CONTENT_CONCURRENCY = 8;
const READ_BATCH_CONCURRENCY = 6;
const MAX_LITERAL_SEARCH_PATTERNS = 10;
const MAX_REGEX_SEARCH_PATTERNS = 5;
const MAX_SEARCH_SCAN_BYTES = 16 * 1024 * 1024;
const DEFAULT_REGEX_FILE_TIMEOUT_MS = 150;
const DEFAULT_REGEX_TOTAL_TIMEOUT_MS = 3000;

function normalizeSearchQuery(pattern, options = {}) {
  const regex = options?.regex === true;
  const caseSensitive = options?.caseSensitive === true;
  const hasSingle = pattern !== undefined && pattern !== null;
  const hasMulti = options?.patterns !== undefined && options?.patterns !== null;
  if (hasSingle === hasMulti) throw new Error("invalid_pattern");

  const maxLen = regex ? 200 : 300;
  let rawPatterns;
  if (hasMulti) {
    if (!Array.isArray(options.patterns) || options.patterns.length === 0) throw new Error("invalid_pattern");
    const maxCount = regex ? MAX_REGEX_SEARCH_PATTERNS : MAX_LITERAL_SEARCH_PATTERNS;
    if (options.patterns.length > maxCount) throw new Error("invalid_pattern");
    rawPatterns = options.patterns;
  } else {
    rawPatterns = [pattern];
  }

  const patterns = [];
  const seen = new Set();
  for (const item of rawPatterns) {
    if (typeof item !== "string" || item.length === 0 || item.length > maxLen) {
      throw new Error(regex ? "invalid_regex" : "invalid_pattern");
    }
    if (!seen.has(item)) {
      seen.add(item);
      patterns.push(item);
    }
  }

  if (regex) {
    validateRegexPatterns(patterns, caseSensitive);
  }

  return {
    patterns,
    needles: caseSensitive ? patterns : patterns.map((item) => item.toLowerCase()),
    isMulti: hasMulti,
    regex,
    caseSensitive,
  };
}

function lineNumberAt(content, index) {
  let line = 1;
  let pos = -1;
  while ((pos = content.indexOf("\n", pos + 1)) !== -1 && pos < index) {
    line++;
  }
  return line;
}

function matchLiteralText(text, query) {
  const haystack = query.caseSensitive ? text : text.toLowerCase();
  let earliest = -1;
  const matchedPatterns = [];
  for (let i = 0; i < query.needles.length; i++) {
    const idx = haystack.indexOf(query.needles[i]);
    if (idx >= 0) {
      matchedPatterns.push(query.patterns[i]);
      if (earliest < 0 || idx < earliest) earliest = idx;
    }
  }
  return earliest >= 0 ? { index: earliest, matchedPatterns } : null;
}

async function matchFileName(name, query, regexPool, timeoutMs) {
  if (!query.regex) {
    return matchLiteralText(name, query);
  }
  const res = await regexPool.match({
    content: name,
    patterns: query.patterns,
    caseSensitive: query.caseSensitive,
    timeoutMs,
  });
  if (!res.ok) return res.timedOut ? { timedOut: true } : null;
  return res.matched ? { index: res.index, matchedPatterns: res.matchedPatterns } : null;
}

async function matchSearchContent(fullPath, query, captureContent = false, regexPool = null, regexTimeoutMs = DEFAULT_REGEX_FILE_TIMEOUT_MS) {
  const info = await fs.stat(fullPath).catch(() => null);
  if (!info || info.size > 1024 * 1024) return null;
  const bytes = await fs.readFile(fullPath).catch(() => null);
  if (!bytes || bytes.subarray(0, 1024).includes(0)) return null;
  const content = bytes.toString("utf8");

  let hit = null;
  if (query.regex) {
    const res = await regexPool.match({
      content,
      patterns: query.patterns,
      caseSensitive: query.caseSensitive,
      timeoutMs: regexTimeoutMs,
    });
    if (res.timedOut) return { timedOut: true, bytesRead: bytes.length };
    if (!res.ok || !res.matched) return { matched: false, bytesRead: bytes.length };
    hit = { index: res.index, matchedPatterns: res.matchedPatterns };
  } else {
    hit = matchLiteralText(content, query);
    if (!hit) return { matched: false, bytesRead: bytes.length };
  }

  const line = lineNumberAt(content, hit.index);
  const match = {
    path: fullPath,
    line,
    preview: content.slice(hit.index, hit.index + 240),
    ...(query.isMulti || query.regex ? { matchedPatterns: hit.matchedPatterns } : {}),
  };
  return {
    matched: true,
    bytesRead: bytes.length,
    match,
    ...(captureContent ? { content } : {}),
  };
}

function parseTailLines(value) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > MAX_TAIL_LINES) {
    throw new Error("invalid_read_range");
  }
  return numeric;
}

function formatTailLines(loaded, requestedTail, maxBytes = DEFAULT_READ_RESPONSE_BYTES) {
  const count = parseTailLines(requestedTail);
  const contentBudget = boundedReadBytes(maxBytes, DEFAULT_READ_RESPONSE_BYTES);
  const candidateEntries = loaded.entries.slice(-count);
  const selectedRev = [];
  let contentBytes = 0;
  let truncatedByBudget = false;

  for (let index = candidateEntries.length - 1; index >= 0; index--) {
    const entry = candidateEntries[index];
    const lineBytes = Buffer.byteLength(entry.text, "utf8");
    const nextBytes = lineBytes + (selectedRev.length === 0 ? 0 : 1);
    if (contentBytes + nextBytes > contentBudget) {
      if (selectedRev.length === 0) {
        const buf = Buffer.from(entry.text, "utf8");
        let cut = Math.max(0, buf.length - contentBudget);
        while (cut < buf.length && (buf[cut] & 0xc0) === 0x80) cut++;
        const tailSlice = buf.subarray(cut);
        selectedRev.push({ text: tailSlice.toString("utf8"), byteStart: entry.byteStart + cut });
        contentBytes = tailSlice.length;
      }
      truncatedByBudget = true;
      break;
    }
    selectedRev.push(entry);
    contentBytes += nextBytes;
  }

  const selected = selectedRev.reverse();
  const truncated = truncatedByBudget
    || loaded.truncatedByScan
    || (!loaded.reachedStartOfFile && loaded.entries.length < count);
  const startByte = selected.length > 0 ? selected[0].byteStart : loaded.scannedFromByte;

  return {
    path: loaded.target,
    mode: "tail",
    requestedTail: count,
    length: selected.length,
    totalLines: loaded.reachedStartOfFile ? loaded.entries.length : null,
    content: selected.map((entry) => entry.text).join("\n"),
    contentBytes,
    truncated,
    startByte,
    snapshotSize: loaded.snapshotSize,
    nextOffset: null,
  };
}

function formatReadLines(target, lines, offset = 0, length = 200, maxBytes = DEFAULT_READ_RESPONSE_BYTES) {
  const start = Math.max(Number(offset) || 0, 0);
  const count = Math.min(Math.max(Number(length) || 200, 1), 1000);
  const contentBudget = boundedReadBytes(maxBytes, DEFAULT_READ_RESPONSE_BYTES);
  const end = Math.min(start + count, lines.length);
  const selected = [];
  let contentBytes = 0;

  for (let index = start; index < end; index++) {
    const line = lines[index];
    const nextBytes = byteSize(line) + (selected.length === 0 ? 0 : 1);
    if (contentBytes + nextBytes > contentBudget) {
      if (selected.length === 0) throw new Error("line_too_large");
      break;
    }
    selected.push(line);
    contentBytes += nextBytes;
  }

  const nextOffset = start + selected.length;
  const truncated = nextOffset < lines.length;
  return {
    path: target,
    offset: start,
    length: selected.length,
    totalLines: lines.length,
    content: selected.join("\n"),
    contentBytes,
    truncated,
    nextOffset: truncated ? nextOffset : null,
  };
}

function formatListEntries(target, entries, start, pageLimit, maxBytes = DEFAULT_LIST_RESPONSE_BYTES) {
  const responseBudget = boundedReadBytes(maxBytes, DEFAULT_LIST_RESPONSE_BYTES, 4 * 1024);
  const selected = entries.slice(start, start + pageLimit);
  const payloadFor = (items) => {
    const nextOffset = start + items.length;
    const hasMore = nextOffset < entries.length;
    return {
      path: target,
      entries: items,
      offset: start,
      limit: pageLimit,
      maxBytes: responseBudget,
      truncated: hasMore,
      nextOffset: hasMore ? nextOffset : null,
    };
  };
  while (selected.length > 1 && byteSize(payloadFor(selected)) > responseBudget) selected.pop();
  if (selected.length === 1 && byteSize(payloadFor(selected)) > responseBudget) throw new Error("list_entry_too_large");

  return payloadFor(selected);
}

function splitRoots(spec) {
  if (!spec) return [process.cwd()];
  return spec.split(";").map((value) => value.trim()).filter(Boolean).map((value) => path.resolve(value));
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function existingCanonical(target) {
  return fs.realpath(target);
}

function byteSize(value) {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function boundedReadBytes(value, fallback, minimum = MIN_READ_RESPONSE_BYTES) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(Math.max(Math.floor(numeric), minimum), MAX_READ_RESPONSE_BYTES);
}

function normalizeReadRequest(input) {
  return typeof input === "string" ? { path: input } : { ...(input || {}) };
}

function utf8Bytes(text, max) {
  if (typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) throw new Error("invalid_utf8");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > max) throw new Error("file_too_large");
  return bytes;
}

function editError(error) {
  // Return a compact stable error, not paths or an arbitrary OS exception string.
  const code = typeof error?.code === "string" ? error.code : error?.message;
  return typeof code === "string" && /^[a-zA-Z0-9_:-]{1,100}$/.test(code) ? code : "batch_edit_failed";
}

export class FileManager {
  constructor(rootSpec) {
    this.roots = splitRoots(rootSpec);
    this.canonicalRootsPromise = null;
    this.searches = new Map();
    this.editBatchTail = Promise.resolve();
    this.regexPool = null;
  }

  #getRegexPool() {
    if (!this.regexPool) {
      this.regexPool = new BoundedRegexPool();
    }
    return this.regexPool;
  }

  close() {
    return this.regexPool ? this.regexPool.close() : Promise.resolve();
  }

  #getCanonicalRoots() {
    if (!this.canonicalRootsPromise) {
      this.canonicalRootsPromise = Promise.all(
        this.roots.map((root) => existingCanonical(root).catch(() => path.resolve(root))),
      );
    }
    return this.canonicalRootsPromise;
  }

  getRoots() {
    return [...this.roots];
  }

  async #resolveExisting(input) {
    const target = path.resolve(String(input));
    const canonical = await existingCanonical(target);
    const canonicalRoots = await this.#getCanonicalRoots();
    for (const canonicalRoot of canonicalRoots) {
      if (within(canonicalRoot, canonical)) return canonical;
    }
    throw new Error("path_not_allowed");
  }

  async #resolveTarget(input) {
    const target = path.resolve(String(input));
    const parent = await existingCanonical(path.dirname(target));
    const canonicalRoots = await this.#getCanonicalRoots();
    for (const canonicalRoot of canonicalRoots) {
      if (within(canonicalRoot, parent)) return target;
    }
    throw new Error("path_not_allowed");
  }

  async #resolveBatchBase(basePath) {
    if (basePath === undefined || basePath === null) return null;
    if (typeof basePath !== "string" || !path.isAbsolute(basePath)) throw new Error("invalid_base_path");
    const base = await this.#resolveExisting(basePath);
    if (!(await fs.stat(base)).isDirectory()) throw new Error("base_not_directory");
    return base;
  }

  async #resolveMissing(input) {
    let ancestor = path.resolve(input);
    const missing = [];
    for (;;) {
      try { await fs.lstat(ancestor); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw error;
        missing.unshift(path.basename(ancestor));
        ancestor = parent;
        continue;
      }
      const canonical = await this.#resolveExisting(ancestor);
      if (missing.length && !(await fs.stat(canonical)).isDirectory()) throw new Error("not_a_directory");
      return path.join(canonical, ...missing);
    }
  }

  async #batchPath(input, base, create = false, allowMissing = false) {
    if (typeof input !== "string" || !input || input.includes("\0")) throw new Error("invalid_path");
    if (process.platform === "win32" && input.replace(/^[a-z]:/i, "").includes(":")) {
      throw new Error("invalid_path");
    }
    if (!base && !create) return input;
    if (base && (path.isAbsolute(input) || path.win32.isAbsolute(input) || /^[a-z]:/i.test(input))) {
      throw new Error("relative_path_required");
    }
    const target = path.resolve(base || process.cwd(), input);
    if (base && !within(base, target)) throw new Error("path_outside_base");
    if (create) {
      const parent = await this.#resolveExisting(path.dirname(target));
      if (base && !within(base, parent)) throw new Error("path_outside_base");
      return path.join(parent, path.basename(target));
    }
    let canonical;
    try { canonical = await this.#resolveExisting(target); }
    catch (error) {
      if (!allowMissing || error?.code !== "ENOENT") throw error;
      canonical = await this.#resolveMissing(target);
    }
    if (base && !within(base, canonical)) throw new Error("path_outside_base");
    return canonical;
  }

  async stat(input, missingOk = false) {
    await this.#batchPath(input, null);
    let target, info;
    try {
      target = await this.#resolveExisting(input);
      info = await fs.stat(target);
    } catch (error) {
      if (missingOk !== true || error?.code !== "ENOENT") throw error;
      const missing = await this.#resolveMissing(input);
      // An external creator may have won the race; never return a false absence for an existing path.
      try { return {...await this.stat(missing), exists: true}; }
      catch (retryError) {
        if (retryError?.code !== "ENOENT") throw retryError;
        return {path: missing, exists: false};
      }
    }
    return {
      path: target,
      ...(missingOk === true ? {exists: true} : {}),
      type: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other",
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
      createdAt: info.birthtime.toISOString(),
    };
  }

  async #loadListEntries(input, depth = 1, offset = 0, limit = DEFAULT_LIST_LIMIT) {
    const target = await this.#resolveExisting(input);
    const numericDepth = Number(depth);
    const maxDepth = Number.isFinite(numericDepth) ? Math.min(Math.max(Math.trunc(numericDepth), 0), 3) : 1;
    const start = Math.max(Math.trunc(Number(offset) || 0), 0);
    const pageLimit = Math.min(Math.max(Math.trunc(Number(limit) || DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
    const entries = [];
    await this.#walkList(target, 0, maxDepth, entries, start + pageLimit + 1);
    return { target, start, pageLimit, entries };
  }

  async list(input, depth = 1, offset = 0, limit = DEFAULT_LIST_LIMIT, maxBytes = DEFAULT_LIST_RESPONSE_BYTES) {
    const { target, start, pageLimit, entries } = await this.#loadListEntries(input, depth, offset, limit);
    return formatListEntries(target, entries, start, pageLimit, maxBytes);
  }

  async #walkList(current, level, maxDepth, output, stopAfter = 1001) {
    const items = await fs.readdir(current, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    const remaining = stopAfter - output.length;
    if (remaining <= 0) return;

    const STAT_BATCH = 24;
    const fileSizes = new Map();
    const fileItems = items.slice(0, remaining).filter((item) => item.isFile());
    for (let i = 0; i < fileItems.length; i += STAT_BATCH) {
      const slice = fileItems.slice(i, i + STAT_BATCH);
      const stats = await Promise.all(slice.map((item) => fs.stat(path.join(current, item.name))));
      for (let j = 0; j < slice.length; j++) {
        fileSizes.set(slice[j].name, stats[j].size);
      }
    }

    for (const item of items) {
      const fullPath = path.join(current, item.name);
      const isFile = item.isFile();
      const size = isFile ? (fileSizes.has(item.name) ? fileSizes.get(item.name) : (await fs.stat(fullPath)).size) : null;
      output.push({ path: fullPath, name: item.name, type: item.isDirectory() ? "directory" : isFile ? "file" : "other", size });
      if (output.length >= stopAfter) return;
      if (item.isDirectory() && level < maxDepth && !skipWalkDirectory(item.name)) {
        await this.#walkList(fullPath, level + 1, maxDepth, output, stopAfter);
        if (output.length >= stopAfter) return;
      }
    }
  }

  async #loadFileLines(input) {
    const target = await this.#resolveExisting(input);
    const info = await fs.stat(target);
    if (!info.isFile()) throw new Error("not_a_file");
    if (info.size > MAX_READ_BYTES * 8) throw new Error("file_too_large");

    const text = await fs.readFile(target, "utf8");
    return { target, lines: text.split(/\r?\n/) };
  }

  async #loadFileTail(input, tail) {
    const count = parseTailLines(tail);
    const target = await this.#resolveExisting(input);
    const handle = await fs.open(target, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("not_a_file");
      const snapshotSize = info.size;
      if (snapshotSize === 0) {
        return {
          target,
          entries: [],
          reachedStartOfFile: true,
          snapshotSize: 0,
          scannedFromByte: 0,
          truncatedByScan: false,
        };
      }

      const scanBudget = Math.min(snapshotSize, MAX_TAIL_SCAN_BYTES);
      let cursor = snapshotSize;
      let scannedBytes = 0;
      const chunks = [];
      let newlineCount = 0;
      let atEof = true;

      while (cursor > 0 && scannedBytes < scanBudget) {
        const toRead = Math.min(TAIL_CHUNK_BYTES, cursor, scanBudget - scannedBytes);
        const nextCursor = cursor - toRead;
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, nextCursor);
        if (bytesRead <= 0) break;
        const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
        if (slice.includes(0)) throw new Error("binary_file_not_supported");

        const limit = atEof && slice[slice.length - 1] === 0x0a ? slice.length - 1 : slice.length;
        atEof = false;
        for (let i = 0; i < limit; i++) {
          if (slice[i] === 0x0a) newlineCount++;
        }

        chunks.push(slice);
        cursor = nextCursor;
        scannedBytes += bytesRead;
        if (newlineCount >= count + 1) break;
      }

      let combined = Buffer.concat(chunks.reverse());
      let baseByte = cursor;
      const reachedStartOfFile = cursor === 0;
      let truncatedByScan = false;

      if (!reachedStartOfFile) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl >= 0) {
          combined = combined.subarray(firstNl + 1);
          baseByte += firstNl + 1;
        } else {
          let leadSkip = 0;
          while (leadSkip < combined.length && leadSkip < 3 && (combined[leadSkip] & 0xc0) === 0x80) {
            leadSkip++;
          }
          combined = combined.subarray(leadSkip);
          baseByte += leadSkip;
          truncatedByScan = true;
        }
      }

      let endLen = combined.length;
      if (endLen > 0 && combined[endLen - 1] === 0x0a) {
        endLen--;
        if (endLen > 0 && combined[endLen - 1] === 0x0d) endLen--;
      }
      const effective = combined.subarray(0, endLen);
      const entries = [];
      if (combined.length > 0) {
        let lineStart = 0;
        for (let i = 0; i <= effective.length; i++) {
          if (i === effective.length || effective[i] === 0x0a) {
            const lineEnd = i > lineStart && effective[i - 1] === 0x0d ? i - 1 : i;
            entries.push({
              text: effective.subarray(lineStart, lineEnd).toString("utf8"),
              byteStart: baseByte + lineStart,
            });
            lineStart = i + 1;
          }
        }
      }

      return {
        target,
        entries,
        reachedStartOfFile,
        snapshotSize,
        scannedFromByte: baseByte,
        truncatedByScan,
      };
    } finally {
      await handle.close();
    }
  }

  async read(input, offset, length = 200, maxBytes = DEFAULT_READ_RESPONSE_BYTES, tail) {
    if (tail !== undefined && tail !== null) {
      if (offset !== undefined && offset !== null) throw new Error("invalid_read_range");
      const loaded = await this.#loadFileTail(input, tail);
      return formatTailLines(loaded, tail, maxBytes);
    }
    const { target, lines } = await this.#loadFileLines(input);
    return formatReadLines(target, lines, offset ?? 0, length, maxBytes);
  }

  async readMany(paths, maxTotalBytes = DEFAULT_MULTI_READ_RESPONSE_BYTES, basePath) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 20) {
      throw new Error("invalid_paths");
    }

    const base = basePath == null ? null : await this.#resolveBatchBase(basePath);
    const requests = paths.map(normalizeReadRequest);
    if (requests.some((entry) => typeof entry.path !== "string" || entry.path.length === 0)) {
      throw new Error("invalid_paths");
    }

    const totalBudget = boundedReadBytes(
      maxTotalBytes,
      DEFAULT_MULTI_READ_RESPONSE_BYTES,
      4 * 1024,
    );
    const files = [];
    let nextIndex = null;
    const envelopeBaseBytes = byteSize({
      files: [],
      totalFiles: requests.length,
      nextIndex: requests.length,
      truncated: false,
      maxTotalBytes: totalBudget,
    });
    let usedBytes = envelopeBaseBytes;

    for (let windowStart = 0; windowStart < requests.length && nextIndex === null; windowStart += READ_BATCH_CONCURRENCY) {
      const windowRequests = requests.slice(windowStart, windowStart + READ_BATCH_CONCURRENCY);
      const loadedWindow = await Promise.all(windowRequests.map(async (request) => {
        try {
          const target = base ? await this.#batchPath(request.path, base) : request.path;
          if (request.tail !== undefined && request.tail !== null) {
            if (request.offset !== undefined && request.offset !== null) throw new Error("invalid_read_range");
            return { ok: true, mode: "tail", ...(await this.#loadFileTail(target, request.tail)) };
          }
          return { ok: true, mode: "range", ...(await this.#loadFileLines(target)) };
        } catch (error) {
          return { ok: false, error };
        }
      }));

      for (let offset = 0; offset < windowRequests.length; offset++) {
        const index = windowStart + offset;
        const request = windowRequests[offset];
        const loaded = loadedWindow[offset];
        const start = Math.max(Number(request.offset) || 0, 0);
        const length = Math.min(Math.max(Number(request.length) || 1000, 1), 1000);
        const remainingForContent = totalBudget - usedBytes - (files.length > 0 ? 1 : 0);
        let fileBudget = boundedReadBytes(request.maxBytes, DEFAULT_READ_RESPONSE_BYTES);
        if (remainingForContent < fileBudget) {
          fileBudget = Math.max(MIN_READ_RESPONSE_BYTES, remainingForContent);
        }
        let candidate;
        let candidateBytes = 0;

        if (!loaded.ok) {
          candidate = {
            ok: false,
            path: String(request.path),
            error: loaded.error instanceof Error ? loaded.error.message : "read_failed",
          };
          candidateBytes = byteSize(candidate);
        } else {
          try {
            for (let attempt = 0; attempt < 8; attempt++) {
              const result = loaded.mode === "tail"
                ? formatTailLines(loaded, request.tail, fileBudget)
                : formatReadLines(loaded.target, loaded.lines, start, length, fileBudget);
              candidate = { ok: true, ...result };
              candidateBytes = byteSize(candidate);
              if (usedBytes + candidateBytes + (files.length > 0 ? 1 : 0) <= totalBudget) break;
              const excess = usedBytes + candidateBytes + (files.length > 0 ? 1 : 0) - totalBudget;
              const nextBudget = Math.min(Math.floor(fileBudget * 0.65), fileBudget - excess - 128);
              fileBudget = nextBudget;
              candidate = undefined;
              if (fileBudget < MIN_READ_RESPONSE_BYTES) break;
            }
          } catch (error) {
            candidate = {
              ok: false,
              path: String(request.path),
              error: error instanceof Error ? error.message : "read_failed",
            };
            candidateBytes = byteSize(candidate);
          }
        }

        if (!candidate) {
          nextIndex = index;
          break;
        }

        const delta = candidateBytes + (files.length > 0 ? 1 : 0);
        if (usedBytes + delta > totalBudget) {
          nextIndex = index;
          break;
        }
        files.push(candidate);
        usedBytes += delta;
      }
    }

    const fileTruncated = files.some((entry) => entry.ok && entry.truncated);
    const truncated = nextIndex !== null || fileTruncated;
    return {
      files,
      totalFiles: requests.length,
      nextIndex,
      truncated,
      maxTotalBytes: totalBudget,
    };
  }


  async batch(operations, maxTotalBytes = DEFAULT_BATCH_RESPONSE_BYTES, options = {}) {
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > MAX_BATCH_OPERATIONS) {
      throw new Error("invalid_batch");
    }
    if (operations.filter((item) => item?.op === "search").length > MAX_BATCH_SEARCHES) {
      throw new Error("too_many_batch_searches");
    }
    const batchBase = options.basePath == null ? null : await this.#resolveBatchBase(options.basePath);
    const totalBudget = boundedReadBytes(maxTotalBytes, DEFAULT_BATCH_RESPONSE_BYTES, 4 * 1024);
    const results = [];
    let nextIndex = null;
    const useDedup = options.deduplicatePreviews === true;
    let successfulSearchCount = 0;
    const payloadFor = (rows, next, truncated = false) => ({
      ...(useDedup ? deduplicateSearchPreviews(rows) : { results: rows }),
      totalOperations: operations.length,
      nextIndex: next,
      truncated,
      maxTotalBytes: totalBudget,
    });
    let usedBytes = byteSize({
      results: [],
      totalOperations: operations.length,
      nextIndex: operations.length,
      truncated: false,
      maxTotalBytes: totalBudget,
    });

    const loadBatchOp = async (operation) => {
      const op = String(operation?.op || "");
      if (typeof operation?.path !== "string" || !operation.path) throw new Error("invalid_path");
      const target = batchBase ? await this.#batchPath(operation.path, batchBase, false, op === "stat" && operation.missingOk === true) : operation.path;
      if (op === "stat") return { kind: "stat", value: await this.stat(target, operation.missingOk) };
      if (op === "read") {
        if (operation.tail !== undefined && operation.tail !== null) {
          if (operation.offset !== undefined && operation.offset !== null) throw new Error("invalid_read_range");
          return { kind: "tail", value: await this.#loadFileTail(target, operation.tail) };
        }
        return { kind: "read", value: await this.#loadFileLines(target) };
      }
      if (op === "list") return { kind: "list", value: await this.#loadListEntries(target, operation.depth, operation.offset, operation.limit) };
      if (op === "search") {
        return {
          kind: "search",
          value: await this.startSearch(target, operation.pattern, operation.searchType, operation.maxResults ?? 10, operation.previewLines, {
            patterns: operation.patterns,
            regex: operation.regex,
            caseSensitive: operation.caseSensitive,
          }),
        };
      }
      throw new Error("invalid_batch_operation");
    };

    for (let windowStart = 0; windowStart < operations.length && nextIndex === null; ) {
      const firstOp = String(operations[windowStart]?.op || "");
      let windowEnd = windowStart + 1;
      if (firstOp !== "search") {
        while (
          windowEnd < operations.length &&
          windowEnd - windowStart < READ_BATCH_CONCURRENCY &&
          String(operations[windowEnd]?.op || "") !== "search"
        ) {
          windowEnd++;
        }
      }

      const loadedWindow = await Promise.all(
        operations.slice(windowStart, windowEnd).map(async (operation) => {
          try {
            return { ok: true, loaded: await loadBatchOp(operation) };
          } catch (error) {
            return { ok: false, error };
          }
        }),
      );

      for (let offset = 0; offset < loadedWindow.length; offset++) {
        const index = windowStart + offset;
        const operation = operations[index] || {};
        const op = String(operation.op || "");
        const base = {
          index,
          ...(typeof operation.id === "string" && operation.id ? { id: operation.id.slice(0, 128) } : {}),
          op,
          ...(typeof operation.path === "string" ? { path: operation.path } : {}),
        };
        const next = index + 1 < operations.length ? index + 1 : null;
        let lastCandidateBytes = 0;
        const fits = (candidate) => {
          const nextSearchCount = successfulSearchCount + (candidate.ok && candidate.op === "search" ? 1 : 0);
          if (useDedup && nextSearchCount >= 2) {
            return byteSize(payloadFor([...results, candidate], next)) <= totalBudget;
          }
          lastCandidateBytes = byteSize(candidate);
          return usedBytes + lastCandidateBytes + (results.length > 0 ? 1 : 0) <= totalBudget;
        };
        const minimumBudget = op === "list" ? 4 * 1024 : MIN_READ_RESPONSE_BYTES;
        const fallbackBudget = op === "list" ? DEFAULT_LIST_RESPONSE_BYTES : DEFAULT_READ_RESPONSE_BYTES;
        let operationBudget = boundedReadBytes(operation.maxBytes, fallbackBudget, minimumBudget);
        const dedupActive = useDedup && (successfulSearchCount + (op === "search" ? 1 : 0)) >= 2;
        if (!dedupActive && (op === "read" || op === "list")) {
          const remaining = totalBudget - usedBytes - (results.length > 0 ? 1 : 0);
          if (remaining < operationBudget) {
            operationBudget = Math.max(minimumBudget, remaining);
          }
        }
        let candidate;
        const entry = loadedWindow[offset];
        if (!entry.ok) {
          candidate = { ...base, ok: false, error: entry.error instanceof Error ? entry.error.message : "batch_operation_failed" };
        } else {
          try {
            const { kind, value } = entry.loaded;
            for (let attempt = 0; attempt < 8; attempt++) {
              let result;
              if (kind === "stat" || kind === "search") result = value;
              else if (kind === "tail") result = formatTailLines(value, operation.tail, operationBudget);
              else if (kind === "read") result = formatReadLines(value.target, value.lines, operation.offset, operation.length, operationBudget);
              else if (kind === "list") result = formatListEntries(value.target, value.entries, value.start, value.pageLimit, operationBudget);

              candidate = { ...base, ok: true, result };
              if (fits(candidate)) break;
              candidate = undefined;
              if (kind === "search") {
                // Do not repeat a scan just to fit its initial response page.
                for (let keep = result.results.length - 1; keep >= 0; keep--) {
                  const page = { ...result, results: result.results.slice(0, keep),
                    nextOffset: keep < result.totalResults ? keep : null };
                  const reduced = { ...base, ok: true, result: page };
                  if (fits(reduced)) { candidate = reduced; break; }
                }
                break;
              }
              if (kind === "stat") break;
              const excess = dedupActive ? 0 : (usedBytes + lastCandidateBytes + (results.length > 0 ? 1 : 0) - totalBudget);
              operationBudget = dedupActive
                ? Math.floor(operationBudget * 0.65)
                : Math.min(Math.floor(operationBudget * 0.65), operationBudget - excess - 128);
              if (operationBudget < minimumBudget) break;
            }
          } catch (error) {
            candidate = { ...base, ok: false, error: error instanceof Error ? error.message : "batch_operation_failed" };
          }
        }
        if (!candidate || !fits(candidate)) { nextIndex = index; break; }
        results.push(candidate);
        if (candidate.ok && candidate.op === "search") successfulSearchCount++;
        if (!(useDedup && successfulSearchCount >= 2)) {
          usedBytes += (lastCandidateBytes || byteSize(candidate)) + (results.length > 1 ? 1 : 0);
        }
      }
      windowStart = windowEnd;
    }

    const nestedTruncated = results.some(entry => entry.ok && (
      entry.result?.truncated === true || (entry.op === "search" && entry.result?.nextOffset !== null)
    ));
    return payloadFor(results, nextIndex, nextIndex !== null || nestedTruncated);
  }

  // One entry per file, multiple exact replacements per entry. Separate from read-only batch.
  #queueMutation(work) {
    const run = this.editBatchTail.then(work);
    this.editBatchTail = run.catch(() => {});
    return run;
  }

  editMany(operations, basePath, {strictPaths=false}={}) {
    return this.#queueMutation(() => this.#editMany(operations, basePath,strictPaths));
  }

  async #editMany(operations, basePath, strictPaths) {
    if (!Array.isArray(operations) || !operations.length || operations.length > MAX_BATCH_OPERATIONS) {
      throw new Error("invalid_edit_batch");
    }
    if (byteSize({ operations, basePath }) > MAX_BATCH_EDIT_BYTES) throw new Error("edit_batch_too_large");
    const count = operations.reduce((sum, op) => sum + (Array.isArray(op?.edits) ? op.edits.length : 0), 0);
    if (count > MAX_BATCH_EDITS) throw new Error("too_many_batch_edits");
    const base = await this.#resolveBatchBase(basePath);
    if(strictPaths&&(!base||path.relative(basePath,base)!==""))throw new Error("target_changed");
    const resolved = [];
    const targets = new Map();
    for (const [index, operation] of operations.entries()) {
      const input = typeof operation?.path === "string" ? operation.path : "";
      const row = { index, path: input.slice(0, 512), ...(input.length > 512 ? { pathTruncated: true } : {}) };
      try {
        if (!["create", "edit"].includes(operation?.op)) throw new Error("invalid_edit_batch_operation");
        const create = operation.op === "create";
        const selected = await this.#batchPath(input, base, create);
        const target = create ? selected : await this.#resolveExisting(selected);
        if(strictPaths&&path.relative(path.resolve(base,input),target)!=="")throw new Error("target_changed");
        const key = process.platform === "win32" ? target.toLowerCase() : target;
        resolved.push({ row, operation, target, key });
        targets.set(key, (targets.get(key) || 0) + 1);
      } catch (error) {
        resolved.push({ row: { ...row, ok: false, error: editError(error) } });
      }
    }

    const results = [];
    let batchMismatchBytes = 0;
    for (const entry of resolved) {
      if (!entry.target) { results.push(entry.row); continue; }
      const { row, operation, target, key } = entry;
      try {
        if (targets.get(key) > 1) throw new Error("duplicate_batch_target");
        const create = operation.op === "create";
        let original = null, mode, updated, replacements = 0;
        if (create) {
          updated = utf8Bytes(operation.content, MAX_WRITE_BYTES);
        } else {
          ({ original, mode, updated, replacements } = await this.#prepareEdit(target, operation.edits));
        }
        await this.#commitBatchFile(target, original, updated, mode, base);
        recordActivityEdit(row.index,row.path,original,updated,create?"added":"modified",target);
        results.push({ ...row, ok: true, op: operation.op, bytes: updated.length, ...(create ? {} : { replacements }) });
      } catch (error) {
        const failedRow = { ...row, ok: false, op: operation.op, error: editError(error) };
        if (error?.mismatch && typeof error.mismatch === "object") {
          const hintBytes = byteSize(error.mismatch);
          if (batchMismatchBytes + hintBytes <= MAX_BATCH_MISMATCH_BYTES) {
            failedRow.mismatch = error.mismatch;
            batchMismatchBytes += hintBytes;
          }
        }
        results.push(failedRow);
      }
    }
    const succeeded = results.filter(row => row.ok).length;
    return { ok: succeeded === results.length, requested: results.length, succeeded, failed: results.length - succeeded,
      ...(succeeded === results.length ? {} : { error: "batch_edit_partial_failure" }), results };
  }

  async #prepareEdit(target, edits) {
    const info = await fs.lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("not_a_file");
    if (info.size > MAX_WRITE_BYTES * 8) throw new Error("file_too_large");
    const original = await fs.readFile(target);
    if (original.length > MAX_WRITE_BYTES * 8) throw new Error("file_too_large");
    if (original.includes(0)) throw new Error("invalid_utf8");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original); }
    catch { throw new Error("invalid_utf8"); }
    const mode = info.mode & 0o777;
    if (!Array.isArray(edits) || !edits.length || edits.length > 20) throw new Error("invalid_edit");
    const crlf = text.includes("\r\n") && !text.replace(/\r\n/g, "").includes("\n");
    const eol = value => crlf ? value.replace(/\r?\n/g, "\r\n") : value;
    let replacements = 0;
    for (let editIndex = 0; editIndex < edits.length; editIndex++) {
      const edit = edits[editIndex];
      if (typeof edit?.oldText !== "string" || !edit.oldText || typeof edit.newText !== "string" ||
          !edit.oldText.isWellFormed() || !edit.newText.isWellFormed()) throw new Error("invalid_edit");
      const expected = edit.expectedReplacements ?? 1;
      if (!Number.isInteger(expected) || expected < 1 || expected > 100) throw new Error("invalid_edit");
      const normalizedOld = eol(edit.oldText);
      const parts = text.split(normalizedOld);
      const matches = parts.length - 1;
      if (matches !== expected) {
        throw new EditMismatchError(matches, buildEditMismatchHint({
          text,
          oldText: normalizedOld,
          expected,
          actual: matches,
          editIndex,
        }));
      }
      text = parts.join(eol(edit.newText));
      replacements += matches;
    }
    const updated = utf8Bytes(text, MAX_WRITE_BYTES * 8);
    return { original, mode, updated, replacements };
  }

  async #commitBatchFile(target, original, updated, mode, base, append = false) {
    const parent = await this.#resolveExisting(path.dirname(target));
    if (base && !within(base, parent)) throw new Error("path_outside_base");
    if (path.relative(parent, path.dirname(target)) !== "") throw new Error("target_changed");
    const temporary = path.join(parent, ".chat-relay-" + randomUUID() + ".tmp");
    try {
      if (append && original !== null) {
        await fs.copyFile(target, temporary, constants.COPYFILE_EXCL);
        await fs.appendFile(temporary, updated);
      } else {
        await fs.writeFile(temporary, updated, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
      }
      if (mode !== undefined) await fs.chmod(temporary, mode);
      const currentParent = await this.#resolveExisting(parent);
      if (path.relative(parent, currentParent) !== "") throw new Error("target_changed");
      if (original === null) {
        // Same-directory link is an atomic no-clobber publish, even if another creator wins.
        await fs.link(temporary, target);
      } else {
        const info = await fs.lstat(target);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error("target_changed");
        // Exact edits use a byte snapshot. Streaming writes use a stat snapshot
        // to avoid loading an arbitrarily large existing file into memory.
        const unchanged = Buffer.isBuffer(original)
          ? info.size === original.length && (await fs.readFile(target)).equals(original)
          : info.dev === original.dev && info.ino === original.ino &&
            info.size === original.size && info.mtimeMs === original.mtimeMs &&
            info.ctimeMs === original.ctimeMs;
        if (!unchanged) throw new Error("target_changed");
        // Atomic replacement per file, not a transaction across files or an OS-level CAS.
        await fs.rename(temporary, target);
      }
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  async exportArtifact(input, maxBytes = MAX_ARTIFACT_BYTES) {
    const target = await this.#resolveExisting(input);
    const info = await fs.stat(target);
    if (!info.isFile()) throw new Error("not_a_file");

    const requested = Number(maxBytes);
    const byteLimit = Number.isFinite(requested)
      ? Math.min(Math.max(Math.trunc(requested), 1024), MAX_ARTIFACT_BYTES)
      : MAX_ARTIFACT_BYTES;
    if (info.size <= 0) throw new Error("artifact_empty");
    if (info.size > byteLimit) throw new Error("artifact_too_large");

    const bytes = await fs.readFile(target);
    const extension = path.extname(target).toLowerCase();
    const mimeType = ARTIFACT_MIME_TYPES.get(extension) || "application/octet-stream";
    return {
      ok: true,
      filename: path.basename(target).slice(0, 180),
      mimeType,
      byteLength: bytes.byteLength,
      data: bytes.toString("base64"),
    };
  }

  write(input, content, mode = "rewrite") {
    return this.#queueMutation(async () => {
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
        throw new Error("content_too_large");
      }
      if (mode !== "append" && mode !== "rewrite") throw new Error("invalid_write_mode");
      const bytes = utf8Bytes(content, MAX_WRITE_BYTES);
      await this.#batchPath(input, null);
      let target, original = null, created = false;
      try { target = await this.#resolveExisting(input); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        const requested = path.resolve(String(input));
        try { await fs.lstat(requested); throw new Error("target_changed"); }
        catch (e) { if (e?.code !== "ENOENT") throw e; }
        const parent = await this.#resolveExisting(path.dirname(requested));
        target = path.join(parent, path.basename(requested));
        created = true;
      }
      if (!created) original = await fs.lstat(target);
      if (original && (!original.isFile() || original.isSymbolicLink())) throw new Error("not_a_file");
      const append = mode === "append";
      const before = original === null ? null : await captureActivityBefore(input,target,bytes.length,append);
      await this.#commitBatchFile(target, original, bytes, original ? original.mode & 0o777 : undefined, null, append);
      const after = before === undefined ? undefined : append && before !== null
        ? Buffer.concat([before,bytes]) : bytes;
      recordActivityEdit(0,input,before,after,original===null?"added":"modified",target);
      return this.stat(target);
    });
  }

  edit(input, oldText, newText, expectedReplacements = 1) {
    return this.#queueMutation(async () => {
      const target = await this.#resolveExisting(await this.#batchPath(input, null));
      const {original, mode, updated, replacements} = await this.#prepareEdit(target, [{oldText, newText, expectedReplacements}]);
      await this.#commitBatchFile(target, original, updated, mode, null);
      recordActivityEdit(0,input,original,updated,"modified",target);
      return {path:target,replacements};
    });
  }

  async mkdir(input) {
    const target = await this.#resolveTarget(input);
    await fs.mkdir(target, { recursive: true });
    return this.stat(target);
  }

  async move(source, destination) {
    const from = await this.#resolveExisting(source);
    const to = await this.#resolveTarget(destination);
    await fs.rename(from, to);
    return { from, to };
  }

  async remove(input, recursive = false) {
    const target = await this.#resolveExisting(input);
    if (this.roots.some((root) => path.resolve(root) === path.resolve(target))) {
      throw new Error("cannot_delete_root");
    }
    const info = await fs.stat(target);
    if (info.isDirectory()) await fs.rm(target, { recursive: Boolean(recursive), force: false });
    else {
      const before=info.isFile()?await captureActivityBefore(input,target):undefined;
      await fs.unlink(target);
      recordActivityEdit(0,input,before,null,"deleted",target);
    }
    return { ok: true, path: target };
  }

  #pruneSearchSessions(reserve = 0) {
    const now = Date.now();
    for (const [id, session] of this.searches) {
      if (session.expiresAt <= now) this.searches.delete(id);
    }
    while (this.searches.size > MAX_SEARCH_SESSIONS - reserve) {
      this.searches.delete(this.searches.keys().next().value);
    }
  }

  async startSearch(input, pattern, searchType = "files", maxResults = 100, previewLines = 0, options = {}) {
    const target = await this.#resolveExisting(input);
    const query = normalizeSearchQuery(pattern, options);
    if (!["files", "content"].includes(searchType)) throw new Error("invalid_search_type");

    const sessionId = randomUUID();
    const session = {
      id: sessionId,
      status: "RUNNING",
      createdAt: Date.now(),
      results: [],
      scanned: 0,
      skippedFiles: 0,
      incomplete: false,
      stopReason: null,
      error: null,
    };

    const wantsPreview = Math.min(60, Math.max(0, Math.trunc(Number(previewLines) || 0))) > 0;
    const prefetchedContent = wantsPreview && searchType === "content" ? new Map() : null;
    const regexPool = query.regex ? this.#getRegexPool() : null;
    const regexFileTimeoutMs = Math.max(10, Math.min(2000, Number(options?.regexFileTimeoutMs) || DEFAULT_REGEX_FILE_TIMEOUT_MS));
    const regexTotalTimeoutMs = Math.max(50, Math.min(10_000, Number(options?.regexTotalTimeoutMs) || DEFAULT_REGEX_TOTAL_TIMEOUT_MS));
    const maxScanBytes = Math.max(4096, Math.min(MAX_SEARCH_SCAN_BYTES, Number(options?.maxScanBytes) || MAX_SEARCH_SCAN_BYTES));
    const searchDeadline = query.regex ? Date.now() + regexTotalTimeoutMs : Infinity;
    let scannedBytes = 0;

    try {
      const limit = Math.min(Math.max(Number(maxResults) || 100, 1), 500);
      const info = await fs.stat(target);
      const queue = info.isDirectory() ? [target] : [];
      if (info.isFile()) {
        session.scanned = 1;
        const name = path.basename(target);
        if (searchType === "files") {
          const hit = await matchFileName(name, query, regexPool, regexFileTimeoutMs);
          if (hit?.timedOut) {
            session.skippedFiles++;
            session.incomplete = true;
            session.stopReason = "regex_timeout";
          } else if (hit) {
            session.results.push({
              path: target,
              name,
              type: "file",
              ...(query.isMulti || query.regex ? { matchedPatterns: hit.matchedPatterns } : {}),
            });
          }
        } else if (searchType === "content" && !SEARCH_BINARY_EXTENSIONS.has(path.extname(name).toLowerCase())) {
          const found = await matchSearchContent(target, query, Boolean(prefetchedContent), regexPool, regexFileTimeoutMs);
          if (found?.timedOut) {
            session.skippedFiles++;
            session.incomplete = true;
            session.stopReason = "regex_timeout";
          } else if (found?.matched) {
            session.results.push(found.match);
            if (prefetchedContent && typeof found.content === "string") {
              prefetchedContent.set(found.match.path, found.content);
            }
          }
        }
      } else if (!info.isDirectory()) throw new Error("unsupported_search_target");
      let queueHead = 0;

      while (queueHead < queue.length && session.results.length < limit && session.scanned < MAX_SEARCH_FILES && !session.incomplete) {
        if (query.regex && Date.now() >= searchDeadline) {
          session.incomplete = true;
          session.stopReason = "regex_timeout";
          break;
        }
        const current = queue[queueHead++];
        const items = await fs.readdir(current, { withFileTypes: true }).catch(error => {
          if (current === target) throw error;
          return [];
        });
        items.sort((a, b) => a.name.localeCompare(b.name));
        // Prefetch up to eight independent file reads without changing BFS result order.
        // Speculative reads may exceed the logical result cap by at most one small window.
        const windowSize = searchType === "content"
          ? (query.regex ? 2 : SEARCH_CONTENT_CONCURRENCY)
          : Math.max(items.length, 1);
        for (let offset = 0; offset < items.length; offset += windowSize) {
          if (query.regex && Date.now() >= searchDeadline) {
            session.incomplete = true;
            session.stopReason = "regex_timeout";
            break;
          }
          if (scannedBytes >= maxScanBytes) {
            session.incomplete = true;
            session.stopReason = "scan_budget";
            break;
          }
          const group = items.slice(offset, offset + windowSize);
          const captureWindowContent = Boolean(prefetchedContent && prefetchedContent.size < MAX_SEARCH_FIRST_PAGE_RESULTS);
          const remainingMs = query.regex ? Math.max(10, Math.min(regexFileTimeoutMs, searchDeadline - Date.now())) : regexFileTimeoutMs;
          const contentMatches = searchType === "content"
            ? await Promise.all(group.map((item) =>
              item.isFile() && !SEARCH_BINARY_EXTENSIONS.has(path.extname(item.name).toLowerCase())
                ? matchSearchContent(path.join(current, item.name), query, captureWindowContent, regexPool, remainingMs)
                : null))
            : null;

          for (let index = 0; index < group.length; index++) {
            if (session.results.length >= limit || session.scanned >= MAX_SEARCH_FILES) {
              session.incomplete = true;
              session.stopReason = session.results.length >= limit ? "result_limit" : "scan_limit";
              break;
            }
            const item = group[index];
            if (item.isDirectory() && skipSearchDirectory(item.name)) continue;
            const fullPath = path.join(current, item.name);
            session.scanned++;

            if (searchType === "files") {
              const hit = await matchFileName(item.name, query, regexPool, remainingMs);
              if (hit?.timedOut) {
                session.skippedFiles++;
                session.incomplete = true;
                session.stopReason = "regex_timeout";
                break;
              } else if (hit) {
                session.results.push({
                  path: fullPath,
                  name: item.name,
                  type: item.isDirectory() ? "directory" : "file",
                  ...(query.isMulti || query.regex ? { matchedPatterns: hit.matchedPatterns } : {}),
                });
              }
            } else if (contentMatches?.[index]) {
              const outcome = contentMatches[index];
              scannedBytes += outcome.bytesRead || 0;
              if (outcome.timedOut) {
                session.skippedFiles++;
                session.incomplete = true;
                session.stopReason = "regex_timeout";
                break;
              }
              if (outcome.matched) {
                session.results.push(outcome.match);
                if (captureWindowContent && typeof outcome.content === "string" && prefetchedContent.size < MAX_SEARCH_FIRST_PAGE_RESULTS) {
                  prefetchedContent.set(outcome.match.path, outcome.content);
                }
              }
              if (scannedBytes >= maxScanBytes) {
                session.incomplete = true;
                session.stopReason = "scan_budget";
                break;
              }
            }
            if (item.isDirectory()) queue.push(fullPath);
          }
          if (session.incomplete) break;
        }
        if (!session.incomplete && queueHead < queue.length
          && (session.results.length >= limit || session.scanned >= MAX_SEARCH_FILES)) {
          session.incomplete = true;
          session.stopReason = session.results.length >= limit ? "result_limit" : "scan_limit";
        }
      }
      session.status = "COMPLETED";
    } catch (error) {
      session.status = "ERROR";
      session.incomplete = true;
      session.stopReason = "error";
      session.error = error instanceof Error ? error.message : "search_failed";
    }

    // The search is synchronous from the caller's perspective. Retain only finished sessions.
    this.#pruneSearchSessions(1);
    session.expiresAt = Date.now() + SEARCH_SESSION_TTL_MS;
    this.searches.set(sessionId, session);

    // Most callers only need the first few matches; avoid a second MCP round trip.
    const firstPage = [];
    let pageBytes = 0;
    for (const item of session.results.slice(0, MAX_SEARCH_FIRST_PAGE_RESULTS)) {
      const size = byteSize(item);
      if (firstPage.length > 0 && pageBytes + size > MAX_SEARCH_FIRST_PAGE_BYTES) break;
      firstPage.push({ ...item });
      pageBytes += size;
    }
    await this.#addSearchPreviews(firstPage, previewLines, prefetchedContent);
    return {
      sessionId,
      status: session.status,
      totalResults: session.results.length,
      scanned: session.scanned,
      ...(session.skippedFiles > 0 ? { skippedFiles: session.skippedFiles } : {}),
      incomplete: session.incomplete,
      stopReason: session.stopReason,
      error: session.error,
      offset: 0,
      results: firstPage,
      nextOffset: firstPage.length < session.results.length ? firstPage.length : null,
    };
  }

  // A page of matches can be expanded without repeating the original search.
  async getSearchResultsWithPreview(sessionId, offset = 0, length = 50, previewLines = 0) {
    const requested = Number(previewLines) > 0 ? Math.min(Math.max(Number(length) || 50, 1), 20) : length;
    const page = this.getSearchResults(sessionId, offset, requested);
    page.results = page.results.map((item) => ({ ...item }));
    await this.#addSearchPreviews(page.results, previewLines);
    return page;
  }

  async #addSearchPreviews(results, requestedLines, prefetchedContent = null) {
    const count = Math.min(60, Math.max(0, Math.trunc(Number(requestedLines) || 0)));
    if (count === 0) return;
    let remaining = 16 * 1024;
    for (let windowStart = 0; windowStart < results.length && remaining >= 1024; windowStart += READ_BATCH_CONCURRENCY) {
      const windowItems = results.slice(windowStart, windowStart + READ_BATCH_CONCURRENCY);
      const loadedWindow = await Promise.all(windowItems.map(async (item) => {
        if (!item.path || item.type === "directory") return { skip: true };
        const cached = prefetchedContent?.get(item.path);
        if (typeof cached === "string") {
          return { ok: true, target: item.path, lines: cached.split(/\r?\n/) };
        }
        try {
          return { ok: true, ...(await this.#loadFileLines(item.path)) };
        } catch {
          return { ok: false };
        }
      }));

      for (let offset = 0; offset < windowItems.length; offset++) {
        if (remaining < 1024) break;
        const item = windowItems[offset];
        const loaded = loadedWindow[offset];
        if (loaded.skip) continue;
        const matchSnippet = typeof item.preview === "string" ? item.preview : undefined;
        if (!loaded.ok) {
          item.preview = { unavailable: true, ...(matchSnippet ? { matchSnippet } : {}) };
          continue;
        }
        const start = Number.isInteger(item.line)
          ? Math.max(0, item.line - 1 - Math.floor(count / 2)) : 0;
        try {
          const read = formatReadLines(loaded.target, loaded.lines, start, count, Math.min(4096, remaining));
          const context = { offset: read.offset, length: read.length, totalLines: read.totalLines,
            content: read.content, truncated: read.truncated, nextOffset: read.nextOffset };
          if (matchSnippet && read.offset + read.length < item.line) context.matchSnippet = matchSnippet;
          const contextBytes = byteSize(context);
          if (contextBytes > remaining) break;
          item.preview = context;
          remaining -= contextBytes;
        } catch {
          item.preview = { unavailable: true, ...(matchSnippet ? { matchSnippet } : {}) };
        }
      }
    }
  }

  getSearchResults(sessionId, offset = 0, length = 50) {
    this.#pruneSearchSessions();
    const key = String(sessionId);
    const session = this.searches.get(key);
    if (!session) throw new Error("search_not_found");
    session.expiresAt = Date.now() + SEARCH_SESSION_TTL_MS;
    this.searches.delete(key);
    this.searches.set(key, session);

    const start = Math.max(Number(offset) || 0, 0);
    const count = Math.min(Math.max(Number(length) || 50, 1), 100);
    const results = session.results.slice(start, start + count);
    const nextOffset = start + results.length;
    return {
      sessionId: session.id,
      status: session.status,
      totalResults: session.results.length,
      scanned: session.scanned,
      incomplete: session.incomplete,
      stopReason: session.stopReason,
      offset: start,
      results,
      nextOffset: nextOffset < session.results.length ? nextOffset : null,
      error: session.error,
    };
  }
}
