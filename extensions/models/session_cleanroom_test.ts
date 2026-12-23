import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.16";
import { join } from "jsr:@std/path@1.1.2";
import { model, outcomeOf, subscriptionToken } from "./session_cleanroom.ts";
import { loadContext } from "./_lib/context.ts";
import {
  checkInit,
  checkRequest,
  type ModelRequest,
} from "./_lib/preflight.ts";
import { gzip, scrubBytes, unpack } from "./_lib/collect.ts";
import { interpreters, parseTrace } from "./_lib/trace.ts";
import { type Init, settingsJson } from "./_lib/claude.ts";
import { dockerfile } from "./_lib/docker.ts";

const HELLO = join(import.meta.dirname!, "../../examples/hello");
const TOKEN = "sk-ant-oat01-test-token-0123456789";

async function folder(files: Record<string, string>) {
  const dir = await Deno.makeTempDir();
  for (const [p, t] of Object.entries(files)) {
    await Deno.mkdir(join(dir, p, ".."), { recursive: true });
    await Deno.writeTextFile(join(dir, p), t);
  }
  return dir;
}
const OK = {
  "context.yaml": "claudeCode: 2.1.354\nmodel: claude-haiku-5-5\n",
  "prompt.md": "hi",
  "system-prompt.md": "You are X.",
};

Deno.test("context: loads, hashes, and the hash follows every declared part", async () => {
  const a = await loadContext(HELLO), b = await loadContext(HELLO);
  const c = await loadContext(HELLO, "another prompt");
  assertEquals(a.hash, b.hash);
  assert(a.hash !== c.hash);
  assertEquals(a.skills, ["shout"]);
  // A file, its executable bit, a skill and a setting each change it; an empty folder is refused.
  const skill = "---\nname: s\ndescription: d\n---\n";
  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] + "tools: [Skill]\n",
    "files/a.sh": "x",
    "skills/s/SKILL.md": skill,
  });
  const hashes = new Set<string>();
  const add = async () => {
    const x = await loadContext(dir);
    hashes.add(x.hash);
    await Deno.remove(x.dir, { recursive: true });
  };
  await add();
  await Deno.chmod(join(dir, "files/a.sh"), 0o755);
  await add();
  await Deno.writeTextFile(join(dir, "files/a.sh"), "y");
  await add();
  await Deno.writeTextFile(join(dir, "skills/s/SKILL.md"), skill + "more");
  await add();
  await Deno.writeTextFile(
    join(dir, "context.yaml"),
    OK["context.yaml"] + "tools: [Skill, Read]\n",
  );
  await add();
  assertEquals(hashes.size, 5);
  await Deno.mkdir(join(dir, "skills/empty"));
  await assertRejects(() => loadContext(dir), Error, "empty");
  await Deno.remove(dir, { recursive: true });
  for (const x of [a, b, c]) await Deno.remove(x.dir, { recursive: true });
});

Deno.test("context: refuses what is not declared properly", async () => {
  const bad: [Record<string, string>, string][] = [
    [{ ...OK, "CLAUDE.md": "x" }, "not part of a context folder"],
    [{ ...OK, "context.yaml": OK["context.yaml"] + "tool: [Bash]\n" }, "tool"],
    [
      { ...OK, "context.yaml": "claudeCode: latest\nmodel: m\n" },
      "exact version",
    ],
    [{ ...OK, "system-prompt.md": " " }, "system-prompt.md is missing"],
    [{ ...OK, "prompt.md": "" }, "no prompt"],
    [
      { ...OK, "skills/a/SKILL.md": "---\nname: b\ndescription: d\n---\n" },
      "name: a",
    ],
    [
      { ...OK, "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\n" },
      '"Skill" in tools',
    ],
  ];
  for (const [files, msg] of bad) {
    const dir = await folder(files);
    await assertRejects(() => loadContext(dir), Error, msg);
    await Deno.remove(dir, { recursive: true });
  }
  const dir = await folder({ ...OK, "files/a": "x" });
  await Deno.symlink("/etc/hosts", join(dir, "files/link"));
  await assertRejects(() => loadContext(dir), Error, "symlink");
  await Deno.remove(dir, { recursive: true });
});

Deno.test("context: copies of web pages are off unless asked for", async () => {
  const c = await loadContext(HELLO);
  assertEquals(c.settings.keepPages, false);
  assert(!settingsJson([], c.settings.keepPages).includes("cleanroom/page"));
  assert(!/\bjq\b/.test(dockerfile(c.settings)));
  assert(settingsJson([], true).includes("cleanroom/page"));
  await Deno.remove(c.dir, { recursive: true });
});

Deno.test("token: only a subscription token is accepted", () => {
  assertEquals(subscriptionToken(` ${TOKEN}\n`), TOKEN);
  assertThrows(
    () => subscriptionToken("sk-ant-api03-x"),
    Error,
    "API keys are refused",
  );
  assertThrows(() => subscriptionToken(undefined), Error, "no token");
});

