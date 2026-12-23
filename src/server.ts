import express from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { tracker, call } from "./grpc.js";
import { accessTokenFor } from "./identity-token.js";
import { checkPat, countActive, createPat, listPats, MAX_ACTIVE_TOKENS, revokePat } from "./pat.js";
import { refreshKeys, verifyToken } from "./keys.js";
import { z } from "zod";
import { migrate } from "./migrate.js";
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
// ---------- shared pieces ----------

const STATES = ["BACKLOG", "TODO", "IN_PROGRESS", "IN_REVIEW", "BLOCKED", "DONE", "CANCELLED"] as const;
const PRIORITIES = ["URGENT", "HIGH", "MEDIUM", "LOW"] as const;
const TYPES = ["FEATURE", "BUG", "CHORE", "DOCS"] as const;
const TASK_KEY = z.string().regex(/^[A-Z]{2,10}-[0-9]+$/, "A task key looks like CHK-142");
const PROJECT_KEY = z.string().regex(/^[A-Z]{2,10}$/, "A project key looks like CHK");
const UUID = z.string().uuid();

// The contract names look like TASK_STATE_IN_REVIEW. People should see IN_REVIEW.
const strip = (value: string | undefined, prefix: string) =>
  value && value.startsWith(prefix) ? value.slice(prefix.length) : value ?? "";

const iso = (t: any) => (t && t.seconds ? new Date(Number(t.seconds) * 1000).toISOString() : undefined);
const day = (t: any) => iso(t)?.slice(0, 10);

function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// The short form of a task, used in lists.
const shape = (t: any) => ({
  key: t.task_key,
  title: t.title,
  state: strip(t.state, "TASK_STATE_"),
  priority: strip(t.priority, "PRIORITY_"),
  type: strip(t.type, "TASK_TYPE_"),
  assignee: t.assignee?.full_name || undefined,
  assignee_id: t.assignee_id || undefined,
  due: day(t.due_date),
});

// ---------- the server and its tools ----------

