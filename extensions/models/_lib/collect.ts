/**
 * collect — take everything the agent left behind out of the container.
 *
 * @module
 */
import { docker, sh } from "./docker.ts";
import { PRUNE, REC } from "./recorder.ts";

const enc = new TextEncoder(), dec = new TextDecoder();

/** Overwrite every occurrence of a secret with X, keeping the length (a tar stays valid). */
export function scrubBytes(data: Uint8Array, secret: string): number {
  const s = enc.encode(secret);
  let hits = 0;
  if (!s.length) return 0;
  for (
    let i = data.indexOf(s[0]);
    i >= 0 && i + s.length <= data.length;
    i = data.indexOf(s[0], i + 1)
  ) {
    let k = 1;
    while (k < s.length && data[i + k] === s[k]) k++;
    if (k === s.length) {
      data.fill(88, i, i + s.length);
      hits++;
    }
  }
  return hits;
}

/** Gzip bytes. */
export async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** The same value with the secret, and any given text, replaced in every string and key. */
export function redact<T>(v: T, secret: string, more = (t: string) => t): T {
  const walk = (x: unknown): unknown =>
    typeof x === "string"
      ? more(x.split(secret).join("<redacted-key>"))
      : Array.isArray(x)
      ? x.map(walk)
      : x && typeof x === "object"
      ? Object.fromEntries(
        Object.entries(x).map(([k, y]) => [walk(k), walk(y)]),
      )
      : x;
  return walk(v) as T;
}

/** End everything the agent left running, and make its files readable for collecting. */
export async function settle(id: string): Promise<void> {
  await sh(
    id,
    "kill -TERM -1; sleep 0.5; kill -KILL -1; " +
      `chmod -R u+rwX /work ~/.claude/projects ${REC} 2>/dev/null; true`,
  );
}

const PROJECTS = "/home/agent/.claude/projects";

/** Claude Code's session files and their sizes. */
export async function sessionSizes(id: string): Promise<Map<string, number>> {
  const out = await sh(
    id,
    `cd ${PROJECTS} 2>/dev/null || exit 0; find . -type f -printf '%s %P\\0'`,
  );
  return new Map(
    dec.decode(out).split("\0").filter(Boolean).map((l) => {
      const i = l.indexOf(" ");
      return [l.slice(i + 1), Number(l.slice(0, i))];
    }),
  );
}

/** What a run added to the session files: a follow-up stores only its own part. */
export async function takeSession(
  id: string,
  before: Map<string, number>,
  secret: string,
): Promise<{ data: Uint8Array; secretHits: number }> {
  const added = [...await sessionSizes(id)].filter(([p, n]) =>
    n !== before.get(p) && !p.includes(secret)
  );
  await sh(
    id,
    `rm -rf ${REC}/session; cd ${PROJECTS} 2>/dev/null || exit 0; ` +
      `while IFS= read -r -d '' from && IFS= read -r -d '' p; do ` +
      `mkdir -p "${REC}/session/$(dirname "$p")"; ` +
      `tail -c "+$from" -- "$p" >"${REC}/session/$p"; done`,
    enc.encode(
      added.map(([p]) =>
        `${p.endsWith(".jsonl") ? (before.get(p) ?? 0) + 1 : 1}\0./${p}\0`
      ).join(""),
    ),
  );
  return takeFiles(id, `${REC}/session`, added.map(([p]) => p), secret);
}

/** Files of a container folder as a gzip tar, with the secret removed. */
export async function takeFiles(
  id: string,
  dir: string,
  files: string[],
  secret: string,
): Promise<{ data: Uint8Array; secretHits: number }> {
  // Blanking the secret inside a tar header would break the archive: leave such names out.
  const named = files.filter((f) => f.includes(secret));
  // tar exits 1 or 2 when a file changed or vanished meanwhile; the archive is still good.
  const tar = await sh(
    id,
    `mkdir -p ${dir}; tar -cf - -C ${dir} --verbatim-files-from --null -T - || true`,
    enc.encode(
      files.filter((f) => !f.includes(secret)).map((f) => `./${f}\0`).join(""),
    ),
  );
  const secretHits = scrubBytes(tar, secret) + named.length;
  return { data: await gzip(tar), secretHits };
}

/**
 * Unpack a folder archive in a private temporary folder, plain files only: a link made in the
 * container must not lead to a file of this computer.
 */
export async function unpack(archive: Uint8Array): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "session-cleanroom-" });
  // swamp-quality-ignore deno-command: unpacks the run's own archive with tar into a private temporary folder; fixed arguments, no shell
  const p = new Deno.Command("tar", {
    args: ["-xzf", "-", "-C", dir],
    stdin: "piped",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const w = p.stdin.getWriter();
  try {
    await w.write(archive);
    await w.close();
  } catch { /* tar stopped early: read what there is */ }
  await p.status;
  const prune = async (d: string) => {
    for await (const e of Deno.readDir(d)) {
      if (e.isSymlink || (!e.isFile && !e.isDirectory)) {
        await Deno.remove(`${d}/${e.name}`);
      } else if (e.isDirectory) await prune(`${d}/${e.name}`);
    }
  };
  await prune(dir);
  return dir;
}

/** One file the agent created, changed or deleted in /work. */
export interface Change {
  path: string;
  change: "created" | "changed" | "deleted";
  sha256?: string;
}

/** SHA-256 of every file in /work, package folders left out. */
export async function workHashes(id: string): Promise<Map<string, string>> {
  const out = dec.decode(
    await sh(
      id,
      `cd /work && find . ${PRUNE} -o -type f -print0 | xargs -0 -r sha256sum -z; true`,
    ),
  );
  return new Map(
    out.split("\0").filter(Boolean).map((l) => [l.slice(68), l.slice(0, 64)]),
  );
}

/** What changed in /work between two moments. */
export function workChanges(
  before: Map<string, string>,
  after: Map<string, string>,
): Change[] {
  const changes: Change[] = [];
  for (const [path, sha256] of after) {
    const old = before.get(path);
    if (old === undefined) changes.push({ path, change: "created", sha256 });
    else if (old !== sha256) changes.push({ path, change: "changed", sha256 });
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changes.push({ path, change: "deleted" });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const OWN_PATHS = new RegExp(
  "^. (/work|/home/agent/(\\.claude|\\.cleanroom|system-prompt\\.md" +
    "|\\.(local|cache)(/(bin|share|state))?$|\\.local/(share|state)/claude|\\.cache/claude)" +
    "|/home(/agent)?$|/tmp$|/tmp/(claude|cc-socks)|/run|/usr$|/usr/sbin$|/usr/sbin/docker-init$)",
);

/** Paths touched outside /work and Claude Code's own folders: these are not kept. */
export async function strayPaths(id: string): Promise<string[]> {
  const all = dec.decode((await docker(["diff", id])).stdout).split("\n")
    .filter((l) => l && !OWN_PATHS.test(l));
  return all.length > 500
    ? [...all.slice(0, 500), `… and ${all.length - 500} more`]
    : all;
}