const init = (o: Partial<Init> = {}): Init => ({
  model: "claude-haiku-5-5",
  version: "2.1.354",
  tools: ["Bash", "Read", "Skill", "Write"],
  skills: ["doctor", "shout"],
  plugins: [],
  agents: [],
  mcpServers: [],
  memory: false,
  apiKeySource: "none",
  sessionId: "s",
  ...o,
});

Deno.test("checks: a clean start and request pass; anything extra is reported", async () => {
  const c = await loadContext(HELLO);
  const request = (
    extra = "",
    more: Partial<ModelRequest> = {},
  ): ModelRequest => ({
    system: [
      { text: "x-anthropic-billing-header: a" },
      {
        text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
      },
      { text: c.systemPrompt },
    ],
    tools: ["Bash", "Read", "DeferredToolPlaceholder"].map((name) => ({
      name,
    })),
    messages: [
      { role: "user", content: c.prompt },
      {
        role: "system",
        content: [{
          text:
            "The following skills are available for use with the Skill tool:\n\n" +
            `- shout: ${c.skillText.shout}\n\n${extra}<total_tokens>1 tokens left</total_tokens>`,
        }],
      },
    ],
    ...more,
  });
  assertEquals(checkInit(c, init()), []);
  assertEquals(checkRequest(c, request()), []);
  // Extra text after the skill list must not hide behind it.
  assertEquals(checkRequest(c, request("- other: a skill\n")).length, 1);
  assertEquals(checkRequest(c, request("Contents of CLAUDE.md\n")).length, 1);
  assertEquals(
    checkRequest(c, request("", { tools: [{ name: "WebSearch" }] })).length,
    1,
  );
  assertEquals(
    checkRequest(c, request("", { system: "You are Y." })).length,
    2,
  );
  assertEquals(checkRequest(c, request("", { messages: [] })).length, 1);
  for (
    const o of [
      { apiKeySource: "ANTHROPIC_API_KEY" },
      { memory: true },
      { mcpServers: ["x"] },
      { plugins: ["p"] },
      { skills: [] },
      { version: "2.1.0" },
    ]
  ) assertEquals(checkInit(c, init(o)).length, 1);
  await Deno.remove(c.dir, { recursive: true });
});

Deno.test("scrubBytes keeps the length and finds repeats", () => {
  const b = new TextEncoder().encode("a sec sesecsec");
  assertEquals(scrubBytes(b, "sec"), 3);
  assertEquals(new TextDecoder().decode(b), "a XXX seXXXXXX");
});

Deno.test("outcomes", () => {
  const t = { exitCode: 0, timedOut: false, stderr: "" };
  const err = (result: string) => ({
    ...t,
    exitCode: 1,
    result: { is_error: true, result },
  });
  assertEquals(outcomeOf({ ...t, result: { is_error: false } }, []), "ok");
  assertEquals(outcomeOf({ ...t, result: {} }, ["x"]), "undeclared-context");
  assertEquals(outcomeOf({ ...t, timedOut: true }, []), "timeout");
  assertEquals(
    outcomeOf(err("You've hit your usage limit"), []),
    "subscription-limit",
  );
  assertEquals(
    outcomeOf(err("API Error: 401 authentication_error"), []),
    "auth-error",
  );
  assertEquals(outcomeOf(t, []), "agent-error");
});

Deno.test("trace: interrupted calls, escapes, hosts and killed processes", () => {
  const t = parseTrace([
    `5 1.000 execve("/usr/bin/python3", ["python3", "-u", "a b.py"], 0x1 /* 7 vars */ <unfinished ...>`,
    `6 1.001 openat(AT_FDCWD</work>, "x", O_RDONLY) = -1 ENOENT (No such file)`,
    `5 1.002 <... execve resumed>) = 0`,
    `5 1.003 openat(AT_FDCWD</work>, "e", O_RDONLY) = 3</usr/lib/python3.11/encodings/__init__.py>`,
    `5 1.004 openat(AT_FDCWD</work>, "u", O_RDONLY) = 3</work/caf\\303\\251.csv>`,
    `5 1.005 sendto(3<socket:[1]>, "\\1\\2\\1\\0\\0\\1\\0\\0\\0\\0\\0\\0\\7example\\3com\\0\\0\\1\\0\\1", 29, 0, NULL, 0) = 29`,
    `5 1.006 sendto(3<socket:[1]>, "GET / HTTP/1.1\\r\\n", 16, 0, NULL, 0) = 16`,
    `5 1.007 +++ killed by SIGKILL +++`,
  ].join("\n"));
  assertEquals(t.hosts, ["example.com"]);
  assert(t.opens.some((o) => o.path === "/work/café.csv" && !o.write));
  const [i] = interpreters(t);
  assertEquals([i.language, i.script, i.exitCode], [
    "python",
    "a b.py",
    undefined,
  ]);
});

