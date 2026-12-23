/**
 * record — session-agent's records for a cleanroom run, plus one `execution` per shell command.
 *
 * Steps, subagents, long outputs and environments come from Claude Code's own session files through
 * session-agent's parser (copied unchanged in ./session_agent). Executions come from the recorder in
 * the container: what each command really ran, read, wrote and contacted.
 *
 * @module
 */
import { z } from "npm:zod@4.1.13";
import { sh } from "./docker.ts";
import { gzip, redact, scrubBytes } from "./collect.ts";
import { History } from "./history.ts";
import { PAGE_SECONDS, REC } from "./recorder.ts";
import { type Interpreter, interpreters, parseTrace } from "./trace.ts";
import { type Entry, readEntries } from "./session_agent/transcript.ts";
import { buildSteps, type StepDraft } from "./session_agent/step.ts";
import { findSubagents } from "./session_agent/subagents.ts";
import { sha256Hex, shortId } from "./session_agent/hash.ts";
import { packagesHash } from "./session_agent/env.ts";
import { anonymiser } from "./session_agent/anonymise.ts";
import {
  type EnvSnapshot,
  FileRecordSchema,
  InputSchema,
  type Package,
  PackageSchema,
  StepSchema as AgentStepSchema,
  SubagentTurnSchema,
} from "./session_agent/schemas.ts";

/** A step: session-agent's record, whose inputs also hold files that programs opened. */
export const StepSchema = AgentStepSchema.extend({
  runId: z.string().describe("The cleanroom run"),
  inputs: z.array(InputSchema.extend({
    via: z.enum(["read", "opened"]).describe(
      "read: opened with the Read tool; opened: a program the agent ran opened it",
    ),
  })).describe("Files of /work the step read without changing them"),
  executions: z.array(z.string()).describe(
    "Names of the step's execution records",
  ),
});

/** A subagent turn, as session-agent records it. */
export const SubagentSchema = SubagentTurnSchema.extend({
  runId: z.string().describe("The cleanroom run"),
  executions: z.array(z.string()).describe(
    "Names of the turn's execution records",
  ),
});

const InterpreterRunSchema = z.object({
  language: z.enum(["R", "python"]),
  program: z.string().describe("The program that was started"),
  argv: z.array(z.string()).describe("Its arguments, the program included"),
  script: z.string().optional().describe(
    "The script it ran; absent for inline code",
  ),
  scriptSha256: z.string().optional().describe(
    "SHA-256 of that script as it was run (scripts in /work)",
  ),
  startedAt: z.string(),
  exitCode: z.number().optional().describe(
    "Exit code of this process; absent when it was killed",
  ),
  environment: z.string().optional().describe("Name of the environment record"),
  loaded: z.array(z.object({
    name: z.string(),
    version: z.string().optional(),
  })).describe("Packages it loaded, with the installed version when known"),
}).describe("One R or Python process");

/** One shell command as it really ran. */
export const ExecutionSchema = z.object({
  runId: z.string(),
  owner: z.string().optional().describe(
    "The step or subagent record whose tool call ran it",
  ),
  toolUseId: z.string().optional().describe("That Bash call"),
  command: z.string().describe("The command line the agent gave"),
  cwd: z.string(),
  startedAt: z.string(),
  endedAt: z.string().optional().describe("Absent when it was stopped"),
  exitCode: z.number().optional().describe("Absent when it was stopped"),
  interpreters: z.array(InterpreterRunSchema).describe(
    "Every R and Python process it started, directly or through other programs",
  ),
  reads: z.array(z.object({
    path: z.string(),
    sha256: z.string().describe("Content when the command started"),
    bytes: z.number(),
  })).describe("Files of /work its programs opened for reading"),
  changes: z.array(z.object({
    path: z.string(),
    change: z.enum(["created", "changed", "deleted"]),
    sha256: z.string().describe("Content when it ended; empty when deleted"),
    bytes: z.number(),
  })).describe(
    "Files of /work that differ after it (commands running at the same time share theirs)",
  ),
  unkept: z.array(z.string()).describe(
    "Files of /work it wrote that the history does not hold (too large, ignored or already gone)",
  ),
  outside: z.array(z.string()).describe(
    "Files outside /work it wrote, without system and temporary R/Python files",
  ),
  hosts: z.array(z.string()).describe("Host names it looked up"),
  commitBefore: z.string().describe("Snapshot of /work before it"),
  commitAfter: z.string().describe("Snapshot after it; empty when stopped"),
});

