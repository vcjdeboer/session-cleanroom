/**
 * preflight — see the exact request before anything is sent to Anthropic.
 *
 * The same Claude Code, with the same context, runs in a throwaway container
 * against a stub on this machine with a fake token. The stub keeps the first
 * model request and answers with an error. What is in that request and was not
 * declared is a problem.
 *
 * @module
 */
import type { Context } from "./context.ts";
import { type Init, install, runClaude } from "./claude.ts";
import { remove, start } from "./docker.ts";

/** The body of a Messages API request, as far as it is checked. */
export interface ModelRequest {
  model?: string;
  system?: string | { text?: string }[];
  tools?: { name: string }[];
  messages?: { role: string; content: string | { text?: string }[] }[];
  [k: string]: unknown;
}

/** Outcome of a preflight. */
export interface Preflight {
  request: ModelRequest;
  init: Init;
  /** Built-in plugins found, to be switched off in the real run. */
  plugins: string[];
  problems: string[];
}

const same = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const toolName = (t: string) => (t === "Task" ? "Agent" : t);

/** A user-only command Claude Code always lists; the model never sees it. */
const HIDDEN_SKILLS = new Set(["doctor"]);

/** Compare what Claude Code reported at start with what was declared. */
export function checkInit(ctx: Context, init: Init): string[] {
  const s = ctx.settings, out: string[] = [];
  const list = (what: string, got: string[], want: string[]) => {
    if (!same(got, want)) {
      out.push(
        `${what}: declared [${want.join(", ")}], loaded [${got.join(", ")}]`,
      );
    }
  };
  if (init.version !== s.claudeCode) {
    out.push(`Claude Code ${init.version}, declared ${s.claudeCode}`);
  }
  list("tools", init.tools.map(toolName), s.tools.map(toolName));
  list("skills", init.skills.filter((x) => !HIDDEN_SKILLS.has(x)), ctx.skills);
  list("plugins", init.plugins, []);
  list("MCP servers", init.mcpServers, []);
  if (init.memory) out.push("auto memory is on");
  if (init.apiKeySource !== "none") {
    out.push(`an API key is in use (${init.apiKeySource})`);
  }
  return out;
}

const blocks = (c: string | { text?: string }[] | undefined): string[] =>
  typeof c === "string" ? [c] : (c ?? []).map((b) => b.text ?? "");

/** Lines Claude Code always sends; they carry no information about you. */
const FIXED = [
  /^x-anthropic-billing-header:/,
  /^You are a Claude agent, built on Anthropic's Claude Agent SDK\.$/,
  /^You are Claude Code, Anthropic's official CLI for Claude\.?$/,
];

/** Compare the captured model request with what was declared. */
export function checkRequest(ctx: Context, r: ModelRequest): string[] {
  const s = ctx.settings, out: string[] = [];
  const quote = (t: string) => JSON.stringify(t.trim().slice(0, 200));
  const tools = (r.tools ?? []).map((t) => t.name)
    .filter((t) => t !== "DeferredToolPlaceholder");
  const extra = tools.filter((t) =>
    !s.tools.map(toolName).includes(toolName(t))
  );
  if (extra.length) out.push(`undeclared tools sent: ${extra.join(", ")}`);
  if (s.systemPrompt === "file") {
    const own = ctx.systemPrompt!.trim();
    const rest = blocks(r.system).map((t) => t.trim())
      .filter((t) => t && !FIXED.some((f) => f.test(t)));
    if (!rest.includes(own)) out.push("the declared system prompt is not sent");
    for (const t of rest.filter((t) => t !== own)) {
      out.push(`undeclared system prompt text: ${quote(t)}`);
    }
  }
  let promptSeen = false;
  for (const m of r.messages ?? []) {
    for (const b of blocks(m.content)) {
      if (m.role === "user" && b.trim() === ctx.prompt.trim()) {
        promptSeen = true;
        continue;
      }
      // Allowed: the token counter and the list of declared skills.
      let left = b.replace(/<total_tokens>[^<]*<\/total_tokens>/g, "");
      // Claude Code tells the model a declared budget.
      if (s.maxBudgetUsd) left = left.replace(/USD budget: [^\n<]*/g, "");
      if (ctx.skills.length) {
        left = left.replace(
          /The following skills are available for use with the Skill tool:/g,
          "",
        );
        for (const [name, text] of Object.entries(ctx.skillText)) {
          left = left.replace(`- ${name}: ${text.trim()}`, "");
        }
      }
      if (left.trim()) out.push(`undeclared ${m.role} text: ${quote(left)}`);
    }
  }
  if (!promptSeen) out.push("the declared prompt is not sent as written");
  return out;
}

/** Run Claude Code once against the stub, in a container of its own. */
async function capture(
  tag: string,
  ctx: Context,
  plugins: string[],
): Promise<{ request: ModelRequest; init: Init }> {
  let request: ModelRequest | undefined;
  const server = Deno.serve({
    // Docker Desktop forwards to loopback; on Linux the bridge cannot reach it.
    hostname: Deno.build.os === "linux" ? "0.0.0.0" : "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, async (req) => {
    const body = await req.json().catch(() => undefined);
    if (body?.messages && new URL(req.url).pathname === "/v1/messages") {
      request ??= body;
    }
    return Response.json({
      type: "error",
      error: { type: "invalid_request_error", message: "preflight" },
    }, { status: 400 });
  });
  const id = await start(tag, ctx.settings, 300, "preflight", true);
  try {
    await install(id, ctx, plugins);
    const t = await runClaude({
      container: id,
      ctx,
      token: "sk-ant-oat01-preflight",
      timeoutSec: 60,
      baseUrl: `http://host.docker.internal:${server.addr.port}`,
    });
    if (!t.init || !request) {
      throw new Error(
        `preflight: Claude Code sent no request (exit ${t.exitCode}): ${
          (t.stderr || String(t.result?.result ?? "")).trim().slice(0, 500)
        }${
          Deno.build.os === "linux"
            ? ". A firewall on this computer may block containers from reaching it"
            : ""
        }`,
      );
    }
    return { request, init: t.init };
  } finally {
    await remove(id);
    await server.shutdown();
  }
}

/** Find the built-in plugins, switch them off, and check what is left. */
export async function preflight(tag: string, ctx: Context): Promise<Preflight> {
  const plugins = (await capture(tag, ctx, [])).init.plugins;
  const c = await capture(tag, ctx, plugins);
  return {
    ...c,
    plugins,
    problems: [...checkInit(ctx, c.init), ...checkRequest(ctx, c.request)],
  };
}
