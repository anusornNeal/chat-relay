import type { UsageEvent } from "./usage";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BKK = 7 * HOUR;
const TABLE = "usage_hourly_v3";

type SqlValue = string | number | ArrayBuffer | null;
type SqlCursor<Row extends Record<string, SqlValue> = Record<string, SqlValue>> = {
  toArray(): Row[];
};
type SqlStorage = {
  exec<Row extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursor<Row>;
};
type Storage = DurableObjectStorage & { sql?: SqlStorage };

type LegacyMetric = { calls?: number };
type LegacyGroup = {
  userId: string;
  agentId?: string;
  metric?: LegacyMetric;
};
type LegacyBucket = {
  groups?: Record<string, LegacyGroup>;
  overflow?: boolean;
};

export type UsageFilters = {
  userId?: string | null;
  agentId?: string | null;
};

export type UsageCountRow = {
  userId: string;
  agentId: string;
  calls: number;
};

function hourStart(timestampMs: number) {
  return Math.floor(timestampMs / HOUR) * HOUR;
}

function bkkDayStart(timestampMs: number) {
  return Math.floor((timestampMs + BKK) / DAY) * DAY - BKK;
}

function dayKey(startMs: number) {
  return `agg:v1:day:${new Date(startMs).toISOString()}`;
}

function hourKey(startMs: number) {
  return `agg:v1:hour:${new Date(startMs).toISOString()}`;
}

function rowKey(userId: string, agentId: string) {
  return JSON.stringify([userId, agentId]);
}

function addRow(target: Map<string, UsageCountRow>, userId: string, agentId: string, calls: number) {
  if (!calls) return;
  const key = rowKey(userId, agentId);
  const current = target.get(key) || { userId, agentId, calls: 0 };
  current.calls += calls;
  target.set(key, current);
}

function operationalFailure(event: UsageEvent) {
  if (event.ok !== false) return false;
  const stage = String(event.failureStage || "").toLowerCase();
  const source = String(event.errorSource || "").toLowerCase();
  const code = String(event.errorCode || "").toLowerCase();
  if (["timeout", "relay", "worker"].includes(stage) || ["relay", "worker"].includes(source)) return true;
  return /agent_(timeout|offline|stale|unavailable)/.test(code);
}

function durationBin(durationMs: number) {
  if (durationMs <= 0) return 0;
  return Math.min(400, Math.ceil(Math.log(durationMs) / Math.log(1.1)) + 1);
}

