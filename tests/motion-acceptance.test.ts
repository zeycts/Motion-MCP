import assert from "node:assert/strict";
import { test } from "node:test";
import { readMotionError, sanitizeMotionError, MAX_ERROR_BYTES } from "../src/motion-diagnostics.ts";
import { MotionClient, MotionWriteUnverified, type ServerConfig } from "../src/motion-client.ts";

// Synthetic data only. No environment access or real fetch implementation.
const config: ServerConfig = { apiKey: "fixture-api-key", authToken: "fixture-token-012345678901234567890123456789", workspaceId: "fixture-workspace" };
const task = { id: "fixture-task", name: "PRIVATE name", description: "PRIVATE description", workspace: { id: config.workspaceId }, status: { name: "Open" } };
const statuses = [{ name: "Open", isDefaultStatus: true, isResolvedStatus: false }, { name: "Resolved", isDefaultStatus: false, isResolvedStatus: true }];
function client(replies: Response[]) {
  const calls: Array<{ method: string | undefined; path: string; body: unknown }> = [];
  return { calls, motion: new MotionClient(config, async (input, init) => {
    calls.push({ method: init?.method, path: new URL(String(input)).pathname, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const response = replies.shift(); assert.ok(response, "unexpected request/retry"); return response;
  }) };
}
const diagnose = async (r: Response) => JSON.parse(await readMotionError(r, new AbortController().signal)) as { category: string; evidence: Record<string, unknown>; codes?: string[]; fields?: string[] };

test("unknown JSON keeps only fixed root keys/types/media categories and byte buckets", async () => {
  const r = await diagnose(Response.json({ message: ["PRIVATE message"], error: "PRIVATE", statusCode: 400, PrivateSecretKey123: config.apiKey }));
  assert.equal(r.category, "unknown_error_body");
  assert.deepEqual(r.evidence, { contentType: "json", sizeBucket: "1-256", readState: "complete", jsonRootType: "object", rootFields: ["error", "message", "statusCode"] });
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE|PrivateSecret|fixture|400/);
  for (const [value, type] of [[null, "null"], [[], "array"], ["PRIVATE", "string"], [123456789, "number"], [false, "boolean"]] as const) {
    const result = await diagnose(Response.json(value));
    assert.equal(result.category, "unknown_error_body"); assert.equal(result.evidence.jsonRootType, type);
    assert.equal(Object.hasOwn(result.evidence, "rootFields"), false);
  }
});

test("safe metadata distinguishes unreadable formats without header/body echoes", async () => {
  for (const [header, category] of [["application/json; secret=PRIVATE", "json"], ["application/problem+json", "problem_json"], ["text/html", "html"], ["text/plain", "text"], ["__proto__", "other"], ["PRIVATE".repeat(100), "other"]]) {
    const result = await diagnose(new Response("PRIVATE", { headers: { "Content-Type": header!, "Content-Length": "123456789" } }));
    assert.equal(result.evidence.contentType, category);
    assert.equal(result.evidence.readState, "invalid_json");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|123456789|__proto__/);
  }
  assert.equal((await diagnose(new Response(null))).evidence.contentType, "missing");
  assert.equal((await diagnose(new Response(null))).evidence.readState, "empty");
  for (const [bytes, bucket] of [[256, "1-256"], [257, "257-1024"], [1025, "1025-4096"], [4097, "4097-16384"], [MAX_ERROR_BYTES + 1, "over_limit"]] as const) {
    const result = await diagnose(new Response("x".repeat(bytes)));
    assert.equal(result.evidence.sizeBucket, bucket);
    assert.equal(result.evidence.readState, bytes > MAX_ERROR_BYTES ? "over_limit" : "invalid_json");
    assert.ok(JSON.stringify(result).length < 2048);
  }
});

test("only the exact independently reported workspaceId phrase is classified, never nearby prose", () => {
  for (const message of ["property workspaceId should not exist", ["property workspaceId should not exist"]]) {
    assert.deepEqual(JSON.parse(sanitizeMotionError({ message })), { category: "validation_error", codes: ["forbidden_property"], fields: ["workspaceId"] });
  }
  for (const message of ["property workspaceId should not exist PRIVATE", "PRIVATE property workspaceId should not exist", "property priority should not exist", "Property workspaceId should not exist"]) {
    assert.equal(sanitizeMotionError({ message }), "unknown_error_body");
  }
});