/** A copy of a page the agent fetched. */
export const PageSchema = z.object({
  runId: z.string(),
  owner: z.string().optional().describe("The step or subagent record"),
  toolUseId: z.string().describe("The WebFetch call"),
  url: z.string().describe("The address the agent asked for"),
  finalUrl: z.string().optional().describe("Where redirects led"),
  httpStatus: z.number().optional(),
  contentType: z.string().optional(),
  fetchedAt: z.string().describe(
    "When this copy was downloaded: right after the agent's own fetch",
  ),
  bytes: z.number().optional(),
  sha256: z.string().optional(),
  agentBytes: z.number().optional().describe(
    "Size the agent's own fetch reported; when it differs from bytes, the site served something else",
  ),
  file: z.string().optional().describe("Name of the pageContent file"),
  error: z.string().optional().describe("Why there is no copy"),
});

type Execution = z.infer<typeof ExecutionSchema>;
type FileRecord = z.infer<typeof FileRecordSchema>;

/** Results longer than this are kept in a toolOutput record (session-agent's limit). */
const INLINE_CHARS = 64_000;
const MAX_DEPTH = 5;
const dec = new TextDecoder(), enc = new TextEncoder();
const iso = (ms: number) => new Date(ms).toISOString();

/** The files of one recorded command. */
interface Raw {
  command: string;
  cwd: string;
  before: string;
  after: string;
  start: number;
  end?: number;
  exit?: number;
  trace: string;
}

/** Files of the recorder's folders, by folder: one stream, "<folder> <file> <bytes>\n<content>\n" each. */
async function readFolders(
  id: string,
  dir: string,
  files: string[],
): Promise<Map<string, Record<string, Uint8Array>>> {
  const b = await sh(
    id,
    `mkdir -p ${REC}/${dir} && cd ${REC}/${dir} && for d in $(ls); do ` +
      `for f in ${files.join(" ")}; do ` +
      '[ -f "$d/$f" ] && { echo "$d $f $(stat -c %s "$d/$f")"; cat "$d/$f"; echo; }; ' +
      "done; done; true",
  );
  const all = new Map<string, Record<string, Uint8Array>>();
  for (let i = 0; i < b.length;) {
    const nl = b.indexOf(10, i);
    const [d, f, n] = dec.decode(b.subarray(i, nl)).split(" ");
    const from = nl + 1, to = from + Number(n);
    if (nl < i || !/^\d+$/.test(n) || to > b.length) {
      throw new Error(`the recording in ${dir} is damaged`);
    }
    all.set(d, { ...all.get(d), [f]: b.subarray(from, to) });
    i = to + 1;
  }
  return all;
}

/** Read the recorder's files out of the container. */
async function readRaw(id: string): Promise<Raw[]> {
  const all = [
    ...(await readFolders(id, "commands", [
      "command",
      "cwd",
      "before",
      "after",
      "start",
      "end",
      "exit",
      "trace",
    ])).values(),
  ].map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, dec.decode(v)]),
    ) as Record<string, string>
  );
  const num = (s?: string) => (s?.trim() ? Number(s) : undefined);
  return all.filter((r) => r.start).map((r) => ({
    command: r.command ?? "",
    cwd: (r.cwd ?? "").trim(),
    before: (r.before ?? "").trim(),
    after: (r.after ?? "").trim(),
    start: Number(r.start),
    end: num(r.end),
    exit: num(r.exit),
    trace: r.trace ?? "",
  })).sort((a, b) => a.start - b.start);
}

