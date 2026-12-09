// Cancelling a local run: what the registry remembers about its process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { read } from "../dispatch-store";
import { cancelDispatch, consumeCancelRequest, registerDispatch, type Dispatch } from "../dispatcher";

test("once the agent exits (the run may still be verifying), its PID is forgotten: a cancel can't kill a reused one", async () => {
  const id = `d_test_cancel_${process.pid}`;
  const child = spawn(process.execPath, ["-e", ""]);
  const d: Dispatch = {
    id, auth0_user_id: "owner", repo_url: "https://github.com/o/r", mode: "agentic", dry_run: true,
    started_at: new Date().toISOString(), status: "running", pid: child.pid, log_path: join(process.cwd(), ".dispatches", `${id}.log`),
  };
  try {
    registerDispatch(d, child);
    assert.equal(read(id)?.pid, child.pid, "a live agent's PID is on record");
    await once(child, "close");
    assert.equal(d.pid, undefined);
    assert.equal(read(id)?.pid, undefined, "and gone from the sidecar an HMR reload would read");
    assert.equal(read(id)?.status, "running");
    assert.deepEqual(cancelDispatch(id, "owner"), { ok: false, message: `No running process found for dispatch ${id}` });
  } finally {
    rmSync(join(process.cwd(), ".dispatches", `${id}.json`), { force: true });
  }
});

test("a cancel request lasts until the run's process has closed: read by the spawner then, never kept after", async () => {
  const run = async (n: number, readsIt: boolean) => {
    const id = `d_test_cancel_req_${n}_${process.pid}`;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    const d: Dispatch = {
      id, auth0_user_id: "owner", repo_url: "https://github.com/o/r", mode: "agentic", dry_run: true,
      started_at: new Date().toISOString(), status: "running", pid: child.pid, log_path: join(process.cwd(), ".dispatches", `${id}.log`),
    };
    try {
      registerDispatch(d, child);
      // The spawner's own close handler, registered after registerDispatch (lib/agentic-dispatcher.ts).
      let seen: boolean | undefined;
      if (readsIt) child.on("close", () => { seen = consumeCancelRequest(id); });
      assert.equal(cancelDispatch(id, "owner").ok, true);
      await once(child, "close");
      await new Promise((resolve) => setImmediate(resolve));
      if (readsIt) assert.equal(seen, true, "the spawner learns it was a cancel");
      assert.equal(consumeCancelRequest(id), false, "nothing is left behind");
    } finally {
      child.kill();
      rmSync(join(process.cwd(), ".dispatches", `${id}.json`), { force: true });
    }
  };
  await run(1, true);
  // The spawner doesn't ask when the exit signal already says SIGKILL (Linux, macOS).
  await run(2, false);
});