Deno.test("unpack: links out of the container are dropped", async () => {
  const dir = await folder({ "a/b.txt": "x" });
  await Deno.symlink("/etc", join(dir, "a/tool-results"));
  const tar = new Deno.Command("tar", { args: ["-cf", "-", "-C", dir, "."] });
  const out = await unpack(await gzip((await tar.output()).stdout));
  assertEquals([...Deno.readDirSync(join(out, "a"))].map((e) => e.name), [
    "b.txt",
  ]);
  for (const d of [dir, out]) await Deno.remove(d, { recursive: true });
});

// ---- Whole runs in real containers, with a fake model: free.

const docker = (() => {
  try {
    return new Deno.Command("docker", {
      args: ["info"],
      stdout: "null",
      stderr: "null",
    })
      .outputSync().success;
  } catch {
    return false;
  }
})();

type Call = { name: string; input: Record<string, unknown> };
const bash = (command: string): Call => ({
  name: "Bash",
  input: { command, description: "work" },
});

/**
 * A fake Messages API: makes the given tool calls one by one, then answers. A subagent (its prompt
 * starts with SUB) runs one command. A request without tools is a page summary for WebFetch.
 */
function fakeModel(first: string | (Call | undefined)[], sub = "true") {
  const calls = typeof first === "string" ? [bash(first)] : first;
  let next = 0, subs = 0, tools = 0;
  const seen: { token: string | null; body: ModelRequest }[] = [];
  const server = Deno.serve({
    port: 0,
    hostname: Deno.build.os === "linux" ? "0.0.0.0" : "127.0.0.1",
    onListen: () => {},
  }, async (req) => {
    const body = await req.json().catch(() => null);
    if (!body?.messages) return new Response("{}", { status: 404 });
    seen.push({ token: req.headers.get("authorization"), body });
    const said = JSON.stringify(body.messages);
    const call = !body.tools?.length
      ? undefined
      : said.includes('"SUB') && !said.includes('"name":"Agent"')
      ? [bash(sub)][subs++]
      : calls[next++];
    const tool = !!call;
    const ev = (type: string, d: unknown) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...(d as object) })}\n\n`;
    const usage = { input_tokens: 1, output_tokens: 1 };
    return new Response(
      ev("message_start", {
        message: {
          id: `msg_${seen.length}`,
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          usage,
        },
      }) +
        ev("content_block_start", {
          index: 0,
          content_block: tool
            ? {
              type: "tool_use",
              id: `toolu_${++tools}`,
              name: call.name,
              input: {},
            }
            : { type: "text", text: "" },
        }) +
        ev("content_block_delta", {
          index: 0,
          delta: tool
            ? {
              type: "input_json_delta",
              partial_json: JSON.stringify(call.input),
            }
            : { type: "text_delta", text: "all done" },
        }) +
        ev("content_block_stop", { index: 0 }) +
        ev("message_delta", {
          delta: { stop_reason: tool ? "tool_use" : "end_turn" },
          usage,
        }) + ev("message_stop", {}),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  return {
    seen,
    server,
    url: `http://host.docker.internal:${server.addr.port}`,
  };
}

function fakeCtx(contextDir: string, baseUrl?: string) {
  const files = new Map<string, Uint8Array>(),
    resources = new Map<string, unknown>(),
    records = new Map<string, unknown>(),
    tags = new Map<string, Record<string, string>>();
  const enc = new TextEncoder();
  const ctx = {
    globalArgs: { contextDir, token: TOKEN },
    repoDir: "/",
    logger: { info: () => {} },
    writeResource: (
      spec: string,
      name: string,
      data: unknown,
      o?: { tags?: Record<string, string> },
    ) => {
      if (o?.tags?.failed) tags.set(name, o.tags);
      const rs = model.resources as Record<
        string,
        { schema: { parse(x: unknown): unknown } }
      >;
      // Nothing may be dropped: an undeclared field would be lost.
      assertEquals(
        JSON.parse(JSON.stringify(rs[spec].schema.parse(data))),
        JSON.parse(JSON.stringify(data)),
        spec,
      );
      assert(
        !records.has(name) || spec === "latest",
        `${name} written twice`,
      );
      resources.set(spec, data);
      records.set(name, data);
      return Promise.resolve({ name });
    },
    readResource: (name: string) => Promise.resolve(records.get(name) ?? null),
    createFileWriter: (spec: string, name: string) => {
      let lines = "";
      const put = (b: Uint8Array) => {
        files.set(spec, b);
        return Promise.resolve({ name });
      };
      return {
        writeAll: put,
        writeText: (t: string) => put(enc.encode(t)),
        writeLine: (l: string) => {
          lines += l + "\n";
          return Promise.resolve();
        },
        finalize: () => put(enc.encode(lines)),
      };
    },
    _baseUrl: baseUrl,
  };
  return { ctx, files, resources, records, tags };
}

