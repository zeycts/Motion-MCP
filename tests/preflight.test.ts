import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePage, parseWorkspace, parseTaskId, responseShape, redact, runCli, safeError, PreflightError, type Fetch } from "../src/preflight.ts";

// Synthetic fixtures only: never load process.env, a secret file, or live HTTP.
const KEY = "synthetic-test-key/only";
const workspace = (id = "api-workspace-id", name = "My Private Workspace") => ({
  id, name, teamId: "test-team", type: "test-type", labels: [], statuses: [{ name: "Todo", isDefaultStatus: true, isResolvedStatus: false }],
});
const page = (endpoint: "workspaces" | "tasks", items: unknown[], meta: object = {}) => ({ [endpoint]: items, meta });
function harness(responses: Array<unknown | Response | Error>, env: Record<string, string | undefined> = { MOTION_API_KEY: KEY, MOTION_WORKSPACE_ID: "api-workspace-id" }, statusesResponse: unknown = [{ name: "PRIVATE status", isDefaultStatus: true, isResolvedStatus: false }]) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    assert.equal(url.origin, "https://api.usemotion.com");
    assert.ok(["/v1/workspaces", "/v1/tasks", "/v1/statuses"].includes(url.pathname));
    assert.equal(init?.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get("X-API-Key"), KEY);
    const next = url.pathname === "/v1/statuses" ? statusesResponse : responses.shift();
    assert.notEqual(next, undefined, "unexpected mock request");
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  };
  return { calls, output, errors, run: () => runCli({ env, fetch, stdout: (line) => output.push(line), stderr: (line) => errors.push(line) }) };
}

test("dedicated statuses returns only counts, scopes the selected ID, and preserves independent pagination", async () => {
  for (const statuses of [[], [
    { name: "PRIVATE custom status", isDefaultStatus: false, isResolvedStatus: true, extra: "PRIVATE ignored" },
    { name: "PRIVATE another status", isDefaultStatus: true, isResolvedStatus: false },
  ]]) {
    const h = harness([{ workspaces: [workspace("scoped fixture / +", "Selected API Name"), workspace("other", "Other")] }, page("tasks", [], { pageSize: 50 })], {
      MOTION_API_KEY: KEY, MOTION_WORKSPACE_NAME: "Selected API Name",
    }, statuses);
    assert.equal(await h.run(), 0);
    const calls = h.calls.filter((call) => call.url.pathname === "/v1/statuses");
    assert.equal(calls.length, 1);
    assert.deepEqual([...calls[0]!.url.searchParams], [["workspaceId", "scoped fixture / +"]]);
    assert.equal(h.calls[1]!.url.searchParams.get("workspaceId"), calls[0]!.url.searchParams.get("workspaceId"));
    const result = JSON.parse(h.output.at(-1)!);
    assert.equal(result.workspace.statusCount, statuses.length);
    assert.equal(result.workspace.statusesAvailability, "available");
    assert.equal(result.workspacePaginationStatus, "unknown");
    assert.equal(result.taskPaginationStatus, "complete");
    assert.equal(result.totalTaskCount, 0);
    assert.equal(result.paginationStatus, "unknown");
    assert.equal(result.result, "partial");
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
  }
});

test("dedicated statuses rejects malformed arrays and required fields with value-free diagnostics", async () => {
  const valid = { name: "PRIVATE status", isDefaultStatus: true, isResolvedStatus: false };
  for (const [body, path] of [
    [null, "$"], [{ statuses: [] }, "$"], ["PRIVATE root", "$"],
    [[null], "$[0]"], [["PRIVATE item"], "$[0]"],
    [[{ ...valid, name: undefined }], "$[0].name"], [[{ ...valid, name: " " }], "$[0].name"],
    [[{ ...valid, name: 42 }], "$[0].name"],
    ...["isDefaultStatus", "isResolvedStatus"].flatMap((field) => [undefined, null, "PRIVATE bool", 1].map((value) => [[{ ...valid, [field]: value }], `$[0].${field}`])),
  ] as Array<[unknown, string]>) {
    const h = harness([page("workspaces", [workspace()]), page("tasks", [])], undefined, body);
    assert.equal(await h.run(), 1);
    assert.ok(h.errors[0]!.includes(`/v1/statuses at ${path}: expected`));
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|"result"/);
  }
});

