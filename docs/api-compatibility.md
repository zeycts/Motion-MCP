# Motion API compatibility

This page distinguishes the documented API contract from the behavior observed in a live acceptance run on December 7, 2026. The run used one disposable task in one configured workspace. The findings below apply to the requests and responses from that run.

## Live verification

| Operation | Request and live result | Independent read-back |
| --- | --- | --- |
| MCP Create | `POST /v1/tasks` returned **201**. | GET **200** matched the task ID, workspace, name, `LOW` priority, `Backlog` status, and requested description. The exact previously failing version-like description returned as `<p>Motion MCP live acceptance test. Phase 2B.1.</p>` and passed verification. |
| MCP Update | `PATCH /v1/tasks/{id}` returned **200**. The payload included `name`, `status`, `description`, and `priority`. | GET **200** found the literal `Research & Development`, priority `MEDIUM`, and unchanged `Backlog` status. |
| MCP Complete | `PATCH /v1/tasks/{id}` returned **200**. The payload included `name` and the discovered resolved `status`. | GET **200** confirmed `Completed`, `completed: true`, and a completion timestamp. The description and `MEDIUM` priority were preserved. |
| Cleanup via direct REST | `DELETE /v1/tasks/{id}` returned **204** for the exact recorded fixture ID. | A subsequent GET of the same ID returned **404**. Cleanup was performed by the acceptance harness and is outside the MCP tool set. |

The Create documentation lists an HTTP 200 response. The client also accepts the observed HTTP 201 for Create and then verifies the task. GET describes task IDs as strings. DELETE describes its path ID as an integer, and the live test successfully used the exact non-integer string ID returned for the fixture. [Create contract](https://docs.usemotion.com/api-reference/tasks/post/) · [GET contract](https://docs.usemotion.com/api-reference/tasks/get/) · [DELETE contract](https://docs.usemotion.com/api-reference/tasks/delete/)

## PATCH contract discrepancy

The official PATCH documentation marks `name` and `workspaceId` required and describes a workspace-default status when `status` is omitted. A single direct experiment sent the fixture’s current `name`, configured `workspaceId`, and `priority: "HIGH"`, omitting status and description. Motion returned **HTTP 400** with a sanitized diagnostic identifying `forbidden_property` on `workspaceId`. A separate GET confirmed that identity, name, workspace, status, description, priority, and updated timestamp were unchanged. [Motion PATCH contract](https://docs.usemotion.com/api-reference/tasks/patch/)

The tested MCP Update and Complete payloads both omitted `workspaceId` and succeeded. They both included an explicit status. The server checks workspace membership before PATCH, on the acknowledgement, and again on read-back. This is evidence for the current payload in the tested environment. The discrepancy with the published contract remains open.

## Omitted fields

- The successful Complete PATCH omitted description and priority. The independent GET found both unchanged for the fixture.
- Status omission on an accepted PATCH remains unverified. The direct omission attempt was rejected and produced no observed mutation. Its read-back cannot establish preservation, clearing, or defaulting on an accepted request.
- The server keeps explicit status in both PATCH payloads. Update forwards description and priority only if the client supplies them. It checks their preservation against fresh pre-write values when omitted.

## Description representations

Motion documents Markdown description input and HTML output. The live Create returned an HTML paragraph. The live Update returned the literal ampersand text, which verified by exact comparison. The update did not exercise an encoded HTML paragraph. Offline Create and Update tests demonstrate verification of `<p>Research &amp; Development</p>` and the supported numeric entity forms. [Create contract](https://docs.usemotion.com/api-reference/tasks/post/) · [PATCH contract](https://docs.usemotion.com/api-reference/tasks/patch/) · [GET contract](https://docs.usemotion.com/api-reference/tasks/get/) · [Offline acceptance tests](../tests/motion-acceptance.test.ts)

The verifier accepts exact text or the same supported single-line prose in one attribute-free `<p>` element, with at most one trailing line feed after the closing tag. It handles selected character references for ampersands and straight quotes and allows dotted versions, decimals, and selected abbreviations. Paragraph conversion remains conservative for bare domains, URLs, email addresses, ambiguous dotted tokens, unsupported entity forms, whitespace changes, rich Markdown, and extra HTML. If a write’s representation cannot be verified, the tool returns a reconciliation-required result. [Comparison implementation](../src/motion-client.ts)

## Concurrency and scheduling

- **Conditional writes.** All 16 successful live task GETs returned weak ETags and no `Last-Modified` header. The fixture exposed `updatedTime` and no observed revision field. The reviewed API reference provided no conditional PATCH or `If-Match` contract. A concurrent edit can occur between the final pre-read and PATCH, and between PATCH and verification. [GET contract](https://docs.usemotion.com/api-reference/tasks/get/) · [PATCH contract](https://docs.usemotion.com/api-reference/tasks/patch/)
- **Scheduling.** Create sent `autoScheduled: null`. The fixture’s GET did not expose an explicit `autoScheduled` value. Missing schedule times and a false scheduling issue flag do not establish the final auto-scheduling state. Update and Complete send no scheduling fields. [Create contract](https://docs.usemotion.com/api-reference/tasks/post/) · [GET contract](https://docs.usemotion.com/api-reference/tasks/get/)