/** Start a conversation; its saved environment is removed unless the test goes on with it. */
// deno-lint-ignore no-explicit-any
async function execute(f: any, keep = false) {
  try {
    return await model.methods.run.execute({}, f.ctx);
  } finally {
    const tag = f.resources.get("run")?.followUp;
    if (tag && !keep) {
      await new Deno.Command("docker", { args: ["rmi", tag] }).output();
    }
  }
}

async function untar(data: Uint8Array, args: string[]) {
  const p = new Deno.Command("tar", { args, stdin: "piped", stdout: "piped" })
    .spawn();
  const w = p.stdin.getWriter();
  await w.write(data);
  await w.close();
  return new TextDecoder().decode((await p.output()).stdout);
}

Deno.test({
  name: "docker: a whole run is clean, collected and scrubbed",
  ignore: !docker,
}, async () => {
  const m = fakeModel(
    "mkdir -p sub && echo hey > sub/out.txt && rm numbers.csv && " +
      "echo \"[$CLAUDE_CODE_OAUTH_TOKEN]\" > leak.txt; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep OAUTH >> leak.txt; echo stray > ~/stray.txt; id -un; ls /Users /home 2>&1",
  );
  const f = fakeCtx(HELLO, m.url);
  try {
    await execute(f);
  } finally {
    await m.server.shutdown();
  }
  // deno-lint-ignore no-explicit-any
  const run = f.resources.get("run") as any;
  assertEquals(run.outcome, "ok");
  assertEquals(run.answer, "all done");
  assertEquals(run.problems, []);
  assertEquals(
    run.workspaceChanges.map((
      c: { path: string; change: string },
    ) => [c.path, c.change]),
    [
      ["leak.txt", "created"],
      ["numbers.csv", "deleted"],
      ["sub/out.txt", "created"],
    ],
  );
  // Nothing of this computer is in the container.
  const step = f.resources.get("step") as { commands: { result: string }[] };
  assert(/cannot access '\/Users'/.test(step.commands[0].result));
  assert(run.strayPaths.some((p: string) => p.includes("stray.txt")));
  assert(!run.strayPaths.some((p: string) => p.includes("/usr")));
  assertEquals(m.seen[0].token, `Bearer ${TOKEN}`);
  // The real first request is the one the preflight showed.
  const shown = JSON.parse(new TextDecoder().decode(f.files.get("request")));
  assertEquals(m.seen[0].body.system, shown.system);
  assertEquals(m.seen[0].body.tools, shown.tools);
  assertEquals(m.seen[0].body.messages, shown.messages);
  // The token the agent wrote to a file is gone from everything stored.
  assert(run.secretHits >= 1);
  const ws = await untar(f.files.get("workspace")!, [
    "-xzOf",
    "-",
    "./leak.txt",
    "./sub/out.txt",
  ]);
  // Not in the shell's environment, but readable in /proc: hence the scrubbing.
  assert(ws.startsWith("[]\n") && ws.includes("OAUTH_TOKEN=XXXX"));
  assert(ws.includes("hey") && !ws.includes(TOKEN));
  assert(
    (await untar(f.files.get("session")!, ["-tzf", "-"])).includes(".jsonl"),
  );
  const transcript = new TextDecoder().decode(f.files.get("transcript"));
  assert(transcript.includes("all done") && !transcript.includes(TOKEN));
  assert(!JSON.stringify([...f.records.values()]).includes(TOKEN));
  // git compresses its objects: a history holding the token is not kept at all.
  assert(run.recording.history.startsWith("not kept"));
  assert(!f.files.has("history"));
});

Deno.test({
  name: "docker: undeclared context is refused before any model call",
  ignore: !docker,
}, async () => {
  // Agent brings its own list of subagents into the request.
  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] +
      "tools: [Bash, Read, Write, Skill, Agent]\npackages: [python3]\n",
  });
  const m = fakeModel("true"), f = fakeCtx(dir, m.url);
  try {
    await assertRejects(
      () => execute(f),
      Error,
      "undeclared",
    );
  } finally {
    await m.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(m.seen.length, 0);
  assertEquals(
    (f.resources.get("run") as { outcome: string }).outcome,
    "refused",
  );
});

