# Architecture

Motion-MCP is a TypeScript server that exposes a small set of workspace-bound Motion operations to a compatible local MCP client. The client sends tool calls over Streamable HTTP. The server validates requests, translates them into Motion REST operations, and verifies task writes with an independent GET.

```mermaid
flowchart LR
    Client["AI assistant / MCP client"] -->|"Streamable HTTP, Bearer header"| Http["Node HTTP adapter and request gate"]
    Start["Server startup and configuration"] --> Http
    Http -->|"Admitted MCP request"| Tools["MCP tool registration and schemas"]
    Tools -->|"Workspace-bound operation"| Mc["Motion API client"]
    Mc -->|"HTTPS, X-API-Key"| Api["Motion REST API"]
    Api -->|"Bounded response or write read-back"| Mc
    Mc -->|"Projected result or sanitized error"| Tools
    Tools --> Http
    Http -->|"MCP JSON response"| Client
```

## Components

| Module | Responsibility |
| --- | --- |
| [`src/server.ts`](../src/server.ts) | Loads and validates configuration at startup, listens on `127.0.0.1:3000`, and closes the server on SIGINT or SIGTERM. |
| [`src/http-server.ts`](../src/http-server.ts) | Connects Node HTTP to the SDK’s stateless Streamable HTTP handler. Enforces the `/mcp` path, localhost Host and Origin rules, bearer authentication, POST-only requests, body size, and admission limits. |
| [`src/mcp-server.ts`](../src/mcp-server.ts) | Registers the seven tools, advertises input schemas and annotations, sanitizes client-facing validation errors, and packages results. |
| [`src/motion-client.ts`](../src/motion-client.ts) | Sends bounded HTTPS requests, scopes operations to the configured workspace, validates and projects task data, and verifies writes. |
| [`src/motion-diagnostics.ts`](../src/motion-diagnostics.ts) | Reads bounded error bodies and emits allowlisted diagnostic categories, codes, fields, and shape evidence. |
| [`src/cli.ts`](../src/cli.ts) and [`src/preflight.ts`](../src/preflight.ts) | Provide the separate GET-only smoke command and shared parsers for workspace, status, and pagination data, plus redaction helpers. |

## Request lifecycle and reads

1. The Node adapter checks Host, Origin, path, bearer, method, and relevant request headers before admitting a body. The endpoint applies its request guards before handing the request to the SDK. The adapter and SDK cap request bodies at 64 KiB. The Node adapter admits up to 16 concurrent authorized exchanges before buffering.
2. The SDK handler uses a fresh MCP server per request in stateless JSON mode. The Standard Schema wrapper preserves the Zod input schema and replaces argument-validation details with fixed guidance, including for unknown fields.
3. The selected tool invokes the Motion client. The client sends the Motion key to the fixed HTTPS API origin, rejects redirects, and uses a 15-second per-request deadline and a 1 MiB successful-response limit. Error diagnostics inspect at most 16 KiB and retain only allowlisted evidence.
4. The client validates the response before returning a projection. Task results require matching workspace membership. Individual reads also require the requested ID. The MCP layer redacts known credential values and packages a successful result as JSON text plus structured content.

The read tools call the following Motion paths under `/v1`.

| Tool | Upstream operation |
| --- | --- |
| `motion_workspace` | `GET /workspaces`. Follows cursors up to the 100-page safety bound and requires one observed match for the configured ID. Returns its name, ID, and inventory pagination state. |
| `motion_statuses` | `GET /statuses?workspaceId=…`. Projects names and default and resolved flags from the validated status array. |
| `motion_list_tasks` | `GET /tasks?workspaceId=…&includeAllStatuses=true` with optional cursor. Checks workspace membership for each task and detects duplicate task IDs and repeated cursors within a call. |
| `motion_get_task` | `GET /tasks/{id}`. Projects task fields plus available priority and scheduling evidence after verifying ID and workspace. |

