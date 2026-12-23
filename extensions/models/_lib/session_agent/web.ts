/**
 * The structured outcome of a WebSearch or WebFetch call, read from the `toolUseResult` Claude Code
 * writes beside the tool_result in the transcript. The text the agent read stays in the tool call's
 * `result`; this adds what that text does not carry reliably: the links per server-side search, the
 * HTTP status, size and duration. An unknown or error shape gives nothing (the call is still recorded).
 */
import { type WebCapture, WebCaptureSchema } from "./schemas.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (
  v: unknown,
) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** An integer field: a non-integer value is dropped on its own (it must not void the whole capture). */
const int = (v: unknown) => {
  const n = num(v);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
};
const strs = (
  v: unknown,
) => (Array.isArray(v) && v.every((x) => typeof x === "string")
  ? v as string[]
  : undefined);
/** Drop undefined fields, so an absent value is absent in the record rather than null. */
const compact = <T extends Obj>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

function search(input: Obj, r: Obj): WebCapture | undefined {
  const query = str(r.query) ?? str(input.query);
  if (query === undefined || !Array.isArray(r.results)) return undefined;
  const searches = r.results.filter(isObj).flatMap((s) => {
    const id = str(s.tool_use_id);
    if (id === undefined || !Array.isArray(s.content)) return [];
    const links = s.content.filter(isObj).flatMap((l) => {
      const title = str(l.title), url = str(l.url);
      return title !== undefined && url !== undefined ? [{ title, url }] : [];
    });
    return [{ id, links }];
  });
  return compact({
    kind: "web_search" as const,
    query,
    mode: str(input.mode),
    allowedDomains: strs(input.allowed_domains),
    blockedDomains: strs(input.blocked_domains),
    searches,
    searchCount: int(r.searchCount),
    durationSeconds: num(r.durationSeconds),
  });
}

function fetch(input: Obj, r: Obj): WebCapture | undefined {
  const asked = str(input.url) ?? str(r.url);
  const code = int(r.code);
  if (asked === undefined || code === undefined) return undefined;
  const fetched = str(r.url);
  return compact({
    kind: "web_fetch" as const,
    url: asked,
    fetchedUrl: fetched !== undefined && fetched !== asked
      ? fetched
      : undefined,
    prompt: str(input.prompt),
    offset: num(input.offset),
    httpStatus: code,
    httpStatusText: str(r.codeText),
    bytes: int(r.bytes),
    durationMs: num(r.durationMs),
  });
}

export function webCapture(
  name: string,
  input: unknown,
  toolUseResult: unknown,
): WebCapture | undefined {
  if (!isObj(toolUseResult)) return undefined; // an error result is a plain string
  const i = isObj(input) ? input : {};
  const w = name === "WebSearch"
    ? search(i, toolUseResult)
    : name === "WebFetch"
    ? fetch(i, toolUseResult)
    : undefined;
  return w && WebCaptureSchema.safeParse(w).success ? w : undefined;
}
