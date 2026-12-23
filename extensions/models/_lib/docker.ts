/**
 * docker — a thin wrapper over the local Docker CLI, and the agent image.
 *
 * @module
 */
import { join } from "jsr:@std/path@1.1.2";
import { type Settings, sha256 } from "./context.ts";
import { SAFE_PATH, SCRIPTS } from "./recorder.ts";

/** Result of one CLI call. */
export interface Exec {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

/** Options of a Docker call. */
export interface ExecOptions {
  stdin?: Uint8Array;
  timeoutMs?: number;
  /** Values for variables named by `-e NAME`: never in argv. */
  env?: Record<string, string>;
  /** Called with each stdout line as it arrives; stdout is then not kept. */
  onLine?: (line: string) => Promise<void>;
}

/** Provider variables that must never reach a container from the host. */
const hostEnv = () =>
  Object.fromEntries(
    Object.entries(Deno.env.toObject()).filter(([k]) =>
      !/^(ANTHROPIC|CLAUDE)/.test(k)
    ),
  );

/** Run `docker <args>`. Returns a non-zero exit, throws on a timeout. */
export async function docker(
  args: string[],
  o: ExecOptions = {},
): Promise<Exec> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? 120_000);
  // swamp-quality-ignore deno-command: Docker is what the extension drives; argument array, no shell on this computer, secrets through the environment or stdin
  const p = new Deno.Command("docker", {
    args,
    env: { ...hostEnv(), ...o.env },
    clearEnv: true,
    stdin: o.stdin ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
    signal,
  }).spawn();
  const feed = async () => {
    if (!o.stdin) return;
    const w = p.stdin.getWriter();
    try {
      await w.write(o.stdin);
      await w.close();
    } catch { /* the process ended before reading everything */ }
  };
  const read = async () => {
    if (!o.onLine) {
      return new Uint8Array(await new Response(p.stdout).arrayBuffer());
    }
    let rest = "";
    for await (const s of p.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + s).split("\n");
      rest = lines.pop()!;
      for (const l of lines) await o.onLine(l);
    }
    if (rest) await o.onLine(rest);
    return new Uint8Array();
  };
  const [stdout, stderr, status] = await Promise.all([
    read(),
    new Response(p.stderr).text(),
    p.status,
    feed(),
  ]);
  if (signal.aborted) throw new Error(`docker ${args[0]} timed out`);
  return { code: status.code, stdout, stderr };
}

/** Like `docker`, but throws on a non-zero exit. */
export async function dockerOk(
  args: string[],
  o?: ExecOptions,
): Promise<Uint8Array> {
  const r = await docker(args, o);
  if (r.code !== 0) {
    throw new Error(
      `docker ${args[0]} failed (${r.code}): ${r.stderr.trim().slice(-800)}`,
    );
  }
  return r.stdout;
}

/** The Dockerfile of the agent image: the base, the packages, one pinned Claude Code. */
export const dockerfile = (s: Settings) =>
  `FROM ${s.image}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ${
    [
      ...new Set([
        "bash",
        "ca-certificates",
        "curl",
        "git",
        ...(s.keepPages ? ["jq"] : []),
        "strace",
        ...s.packages,
      ]),
    ]
      .sort().join(" ")
  } && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 recorder/ /opt/cleanroom/
RUN useradd -m -s /bin/bash agent && mkdir -p /work && chown agent /work \\
 && su agent -c "curl -fsSL https://claude.ai/install.sh | bash -s ${s.claudeCode}" \\
 && mv "$(readlink -f /home/agent/.local/bin/claude)" /opt/cleanroom/claude \\
 && chown root:root /opt/cleanroom/claude && ln -sf /opt/cleanroom/claude /home/agent/.local/bin/claude \\
 && test "$(su agent -c '/opt/cleanroom/claude --version' | cut -d' ' -f1)" = "${s.claudeCode}"
USER agent
ENV PATH=/home/agent/.local/bin:$PATH
WORKDIR /work
`;