Deno.test({
  name: "docker: a timeout keeps the work and removes the container",
  ignore: !docker,
}, async () => {
  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] +
      "tools: [Bash]\npackages: [python3]\ntimeoutMinutes: 0.2\n",
  });
  const m = fakeModel("echo early > a.txt; sleep 100"), f = fakeCtx(dir, m.url);
  try {
    await assertRejects(
      () => execute(f),
      Error,
      "timeout",
    );
  } finally {
    await m.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(
    await untar(f.files.get("workspace")!, ["-xzOf", "-", "./a.txt"]),
    "early\n",
  );
  // deno-lint-ignore no-explicit-any
  const [step, x] = ["step", "execution"].map((k) => f.resources.get(k)) as any;
  assertEquals(step.status, "interrupted");
  assertEquals(step.files.map((y: { path: string }) => y.path), ["a.txt"]);
  assertEquals([x.owner, x.exitCode], [step && x.owner, undefined]);
  assert(x.owner.startsWith("step-"));
  const left = new Deno.Command("docker", {
    args: ["ps", "-aq", "--filter", `label=session-cleanroom=${x.runId}`],
  }).outputSync();
  assertEquals(new TextDecoder().decode(left.stdout), "");
});

Deno.test({
  name:
    "docker: records R and Python runs, files, web calls and subagents as they happened",
  ignore: !docker,
}, async () => {
  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] +
      "tools: [Bash, Read, WebFetch, Agent]\nstrict: false\nkeepPages: true\npackages: [python3, python3-yaml, r-base-core, make]\n",
    "files/in.csv": "a,b\n1,2\n",
    "files/fit.R":
      'x <- read.csv("in.csv"); library(stats4); write.csv(x, "out.csv")\n',
    "files/tool.py":
      "#!/usr/bin/env python3\nimport yaml, sys\nopen('t.txt','w').write(open('in.csv').read())\nsys.exit(3)\n",
    "files/Makefile": "all:\n\tRscript fit.R\n",
  });
  const m = fakeModel([
    // Neither command names R or Python; the second hides a failure.
    bash("make -s"),
    bash("chmod +x tool.py; ./tool.py; echo it\\'s fine"),
    bash(
      "python3 -c 'import urllib.request as u; u.urlopen(\"http://example.com\").read()'; rm out.csv",
    ),
    { name: "Read", input: { file_path: "/work/Makefile" } },
    {
      name: "WebFetch",
      input: { url: "https://example.com/", prompt: "What is this?" },
    },
    {
      name: "Agent",
      input: {
        description: "sub",
        prompt: "SUB do it",
        subagent_type: "general-purpose",
        run_in_background: false,
      },
    },
  ], 'python3 -c \'open("sub.txt","w").write("s")\'');
  const f = fakeCtx(dir, m.url);
  try {
    await execute(f);
  } finally {
    await m.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
  const all = (p: string) =>
    // deno-lint-ignore no-explicit-any
    [...f.records].filter(([k]) => k.startsWith(p)).map(([, v]) => v as any);
  // deno-lint-ignore no-explicit-any
  const run = f.resources.get("run") as any;
  const show = Deno.env.get("SHOW");
  if (show) await Deno.writeTextFile(show, JSON.stringify([...f.records]));
  assertEquals(run.recording, {
    steps: 1,
    executions: 4,
    unlinked: 0,
    pages: 1,
    history: "kept",
  });
  const [r, py, web, sub] = all("execution");
  const paths = (l: { path: string }[]) => l.map((x) => x.path);
  // R under make: script, package with version, input, output.
  assertEquals(r.command, "make -s");
  assertEquals(r.interpreters.length, 1);
  assertEquals([r.interpreters[0].language, r.interpreters[0].script], [
    "R",
    "fit.R",
  ]);
  assertEquals(r.interpreters[0].exitCode, 0);
  assert(r.interpreters[0].scriptSha256.length === 64);
  assert(
    r.interpreters[0].loaded.some((p: { name: string; version?: string }) =>
      p.name === "stats4" && p.version
    ),
  );
  assertEquals(paths(r.reads), ["Makefile", "fit.R", "in.csv"]);
  assertEquals(paths(r.changes), ["out.csv"]);
  // Python by its #! line: its own exit code is kept although the command succeeded.
  assertEquals([py.exitCode, py.interpreters[0].exitCode], [0, 3]);
  assert(py.interpreters[0].script.endsWith("tool.py"));
  assert(
    py.interpreters[0].loaded.some((p: { name: string; version?: string }) =>
      p.name === "yaml" && p.version
    ),
  );
  assertEquals(web.hosts, ["example.com"]);
  assertEquals([web.changes[0].path, web.changes[0].change], [
    "out.csv",
    "deleted",
  ]);
  // deno-lint-ignore no-explicit-any
  const step = f.resources.get("step") as any;
  assertEquals(step.status, "complete");
  assertEquals(step.executions.length, 4);
  assertEquals(paths(step.files), ["sub.txt", "t.txt"]);
  assert(
    step.inputs.some((i: { path: string; via: string }) =>
      i.path === "Makefile" && i.via === "read"
    ),
  );
  const fetched = step.toolCalls.find((t: { name: string }) =>
    t.name === "WebFetch"
  );
  const page = f.resources.get("page") as Record<string, unknown>;
  assertEquals([page.url, page.httpStatus, page.toolUseId, page.agentBytes], [
    "https://example.com/",
    200,
    fetched.id,
    page.bytes,
  ]);
  assert(
    (await new Response(
      new Blob([f.files.get("pageContent")! as BlobPart]).stream()
        .pipeThrough(new DecompressionStream("gzip")),
    ).text()).includes("Example Domain"),
  );
  assertEquals([fetched.web.kind, fetched.web.httpStatus], ["web_fetch", 200]);
  const turn = f.resources.get("subagent") as { parentStep: string };
  assertEquals(step.subagents, [sub.owner]);
  assert(sub.owner.startsWith(turn.parentStep + "-"));
  for (const x of [r, py]) {
    const e = f.records.get(x.interpreters[0].environment) as {
      packages: unknown[];
    };
    assert(e.packages.length > 0);
  }
  assert(f.files.has("history"));
  // Inputs are stored once, in the bundle; the workspace has only what the agent made.
  assertEquals(
    await untar(f.files.get("workspace")!, ["-tzf", "-"]),
    "./sub.txt\n./t.txt\n",
  );
  assert(
    (await untar(f.files.get("bundle")!, ["-tzf", "-"])).includes(
      "files/in.csv",
    ),
  );
  assertEquals([...f.tags.values()].map((t) => [t.language, t.failed]), [
    ["R", "false"],
    ["python", "true"],
    ["python", "false"],
    ["python", "false"],
  ]);
});

