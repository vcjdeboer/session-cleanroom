/**
 * trace — read an strace log: which programs ran, which files they opened, which hosts they looked up.
 *
 * @module
 */

/** One program start. */
export interface Exec {
  pid: number;
  /** Epoch ms. */
  at: number;
  path: string;
  argv: string[];
}

/** What a command's processes did. */
export interface Trace {
  execs: Exec[];
  opens: { pid: number; path: string; write: boolean; cwd?: string }[];
  /** Exit code by process, for those that ended by themselves. */
  exits: Map<number, number>;
  /** Host names looked up in DNS. */
  hosts: string[];
}

const ESC: Record<string, number> = {
  n: 10,
  t: 9,
  r: 13,
  v: 11,
  f: 12,
  a: 7,
  b: 8,
  '"': 34,
  "\\": 92,
};

/** Bytes of a string as strace prints it (C escapes). */
function bytes(s: string): Uint8Array {
  const out: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < s.length;) {
    if (s[i] !== "\\") {
      const c = String.fromCodePoint(s.codePointAt(i)!);
      out.push(...enc.encode(c));
      i += c.length;
      continue;
    }
    const oct = s.slice(i + 1).match(/^[0-7]{1,3}/)?.[0];
    if (oct) {
      out.push(parseInt(oct, 8) & 255);
      i += 1 + oct.length;
    } else {
      out.push(ESC[s[i + 1]] ?? s.charCodeAt(i + 1));
      i += 2;
    }
  }
  return new Uint8Array(out);
}
const text = (s: string) => new TextDecoder().decode(bytes(s));

/** The host asked for by a DNS query packet, if these bytes are one. */
function dnsName(b: Uint8Array): string | undefined {
  // Flags: a standard query; one question; no answers.
  if (b.length < 17 || (b[2] & 0xf8) !== 0 || b[4] !== 0 || b[5] !== 1) return;
  if (b[6] || b[7] || b[8] || b[9]) return;
  const labels: string[] = [];
  let i = 12;
  while (i < b.length && b[i] !== 0) {
    const n = b[i];
    if (n > 63 || i + 1 + n > b.length) return;
    const label = String.fromCharCode(...b.subarray(i + 1, i + 1 + n));
    if (!/^[\w-]+$/.test(label)) return;
    labels.push(label);
    i += 1 + n;
  }
  return labels.length > 1 && b[i] === 0
    ? labels.join(".").toLowerCase()
    : undefined;
}

const STRING = /"((?:[^"\\]|\\.)*)"/g;