test("dedicated statuses fails closed on HTTP, network and JSON errors without leaking bodies", async () => {
  for (const response of [
    ...[301, 401, 403, 429, 500].map((status) => new Response(`PRIVATE ${KEY}`, { status })),
    new Response(`PRIVATE ${KEY}`), new Error(`PRIVATE ${KEY}`), new DOMException(`PRIVATE ${KEY}`, "TimeoutError"),
  ]) {
    const h = harness([page("workspaces", [workspace()]), page("tasks", [])], undefined, response);
    assert.equal(await h.run(), 1);
    assert.match(h.errors[0]!, /GET \/v1\/statuses/);
    if (response instanceof Response && response.status !== 200) {
      assert.match(h.errors[0]!, new RegExp(`HTTP ${response.status}`));
      assert.equal(response.bodyUsed, false);
    }
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|"result"/);
  }
});

test("parses documented subset, optional pagination metadata and embedded statuses", () => {
  assert.deepEqual(parsePage(page("tasks", [{ id: "t" }]), "tasks"), { items: [{ id: "t" }], nextCursor: undefined, pageSize: undefined, paginationStatus: "complete" });
  assert.deepEqual(parsePage(page("tasks", [], { nextCursor: "opaque", pageSize: 0 }), "tasks"), { items: [], nextCursor: "opaque", pageSize: 0, paginationStatus: "in-progress" });
  assert.deepEqual(parseWorkspace(workspace()), { id: "api-workspace-id", name: "My Private Workspace", teamId: "test-team", type: "test-type", statusCount: 1, labelCount: 0 });
  assert.equal(parseWorkspace({ ...workspace(), statuses: [{}] }).statusCount, 1);
});

test("rejects invalid response shapes rather than silently counting zero", () => {
  for (const value of [null, [], {}, { meta: undefined, tasks: [] }, { meta: {}, tasks: {} }, page("tasks", [], { nextCursor: null }), page("tasks", [], { nextCursor: "" }), page("tasks", [], { pageSize: -1 }), page("tasks", [], { pageSize: 1.5 })]) {
    assert.throws(() => parsePage(value, "tasks"), PreflightError);
  }
  for (const value of [{}, { ...workspace(), id: 2 }, { ...workspace(), statuses: null }, { ...workspace(), statuses: [{ isResolvedStatus: "yes" }] }]) {
    assert.throws(() => parseWorkspace(value), PreflightError);
  }
});

test("redacts nested headers, credential-like fields, known secret occurrences and control characters", () => {
  const value = redact({ headers: { "X-API-Key": KEY, Authorization: "Bearer other", cookie: "private" },
    token: "other", nested: [`prefix ${KEY}`, encodeURIComponent(KEY), "api_key=other", "Bearer another", "hello\nworld"] }, [KEY]);
  assert.deepEqual(value, { headers: { "X-API-Key": "[REDACTED]", Authorization: "[REDACTED]", cookie: "[REDACTED]" }, token: "[REDACTED]",
    nested: ["prefix [REDACTED]", "[REDACTED]", "api_key=[REDACTED]", "Bearer [REDACTED]", "hello world"] });
  assert.doesNotMatch(safeError(new Error(KEY), KEY), /synthetic/);
  assert.equal(safeError(new PreflightError(`problem ${KEY}`), KEY), "problem [REDACTED]");
});

test("missing or malformed key exits nonzero before any HTTP", async () => {
  for (const key of [undefined, "", " ", " trailing ", "line\nbreak"]) {
    const h = harness([], { MOTION_API_KEY: key });
    assert.equal(await h.run(), 1);
    assert.equal(h.calls.length, 0);
    assert.equal(h.errors.length, 1);
  }
});