function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "img-forge", version: "0.1.0" });

  // One helper registers every tool the same way:
  // check the scope, run the work, and turn any error into a readable message.
  const add = (
    name: string,
    description: string,
    scope: string,
    inputSchema: any,
    run: (args: any) => Promise<unknown>
  ) =>
    server.registerTool(name, { title: name, description, inputSchema }, async (args: any) => {
      try {
        need(ctx, scope);
        return ok(await run(args));
      } catch (err) {
        return fail(explain(err));
      }
    });

  // ---- read tools (need tasks:read) ----

  add("list_projects", "List the IMG Forge projects you can see.", "tasks:read", {}, async () => {
    const r: any = await trackerCall(ctx, "ListProjects", {});
    return r.projects.map((p: any) => ({
      key: p.key,
      name: p.name,
      status: p.status,
      lead: p.lead?.full_name,
      repo: p.github_repo || undefined,
    }));
  });

  add(
    "list_members",
    "List the members of a project with their ids and roles. Use this to find someone's id before handing off a task.",
    "tasks:read",
    { project: PROJECT_KEY },
    async (a) => {
      const r: any = await trackerCall(ctx, "ListProjectMembers", { project_key: a.project });
      return r.members.map((m: any) => ({
        id: m.member_id,
        name: m.member?.full_name,
        role: strip(m.role, "PROJECT_ROLE_"),
      }));
    }
  );

  add(
    "list_tasks",
    "List tasks, optionally for one project, in one state, or for one assignee.",
    "tasks:read",
    {
      project: PROJECT_KEY.optional().describe("Project key such as CHK"),
      state: z.enum(STATES).optional(),
      assignee_id: UUID.optional().describe("Member id of the assignee"),
    },
    async (a) => {
      const r: any = await trackerCall(ctx, "ListTasks", {
        project_key: a.project ?? "",
        assignee_id: a.assignee_id ?? "",
        ...(a.state ? { state: `TASK_STATE_${a.state}` } : {}),
      });
      return { tasks: r.tasks.map(shape), more_available: Boolean(r.next_page_token) };
    }
  );

  add(
    "my_tasks",
    "List the tasks assigned to me, optionally only those in one state.",
    "tasks:read",
    { state: z.enum(STATES).optional() },
    async (a) => {
      const r: any = await trackerCall(ctx, "ListTasks", {
        mine_only: true,
        ...(a.state ? { state: `TASK_STATE_${a.state}` } : {}),
      });
      return { tasks: r.tasks.map(shape), more_available: Boolean(r.next_page_token) };
    }
  );

  add(
    "get_task",
    "Get one task in full: description, acceptance criteria, comments, timeline and pull request.",
    "tasks:read",
    { task_key: TASK_KEY },
    async (a) => {
      const r: any = await trackerCall(ctx, "GetTask", { task_key: a.task_key });
      return {
        ...shape(r.task),
        description: r.task.description || undefined,
        acceptance_criteria: r.task.acceptance_criteria || undefined,
        pull_request: r.pull_request_url || undefined,
        comments: r.comments.map((c: any) => ({
          author: c.author?.full_name,
          visibility: strip(c.visibility, "VISIBILITY_"),
          text: c.body_md,
          at: iso(c.created_at),
        })),
        timeline: r.timeline.map((e: any) => ({
          kind: e.kind,
          at: iso(e.created_at),
          details: safeJson(e.payload_json),
        })),
      };
    }
  );

  add(
    "search",
    "Search tasks by words in the title or description, or by task key.",
    "tasks:read",
    { query: z.string().min(1).max(100), project: PROJECT_KEY.optional() },
    async (a) => {
      const r: any = await trackerCall(ctx, "SearchTasks", {
        query: a.query,
        project_key: a.project ?? "",
      });
      return r.tasks.map(shape);
    }
  );

  // ---- write tools (need tasks:write) ----

  add(
    "create_task",
    "Create a task in a project. It starts in Backlog with no assignee.",
    "tasks:write",
    {
      project: PROJECT_KEY,
      title: z.string().min(1).max(255),
      type: z.enum(TYPES),
      priority: z.enum(PRIORITIES).optional(),
      description: z.string().max(20000).optional(),
      acceptance_criteria: z.string().max(20000).optional().describe("What must be true for the task to count as done"),
    },
    async (a) => {
      const t: any = await trackerCall(ctx, "CreateTask", {
        project_key: a.project,
        title: a.title,
        type: `TASK_TYPE_${a.type}`,
        description: a.description ?? "",
        acceptance_criteria: a.acceptance_criteria ?? "",
        ...(a.priority ? { priority: `PRIORITY_${a.priority}` } : {}),
      });
      return shape(t);
    }
  );

  add(
    "update_task",
    "Change a task's state, priority, title, description, acceptance criteria or assignee. Only the fields you give are changed. To hand a task to a developer with a note, use handoff instead.",
    "tasks:write",
    {
      task_key: TASK_KEY,
      state: z.enum(STATES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      title: z.string().min(1).max(255).optional(),
      description: z.string().max(20000).optional(),
      acceptance_criteria: z.string().max(20000).optional(),
      assignee_id: UUID.optional(),
    },
    async (a) => {
      const mask: string[] = [];
      const task: any = {};
      if (a.state) { mask.push("state"); task.state = `TASK_STATE_${a.state}`; }
      if (a.priority) { mask.push("priority"); task.priority = `PRIORITY_${a.priority}`; }
      if (a.title) { mask.push("title"); task.title = a.title; }
      if (a.description !== undefined) { mask.push("description"); task.description = a.description; }
      if (a.acceptance_criteria !== undefined) { mask.push("acceptance_criteria"); task.acceptance_criteria = a.acceptance_criteria; }
      if (a.assignee_id) { mask.push("assignee_id"); task.assignee_id = a.assignee_id; }
      if (mask.length === 0) throw new Error("Nothing to change. Give at least one field to update.");
      const t: any = await trackerCall(ctx, "UpdateTask", { task_key: a.task_key, update_mask: mask, task });
      return shape(t);
    }
  );

  add(
    "add_comment",
    "Add a comment to a task. Public comments are seen by everyone on the project, internal ones only by mentors and admins.",
    "tasks:write",
    {
      task_key: TASK_KEY,
      text: z.string().min(1).max(10000).describe("The comment, in Markdown"),
      visibility: z.enum(["PUBLIC", "INTERNAL"]).default("PUBLIC"),
    },
    async (a) => {
      const c: any = await trackerCall(ctx, "AddComment", {
        task_key: a.task_key,
        body_md: a.text,
        visibility: `VISIBILITY_${a.visibility}`,
      });
      return { added: true, visibility: strip(c.visibility, "VISIBILITY_"), at: iso(c.created_at) };
    }
  );

  add(
    "handoff",
    "Assign a task to a developer and record a note for them. The developer must be on the project. Use list_members to find their id.",
    "tasks:write",
    {
      task_key: TASK_KEY,
      developer_id: UUID.describe("Member id of the developer"),
      note: z.string().min(1).max(5000).describe("What the developer needs to know to start"),
    },
    async (a) => {
      const t: any = await trackerCall(ctx, "Handoff", {
        task_key: a.task_key,
        to_member_id: a.developer_id,
        note: a.note,
      });
      return shape(t);
    }
  );

  // ---- the review_task prompt ----

  server.registerPrompt(
    "review_task",
    {
      title: "Review a task",
      description:
        "Gather a task, its pull request and its acceptance criteria, so you can judge whether the work is ready.",
      argsSchema: { task_key: TASK_KEY },
    },
    async ({ task_key }: any) => {
      need(ctx, "tasks:read");
      const r: any = await trackerCall(ctx, "GetTask", { task_key });
      const t = r.task;
      const text = [
        `Please review task ${t.task_key}: ${t.title}`,
        `State: ${strip(t.state, "TASK_STATE_")}. Assignee: ${t.assignee?.full_name ?? "nobody"}.`,
        "",
        "Description:",
        t.description || "(none)",
        "",
        "Acceptance criteria:",
        t.acceptance_criteria || "(none written)",
        "",
        `Pull request: ${r.pull_request_url || "none linked yet"}`,
        "",
        "Recent timeline:",
        ...r.timeline.slice(-10).map((e: any) => `- ${iso(e.created_at)}  ${e.kind}`),
        "",
        "Say whether the work appears to meet each acceptance criterion and what is still missing.",
        "You can suggest an outcome, but the decision to approve belongs to the mentor.",
        "The authoritative code review runs on GitHub, not here.",
      ].join("\n");
      return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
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
await migrate();
await refreshKeys(); 
// ---------- MCP access tokens (the settings page uses these, through the gateway) ----------

const MCP_PUBLIC_URL = process.env.MCP_PUBLIC_URL ?? "http://localhost:3000/mcp";

// Mentor is a per-project role that Tracker knows. Admins always count.
async function isMentor(auth: { sub: string; isAdmin: boolean; token: string }, cid: string): Promise<boolean> {
  if (auth.isAdmin) return true;
  const headers = { authorization: `Bearer ${auth.token}`, "x-correlation-id": cid };
  const projects: any = await call(tracker, "ListProjects", {}, headers);
  for (const p of projects.projects) {
    const r: any = await call(tracker, "ListProjectMembers", { project_key: p.key }, headers);
    if (r.members.some((m: any) => m.member_id === auth.sub && m.role === "PROJECT_ROLE_MENTOR")) return true;
  }
  return false;
}

const tokenApi = express.Router();

// Every route here needs a genuine access token from a signed-in person (not a bot).
tokenApi.use(async (req, res, next) => {
  const header = req.header("authorization") ?? "";
  const raw = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const auth = raw ? await verifyToken(raw) : null;
  if (!auth) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  if (auth.isBot) {
    res.status(403).json({ error: "Not allowed" });
    return;
  }
  res.locals.auth = auth;
  res.locals.cid = req.header("x-correlation-id") || randomUUID();
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Turns a thrown error into a clean answer. The real cause is logged, never shown.
const safe = (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  (req: express.Request, res: express.Response) => {
    fn(req, res).catch((err: any) => {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      } else if (err?.code === 14) {
        res.status(503).json({ error: "Another service is not available right now" });
      } else {
        console.error(`[${res.locals.cid}] token api error`, err);
        res.status(500).json({ error: "Internal error" });
      }
    });
  };

tokenApi.get("/tokens", safe(async (_req, res) => {
  res.json({ mcp_url: MCP_PUBLIC_URL, tokens: await listPats(res.locals.auth.sub) });
}));

tokenApi.post("/tokens", safe(async (req, res) => {
  const auth = res.locals.auth;
  const b = z.object({
    name: z.string().trim().min(1).max(100),
    days: z.number().int().min(1).max(365),
    scopes: z.array(z.enum(["tasks:read", "tasks:write"])).min(1).max(2),
  }).strict().parse(req.body);

  if (!(await isMentor(auth, res.locals.cid))) {
    res.status(403).json({ error: "Only mentors and admins can create MCP tokens" });
    return;
  }
  if ((await countActive(auth.sub)) >= MAX_ACTIVE_TOKENS) {
    res.status(409).json({ error: `You already have ${MAX_ACTIVE_TOKENS} active tokens. Revoke one first.` });
    return;
  }
  const made = await createPat(auth.sub, b.name, [...new Set(b.scopes)], b.days);
  console.log(`[${res.locals.cid}] member=${auth.sub} created token ${made.id}`);
  res.status(201).json({ mcp_url: MCP_PUBLIC_URL, token: made.token, id: made.id, expires_at: made.expiresAt });
}));

tokenApi.delete("/tokens/:id", safe(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  if (!(await revokePat(res.locals.auth.sub, id))) {
    res.status(404).json({ error: "Token not found" });
    return;
  }
  console.log(`[${res.locals.cid}] member=${res.locals.auth.sub} revoked token ${id}`);
  res.status(204).end();
}));

app.use("/api", tokenApi);// fine if Identity is down: the file cache is used
const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`MCP server listening on http://localhost:${port}/mcp`));