Task listing preserves API order. Missing pagination metadata makes completeness unknown, even if the return value has no next cursor. The call limit is 1–10 pages and at most 1,000 tasks. A traversal that starts from a cursor covers only that suffix. A workspace-wide recency claim requires a complete traversal from the start and the chosen timestamp on every observed task. A traversal is not an atomic snapshot. [Motion task listing](https://docs.usemotion.com/api-reference/tasks/list/)

## Write lifecycle

```mermaid
sequenceDiagram
    participant C as MCP client
    participant S as HTTP gate and MCP tool
    participant M as Motion API client
    participant A as Motion REST API

    C->>S: Authenticated tool call with confirm true
    S->>M: Validated write arguments
    alt Create
        M->>A: GET workspace statuses
        A-->>M: Status names and flags
    else Update or Complete
        M->>A: GET task by ID
        A-->>M: Task snapshot
        M->>A: GET workspace statuses
        A-->>M: Status names and flags
        M->>A: GET task by ID again
        A-->>M: Fresh task snapshot
    end
    alt Pre-write checks fail
        M-->>S: Validation or precondition error
        S-->>C: Tool error
    else Pre-write checks pass
        M->>A: POST new task or PATCH existing task once
        A-->>M: Acknowledgement or failure
        opt Valid acknowledgement
            M->>A: Independent GET by task ID
            A-->>M: Task state
        end
        alt Read-back confirms expected state
            M-->>S: Verified task projection
            S-->>C: MCP success
        else Dispatched write cannot be verified
            M-->>S: Reconciliation required
            S-->>C: MCP error with task ID when available
        end
    end
```

Create requires a unique exact status name in the configured workspace and sends the workspace ID and `autoScheduled: null`. Update checks that the current status is uniquely recognized, retains it in PATCH, sends the requested name or fresh name, and includes description and priority only when supplied. Complete requires a unique name flagged as resolved by status discovery and PATCHes the fresh name and requested status. The second pre-PATCH GET checks identity, membership, the observed task fields, and the returned `updatedTime` for changes since the first read.

The mutation response must contain a valid task ID, matching workspace, and expected status. PATCH also requires the expected task ID. The independent GET then verifies identity, workspace, and the operation-specific fields.

| Operation | Fields verified after the write |
| --- | --- |
| Create | Name, status, and any supplied description and priority. |
| Update | Expected name, status, description, and priority, plus unchanged observed due date, scheduled start and end, and scheduling issue flag. |
| Complete | Expected resolved status and preserved name, description, and priority. The verifier permits scheduling evidence to change. |

A supplied description can match an approved representation of the same text. Description preservation uses exact comparison. The tool’s completion success check uses status. The live acceptance harness separately checked Motion’s completion flag and timestamp. [Description and completion compatibility evidence](api-compatibility.md)

The server makes one write attempt. A network failure, unusable acknowledgement, or failed read-back can leave the result ambiguous. The client returns an MCP error with `outcome: "reconciliation-required"` and includes a validated task ID when available. Check the actual task state before submitting another mutation. The pre-PATCH recheck and post-write GET leave a race between the pre-read and the write.

## Security boundaries

- The inbound credential is a shared MCP bearer. The outbound credential is the Motion API key. The checked server configuration requires the values to differ, and tool calls cannot supply a workspace override.
- Bearer holders can use both read and write tools. Literal `confirm: true` is the caller’s assertion of intent. A trusted MCP client or surrounding workflow must enforce any human approval. There is no per-user role or server-side approval check.
- Loopback binding, Host and Origin checks, and request limits define the local transport boundary. The server does not expose a public endpoint, configure proxy trust, or provide an OAuth authorization service.
- Task names, descriptions, and statuses are workspace data. Clients should treat them as untrusted content. Keep credentials and private task content out of logs and public examples.

The smoke command runs separately from MCP and makes live read requests only. Its workspace selection prefers the configured API ID, then the optional exact API name. It reports observed inventory and task pagination independently and can return a valid partial result. Keep its terminal output private because it includes observed workspace names and IDs.