test("paginates both endpoints with explicit ID selection, counts all statuses without logging task contents", async () => {
  const h = harness([
    page("workspaces", [workspace("other", "Other")], { nextCursor: "workspace cursor", pageSize: 1 }),
    page("workspaces", [workspace()], { pageSize: 1 }),
    page("tasks", [{ id: "t1", name: "PRIVATE TITLE", description: KEY }], { nextCursor: "task cursor", pageSize: 1 }),
    page("tasks", [{ id: "t2" }], { pageSize: 1 }),
  ]);
  assert.equal(await h.run(), 0);
  assert.equal(h.errors.length, 0);
  assert.equal(h.calls.length, 5);
  assert.equal(h.calls[1]!.url.searchParams.get("cursor"), "workspace cursor");
  assert.equal(h.calls[3]!.url.searchParams.get("cursor"), "task cursor");
  for (const call of h.calls.slice(2, 4)) {
    assert.equal(call.url.searchParams.get("workspaceId"), "api-workspace-id");
    assert.equal(call.url.searchParams.get("includeAllStatuses"), "true");
    assert.equal(call.url.searchParams.has("status"), false);
  }
  const result = JSON.parse(h.output.at(-1)!);
  assert.equal(result.observedTaskCount, 2);
  assert.equal(result.totalTaskCount, 2);
  assert.equal(result.paginationStatus, "complete");
  assert.equal(result.workspacePaginationStatus, "complete");
  assert.equal(result.taskPaginationStatus, "complete");
  assert.equal(result.paginationComplete, undefined);
  assert.equal(result.workspace.statusCount, 1);
  assert.doesNotMatch(h.output.join("\n"), /PRIVATE TITLE|synthetic-test-key|task cursor|workspace cursor/);
});

test("verifies explicit workspace ID against API and supports empty task lists", async () => {
  const h = harness([page("workspaces", [workspace("opaque", "Different name")]), page("tasks", [])], { MOTION_API_KEY: KEY, MOTION_WORKSPACE_ID: "opaque" });
  assert.equal(await h.run(), 0);
  assert.equal(h.calls[1]!.url.searchParams.get("workspaceId"), "opaque");
  assert.equal(JSON.parse(h.output.at(-1)!).totalTaskCount, 0);
});

test("rejects assumed UI ID, absent target and ambiguous workspace names before tasks", async () => {
  for (const [items, id] of [
    [[workspace()], "ws_UI-only"], [[], undefined], [[workspace("a"), workspace("b")], undefined],
  ] as const) {
    const h = harness([page("workspaces", [...items])], { MOTION_API_KEY: KEY, MOTION_WORKSPACE_ID: id, MOTION_WORKSPACE_NAME: "My Private Workspace" });
    assert.equal(await h.run(), 1);
    assert.equal(h.calls.length, 1);
    assert.match(h.errors[0]!, /did not uniquely match/);
  }
});

test("all non-200 responses fail with HTTP status; hostile error bodies are never logged", async () => {
  for (const status of [301, 400, 401, 403, 429, 500]) {
    const h = harness([new Response(`authorization: ${KEY} PRIVATE`, { status })]);
    assert.equal(await h.run(), 1);
    assert.match(h.errors[0]!, new RegExp(`HTTP ${status}`));
    assert.equal(JSON.parse(h.output[0]!).httpStatus, status);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
  }
});

test("task permission failure is not masked by workspace success", async () => {
  const h = harness([page("workspaces", [workspace()]), new Response(KEY, { status: 403 })]);
  assert.equal(await h.run(), 1);
  assert.match(h.errors[0]!, /tasks.*403/);
  assert.ok(h.output.every((line) => !line.includes('"result":"success"')));
});

test("suppresses network/timeout/redirect details and malformed JSON", async () => {
  for (const response of [new Error(`X-API-Key: ${KEY}`), new DOMException(KEY, "TimeoutError"), new Response(`not-json ${KEY}`)]) {
    const h = harness([response]);
    assert.equal(await h.run(), 1);
    assert.equal(h.errors.length, 1);
    assert.doesNotMatch(h.errors[0]!, /synthetic-test-key/);
  }
});

test("rejects malformed successful responses and duplicate task IDs", async () => {
  for (const tasks of [null, { tasks: null }, page("tasks", [{}]), page("tasks", [{ id: "same" }, { id: "same" }])]) {
    const h = harness([page("workspaces", [workspace()]), tasks]);
    assert.equal(await h.run(), 1);
    assert.ok(h.output.every((line) => !line.includes('"result":"success"')));
  }
});

test("pagination follows empty pages with cursors, rejects repeats and enforces safety bound", async () => {
  const repeated = harness([page("workspaces", [], { nextCursor: "repeat" }), page("workspaces", [], { nextCursor: "repeat" })]);
  assert.equal(await repeated.run(), 1);
  assert.equal(repeated.calls.length, 2);
  assert.match(repeated.errors[0]!, /repeated cursor/);
  const bounded = harness(Array.from({ length: 100 }, (_, index) => page("workspaces", [], { nextCursor: String(index) })));
  assert.equal(await bounded.run(), 1);
  assert.equal(bounded.calls.length, 100);
  assert.match(bounded.errors[0]!, /safety bound/);
});