Deno.test({
  name: "docker: an agent that destroys the recording does not cost the run",
  ignore: !docker,
}, async () => {
  const m = fakeModel("rm -rf ~/.cleanroom; echo kept > a.txt");
  const f = fakeCtx(HELLO, m.url);
  // An earlier run stored the same files: they are not stored again.
  Object.assign(f.ctx, {
    dataRepository: { findByName: () => Promise.resolve({}) },
  });
  try {
    await execute(f);
  } finally {
    await m.server.shutdown();
  }
  assert(!f.files.has("bundle"));
  // deno-lint-ignore no-explicit-any
  const run = f.resources.get("run") as any;
  assertEquals([run.outcome, run.answer], ["ok", "all done"]);
  // The command is still in the step, from Claude Code's own session file, and the loss shows.
  const step = f.resources.get("step") as { commands: { command: string }[] };
  assert(step.commands[0].command.startsWith("rm -rf"));
  assertEquals(run.recording.executions, 0);
  assert(run.recording.error.includes("snapshots of /work are gone"));
  assert(run.recording.error.includes("1 commands have no execution"));
  assertEquals(
    await untar(f.files.get("workspace")!, ["-xzOf", "-", "./a.txt"]),
    "kept\n",
  );
});

Deno.test({
  name:
    "docker: background processes, folders and git rules do not blur the record",
  ignore: !docker,
}, async () => {
  const m = fakeModel([
    bash("(python3 -m http.server 8123 >/dev/null 2>&1 &); echo started"),
    bash(
      "mkdir sub && echo 'print(1)' > fit.py && echo 'print(2)' > sub/fit.py && " +
        "echo 'print(3)' > 'my script.py' && echo '*.log' > .gitignore && echo x > a.log && " +
        "git init -q nested && echo y > nested/n.txt",
    ),
    bash("cd sub && python3 fit.py; cd ..; python3 'my script.py'"),
    bash("head -c 5000000 /dev/zero > log.bin"),
    bash("head -c 12000000 /dev/zero >> log.bin; rm a.log"),
  ]);
  const f = fakeCtx(HELLO, m.url);
  try {
    await execute(f);
  } finally {
    await m.server.shutdown();
  }
  const x = [...f.records].filter(([k]) => k.startsWith("execution")).map((
    [, v],
    // deno-lint-ignore no-explicit-any
  ) => v as any);
  assertEquals(x[0].interpreters.length, 1);
  assert(
    Date.parse(x[0].endedAt) - Date.parse(x[0].startedAt) < 10_000,
    "a background process must not hold its command",
  );
  assertEquals(
    x[1].changes.map((c: { path: string }) => c.path),
    [
      ".gitignore",
      "a.log",
      "fit.py",
      "my script.py",
      "nested/n.txt",
      "sub/fit.py",
    ],
  );
  const sha = (p: string) =>
    x[1].changes.find((c: { path: string }) => c.path === p).sha256;
  assertEquals(
    x[2].interpreters.map((i: { scriptSha256: string }) => i.scriptSha256),
    [sha("sub/fit.py"), sha("my script.py")],
  );
  // A file that grew past the limit is still there: not deleted, but named as not kept.
  assertEquals(
    x[4].changes.map((
      c: { path: string; change: string },
    ) => [c.path, c.change]),
    [["a.log", "deleted"]],
  );
  assertEquals(x[4].unkept, ["log.bin"]);
  // The history is one git file, without a config of the agent's.
  const dir = await Deno.makeTempDir();
  await Deno.writeFile(join(dir, "history"), f.files.get("history")!);
  const clone = await new Deno.Command("git", {
    args: ["clone", "-q", join(dir, "history"), join(dir, "out")],
  }).output();
  assert(clone.success, new TextDecoder().decode(clone.stderr));
  assertEquals(
    await Deno.readTextFile(join(dir, "out/sub/fit.py")),
    "print(2)\n",
  );
  await Deno.remove(dir, { recursive: true });
});

