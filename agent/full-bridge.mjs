import { randomUUID } from "node:crypto";
import { createEventBuffer, fullUnavailable, hasFullSessionRequest, toolCorrelation } from "../packages/full-contracts/index.mjs";

export { fullUnavailable, hasFullSessionRequest };

// Optional best-effort IPC projection. Exactly one send is in flight; the ring
// bounds backlog, and a consumer sees an explicit gap after a slow/disconnected
// subscriber. Critical state never relies on this channel.
export function createCoreEventBridge({ enabled = false, send, producerEpoch = randomUUID, now = () => new Date().toISOString(), capacity } = {}) {
  if (!enabled || typeof send !== "function") return null;
  const epoch = producerEpoch();
  const buffer = createEventBuffer({ producerEpoch: epoch, ...(capacity === undefined ? {} : { capacity }) });
  let cursor = { producerEpoch: epoch, sequence: 0 };
  let sending = false;
  let scheduled = false;
  let closed = false;
  function schedule() {
    if (closed || sending || scheduled) return;
    scheduled = true;
    setImmediate(flush);
  }
  function flush() {
    scheduled = false;
    if (closed || sending) return;
    const batch = buffer.readAfter(cursor);
    if (!batch.events.length) return;
    sending = true;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      sending = false;
      if (error) { closed = true; return; }
      cursor = batch.cursor;
      if (buffer.readAfter(cursor).events.length) schedule();
    };
    try { send({ type: "chat-relay-full-events", ...batch }, finish); }
    catch (error) { finish(error); }
  }
  return {
    publish(type, requestId, action, observability, outcome = {}) {
      if (closed) return;
      // A malformed or failing observer never changes the tool result.
      try {
        buffer.append({ type, requestId, action, at: now(), ...toolCorrelation(observability),
          ...(typeof outcome.ok === "boolean" ? { ok: outcome.ok } : {}),
          ...(Number.isFinite(outcome.durationMs) ? { durationMs: outcome.durationMs } : {}) });
        schedule();
      } catch {}
    },
    close() { closed = true; },
  };
}