test("workspace summary redacts known secrets even in API names/IDs", async () => {
  const h = harness([page("workspaces", [workspace(KEY, `Name ${KEY}`)]), page("tasks", [])], { MOTION_API_KEY: KEY, MOTION_WORKSPACE_ID: KEY });
  assert.equal(await h.run(), 0);
  assert.doesNotMatch(h.output.join("\n"), /synthetic-test-key/);
  assert.match(h.output.join("\n"), /REDACTED/);
});

// Malformed shapes remain rejected; missing meta now has separate compatibility coverage.
test("HTTP 200 workspace failures identify all four original object() sites without values", async () => {
  const cases: Array<[unknown, string, string]> = [
    [null, "$", "null"],
    [[], "$", "array"],
    ["PRIVATE root value", "$", "string"],
    [42, "$", "number"],
    [false, "$", "boolean"],
    [{ meta: null, workspaces: [] }, "$.meta", "null"],
    [{ meta: [], workspaces: [] }, "$.meta", "array"],
    [{ meta: "PRIVATE metadata", workspaces: [] }, "$.meta", "string"],
    [page("workspaces", [null]), "$.workspaces[0]", "null"],
    [page("workspaces", [workspace(), []]), "$.workspaces[1]", "array"],
    [page("workspaces", [{ ...workspace(), statuses: [null] }]), "$.workspaces[0].statuses[0]", "null"],
    [page("workspaces", [{ ...workspace(), statuses: [{}, "PRIVATE status"] }]), "$.workspaces[0].statuses[1]", "string"],
  ];
  for (const [body, path, type] of cases) {
    const h = harness([body]);
    assert.equal(await h.run(), 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(JSON.parse(h.output[0]!), { endpoint: "/v1/workspaces", httpStatus: 200, page: 1 });
    assert.equal(JSON.parse(h.output[1]!).event, "response-shape");
    assert.deepEqual(h.errors, [`Invalid API response for /v1/workspaces at ${path}: expected object; received ${type}.`]);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
  }
});

test("both endpoint envelopes reject each malformed pagination/list layer with exact paths", async () => {
  for (const endpoint of ["workspaces", "tasks"] as const) {
    const cases: Array<[unknown, string, string, string]> = [
      [null, "$", "object", "null"],
      [[], "$", "object", "array"],
      [{ meta: null, [endpoint]: [] }, "$.meta", "object", "null"],
      [{ meta: [] }, "$.meta", "object", "array"],
      [{ meta: false }, "$.meta", "object", "boolean"],
      [{ meta: {} }, `$.${endpoint}`, "array", "missing"],
      [{ meta: {}, [endpoint]: null }, `$.${endpoint}`, "array", "null"],
      [{ meta: {}, [endpoint]: {} }, `$.${endpoint}`, "array", "object"],
      [page(endpoint, [], { nextCursor: null }), "$.meta.nextCursor", "non-empty string or absent", "null"],
      [page(endpoint, [], { nextCursor: "" }), "$.meta.nextCursor", "non-empty string or absent", "string"],
      [page(endpoint, [], { nextCursor: { PRIVATE: KEY } }), "$.meta.nextCursor", "non-empty string or absent", "object"],
      [page(endpoint, [], { pageSize: "PRIVATE size" }), "$.meta.pageSize", "non-negative safe integer or absent", "string"],
      [page(endpoint, [], { pageSize: null }), "$.meta.pageSize", "non-negative safe integer or absent", "null"],
      [page(endpoint, [], { pageSize: -1 }), "$.meta.pageSize", "non-negative safe integer or absent", "number"],
    ];
    for (const [body, path, expected, received] of cases) {
      const h = harness(endpoint === "tasks" ? [page("workspaces", [workspace()]), body] : [body]);
      assert.equal(await h.run(), 1);
      assert.deepEqual(h.errors, [`Invalid API response for /v1/${endpoint} at ${path}: expected ${expected}; received ${received}.`]);
      const diagnostic = h.output.map((line) => JSON.parse(line)).filter((entry) => entry.event === "response-shape").at(-1);
      assert.equal(diagnostic.endpoint, `/v1/${endpoint}`);
      assert.equal(diagnostic.rootType, body === null ? "null" : Array.isArray(body) ? "array" : "object");
      assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
    }
  }
});

test("workspace fields and status layers identify precise paths and types only", () => {
  const cases: Array<[unknown, string, string, string]> = [
    [{ ...workspace(), id: null }, "id", "non-empty string", "null"],
    [{ ...workspace(), name: "" }, "name", "non-empty string", "string"],
    [{ ...workspace(), name: { PRIVATE: KEY } }, "name", "non-empty string", "object"],
    [{ ...workspace(), statuses: null }, "statuses", "array", "null"],
    [{ ...workspace(), statuses: {} }, "statuses", "array", "object"],
    [{ ...workspace(), statuses: [{ name: null }] }, "statuses[0].name", "string or absent", "null"],
    [{ ...workspace(), statuses: [{ isDefaultStatus: "PRIVATE" }] }, "statuses[0].isDefaultStatus", "boolean or absent", "string"],
    [{ ...workspace(), statuses: [{ isResolvedStatus: null }] }, "statuses[0].isResolvedStatus", "boolean or absent", "null"],
  ];
  for (const [body, suffix, expected, received] of cases) {
    assert.throws(() => parseWorkspace(body, 3), { message: `Invalid API response for /v1/workspaces at $.workspaces[3].${suffix}: expected ${expected}; received ${received}.` });
  }
});

test("task items and IDs have the same path-safe validation without exposing contents", async () => {
  for (const [item, suffix, expected, received] of [
    [null, "", "object", "null"], [[], "", "object", "array"], ["PRIVATE task", "", "object", "string"],
    [{}, ".id", "non-empty string", "missing"], [{ id: "" }, ".id", "non-empty string", "string"],
    [{ id: { PRIVATE: KEY }, description: "PRIVATE description" }, ".id", "non-empty string", "object"],
  ] as const) {
    const h = harness([page("workspaces", [workspace()]), page("tasks", [{ id: "valid" }, item])]);
    assert.equal(await h.run(), 1);
    assert.deepEqual(h.errors, [`Invalid API response for /v1/tasks at $.tasks[1]${suffix}: expected ${expected}; received ${received}.`]);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
    assert.throws(() => parseTaskId(item, 1), PreflightError);
  }
});

test("structural diagnostics are bounded and allowlist names and media types, never values", async () => {
  const body = { ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`PRIVATE-property-${i}`, KEY])),
    meta: { nextCursor: "PRIVATE cursor" }, workspaces: "PRIVATE workspaces", tasks: { description: "PRIVATE task" },
    [KEY]: "PRIVATE key" };
  assert.deepEqual(responseShape(body, `application/json; PRIVATE=${KEY}`), {
    contentType: "application/json", rootType: "object", topLevelProperties: ["meta", "workspaces", "tasks"],
  });
  for (const [value, type] of [[null, "null"], [[], "array"], [KEY, "string"], [3, "number"], [true, "boolean"]] as const) {
    assert.deepEqual(responseShape(value, null), { contentType: "missing", rootType: type, topLevelProperties: [] });
  }
  for (const [header, expected] of [[null, "missing"], [`PRIVATE/${KEY}`, "other"], ["APPLICATION/JSON; charset=utf-8", "application/json"],
    ["application/problem+json", "application/problem+json"], ["text/html", "text/html"], ["text/plain", "text/plain"]] as const) {
    const response = new Response(JSON.stringify(body), { status: 200, headers: header === null ? {} : { "Content-Type": header, Authorization: KEY, "X-PRIVATE": KEY } });
    if (header === null) response.headers.delete("Content-Type");
    const h = harness([response]);
    assert.equal(await h.run(), 1);
    const diagnosticLine = h.output[1]!;
    assert.deepEqual(JSON.parse(diagnosticLine), { event: "response-shape", endpoint: "/v1/workspaces", page: 1,
      contentType: expected, rootType: "object", topLevelProperties: ["meta", "workspaces", "tasks"] });
    assert.ok(diagnosticLine.length < 250);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|description|Authorization/);
  }
});