/** Parse an strace log written with `-f -ttt -y`. */
export function parseTrace(log: string): Trace {
  const t: Trace = { execs: [], opens: [], exits: new Map(), hosts: [] };
  const pending = new Map<number, string>();
  const hosts = new Set<string>();
  for (const line of log.split("\n")) {
    const m = line.match(/^(\d+)\s+(\d+\.\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    let call = m[3];
    if (call.endsWith("<unfinished ...>")) {
      pending.set(pid, call.slice(0, -"<unfinished ...>".length));
      continue;
    }
    const resumed = call.match(/^<\.\.\. \w+ resumed>(.*)$/);
    if (resumed) {
      call = (pending.get(pid) ?? "") + resumed[1];
      pending.delete(pid);
    }
    const name = call.match(/^\w+/)?.[0];
    if (name === "exit_group") {
      const code = call.match(/^exit_group\((-?\d+)/)?.[1];
      if (code) t.exits.set(pid, Number(code) & 255);
    } else if (name === "execve") {
      const e = call.match(
        /^execve\("((?:[^"\\]|\\.)*)", \[(.*)\], 0x[^)]*\)\s*= 0$/,
      );
      if (e) {
        t.execs.push({
          pid,
          at: Math.round(Number(m[2]) * 1000),
          path: text(e[1]),
          argv: [...e[2].matchAll(STRING)].map((x) => text(x[1])),
        });
      }
    } else if (name === "openat" || name === "open" || name === "creat") {
      const o = call.match(/=\s*\d+<(.*)>$/);
      if (o) {
        t.opens.push({
          pid,
          path: text(o[1]).replace(/ ?\(deleted\)$/, ""),
          cwd: call.match(/^openat\(AT_FDCWD<([^>]*)>/)?.[1],
          write: name === "creat" || /O_WRONLY|O_RDWR|O_CREAT/.test(call),
        });
      }
    } else if (name === "sendto" || name === "sendmmsg") {
      for (const s of call.matchAll(STRING)) {
        const h = dnsName(bytes(s[1]));
        if (h) hosts.add(h);
      }
    }
  }
  t.hosts = [...hosts].sort();
  return t;
}

/** One R or Python process, before its environment is known. */
export interface Interpreter {
  language: "R" | "python";
  pid: number;
  at: number;
  /** The program that was started. A script such as `pip` names its own interpreter. */
  path: string;
  argv: string[];
  /** The script it ran, as given; absent for inline code and interactive use. */
  script?: string;
  /** That script's full path, as it was opened. */
  scriptPath?: string;
  /** The folder it worked in. */
  cwd?: string;
  /** Names of the packages (R) or top-level modules (Python) it loaded. */
  loaded: string[];
  exitCode?: number;
}

const base = (p: string) => p.split("/").pop()!;

/** The script among an interpreter's arguments. */
function scriptOf(language: "R" | "python", argv: string[]) {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--file=")) return a.slice(7);
    if (language === "R" && a === "-f") return argv[i + 1];
    if (a === "-e" || a === "-c" || a === "-m" || a === "-") return undefined;
    if (language === "R" && a === "CMD") return undefined;
    if (language === "python" && (a === "-W" || a === "-X")) i++;
    else if (!a.startsWith("-")) return a;
  }
}

/** The R and Python processes of a command, however they were started. */
export function interpreters(t: Trace): Interpreter[] {
  const out: Interpreter[] = [];
  const pids = [...new Set(t.execs.map((e) => e.pid))];
  for (const pid of pids) {
    const own = t.execs.filter((e) => e.pid === pid);
    const opens = t.opens.filter((o) => o.pid === pid).map((o) => o.path);
    // Rscript replaces itself by R, and R by its binary: one run, named as it was started.
    const isR = own.some((e) => /\/exec\/R$/.test(e.path));
    // A script with a python `#!` line starts no program called python, but loads its library.
    const isPy = opens.some((p) => /\/python3\.\d+\/encodings\//.test(p));
    if (!isR && !isPy) continue;
    const language = isR ? "R" as const : "python" as const;
    const first = own.find((e) =>
      isR
        ? /^(Rscript|R)$/.test(base(e.path))
        : /^python[\d.]*$/.test(base(e.path))
    ) ?? own.at(-1)!;
    const loaded = new Set<string>();
    for (const p of opens) {
      const m = isR
        ? p.match(/\/([^/]+)\/R\/\1\.rdx$/)
        : p.match(/\/(?:site|dist)-packages\/([A-Za-z_]\w*)\/.*\.(?:pyc?|so)$/);
      if (m) {
        loaded.add(m[1]);
      }
    }
    const named = isPy && !/^python[\d.]*$/.test(base(first.path));
    const script = named ? first.path : scriptOf(language, first.argv);
    const tail = script?.replace(/^(\.{0,2}\/)+/, "");
    out.push({
      cwd: t.opens.find((o) =>
        o.pid === pid && o.cwd
      )?.cwd,
      scriptPath: tail
        ? opens.find((p) => p === script || p.endsWith("/" + tail))
        : undefined,
      language,
      pid,
      at: first.at,
      path: first.path,
      argv: first.argv,
      script,
      loaded: [...loaded].sort(),
      exitCode: t.exits.get(pid),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}