function jsonPathForKey(key: string) {
  return '$."' + key.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export class UsageAggregates {
  private readonly sql: SqlStorage | null;

  constructor(private readonly storage: Storage) {
    this.sql = storage.sql ?? null;
    if (this.sql) {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${TABLE} (
          bucket_key TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          calls INTEGER NOT NULL
        ) WITHOUT ROWID
      `);
      const columns = new Set(
        this.sql.exec<{ name: string }>(`PRAGMA table_info(${TABLE})`).toArray().map((row) => String(row.name)),
      );
      const additions = [
        ["detail_calls", "INTEGER NOT NULL DEFAULT 0"],
        ["errors", "INTEGER NOT NULL DEFAULT 0"],
        ["operational_errors", "INTEGER NOT NULL DEFAULT 0"],
        ["duration_ms", "INTEGER NOT NULL DEFAULT 0"],
        ["request_bytes", "INTEGER NOT NULL DEFAULT 0"],
        ["response_bytes", "INTEGER NOT NULL DEFAULT 0"],
        ["min_duration_ms", "INTEGER NOT NULL DEFAULT 0"],
        ["max_duration_ms", "INTEGER NOT NULL DEFAULT 0"],
        ["histogram_json", "TEXT NOT NULL DEFAULT '{}'"],
        ["tools_json", "TEXT NOT NULL DEFAULT '{}'"],
      ] as const;
      for (const [name, definition] of additions) {
        if (!columns.has(name)) this.sql.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${name} ${definition}`);
      }
    }
  }

  invalidate(_event?: UsageEvent) {
    // SQL is the source of truth; there is no in-memory aggregate cache to invalidate.
  }

  async record(event: UsageEvent) {
    return this.recordBatch([event]);
  }

  async recordBatch(events: UsageEvent[]) {
    if (!events.length) return;

    type Batch = {
      bucketKey: string;
      hourMs: number;
      userId: string;
      agentId: string;
      calls: number;
      detailCalls: number;
      errors: number;
      operationalErrors: number;
      durationMs: number;
      requestBytes: number;
      responseBytes: number;
      minDurationMs: number;
      maxDurationMs: number;
      histogram: Map<string, number>;
      tools: Map<string, number>;
    };

    const batches = new Map<string, Batch>();
    for (const event of events) {
      const timestampMs = Date.parse(event.timestamp);
      if (!Number.isFinite(timestampMs)) continue;
      const hourMs = hourStart(timestampMs);
      const userId = event.userId;
      const agentId = event.agentId || "";
      const bucketKey = `${String(hourMs).padStart(13, "0")}|${encodeURIComponent(userId)}|${encodeURIComponent(agentId)}`;
      let batch = batches.get(bucketKey);
      if (!batch) {
        batch = {
          bucketKey,
          hourMs,
          userId,
          agentId,
          calls: 0,
          detailCalls: 0,
          errors: 0,
          operationalErrors: 0,
          durationMs: 0,
          requestBytes: 0,
          responseBytes: 0,
          minDurationMs: 0,
          maxDurationMs: 0,
          histogram: new Map(),
          tools: new Map(),
        };
        batches.set(bucketKey, batch);
      }

      batch.calls += 1;
      if (!event.tool) continue;

      const duration = Math.min(120_000, Math.max(0, Math.round(Number(event.durationMs) || 0)));
      const binKey = "b" + durationBin(duration);
      const toolKey = String(event.tool).slice(0, 128);
      batch.detailCalls += 1;
      batch.errors += event.ok === false ? 1 : 0;
      batch.operationalErrors += operationalFailure(event) ? 1 : 0;
      batch.durationMs += duration;
      batch.requestBytes += Math.max(0, Math.round(Number(event.requestBytes) || 0));
      batch.responseBytes += Math.max(0, Math.round(Number(event.responseBytes) || 0));
      batch.minDurationMs = batch.detailCalls === 1 ? duration : Math.min(batch.minDurationMs, duration);
      batch.maxDurationMs = Math.max(batch.maxDurationMs, duration);
      batch.histogram.set(binKey, (batch.histogram.get(binKey) || 0) + 1);
      batch.tools.set(toolKey, (batch.tools.get(toolKey) || 0) + 1);
    }

    if (this.sql) {
      for (const batch of batches.values()) {
        if (batch.detailCalls === 0) {
          this.sql.exec(
            `INSERT INTO ${TABLE} (bucket_key, user_id, agent_id, calls)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(bucket_key)
             DO UPDATE SET calls = calls + excluded.calls`,
            batch.bucketKey,
            batch.userId,
            batch.agentId,
            batch.calls,
          );
          continue;
        }

        const histogram = Object.fromEntries(batch.histogram);
        const tools = Object.fromEntries(batch.tools);
        // Keep bind parameters strictly below DO SQLite's 100-param limit:
        // safe identifier keys inline their JSON path literal (1 bind param per key),
        // allowing up to 80 keys in one atomic upsert without hitting the 100-param cap.
        const isSafeJsonKey = (k: string) => /^[a-zA-Z0-9._:-]{1,96}$/.test(k);
        const totalKeys = batch.histogram.size + batch.tools.size;
        const allSafeKeys = totalKeys <= 80
          && [...batch.histogram.keys()].every(isSafeJsonKey)
          && [...batch.tools.keys()].every(isSafeJsonKey);
        if (allSafeKeys) {
          let histogramExpr = "COALESCE(histogram_json, '{}')";
          let toolsExpr = "COALESCE(tools_json, '{}')";
          const updateBindings: SqlValue[] = [];

          for (const [key, count] of batch.histogram) {
            const lit = `'$."${key}"'`;
            histogramExpr = `json_set(${histogramExpr}, ${lit}, COALESCE(json_extract(histogram_json, ${lit}), 0) + ?)`;
            updateBindings.push(count);
          }
          for (const [key, count] of batch.tools) {
            const lit = `'$."${key}"'`;
            toolsExpr = `json_set(${toolsExpr}, ${lit}, COALESCE(json_extract(tools_json, ${lit}), 0) + ?)`;
            updateBindings.push(count);
          }

          this.sql.exec(
            `INSERT INTO ${TABLE} (
               bucket_key, user_id, agent_id, calls, detail_calls, errors, operational_errors,
               duration_ms, request_bytes, response_bytes, min_duration_ms, max_duration_ms,
               histogram_json, tools_json
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(bucket_key)
             DO UPDATE SET
               calls = calls + excluded.calls,
               detail_calls = detail_calls + excluded.detail_calls,
               errors = errors + excluded.errors,
               operational_errors = operational_errors + excluded.operational_errors,
               duration_ms = duration_ms + excluded.duration_ms,
               request_bytes = request_bytes + excluded.request_bytes,
               response_bytes = response_bytes + excluded.response_bytes,
               min_duration_ms = CASE
                 WHEN detail_calls = 0 THEN excluded.min_duration_ms
                 ELSE MIN(min_duration_ms, excluded.min_duration_ms)
               END,
               max_duration_ms = MAX(max_duration_ms, excluded.max_duration_ms),
               histogram_json = ${histogramExpr},
               tools_json = ${toolsExpr}`,
            batch.bucketKey,
            batch.userId,
            batch.agentId,
            batch.calls,
            batch.detailCalls,
            batch.errors,
            batch.operationalErrors,
            batch.durationMs,
            batch.requestBytes,
            batch.responseBytes,
            batch.minDurationMs,
            batch.maxDurationMs,
            JSON.stringify(histogram),
            JSON.stringify(tools),
            ...updateBindings,
          );
          continue;
        }

        const existingRow = this.sql.exec<{ histogram_json: string | null; tools_json: string | null }>(
          `SELECT histogram_json, tools_json FROM ${TABLE} WHERE bucket_key = ? LIMIT 1`,
          batch.bucketKey,
        ).toArray()[0];
        if (existingRow) {
          let mergedHistogram: Record<string, number> = {};
          let mergedTools: Record<string, number> = {};
          try { mergedHistogram = existingRow.histogram_json ? JSON.parse(existingRow.histogram_json) : {}; } catch {}
          try { mergedTools = existingRow.tools_json ? JSON.parse(existingRow.tools_json) : {}; } catch {}
          for (const [key, count] of batch.histogram) {
            mergedHistogram[key] = (Number(mergedHistogram[key]) || 0) + count;
          }
          for (const [key, count] of batch.tools) {
            mergedTools[key] = (Number(mergedTools[key]) || 0) + count;
          }
          this.sql.exec(
            `UPDATE ${TABLE}
             SET calls = calls + ?,
                 detail_calls = detail_calls + ?,
                 errors = errors + ?,
                 operational_errors = operational_errors + ?,
                 duration_ms = duration_ms + ?,
                 request_bytes = request_bytes + ?,
                 response_bytes = response_bytes + ?,
                 min_duration_ms = CASE
                   WHEN detail_calls = 0 THEN ?
                   ELSE MIN(min_duration_ms, ?)
                 END,
                 max_duration_ms = MAX(max_duration_ms, ?),
                 histogram_json = ?,
                 tools_json = ?
             WHERE bucket_key = ?`,
            batch.calls,
            batch.detailCalls,
            batch.errors,
            batch.operationalErrors,
            batch.durationMs,
            batch.requestBytes,
            batch.responseBytes,
            batch.minDurationMs,
            batch.minDurationMs,
            batch.maxDurationMs,
            JSON.stringify(mergedHistogram),
            JSON.stringify(mergedTools),
            batch.bucketKey,
          );
        } else {
          this.sql.exec(
            `INSERT INTO ${TABLE} (
               bucket_key, user_id, agent_id, calls, detail_calls, errors, operational_errors,
               duration_ms, request_bytes, response_bytes, min_duration_ms, max_duration_ms,
               histogram_json, tools_json
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            batch.bucketKey,
            batch.userId,
            batch.agentId,
            batch.calls,
            batch.detailCalls,
            batch.errors,
            batch.operationalErrors,
            batch.durationMs,
            batch.requestBytes,
            batch.responseBytes,
            batch.minDurationMs,
            batch.maxDurationMs,
            JSON.stringify(histogram),
            JSON.stringify(tools),
          );
        }
      }
      return;
    }

    // Test/runtime fallback for non-SQL storage. Production Usage is a SQLite DO.
    for (const batch of batches.values()) {
      const key = `usage:v2:${String(batch.hourMs).padStart(13, "0")}:${encodeURIComponent(batch.userId)}:${encodeURIComponent(batch.agentId)}`;
      const current = Number(await this.storage.get<number>(key) || 0);
      await this.storage.put(key, current + batch.calls);
    }
  }

  private sqlRows(fromMs: number, toMs: number, filters: UsageFilters) {
    if (!this.sql) return { rows: [] as UsageCountRow[], firstHour: null as number | null };

    const startKey = `${String(hourStart(fromMs)).padStart(13, "0")}|`;
    const endKey = `${String(hourStart(toMs) + HOUR).padStart(13, "0")}|`;
    const where = ["bucket_key >= ?", "bucket_key < ?", "agent_id <> '__relay__'"];
    const bindings: SqlValue[] = [startKey, endKey];
    if (filters.userId) {
      where.push("user_id = ?");
      bindings.push(filters.userId);
    }
    if (filters.agentId) {
      where.push("agent_id = ?");
      bindings.push(filters.agentId);
    }

    const rows = this.sql.exec<{
      kind: string;
      user_id: string | null;
      agent_id: string | null;
      calls: number | null;
      first_key: string | null;
    }>(
      `WITH filtered AS (
         SELECT user_id, agent_id, SUM(calls) AS calls
         FROM ${TABLE}
         WHERE ${where.join(" AND ")}
         GROUP BY user_id, agent_id
       )
       SELECT 'data' AS kind, user_id, agent_id, calls, NULL AS first_key FROM filtered
       UNION ALL
       SELECT 'meta' AS kind, NULL AS user_id, NULL AS agent_id, NULL AS calls,
              (SELECT MIN(bucket_key) FROM ${TABLE}) AS first_key`,
      ...bindings,
    ).toArray();

    const data: UsageCountRow[] = [];
    let firstHour: number | null = null;
    for (const row of rows) {
      if (row.kind === "meta") {
        const firstKey = row.first_key;
        firstHour = firstKey ? Number(firstKey.slice(0, 13)) : null;
        continue;
      }
      data.push({
        userId: String(row.user_id || ""),
        agentId: String(row.agent_id || ""),
        calls: Number(row.calls || 0),
      });
    }
    return { rows: data, firstHour };
  }

  private sqlDetails(fromMs: number, toMs: number, filters: UsageFilters, includeFourHourTimeline = false) {
    if (!this.sql) return null;

    const startKey = `${String(hourStart(fromMs)).padStart(13, "0")}|`;
    const endKey = `${String(hourStart(toMs) + HOUR).padStart(13, "0")}|`;
    const where = ["bucket_key >= ?", "bucket_key < ?", "agent_id <> '__relay__'"];
    const bindings: SqlValue[] = [startKey, endKey];
    if (filters.userId) {
      where.push("user_id = ?");
      bindings.push(filters.userId);
    }
    if (filters.agentId) {
      where.push("agent_id = ?");
      bindings.push(filters.agentId);
    }
    const predicate = where.join(" AND ");

    const byDay = toMs - fromMs > 36 * HOUR;
    // Reuse the same detail aggregation scan for a seven-day chronological profile.
    // Group every Bangkok day into six four-hour windows, preserving daily totals.
    const profile4h = includeFourHourTimeline && byDay && toMs - fromMs <= 7 * DAY;
    const bucketSize = byDay ? DAY : HOUR;
    const bucketExpr = profile4h
      ? `(CAST((CAST(substr(bucket_key, 1, 13) AS INTEGER) + ${BKK}) / ${4 * HOUR} AS INTEGER) * ${4 * HOUR} - ${BKK})`
      : byDay
        ? `(CAST((CAST(substr(bucket_key, 1, 13) AS INTEGER) + ${BKK}) / ${DAY} AS INTEGER) * ${DAY} - ${BKK})`
        : "CAST(substr(bucket_key, 1, 13) AS INTEGER)";
    const bucketRows = this.sql.exec<{
      start_ms: number;
      calls: number | null;
      detail_calls: number | null;
      errors: number | null;
      operational_errors: number | null;
      duration_ms: number | null;
      request_bytes: number | null;
      response_bytes: number | null;
      min_duration_ms: number | null;
      max_duration_ms: number | null;
    }>(
      `SELECT
         ${bucketExpr} AS start_ms,
         SUM(calls) AS calls,
         SUM(detail_calls) AS detail_calls,
         SUM(errors) AS errors,
         SUM(operational_errors) AS operational_errors,
         SUM(duration_ms) AS duration_ms,
         SUM(request_bytes) AS request_bytes,
         SUM(response_bytes) AS response_bytes,
         MIN(CASE WHEN detail_calls > 0 THEN min_duration_ms END) AS min_duration_ms,
         MAX(CASE WHEN detail_calls > 0 THEN max_duration_ms END) AS max_duration_ms
       FROM ${TABLE}
       WHERE ${predicate}
       GROUP BY start_ms
       ORDER BY start_ms`,
      ...bindings,
    ).toArray();

    // Bucket aggregates already scan all matching rows. Reduce them instead of
    // performing a second full-range SQL query for the overview metrics.
    let calls = 0;
    let detailedCalls = 0;
    let errors = 0;
    let operationalErrors = 0;
    let durationMs = 0;
    let requestBytes = 0;
    let responseBytes = 0;
    let minDurationMs: number | null = null;
    let maxDurationMs: number | null = null;
    for (const row of bucketRows) {
      calls += Number(row.calls || 0);
      detailedCalls += Number(row.detail_calls || 0);
      errors += Number(row.errors || 0);
      operationalErrors += Number(row.operational_errors || 0);
      durationMs += Number(row.duration_ms || 0);
      requestBytes += Number(row.request_bytes || 0);
      responseBytes += Number(row.response_bytes || 0);
      if (row.min_duration_ms !== null && row.min_duration_ms !== undefined) {
        minDurationMs = minDurationMs === null
          ? Number(row.min_duration_ms)
          : Math.min(minDurationMs, Number(row.min_duration_ms));
      }
      if (row.max_duration_ms !== null && row.max_duration_ms !== undefined) {
        maxDurationMs = maxDurationMs === null
          ? Number(row.max_duration_ms)
          : Math.max(maxDurationMs, Number(row.max_duration_ms));
      }
    }

    const histogram = this.sql.exec<{ bin: string; count: number | null }>(
      `SELECT json_each.key AS bin, SUM(CAST(json_each.value AS INTEGER)) AS count
       FROM ${TABLE}, json_each(histogram_json)
       WHERE ${predicate}
       GROUP BY json_each.key`,
      ...bindings,
    ).toArray();

    let p95DurationMs: number | null = null;
    if (detailedCalls > 0) {
      let rank = Math.ceil(detailedCalls * 0.95);
      const bins = histogram
        .map((row) => ({
          bin: Math.max(0, Number(String(row.bin || "").replace(/^b/, "")) || 0),
          count: Number(row.count || 0),
        }))
        .sort((a, b) => a.bin - b.bin);
      for (const item of bins) {
        rank -= item.count;
        if (rank <= 0) {
          const estimate = item.bin === 0 ? 0 : Math.ceil(1.1 ** (item.bin - 1));
          p95DurationMs = Math.min(maxDurationMs || estimate, estimate);
          break;
        }
      }
    }

    const topTools = this.sql.exec<{ tool: string; calls: number | null }>(
      `SELECT json_each.key AS tool, SUM(CAST(json_each.value AS INTEGER)) AS calls
       FROM ${TABLE}, json_each(tools_json)
       WHERE ${predicate}
       GROUP BY json_each.key
       ORDER BY calls DESC, tool ASC
       LIMIT 10`,
      ...bindings,
    ).toArray().map((row) => ({
      tool: String(row.tool || ""),
      calls: Number(row.calls || 0),
    }));

    const profileDays = new Map<number, { from: string; to: string; calls: number; errors: number; operationalErrors: number }>();
    const fourHourRows = new Map<number, { calls: number; errors: number; operationalErrors: number }>();
    if (profile4h) {
      for (const row of bucketRows) {
        const startMs = Number(row.start_ms);
        const dayStartMs = bkkDayStart(startMs);
        let day = profileDays.get(dayStartMs);
        if (!day) {
          day = {
            from: new Date(dayStartMs).toISOString(),
            to: new Date(dayStartMs + DAY - 1).toISOString(),
            calls: 0, errors: 0, operationalErrors: 0,
          };
          profileDays.set(dayStartMs, day);
        }
        const recorded = {
          calls: Number(row.calls || 0),
          errors: Number(row.errors || 0),
          operationalErrors: Number(row.operational_errors || 0),
        };
        day.calls += recorded.calls;
        day.errors += recorded.errors;
        day.operationalErrors += recorded.operationalErrors;
        fourHourRows.set(startMs, recorded);
      }
    }

    return {
      metric: {
        calls,
        errors,
        operationalErrors,
        durationMs,
        requestBytes,
        responseBytes,
        minDurationMs: detailedCalls ? minDurationMs ?? 0 : null,
        maxDurationMs: detailedCalls ? maxDurationMs ?? 0 : null,
        avgDurationMs: detailedCalls ? durationMs / detailedCalls : null,
        errorRate: detailedCalls ? errors / detailedCalls : null,
        operationalErrorRate: detailedCalls ? operationalErrors / detailedCalls : null,
        p95DurationMs,
        p95Approximate: detailedCalls > 0,
      },
      buckets: profile4h
        ? [...profileDays.values()].sort((a, b) => a.from.localeCompare(b.from))
        : bucketRows.map((row) => {
          const start = Number(row.start_ms);
          return {
            from: new Date(start).toISOString(),
            to: new Date(start + bucketSize - 1).toISOString(),
            calls: Number(row.calls || 0),
            errors: Number(row.errors || 0),
            operationalErrors: Number(row.operational_errors || 0),
          };
        }),
      fourHourTimeline: profile4h ? {
        days: 7,
        intervalHours: 4,
        buckets: Array.from({ length: 42 }, (_, index) => {
          const startMs = bkkDayStart(fromMs) + index * 4 * HOUR;
          const recorded = fourHourRows.get(startMs);
          return {
            from: new Date(startMs).toISOString(),
            to: new Date(startMs + 4 * HOUR - 1).toISOString(),
            calls: recorded?.calls ?? 0,
            errors: recorded?.errors ?? 0,
            operationalErrors: recorded?.operationalErrors ?? 0,
          };
        }),
      } : null,
      topTools,
      detailSampleSize: detailedCalls,
    };
  }

  private async fallbackRows(fromMs: number, toMs: number, filters: UsageFilters) {
    if (this.sql) return [] as UsageCountRow[];
    const records = await this.storage.list<number>({ prefix: "usage:v2:" });
    const rows = new Map<string, UsageCountRow>();
    for (const [key, value] of records) {
      const parts = key.split(":");
      if (parts.length < 5) continue;
      const hourMs = Number(parts[2]);
      if (!Number.isFinite(hourMs) || hourMs < hourStart(fromMs) || hourMs > hourStart(toMs)) continue;
      const userId = decodeURIComponent(parts[3] || "");
      const agentId = decodeURIComponent(parts.slice(4).join(":") || "");
      if (!agentId || agentId === "__relay__") continue;
      if (filters.userId && userId !== filters.userId) continue;
      if (filters.agentId && agentId !== filters.agentId) continue;
      addRow(rows, userId, agentId, Number(value || 0));
    }
    return [...rows.values()];
  }

  private consumeLegacyBucket(
    target: Map<string, UsageCountRow>,
    bucket: LegacyBucket | undefined,
    filters: UsageFilters,
  ) {
    if (!bucket?.groups) return;
    for (const group of Object.values(bucket.groups)) {
      const userId = String(group.userId || "");
      const agentId = String(group.agentId || "");
      if (!userId || !agentId || agentId === "__relay__") continue;
      if (filters.userId && userId !== filters.userId) continue;
      if (filters.agentId && agentId !== filters.agentId) continue;
      addRow(target, userId, agentId, Number(group.metric?.calls || 0));
    }
  }

  private async legacyRows(
    fromMs: number,
    toMs: number,
    filters: UsageFilters,
    firstSqlHour: number | null,
  ) {
    let legacyTo = toMs;
    if (firstSqlHour !== null) {
      const cutoverDay = bkkDayStart(firstSqlHour);
      if (fromMs > cutoverDay + DAY - 1) return [] as UsageCountRow[];
      legacyTo = Math.min(legacyTo, cutoverDay + DAY - 1);
    }
    if (legacyTo < fromMs) return [] as UsageCountRow[];

    const starts: number[] = [];
    for (let cursor = bkkDayStart(fromMs); cursor <= legacyTo; cursor += DAY) starts.push(cursor);
    if (!starts.length) return [] as UsageCountRow[];

    const dayKeys = starts.map(dayKey);
    const buckets = await this.storage.get<LegacyBucket>(dayKeys);
    const result = new Map<string, UsageCountRow>();
    const overflowDays: number[] = [];

    for (let index = 0; index < starts.length; index++) {
      const bucket = buckets.get(dayKeys[index]);
      if (bucket?.overflow) overflowDays.push(starts[index]);
      else this.consumeLegacyBucket(result, bucket, filters);
    }

    // Rare legacy overflow fallback: still one batched read for all affected hours.
    if (overflowDays.length) {
      const hourStarts = overflowDays.flatMap((day) =>
        Array.from({ length: 24 }, (_, index) => day + index * HOUR),
      );
      const hourKeys = hourStarts.map(hourKey);
      const hours = await this.storage.get<LegacyBucket>(hourKeys);
      for (const key of hourKeys) this.consumeLegacyBucket(result, hours.get(key), filters);
    }

    return [...result.values()];
  }

  async window(
    fromMs: number,
    toMs: number,
    filters: UsageFilters = {},
    includeDetails = false,
    includeFourHourTimeline = false,
  ) {
    const sql = this.sqlRows(fromMs, toMs, filters);
    const currentRows = this.sql ? sql.rows : await this.fallbackRows(fromMs, toMs, filters);
    const legacy = await this.legacyRows(fromMs, toMs, filters, this.sql ? sql.firstHour : null);

    const combined = new Map<string, UsageCountRow>();
    for (const row of legacy) addRow(combined, row.userId, row.agentId, row.calls);
    for (const row of currentRows) addRow(combined, row.userId, row.agentId, row.calls);

    const agents = [...combined.values()]
      .sort((a, b) => b.calls - a.calls || a.userId.localeCompare(b.userId) || a.agentId.localeCompare(b.agentId));

    const userMap = new Map<string, number>();
    let calls = 0;
    for (const row of agents) {
      calls += row.calls;
      userMap.set(row.userId, (userMap.get(row.userId) || 0) + row.calls);
    }
    const users = [...userMap.entries()]
      .map(([userId, userCalls]) => ({ userId, calls: userCalls }))
      .sort((a, b) => b.calls - a.calls || a.userId.localeCompare(b.userId));

    const details = includeDetails ? this.sqlDetails(fromMs, toMs, filters, includeFourHourTimeline) : null;
    const detailedSampleSize = Number(details?.detailSampleSize || 0);
    return {
      metric: calls
        ? details
          ? { ...details.metric, calls }
          : { calls }
        : null,
      users,
      agents,
      buckets: details?.buckets ?? [],
      fourHourTimeline: details?.fourHourTimeline ?? null,
      topTools: details?.topTools ?? [],
      detailSampleSize: detailedSampleSize,
      sampleSize: calls,
      bounded: Boolean(includeDetails && calls > 0 && detailedSampleSize < calls),
      coverage: legacy.length ? "legacy+sql" : "sql",
    };
  }
}