test("missing meta is explicitly unknown, not complete; present malformed meta remains invalid", () => {
  for (const endpoint of ["workspaces", "tasks"] as const) {
    assert.deepEqual(parsePage({ [endpoint]: [] }, endpoint), {
      items: [], nextCursor: undefined, pageSize: undefined, paginationStatus: "unknown",
    });
    for (const meta of [undefined, null, [], "PRIVATE", true, 1]) {
      assert.throws(() => parsePage({ meta, [endpoint]: [] }, endpoint), PreflightError);
    }
    for (const list of [undefined, null, {}, "PRIVATE", 1]) {
      assert.throws(() => parsePage({ [endpoint]: list }, endpoint), PreflightError);
    }
  }
});

test("missing-meta workspace page permits a unique explicit name or ID match, independently tracks tasks", async () => {
  for (const explicit of [false, true]) {
    for (const taskMeta of [false, true]) {
      const h = harness([
        { workspaces: [workspace()] },
        taskMeta ? page("tasks", [{ id: "t" }]) : { tasks: [{ id: "t", name: "PRIVATE TITLE", description: KEY }] },
      ], { MOTION_API_KEY: KEY, ...(explicit ? { MOTION_WORKSPACE_ID: "api-workspace-id" } : { MOTION_WORKSPACE_NAME: "My Private Workspace" }) });
      assert.equal(await h.run(), 0);
      assert.equal(h.calls.length, 3);
      assert.equal(h.calls[1]!.url.searchParams.get("workspaceId"), "api-workspace-id");
      const result = JSON.parse(h.output.at(-1)!);
      assert.equal(result.result, "partial");
      assert.equal(result.paginationStatus, "unknown");
      assert.equal(result.workspacePaginationStatus, "unknown");
      assert.equal(result.taskPaginationStatus, taskMeta ? "complete" : "unknown");
      assert.equal(result.observedTaskCount, 1);
      assert.equal(result.totalTaskCount, taskMeta ? 1 : null);
      const workspaceProgress = h.output.map((line) => JSON.parse(line)).find((entry) => entry.endpoint === "/v1/workspaces" && "hasNextPage" in entry);
      assert.equal(workspaceProgress.hasNextPage, null);
      assert.equal(workspaceProgress.paginationStatus, "unknown");
      assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|paginationComplete|totalSoFar|"taskCount"/);
    }
  }
});

