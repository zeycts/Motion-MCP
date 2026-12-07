import * as z from "zod/v4";
import { parsePage, parseWorkspace, parseStatusCount, redact, type Fetch } from "./preflight.ts";
import { readMotionError } from "./motion-diagnostics.ts";

export class MotionError extends Error {}
export class MotionWriteUnverified extends MotionError {
  readonly taskId: string | undefined;
  constructor(message: string, taskId?: string) {
    super(message);
    this.taskId = taskId;
  }
}
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const idSchema = z.string().min(1).max(256).regex(/^[^\s\x00-\x1f\x7f/\\?#]+$/).refine((id) => id !== "." && id !== "..");
const nameSchema = z.string().min(1).max(1000).refine((s) => !!s.trim());
const prioritySchema = z.enum(["ASAP", "HIGH", "MEDIUM", "LOW"]);
const fields = { name: nameSchema.optional(), description: z.string().max(16000).optional(), priority: prioritySchema.optional() };
export const emptySchema = z.strictObject({});
export const getSchema = z.strictObject({ taskId: idSchema });
export const listSchema = z.strictObject({ cursor: z.string().min(1).max(2048).optional(), maxPages: z.number().int().min(1).max(10).default(1) });
export const createSchema = z.strictObject({ ...fields, name: nameSchema, statusName: nameSchema, confirm: z.literal(true) });
export const updateSchema = z.strictObject({ taskId: idSchema, changes: z.strictObject(fields).refine((v) => Object.values(v).some((item) => item !== undefined)), confirm: z.literal(true) });
export const completeSchema = z.strictObject({ taskId: idSchema, statusName: nameSchema, confirm: z.literal(true) });
export type ServerConfig = { apiKey: string; workspaceId: string; authToken: string };

export function loadServerConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const apiKey = env.MOTION_API_KEY ?? "";
  const workspaceId = env.MOTION_WORKSPACE_ID ?? "";
  const authToken = env.MOTION_MCP_AUTH_TOKEN ?? "";
  if (!apiKey || apiKey.trim() !== apiKey || /[\x00-\x20\x7f]/.test(apiKey) || apiKey.length > 4096 ||
      !idSchema.safeParse(workspaceId).success || !/^[A-Za-z0-9._~+\/-]{32,4096}$/.test(authToken) || apiKey === authToken) {
    throw new MotionError("Set valid MOTION_API_KEY, MOTION_WORKSPACE_ID and a distinct 32+ character MOTION_MCP_AUTH_TOKEN locally. Values are never printed.");
  }
  return { apiKey, workspaceId, authToken };
}

type Obj = Record<string, unknown>;
const scheduleTimes = ["dueDate", "scheduledStart", "scheduledEnd"] as const;
type TaskEvidence = Record<(typeof scheduleTimes)[number], string | null | undefined> & {
  priority: z.infer<typeof prioritySchema> | undefined;
  schedulingIssue: boolean | undefined;
};
type TaskState = Partial<TaskEvidence> & { name: string; statusName: string; description?: string | undefined };

function matchesTaskState(actual: TaskState, expected: TaskState): boolean {
  return (Object.keys(expected) as Array<keyof TaskState>).every((field) => actual[field] === expected[field]);
}

function hasUnsupportedDottedToken(text: string): boolean {
  return text.split(" ").some((word) => {
    // Ignore surrounding punctuation for classification only. The read-back
    // comparison still requires the original punctuation to match.
    const token = word.replace(/^["'’(]+|[,"'’!?)]+$/g, "");
    const core = token.replace(/\.$/, "").replace(/[,"'’!?)]+$/, "");
    if (!core.includes(".")) return false;

    if (token.endsWith(".") && /^(?:e\.g|i\.e|a\.m|p\.m|U\.S(?:\.A)?|U\.K)$/i.test(core)) return false;

    // Accept numeric version segments, but keep an unprefixed four-part
    // numeric token ambiguous because it can be an IPv4 address.
    return !/^[vV]?\d+[A-Za-z]?(?:\.\d+)+$/.test(core) || /^\d+(?:\.\d+){3}$/.test(core);
  });
}

function matchesRequestedDescription(actual: string | undefined, requested: string): boolean {
  if (actual === requested) return true;
  // Limit conversion to single-line prose. The character allowlist excludes
  // explicit URLs and emails. The starting pattern excludes ordered lists.
  if (actual === undefined || !/^(?:\p{L}|\d+[A-Za-z]?\.\d)/u.test(requested) ||
      /[^\p{L}\p{M}\p{N} .,!?'’"()&-]| {2}| $/u.test(requested) || hasUnsupportedDottedToken(requested)) return false;

  const paragraph = actual.endsWith("\n") ? actual.slice(0, -1) : actual;
  if (!paragraph.startsWith("<p>") || !paragraph.endsWith("</p>")) return false;
  const text = paragraph.slice(3, -4).replace(/&(?:amp|quot|apos|#34|#38|#39|#[xX](?:22|26|27));|[<>&]/g, (token) => {
    switch (token.toLowerCase()) {
      case "&amp;": case "&#38;": case "&#x26;": return "&";
      case "&quot;": case "&#34;": case "&#x22;": return '"';
      case "&apos;": case "&#39;": case "&#x27;": return "'";
      default: return "\0"; // Literal markup and unsupported references can never match the allowed prose.
    }
  });
  return text === requested;
}

function obj(value: unknown): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MotionError("Motion returned an invalid object (contents suppressed).");
  return value as Obj;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new MotionError("Motion returned a missing or invalid string (contents suppressed).");
  return value;
}
const AMBIGUOUS = " Write outcome may be ambiguous; do not retry automatically. Reconcile manually using read tools before any new confirmed write.";

export class MotionClient {
  readonly config: Readonly<ServerConfig>;
  private readonly fetcher: Fetch;
  constructor(config: ServerConfig, fetcher: Fetch = globalThis.fetch) {
    // Revalidate injected config too; never allow bypassing fixed-workspace binding.
    this.config = Object.freeze(loadServerConfig({ MOTION_API_KEY: config.apiKey, MOTION_WORKSPACE_ID: config.workspaceId, MOTION_MCP_AUTH_TOKEN: config.authToken }));
    this.fetcher = fetcher;
  }

  safe(value: unknown): unknown { return redact(value, [this.config.apiKey, this.config.authToken]); }

  private async request(path: string, query: Record<string, string> = {}, method: "GET" | "POST" | "PATCH" = "GET", body?: Obj): Promise<unknown> {
    const url = new URL(`https://api.usemotion.com/v1/${path}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const writing = method !== "GET";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const ambiguous = writing ? AMBIGUOUS : "";
    try {
      const response = await this.fetcher(url, {
        method, headers: { "X-API-Key": this.config.apiKey, Accept: "application/json", ...(writing ? { "Content-Type": "application/json" } : {}) },
        redirect: "error", signal: controller.signal, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      controller.signal.throwIfAborted();
      // Motion docs list 200; user-live POST creation also returned 201 and was
      // read-back verified. Accept that observed compatibility only for creation.
      if (response.status !== 200 && !(method === "POST" && path === "tasks" && response.status === 201)) {
        // Read once, with a small byte cap and the same request deadline. Only fixed
        // diagnostic vocabulary leaves the parser; never messages/values/headers/IDs.
        const diagnostic = await readMotionError(response, controller.signal);
        if (response.status === 429) throw new MotionError(`Motion rate limited the request (HTTP 429). No retry was attempted. Diagnostic: ${diagnostic}.` + ambiguous);
        throw new MotionError(`Motion request failed: HTTP ${response.status}. Diagnostic: ${diagnostic}.` + ambiguous);
      }
      if (!response.body) throw new MotionError("Motion returned an empty response." + ambiguous);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      // A mock must honor abort too; race body reads so timeout covers slow bodies.
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => { reject(new MotionError("Motion request timed out." + ambiguous)); void reader.cancel().catch(() => {}); }, { once: true });
      });
      try {
        while (true) {
          const part = await Promise.race([reader.read(), aborted]);
          if (part.done) break;
          size += part.value.byteLength;
          if (size > MAX_RESPONSE_BYTES) { void reader.cancel().catch(() => {}); throw new MotionError("Motion response exceeded the size limit." + ambiguous); }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
      catch { throw new MotionError("Motion returned unreadable JSON (contents suppressed)." + ambiguous); }
    } catch (error) {
      if (error instanceof MotionError) throw error;
      throw new MotionError("Motion request failed: network, timeout or redirect error (details suppressed)." + ambiguous);
    } finally { clearTimeout(timeout); }
  }

  private taskIdentity(task: Obj, expectedId?: string) {
    // Check membership before using even the returned ID for reconciliation.
    if (obj(task.workspace).id !== this.config.workspaceId) throw new MotionError("Task is outside the configured workspace or its membership cannot be verified.");
    const parsedId = idSchema.safeParse(task.id);
    if (!parsedId.success || /[\uD800-\uDFFF]/u.test(parsedId.data)) throw new MotionError("Motion returned an invalid task identity.");
    const id = parsedId.data;
    if (expectedId !== undefined && id !== expectedId) throw new MotionError("Motion returned a mismatched task identity.");
    return id;
  }

  private task(value: unknown, expectedId?: string) {
    const task = obj(value);
    const id = this.taskIdentity(task, expectedId);
    const name = string(task.name);
    const statusName = string(obj(task.status).name);
    if (task.description !== undefined && typeof task.description !== "string") throw new MotionError("Motion returned an invalid task description.");
    // Optional for compatibility with older/partial responses; never infer absent times.
    // Only these task-level datetime fields are allowed (not nested project/user data).
    const timestamps: Partial<Record<"createdTime" | "updatedTime" | "lastInteractedTime", string>> = {};
    for (const field of ["createdTime", "updatedTime", "lastInteractedTime"] as const) {
      if (task[field] === undefined) continue;
      const parsed = z.iso.datetime({ offset: true }).safeParse(task[field]);
      if (!parsed.success) throw new MotionError("Motion returned an invalid task timestamp (contents suppressed).");
      timestamps[field] = parsed.data;
    }
    return { id, name, statusName, ...(task.description !== undefined ? { description: task.description as string } : {}), ...timestamps };
  }

  async workspace() {
    let cursor: string | undefined;
    const seen = new Set<string>();
    const matches: ReturnType<typeof parseWorkspace>[] = [];
    for (let page = 0; page < 100; page++) {
      const parsed = parsePage(await this.request("workspaces", cursor ? { cursor } : {}), "workspaces");
      for (const [index, item] of parsed.items.entries()) {
        const workspace = parseWorkspace(item, index);
        if (workspace.id === this.config.workspaceId) matches.push(workspace);
      }
      if (parsed.paginationStatus !== "in-progress") {
        if (matches.length !== 1) throw new MotionError("Configured workspace has no unique observed match; unknown pagination does not establish global absence.");
        return { id: matches[0]!.id, name: matches[0]!.name, workspacePaginationStatus: parsed.paginationStatus };
      }
      if (seen.has(parsed.nextCursor)) throw new MotionError("Motion repeated a workspace cursor; inventory completeness cannot be confirmed.");
      seen.add(parsed.nextCursor); cursor = parsed.nextCursor;
    }
    throw new MotionError("Workspace pagination exceeded the safety bound.");
  }

  async statuses() {
    const body = await this.request("statuses", { workspaceId: this.config.workspaceId });
    parseStatusCount(body);
    return (body as Obj[]).map((status) => ({ name: status.name as string, isDefaultStatus: status.isDefaultStatus as boolean, isResolvedStatus: status.isResolvedStatus as boolean }));
  }

  async list(input: z.input<typeof listSchema>) {
    const { cursor: initial, maxPages } = listSchema.parse(input);
    let cursor = initial;
    const cursors = new Set(initial ? [initial] : []);
    const ids = new Set<string>();
    const tasks: ReturnType<MotionClient["task"]>[] = [];
    for (let page = 0; page < maxPages; page++) {
      const parsed = parsePage(await this.request("tasks", { workspaceId: this.config.workspaceId, includeAllStatuses: "true", ...(cursor ? { cursor } : {}) }), "tasks");
      for (const item of parsed.items) {
        const task = this.task(item);
        if (ids.has(task.id)) throw new MotionError("Motion returned duplicate tasks; pagination is inconsistent.");
        ids.add(task.id); tasks.push(task);
        if (tasks.length > 1000) throw new MotionError("Task result exceeded the safety bound; request fewer pages.");
      }
      if (parsed.paginationStatus !== "in-progress") return { tasks, observedTaskCount: tasks.length, nextCursor: null, paginationStatus: parsed.paginationStatus, scope: "configured-workspace traversal starting at supplied cursor" };
      if (cursors.has(parsed.nextCursor)) throw new MotionError("Motion repeated a task cursor; pagination is incomplete.");
      cursors.add(parsed.nextCursor); cursor = parsed.nextCursor;
    }
    return { tasks, observedTaskCount: tasks.length, nextCursor: cursor!, paginationStatus: "in-progress", scope: "configured-workspace traversal starting at supplied cursor" };
  }

  private async readTask(taskId: string) {
    idSchema.parse(taskId);
    const raw = obj(await this.request(`tasks/${encodeURIComponent(taskId)}`));
    const task = this.task(raw, taskId); // Membership/identity precede any extra evidence.
    const evidence: TaskEvidence = {
      priority: raw.priority === undefined ? undefined : prioritySchema.parse(raw.priority),
      schedulingIssue: raw.schedulingIssue === undefined ? undefined : z.boolean().parse(raw.schedulingIssue),
      dueDate: undefined,
      scheduledStart: undefined,
      scheduledEnd: undefined,
    };
    for (const field of scheduleTimes) {
      const time = raw[field];
      evidence[field] = time === null || time === undefined ? time : z.iso.datetime({ offset: true }).parse(time);
    }
    const state: TaskState = { ...evidence, name: task.name, statusName: task.statusName, description: task.description };
    return { task, state };
  }

  async get(taskId: string) {
    const { task, state: { priority, schedulingIssue, dueDate, scheduledStart, scheduledEnd } } = await this.readTask(taskId);
    // Preserve the read projection. Missing/null times do not establish scheduling state.
    return { ...task, ...(priority !== undefined ? { priority } : {}), ...(schedulingIssue !== undefined ? { schedulingIssue } : {}),
      ...(dueDate != null ? { dueDate } : {}), ...(scheduledStart != null ? { scheduledStart } : {}), ...(scheduledEnd != null ? { scheduledEnd } : {}) };
  }

  private async status(name: string, resolved: boolean) {
    const matches = (await this.statuses()).filter((status) => status.name === name);
    if (matches.length !== 1 || (resolved && matches[0]!.isResolvedStatus !== true)) throw new MotionError("Target status is not a unique permitted workspace status; completion requires an explicitly resolved status.");
  }

  private async preparePatch(taskId: string, resolvedStatus?: string) {
    const before = await this.readTask(taskId);
    await this.status(resolvedStatus ?? before.task.statusName, resolvedStatus !== undefined);
    // Recheck membership and observed state after the status request, as close to PATCH as possible.
    const current = await this.readTask(taskId);
    if (current.task.updatedTime !== before.task.updatedTime || !matchesTaskState(current.state, before.state)) {
      throw new MotionError("Task changed during preparation. No write was sent. Read the current task before confirming a new write.");
    }
    return current;
  }

  private async write(path: string, method: "POST" | "PATCH", body: Obj, expected: TaskState, taskId?: string, descriptionWasSupplied = false) {
    let result: unknown;
    try {
      result = await this.request(path, {}, method, body);
    } catch (error) {
      if (error instanceof MotionError) throw new MotionWriteUnverified(error.message, taskId);
      throw error;
    }
    try {
      const acknowledgement = obj(result);
      taskId = this.taskIdentity(acknowledgement, taskId);
      if (obj(acknowledgement.status).name !== expected.statusName) throw new MotionError("Write response status did not match.");
    } catch {
      throw new MotionWriteUnverified("Motion write returned an invalid or unverified task response." + AMBIGUOUS, taskId);
    }

    let observed: Awaited<ReturnType<MotionClient["readTask"]>>;
    try {
      observed = await this.readTask(taskId);
    } catch {
      throw new MotionWriteUnverified("Motion accepted the write request, but the independent task read-back could not be verified." + AMBIGUOUS, taskId);
    }
    const { description, ...otherFields } = expected;
    const verifyDescription = descriptionWasSupplied && description !== undefined;
    if (verifyDescription && !matchesRequestedDescription(observed.state.description, description)) {
      throw new MotionWriteUnverified("Motion accepted the write request, but the task read-back did not match the requested description or returned an unsupported representation." + AMBIGUOUS, taskId);
    }
    if (!matchesTaskState(observed.state, verifyDescription ? otherFields : expected)) {
      throw new MotionWriteUnverified("Motion accepted the write request, but the task read-back did not match the requested and preserved fields." + AMBIGUOUS, taskId);
    }
    return observed.task;
  }

  async create(input: z.input<typeof createSchema>) {
    const { name, description, priority, statusName } = createSchema.parse(input);
    await this.status(statusName, false);
    const supplied = { ...(description !== undefined ? { description } : {}), ...(priority !== undefined ? { priority } : {}) };
    // Motion receives this setting, but GET does not verify the final auto-scheduling state.
    return this.write("tasks", "POST", { name, ...supplied, workspaceId: this.config.workspaceId, status: statusName, autoScheduled: null },
      { name, ...supplied, statusName }, undefined, description !== undefined);
  }

  async update(input: z.input<typeof updateSchema>) {
    const { taskId, changes } = updateSchema.parse(input);
    const { state } = await this.preparePatch(taskId);
    const name = changes.name ?? state.name;
    const { description, priority } = changes;
    const supplied = { ...(description !== undefined ? { description } : {}), ...(priority !== undefined ? { priority } : {}) };
    // Keep the locally evidenced PATCH shape. Omitting name/status is not live-verified.
    return this.write(`tasks/${encodeURIComponent(taskId)}`, "PATCH", { name, status: state.statusName, ...supplied },
      { ...state, name, ...supplied }, taskId, description !== undefined);
  }

  async complete(input: z.input<typeof completeSchema>) {
    const { taskId, statusName } = completeSchema.parse(input);
    const { state: { name, description, priority } } = await this.preparePatch(taskId, statusName);
    // Completing a task may change observed schedule dates. Verify identity, status and task fields.
    return this.write(`tasks/${encodeURIComponent(taskId)}`, "PATCH", { name, status: statusName },
      { name, statusName, description, priority }, taskId);
  }
}
