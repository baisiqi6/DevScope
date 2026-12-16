import { createDevScopeClient } from "@devscope/client";
import { createDevScopeMcpServer } from "@devscope/mcp/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { FastifyInstance } from "fastify";
import {
  hasClaimedRequestUserId,
  hasMixedCredentials,
  readBearerPatToken,
  readRequestPrincipal,
  touchRequestPrincipal,
  type InviteBetaConfig,
} from "../auth-routes";

const internalBaseUrl = "http://devscope.internal";
const loopbackOrigin = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;
const protocolHeaders = ["accept", "content-type", "mcp-protocol-version"];

function createInjectFetch(app: FastifyInstance): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const { method } = request;
    if (method !== "GET" && method !== "POST") {
      throw new Error("Unsupported DevScope API method");
    }
    const url = new URL(request.url);
    const headers = new Headers();
    for (const name of ["content-type", "authorization"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const response = await app.inject({
      method,
      url: url.pathname + url.search,
      headers: Object.fromEntries(headers),
      payload: request.body ? await request.text() : undefined,
    });
    const contentType = response.headers["content-type"];
    return new Response(response.body || null, {
      status: response.statusCode,
      headers: typeof contentType === "string" ? { "content-type": contentType } : undefined,
    });
  };
}

export function registerRemoteMcpRoute(app: FastifyInstance, inviteBeta?: InviteBetaConfig) {
  app.all("/mcp", {
    config: { cors: false },
    onRequest: async (req, reply) => {
      if (req.method !== "POST") {
        return reply.header("Allow", "POST").code(405).send({ error: "METHOD_NOT_ALLOWED" });
      }
      if (inviteBeta) {
        if (hasClaimedRequestUserId(req)) {
          return reply.code(403).send({ error: "FORBIDDEN" });
        }
        if (hasMixedCredentials(req) || readBearerPatToken(req) === undefined) {
          return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
        }
      }
      const origin = req.headers.origin;
      if (origin !== undefined && (inviteBeta ? origin !== inviteBeta.origin : !loopbackOrigin.test(origin))) {
        return reply.code(403).send({ error: "FORBIDDEN" });
      }
    },
  }, async (req, reply) => {
    const active = inviteBeta ? await readRequestPrincipal(req, inviteBeta) : null;
    if (active && (!active.ok || !("patToken" in active))) {
      return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    }

    const client = createDevScopeClient({
      baseUrl: internalBaseUrl,
      headers: active ? { authorization: `Bearer ${active.patToken}` } : undefined,
      fetch: createInjectFetch(app),
    });
    const server = createDevScopeMcpServer(client);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const headers = new Headers();
    for (const name of protocolHeaders) {
      const value = req.headers[name];
      if (value !== undefined) headers.set(name, String(value));
    }
    const webRequest = new Request(internalBaseUrl + "/mcp", { method: req.method, headers });

    try {
      await server.connect(transport);
      const response = await transport.handleRequest(webRequest, { parsedBody: req.body });
      const body = response.body ? await response.text() : undefined;
      if (inviteBeta && active) await touchRequestPrincipal(inviteBeta, active);
      response.headers.forEach((value, name) => reply.header(name, value));
      return reply.code(response.status).send(body);
    } finally {
      // Closing the server also closes its connected transport.
      await server.close();
    }
  });
}
