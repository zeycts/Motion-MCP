import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ERROR_BYTES, readMotionError, sanitizeMotionError } from "../src/motion-diagnostics.ts";
import { MotionClient, type ServerConfig } from "../src/motion-client.ts";

// Fabricated fixtures only; never read process.env or use real network/data.
const config: ServerConfig = { apiKey: "fixture-private-api-key", authToken: "fixture-private-bearer-012345678901234567890", workspaceId: "fixture-workspace" };
const task = { id: "fixture-task", name: "PRIVATE task name", description: "PRIVATE task description", workspace: { id: config.workspaceId }, status: { name: "Fixture status" } };
const statuses = [{ name: "Fixture status", isDefaultStatus: true, isResolvedStatus: false }];
const unknown = "unknown_error_body";
function parsed(value: unknown) { return JSON.parse(sanitizeMotionError(value)) as unknown; }
async function readDiagnostic(response: Response, signal: AbortSignal) {
  const { evidence: _evidence, ...diagnostic } = JSON.parse(await readMotionError(response, signal)) as Record<string, unknown>;
  return diagnostic.category === unknown ? unknown : JSON.stringify(diagnostic);
}

test("allowlisted JSON validation envelopes expose only codes and schema paths", () => {
  for (const body of [
    { code: "VALIDATION_ERROR", errors: [{ field: "priority", message: "PRIVATE value" }] },
    { error: { code: "VALIDATION_ERROR", issues: [{ path: ["body", "priority"], input: "PRIVATE value" }] } },
    { code: "VALIDATION_ERROR", details: [{ param: "priority", detail: "PRIVATE value" }] },
    { code: "VALIDATION_ERROR", detail: [{ loc: ["body", "priority"], ctx: { value: "PRIVATE value" } }] },
    { code: "VALIDATION_ERROR", errors: { priority: ["PRIVATE value"] } },
  ]) {
    assert.deepEqual(parsed(body), { category: "validation_error", codes: ["VALIDATION_ERROR"], fields: ["priority"] });
  }
  assert.deepEqual(parsed({ errors: [{ instancePath: "/autoScheduled/deadlineType", code: "invalid_enum_value", message: "PRIVATE" }] }),
    { category: "validation_error", codes: ["invalid_enum_value"], fields: ["autoScheduled.deadlineType"] });
  assert.deepEqual(parsed({ error: { type: "invalid_request_error", param: "dueDate" } }),
    { category: "upstream_error", codes: ["invalid_request_error"], fields: ["dueDate"] });
  assert.deepEqual(parsed({ issues: [{ property: "description", type: "invalid_type" }] }),
    { category: "validation_error", codes: ["invalid_type"], fields: ["description"] });
});

test("regex-valid IDs/secrets, arbitrary messages, echoed values and malicious paths cannot escape", () => {
  const body = {
    code: "PrivateSecretLookingLikeAnIdentifier", type: "taskFixture123", message: config.apiKey,
    detail: config.authToken, name: task.name, description: task.description,
    error: { message: task.description, request: { Authorization: config.authToken } },
    errors: [
      { field: config.workspaceId, param: task.id, path: ["body", "PrivateSecret123"], value: config.apiKey },
      { path: ["priority", "PrivateSecret123"], code: config.apiKey },
      { path: "/tasks/fixture-task/priority", type: config.authToken },
      { field: "Authorization", message: "PRIVATE" },
      { path: "description\nPRIVATE", code: "invalid_type\nPRIVATE" },
      { path: ["labels", 12345678] },
    ],
  };
  assert.equal(sanitizeMotionError(body), unknown);
  assert.equal(sanitizeMotionError({ errors: [{ field: "priority", code: "required", value: task.name, message: config.apiKey }] }),
    '{"category":"validation_error","codes":["required"],"fields":["priority"]}');
  for (const value of [null, [], "PRIVATE", 123, { message: "Validation failed: PRIVATE" }, { arbitrary: { code: "VALIDATION_ERROR" } }]) {
    assert.equal(sanitizeMotionError(value), unknown);
  }
});

test("oversized identifiers and excessive issue arrays are bounded and deterministically deduplicated", () => {
  assert.equal(sanitizeMotionError({ code: "a".repeat(10000), errors: [{ field: "name".repeat(10000), path: Array(1000).fill("priority") }] }), unknown);
  const result = sanitizeMotionError({ errors: Array.from({ length: 1000 }, () => ({ path: "priority", code: "required", message: "PRIVATE" })) });
  assert.equal(result, '{"category":"validation_error","codes":["required"],"fields":["priority"]}');
  assert.ok(result.length < 1024);
  assert.equal(sanitizeMotionError({ issues: [...Array(8).fill(null), { field: "priority" }] }), unknown);
});

