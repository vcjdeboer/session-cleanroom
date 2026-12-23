/**
 * history — read the per-command snapshots of /work. Git runs in the container, never on the host:
 * the repository was within the agent's reach.
 *
 * @module
 */
import { sh } from "./docker.ts";
import { REC } from "./recorder.ts";

const GIT =
  `export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1; G="git --git-dir=${REC}/history.git"; `;
const dec = new TextDecoder(), enc = new TextEncoder();
const isCommit = (c: string) => /^[0-9a-f]{40}$/.test(c);

/** Start a clean recording, and check that strace works here; otherwise commands run without it. */
export async function traceable(id: string): Promise<boolean> {
  const out = await sh(
    id,
    `rm -rf ${REC}/commands ${REC}/pages ${REC}/untraced; mkdir -p ${REC}; r=$(timeout 10 /usr/bin/strace -DDD -f -o /dev/null echo ok 2>/dev/null); ` +
      `[ "$r" = ok ] || touch ${REC}/untraced; echo "$r"`,
  );
  return dec.decode(out).trim() === "ok";
}

/** One path that differs between two snapshots. */
export interface Diff {
  path: string;
  /** omitted: still there, but grown too large or no longer readable. */
  change: "created" | "changed" | "deleted" | "omitted";
  /** Git blob ids. */
  before?: string;
  after?: string;
}

/** The snapshots of one container. */
export class History {
  #trees = new Map<string, Promise<Map<string, string>>>();
  #hashes = new Map<string, { sha256: string; bytes: number }>();
  /** Snapshots that could not be read back. */
  readonly lost = new Set<string>();
  constructor(private id: string) {}

  /** Take a snapshot now; "" when it failed. */
  static async snapshot(id: string): Promise<string> {
    const c = dec.decode(await sh(id, "/opt/cleanroom/snapshot")).trim();
    return isCommit(c) ? c : "";
  }

  /** Path to blob id, for one snapshot. */
  tree(commit: string): Promise<Map<string, string>> {
    if (!isCommit(commit)) return Promise.resolve(new Map());
    let t = this.#trees.get(commit);
    if (!t) {
      t = sh(this.id, `${GIT} $G ls-tree -r -z ${commit}`).then(
        (b) =>
          new Map(
            dec.decode(b).split("\0").filter(Boolean).map((l) => {
              const tab = l.indexOf("\t");
              return [l.slice(tab + 1), l.slice(0, tab).split(" ")[2]] as [
                string,
                string,
              ];
            }),
          ),
        () => {
          // Gone, for example because the agent deleted the recording.
          this.lost.add(commit);
          return new Map<string, string>();
        },
      );
      this.#trees.set(commit, t);
    }
    return t;
  }

  /** Files that were there but not kept in a snapshot. */
  async omitted(commit: string): Promise<Set<string>> {
    const out = await sh(this.id, `${GIT} $G show -s --format=%B ${commit}`);
    return new Set(dec.decode(out).split("\n").slice(2).filter(Boolean));
  }

  /** What changed from one snapshot to another. */
  async diff(from: string, to: string): Promise<Diff[]> {
    if (!isCommit(from) || !isCommit(to) || from === to) return [];
    const [a, b] = [await this.tree(from), await this.tree(to)];
    if (this.lost.has(from) || this.lost.has(to)) return [];
    const out: Diff[] = [];
    for (const [path, after] of b) {
      const before = a.get(path);
      if (before === undefined) out.push({ path, change: "created", after });
      else if (before !== after) {
        out.push({ path, change: "changed", before, after });
      }
    }
    const gone = [...a].filter(([path]) => !b.has(path));
    const omitted = gone.length ? await this.omitted(to) : new Set();
    for (const [path, before] of gone) {
      out.push({
        path,
        change: omitted.has(path) ? "omitted" : "deleted",
        before,
      });
    }
    return out.sort((x, y) => (x.path < y.path ? -1 : 1));
  }

  /** Read the SHA-256 and size of blobs, in one call. */
  async load(blobs: (string | undefined)[]): Promise<void> {
    const want = [...new Set(blobs)].filter((b): b is string =>
      !!b && !this.#hashes.has(b)
    );
    if (!want.length) return;
    const out = await sh(
      this.id,
      `${GIT} while read -r b; do s=$($G cat-file blob $b | sha256sum); ` +
        'echo "$b ${s%% *} $($G cat-file -s $b)"; done',
      enc.encode(want.join("\n") + "\n"),
    );
    for (const l of dec.decode(out).trim().split("\n")) {
      const [b, sha256, n] = l.split(" ");
      if (b) this.#hashes.set(b, { sha256, bytes: Number(n) });
    }
  }

  /** SHA-256 and size of a loaded blob. */
  hash(blob: string | undefined): { sha256: string; bytes: number } {
    return (blob && this.#hashes.get(blob)) || { sha256: "", bytes: 0 };
  }

  /**
   * Every version as a git bundle: one file with commits and contents only. The repository itself
   * was within the agent's reach, and its config could run commands on the computer that opens it.
   * A follow-up holds only what is new after the commit `since`; null when nothing is.
   */
  async bundle(since: string): Promise<Uint8Array | null> {
    const range = isCommit(since) ? `^${since} ` : "";
    const n = await sh(
      this.id,
      `${GIT} $G rev-list --count ${range}main`,
    );
    if (dec.decode(n).trim() === "0") return null; // nothing new
    return sh(this.id, `${GIT} $G bundle create -q - ${range}HEAD main`);
  }

  /** The last snapshot of the run before; "" in a fresh container. */
  static async previous(id: string): Promise<string> {
    const out = await sh(
      id,
      `${GIT} $G rev-parse -q --verify main 2>/dev/null; true`,
    );
    const c = dec.decode(out).trim();
    return isCommit(c) ? c : "";
  }

  /** Whether any version ever kept holds this text. */
  async contains(secret: string): Promise<boolean> {
    // grep reads the pattern from stdin: the secret is in no argument list.
    const out = await sh(
      this.id,
      `${GIT} grep -acF -f /dev/fd/3 3<&0 < <($G cat-file --batch-all-objects --batch) || true`,
      enc.encode(secret),
    );
    return Number(dec.decode(out).trim()) > 0;
  }
}