test("observed POST 201 is accepted only with valid identity/workspace/status response; no retries", async () => {
  const c = client([Response.json(statuses), Response.json(task, { status: 201 }), Response.json(task)]);
  assert.equal((await c.motion.create({ name: task.name, statusName: "Open", confirm: true })).id, task.id);
  assert.deepEqual(c.calls[1]!.body, { name: task.name, workspaceId: config.workspaceId, status: "Open", autoScheduled: null });
  assert.deepEqual(c.calls.map(({ method, path }) => [method, path]), [["GET", "/v1/statuses"], ["POST", "/v1/tasks"], ["GET", "/v1/tasks/fixture-task"]]);
  for (const body of [{}, { ...task, workspace: { id: "foreign" } }, { ...task, status: { name: "Unexpected" } }]) {
    const bad = client([Response.json(statuses), Response.json(body, { status: 201 })]);
    await assert.rejects(bad.motion.create({ name: task.name, statusName: "Open", confirm: true }), /ambiguous/);
    assert.equal(bad.calls.length, 2);
  }
  const read = client([Response.json(task, { status: 201 })]);
  await assert.rejects(read.motion.get(task.id), /HTTP 201/);
});

test("update/complete exact PATCH bodies omit workspaceId and preserve pre/post membership guards", async () => {
  for (const complete of [false, true]) {
    const expectedStatus = complete ? "Resolved" : "Open";
    const acknowledgement = { ...task, status: { name: expectedStatus } };
    const verified = complete ? acknowledgement : { ...acknowledgement, description: "PRIVATE updated", priority: "HIGH" };
    const c = client([Response.json(task), Response.json(statuses), Response.json(task), Response.json(acknowledgement), Response.json(verified)]);
    if (complete) await c.motion.complete({ taskId: task.id, statusName: "Resolved", confirm: true });
    else await c.motion.update({ taskId: task.id, changes: { description: "PRIVATE updated", priority: "HIGH" }, confirm: true });
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH", "GET"]);
    assert.equal(c.calls[3]!.path, "/v1/tasks/fixture-task");
    assert.equal(c.calls[4]!.path, "/v1/tasks/fixture-task");
    assert.deepEqual(c.calls[3]!.body, complete ? { name: task.name, status: "Resolved" } : { name: task.name, status: "Open", description: "PRIVATE updated", priority: "HIGH" });
    const pre = client([Response.json({ ...task, workspace: { id: "foreign" } })]);
    await assert.rejects(pre.motion.update({ taskId: task.id, changes: { priority: "HIGH" }, confirm: true }));
    assert.equal(pre.calls.length, 1);
    const post = client([Response.json(task), Response.json(statuses), Response.json(task), Response.json({ ...task, workspace: { id: "foreign" }, status: { name: expectedStatus } })]);
    if (complete) await assert.rejects(post.motion.complete({ taskId: task.id, statusName: "Resolved", confirm: true }), /ambiguous/);
    else await assert.rejects(post.motion.update({ taskId: task.id, changes: { priority: "HIGH" }, confirm: true }), /ambiguous/);
    assert.equal(post.calls.length, 4);
  }
});

test("create read-back fails closed for mismatched, missing or normalized requested fields", async () => {
  const input = { name: "New task", description: "", priority: "HIGH", statusName: "Open", confirm: true } as const;
  const verified = { ...task, name: input.name, description: input.description, priority: input.priority };
  for (const observed of [
    { ...verified, name: "New task " }, { ...verified, description: "unexpected" }, { ...verified, description: null },
    { ...verified, description: undefined }, { ...verified, priority: "LOW" }, { ...verified, priority: undefined },
    { ...verified, status: { name: "Resolved" } }, { ...verified, workspace: { id: "foreign" } }, { ...verified, id: "different-id" },
  ]) {
    const c = client([Response.json(statuses), Response.json(verified, { status: 201 }), Response.json(observed)]);
    await assert.rejects(c.motion.create(input), (error: unknown) =>
      error instanceof MotionWriteUnverified && error.taskId === task.id && error.message.includes("ambiguous"));
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "POST", "GET"]);
  }
});

