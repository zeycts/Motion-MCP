const BASE_URL = "https://api.usemotion.com/v1/";
const MAX_PAGES = 100;

type Endpoint = "workspaces" | "tasks" | "statuses";
type JsonObject = Record<string, unknown>;
export type Fetch = typeof globalThis.fetch;
export type Log = (summary: unknown) => void;

export class PreflightError extends Error {}

/** Defense in depth for allowlisted summaries, not a license to log raw responses. */
export function redact(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === "string") {
    let result = value;
    for (const secret of secrets.filter(Boolean)) {
      for (const variant of new Set([secret, encodeURIComponent(secret)])) {
        result = result.split(variant).join("[REDACTED]");
      }
    }
    return result
      .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
      .replace(/((?:x-api-key|api[_-]?key|authorization|password|secret|token)\s*[=:]\s*)[^\s"',;]+/gi, "$1[REDACTED]")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      /authorization|cookie|api.?key|password|secret|token/i.test(key) ? "[REDACTED]" : redact(item, secrets),
    ]));
  }
  return value;
}

function shape(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Never expose arbitrary header text, property names, or nested response data. */
export function responseShape(value: unknown, contentType: string | null): {
  contentType: string;
  rootType: string;
  topLevelProperties: string[];
} {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  const allowedTypes = ["application/json", "application/problem+json", "text/html", "text/plain"];
  return {
    contentType: contentType === null ? "missing" : allowedTypes.includes(mediaType ?? "") ? mediaType! : "other",
    rootType: shape(value),
    topLevelProperties: shape(value) === "object"
      ? ["meta", "workspaces", "tasks"].filter((key) => Object.hasOwn(value as object, key)) : [],
  };
}

// Paths/expectations are built from fixed schema names and numeric indexes only.
function invalid(value: unknown, endpoint: Endpoint, path: string, expected: string): never {
  throw new PreflightError(`Invalid API response for /v1/${endpoint} at ${path}: expected ${expected}; received ${shape(value)}.`);
}

function object(value: unknown, endpoint: Endpoint, path: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(value, endpoint, path, "object");
  }
  return value as JsonObject;
}

function text(value: unknown, endpoint: Endpoint, path: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalid(value, endpoint, path, "non-empty string");
  }
  return value;
}

export interface Workspace {
  id: string;
  name: string;
  teamId: string | null;
  type: string;
  statusCount: number | null;
  labelCount: number | null;
}

function workspaceSummary(workspace: Workspace) {
  return { id: workspace.id, name: workspace.name,
    statusCount: workspace.statusCount, statusesAvailability: workspace.statusCount === null ? "unavailable" : "available",
    labelCount: workspace.labelCount, labelsAvailability: workspace.labelCount === null ? "unavailable" : "available" };
}

/** Validate only the documented subset consumed here; ignore extra fields. */
export function parsePage(value: unknown, endpoint: Endpoint): {
  items: unknown[];
  pageSize: number | undefined;
} & (
  | { nextCursor: string; paginationStatus: "in-progress" }
  | { nextCursor: undefined; paginationStatus: "complete" | "unknown" }
) {
  const body = object(value, endpoint, "$");
  // Only an absent own property is compatible; present null/undefined still fails.
  const meta = Object.hasOwn(body, "meta") ? object(body.meta, endpoint, "$.meta") : undefined;
  const items = body[endpoint];
  if (!Array.isArray(items)) invalid(items, endpoint, `$.${endpoint}`, "array");
  if (meta === undefined) return { items, nextCursor: undefined, pageSize: undefined, paginationStatus: "unknown" };
  if (meta.nextCursor !== undefined && (typeof meta.nextCursor !== "string" || !meta.nextCursor)) {
    invalid(meta.nextCursor, endpoint, "$.meta.nextCursor", "non-empty string or absent");
  }
  if (meta.pageSize !== undefined && (typeof meta.pageSize !== "number" || !Number.isSafeInteger(meta.pageSize) || meta.pageSize < 0)) {
    invalid(meta.pageSize, endpoint, "$.meta.pageSize", "non-negative safe integer or absent");
  }
  const pageSize = meta.pageSize as number | undefined;
  return meta.nextCursor === undefined
    ? { items, nextCursor: undefined, pageSize, paginationStatus: "complete" }
    : { items, nextCursor: meta.nextCursor as string, pageSize, paginationStatus: "in-progress" };
}