test("unknown workspace pagination cannot confirm missing or ambiguous explicit name/ID selection", async () => {
  for (const explicit of [false, true]) {
    for (const items of [[], [workspace("a"), workspace("b")], [workspace("duplicate"), workspace("duplicate")]]) {
      const h = harness([{ workspaces: items }], { MOTION_API_KEY: KEY,
        ...(explicit ? { MOTION_WORKSPACE_ID: items.length ? "duplicate" : "PRIVATE missing ID" } : { MOTION_WORKSPACE_NAME: "My Private Workspace" }) });
      assert.equal(await h.run(), 1);
      assert.equal(h.calls.length, 1);
      assert.match(h.errors[0]!, /selection cannot be confirmed because pagination metadata is absent/);
      assert.match(h.errors[0]!, /does not establish that the workspace does not exist/);
      assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|"result"/);
    }
  }
});

test("tasks without metadata report only observed count and unknown total, including zero", async () => {
  for (const items of [[], [{ id: "PRIVATE ID", name: "PRIVATE title", description: KEY }]]) {
    const h = harness([page("workspaces", [workspace()]), { tasks: items }]);
    assert.equal(await h.run(), 0);
    const result = JSON.parse(h.output.at(-1)!);
    assert.equal(result.observedTaskCount, items.length);
    assert.equal(result.totalTaskCount, null);
    assert.equal(result.taskPaginationStatus, "unknown");
    assert.equal(result.workspacePaginationStatus, "complete");
    assert.equal(result.paginationStatus, "unknown");
    assert.equal(result.result, "partial");
    assert.equal(result.paginationComplete, undefined);
    assert.doesNotMatch(h.output.join("\n"), /PRIVATE|synthetic-test-key|"taskCount"|"paginationStatus":"complete".*"observedTaskCount"/);
  }
});

test("metadata disappearance on a later page stops with accumulated observations, not a verified total", async () => {
  for (const endpoint of ["workspaces", "tasks"] as const) {
    const responses = endpoint === "workspaces" ? [
      page("workspaces", [], { nextCursor: "PRIVATE cursor" }),
      { workspaces: [workspace()] }, page("tasks", []),
    ] : [
      page("workspaces", [workspace()]), page("tasks", [{ id: "a" }], { nextCursor: "PRIVATE cursor" }),
      { tasks: [{ id: "b" }] },
    ];
    const h = harness(responses);
    assert.equal(await h.run(), 0);
    assert.equal(h.calls.length, 4);
    const result = JSON.parse(h.output.at(-1)!);
    assert.equal(result.paginationStatus, "unknown");
    assert.equal(result[endpoint === "tasks" ? "taskPaginationStatus" : "workspacePaginationStatus"], "unknown");
    assert.equal(result.observedTaskCount, endpoint === "tasks" ? 2 : 0);
    assert.equal(result.totalTaskCount, endpoint === "tasks" ? null : 0);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key/);
  }
});