function descriptionWrite(operation: "create" | "update", requested: string, description: string | undefined) {
  const readBack = { ...task, description };
  if (operation === "create") {
    const c = client([Response.json(statuses), Response.json(task, { status: 201 }), Response.json(readBack)]);
    return { calls: c.calls, methods: ["GET", "POST", "GET"],
      write: () => c.motion.create({ name: task.name, description: requested, statusName: "Open", confirm: true }) };
  }
  const c = client([Response.json(task), Response.json(statuses), Response.json(task), Response.json(task), Response.json(readBack)]);
  return { calls: c.calls, methods: ["GET", "GET", "GET", "PATCH", "GET"],
    write: () => c.motion.update({ taskId: task.id, changes: { description: requested }, confirm: true }) };
}

test("create and update accept one plain-text HTML paragraph and supported entity spellings", async () => {
  const liveDescription = "Disposable Motion-MCP live API acceptance test. Safe to delete after verification.";
  for (const operation of ["create", "update"] as const) {
    for (const [requested, returned] of [
      [liveDescription, "<p>" + liveDescription + "</p>"],
      ["Hello Motion", "<p>Hello Motion</p>"],
      ["Research & Development", "<p>Research &amp; Development</p>"],
      ["Research & Development", "<p>Research &#38; Development</p>"],
      ["Research & Development", "<p>Research &#x26; Development</p>\n"],
      ['It\'s called "Motion"', "<p>It&#x27;s called &quot;Motion&quot;</p>"],
    ] as const) {
      const { write, calls, methods } = descriptionWrite(operation, requested, returned);
      assert.equal((await write()).description, returned);
      assert.deepEqual(calls.map((call) => call.method), methods);
      assert.equal((calls.find((call) => call.method === "POST" || call.method === "PATCH")?.body as { description?: string }).description, requested);
    }
  }
});

test("create and update verify paragraph text with versions, decimals, and ordinary abbreviations", async () => {
  for (const operation of ["create", "update"] as const) {
    for (const requested of [
      "Motion MCP live acceptance test. Phase 2B.1.",
      "Phase 2B.1",
      "v1.2.3",
      "1.2",
      "Release 3.10.2",
      "Try e.g. this example.",
      "Moved to the U.S.A.",
      "Use (v1.2.3), then retry.",
      "Upgrade to (v1.2.3.4).",
    ]) {
      const returned = "<p>" + requested + "</p>";
      const { write, calls, methods } = descriptionWrite(operation, requested, returned);
      assert.equal((await write()).description, returned);
      assert.deepEqual(calls.map((call) => call.method), methods);
    }
  }
});

