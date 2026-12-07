# Motion-MCP

A TypeScript MCP server that connects AI assistants to Motion’s task-management API and verifies writes with a separate read-back.

Motion-MCP exposes seven tools for one configured workspace. A compatible assistant can discover the tools and their input schemas over the Model Context Protocol (MCP), inspect tasks and statuses, and create, update, or complete tasks. After Motion acknowledges a write, the server fetches the task again and checks that it reflects the requested change.

This is an independent integration. The server runs locally and binds to loopback.

## Quick start

Use Node.js 24 (`>=24.0.0 <25` in [package.json](package.json)). [`.nvmrc`](.nvmrc) pins the tested version, 24.22.2.

From the repository root, install the pinned dependencies and build the server.

```sh
npm ci
npm run build
```

Use [`.env.example`](.env.example) as a template for a private local `.env`. Keep any existing `.env` and edit it locally. The server requires the first three variables below.

| Variable | Purpose |
| --- | --- |
| `MOTION_API_KEY` | Motion API key. The server sends it to Motion in the `X-API-Key` header. |
| `MOTION_WORKSPACE_ID` | Exact API ID of the workspace to use for every tool call. |
| `MOTION_MCP_AUTH_TOKEN` | Separate bearer credential for the local MCP client. Use a private, randomly generated value, such as 32 random bytes encoded as hex. The server requires at least 32 bearer-safe characters. |
| `MOTION_WORKSPACE_NAME` | Optional exact API name used only by the read-only smoke command when no workspace ID is supplied. |

With a Motion API key configured, `npm run smoke` can list accessible workspaces and check task and status reads for a selected workspace. This command makes live read requests and reports observed workspace names and IDs in the local terminal. If no selector is configured, it lists the observed workspaces and exits with setup guidance. Copy the intended API ID into your private configuration.

```sh
npm run start:local
```

The server listens at `http://127.0.0.1:3000/mcp` using stateless Streamable HTTP with JSON responses. `start:local` loads `.env` if present. Exported values take precedence. To use exported variables alone, run `npm start` after building. Press Ctrl-C to stop the server.

### Connect an MCP client

Use a local client that supports Streamable HTTP and a custom `Authorization` header. This generic example illustrates the URL and header. The surrounding configuration keys depend on the client.

```json
{
  "mcpServers": {
    "motion-local": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <MOTION_MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

Replace the placeholder with the MCP bearer token in your private client configuration. The supplied server binds to loopback and exposes only the HTTP endpoint. Use a client running on the same machine.

## Tools

### Read operations

| Tool | Purpose | Important inputs | Requires `confirm: true` |
| --- | --- | --- | --- |
| `motion_workspace` | Discover the configured workspace’s identity and workspace-list pagination state. | None | No |
| `motion_statuses` | Read status names and their default and resolved flags. | None | No |
| `motion_list_tasks` | List tasks across statuses in the configured workspace. Returns pagination state and a continuation cursor when available. | Optional `cursor` and `maxPages` from 1 to 10, default 1 | No |
| `motion_get_task` | Read a task after checking its ID and workspace. Includes priority and scheduling evidence when available. | `taskId` | No |

### Write operations

| Tool | Purpose | Important inputs | Requires `confirm: true` |
| --- | --- | --- | --- |
| `motion_create_task` | Create a task in the configured workspace with an explicit status. | `name`, exact `statusName`, optional `description` and `priority` | Yes |
| `motion_update_task` | Change a task’s name, description, or priority while preserving its status. | `taskId`, nonempty `changes` containing only `name`, `description`, or `priority` | Yes |
| `motion_complete_task` | Set a task to a status that Motion identifies as resolved. | `taskId`, exact resolved `statusName` | Yes |

Use `motion_statuses` to discover status names before creating or completing a task. Supported priorities are `ASAP`, `HIGH`, `MEDIUM`, and `LOW`. Task listing follows Motion’s response order, caps results at 1,000 tasks per call, and distinguishes complete, in-progress, and unknown pagination. A traversal resumed from a cursor represents only the remaining pages.

## Architecture

```mermaid
flowchart LR
    Client["AI assistant / MCP client"] -->|"Streamable HTTP and bearer token"| Server["Motion-MCP server"]
    Server -->|"Validated tool call"| MotionClient["Motion API client"]
    MotionClient -->|"REST request and separate GET after a write"| Motion["Motion REST API"]
    Motion -->|"Response and task read-back"| MotionClient
    MotionClient -->|"Checked result or reconciliation error"| Server
    Server -->|"MCP tool response"| Client
```

See [Architecture](docs/architecture.md) for module responsibilities, the request lifecycle, and the write sequence.

### Write verification

Create uses POST. Update and Complete use PATCH. Before PATCH, the server checks task membership and rechecks observed fields after status discovery. After a valid write acknowledgement, a separate task GET verifies the ID and workspace and applies the following checks.

| Operation | Fields checked on read-back |
| --- | --- |
| Create | Name, status, and any supplied description or priority. |
| Update | Requested fields and preserved name, status, description, and priority where unchanged. Also checks observed due date, scheduled start and end, and the scheduling issue flag. |
| Complete | Requested resolved status and preserved name, description, and priority. |

An HTTP success code is only an acknowledgement. If the server cannot verify a dispatched write, it returns `outcome: "reconciliation-required"` and the validated task ID when available. Check the task through the read tools or Motion before deciding whether another write is appropriate. The server never automatically retries an ambiguous write.

## Security

- The Motion API key and local MCP bearer token are separate credentials. The HTTP endpoint requires the bearer for each protected request. Keep both credentials out of Git, logs, and shared client configurations.
- The shared bearer grants both read and write access. Use a trusted client or surrounding workflow to show the proposed change and obtain approval before sending literal `confirm: true`. The flag records caller intent and does not independently verify human approval. The server has no per-user read or write authorization.
- Tool schemas reject unknown fields. Client-visible argument errors suppress submitted keys and values, and upstream diagnostics suppress raw error bodies. Treat returned task content as untrusted data.

## Testing and live evidence

```sh
npm run check
```

The check runs `npm run typecheck`, `npm test`, and `npm run build`. The verified baseline is **87 offline tests passed, 0 failed, and 0 skipped**, with TypeScript and the production build passing. The suite uses mocked Motion responses and the installed SDK, including loopback transport tests. It uses neither the configured Motion workspace nor real credentials.

The [Motion API compatibility notes](docs/api-compatibility.md#live-verification) summarize verified MCP Create, Update, and Complete on one disposable task, each followed by an independent GET. Cleanup used direct REST, with DELETE **204** and a follow-up GET **404**. Deletion is outside the MCP tool set. No write was retried and no existing task was modified.

## Known limitations

- **Concurrent writes.** Live reads exposed weak ETags. The reviewed Motion documentation provided no conditional PATCH contract. Another client can still change or move a task between the pre-read and PATCH.
- **PATCH discrepancy.** Motion documents `workspaceId` as required, but the direct experiment rejected it with `forbidden_property`. The live MCP Update and Complete payloads omitted it and succeeded. Status omission on an accepted PATCH remains unverified. [Motion PATCH documentation](https://docs.usemotion.com/api-reference/tasks/patch/)
- **Scheduling and descriptions.** Sending `autoScheduled: null` during Create does not verify the final scheduling state. The live Update returned a literal ampersand. Encoded HTML paragraph conversion is covered by offline tests. Unsupported description representations can require reconciliation.
- **Authorization.** Access is shared through a single local bearer that covers reads and writes.

See [Motion API compatibility](docs/api-compatibility.md) for the observed responses, description comparison rules, and the open API questions.