const SNAP: Record<"R" | "python", string> = {
  R: 'cat(R.version.string, "\\n"); cat(R.home(), "\\n"); ' +
    'ip <- installed.packages()[, c("Package","Version"), drop=FALSE]; ' +
    'cat(paste(ip[,1], ip[,2], sep="=="), sep="\\n")',
  python: `import sys, importlib.metadata as m
print(sys.version.split()[0]); print(sys.executable)
for d in m.distributions(): print(f"{d.metadata['Name']}=={d.version}")
# Which package a module belongs to (yaml is PyYAML); Python 3.10 and later.
for k, v in getattr(m, "packages_distributions", dict)().items(): print(f"@{k}={v[0]}")`,
};

/** Ask an interpreter in the container for its version and packages. */
async function snapshotEnv(
  id: string,
  language: "R" | "python",
  program: string,
  cwd: string,
): Promise<{ snap: EnvSnapshot; modules: Map<string, string> }> {
  // `R` takes an expression too, but prints its banner around it.
  const exe = language === "R" ? program.replace(/\/R$/, "/Rscript") : program;
  const flag = language === "R" ? "-e" : "-c";
  const s = { language, interpreter: program };
  try {
    const q = (x: string) => `'${x.replaceAll("'", `'\\''`)}'`;
    const lines = dec.decode(
      await sh(
        id,
        `cd ${q(cwd)} 2>/dev/null; timeout 60 ${q(exe)} ${flag} "$(cat)"`,
        enc.encode(SNAP[language]),
      ),
    ).split("\n").map((l) => l.trim());
    const packages: Package[] = lines.slice(2).filter((l) =>
      l.includes("==") && !l.startsWith("@")
    )
      .map((l) => {
        const [name, version] = l.split("==");
        return PackageSchema.parse({ name, version });
      });
    const modules = new Map(
      lines.slice(2).filter((l) => l.startsWith("@"))
        .map((l) => l.slice(1).split("=") as [string, string]),
    );
    const snap: EnvSnapshot = {
      ...s,
      status: "ok",
      version: lines[0],
      path: lines[1],
      packages,
      packagesHash: await packagesHash(packages),
    };
    return { snap, modules };
  } catch (e) {
    return {
      snap: { ...s, status: "unavailable", error: (e as Error).message },
      modules: new Map(),
    };
  }
}

/** Wait until the page copies that were started are finished. */
export async function pagesDone(id: string): Promise<void> {
  await sh(
    id,
    `cd ${REC}/pages 2>/dev/null || exit 0; for i in $(seq ${
      PAGE_SECONDS + 5
    }); do [ "$(ls | wc -l)" = "$(ls */done 2>/dev/null | wc -l)" ] && break; sleep 1; done`,
  );
}

/** What `record` needs to write. */
export type Write = (
  spec: string,
  name: string,
  data: Record<string, unknown>,
  tags?: Record<string, string>,
) => Promise<void>;

const norm = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "_");
const inWork = (p: string) => (p.startsWith("/work/") ? p.slice(6) : undefined);
const NOISE =
  /^\/(dev|proc|sys|usr|lib|etc|var|run|bin|opt)\/|^\/home\/agent\/\.(claude|cleanroom|cache)|^\/tmp\/(claude-|Rtmp)|^pipe:|^socket:|^\/$/;

/**
 * Write the records of a finished run.
 *
 * `sessionRoot` is the unpacked copy of the container's ~/.claude/projects.
 */
export async function recordRun(o: {
  container: string;
  runId: string;
  sessionId: string | undefined;
  /** Number of its first step in the conversation. */
  firstStep: number;
  sessionRoot: string;
  /** Snapshots of /work before Claude Code started and after it ended. */
  first: string;
  last: string;
  secret: string;
  write: Write;
  file: (spec: string, name: string, data: Uint8Array) => Promise<void>;
  /** Whether an environment record exists already, from an earlier run. */
  known: (name: string) => Promise<boolean>;
}): Promise<
  {
    steps: number;
    executions: number;
    unlinked: number;
    pages: number;
    error?: string;
  }
> {
  const history = new History(o.container);
  // Session files name the container's folder; the parser must find the copy.
  const HERE = "/home/agent/.claude/projects";
  const root = await Deno.realPath(o.sessionRoot);
  const keys = anonymiser({ projectDirs: [], homes: [], enabled: false });
  const clean = <T>(v: T): T =>
    redact(v, o.secret, (t) => keys.text(t.split(root).join(HERE)));
  const write: Write = (spec, name, data, tags) =>
    o.write(spec, name, clean({ ...data, runId: o.runId }), tags);

  // 1. The conversation: steps and their subagents, in session-agent's terms.
  interface Turn {
    name: string;
    draft: StepDraft;
    parentStep: string;
    link?: { launchToolUseId: string; agentId: string };
    parentSubagent?: string;
  }
  const turns: Turn[] = [];
  const entriesOf = async (path: string): Promise<Entry[]> => {
    const t = await Deno.readTextFile(path);
    await Deno.writeTextFile(path, t.split(HERE).join(root));
    const entries = (await readEntries(path, 0)).entries;
    // The run is over: a turn still open was cut off. The parser leaves open turns out unless
    // something ends them, so end it the way Claude Code marks an interruption.
    const last = entries.at(-1);
    if (last) {
      entries.push({
        ...last,
        type: "user",
        uuid: "",
        message: { role: "user", content: "[Request interrupted by user]" },
        raw: {},
      } as Entry);
    }
    return entries;
  };
  if (o.sessionId) {
    const sdir = `${root}/-work/${o.sessionId}`;
    const entries = await entriesOf(`${sdir}.jsonl`).catch((e) => {
      if (e instanceof Deno.errors.NotFound) return [];
      throw e;
    });
    const follow = async (
      d: StepDraft,
      owner: string,
      parentStep: string,
      depth: number,
    ) => {
      if (depth > MAX_DEPTH || !d.subagentLaunches.length) return;
      for (const ref of await findSubagents(sdir, d.subagentLaunches)) {
        const base = `${owner}-${ref.agentId}`;
        const subs = await buildSteps(
          await entriesOf(ref.transcriptPath),
          sdir,
          0,
          "/work",
        );
        for (const [k, s] of subs.entries()) {
          const name = k ? `${base}-${k}` : base;
          turns.push({
            name,
            draft: s,
            parentStep,
            link: { launchToolUseId: ref.toolUseId, agentId: ref.agentId },
            ...(owner === parentStep ? {} : { parentSubagent: owner }),
          });
          await follow(s, name, parentStep, depth + 1);
        }
      }
    };
    for (
      const d of await buildSteps(
        entries,
        sdir,
        o.firstStep,
        "/work",
      )
    ) {
      const name = `step-${o.runId}-${String(d.index).padStart(4, "0")}`;
      turns.push({ name, draft: d, parentStep: name });
      await follow(d, name, name, 1);
    }
  }

  // 2. The commands, each linked to the tool call that ran it.
  const raws = await readRaw(o.container);
  const calls = turns.flatMap((t) =>
    t.draft.commands.map((c) => ({ turn: t, c, used: false }))
  );
  // Claude Code hands the command to `eval` in single quotes.
  const quoted = (s: string) => s.replaceAll("'", `'"'"'`);
  const link = (r: Raw) => {
    const near = calls.filter((x) => {
      const at = Date.parse(x.c.startedAt ?? "");
      return !x.used && at <= r.start + 2000;
    });
    near.sort((a, b) => {
      const off = (x: typeof a) =>
        Math.abs(Date.parse(x.c.startedAt ?? "") - r.start);
      return off(a) - off(b);
    });
    const hit =
      near.find((x) => r.command.includes(`eval '${quoted(x.c.command)}' `)) ??
        // Rewritten by Claude Code: the only call running at that moment.
        ((open) => (open.length === 1 ? open[0] : undefined))(
          near.filter((x) =>
            (Date.parse(x.c.endedAt ?? "") || Infinity) >= r.start
          ),
        );
    if (hit) hit.used = true;
    return hit;
  };

  const environments = new Map<
    string,
    { snap: EnvSnapshot; modules: Map<string, string>; record?: string }
  >();
  const environment = async (i: Interpreter, cwd: string) => {
    let program = i.path;
    if (i.language === "python" && !/\/python[\d.]*$/.test(program)) {
      // A script: its first line names the interpreter.
      const line = dec.decode(
        await sh(
          o.container,
          'IFS= read -r p; head -c 300 -- "$p" 2>/dev/null | head -n 1 | tr -d "\\0"',
          enc.encode(program + "\n"),
        ),
      );
      program = line.match(/^#!\s*(\S*python[\d.]*)/)?.[1] ?? "python3";
    }
    // A relative program is another one in another folder.
    const key = `${i.language} ${program} ${
      program.startsWith("/") ? "" : cwd
    }`;
    let e = environments.get(key);
    if (!e) {
      const { snap, modules } = await snapshotEnv(
        o.container,
        i.language,
        program,
        cwd,
      );
      e = { snap, modules };
      if (snap.status === "ok") {
        // The same identity and name as session-agent's environment records.
        e.record = `${i.language}-${await shortId(JSON.stringify([
          snap.language,
          snap.version ?? "",
          snap.path ?? "",
          snap.packagesHash,
        ]))}`;
        const known = [...environments.values()].some((x) =>
          x.record === e!.record
        );
        if (!known && !(await o.known(e.record))) {
          await o.write("environment", e.record, clean({ ...snap }));
        }
      }
      environments.set(key, e);
    }
    return e;
  };

  interface Done {
    name: string;
    turn?: Turn;
    x: Execution;
    environments: { key: string; snap: EnvSnapshot; record?: string }[];
  }
  const done: Done[] = [];
  let unlinked = 0;
  for (const [n, r] of raws.entries()) {
    const call = link(r);
    if (!call) unlinked++;
    const t = parseTrace(r.trace);
    const before = await history.tree(r.before);
    const all = await history.diff(r.before, r.after);
    const diffs = all.filter((d) => d.change !== "omitted");
    const after = r.after ? await history.tree(r.after) : before;
    const paths = (write: boolean) => [
      ...new Set(
        t.opens.filter((x) => x.write === write).map((x) => x.path),
      ),
    ];
    const work = (write: boolean) =>
      paths(write).map(inWork).filter((p): p is string => !!p).sort();
    const reads = work(false).filter((p) => before.has(p));
    const changed = new Set(diffs.map((d) => d.path));
    const runs = interpreters(t);
    const scripts = runs.map((i) => i.scriptPath && inWork(i.scriptPath));
    await history.load([
      ...reads.map((p) => before.get(p)),
      ...diffs.map((d) => d.after),
      ...scripts.map((p) => p ? before.get(p) ?? after.get(p) : undefined),
    ]);
    const envs: Done["environments"] = [];
    const ran: Execution["interpreters"] = [];
    for (const [k, i] of runs.entries()) {
      const e = await environment(i, i.cwd ?? r.cwd);
      envs.push({ key: i.path, ...e });
      const versions = new Map(
        (e.snap.packages ?? []).map((p) => [norm(p.name), p.version]),
      );
      // Written and run in one command: the version after it.
      const blob = scripts[k]
        ? (changed.has(scripts[k]!)
          ? after.get(scripts[k]!)
          : before.get(scripts[k]!))
        : undefined;
      ran.push({
        language: i.language,
        program: i.path,
        argv: i.argv,
        ...(i.script ? { script: i.script } : {}),
        ...(blob ? { scriptSha256: history.hash(blob).sha256 } : {}),
        startedAt: iso(i.at),
        ...(i.exitCode !== undefined ? { exitCode: i.exitCode } : {}),
        ...(e.record ? { environment: e.record } : {}),
        loaded: i.loaded.map((name) => {
          const version = versions.get(norm(name)) ??
            versions.get(norm(e.modules.get(name) ?? ""));
          return { name, ...(version ? { version } : {}) };
        }),
      });
    }
    const x: Execution = {
      runId: o.runId,
      ...(call ? { owner: call.turn.name, toolUseId: call.c.toolUseId } : {}),
      command: call?.c.command ?? r.command,
      cwd: r.cwd,
      startedAt: iso(r.start),
      ...(r.end ? { endedAt: iso(r.end) } : {}),
      ...(r.exit !== undefined ? { exitCode: r.exit } : {}),
      interpreters: ran,
      reads: reads.map((path) => ({
        path,
        ...history.hash(before.get(path)),
      })),
      changes: diffs.map((d) => ({
        path: d.path,
        change: d.change as "created" | "changed" | "deleted",
        ...history.hash(d.after),
      })),
      unkept: [
        ...new Set([
          ...work(true).filter((p) =>
            !after.has(p) && !before.has(p) && !/(^|\/)__pycache__\//.test(p)
          ),
          ...all.filter((d) => d.change === "omitted").map((d) => d.path),
        ]),
      ].sort(),
      outside: paths(true).filter((p) => p.startsWith("/") && !inWork(p))
        .filter((p) => !NOISE.test(p)).sort(),
      hosts: t.hosts,
      commitBefore: r.before,
      commitAfter: r.after,
    };
    const name = `execution-${o.runId}-${String(n).padStart(4, "0")}`;
    done.push({ name, turn: call?.turn, x, environments: envs });
    const languages = [...new Set(ran.map((i) => i.language))].sort();
    await write("execution", name, { ...x }, {
      language: languages.join("+") || "shell",
      // Also when the command as a whole succeeded.
      failed: String([x, ...ran].some((y) => (y.exitCode ?? 1) !== 0)),
    });
  }

  // 3. The turns, with what their commands did.
  const store = async (t: Turn) => {
    const d = t.draft;
    const cut = new Map<string, { text: string; name: string }>();
    for (const c of d.toolCalls) {
      const full = clean(c.result);
      if (full.length <= INLINE_CHARS) continue;
      const name = `${t.name}-${c.id}`, half = INLINE_CHARS / 2;
      cut.set(c.id, {
        name,
        text: `${full.slice(0, half)}\n…[${
          full.length - 2 * half
        } chars omitted; full text in output record ${name}]…\n${
          full.slice(-half)
        }`,
      });
      await write("toolOutput", name, {
        owner: t.name,
        toolUseId: c.id,
        tool: c.name,
        chars: full.length,
        sha256: await sha256Hex(full),
        text: full,
      });
    }
    const { index, status, trigger, sessionId, input, output, tokens } = d;
    return {
      index,
      status,
      trigger,
      sessionId,
      input,
      output,
      tokens,
      commands: d.commands.map((c) => {
        const s = c.toolUseId ? cut.get(c.toolUseId) : undefined;
        return s ? { ...c, result: s.text, toolOutputRecord: s.name } : c;
      }),
      toolCalls: d.toolCalls.map((c) => {
        const { result, ...rest } = c;
        return c.name === "Bash"
          ? rest
          : { ...rest, result: cut.get(c.id)?.text ?? result };
      }),
      ...(d.model ? { model: d.model } : {}),
      ...(d.claudeCodeVersion
        ? { claudeCodeVersion: d.claudeCodeVersion }
        : {}),
      ...(d.startedAt ? { startedAt: d.startedAt } : {}),
      ...(d.endedAt ? { endedAt: d.endedAt } : {}),
    };
  };
  const steps = turns.filter((t) => !t.link);
  // Nobody else works in the container, so all that changed between two steps is the earlier one's.
  let from = o.first;
  for (const [k, t] of steps.entries()) {
    const next = Date.parse(steps[k + 1]?.draft.startedAt ?? "");
    const later = Number.isFinite(next)
      ? raws.find((r) => r.start >= next && r.before)
      : undefined;
    const to = k + 1 < steps.length && later ? later.before : o.last;
    const family = turns.filter((x) => x.parentStep === t.name);
    const mine = done.filter((x) => x.turn && family.includes(x.turn));
    const diffs = await history.diff(from, to);
    const [a, b] = [await history.tree(from), await history.tree(to)];
    const inputs = new Map<string, z.infer<typeof StepSchema>["inputs"][0]>();
    for (const x of mine) {
      for (const f of x.x.reads) {
        if (!inputs.has(f.path)) inputs.set(f.path, { ...f, via: "opened" });
      }
    }
    const opened = family.flatMap((x) => x.draft.toolCalls)
      .filter((c) => c.name === "Read")
      .map((c) => inWork(String((c.input as { file_path?: string }).file_path)))
      .filter((p): p is string => !!p);
    const blobOf = (p: string) => a.get(p) ?? b.get(p);
    await history.load([...opened.map(blobOf), ...diffs.map((d) => d.after)]);
    for (const path of opened) {
      const blob = blobOf(path);
      if (blob) inputs.set(path, { path, via: "read", ...history.hash(blob) });
    }
    for (const d of diffs) inputs.delete(d.path);
    const environment: Record<string, unknown> = {};
    for (const e of mine.flatMap((x) => x.environments)) {
      environment[e.key] = {
        status: e.snap.status,
        interpreter: e.snap.interpreter,
        ...(e.snap.version ? { version: e.snap.version } : {}),
        ...(e.snap.packagesHash ? { packagesHash: e.snap.packagesHash } : {}),
        ...(e.record ? { record: e.record } : {}),
        ...(e.snap.error ? { error: e.snap.error } : {}),
      };
    }
    await write("step", t.name, {
      ...await store(t),
      files: diffs.map((d): FileRecord => ({
        path: d.path,
        ...history.hash(d.after),
        committed: d.change !== "omitted",
        ...(d.change === "omitted" ? { reason: "large" as const } : {}),
        ...(d.change === "deleted" ? { reason: "deleted" as const } : {}),
      })),
      inputs: [...inputs.values()].sort((x, y) => (x.path < y.path ? -1 : 1)),
      commit: diffs.length ? to : null,
      environment,
      subagents: family.filter((x) => x.link).map((x) => x.name),
      executions: mine.map((x) => x.name),
    });
    from = to;
  }
  for (const t of turns.filter((x) => x.link)) {
    await write("subagent", t.name, {
      ...await store(t),
      ...t.link,
      parentStep: t.parentStep,
      ...(t.parentSubagent ? { parentSubagent: t.parentSubagent } : {}),
      filesTouched: t.draft.filesTouched,
      executions: done.filter((x) => x.turn === t).map((x) => x.name),
    });
  }

  // 4. The pages it fetched.
  let pages = 0;
  for (
    const p of (await readFolders(o.container, "pages", [
      "event",
      "at",
      "meta",
      "error",
      "body",
    ])).values()
  ) {
    let event, meta;
    try {
      event = JSON.parse(dec.decode(p.event));
      meta = p.meta?.length ? JSON.parse(dec.decode(p.meta)) : {};
    } catch {
      continue;
    }
    const toolUseId = String(event.tool_use_id);
    const turn = turns.find((t) =>
      t.draft.toolCalls.some((c) => c.id === toolUseId)
    );
    const web = turn?.draft.toolCalls.find((c) => c.id === toolUseId)?.web;
    const error = dec.decode(p.error).trim();
    const id = `${o.runId}-${String(pages++).padStart(4, "0")}`;
    const kept = !error && !!p.body;
    if (kept) {
      scrubBytes(p.body, o.secret);
      await o.file("pageContent", `pageContent-${id}`, await gzip(p.body));
    }
    await write("page", `page-${id}`, {
      ...(turn ? { owner: turn.name } : {}),
      toolUseId,
      url: String(event.tool_input?.url),
      ...(meta.url_effective ? { finalUrl: meta.url_effective } : {}),
      ...(meta.http_code ? { httpStatus: meta.http_code } : {}),
      ...(meta.content_type ? { contentType: meta.content_type } : {}),
      fetchedAt: iso(Number(dec.decode(p.at)) || Date.now()),
      ...(kept
        ? {
          bytes: p.body.length,
          sha256: await sha256Hex(p.body),
          file: `pageContent-${id}`,
        }
        : { error: error || "the copy did not finish" }),
      ...(web?.kind === "web_fetch" && web.bytes !== undefined
        ? { agentBytes: web.bytes }
        : {}),
    });
  }
  // Commands in Claude Code's session files that the recorder did not see.
  const unseen = calls.filter((c) => !c.used).length;
  const error = [
    ...(steps.length
      ? []
      : ["Claude Code's session file holds no step; see the transcript"]),
    ...(history.lost.size
      ? [
        `${history.lost.size} snapshots of /work are gone: file changes are incomplete`,
      ]
      : []),
    ...(unseen ? [`${unseen} commands have no execution record`] : []),
  ].join("; ");
  return {
    steps: steps.length,
    executions: done.length,
    unlinked,
    pages,
    ...(error ? { error } : {}),
  };
}
