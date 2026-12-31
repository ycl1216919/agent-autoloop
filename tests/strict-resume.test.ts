// Recovering a strict turn must never launch a fallback, adopt another thread, deliver its receipt or repeat work
// after a lock conflict, timeout or uncertain exit. Exercise the persisted worker on Windows as well as Unix.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";
const home = setup("strict");
const { createWorker } = await import("../worker/worker.ts");
const session = "01234567-1234-4567-8901-012345678901";
const other = "01234567-1234-4567-8901-012345678902";
const output = (thread: string) =>
  [
    { type: "thread.started", thread_id: thread },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "处理完了" } },
    { type: "turn.completed" },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
let run = 0;
for (const [name, stdout, code, why] of [
  ["locked", "", 1, undefined],
  ["different", output(other), 0, undefined],
  ["two turns", output(session) + "\n" + output(session), 0, undefined],
  ["unknown exit", output(session), null, undefined],
  ["timeout", "", 143, "timeout"],
  ["ok", output(session), 0, undefined],
] as const)
  test("strict resume after restart: " + name, async () => {
    run++;
    const dir = join(home, "worker", "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    const job = {
      run,
      token: "test",
      session,
      agent: { use: "codex-strict", access: "read", program: join(home, "missing") },
      rule: { name: "strict", cwd: home },
    };
    writeFileSync(
      join(dir, "entry.json"),
      JSON.stringify({ run, token: "test", job, session, resume: session, turn: 1, repairs: 0, why }),
    );
    writeFileSync(join(dir, "stdout-1.log"), stdout);
    writeFileSync(
      join(dir, "stderr-1.log"),
      "thread/resume failed: thread " + session + " already has an active writer (code -32600)",
    );
    if (code !== null) writeFileSync(join(dir, "exit-1"), String(code));
    const results: any[] = [];
    const worker = createWorker({
      name: "local",
      hub: {
        async work() {
          return { job: null, cancel: [] };
        },
        async started() {
          throw Error("unexpected start");
        },
        async result(_id, _token, body) {
          results.push(body);
          return { rejected: [] };
        },
      },
    });
    await worker.tick();
    assert.equal(results.length, 1);
    const [r] = results;
    assert.equal(r.outcome, name === "ok" ? "done" : "cancelled");
    assert.equal(r.session, session);
    if (name === "locked") assert.match(r.error, /占用/);
    if (name === "timeout") assert.match(r.error, /分钟/);
    if (name !== "ok") assert.doesNotMatch(r.summary, /处理完了/);
    await worker.tidy();
  });

test("strict and ordinary launches carry identical permissions; names and switches cannot select another thread", async () => {
  const strict = (await import("../plugins/codex-strict/agent.ts")).default;
  const base = (await import("../plugins/codex/agent.ts")).default;
  for (const access of ["read", "edit", "full"] as const) {
    const turn = {
      program: "codex",
      prompt: "test",
      session,
      resume: session,
      cwd: home,
      folder: home,
      contextFile: "",
      access,
    };
    const args = strict.command(turn);
    assert.deepEqual(args, base.command(turn));
    assert.deepEqual(args.slice(1, 3), ["exec", "resume"]);
    assert.equal(args.at(-2), session);
    assert.throws(() => strict.command({ ...turn, resume: "--last" }), /编号/);
  }
});

test("a withheld busy session never launches even after journal recovery", async () => {
  run++;
  const dir = join(home, "worker", "runs", run + "-1");
  mkdirSync(dir, { recursive: true });
  const job = {
    run,
    token: "test",
    session: null,
    sessionBusy: true,
    context: {},
    agent: { use: "codex-strict", access: "read", program: join(home, "missing") },
    rule: { name: "strict", cwd: home },
  };
  writeFileSync(
    join(dir, "entry.json"),
    JSON.stringify({ run, token: "test", job, prompt: "go", session: other, resume: null, turn: 0, repairs: 0 }),
  );
  const results: any[] = [];
  const worker = createWorker({
    name: "local",
    hub: {
      async work() {
        return { job: null, cancel: [] };
      },
      async started() {
        throw Error("unexpected start");
      },
      async result(_id, _token, body) {
        results.push(body);
        return { rejected: [] };
      },
    },
  });
  await worker.tick();
  assert.equal(results[0]?.outcome, "cancelled");
  assert.match(results[0].error, /占用/);
  assert.equal(results[0].session, undefined);
  await worker.tidy();
});

test("strict resume verifies truncated output only when resuming an existing session", async () => {
  const truncated = [
    JSON.stringify({ type: "thread.started", thread_id: session }),
    JSON.stringify({ type: "turn.started" }),
    "[1024 bytes omitted]",
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "处理完了" } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");
  for (const resuming of [false, true]) {
    run++;
    const dir = join(home, "worker", "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    const job = {
      run,
      token: "test",
      session: resuming ? session : null,
      agent: { use: "codex-strict", access: "read", program: join(home, "missing") },
      rule: { name: "strict", cwd: home },
    };
    writeFileSync(
      join(dir, "entry.json"),
      JSON.stringify({
        run,
        token: "test",
        job,
        session,
        resume: resuming ? session : null,
        turn: 1,
        repairs: 0,
      }),
    );
    writeFileSync(join(dir, "stdout-1.log"), truncated);
    writeFileSync(join(dir, "stderr-1.log"), "");
    writeFileSync(join(dir, "exit-1"), "0");
    const results: any[] = [];
    const worker = createWorker({
      name: "local",
      hub: {
        async work() {
          return { job: null, cancel: [] };
        },
        async started() {
          throw Error("unexpected start");
        },
        async result(_id, _token, body) {
          results.push(body);
          return { rejected: [] };
        },
      },
    });
    await worker.tick();
    assert.equal(results.length, 1);
    const [r] = results;
    if (resuming) {
      assert.equal(r.outcome, "cancelled");
      assert.equal(r.session, session);
      assert.match(r.error, /截断/);
      assert.doesNotMatch(r.summary, /处理完了/);
    } else {
      assert.equal(r.outcome, "done");
      assert.equal(r.session, session);
      assert.equal(r.summary, "处理完了");
    }
    await worker.tidy();
  }
  const strict = (await import("../plugins/codex-strict/agent.ts")).default;
  assert.match(strict.read(truncated, 0, "").error ?? "", /截断/);
  const fresh = strict.read(truncated, 0, "", false, false);
  assert.equal(fresh.error, undefined);
  assert.equal(fresh.session, session);
  assert.equal(fresh.text, "处理完了");
  assert.match(strict.read(truncated, 0, "", false, true).error ?? "", /截断/);
});
