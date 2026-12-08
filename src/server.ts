import express from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { tracker, call } from "./grpc.js";
import { accessTokenFor } from "./identity-token.js";
import { checkPat } from "./pat.js";

// Who is calling, for this one request.
interface Ctx {
  memberId: string;
  scopes: string[];
  correlationId: string;
}

// Helpers that shape what a tool sends back to Claude.
const ok = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: message }],
});

// Stop a call early if the token lacks the needed scope.
function need(ctx: Ctx, scope: string) {
  if (!ctx.scopes.includes(scope)) throw new Error(`This token does not have the ${scope} scope.`);
}

// A gRPC error has a readable "details" field ("project not found"). Show that, not the raw error.
function explain(err: any): string {
  return err?.details || err?.message || "Something went wrong";
}

// Call Tracker as this mentor: swap the PAT for a real token, then call.
async function trackerCall(ctx: Ctx, method: string, request: object) {
  const token = await accessTokenFor(ctx.memberId, ctx.scopes, ctx.correlationId);
  return call(tracker, method, request, {
    authorization: `Bearer ${token}`,
    "x-correlation-id": ctx.correlationId,
  });
}

// Build a server with its tools. Done per request, so each tool knows who is calling.
function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "img-forge", version: "0.1.0" });

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "List the IMG Forge projects you can see, with key, name, status and lead.",
    },
    async () => {
      try {
        need(ctx, "tasks:read");
        const res: any = await trackerCall(ctx, "ListProjects", {});
        return ok(
          res.projects.map((p: any) => ({
            key: p.key,
            name: p.name,
            status: p.status,
            lead: p.lead?.full_name,
            repo: p.github_repo || undefined,
          }))
        );
      } catch (err) {
        return fail(explain(err));
      }
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.post("/mcp", async (req, res) => {
  const correlationId = randomUUID();

  // 1. Who is calling? Read "Authorization: Bearer forge_pat_..."
  const header = req.header("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  let pat = null;
  try {
    pat = token ? await checkPat(token) : null;
  } catch (err) {
    console.error(`[${correlationId}] token check failed`, err);
    res.status(503).json({ jsonrpc: "2.0", error: { code: -32002, message: "Service unavailable" }, id: null });
    return;
  }
  if (!pat) {
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Invalid, expired or revoked token" }, id: null });
    return;
  }

  // 2. A log line per request, with the correlation id.
  console.log(`[${correlationId}] member=${pat.memberId} ${req.body?.method ?? ""} ${req.body?.params?.name ?? ""}`);

  // 3. Answer it with a fresh server, then throw the server away.
  const server = buildServer({ memberId: pat.memberId, scopes: pat.scopes, correlationId });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(`[${correlationId}] error`, err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }
});

// This server only answers POST requests.
const notAllowed = (_: express.Request, res: express.Response) => {
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
};
app.get("/mcp", notAllowed);
app.delete("/mcp", notAllowed);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`MCP server listening on http://localhost:${port}/mcp`));