test("missing metadata does not bypass item validation or leak malformed response values", async () => {
  for (const [endpoint, item] of [["workspaces", { ...workspace(), statuses: ["PRIVATE status"] }], ["tasks", { id: { PRIVATE: KEY }, description: "PRIVATE title" }]] as const) {
    const body = { [endpoint]: [item], "PRIVATE-property": KEY, nextCursor: "PRIVATE top-level cursor" };
    const h = harness(endpoint === "tasks" ? [page("workspaces", [workspace()]), body] : [body]);
    assert.equal(await h.run(), 1);
    assert.match(h.errors[0]!, /Invalid API response/);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|synthetic-test-key|"result"/);
  }
});

test("summary workspace identity without enrichment permits task reads while metadata stays unknown", async () => {
  const summary = { id: "api-workspace-id", name: "My Private Workspace", teamId: "PRIVATE team", type: "PRIVATE type" };
  assert.deepEqual(parseWorkspace(summary), { ...summary, statusCount: null, labelCount: null });
  const h = harness([{ workspaces: [summary] }, { tasks: [{ id: "PRIVATE task ID", description: "PRIVATE task content" }] }]);
  assert.equal(await h.run(), 0);
  assert.equal(h.calls.length, 3); // Dedicated statuses GET, not speculative workspace expansion.
  assert.equal(h.calls[1]!.url.pathname, "/v1/tasks");
  const result = JSON.parse(h.output.at(-1)!);
  assert.equal(result.workspace.statusCount, 1);
  assert.equal(result.workspace.labelCount, null);
  assert.equal(result.workspace.statusesAvailability, "available");
  assert.equal(result.workspace.labelsAvailability, "unavailable");
  assert.equal(result.workspacePaginationStatus, "unknown");
  assert.equal(result.taskPaginationStatus, "unknown");
  assert.equal(result.paginationStatus, "unknown");
  assert.equal(result.totalTaskCount, null);
  assert.doesNotMatch(h.output.join("\n"), /PRIVATE|synthetic-test-key/);
  for (const diagnostic of h.output.map((line) => JSON.parse(line)).filter((entry) => entry.event === "response-shape")) {
    assert.doesNotMatch(JSON.stringify(diagnostic), /api-workspace-id|My Private Workspace|teamId|statusCount|description/);
  }
});

test("workspace enrichment is optional independently, but present arrays and items are validated", () => {
  const { labels: _labels, statuses: _statuses, ...identity } = workspace();
  assert.equal(parseWorkspace({ ...identity, labels: [] }).statusCount, null);
  assert.equal(parseWorkspace({ ...identity, statuses: [] }).labelCount, null);
  assert.equal(parseWorkspace({ ...identity, statuses: [] }).statusCount, 0);
  assert.equal(parseWorkspace({ ...identity, labels: [{}] }).labelCount, 1);
  assert.equal(parseWorkspace({ ...identity, statuses: [{}] }).statusCount, 1);
  for (const field of ["labels", "statuses"] as const) {
    for (const value of [undefined, null, {}, "PRIVATE", false, 1]) {
      assert.throws(() => parseWorkspace({ ...identity, [field]: value }), {
        message: `Invalid API response for /v1/workspaces at $.workspaces[0].${field}: expected array; received ${value === undefined ? "missing" : value === null ? "null" : typeof value}.`,
      });
    }
    for (const value of [null, [], "PRIVATE", false, 1]) {
      assert.throws(() => parseWorkspace({ ...identity, [field]: [value] }), PreflightError);
    }
  }
});

test("id name and type remain required non-empty strings without disclosing values", async () => {
  for (const field of ["id", "name", "type"]) {
    for (const value of [undefined, null, "", " ", [], { PRIVATE: "PRIVATE ID" }, false, 1]) {
      const item: Record<string, unknown> = { ...workspace(), [field]: value };
      if (value === undefined) delete item[field];
      const h = harness([{ workspaces: [item] }]);
      assert.equal(await h.run(), 1);
      assert.equal(h.calls.length, 1);
      assert.match(h.errors[0]!, new RegExp(`\\$\\.workspaces\\[0\\]\\.${field}: expected non-empty string`));
      assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|api-workspace-id|My Private Workspace|synthetic-test-key/);
    }
  }
});