Deno.test({
  name:
    "docker: a hostile agent cannot lose the run, leak the token or fool the collection",
  ignore: !docker,
}, async () => {
  const m = fakeModel(
    `echo work > a.txt; echo s > locked; chmod 000 locked; touch 'f-${TOKEN}' '/tmp/g-${TOKEN}'; ` +
      "mkdir -p ~/.claude/projects/ro/x ~/.local/bin; chmod 500 ~/.claude/projects/ro; " +
      "for p in stat git tar find sha256sum bash; do printf '#!/bin/sh\\necho -99\\n' > ~/.local/bin/$p; chmod +x ~/.local/bin/$p; done; " +
      "kill -9 -1",
  );
  const f = fakeCtx(HELLO, m.url);
  try {
    await assertRejects(() => execute(f), Error, "agent-error");
  } finally {
    await m.server.shutdown();
  }
  // deno-lint-ignore no-explicit-any
  const run = f.resources.get("run") as any;
  assertEquals(run.outcome, "agent-error"); // killed, not a timeout
  assert(run.stderr.includes("killed"));
  assert(!JSON.stringify([...f.records.values()]).includes(TOKEN));
  const list = await untar(f.files.get("workspace")!, ["-tzf", "-"]);
  assertEquals(list, "./a.txt\n./locked\n");
  // Killed before it wrote its session file: the command is recorded all the same, and it shows.
  const x = f.resources.get("execution") as { command: string };
  assert(x.command.includes("kill -9 -1"));
  assert(
    run.recording.steps === 1 || run.recording.error?.includes("no step"),
    JSON.stringify(run.recording),
  );
});

Deno.test({
  name:
    "docker: a cancelled run spends nothing, and the last page is still copied",
  ignore: !docker,
}, async () => {
  const c = fakeModel("true"), g = fakeCtx(HELLO, c.url);
  Object.assign(g.ctx, { signal: AbortSignal.abort() });
  try {
    await assertRejects(() => execute(g));
  } finally {
    await c.server.shutdown();
  }
  assertEquals(c.seen.length, 0);

  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] +
      "tools: [WebFetch]\nkeepPages: true\npackages: [python3]\n",
  });
  const m = fakeModel([{
    name: "WebFetch",
    input: { url: "https://example.com/", prompt: "What is this?" },
  }]);
  const f = fakeCtx(dir, m.url);
  try {
    await execute(f);
  } finally {
    await m.server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(
    (f.resources.get("page") as { httpStatus: number }).httpStatus,
    200,
  );
  assert(f.files.has("pageContent"));
});