/** The id of a local image; "" when there is none. */
export async function imageId(tag: string): Promise<string> {
  if ((await docker(["info"]).catch(() => ({ code: 1 }))).code !== 0) {
    throw new Error(
      "Docker is not running: start Docker Desktop and try again",
    );
  }
  const r = await docker(["image", "inspect", "--format", "{{.Id}}", tag]);
  return r.code === 0 ? text(r.stdout).trim() : "";
}

/** Build the agent image unless it exists. Returns its tag and image id. */
export async function ensureImage(
  s: Settings,
  log: (m: string) => void,
): Promise<{ tag: string; id: string }> {
  const file = dockerfile(s);
  const tag = `session-cleanroom:${
    (await sha256(file + JSON.stringify(SCRIPTS))).slice(0, 12)
  }`;
  let id = await imageId(tag);
  if (!id) {
    log(`building image ${tag} (first use of these settings)`);
    const dir = await Deno.makeTempDir({ prefix: "session-cleanroom-image-" });
    try {
      await Deno.writeTextFile(join(dir, "Dockerfile"), file);
      await Deno.mkdir(join(dir, "recorder"));
      for (const [name, script] of Object.entries(SCRIPTS)) {
        await Deno.writeTextFile(join(dir, "recorder", name), script);
      }
      await dockerOk(["build", "-q", "-t", tag, dir], {
        timeoutMs: 1_800_000,
      });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
    id = await imageId(tag);
  }
  return { tag, id };
}

/**
 * Start a fresh idle container. No host folder is mounted, all capabilities
 * are dropped, and it removes itself after `lifeSec` even when swamp dies.
 */
export async function start(
  tag: string,
  s: Settings,
  lifeSec: number,
  runId: string,
  /** Let the container reach a stub on this computer: the preflight and tests only. */
  hostAccess: boolean,
): Promise<string> {
  const out = await dockerOk([
    "run",
    "-d",
    "--rm",
    "--init",
    "--label",
    `session-cleanroom=${runId}`,
    "--cpus",
    String(s.cpus),
    "--memory",
    `${s.memoryMb}m`,
    "--memory-swap",
    `${s.memoryMb}m`,
    "--pids-limit",
    "2048",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    ...(hostAccess ? ["--add-host", "host.docker.internal:host-gateway"] : []),
    // The idle process is root's, so the agent cannot end the container before it is emptied.
    "--user",
    "root",
    "--entrypoint",
    "sleep",
    tag,
    String(Math.ceil(lifeSec)),
  ]);
  return text(out).trim();
}

/** The image that holds the state after a run. */
export const stateImage = (runId: string) => `session-cleanroom-run:${runId}`;

/** Keep a container's state as an image on this computer. */
export const saveState = (id: string, runId: string): Promise<Uint8Array> =>
  dockerOk(["commit", id, stateImage(runId)], { timeoutMs: 600_000 });

/** Remove a container, ignoring errors. */
export const remove = async (id: string): Promise<void> => {
  await docker(["rm", "-f", id]).catch(() => {});
};

/** Arguments of `docker exec` for the agent user. */
export const AS_AGENT = ["-u", "agent", "-e", "HOME=/home/agent"];

/** Run a shell script in the container as the agent user, with the image's own programs. */
export async function sh(
  id: string,
  script: string,
  stdin?: Uint8Array,
): Promise<Uint8Array> {
  return await dockerOk(
    [
      "exec",
      ...(stdin ? ["-i"] : []),
      ...AS_AGENT,
      "-e",
      `PATH=${SAFE_PATH}`,
      id,
      "/bin/bash",
      "-c",
      script,
    ],
    { stdin, timeoutMs: 600_000 },
  );
}

/** A folder on the host as an uncompressed tar, without macOS extras. */
export async function tarFolder(
  dir: string,
  entries = ["."],
): Promise<Uint8Array> {
  // swamp-quality-ignore deno-command: packs the private copy of the context folder with tar; argument array, no shell
  const r = await new Deno.Command("tar", {
    args: ["-cf", "-", "-C", dir, ...entries],
    env: { COPYFILE_DISABLE: "1" },
  }).output();
  if (!r.success) throw new Error(`tar failed: ${text(r.stderr)}`);
  return r.stdout;
}
