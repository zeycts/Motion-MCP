import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { request as nodeRequest } from "node:http";
import { Client, StreamableHTTPClientTransport, SdkHttpError } from "@modelcontextprotocol/client";
import { createEndpoint, createLocalServer, MAX_REQUEST_BYTES } from "../src/http-server.ts";
import { MotionClient, loadServerConfig, MAX_RESPONSE_BYTES, type ServerConfig } from "../src/motion-client.ts";
import type { Fetch } from "../src/preflight.ts";

// All values are fabricated. No process.env, project .env, or real Motion network.
const config: ServerConfig = { apiKey: "fixture-api-key-only", workspaceId: "fixture-workspace", authToken: "fixture-mcp-token-012345678901234567890123456789" };
const statuses = [
  { name: "Open custom", isDefaultStatus: true, isResolvedStatus: false },
  { name: "Resolved custom", isDefaultStatus: false, isResolvedStatus: true },
];
const task = (id = "fixture-task", workspaceId = config.workspaceId) => ({ id, workspace: { id: workspaceId }, name: "PRIVATE fixture task", description: "PRIVATE description", status: { name: "Open custom" }, ignoredEmail: "PRIVATE@invalid.example" });
const workspace = () => ({ id: config.workspaceId, name: "Fixture API workspace", teamId: null, type: "opaque", labels: [] });
type Reply = unknown | Response | Error | ((url: URL, init: RequestInit | undefined) => Promise<Response>);
function mock(replies: Reply[]) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const fetcher: Fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    assert.equal(url.origin, "https://api.usemotion.com");
    assert.equal(new Headers(init?.headers).get("X-API-Key"), config.apiKey);
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    assert.ok(["GET", "POST", "PATCH"].includes(init.method!));
    const next = replies.shift();
    assert.notEqual(next, undefined, "unexpected mock request");
    if (typeof next === "function") return next(url, init);
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  };
  return { fetcher, calls };
}
async function harness(t: TestContext, replies: Reply[]) {
  const m = mock(replies);
  const endpoint = createEndpoint(config, m.fetcher);
  const http: typeof globalThis.fetch = async (input, init) => {
    const initial = new Request(input, init);
    const headers = new Headers(initial.headers);
    headers.set("host", new URL(initial.url).host);
    headers.set("authorization", `Bearer ${config.authToken}`);
    const response = await endpoint.fetch(new Request(initial, { headers }));
    assert.equal(response.headers.has("access-control-allow-origin"), false);
    return response;
  };
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3000/mcp"), { fetch: http });
  const client = new Client({ name: "offline-tests", version: "1" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(transport);
  t.after(async () => { await client.close(); await endpoint.close(); });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const json = JSON.stringify(result);
    assert.doesNotMatch(json, new RegExp(`${config.apiKey}|${config.authToken}|PRIVATE@invalid`));
    return { error: result.isError === true, text: json, structured: result.structuredContent, value: (result.structuredContent as { result: unknown } | undefined)?.result };
  }
  return { ...m, client, call, endpoint };
}
const writes = (calls: ReturnType<typeof mock>["calls"]) => calls.filter((call) => call.init?.method !== "GET");

test("server config fails closed without secrets and ignores smoke-only name fallback", () => {
  for (const env of [{}, { MOTION_API_KEY: config.apiKey }, { MOTION_API_KEY: config.apiKey, MOTION_WORKSPACE_NAME: "Fixture name", MOTION_MCP_AUTH_TOKEN: config.authToken },
    { MOTION_API_KEY: config.apiKey, MOTION_WORKSPACE_ID: config.workspaceId, MOTION_MCP_AUTH_TOKEN: config.apiKey },
    { MOTION_API_KEY: "bad\nkey", MOTION_WORKSPACE_ID: config.workspaceId, MOTION_MCP_AUTH_TOKEN: config.authToken }]) {
    assert.throws(() => loadServerConfig(env), (e: unknown) => e instanceof Error && !e.message.includes(config.apiKey));
  }
  assert.deepEqual(loadServerConfig({ MOTION_API_KEY: config.apiKey, MOTION_WORKSPACE_ID: config.workspaceId, MOTION_MCP_AUTH_TOKEN: config.authToken }), config);
});

test("HTTP rejects auth, hostile Host/Origin, path/method/size; no CORS and no Motion traffic", async (t) => {
  const m = mock([]);
  const endpoint = createEndpoint(config, m.fetcher);
  t.after(() => endpoint.close());
  for (const [headers, path, status] of [
    [{}, "/mcp", 401], [{ authorization: "Bearer wrong" }, "/mcp", 401],
    [{ authorization: `Bearer ${config.apiKey}` }, "/mcp", 401],
    [{ host: "evil.example" }, "/mcp", 403], [{ host: "localhost@evil.example" }, "/mcp", 403],
    [{ host: "127.0.0.1:3000/path" }, "/mcp", 403],
    [{ origin: "https://evil.example" }, "/mcp", 403], [{ origin: "null" }, "/mcp", 403],
    [{ origin: "http://127.0.0.1:3001" }, "/mcp", 403], [{ origin: "" }, "/mcp", 403],
    [{ authorization: `Bearer ${config.authToken}` }, "/other", 404],
    [{ authorization: `Bearer ${config.authToken}` }, "/mcp?override=1", 404],
  ] as Array<[Record<string, string>, string, number]>) {
    const response = await endpoint.fetch(new Request(`http://127.0.0.1:3000${path}`, { method: "POST", headers: { host: "127.0.0.1:3000", ...headers }, body: "{}" }));
    assert.equal(response.status, status);
    assert.equal(response.headers.has("access-control-allow-origin"), false);
    assert.doesNotMatch(await response.text(), new RegExp(`${config.apiKey}|${config.authToken}|evil.example`));
  }
  for (const method of ["GET", "DELETE", "OPTIONS"]) {
    const r = await endpoint.fetch(new Request("http://127.0.0.1:3000/mcp", { method, headers: { host: "127.0.0.1:3000", authorization: `Bearer ${config.authToken}` } }));
    assert.equal(r.status, 405);
    assert.equal(r.headers.has("access-control-allow-origin"), false);
  }
  for (const extra of [{}, { "content-length": String(MAX_REQUEST_BYTES + 1) }]) {
    const r = await endpoint.fetch(new Request("http://127.0.0.1:3000/mcp", { method: "POST", headers: { host: "127.0.0.1:3000", authorization: `Bearer ${config.authToken}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...extra }, body: JSON.stringify({ data: "x".repeat(MAX_REQUEST_BYTES) }) }));
    assert.equal(r.status, 413);
  }
  assert.equal(m.calls.length, 0);
});

test("SDK real in-process Client discovers exactly the restricted tool set and annotations", async (t) => {
  const h = await harness(t, []);
  const listed = await h.client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ["motion_workspace", "motion_statuses", "motion_list_tasks", "motion_get_task", "motion_create_task", "motion_update_task", "motion_complete_task"].sort());
  for (const tool of listed.tools) assert.equal(tool.annotations?.readOnlyHint, !["motion_create_task", "motion_update_task", "motion_complete_task"].includes(tool.name));
  assert.equal(h.calls.length, 0);
});

test("workspace identity preserves unknown inventory, statuses use the fixed workspace", async (t) => {
  const h = await harness(t, [{ meta: { nextCursor: "fixture-cursor" }, workspaces: [] }, { workspaces: [workspace()] }, statuses]);
  const w = await h.call("motion_workspace");
  assert.equal(w.error, false);
  assert.deepEqual(w.value, { id: config.workspaceId, name: "Fixture API workspace", workspacePaginationStatus: "unknown" });
  const s = await h.call("motion_statuses");
  assert.deepEqual(s.value, { statuses });
  assert.equal(h.calls[1]!.url.searchParams.get("cursor"), "fixture-cursor");
  assert.deepEqual([...h.calls[2]!.url.searchParams], [["workspaceId", config.workspaceId]]);
});

test("task pagination follows empty cursor pages, binds workspace and projects only allowlisted fields", async (t) => {
  const h = await harness(t, [{ meta: { nextCursor: "fixture-cursor" }, tasks: [] }, { meta: { pageSize: 50 }, tasks: [task()] }, task()]);
  const result = await h.call("motion_list_tasks", { maxPages: 2 });
  assert.equal(result.error, false);
  assert.deepEqual(result.value, { tasks: [{ id: "fixture-task", name: "PRIVATE fixture task", description: "PRIVATE description", statusName: "Open custom" }], observedTaskCount: 1, nextCursor: null, paginationStatus: "complete", scope: "configured-workspace traversal starting at supplied cursor" });
  for (const call of h.calls) {
    if (call.url.pathname === "/v1/tasks") {
      assert.equal(call.url.searchParams.get("workspaceId"), config.workspaceId);
      assert.equal(call.url.searchParams.get("includeAllStatuses"), "true");
      assert.equal(call.url.searchParams.has("status"), false);
    }
  }
  assert.equal(h.calls[1]!.url.searchParams.get("cursor"), "fixture-cursor");
  const got = await h.call("motion_get_task", { taskId: "fixture-task" });
  assert.equal(got.error, false);
  assert.equal(h.calls[2]!.url.pathname, "/v1/tasks/fixture-task");
});

test("list/get allowlist optional task timestamps unchanged without sorting or leaking nested data", async (t) => {
  const times = { createdTime: "2025-01-02T03:04:05Z", updatedTime: "2025-02-03T04:05:06.123+02:00", lastInteractedTime: "2025-03-04T05:06:07.123456Z" };
  const dated = { ...task("older"), ...times, project: { createdTime: "PRIVATE@invalid.example" }, arbitraryTime: "PRIVATE@invalid.example" };
  const newer = { ...task("newer"), createdTime: "2025-12-01T00:00:00Z" };
  const h = await harness(t, [{ meta: { nextCursor: "second" }, tasks: [dated] }, { meta: {}, tasks: [newer, task("undated")] }, dated]);
  const listed = await h.call("motion_list_tasks", { maxPages: 2 });
  assert.equal(listed.error, false);
  const result = listed.value as { tasks: Array<Record<string, unknown>>; paginationStatus: string; nextCursor: string | null };
  assert.equal(result.paginationStatus, "complete");
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.tasks.map((item) => item.id), ["older", "newer", "undated"]); // API order, not recency.
  assert.deepEqual(result.tasks[0], { id: "older", name: "PRIVATE fixture task", statusName: "Open custom", description: "PRIVATE description", ...times });
  assert.deepEqual(result.tasks[1], { id: "newer", name: "PRIVATE fixture task", statusName: "Open custom", description: "PRIVATE description", createdTime: newer.createdTime });
  for (const key of Object.keys(times)) assert.equal(Object.hasOwn(result.tasks[2]!, key), false);
  const got = await h.call("motion_get_task", { taskId: "older" });
  assert.equal(got.error, false);
  assert.deepEqual(got.value, result.tasks[0]);
  assert.deepEqual([...h.calls[0]!.url.searchParams.keys()].sort(), ["includeAllStatuses", "workspaceId"]);
  assert.equal(writes(h.calls).length, 0);
});

test("present malformed task timestamps fail without disclosing values or accepting arbitrary fields", async (t) => {
  for (const field of ["createdTime", "updatedTime", "lastInteractedTime"]) {
    for (const value of [null, 123, {}, "not-a-date", "2025-02-30T00:00:00Z", config.apiKey, config.authToken]) {
      const h = await harness(t, [{ ...task(), [field]: value }]);
      const got = await h.call("motion_get_task", { taskId: "fixture-task" });
      assert.equal(got.error, true);
      assert.doesNotMatch(got.text, /PRIVATE|not-a-date|2025-02-30/);
    }
  }
  const h = await harness(t, [{ tasks: [{ ...task(), updatedTime: null }], meta: {} }]);
  assert.equal((await h.call("motion_list_tasks")).error, true);
});

test("bounded pages expose continuation, unknown metadata never invents completeness", async (t) => {
  const h = await harness(t, [{ meta: { nextCursor: "next-fixture" }, tasks: [] }, { tasks: [] }, { meta: {}, tasks: [] }]);
  const first = await h.call("motion_list_tasks");
  assert.deepEqual(first.value, { tasks: [], observedTaskCount: 0, nextCursor: "next-fixture", paginationStatus: "in-progress", scope: "configured-workspace traversal starting at supplied cursor" });
  const partial = await h.call("motion_list_tasks", { cursor: "next-fixture" });
  assert.equal((partial.value as { paginationStatus: string }).paginationStatus, "unknown");
  assert.equal((partial.value as { nextCursor: null }).nextCursor, null);
  assert.equal(h.calls[1]!.url.searchParams.get("cursor"), "next-fixture");
  const suffix = await h.call("motion_list_tasks", { cursor: "suffix" });
  assert.equal((suffix.value as { paginationStatus: string }).paginationStatus, "complete");
  assert.equal((suffix.value as { scope: string }).scope, "configured-workspace traversal starting at supplied cursor");
});

test("ten-page cap stays partial and undocumented sorting inputs are rejected before requests", async (t) => {
  const h = await harness(t, Array.from({ length: 10 }, (_, i) => ({ tasks: [{ ...task(`page-${i}`), createdTime: "2025-01-01T00:00:00Z" }], meta: { nextCursor: `cursor-${i + 1}` } })));
  const listed = await h.call("motion_list_tasks", { maxPages: 10 });
  const value = listed.value as { tasks: unknown[]; nextCursor: string; paginationStatus: string };
  assert.equal(listed.error, false);
  assert.equal(value.tasks.length, 10);
  assert.equal(value.paginationStatus, "in-progress");
  assert.equal(value.nextCursor, "cursor-10");
  assert.equal(h.calls.length, 10);
  for (const input of [{ maxPages: 11 }, { sortBy: "createdTime" }, { sortDirection: "desc" }]) {
    assert.equal((await h.call("motion_list_tasks", input)).error, true);
  }
  assert.equal(h.calls.length, 10);
  const description = (await h.client.listTools()).tools.find((item) => item.name === "motion_list_tasks")!.description!;
  for (const phrase of ["no documented sort/order guarantee", "complete applies only", "first page", "every observed task", "No atomic snapshot guarantee"]) assert.ok(description.includes(phrase));
});

test("by-ID and list responses deny foreign, missing and mismatched task membership without disclosure", async (t) => {
  const h = await harness(t, [task("fixture-task", "foreign"), { ...task(), workspace: undefined }, task("different"), { tasks: [task("fixture-task", "foreign")], meta: {} }, task("fixture-task", "foreign"), task("fixture-task", "foreign")]);
  for (const [name, input] of [
    ["motion_get_task", { taskId: "fixture-task" }], ["motion_get_task", { taskId: "fixture-task" }], ["motion_get_task", { taskId: "fixture-task" }],
    ["motion_list_tasks", {}], ["motion_update_task", { taskId: "fixture-task", changes: { name: "new" }, confirm: true }],
    ["motion_complete_task", { taskId: "fixture-task", statusName: "Resolved custom", confirm: true }],
  ] as Array<[string, Record<string, unknown>]>) {
    const result = await h.call(name, input);
    assert.equal(result.error, true);
    assert.doesNotMatch(result.text, /PRIVATE|foreign|different/);
  }
  assert.equal(writes(h.calls).length, 0);
});

test("all writes require confirmation, strict fields and bounded valid inputs before any Motion call", async (t) => {
  const h = await harness(t, []);
  for (const [name, base] of [
    ["motion_create_task", { name: "new", statusName: "Open custom" }],
    ["motion_update_task", { taskId: "fixture-task", changes: { description: "change" } }],
    ["motion_complete_task", { taskId: "fixture-task", statusName: "Resolved custom" }],
  ] as Array<[string, Record<string, unknown>]>) {
    for (const input of [base, { ...base, confirm: false }, { ...base, confirm: "true" }, { ...base, confirm: true, workspaceId: "foreign" }, { ...base, confirm: true, arbitraryHttp: "https://evil.invalid" }]) {
      assert.equal((await h.call(name, input)).error, true);
    }
  }
  for (const [name, input] of [
    ["motion_update_task", { taskId: "fixture-task", changes: {}, confirm: true }],
    ["motion_update_task", { taskId: "fixture-task", changes: { workspaceId: "foreign" }, confirm: true }],
    ["motion_update_task", { taskId: "fixture-task", changes: { status: "Done" }, confirm: true }],
    ["motion_create_task", { name: " ", statusName: "Open custom", confirm: true }],
    ["motion_create_task", { name: "new", statusName: "Open custom", priority: "INVENTED", confirm: true }],
    ["motion_create_task", { name: "new", statusName: "Open custom", description: "x".repeat(16001), confirm: true }],
    ["motion_get_task", { taskId: "../other" }], ["motion_get_task", { taskId: ".." }],
    ["motion_list_tasks", { maxPages: 11 }], ["motion_list_tasks", { workspaceId: "foreign" }],
    ["motion_statuses", { workspaceId: "foreign" }], ["motion_workspace", { workspaceId: "foreign" }],
  ] as Array<[string, Record<string, unknown>]>) assert.equal((await h.call(name, input)).error, true);
  assert.equal(h.calls.length, 0);
});

test("confirmed create sends autoScheduled:null and verifies requested fields with an independent task GET", async (t) => {
  const h = await harness(t, [statuses, task(), { ...task(), name: "new", description: "new details", priority: "LOW" }]);
  const result = await h.call("motion_create_task", { name: "new", description: "new details", priority: "LOW", statusName: "Open custom", confirm: true });
  assert.equal(result.error, false);
  assert.deepEqual(h.calls.map((call) => call.init?.method), ["GET", "POST", "GET"]);
  assert.equal(h.calls[0]!.url.pathname, "/v1/statuses");
  assert.equal(h.calls[1]!.url.pathname, "/v1/tasks");
  assert.equal(h.calls[1]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(h.calls[1]!.init!.body as string), { name: "new", description: "new details", priority: "LOW", workspaceId: config.workspaceId, status: "Open custom", autoScheduled: null });
  assert.equal(h.calls[2]!.url.pathname, "/v1/tasks/fixture-task");
  assert.deepEqual(result.value, { id: "fixture-task", name: "new", description: "new details", statusName: "Open custom" });
});

test("confirmed update verifies task first, preserves name/status and omits PATCH workspaceId", async (t) => {
  const h = await harness(t, [task(), statuses, task(), task(), { ...task(), description: "new details", priority: "HIGH" }]);
  const result = await h.call("motion_update_task", { taskId: "fixture-task", changes: { description: "new details", priority: "HIGH" }, confirm: true });
  assert.equal(result.error, false);
  assert.equal(h.calls[0]!.url.pathname, "/v1/tasks/fixture-task");
  assert.deepEqual(h.calls.map((call) => call.init?.method), ["GET", "GET", "GET", "PATCH", "GET"]);
  assert.deepEqual(JSON.parse(h.calls[3]!.init!.body as string), { name: "PRIVATE fixture task", status: "Open custom", description: "new details", priority: "HIGH" });
  assert.equal(h.calls[4]!.url.pathname, "/v1/tasks/fixture-task");
});

test("completion uses explicit custom resolved status through PATCH and never a completion endpoint", async (t) => {
  const completed = { ...task(), status: statuses[1] };
  const h = await harness(t, [task(), statuses, task(), completed, completed]);
  assert.equal((await h.call("motion_complete_task", { taskId: "fixture-task", statusName: "Resolved custom", confirm: true })).error, false);
  assert.deepEqual(JSON.parse(h.calls[3]!.init!.body as string), { name: "PRIVATE fixture task", status: "Resolved custom" });
  assert.deepEqual(h.calls.map((call) => call.init?.method), ["GET", "GET", "GET", "PATCH", "GET"]);
  assert.equal(h.calls[3]!.url.pathname, "/v1/tasks/fixture-task");
  assert.equal(h.calls[4]!.url.pathname, "/v1/tasks/fixture-task");
});

test("completion rejects unresolved, unknown, ambiguous, wrong-case or malformed status without writes", async (t) => {
  const replies: Reply[] = [];
  for (const body of [statuses, [], [statuses[1], statuses[1]], [{ name: "Resolved custom", isDefaultStatus: false, isResolvedStatus: "yes" }], statuses]) replies.push(task(), body);
  const h = await harness(t, replies);
  for (const statusName of ["Open custom", "missing", "Resolved custom", "Resolved custom", "resolved custom"]) {
    const result = await h.call("motion_complete_task", { taskId: "fixture-task", statusName, confirm: true });
    assert.equal(result.error, true);
  }
  assert.equal(writes(h.calls).length, 0);
});

test("create rejects unknown/ambiguous statuses without writes", async (t) => {
  const h = await harness(t, [[], [statuses[0], statuses[0]]]);
  for (let i = 0; i < 2; i++) assert.equal((await h.call("motion_create_task", { name: "new", statusName: "Open custom", confirm: true })).error, true);
  assert.equal(writes(h.calls).length, 0);
});

test("read failures: 429, timeout, redirects, malformed JSON/statuses and oversized streamed responses are safe", async (t) => {
  const huge = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); controller.close(); } }));
  const h = await harness(t, [new Response(`PRIVATE ${config.apiKey} ${config.authToken}`, { status: 429 }),
    new DOMException(`PRIVATE ${config.apiKey}`, "TimeoutError"), new Error(`PRIVATE redirect ${config.authToken}`),
    new Response(`PRIVATE ${config.apiKey}`), { statuses }, huge, [{ name: "PRIVATE", isDefaultStatus: true }]]);
  for (let i = 0; i < 7; i++) {
    const result = await h.call("motion_statuses");
    assert.equal(result.error, true);
    assert.doesNotMatch(result.text, /PRIVATE|redirect fixture/);
  }
  assert.equal(h.calls.length, 7); // No retries, including 429.
});

test("POST/PATCH failures and malformed/foreign success responses report ambiguous outcome without retries", async (t) => {
  const failures = [new Response(`PRIVATE ${config.apiKey}`, { status: 429 }), new Response("PRIVATE", { status: 500 }), new DOMException("PRIVATE", "TimeoutError"), new Response("PRIVATE invalid JSON"), task("fixture-task", "foreign"), {}];
  const replies: Reply[] = [];
  for (const failure of failures) replies.push(statuses, failure);
  const h = await harness(t, replies);
  for (let i = 0; i < failures.length; i++) {
    const r = await h.call("motion_create_task", { name: "new", statusName: "Open custom", confirm: true });
    assert.equal(r.error, true);
    assert.match(r.text, /ambiguous|reconcile/i);
    assert.doesNotMatch(r.text, /PRIVATE|foreign/);
  }
  assert.equal(writes(h.calls).length, failures.length);
  assert.equal(h.calls.length, failures.length * 2);
  const patch = await harness(t, [task(), statuses, task(), new Error("PRIVATE")]);
  const r = await patch.call("motion_update_task", { taskId: "fixture-task", changes: { name: "new" }, confirm: true });
  assert.equal(r.error, true);
  assert.match(r.text, /ambiguous/);
  assert.equal(writes(patch.calls).length, 1);
});

test("an unverified create exposes only the validated reconciliation ID and never posts twice", async (t) => {
  const h = await harness(t, [statuses, task(), new Error("PRIVATE read failure")]);
  const result = await h.call("motion_create_task", { name: "new", statusName: "Open custom", confirm: true });
  assert.equal(result.error, true);
  assert.deepEqual(result.structured, { outcome: "reconciliation-required", taskId: "fixture-task" });
  assert.match(result.text, /Task ID for reconciliation/);
  assert.doesNotMatch(result.text, /PRIVATE/);
  assert.deepEqual(h.calls.map((call) => call.init?.method), ["GET", "POST", "GET"]);
});

test("SDK hides unknown argument names and values without relaxing the advertised tool schemas", async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const h = await harness(t, []);
  const secretKey = "synthetic_private_api_key_52760";
  const secretValue = "synthetic_private_api_value_68192";
  const known = { taskId: "fixture-task", confirm: true, changes: { name: "edit" } };
  for (const input of [
    { ...known, [secretKey]: secretValue },
    { ...known, changes: { ...known.changes, [secretKey]: secretValue } },
    { ...known, confirm: secretValue },
  ]) {
    const result = await h.call("motion_update_task", input);
    assert.equal(result.error, true);
    assert.match(result.text, /Check the tool schema.*confirm: true/);
    assert.equal(result.text.includes(secretKey), false);
    assert.equal(result.text.includes(secretValue), false);
  }
  const tools = (await h.client.listTools()).tools;
  const schema = tools.find((tool) => tool.name === "motion_update_task")?.inputSchema;
  assert.equal(schema?.additionalProperties, false);
  assert.deepEqual(schema?.required, ["taskId", "changes", "confirm"]);
  const logged = JSON.stringify([logs.mock.calls, warnings.mock.calls, errors.mock.calls].map((calls) => calls.map((call) => call.arguments)));
  assert.equal(logged.includes(secretKey), false);
  assert.equal(logged.includes(secretValue), false);
  assert.equal(h.calls.length, 0);
});

test("known credentials in otherwise valid API task/status text are redacted in MCP results", async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const h = await harness(t, [{ ...task(), name: `prefix ${config.apiKey}`, description: config.authToken }, [{ name: config.apiKey, isDefaultStatus: true, isResolvedStatus: false }]]);
  assert.match((await h.call("motion_get_task", { taskId: "fixture-task" })).text, /REDACTED/);
  assert.match((await h.call("motion_statuses")).text, /REDACTED/);
  const logged = JSON.stringify([logs.mock.calls, warnings.mock.calls, errors.mock.calls].map((calls) => calls.map((call) => call.arguments)));
  assert.doesNotMatch(logged, new RegExp(`${config.apiKey}|${config.authToken}|PRIVATE|fixture-task|Fixture API workspace`));
});

test("pagination rejects repeated cursors, duplicate tasks and malformed metadata safely", async (t) => {
  const h = await harness(t, [{ meta: { nextCursor: "repeat" }, tasks: [] }, { meta: { nextCursor: "repeat" }, tasks: [] },
    { meta: {}, tasks: [task(), task()] }, { meta: null, tasks: [] },
    { meta: { nextCursor: "repeat" }, workspaces: [] }, { meta: { nextCursor: "repeat" }, workspaces: [] }]);
  assert.equal((await h.call("motion_list_tasks", { maxPages: 2 })).error, true);
  assert.equal((await h.call("motion_list_tasks")).error, true);
  assert.equal((await h.call("motion_list_tasks")).error, true);
  assert.equal((await h.call("motion_workspace")).error, true);
  assert.equal(writes(h.calls).length, 0);
});

test("upstream timeout covers a stalled response body and aborts without a retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const m = mock([new Response(new ReadableStream({ start() { /* deliberately stalled */ } }))]);
  const client = new MotionClient(config, m.fetcher);
  const checked = assert.rejects(client.statuses(), /timed out/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(15_001);
  await checked;
  assert.equal(m.calls.length, 1);
});

test("HTTP concurrency cap rejects the seventeenth active exchange without another Motion request", async (t) => {
  const releases: Array<() => void> = [];
  const replies: Reply[] = Array.from({ length: 16 }, () => async () => new Promise<Response>((resolve) => {
    releases.push(() => resolve(Response.json(statuses)));
  }));
  const h = await harness(t, replies);
  const pending = Array.from({ length: 16 }, () => h.call("motion_statuses"));
  try {
    for (let i = 0; i < 100 && releases.length < 16; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(releases.length, 16);
    await assert.rejects(h.call("motion_statuses"), (error: unknown) => error instanceof SdkHttpError && error.status === 503);
    assert.equal(h.calls.length, 16);
  } finally { for (const release of releases) release(); await Promise.all(pending); }
});

test("completion does not report success if PATCH returns a different status", async (t) => {
  const h = await harness(t, [task(), statuses, task(), task()]);
  const result = await h.call("motion_complete_task", { taskId: "fixture-task", statusName: "Resolved custom", confirm: true });
  assert.equal(result.error, true);
  assert.match(result.text, /ambiguous/);
  assert.equal(writes(h.calls).length, 1);
});

test("Node adapter serves the same authenticated MCP endpoint on actual loopback only", async (t) => {
  const m = mock([statuses]);
  const local = createLocalServer(config, m.fetcher);
  await new Promise<void>((resolve) => local.server.listen(0, "127.0.0.1", resolve));
  t.after(() => local.close());
  const address = local.server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(address.address, "127.0.0.1");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  assert.equal((await fetch(url, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { Authorization: "Bearer wrong" }, body: "{}" })).status, 401);
  // Native fetch owns Host; exercise an actual hostile Host using raw node:http.
  const hostileStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = nodeRequest(url, { method: "POST", headers: { Host: "evil.invalid" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end("{}");
  });
  assert.equal(hostileStatus, 403);
  assert.equal((await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${config.authToken}`, "Content-Type": "application/json" }, body: "x".repeat(MAX_REQUEST_BYTES + 1) })).status, 413);
  assert.equal(m.calls.length, 0);
  const client = new Client({ name: "loopback-test", version: "1" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${config.authToken}` } } }));
  assert.equal((await client.callTool({ name: "motion_statuses", arguments: {} })).isError, undefined);
  assert.equal(m.calls.length, 1);
});

test("Node reserves admission before reading authorized request bodies and releases the slot after a reply", { timeout: 5000 }, async (t) => {
  const m = mock([]);
  const local = createLocalServer(config, m.fetcher);
  await new Promise<void>((resolve) => local.server.listen(0, "127.0.0.1", resolve));
  const address = local.server.address();
  assert.ok(address && typeof address !== "string");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const requests: ReturnType<typeof nodeRequest>[] = [];
  t.after(async () => {
    for (const request of requests) request.destroy();
    await local.close();
  });

  function holdBody() {
    const request = nodeRequest(url, {
      method: "POST", agent: false,
      headers: { Authorization: `Bearer ${config.authToken}`, Expect: "100-continue",
        "Content-Length": "1", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    });
    requests.push(request);
    const continued = new Promise<boolean>((resolve) => {
      request.once("continue", () => resolve(true));
      request.once("response", () => resolve(false));
      request.once("error", () => resolve(false));
    });
    const finished = new Promise<number | undefined>((resolve) => {
      request.once("response", (response) => { response.resume(); response.once("end", () => resolve(response.statusCode)); });
      request.once("error", () => resolve(undefined));
    });
    request.flushHeaders();
    return { request, continued, finished };
  }

  const held = Array.from({ length: 16 }, holdBody);
  assert.deepEqual(await Promise.all(held.map(({ continued }) => continued)), Array(16).fill(true));
  const overflow = holdBody();
  assert.equal(await overflow.continued, false);
  assert.equal(await overflow.finished, 503);
  held[0]!.request.end("{"); // A deliberately invalid body completes the exchange without calling Motion.
  assert.equal(await held[0]!.finished, 400);
  const next = holdBody();
  assert.equal(await next.continued, true);
  next.request.end("{");
  assert.equal(await next.finished, 400);
  assert.equal(m.calls.length, 0);
});