test("error response body is consumed once; malformed/plain/oversized/empty bodies return unknown", async (t) => {
  const signal = new AbortController().signal;
  const response = Response.json({ errors: [{ field: "dueDate", code: "required" }] }, { status: 400 });
  const json = t.mock.method(response, "json", () => { throw new Error("must not reread via json"); });
  const text = t.mock.method(response, "text", () => { throw new Error("must not reread via text"); });
  const reader = t.mock.method(response.body!, "getReader");
  assert.deepEqual(JSON.parse(await readDiagnostic(response, signal)), { category: "validation_error", codes: ["required"], fields: ["dueDate"] });
  assert.equal(response.bodyUsed, true);
  assert.equal(reader.mock.callCount(), 1);
  assert.equal(json.mock.callCount(), 0);
  assert.equal(text.mock.callCount(), 0);
  for (const body of ["PRIVATE", "{broken PRIVATE", "", JSON.stringify({ message: "PRIVATE", code: "a".repeat(MAX_ERROR_BYTES) })]) {
    assert.equal(await readDiagnostic(new Response(body, { status: 400 }), signal), unknown);
  }
  assert.equal(await readDiagnostic(new Response(null, { status: 500 }), signal), unknown);
  const alreadyUsed = new Response("PRIVATE", { status: 400 });
  await alreadyUsed.text();
  assert.equal(await readDiagnostic(alreadyUsed, signal), unknown);
  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await readDiagnostic(Response.json({ code: "VALIDATION_ERROR" }, { status: 400 }), preAborted.signal), unknown);
  let cancelled = false;
  const oversized = new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(MAX_ERROR_BYTES + 1)); },
    cancel() { cancelled = true; },
  }), { status: 400 });
  assert.equal(await readDiagnostic(oversized, signal), unknown);
  assert.equal(cancelled, true);
});

test("aborted, stalled and failing error streams yield only unknown with bounded cancellation", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stalled = new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { status: 400 });
  const pending = readDiagnostic(stalled, controller.signal);
  controller.abort();
  assert.equal(await pending, unknown);
  assert.equal(cancelled, true);
  const failed = new Response(new ReadableStream({ start(c) { c.error(new Error("PRIVATE echoed secret")); } }), { status: 500 });
  assert.equal(await readDiagnostic(failed, new AbortController().signal), unknown);
});

test("PATCH validation diagnostics retain HTTP status, ambiguity and one attempt without payload echoes", async () => {
  const calls: Array<{ method: string | undefined; body: unknown }> = [];
  const response = Response.json({ error: { code: "VALIDATION_ERROR", details: [{ field: "dueDate", code: "required", message: config.apiKey, value: task.description }] } }, { status: 400 });
  const replies = [Response.json(task), Response.json(statuses), Response.json(task), response];
  const client = new MotionClient(config, async (_url, init) => {
    calls.push({ method: init?.method, body: init?.body ? JSON.parse(init.body as string) : undefined });
    return replies.shift()!;
  });
  await assert.rejects(client.update({ taskId: task.id, changes: { description: "PRIVATE update", priority: "HIGH" }, confirm: true }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 400/);
    assert.match(error.message, /dueDate/);
    assert.match(error.message, /VALIDATION_ERROR/);
    assert.match(error.message, /ambiguous.*do not retry automatically/i);
    assert.doesNotMatch(error.message, /PRIVATE|fixture-|Authorization/);
    return true;
  });
  assert.equal(response.bodyUsed, true);
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "GET", "PATCH"]);
  assert.deepEqual(calls[3]!.body, { name: task.name, status: task.status.name, description: "PRIVATE update", priority: "HIGH" }); // No workspace move or scheduling fields.
});

test("429 and timeout reading a PATCH error preserve no-retry ambiguity and known HTTP status", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [400, 429, 500]) {
    let count = 0;
    const replies = [Response.json(task), Response.json(statuses), Response.json(task), new Response(new ReadableStream({ start() {} }), { status })];
    const client = new MotionClient(config, async () => { count++; return replies.shift()!; });
    const checked = assert.rejects(client.update({ taskId: task.id, changes: { priority: "HIGH" }, confirm: true }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`HTTP ${status}`));
      assert.match(error.message, /unknown_error_body/);
      assert.match(error.message, /ambiguous/);
      return true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(15_001);
    await checked;
    assert.equal(count, 4);
  }
});

test("GET projection cannot establish scheduling state and never infers it from omitted fields", async () => {
  for (const scheduling of [{ autoScheduled: null }, { autoScheduled: { startDate: "2025-01-01" }, dueDate: "2025-01-02T00:00:00Z" }, {}]) {
    const client = new MotionClient(config, async () => Response.json({ ...task, ...scheduling, schedulingIssue: false, scheduledStart: null, scheduledEnd: null }));
    const result = await client.get(task.id);
    assert.equal(Object.hasOwn(result, "autoScheduled"), false);
    assert.equal(Object.hasOwn(result, "dueDate"), Object.hasOwn(scheduling, "dueDate"));
    assert.equal(result.schedulingIssue, false); // Evidence only; not a disabled-scheduling flag.
    assert.equal(Object.hasOwn(result, "scheduledStart"), false);
    assert.equal(Object.hasOwn(result, "scheduledEnd"), false);
  }
});
