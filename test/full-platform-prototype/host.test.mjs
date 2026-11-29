import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createMockHost, MAX_FRAME_BYTES } from "../../spikes/full-platform/host.mjs";

function request(port, frame) {
  return new Promise((resolve,reject) => {
    const socket = net.createConnection({host:"127.0.0.1",port});
    let text="";
    socket.setTimeout(3000,() => socket.destroy(Error("timeout")));
    socket.on("error",reject);
    socket.on("connect",() => socket.write(frame));
    socket.on("data",chunk => text += chunk.toString("utf8"));
    socket.on("end",() => { try { resolve(JSON.parse(text)); } catch(error){reject(error);} });
  });
}

test("mock host is loopback-only, authenticates snapshots and bounds incoming frames", async t => {
  const token = randomBytes(32).toString("hex");
  const host = createMockHost({token});
  const port = await host.start();
  t.after(() => host.stop());
  assert.equal((await request(port,JSON.stringify({operation:"snapshot",token:"wrong"})+"\n")).error,"unauthorized");
  assert.equal((await request(port,"x".repeat(MAX_FRAME_BYTES+1)+"\n")).error,"frame_too_large");
  assert.equal((await request(port,JSON.stringify({operation:"execute",token})+"\n")).error,"unsupported_operation");
  const view = await request(port,JSON.stringify({operation:"snapshot",token})+"\n");
  assert.equal(view.mode,"prototype");
  assert.equal(view.sessions.length,2);
  assert.ok(!JSON.stringify(view).includes(token));
});

test("host owns disposable job across independent client connections", async t => {
  const token = randomBytes(32).toString("hex");
  const host = createMockHost({token});
  const port = await host.start();
  t.after(() => host.stop());
  host.startJob(700);
  const query = () => request(port,JSON.stringify({operation:"snapshot",token})+"\n");
  const first = await query();
  assert.equal(first.job.state,"running");
  const next = await query();
  assert.equal(next.job.startedAt,first.job.startedAt);
  let result=next;
  for (let i=0;i<40&&result.job.state!=="exited";i++){await wait(50);result=await query();}
  assert.equal(result.job.state,"exited");
  assert.equal(result.job.exitCode,0);
  assert.ok(result.revision>first.revision);
});
