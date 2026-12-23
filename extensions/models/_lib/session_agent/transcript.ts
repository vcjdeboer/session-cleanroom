/** Read Claude Code session transcripts (JSONL) from a byte cursor. */

export type Entry = {
  uuid: string;
  type: string;
  timestamp?: string;
  isMeta?: boolean;
  message?: {
    role: string;
    content: unknown;
    usage?: Record<string, number>;
    model?: string;
    stop_reason?: string | null;
  };
  sessionId?: string;
  /** Claude Code version that wrote the entry. */
  version?: string;
  /** The summary Claude Code writes when it compacts a session. */
  isCompactSummary?: boolean;
  /** Where a user entry came from, e.g. { kind: "task-notification" }. */
  origin?: { kind?: string };
  /** For type "queue-operation": Claude Code's input queue (enqueue / dequeue / remove). */
  queue?: { operation?: string; content: string; reason?: string };
  /** The entry as written (kept for fidelity; the fields above are what the rest of the code reads). */
  raw: Record<string, unknown>;
  /** Byte offset just after this entry's line. */
  endByte?: number;
};

/** Map one transcript line (parsed JSON) to an Entry: the anti-corruption layer for Claude Code's format. */
export function toEntry(raw: Record<string, unknown>, endByte?: number): Entry {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    uuid: String(raw.uuid ?? ""),
    type: String(raw.type ?? ""),
    timestamp: str(raw.timestamp),
    isMeta: raw.isMeta as boolean | undefined,
    message: raw.message as Entry["message"],
    sessionId: str(raw.sessionId),
    version: str(raw.version),
    isCompactSummary: raw.isCompactSummary === true ? true : undefined,
    origin: raw.origin && typeof raw.origin === "object"
      ? raw.origin as { kind?: string }
      : undefined,
    queue: raw.type === "queue-operation"
      ? {
        operation: str(raw.operation),
        content: String(raw.content ?? ""),
        reason: str(raw.reason),
      }
      : undefined,
    raw,
    endByte,
  };
}

/** Read complete lines from `fromByte`; `nextByte` points just after the last complete line. */
export async function readEntries(
  path: string,
  fromByte: number,
): Promise<{ entries: Entry[]; nextByte: number }> {
  // Only the bytes after the cursor are read (real transcripts are 15 MB+).
  const chunks: Uint8Array[] = [];
  let size = 0;
  {
    using f = await Deno.open(path, { read: true });
    await f.seek(fromByte, Deno.SeekMode.Start);
    for (;;) {
      const buf = new Uint8Array(1 << 16);
      const n = await f.read(buf);
      if (n === null) break;
      chunks.push(buf.subarray(0, n));
      size += n;
    }
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.length;
  }
  const lastNl = bytes.lastIndexOf(10);
  if (lastNl < 0) return { entries: [], nextByte: fromByte };
  const dec = new TextDecoder();
  const entries: Entry[] = [];
  let start = 0;
  while (start <= lastNl) {
    const nl = bytes.indexOf(10, start);
    const line = dec.decode(bytes.subarray(start, nl));
    start = nl + 1;
    const pos = fromByte + start;
    if (!line.trim()) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null) continue;
    entries.push(toEntry(raw, pos));
  }
  return { entries, nextByte: fromByte + lastNl + 1 };
}

export function sessionDirFor(transcriptPath: string): string {
  return transcriptPath.replace(/\.jsonl$/, "");
}

const TEXT_EXT = /\.(txt|json|md|log|csv)$/i;

function inlineText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        typeof b === "object" && b !== null && "text" in b
          ? String((b as { text: unknown }).text)
          : JSON.stringify(b)
      )
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

/** Claude Code's wrapper for an output it saved to a file: "<persisted-output>… Full output saved to: <path>". */
const PERSISTED = /^\s*<persisted-output>[\s\S]*?Full output saved to: (\S+)/;

/**
 * Tool-result text. Only Claude Code's own persisted-output wrapper is resolved, and only to a file
 * that really lies inside <sessionDir>/tool-results/; a result that merely mentions such a path is
 * kept as printed.
 */
export async function resolveToolResultText(
  sessionDir: string,
  block: Record<string, unknown>,
): Promise<string> {
  const text = inlineText(block.content);
  const p = text.match(PERSISTED)?.[1];
  if (!p || !TEXT_EXT.test(p)) return text;
  try {
    const root = await Deno.realPath(`${sessionDir}/tool-results`);
    const real = await Deno.realPath(p);
    if (!real.startsWith(root + "/")) return text;
    return await Deno.readTextFile(real);
  } catch {
    return text; // file gone: keep the preview
  }
}