export function parseWorkspace(value: unknown, index = 0): Workspace {
  const path = `$.workspaces[${index}]`;
  const workspace = object(value, "workspaces", path);
  // Observed live discrepancy: explicit null is allowed, not omission or coercion.
  const teamId = workspace.teamId;
  if (teamId !== null && (typeof teamId !== "string" || !teamId.trim())) {
    invalid(teamId, "workspaces", `${path}.teamId`, "non-empty string or null");
  }
  const identity = {
    id: text(workspace.id, "workspaces", `${path}.id`),
    name: text(workspace.name, "workspaces", `${path}.name`),
    teamId,
    type: text(workspace.type, "workspaces", `${path}.type`),
  };
  let labelCount: number | null = null;
  if (Object.hasOwn(workspace, "labels")) {
    if (!Array.isArray(workspace.labels)) invalid(workspace.labels, "workspaces", `${path}.labels`, "array");
    // The official label item schema specifies object, but no child fields.
    workspace.labels.forEach((item: unknown, index: number) => { object(item, "workspaces", `${path}.labels[${index}]`); });
    labelCount = workspace.labels.length;
  }
  if (!Object.hasOwn(workspace, "statuses")) return { ...identity, statusCount: null, labelCount };
  if (!Array.isArray(workspace.statuses)) invalid(workspace.statuses, "workspaces", `${path}.statuses`, "array");
  workspace.statuses.forEach((item: unknown, statusIndex: number) => {
    const statusPath = `${path}.statuses[${statusIndex}]`;
    const status = object(item, "workspaces", statusPath);
    if (status.name !== undefined && typeof status.name !== "string") invalid(status.name, "workspaces", `${statusPath}.name`, "string or absent");
    for (const key of ["isDefaultStatus", "isResolvedStatus"]) {
      if (status[key] !== undefined && typeof status[key] !== "boolean") invalid(status[key], "workspaces", `${statusPath}.${key}`, "boolean or absent");
    }
  });
  return { ...identity, statusCount: workspace.statuses.length, labelCount };
}

/** Dedicated endpoint requires all documented fields; ignore extra fields and enum assumptions. */
export function parseStatusCount(value: unknown): number {
  if (!Array.isArray(value)) invalid(value, "statuses", "$", "array");
  value.forEach((item: unknown, index: number) => {
    const path = `$[${index}]`;
    const status = object(item, "statuses", path);
    text(status.name, "statuses", `${path}.name`);
    for (const field of ["isDefaultStatus", "isResolvedStatus"]) {
      if (typeof status[field] !== "boolean") invalid(status[field], "statuses", `${path}.${field}`, "boolean");
    }
  });
  return value.length;
}

export function parseTaskId(value: unknown, index = 0): string {
  const path = `$.tasks[${index}]`;
  return text(object(value, "tasks", path).id, "tasks", `${path}.id`);
}