test("create and update reconcile description mismatches once without accepting markup or guessing normalization", async () => {
  for (const operation of ["create", "update"] as const) {
    for (const [requested, returned] of [
      ["Hello Motion", "<p>Different description</p>"],
      ["Hello Motion", "<p></p>"],
      ["Hello Motion", undefined],
      ["Hello Motion", "<p>Hello Motion and more</p>"],
      ["Hello Motion", "<p>Hello Motion</p><p>Extra</p>"],
      ["Hello Motion", "<p>Hello Motion"],
      ["Hello Motion", "<p class=\"test\">Hello Motion</p>"],
      ["Hello Motion", "<p><strong>Hello</strong> Motion</p>"],
      ["Hello Motion", "<p>Hello Motion<script>syntheticScriptMarker()</script></p>"],
      ["Hello Motion", "<p>Hello Motion</p><!-- extra -->"],
      ["Hello Motion", "<p>Hello  Motion</p>"],
      ["Hello Motion", "<p>Hello Motion</p>\n\n"],
      ["Hello Motion ", "<p>Hello Motion</p>"],
      ["Hello\nMotion", "<p>Hello Motion</p>"],
      ["Research & Development", "<p>Research &amp;amp; Development</p>"],
      ["Research & Development", "<p>Research &amp Development</p>"],
      ["**Hello** Motion", "<p><strong>Hello</strong> Motion</p>"],
      ["**Hello** Motion", "<p>**Hello** Motion</p>"],
      ["1. Hello Motion", "<p>1. Hello Motion</p>"],
      ["example.com", "<p>example.com</p>"],
      ["example.com.", "<p>example.com.</p>"],
      ["Read (docs.example.co.uk), please.", "<p>Read (docs.example.co.uk), please.</p>"],
      ["Visit https://example.com", "<p>Visit https://example.com</p>"],
      ["Visit www.example.com", "<p>Visit www.example.com</p>"],
      ["Email user@example.com", "<p>Email user@example.com</p>"],
      ["Use 192.168.1.1.", "<p>Use 192.168.1.1.</p>"],
      ["Use A.B.C.", "<p>Use A.B.C.</p>"],
      ["Use v1.2.example", "<p>Use v1.2.example</p>"],
      ["Release v1.2.3", "<p>Release v1.2.4</p>"],
    ] as const) {
      const { write, calls, methods } = descriptionWrite(operation, requested, returned);
      await assert.rejects(write(), (error: unknown) => {
        assert.ok(error instanceof MotionWriteUnverified);
        assert.equal(error.taskId, task.id);
        assert.match(error.message, /requested description.*ambiguous.*do not retry automatically/i);
        assert.doesNotMatch(error.message, /syntheticScriptMarker|<p>/);
        return true;
      }, operation + " must reject " + JSON.stringify([requested, returned]));
      assert.deepEqual(calls.map((call) => call.method), methods);
    }
  }
});

test("omitting a description creates no comparison on create and preserves exact read-back on update", async () => {
  const html = { ...task, description: "<p>Hello Motion</p>" };
  const c = client([Response.json(statuses), Response.json(task, { status: 201 }), Response.json(html)]);
  assert.equal((await c.motion.create({ name: task.name, statusName: "Open", confirm: true })).description, html.description);
  assert.deepEqual(c.calls.map((call) => call.method), ["GET", "POST", "GET"]);

  const before = { ...task, description: "Hello Motion" };
  const priority = { ...before, priority: "HIGH" };
  const u = client([Response.json(before), Response.json(statuses), Response.json(before), Response.json(priority),
    Response.json({ ...priority, description: html.description })]);
  await assert.rejects(u.motion.update({ taskId: task.id, changes: { priority: "HIGH" }, confirm: true }), MotionWriteUnverified);
  assert.deepEqual(u.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH", "GET"]);
});

test("create never reconciles with an invalid or foreign acknowledgement ID", async () => {
  for (const acknowledgement of [
    { ...task, id: "../foreign" }, { ...task, id: "" }, { ...task, id: "x".repeat(257) }, { ...task, id: "\ud800" },
    { ...task, workspace: { id: "foreign" } },
  ]) {
    const c = client([Response.json(statuses), Response.json(acknowledgement, { status: 201 })]);
    await assert.rejects(c.motion.create({ name: task.name, statusName: "Open", confirm: true }), (error: unknown) =>
      error instanceof MotionWriteUnverified && error.taskId === undefined);
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "POST"]);
  }
});

test("update verifies all requested fields and observed unchanged state via read-back", async () => {
  const before = { ...task, priority: "LOW", dueDate: "2025-01-02T00:00:00Z" };
  const changes = { name: "New name", description: "New details", priority: "HIGH" } as const;
  const verified = { ...before, ...changes };
  for (const observed of [
    Response.json({ ...verified, name: before.name }), Response.json({ ...verified, description: before.description }),
    Response.json({ ...verified, priority: before.priority }), Response.json({ ...verified, status: { name: "Resolved" } }),
    Response.json({ ...verified, dueDate: null }), Response.json({ ...verified, workspace: { id: "foreign" } }),
    new Response(null, { status: 404 }),
  ]) {
    const c = client([Response.json(before), Response.json(statuses), Response.json(before), Response.json(verified), observed]);
    await assert.rejects(c.motion.update({ taskId: task.id, changes, confirm: true }), (error: unknown) =>
      error instanceof MotionWriteUnverified && error.taskId === task.id && error.message.includes("ambiguous"));
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH", "GET"]);
  }

  const renamed = { ...before, name: changes.name };
  for (const [observed, shouldVerify] of [[renamed, true], [{ ...renamed, description: "Unexpected" }, false], [{ ...renamed, priority: "ASAP" }, false]] as const) {
    const c = client([Response.json(before), Response.json(statuses), Response.json(before), Response.json(renamed), Response.json(observed)]);
    const result = c.motion.update({ taskId: task.id, changes: { name: changes.name }, confirm: true });
    if (shouldVerify) assert.equal((await result).name, changes.name);
    else await assert.rejects(result, MotionWriteUnverified);
    assert.deepEqual(c.calls[3]?.body, { name: changes.name, status: "Open" });
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH", "GET"]);
  }
});