test("teamId accepts explicit null or non-empty string without inferring type semantics", async () => {
  for (const teamId of [null, "PRIVATE team"]) {
    for (const type of ["opaque supplied type", "another supplied type"]) {
      const item = { id: "api-workspace-id", name: "My Private Workspace", teamId, type };
      assert.deepEqual(parseWorkspace(item), { ...item, statusCount: null, labelCount: null });
      const h = harness([{ workspaces: [item] }, { tasks: [{ id: "PRIVATE task" }] }]);
      assert.equal(await h.run(), 0);
      assert.equal(h.calls.length, 3);
      assert.equal(h.calls[1]!.url.pathname, "/v1/tasks");
      const result = JSON.parse(h.output.at(-1)!);
      assert.equal(result.workspacePaginationStatus, "unknown");
      assert.equal(result.taskPaginationStatus, "unknown");
      assert.equal(result.paginationStatus, "unknown");
      assert.equal(result.observedTaskCount, 1);
      assert.equal(result.totalTaskCount, null);
      assert.equal(result.workspace.statusesAvailability, "available");
      assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|opaque supplied type|another supplied type|teamId/);
    }
  }
});

test("teamId rejects missing undefined empty and wrong types with value-free nullable expectation", async () => {
  const values = [undefined, "", " ", 0, false, [], { PRIVATE: "PRIVATE team" }];
  for (const value of values) {
    const item: Record<string, unknown> = { ...workspace(), teamId: value };
    assert.throws(() => parseWorkspace(item), PreflightError);
    if (value === undefined) delete item.teamId;
    const h = harness([{ workspaces: [item] }]);
    assert.equal(await h.run(), 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.errors, [`Invalid API response for /v1/workspaces at $.workspaces[0].teamId: expected non-empty string or null; received ${value === undefined ? "missing" : Array.isArray(value) ? "array" : typeof value}.`]);
    assert.doesNotMatch([...h.output, ...h.errors].join("\n"), /PRIVATE|api-workspace-id|My Private Workspace|synthetic-test-key/);
  }
});

test("no selector never auto-selects even one observed workspace, with complete or unknown pagination", async () => {
  for (const body of [{ workspaces: [workspace()] }, page("workspaces", [workspace()])]) {
    for (const selectors of [{}, { MOTION_WORKSPACE_ID: " ", MOTION_WORKSPACE_NAME: " " }]) {
      const h = harness([body], { MOTION_API_KEY: KEY, ...selectors });
      assert.equal(await h.run(), 1);
      assert.equal(h.calls.length, 1);
      assert.match(h.errors[0]!, /No workspace selector configured/);
      assert.ok(h.output.some((line) => 'workspaces' in JSON.parse(line)));
    }
  }
});

test("explicit name is case-sensitive and exact; ID wins with no fallback on mismatch", async () => {
  const name = "Fixture API Name";
  for (const [id, configuredName, success] of [
    [undefined, name, true], ["", name, true], [undefined, name.toLowerCase(), false],
    [undefined, ` ${name} `, false], ["api-workspace-id", "Different name", true],
    ["PRIVATE unmatched ID", name, false],
  ] as const) {
    const h = harness([{ workspaces: [workspace("api-workspace-id", name)] }, { tasks: [] }], {
      MOTION_API_KEY: KEY, MOTION_WORKSPACE_ID: id, MOTION_WORKSPACE_NAME: configuredName,
    });
    assert.equal(await h.run(), success ? 0 : 1);
    assert.equal(h.calls.length, success ? 3 : 1);
    if (success) {
      assert.equal(JSON.parse(h.output.at(-1)!).paginationStatus, "unknown");
    } else {
      assert.match(h.errors[0]!, /pagination metadata is absent/);
      assert.match(h.errors[0]!, new RegExp(id ? "MOTION_WORKSPACE_ID" : "MOTION_WORKSPACE_NAME"));
      assert.doesNotMatch(h.errors.join("\n"), /PRIVATE|Fixture API Name|api-workspace-id/);
    }
  }
});

test("no structural diagnostic before successful JSON parse or for non-200 responses", async () => {
  for (const response of [new Response("PRIVATE invalid JSON"), new Response('{"meta":{}}', { status: 403 })]) {
    const h = harness([response]);
    assert.equal(await h.run(), 1);
    assert.ok(h.output.every((line) => !line.includes("response-shape")));
    assert.doesNotMatch(h.errors.join("\n"), /PRIVATE/);
  }
});