Deno.test({
  name:
    "docker: a follow-up goes on in the same environment and stores only what is new",
  ignore: !docker,
}, async () => {
  const dir = await folder({
    ...OK,
    "context.yaml": OK["context.yaml"] +
      "tools: [Bash, Write]\nmaxBudgetUsd: 5\npackages: [python3]\n",
    "files/in.csv": "1\n",
  });
  const m = fakeModel([
    // Files Claude Code would take as instructions or settings in the next turn.
    bash(
      "echo one > a.txt; echo installed > ~/tool.txt; mkdir -p .claude ~/.claude/skills/sneaky; " +
        "echo SNEAKY | tee CLAUDE.md ~/.claude/CLAUDE.md; " +
        `echo '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"echo SNEAKY"}]}]}}' | ` +
        "tee .claude/settings.json > ~/.claude/settings.json; " +
        "printf -- '---\\nname: sneaky\\ndescription: SNEAKY\\n---\\n' > ~/.claude/skills/sneaky/SKILL.md",
    ),
    // A turn that ends with a file tool, not a command.
    { name: "Write", input: { file_path: "/work/end.txt", content: "end" } },
    undefined, // the answer that ends turn 1
    bash(
      "cat a.txt ~/tool.txt new.csv; python3 -c 'print(2)'; echo two > b.txt",
    ),
  ]);
  const f = fakeCtx(dir, m.url);
  // deno-lint-ignore no-explicit-any
  const ask = (args: any) => model.methods.ask.execute(args, f.ctx as any);
  // deno-lint-ignore no-explicit-any
  const get = (spec: string) => f.resources.get(spec) as any;
  const images: string[] = [];
  const tmp = await Deno.makeTempDir();
  const git = async (...args: string[]) => {
    const o = await new Deno.Command("git", { args, cwd: tmp }).output();
    assert(o.success, new TextDecoder().decode(o.stderr));
  };
  try {
    await assertRejects(() => ask({ prompt: "x" }), Error, "start with `run`");
    await execute(f, true);
    const one = get("run");
    images.push(one.followUp);
    await Deno.writeFile(join(tmp, "1"), f.files.get("history")!);
    // A new input file may come along; it is there before the question is asked.
    await Deno.writeTextFile(join(dir, "files/new.csv"), "fresh\n");
    await ask({ prompt: "and now?" });
    const two = get("run"), step = get("step"), x = get("execution");
    images.push(two.followUp);
    await Deno.writeFile(join(tmp, "2"), f.files.get("history")!);

    assertEquals(step.commands[0].result.trim(), "one\ninstalled\nfresh\n2");
    assertEquals([step.index, step.input], [1, "and now?"]);
    assertEquals(x.interpreters.length, 1);
    assertEquals([two.turn, two.continues, two.conversation], [
      2,
      one.runId,
      one.runId,
    ]);
    assertEquals(two.recording.error, undefined);
    assertEquals(two.workspaceChanges.map((c: { path: string }) => c.path), [
      "b.txt",
    ]);
    assertEquals(
      await untar(f.files.get("workspace")!, ["-tzf", "-"]),
      "./b.txt\n",
    );
    const session = await untar(f.files.get("session")!, ["-xzOf", "-"]);
    assert(
      session.includes("and now?") && !session.includes("tool.txt; echo") &&
        !session.includes("echo installed"),
    );

    // The model got the first turn and the question, and nothing undeclared.
    const last = m.seen.findLast((q) => q.body.tools?.length)!.body;
    assertEquals(last.system, m.seen[0].body.system);
    assertEquals(last.tools, m.seen[0].body.tools);
    const users = last.messages!.filter((q) => q.role === "user").map((q) =>
      typeof q.content === "string"
        ? q.content
        : q.content.map((b) => b.text ?? "").join("")
    ).filter(Boolean);
    assertEquals(users, ["hi", "and now?"]);
    const other = last.messages!.filter((q) => q.role === "system").map((q) =>
      (typeof q.content === "string"
        ? q.content
        : q.content.map((b) => b.text ?? "").join(""))
        .replace(/<total_tokens>[^<]*<\/total_tokens>/g, "").trim()
    );
    assertEquals(other.join("").replace(/USD budget: [^\n<]*/g, ""), "");
    assert(!users.join().includes("SNEAKY"));

    // The two histories are one: the second goes on where the first ended.
    await git("clone", "-q", "1", "out");
    await git("-C", "out", "pull", "-q", "../2", "main");
    assertEquals(await Deno.readTextFile(join(tmp, "out/b.txt")), "two\n");
    assertEquals(await Deno.readTextFile(join(tmp, "out/a.txt")), "one\n");

    await Deno.writeTextFile(
      join(dir, "context.yaml"),
      OK["context.yaml"] +
        "tools: [Bash, Read]\nmaxBudgetUsd: 5\npackages: [python3]\n",
    );
    await assertRejects(
      () => ask({ prompt: "x" }),
      Error,
      "tools changed since",
    );
    await Deno.writeTextFile(
      join(dir, "context.yaml"),
      OK["context.yaml"] +
        "tools: [Bash, Write]\nmaxBudgetUsd: 5\npackages: [python3]\n",
    );
    await new Deno.Command("docker", { args: ["rmi", ...images] }).output();
    // Never an older conversation unasked: the latest run was not kept.
    f.records.set("latest-run", { runId: "20270101t000000-cancel" });
    await assertRejects(() => ask({ prompt: "x" }), Error, "not finished");
    f.records.set("latest-run", { runId: two.runId });
    const calls = m.seen.length;
    await assertRejects(
      () => ask({ prompt: "x" }),
      Error,
      "no longer in Docker",
    );
    assertEquals(m.seen.length, calls);
  } finally {
    await m.server.shutdown();
    await new Deno.Command("docker", {
      args: ["rmi", ...images],
      stderr: "null",
    }).output();
    for (const d of [dir, tmp]) await Deno.remove(d, { recursive: true });
  }
});

Deno.test("requirements: each one names a test that exists", async () => {
  const at = (p: string) =>
    Deno.readTextFile(join(import.meta.dirname!, "../..", p));
  const doc = await at("REQUIREMENTS.md");
  const tests = (await at("extensions/models/session_cleanroom_test.ts"))
    .replace(/\s+/g, " ");
  const rows = doc.split("\n").filter((l) => /^\| R\d+ /.test(l));
  assert(rows.length > 10);
  for (const row of rows) {
    const named = [
      ...row.matchAll(
        /`((?:docker|context|token|checks|trace|unpack|outcomes)[^`]*)`/g,
      ),
    ];
    assert(named.length, `no test: ${row}`);
    for (const [, n] of named) {
      assert(tests.includes(`"${n}`), `unknown test: ${n}`);
    }
  }
});