test("update and completion stop before PATCH when the fresh task read detects a move or edit", async () => {
  const before = { ...task, updatedTime: "2025-01-01T00:00:00Z" };
  for (const changed of [
    { ...before, workspace: { id: "foreign" } }, { ...before, description: "External edit" },
    { ...before, description: "<p>" + before.description + "</p>" },
    { ...before, updatedTime: "2025-01-02T00:00:00Z" },
  ]) {
    for (const complete of [false, true]) {
      const c = client([Response.json(before), Response.json(statuses), Response.json(changed)]);
      const result = complete ? c.motion.complete({ taskId: task.id, statusName: "Resolved", confirm: true })
        : c.motion.update({ taskId: task.id, changes: { priority: "HIGH" }, confirm: true });
      await assert.rejects(result, (error: unknown) => error instanceof Error && !(error instanceof MotionWriteUnverified));
      assert.deepEqual(c.calls.map((call) => call.method), ["GET", "GET", "GET"]);
    }
  }
});

test("completion checks independently observed status, workspace and identity without repeating PATCH", async () => {
  const resolved = { ...task, status: { name: "Resolved" } };
  for (const observed of [
    Response.json(task), Response.json({ ...resolved, workspace: { id: "foreign" } }),
    Response.json({ ...resolved, description: "<p>" + task.description + "</p>" }),
    Response.json({ ...resolved, id: "different-id" }), new Response(null, { status: 503 }),
  ]) {
    const c = client([Response.json(task), Response.json(statuses), Response.json(task), Response.json(resolved), observed]);
    await assert.rejects(c.motion.complete({ taskId: task.id, statusName: "Resolved", confirm: true }), (error: unknown) =>
      error instanceof MotionWriteUnverified && error.taskId === task.id && error.message.includes("ambiguous"));
    assert.deepEqual(c.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH", "GET"]);
  }
  const failed = client([Response.json(task), Response.json(statuses), Response.json(task), new Response(null, { status: 500 })]);
  await assert.rejects(failed.motion.complete({ taskId: task.id, statusName: "Resolved", confirm: true }), MotionWriteUnverified);
  assert.deepEqual(failed.calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH"]);
});

test("GET exposes validated priority and scheduling evidence, never an inferred toggle", async () => {
  const evidence = { priority: "HIGH", schedulingIssue: false, dueDate: "2025-01-01T00:00:00Z", scheduledStart: "2025-01-01T12:00:00+01:00", scheduledEnd: "2025-01-01T13:00:00Z" };
  const c = client([Response.json({ ...task, ...evidence, autoScheduled: null, ignored: "PRIVATE" })]);
  assert.deepEqual(await c.motion.get(task.id), { id: task.id, name: task.name, description: task.description, statusName: "Open", ...evidence });
  const absent = client([Response.json({ ...task, scheduledStart: null, scheduledEnd: null })]);
  const result = await absent.motion.get(task.id);
  for (const key of ["priority", "schedulingIssue", "scheduledStart", "scheduledEnd", "autoScheduled"]) assert.equal(Object.hasOwn(result, key), false);
  for (const bad of [{ priority: "PRIVATE" }, { schedulingIssue: "PRIVATE" }, { dueDate: "PRIVATE" }]) {
    const invalid = client([Response.json({ ...task, ...bad })]);
    await assert.rejects(invalid.motion.get(task.id));
  }
});
