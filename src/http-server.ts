import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler, validateHostHeader, validateOriginHeader } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { MotionClient, type ServerConfig } from "./motion-client.ts";
import { createMcpServer } from "./mcp-server.ts";
import type { Fetch } from "./preflight.ts";

export const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_ACTIVE_REQUESTS = 16;
const HOSTS = ["localhost", "127.0.0.1"];
function hash(value: string): Buffer { return createHash("sha256").update(value).digest(); }

function requestRejection(method: string | undefined, encoding: string | null, length: string | null): number | undefined {
  if (method !== "POST") return 405;
  if (encoding !== null) return 415;
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_REQUEST_BYTES)) return 413;
  return undefined;
}

function rejectionHeaders(status: number) {
  return {
    "Cache-Control": "no-store",
    ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="motion-mcp"' } : {}),
    ...(status === 405 ? { Allow: "POST" } : {}),
  };
}

export function createEndpoint(config: ServerConfig, fetcher: Fetch = globalThis.fetch) {
  const motion = new MotionClient(config, fetcher);
  const tokenHash = hash(`Bearer ${motion.config.authToken}`);
  const handler = createMcpHandler(() => createMcpServer(motion), { responseMode: "json", maxRequestBodySize: MAX_REQUEST_BYTES });
  let active = 0;
  function gate(host: string | null, origin: string | null, auth: string | null, path: string): number | undefined {
    // SDK localhost guards plus strict authority/same-origin rules; never echo rejected headers.
    if (!validateHostHeader(host, HOSTS).ok || !host || !/^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/.test(host) ||
        !validateOriginHeader(origin, HOSTS).ok || (origin !== null && origin !== `http://${host}`)) return 403;
    if (path !== "/mcp") return 404;
    if (!auth || auth.length > 8192 || !timingSafeEqual(hash(auth), tokenHash)) return 401;
    return undefined;
  }
  function reject(status: number): Response {
    return new Response(status === 401 ? "Unauthorized" : "Request rejected", { status, headers: rejectionHeaders(status) });
  }
  return {
    // Used before Node adapter buffering too: unauthorized requests must not allocate their body.
    checkNode(headers: IncomingHttpHeaders, path: string, method: string | undefined) {
      const scalar = (v: string | string[] | undefined) => typeof v === "string" ? v : null;
      return gate(scalar(headers.host), scalar(headers.origin), scalar(headers.authorization), path) ??
        requestRejection(method, scalar(headers["content-encoding"]), scalar(headers["content-length"]));
    },
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const status = gate(request.headers.get("host"), request.headers.get("origin"), request.headers.get("authorization"), url.pathname + url.search);
      if (status) return reject(status);
      if (url.protocol !== "http:" || url.host !== request.headers.get("host")) return reject(403);
      const invalid = requestRejection(request.method, request.headers.get("content-encoding"), request.headers.get("content-length"));
      if (invalid) return reject(invalid);
      if (active >= MAX_ACTIVE_REQUESTS) return reject(503);
      active++;
      try {
        const response = await handler.fetch(request);
        response.headers.set("Cache-Control", "no-store");
        // SDK does not opt this server into CORS. Do not add wildcard/reflective CORS.
        return response;
      } catch { return reject(500); }
      finally { active--; }
    },
    close: () => handler.close(),
  };
}

export function createLocalServer(config: ServerConfig, fetcher: Fetch = globalThis.fetch) {
  const endpoint = createEndpoint(config, fetcher);
  const node = toNodeHandler(endpoint, { maxRequestBodySize: MAX_REQUEST_BYTES });
  let admitted = 0;
  function handle(req: IncomingMessage, res: ServerResponse, expectContinue: boolean) {
    const rejection = endpoint.checkNode(req.headers, req.url ?? "", req.method) ??
      (admitted >= MAX_ACTIVE_REQUESTS ? 503 : undefined);
    if (rejection) {
      res.writeHead(rejection, { ...rejectionHeaders(rejection), Connection: "close" });
      res.end("Request rejected"); return;
    }
    // Count the entire Node exchange, including the adapter's body collection.
    admitted++;
    if (expectContinue) res.writeContinue();
    // Normalize Node's optional method/url to the adapter's exact-optional shape.
    void node({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, [Symbol.asyncIterator]: req[Symbol.asyncIterator].bind(req) }, res)
      .catch(() => { if (!res.headersSent) res.writeHead(500, rejectionHeaders(500)); res.end(); })
      .finally(() => { admitted--; });
  }
  const server = createServer((req, res) => handle(req, res, false));
  server.on("checkContinue", (req, res) => handle(req, res, true));
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  server.maxHeadersCount = 50;
  return { server, close: async () => { await endpoint.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}