export async function preflight(options: {
  env: Readonly<Record<string, string | undefined>>;
  fetch: Fetch;
  log: Log;
}): Promise<void> {
  const { env, fetch, log } = options;
  const key = env.MOTION_API_KEY ?? "";
  if (!key.trim()) throw new PreflightError("Set MOTION_API_KEY locally before running the preflight; never send it in chat.");
  if (key.trim() !== key || /[\r\n]/.test(key)) throw new PreflightError("MOTION_API_KEY contains invalid whitespace; correct it locally.");
  const emit = (summary: unknown) => log(redact(summary, [key]));

  async function request(endpoint: Endpoint, query: Record<string, string>, page?: number): Promise<unknown> {
      const url = new URL(endpoint, BASE_URL);
      for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: { "X-API-Key": key, Accept: "application/json" },
          redirect: "error", // Never forward the key to a redirected origin.
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new PreflightError(`GET /v1/${endpoint} failed: network, timeout, or redirect error (details suppressed).`);
      }
      emit({ endpoint: `/v1/${endpoint}`, httpStatus: response.status, page });
      if (response.status !== 200) {
        // Do not read error bodies, statusText, headers or request objects into logs.
        throw new PreflightError(`GET /v1/${endpoint} failed: HTTP ${response.status}. Check local credentials/permissions or API availability.`);
      }
      let body: unknown;
      try { body = await response.json(); }
      catch { throw new PreflightError(`GET /v1/${endpoint} returned unreadable JSON (details suppressed).`); }
      emit({ event: "response-shape", endpoint: `/v1/${endpoint}`, page,
        ...responseShape(body, response.headers.get("content-type")) });
      return body;
  }

  async function list(endpoint: Exclude<Endpoint, "statuses">, query: Record<string, string>, consume: (item: unknown, index: number) => void): Promise<{ observedCount: number; paginationStatus: "complete" | "unknown" }> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    let count = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await request(endpoint, { ...query, ...(cursor ? { cursor } : {}) }, page);
      const parsed = parsePage(body, endpoint);
      parsed.items.forEach(consume);
      count += parsed.items.length;
      emit({ endpoint: `/v1/${endpoint}`, page, returnedCount: parsed.items.length,
        pageSize: parsed.pageSize ?? null, observedCountSoFar: count,
        hasNextPage: parsed.paginationStatus === "unknown" ? null : parsed.nextCursor !== undefined,
        paginationStatus: parsed.paginationStatus });
      if (parsed.paginationStatus !== "in-progress") return { observedCount: count, paginationStatus: parsed.paginationStatus };
      if (seen.has(parsed.nextCursor)) throw new PreflightError(`GET /v1/${endpoint} returned a repeated cursor; pagination incomplete.`);
      seen.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }
    throw new PreflightError(`GET /v1/${endpoint} exceeded the ${MAX_PAGES}-page safety bound; pagination incomplete.`);
  }

  const workspaces: Workspace[] = [];
  const workspaceListing = await list("workspaces", {}, (item, index) => { workspaces.push(parseWorkspace(item, index)); });
  emit({ workspaces: workspaces.map(workspaceSummary), paginationStatus: workspaceListing.paginationStatus });
  const requestedId = env.MOTION_WORKSPACE_ID?.trim();
  const requestedName = env.MOTION_WORKSPACE_NAME;
  const hasName = requestedName !== undefined && requestedName.trim() !== "";
  if (!requestedId && !hasName) {
    throw new PreflightError("No workspace selector configured. Set MOTION_WORKSPACE_ID (preferred) or MOTION_WORKSPACE_NAME locally using the observed workspace list. No workspace was selected automatically.");
  }
  const selector = requestedId ? "MOTION_WORKSPACE_ID" : "MOTION_WORKSPACE_NAME";
  const matches = workspaces.filter((workspace) => requestedId ? workspace.id === requestedId : workspace.name === requestedName);
  if (matches.length !== 1) {
    if (workspaceListing.paginationStatus === "unknown") {
      throw new PreflightError(`${selector} selection cannot be confirmed because pagination metadata is absent; the observed workspaces have no unique match. This does not establish that the workspace does not exist.`);
    }
    throw new PreflightError(`${selector} did not uniquely match the observed workspaces. Check the selector locally; ID takes precedence over name.`);
  }
  const workspace = matches[0]!;
  const taskIds = new Set<string>();
  const taskListing = await list("tasks", { workspaceId: workspace.id, includeAllStatuses: "true" }, (item, index) => {
    const id = parseTaskId(item, index);
    if (taskIds.has(id)) throw new PreflightError("Duplicate task across pages; task count may be inconsistent. Try the read-only preflight again later.");
    taskIds.add(id);
    // Deliberately do not retain or log task titles, descriptions, emails, or dates.
  });
  workspace.statusCount = parseStatusCount(await request("statuses", { workspaceId: workspace.id }));
  emit({ endpoint: "/v1/statuses", statusCount: workspace.statusCount, statusesAvailability: "available" });
  const paginationStatus = workspaceListing.paginationStatus === "complete" && taskListing.paginationStatus === "complete" ? "complete" : "unknown";
  emit({ result: paginationStatus === "complete" ? "success" : "partial", workspace: workspaceSummary(workspace),
    observedTaskCount: taskListing.observedCount,
    totalTaskCount: taskListing.paginationStatus === "complete" ? taskListing.observedCount : null,
    paginationStatus, workspacePaginationStatus: workspaceListing.paginationStatus, taskPaginationStatus: taskListing.paginationStatus,
    note: "Task counts are scoped to the selected workspace, not the whole account. Null total means unknown; missing metadata prevents verification of pagination completeness." });
}

/** The only CLI error formatter: arbitrary thrown values never enter logs. */
export function safeError(error: unknown, key?: string): string {
  return redact(error instanceof PreflightError ? error.message : "Preflight failed unexpectedly (details suppressed).", key ? [key] : []) as string;
}

export async function runCli(options: {
  env: Readonly<Record<string, string | undefined>>;
  fetch: Fetch;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}): Promise<number> {
  try {
    await preflight({ ...options, log: (summary) => options.stdout(JSON.stringify(summary)) });
    return 0;
  } catch (error) {
    options.stderr(safeError(error, options.env.MOTION_API_KEY));
    return 1;
  }
}
