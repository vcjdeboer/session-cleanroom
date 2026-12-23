/**
 * session-cleanroom — Claude Code on a Claude subscription, in a fresh container,
 * with a context declared up front, and everything it leaves in the datastore.
 *
 * @module
 */
import { isAbsolute, join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4.1.13";
import { type Context, loadContext, sha256 } from "./_lib/context.ts";
import { ensureImage, remove, start, tarFolder } from "./_lib/docker.ts";
import { install, runClaude, type Turn } from "./_lib/claude.ts";
import { checkInit, preflight } from "./_lib/preflight.ts";
import {
  gzip,
  listFiles,
  redact,
  settle,
  strayPaths,
  takeFiles,
  unpack,
  workChanges,
} from "./_lib/collect.ts";
import { History, traceable } from "./_lib/history.ts";
import {
  ExecutionSchema,
  PageSchema,
  pagesDone,
  recordRun,
  StepSchema,
  SubagentSchema,
} from "./_lib/record.ts";
import {
  EnvSnapshotSchema,
  ToolOutputSchema,
} from "./_lib/session_agent/schemas.ts";

const VERSION = "2026.12.23.1";

const GlobalArgsSchema = z.object({
  contextDir: z.string().min(1).describe(
    "Folder with context.yaml, prompt.md, system-prompt.md, files/ and skills/. A relative path starts at the swamp repo.",
  ),
  token: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "Claude subscription token from `claude setup-token`, as a vault reference. API keys are refused. preview does not need it.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const PromptArgs = z.object({
  prompt: z.string().min(1).optional().describe(
    "Prompt to use instead of prompt.md",
  ),
});
type PromptArgs = z.infer<typeof PromptArgs>;

interface Handle {
  name: string;
}
interface Writer {
  writeAll(b: Uint8Array): Promise<Handle>;
  writeText(t: string): Promise<Handle>;
  writeLine(t: string): Promise<void>;
  finalize(): Promise<Handle>;
}
interface Ctx {
  globalArgs: GlobalArgs;
  repoDir: string;
  logger: { info(m: string, p?: Record<string, unknown>): void };
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
    o?: { tags?: Record<string, string> },
  ): Promise<Handle>;
  createFileWriter(
    spec: string,
    name: string,
    o?: { tags?: Record<string, string>; streaming?: boolean },
  ): Writer;
  readResource?(name: string): Promise<Record<string, unknown> | null>;
  modelType?: string;
  modelId?: string;
  dataRepository?: {
    findByName(type: string, id: string, name: string): Promise<unknown>;
  };
  signal?: AbortSignal;
  /** Tests only: a fake model endpoint for the real run. */
  _baseUrl?: string;
}

/** Only a subscription token may start a run: an API key would be billed. */
export function subscriptionToken(t: string | undefined): string {
  const token = t?.trim() ?? "";
  if (!token) {
    throw new Error(
      "no token: run `claude setup-token`, store it with `swamp vault put`, and set the token global argument to its vault reference",
    );
  }
  if (!token.startsWith("sk-ant-oat")) {
    throw new Error(
      "the token is not a Claude subscription token (sk-ant-oat…). API keys are refused, so nothing is billed per token",
    );
  }
  return token;
}

const LIMIT = /usage limit|rate.?limit|hit your .*limit/i;
const AUTH = /authenticat|oauth|\b401\b|\b403\b|invalid.*token/i;

// The stream comes from the container: a wrong type must not cost the record.
const number = (x: unknown) => (Number.isFinite(x) ? x as number : null);
const object = (x: unknown) =>
  x && typeof x === "object" && !Array.isArray(x) ? x : null;

/** How a run ended. */
export function outcomeOf(t: Turn, problems: string[]): string {
  if (problems.length) return "undeclared-context";
  if (t.timedOut) return "timeout";
  const said = `${t.result?.result ?? ""} ${t.stderr}`;
  if (t.result && t.result.is_error !== true && t.exitCode === 0) return "ok";
  if (t.rateLimit?.status === "rejected" || LIMIT.test(said)) {
    return "subscription-limit";
  }
  return AUTH.test(said) ? "auth-error" : "agent-error";
}

