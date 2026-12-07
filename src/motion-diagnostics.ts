// Upstream error bodies are untrusted. Never return messages, values, headers or arbitrary identifiers.
export const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ITEMS = 8;
const UNKNOWN = "unknown_error_body";
const CODES = new Set([
  "VALIDATION_ERROR", "validation_error", "ValidationError", "BadRequestException", "BAD_REQUEST",
  "bad_request", "invalid_request", "invalid_request_error", "invalid_type", "invalid_value",
  "invalid_enum_value", "required", "too_small", "too_big", "unprocessable_entity",
  "rate_limit_exceeded", "authentication_error", "permission_denied", "not_found", "internal_error",
]);
// A regex alone would allow task IDs, names, and secrets. Require a fixed schema vocabulary too.
const FIELDS = new Set([
  "name", "workspaceId", "description", "priority", "status", "dueDate", "autoScheduled",
  "startDate", "deadlineType", "schedule", "duration", "projectId", "labels", "assigneeId",
  "cursor", "includeAllStatuses", "label", "taskId", "id",
]);
const WRAPPERS = new Set(["body", "query", "path"]);
type Obj = Record<string, unknown>;
function object(value: unknown): Obj | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : undefined;
}
function fieldPath(value: unknown): string | undefined {
  // Accept Joi/Zod/FastAPI arrays, dotted fields and Ajv JSON-pointer paths, never arbitrary paths.
  const parts: unknown[] = Array.isArray(value) ? value.slice(0, 5) : typeof value === "string" && value.length <= 128
    ? (value.startsWith("/") ? value.slice(1).split("/") : value.split(".")) : [];
  if (!parts.length || parts.length > 4) return undefined;
  if (typeof parts[0] === "string" && WRAPPERS.has(parts[0])) parts.shift();
  if (!parts.length || parts.some((part) => typeof part !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(part) || !FIELDS.has(part))) return undefined;
  return parts.join(".");
}

export function sanitizeMotionError(value: unknown): string {
  const root = object(value);
  if (!root) return UNKNOWN;
  const codes = new Set<string>();
  const fields = new Set<string>();
  let validation = false;
  function entry(item: Obj, issue = false) {
    for (const key of ["code", "type"]) {
      const code = item[key];
      if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) && CODES.has(code) && codes.size < MAX_ITEMS) codes.add(code);
    }
    for (const key of ["field", "param", "path", "loc", "instancePath", "property"]) {
      const field = fieldPath(item[key]);
      if (field && fields.size < MAX_ITEMS) { fields.add(field); if (issue) validation = true; }
    }
  }
  // Only these explicit envelopes; no recursive search through arbitrary response data.
  for (const envelope of [root, object(root.error)]) {
    if (!envelope) continue;
    entry(envelope);
    // Exact third-party-reported class-validator phrase only. Never echo or extract
    // substrings from messages; near matches and all other prose remain suppressed.
    const messages = Array.isArray(envelope.message) ? envelope.message.slice(0, MAX_ITEMS) : [envelope.message];
    if (messages.some((message) => message === "property workspaceId should not exist")) {
      if (codes.size < MAX_ITEMS) codes.add("forbidden_property");
      if (fields.size < MAX_ITEMS) fields.add("workspaceId");
      validation = true;
    }
    for (const key of ["errors", "issues", "details", "detail"]) {
      const issues = envelope[key];
      if (Array.isArray(issues)) {
        for (const item of issues.slice(0, MAX_ITEMS)) {
          const issue = object(item);
          if (issue) entry(issue, true); // message/detail/input/received/ctx are never examined.
        }
      } else if (key === "errors" && object(issues)) {
        for (const name of Object.keys(issues as Obj).slice(0, MAX_ITEMS)) {
          const field = fieldPath(name);
          if (field && fields.size < MAX_ITEMS) { fields.add(field); validation = true; }
        }
      }
    }
  }
  if (!codes.size && !fields.size) return UNKNOWN;
  return JSON.stringify({ category: validation ? "validation_error" : "upstream_error", ...(codes.size ? { codes: [...codes].sort() } : {}), ...(fields.size ? { fields: [...fields].sort() } : {}) });
}

const ROOT_KEYS = ["error", "errors", "message", "detail", "details", "issues", "code", "type", "statusCode", "status", "field", "param", "path", "loc", "instancePath", "property"] as const;
type ReadState = "complete" | "empty" | "invalid_json" | "over_limit" | "aborted" | "unreadable" | "unavailable";
function contentTypeCategory(response: Response): string {
  const value = response.headers.get("content-type");
  if (value === null) return "missing";
  if (value.length > 256) return "other";
  const media = value.split(";", 1)[0]!.trim().toLowerCase();
  switch (media) {
    case "application/json": return "json";
    case "application/problem+json": return "problem_json";
    case "text/plain": return "text";
    case "text/html": return "html";
    default: return "other";
  }
}
function sizeBucket(size: number | undefined): string {
  if (size === undefined) return "not_read";
  if (size === 0) return "empty";
  if (size <= 256) return "1-256";
  if (size <= 1024) return "257-1024";
  if (size <= 4096) return "1025-4096";
  return size <= MAX_ERROR_BYTES ? "4097-16384" : "over_limit";
}

export async function readMotionError(response: Response, signal: AbortSignal): Promise<string> {
  const contentType = contentTypeCategory(response);
  function report(state: ReadState, size?: number, value?: unknown): string {
    const parsed = state === "complete";
    const safe = parsed ? sanitizeMotionError(value) : UNKNOWN;
    const root = parsed ? object(value) : undefined;
    const jsonRootType = !parsed ? "unparsed" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    // Fixed key vocabulary only. Never emit arbitrary keys, header values, exact
    // lengths, Content-Length claims, JSON strings/numbers, or exception messages.
    return JSON.stringify({ ...(safe === UNKNOWN ? { category: UNKNOWN } : JSON.parse(safe) as Obj),
      evidence: { contentType, sizeBucket: sizeBucket(size), readState: state, jsonRootType,
        ...(root ? { rootFields: ROOT_KEYS.filter((key) => Object.hasOwn(root, key)) } : {}) } });
  }
  if (!response.body || signal.aborted) {
    void response.body?.cancel().catch(() => {});
    return signal.aborted ? report("aborted") : report("empty", 0);
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try { reader = response.body.getReader(); }
  catch { return report("unavailable"); }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("error-body timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  let complete = false;
  try {
    while (true) {
      const part = await Promise.race([reader.read(), aborted]);
      if (part.done) { complete = true; break; }
      size += part.value.byteLength;
      if (size > MAX_ERROR_BYTES) return report("over_limit", size);
      chunks.push(part.value);
    }
    if (size === 0) return report("empty", 0);
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
    catch { return report("invalid_json", size); }
    return report("complete", size, value);
  } catch { return report(signal.aborted ? "aborted" : "unreadable", size); }
  finally {
    signal.removeEventListener("abort", onAbort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
