/** Detect which R/Python interpreters a step used, and snapshot their versions and packages. */

import { sha256Hex } from "./hash.ts";
import type { EnvSnapshot, Package } from "./schemas.ts";
export type { EnvSnapshot };

const WRAPPERS = new Set(["env", "time", "nohup", "exec", "command", "sudo"]);

/** Command-position words of a shell command line, unwrapping `bash -c "..."` and `uv run`. */
function commandWords(cmd: string): string[] {
  const inner = cmd.replace(
    /\b(?:ba|z)?sh\s+-c\s+(["'])([\s\S]*?)\1/g,
    (_m, _q, body) => ` ; ${body} ; `,
  );
  const words: string[] = [];
  for (const seg of inner.split(/&&|\|\||;|\||\n/)) {
    const toks = seg.trim().split(/\s+/).map((t) =>
      t.replace(/^["'(]+|["')]+$/g, "")
    ).filter(Boolean);
    let i = 0;
    while (i < toks.length) {
      const t = toks[i];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || WRAPPERS.has(t)) i++;
      else if (t === "uv" && toks[i + 1] === "run") i += 2;
      else break;
    }
    if (i < toks.length) words.push(toks[i]);
  }
  return words;
}

const base = (p: string) => p.split("/").pop() ?? p;
const isPython = (w: string) => /^python(\d+(\.\d+)?)?$/.test(base(w));

export function detectInterpreters(
  commands: string[],
): { r: boolean; python: string[] } {
  let r = false;
  const python: string[] = [];
  for (const c of commands) {
    for (const w of commandWords(c)) {
      if (base(w) === "Rscript" || base(w) === "R") r = true;
      else if (isPython(w) && !python.includes(w)) python.push(w);
    }
  }
  return { r, python };
}

export async function packagesHash(packages: Package[]): Promise<string> {
  const lines = packages.map((p) => `${p.name}==${p.version}`).sort().join(
    "\n",
  );
  return await sha256Hex(lines);
}

async function run(cmd: string, args: string[], cwd: string): Promise<string> {
  // swamp-quality-ignore deno-command: snapshots the R or Python environment a step used (Rscript, or a python* interpreter the agent itself ran) with a fixed script; argument array, no shell, 60 s timeout
  const out = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(60_000),
  }).output();
  if (!out.success) {
    throw new Error(
      new TextDecoder().decode(out.stderr).trim() || `exit ${out.code}`,
    );
  }
  return new TextDecoder().decode(out.stdout);
}

function parsePkgs(lines: string[]): Package[] {
  return lines.map((l) => l.trim()).filter((l) => l.includes("==")).map((l) => {
    const [name, version] = l.split("==");
    return { name, version };
  });
}

async function finish(s: EnvSnapshot, pkgs: Package[]): Promise<EnvSnapshot> {
  return { ...s, packages: pkgs, packagesHash: await packagesHash(pkgs) };
}

export async function snapshotR(projectDir: string): Promise<EnvSnapshot> {
  const code = 'cat(R.version.string, "\\n"); cat(R.home(), "\\n"); ' +
    'ip <- installed.packages()[, c("Package","Version"), drop=FALSE]; ' +
    'cat(paste(ip[,1], ip[,2], sep="=="), sep="\\n")';
  try {
    const lines = (await run("Rscript", ["-e", code], projectDir)).split("\n");
    return await finish(
      {
        status: "ok",
        language: "R",
        interpreter: "Rscript",
        version: lines[0].trim(),
        path: lines[1]?.trim(),
      },
      parsePkgs(lines.slice(2)),
    );
  } catch (e) {
    return {
      status: "unavailable",
      language: "R",
      interpreter: "Rscript",
      error: String((e as Error).message ?? e),
    };
  }
}

export async function snapshotPython(
  interpreter: string,
  projectDir: string,
): Promise<EnvSnapshot> {
  const code = "import sys, importlib.metadata as m\n" +
    "print(sys.version.split()[0]); print(sys.executable)\n" +
    "for d in m.distributions():\n    print(f\"{d.metadata['Name']}=={d.version}\")";
  try {
    const lines = (await run(interpreter, ["-c", code], projectDir)).split(
      "\n",
    );
    return await finish(
      {
        status: "ok",
        language: "python",
        interpreter,
        version: lines[0].trim(),
        path: lines[1]?.trim(),
      },
      parsePkgs(lines.slice(2)),
    );
  } catch (e) {
    return {
      status: "unavailable",
      language: "python",
      interpreter,
      error: String((e as Error).message ?? e),
    };
  }
}