/** Write the step, execution and environment records. A fault here never costs the run itself. */
async function recordAll(
  o: Awaited<ReturnType<typeof open>>,
  ctx: Ctx,
  r: {
    id: string;
    token: string;
    sessionId?: string;
    session: Uint8Array;
    first: string;
    last: string;
  },
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  let dir: string | undefined;
  try {
    dir = await unpack(r.session);
    Object.assign(
      out,
      await recordRun({
        container: r.id,
        runId: o.runId,
        sessionId: r.sessionId,
        sessionRoot: dir,
        first: r.first,
        last: r.last,
        secret: r.token,
        known: async (name) => !!(await ctx.readResource?.(name)),
        file: async (spec, name, data) => {
          const w = ctx.createFileWriter(spec, name, { tags: o.tags });
          o.handles.push(await w.writeAll(data));
        },
        write: async (spec, name, data, tags) => {
          o.handles.push(
            await ctx.writeResource(spec, name, data, {
              tags: { ...o.tags, ...tags },
            }),
          );
        },
      }),
    );
    // Its objects are compressed, so a token inside cannot be blanked out: then it is not kept.
    if (await new History(r.id).contains(r.token)) {
      out.history = "not kept: a version of a file held the subscription token";
    } else {
      await o.file("history", await new History(r.id).bundle());
      out.history = "kept";
    }
  } catch (e) {
    out.error = (e as Error).message.split(r.token).join("[REDACTED]");
    o.say(`recording incomplete: ${out.error}`);
  } finally {
    if (dir) await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
  return out;
}

/** One call: a run id shared by the names and tags of everything it writes. */
async function open(args: PromptArgs, ctx: Ctx) {
  const dir = ctx.globalArgs.contextDir;
  const c = await loadContext(
    isAbsolute(dir) ? dir : join(ctx.repoDir, dir),
    args.prompt,
  );
  const at = new Date().toISOString();
  const runId = `${at.replace(/[-:]|\.\d+Z$/g, "").toLowerCase()}-${
    crypto.randomUUID().slice(0, 6)
  }`;
  const tags = { runId, contextHash: c.hash.slice(0, 16) };
  const handles: Handle[] = [];
  const say = (msg: string) => ctx.logger.info("{msg}", { msg });
  const file = async (spec: string, data: Uint8Array | string) => {
    const w = ctx.createFileWriter(spec, `${spec}-${runId}`, { tags });
    handles.push(
      await (typeof data === "string" ? w.writeText(data) : w.writeAll(data)),
    );
  };
  const resource = async (spec: string, data: Record<string, unknown>) => {
    handles.push(
      await ctx.writeResource(spec, `${spec}-${runId}`, data, { tags }),
    );
  };
  return { c, at, runId, tags, handles, say, file, resource };
}

/** Store the declared context, build the image and run the preflight. */
async function prepare(o: Awaited<ReturnType<typeof open>>, ctx: Ctx) {
  const { c, runId, say } = o;
  // Files and skills, stored once for every run that uses the same ones; the rest is in `context`.
  const own = c.files.filter((f) => /^(files|skills)\//.test(f.path));
  const bundle = own.length
    ? `bundle-${(await sha256(JSON.stringify(own))).slice(0, 16)}`
    : null;
  await o.resource("context", {
    runId,
    contextHash: c.hash,
    settings: c.settings,
    prompt: c.prompt,
    systemPrompt: c.systemPrompt ?? null,
    skills: c.skills,
    files: c.files,
    bundle,
  });
  if (
    bundle &&
    !(await ctx.dataRepository?.findByName(
      ctx.modelType!,
      ctx.modelId!,
      bundle,
    ))
  ) {
    const tops = [...new Set(own.map((f) => f.path.split("/")[0]))];
    const w = ctx.createFileWriter("bundle", bundle, {});
    o.handles.push(await w.writeAll(await gzip(await tarFolder(c.dir, tops))));
  }
  const image = await ensureImage(c.settings, say);
  say("preflight: capturing the request Claude Code would send");
  const pre = await preflight(image.tag, c);
  await o.file("request", JSON.stringify(pre.request, null, 2));
  return { image, pre };
}

async function doPreview(args: PromptArgs, ctx: Ctx) {
  const o = await open(args, ctx);
  try {
    const { image, pre } = await prepare(o, ctx);
    await o.resource("preview", {
      runId: o.runId,
      contextHash: o.c.hash,
      image,
      clean: pre.problems.length === 0,
      problems: pre.problems,
      loaded: pre.init,
      pluginsSwitchedOff: pre.plugins,
    });
    o.say(
      pre.problems.length
        ? `not clean: ${pre.problems.join("; ")}`
        : `clean: only the declared context would be sent (request-${o.runId})`,
    );
    return { dataHandles: o.handles };
  } finally {
    await Deno.remove(o.c.dir, { recursive: true });
  }
}

async function doRun(args: PromptArgs, ctx: Ctx) {
  const token = subscriptionToken(ctx.globalArgs.token);
  const o = await open(args, ctx);
  const c: Context = o.c, s = c.settings;
  try {
    const { image, pre } = await prepare(o, ctx);
    const base = {
      runId: o.runId,
      contextHash: c.hash,
      startedAt: o.at,
      extensionVersion: VERSION,
      claudeCode: s.claudeCode,
      model: s.model,
      effort: s.effort ?? null,
      image,
      pluginsSwitchedOff: pre.plugins,
    };
    if (pre.problems.length && s.strict) {
      await o.resource("run", {
        ...base,
        outcome: "refused",
        problems: pre.problems,
        answer: "",
        finishedAt: new Date().toISOString(),
      });
      throw new Error(
        `refused before any model call, undeclared context:\n- ${
          pre.problems.join("\n- ")
        }`,
      );
    }
    ctx.signal?.throwIfAborted(); // cancelled while the image was built: spend nothing
    const timeoutSec = s.timeoutMinutes * 60;
    const id = await start(
      image.tag,
      s,
      timeoutSec + 1800,
      o.runId,
      !!ctx._baseUrl,
    );
    // A cancelled run must not go on using the plan.
    ctx.signal?.addEventListener("abort", () => remove(id));
    try {
      ctx.signal?.throwIfAborted();
      await install(id, c, pre.plugins);
      const first = await History.snapshot(id);
      const clean = (t: string) => redact(t, token);
      // From here on every fault is noted in the run record, never thrown before it is written:
      // the tokens are spent.
      const faults: string[] = [];
      const attempt = async <T>(what: string, or: T, f: () => Promise<T>) => {
        try {
          return await f();
        } catch (e) {
          faults.push(`${what}: ${clean((e as Error).message)}`);
          return or;
        }
      };
      if (!await traceable(id)) {
        faults.push(
          "strace does not work here: R and Python runs, files read and hosts are not recorded",
        );
      }
      const transcript = ctx.createFileWriter(
        "transcript",
        `transcript-${o.runId}`,
        { tags: o.tags, streaming: true },
      );
      ctx.signal?.throwIfAborted();
      o.say(`running ${s.model} on the subscription (${o.runId})`);
      const turn = await attempt<Turn>(
        "Claude Code",
        {
          exitCode: -1,
          timedOut: false,
          stderr: "Docker failed; see recording",
        },
        () =>
          runClaude({
            container: id,
            ctx: c,
            token,
            timeoutSec,
            baseUrl: ctx._baseUrl,
            onLine: (l) => transcript.writeLine(clean(l)),
          }),
      );
      o.handles.push(await transcript.finalize());
      const problems = [
        ...pre.problems,
        ...(turn.init ? checkInit(c, turn.init) : []),
      ];
      const outcome = outcomeOf(turn, s.strict ? problems : []);
      if (s.keepPages) {
        await attempt("page copies", undefined, () => pagesDone(id));
      }
      await attempt("ending leftover processes", undefined, () => settle(id));
      const changes = await attempt("file list", [], () => workChanges(id, c));
      const take = (
        spec: string,
        dir: string,
        files: () => Promise<string[]>,
      ) =>
        attempt(spec, { data: new Uint8Array(), secretHits: 0 }, async () => {
          const t = await takeFiles(id, dir, await files(), token);
          await o.file(spec, t.data);
          return t;
        });
      const work = await take(
        "workspace",
        "/work",
        () =>
          Promise.resolve(
            changes.filter((x) => x.change !== "deleted").map((x) => x.path),
          ),
      );
      const projects = "/home/agent/.claude/projects";
      const session = await take(
        "session",
        projects,
        () => listFiles(id, projects),
      );
      const stray = await attempt("stray paths", [], () => strayPaths(id));
      const last = await attempt(
        "last snapshot",
        "",
        () => History.snapshot(id),
      );
      const recording = await recordAll(o, ctx, {
        id,
        token,
        sessionId: turn.init?.sessionId,
        session: session.data,
        first,
        last,
      });
      const error = [...faults, ...(recording.error ? [recording.error] : [])]
        .join("; ");
      const r = turn.result ?? {};
      const answer = clean(String(r.result ?? ""));
      await o.resource(
        "run",
        redact({
          ...base,
          outcome,
          problems,
          answer,
          exitCode: turn.exitCode,
          stderr: turn.stderr.slice(-4000),
          loaded: turn.init ?? null,
          sessionId: turn.init?.sessionId ?? null,
          numTurns: number(r.num_turns),
          usage: object(r.modelUsage),
          listPriceUsd: number(r.total_cost_usd),
          billing: "subscription",
          rateLimit: object(turn.rateLimit),
          workspaceChanges: changes,
          strayPaths: stray,
          recording: { ...recording, ...(error ? { error } : {}) },
          secretHits: work.secretHits + session.secretHits,
          finishedAt: new Date().toISOString(),
        }, token),
      );
      if (outcome !== "ok") {
        throw new Error(
          `run ${o.runId} ended as ${outcome}: ${
            clean([...problems, answer || turn.stderr].join("; ")).slice(0, 600)
          } (everything it left is in the datastore)`,
        );
      }
      o.say(`done: ${changes.length} files changed in /work`);
      return { dataHandles: o.handles };
    } finally {
      await remove(id);
    }
  } finally {
    await Deno.remove(c.dir, { recursive: true });
  }
}

/** Never expire, never drop a version. */
const keep = { lifetime: "infinite", garbageCollection: "100y" } as const;

const ImageSchema = z.object({ tag: z.string(), id: z.string() });

/** What Claude Code reported as loaded. */
const LoadedSchema = z.object({
  model: z.string(),
  version: z.string(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  plugins: z.array(z.string()),
  agents: z.array(z.string()),
  mcpServers: z.array(z.string()),
  memory: z.boolean(),
  apiKeySource: z.string(),
  sessionId: z.string(),
});

/** Model definition (the older spelling of behavior, which every swamp version loads). */
export const model = {
  type: "@vcjdeboer/session-cleanroom",
  version: "2026.12.23.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    context: {
      description:
        "The declared context, written before anything runs: settings, prompt, system prompt, skills and every file with its SHA-256.",
      schema: z.object({
        runId: z.string(),
        contextHash: z.string(),
        settings: z.record(z.string(), z.unknown()),
        prompt: z.string(),
        systemPrompt: z.string().nullable(),
        skills: z.array(z.string()),
        files: z.array(z.object({
          path: z.string(),
          sha256: z.string(),
          size: z.number(),
        })),
        bundle: z.string().nullable().describe(
          "Name of the bundle with the files and skills",
        ),
      }),
      ...keep,
    },
    preview: {
      description:
        "Outcome of a preview: whether only the declared context would be sent.",
      schema: z.object({
        runId: z.string(),
        contextHash: z.string(),
        image: ImageSchema,
        clean: z.boolean(),
        problems: z.array(z.string()),
        loaded: LoadedSchema,
        pluginsSwitchedOff: z.array(z.string()),
      }),
      ...keep,
    },
    run: {
      description:
        "One run: outcome, the agent's answer, what was loaded, tokens, subscription limits and the files it changed.",
      schema: z.object({
        runId: z.string(),
        contextHash: z.string(),
        outcome: z.enum([
          "ok",
          "refused",
          "undeclared-context",
          "timeout",
          "subscription-limit",
          "auth-error",
          "agent-error",
        ]),
        problems: z.array(z.string()),
        answer: z.string(),
        model: z.string(),
        image: ImageSchema,
        startedAt: z.string(),
        finishedAt: z.string(),
        extensionVersion: z.string(),
        claudeCode: z.string(),
        effort: z.string().nullable(),
        pluginsSwitchedOff: z.array(z.string()),
        // Absent when the run was refused before it started.
        exitCode: z.number().optional(),
        stderr: z.string().optional().describe("Its last 4000 characters"),
        loaded: LoadedSchema.nullable().optional(),
        sessionId: z.string().nullable().optional(),
        numTurns: z.number().nullable().optional(),
        usage: z.record(z.string(), z.unknown()).nullable().optional()
          .describe("Tokens per model, as Claude Code reports them"),
        listPriceUsd: z.number().nullable().optional().describe(
          "What the tokens would cost on the API; not money spent",
        ),
        billing: z.literal("subscription").optional(),
        rateLimit: z.record(z.string(), z.unknown()).nullable().optional()
          .describe("State of the subscription limits"),
        workspaceChanges: z.array(z.object({
          path: z.string(),
          change: z.enum(["created", "changed", "deleted"]),
          sha256: z.string().optional(),
        })).optional(),
        strayPaths: z.array(z.string()).optional().describe(
          "Paths touched outside /work: not kept (at most 500)",
        ),
        recording: z.object({
          steps: z.number().optional(),
          executions: z.number().optional(),
          unlinked: z.number().optional().describe(
            "Commands that match no tool call",
          ),
          pages: z.number().optional(),
          history: z.string().optional().describe("kept, or why not"),
          error: z.string().optional().describe("What is missing, and why"),
        }).optional(),
        secretHits: z.number().optional().describe(
          "Times the token was removed from stored files",
        ),
      }),
      ...keep,
    },
    step: {
      description:
        "One turn of the agent, in session-agent's format: prompt, answer, commands, tool calls, web searches and fetches, files, inputs and R/Python environments.",
      schema: StepSchema,
      ...keep,
    },
    subagent: {
      description: "One turn of a subagent, in session-agent's format.",
      schema: SubagentSchema,
      ...keep,
    },
    execution: {
      description:
        "One shell command as it really ran: exit code, every R and Python process with its script, exit code and loaded packages, the files read and changed with their SHA-256, and the hosts contacted.",
      schema: ExecutionSchema,
      ...keep,
    },
    environment: {
      description:
        "One R or Python installation with every installed package, in session-agent's format.",
      schema: EnvSnapshotSchema,
      ...keep,
    },
    page: {
      description:
        "A page the agent fetched, copied right after: address, status, type, size and SHA-256.",
      schema: PageSchema,
      ...keep,
    },
    toolOutput: {
      description: "The full text of a tool result too long for its step.",
      schema: ToolOutputSchema,
      ...keep,
    },
  },
  files: {
    pageContent: {
      description:
        "The content of a fetched page, as the site served it (gzip).",
      contentType: "application/gzip",
      ...keep,
    },
    history: {
      description:
        "The files of /work before and after each shell command and at the end: a git bundle (`git clone` opens it). The commits named in step and execution records are in it.",
      contentType: "application/octet-stream",
      ...keep,
    },
    bundle: {
      description:
        "The declared files and skills (gzip tar), stored once for all runs that use the same ones.",
      contentType: "application/gzip",
      ...keep,
    },
    request: {
      description:
        "The first model request, captured by the preflight: exactly what the model is given.",
      contentType: "application/json",
      ...keep,
    },
    transcript: {
      description: "Claude Code's event stream, written while it runs.",
      contentType: "application/x-ndjson",
      streaming: true,
      ...keep,
    },
    session: {
      description:
        "Claude Code's own session files, subagents included (gzip tar).",
      contentType: "application/gzip",
      ...keep,
    },
    workspace: {
      description:
        "Every file of /work the agent made or changed, as it was at the end (gzip tar). Unchanged input files are in the bundle.",
      contentType: "application/gzip",
      ...keep,
    },
  },
  methods: {
    preview: {
      description:
        "Free dry run: store the declared context and the exact request the model would get, and report anything undeclared. No model call, no token. Needs Docker.",
      kind: "action",
      arguments: PromptArgs,
      execute: doPreview,
    },
    run: {
      description:
        "Preflight, then run Claude Code in a fresh container on the Claude subscription, and store everything it leaves. Refuses to start when undeclared context is found. Needs Docker.",
      kind: "action",
      arguments: PromptArgs,
      execute: doRun,
    },
  },
};
