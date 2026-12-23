/** Segment a Claude Code transcript into completed agent steps. */
import { type Entry, resolveToolResultText } from "./transcript.ts";
import type { Launch } from "./subagents.ts";

import type { Command, StepRecord, ToolCall } from "./schemas.ts";
import { webCapture } from "./web.ts";
export type { Command, ToolCall };
/** What started a step: the same enum as the step record schema. */
export type Trigger = NonNullable<StepRecord["trigger"]>;
export type StepDraft = {
  index: number;
  /** complete = the agent finished; interrupted = a later prompt followed before it finished. */
  status: "complete" | "interrupted";
  /** prompt = a human prompt; notification = a background task finished and woke the idle agent. */
  trigger?: Trigger;
  sessionId: string;
  input: string;
  output: string;
  toolCalls: ToolCall[];
  commands: Command[];
  filesTouched: string[];
  subagentLaunches: Launch[];
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  model?: string;
  claudeCodeVersion?: string;
  startedAt?: string;
  endedAt?: string;
  /** Byte offset just after the last transcript entry of this step. */
  endByte?: number;
  /** uuid of the step's first transcript entry (a forked session copies entries with their uuids). */
  startUuid?: string;
};

const COMPLETE = new Set([
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "refusal",
]);
const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);

type Block = Record<string, unknown>;
const blocks = (e: Entry): Block[] =>
  Array.isArray(e.message?.content) ? (e.message!.content as Block[]) : [];
/** A subagent ends its turn by handing its report back with this tool call (input.message), not with end_turn. */
const handback = (e?: Entry): Block | undefined =>
  e
    ? blocks(e).find((b) =>
      b.type === "tool_use" && b.name === "SubagentHandback"
    )
    : undefined;

/** A human prompt: a user entry that is not meta, not a tool result, not a harness notice. */
const REMINDER = /<system-reminder>/;
const REMINDER_SPANS = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function promptText(e: Entry): string | null {
  if (e.type !== "user" || e.isMeta || e.message?.role !== "user") return null;
  if (e.isCompactSummary) return null; // the summary Claude Code writes when compacting
  const c = e.message.content;
  let text: string;
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => (b as Block)?.type === "tool_result")) return null;
    text = c.filter((b) => (b as Block)?.type === "text").map((b) =>
      String((b as Block).text)
    ).join("\n");
  } else return null;
  // Harness notices ride along with the prompt (own blocks or inline spans); keep only the human text.
  if (REMINDER.test(text)) {
    text = text.replace(REMINDER_SPANS, "").trim();
    if (!text) return null;
  }
  const t = text.trimStart();
  if (t.startsWith("<system-reminder>") || t.startsWith("<task-notification")) {
    return null;
  }
  if (t.startsWith("[Request interrupted by user")) return null;
  if (t.startsWith("<local-command-")) return null; // output of a local slash command (/compact, /cost …)
  return text;
}

function relPath(p: string, projectDir: string): string {
  const base = projectDir.endsWith("/") ? projectDir : projectDir + "/";
  return p.startsWith(base) ? p.slice(base.length) : p;
}

async function draftFrom(
  es: Entry[],
  input: string,
  index: number,
  sessionDir: string,
  projectDir: string,
  isFinal: boolean,
): Promise<StepDraft | null> {
  const assistants = es.filter((e) => e.type === "assistant");
  const last = assistants.at(-1);
  const hb = handback(last);
  const finished = !!last &&
    (COMPLETE.has(String(last.message?.stop_reason)) || !!hb);
  // The final group may still be running; an earlier one was necessarily idle (a prompt followed).
  // An interruption marker ends it too (the session may close right after Ctrl+C).
  if (!finished && isFinal && !isIdle(es, "prompt")) return null;

  const results = new Map<
    string,
    { text: string; isError: boolean; at?: string; structured?: unknown }
  >();
  for (const e of es) {
    // Only real user entries carry results (api-request-blob entries hold untimed copies).
    if (e.type !== "user") continue;
    const trs = blocks(e).filter((b) => b.type === "tool_result");
    for (const b of trs) {
      results.set(String(b.tool_use_id), {
        text: await resolveToolResultText(sessionDir, b),
        isError: Boolean(b.is_error),
        at: e.timestamp,
        // Claude Code's structured result is per entry: only unambiguous with one tool_result in it.
        // A repeat of the same result without it keeps the earlier one.
        structured: (trs.length === 1 ? e.raw.toolUseResult : undefined) ??
          results.get(String(b.tool_use_id))?.structured,
      });
    }
  }
  const toolCalls: ToolCall[] = [];
  const seen = new Set<string>();
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let model: string | undefined;
  for (const e of assistants) {
    const m = e.message!;
    const id = String((m as Record<string, unknown>).id ?? e.uuid);
    if (!seen.has(id)) {
      seen.add(id);
      const u = m.usage ?? {};
      tokens.input += u.input_tokens ?? 0;
      tokens.output += u.output_tokens ?? 0;
      tokens.cacheRead += u.cache_read_input_tokens ?? 0;
      tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
    }
    model = m.model ?? model;
    for (const b of blocks(e)) {
      if (b.type !== "tool_use") continue;
      const r = results.get(String(b.id));
      const web = r && !r.isError
        ? webCapture(String(b.name), b.input, r.structured)
        : undefined;
      toolCalls.push({
        id: String(b.id),
        name: String(b.name),
        input: b.input,
        result: r?.text ?? "",
        isError: r?.isError ?? false,
        ...(web ? { web } : {}),
        startedAt: e.timestamp,
        endedAt: r?.at,
      });
    }
  }
  const output = hb
    ? String((hb.input as { message?: unknown } | undefined)?.message ?? "")
    : last
    ? blocks(last).filter((b) => b.type === "text").map((b) => String(b.text))
      .join("\n")
    : "";
  const inputOf = (t: ToolCall) => (t.input ?? {}) as Record<string, unknown>;
  return {
    index,
    status: finished ? "complete" : "interrupted",
    sessionId: es[0]?.sessionId ?? "",
    input,
    output,
    toolCalls,
    commands: toolCalls.filter((t) => t.name === "Bash").map((t) => ({
      toolUseId: t.id,
      command: String(inputOf(t).command ?? ""),
      result: t.result,
      isError: t.isError,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
    })),
    filesTouched: [
      ...new Set(
        toolCalls.filter((t) => FILE_TOOLS.has(t.name))
          .map((t) =>
            String(inputOf(t).file_path ?? inputOf(t).notebook_path ?? "")
          )
          .filter(Boolean).map((p) => relPath(p, projectDir)),
      ),
    ],
    subagentLaunches: toolCalls.filter((t) => AGENT_TOOLS.has(t.name)).map((
      t,
    ) => ({
      toolUseId: t.id,
      description: String(inputOf(t).description ?? ""),
      prompt: String(inputOf(t).prompt ?? ""),
      // teammates are linked by name (their meta has no toolUseId)
      ...(inputOf(t).name ? { name: String(inputOf(t).name) } : {}),
      at: t.startedAt,
    })),
    tokens,
    model,
    claudeCodeVersion: es.find((e) => e.version)?.version,
    startedAt: es[0]?.timestamp,
    // An interrupted step's last assistant entry is the tool call itself; its result comes later.
    endedAt: latest([
      last?.timestamp ?? es.at(-1)?.timestamp,
      ...toolCalls.map((t) => t.endedAt),
    ]),
    endByte: es.at(-1)?.endByte,
    startUuid: es[0]?.uuid || undefined,
  };
}

/** "<command-name>/review</command-name>…<command-args>src/</command-args>" -> "/review src/"; null for other text. */
function slashCommand(text: string): string | null {
  if (!text.trimStart().startsWith("<command-")) return null;
  const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]
    ?.trim();
  if (!name) return null;
  const argsText = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]
    ?.trim();
  return argsText ? `${name} ${argsText}` : name;
}

/**
 * Claude Code's input queue: `enqueue` carries the content; `dequeue` (no content) delivers the oldest
 * item to the idle agent; `remove` absorbs an item into a running turn, or (`delivered_to_agent`)
 * delivers it. Returns the content delivered to an idle agent by this entry, if any.
 */
function queueDelivery(e: Entry, queue: string[]): string | null {
  if (e.type !== "queue-operation") return null;
  const op = e.queue?.operation, content = e.queue?.content ?? "";
  if (op === "enqueue") {
    queue.push(content);
    return null;
  }
  if (op === "dequeue") return queue.shift() ?? "";
  if (op === "remove") {
    const i = queue.indexOf(content);
    if (i >= 0) queue.splice(i, 1);
    return e.queue?.reason === "delivered_to_agent" ? content : null;
  }
  return null;
}

/** What a delivered queue item starts: a notification, a message from another agent, or nothing (a queued prompt reappears as a prompt). */
function queuedTrigger(content: string): Trigger | null {
  const t = content.trimStart();
  if (t.startsWith("<task-notification")) return "notification";
  if (t.startsWith("<agent-message") || t.startsWith("<teammate-message")) {
    return "message";
  }
  return null;
}

function isNotification(e: Entry): boolean {
  if (e.type !== "user" || e.message?.role !== "user") return false;
  const origin = e.origin;
  if (origin?.kind === "task-notification") return true;
  const c = e.message.content;
  const text = typeof c === "string"
    ? c
    : Array.isArray(c)
    ? c.map((b) => String((b as Block)?.text ?? "")).join("\n")
    : "";
  return text.replace(REMINDER_SPANS, "").trimStart().startsWith(
    "<task-notification",
  );
}

function notificationText(e: Entry): string {
  const c = e.message?.content;
  const text = typeof c === "string"
    ? c
    : Array.isArray(c)
    ? c.map((b) => String((b as Block)?.text ?? "")).join("\n")
    : "";
  return text.replace(REMINDER_SPANS, "").trim();
}

/**
 * The group's agent is idle: its last assistant message ended the turn, it never answered
 * (an unanswered /compact or notification; a fresh prompt is still running), or the user interrupted it after its last message.
 */
function isIdle(es: Entry[], trigger: Trigger): boolean {
  const i = es.findLastIndex((e) => e.type === "assistant");
  if (i < 0) return trigger !== "prompt";
  const last = es[i];
  if (COMPLETE.has(String(last.message?.stop_reason)) || handback(last)) {
    return true;
  }
  return es.slice(i + 1).some((e) => {
    const c = e.message?.content;
    const t = typeof c === "string"
      ? c
      : Array.isArray(c)
      ? c.map((b) => String((b as Block)?.text ?? "")).join("")
      : "";
    return e.type === "user" &&
      t.trimStart().startsWith("[Request interrupted by user");
  });
}

const entryText = (e: Entry): string => {
  const c = e.message?.content;
  const t = typeof c === "string"
    ? c
    : Array.isArray(c)
    ? c.map((b) => String((b as Block)?.text ?? "")).join("\n")
    : "";
  return t.replace(REMINDER_SPANS, "").trim();
};

/** The entry is another block of the assistant message the group's last assistant entry belongs to. */
function sameMessage(group: { es: Entry[] } | undefined, e: Entry): boolean {
  const last = group?.es.findLast((x) => x.type === "assistant");
  const id = (m?: Entry) => (m?.message as { id?: unknown } | undefined)?.id;
  return !!last && id(last) !== undefined && id(last) === id(e);
}

/** Completed steps in `entries`, numbered from `firstIndex`. An unfinished last step is omitted. */
export async function buildSteps(
  entries: Entry[],
  sessionDir: string,
  firstIndex: number,
  projectDir: string,
): Promise<StepDraft[]> {
  const groups: { input: string; trigger: Trigger; es: Entry[] }[] = [];
  // Non-prompt user entries (a Stop hook's feedback, meta notes) that arrive while the agent is idle:
  // held until we know whether the agent acts on them.
  let held: Entry[] = [];
  const queue: string[] = [];
  for (const e of entries) {
    const p = promptText(e);
    const current = groups.at(-1);
    const idle = !current || isIdle(current.es, current.trigger);
    const delivered = queueDelivery(e, queue);
    const queued = delivered !== null && idle ? queuedTrigger(delivered) : null;
    if (queued) {
      // A queued notification or agent message delivered to the idle agent starts its step.
      groups.push({
        input: delivered!.replace(REMINDER_SPANS, "").trim(),
        trigger: queued,
        es: [...held, e],
      });
      held = [];
    } else if (p !== null) {
      const cmd = slashCommand(p);
      const trigger: Trigger = cmd
        ? "command"
        : p.trimStart().startsWith("<teammate-message")
        ? "message"
        : "prompt";
      groups.push({ input: cmd ?? p, trigger, es: [...held, e] });
      held = [];
    } // A background-task notification that wakes an idle agent starts its own step;
    // one that arrives mid-turn belongs to the running step.
    else if (isNotification(e) && idle) {
      groups.push({
        input: notificationText(e),
        trigger: "notification",
        es: [...held, e],
      });
      held = [];
    } else if (idle && e.type === "user") held.push(e);
    // The agent works on after its turn ended, with no new prompt (e.g. a blocking Stop hook):
    // a continuation step. More entries of the message that ended the turn are not one.
    else if (
      e.type === "assistant" &&
      (!current ||
        (current.es.some((x) => x.type === "assistant") && idle &&
          !sameMessage(current, e)))
    ) {
      groups.push({
        input: held.map(entryText).join("\n").trim(),
        trigger: "continuation",
        es: [...held, e],
      });
      held = [];
    } else if (current) current.es.push(...held, e), held = [];
  }
  const out: StepDraft[] = [];
  for (const [i, g] of groups.entries()) {
    // A notification or slash command the agent did not answer (e.g. a local /compact) is not a step.
    if (g.trigger !== "prompt" && !g.es.some((e) => e.type === "assistant")) {
      continue;
    }
    // Claude Code's own placeholder turn on resume ("No response requested."): no prompt, no model.
    if (g.trigger === "continuation" && isSyntheticOnly(g.es)) continue;
    const d = await draftFrom(
      g.es,
      g.input,
      firstIndex + out.length,
      sessionDir,
      projectDir,
      i === groups.length - 1,
    );
    if (d) out.push({ ...d, trigger: g.trigger });
  }
  return out;
}

/** Claude Code's resume placeholder: only synthetic "No response requested." (error notices are kept). */
function isSyntheticOnly(es: Entry[]): boolean {
  const as = es.filter((e) => e.type === "assistant");
  return as.length > 0 &&
    as.every((e) =>
      e.message?.model === "<synthetic>" &&
      blocks(e).every((b) =>
        b.type === "text" && String(b.text).trim() === "No response requested."
      )
    );
}

/** The latest of some ISO timestamps (undefined when none parse). */
function latest(ts: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const t of ts) {
    if (
      t && !Number.isNaN(Date.parse(t)) &&
      (!best || Date.parse(t) > Date.parse(best))
    ) best = t;
  }
  return best;
}

/**
 * The longest a foreground Bash call can run in Claude Code (its maximum timeout, 10 minutes). A
 * command with no result is treated as ended by then: a crashed or abandoned session never keeps a
 * window open for ever. (Background commands return at once; their output is claimed by notification.)
 */
export const MAX_COMMAND_MS = 600_000;

/**
 * What an agent's transcript entries show it doing, finished or not: when its file tools last wrote
 * each file (explicit ownership, by time), and when its shell commands ran (a command with no result
 * yet is still running, up to MAX_COMMAND_MS). Used to keep a concurrent agent's files out of
 * another agent's commit.
 */
export function activityOf(
  es: Entry[],
  projectDir: string,
): {
  writes: Map<string, number>;
  windows: [number, number][];
  /** The tool-use id of each window, in the same order (a fork copies them unchanged). */
  windowIds: string[];
} {
  const ends = new Map<string, number>();
  for (const e of es) {
    if (e.type !== "user") continue; // api-request-blob entries hold untimed copies
    for (const b of blocks(e)) {
      if (b.type === "tool_result") {
        ends.set(String(b.tool_use_id), Date.parse(e.timestamp ?? ""));
      }
    }
  }
  const writes = new Map<string, number>();
  const windows: [number, number][] = [];
  const windowIds: string[] = [];
  for (const e of es) {
    if (e.type !== "assistant") continue;
    for (const b of blocks(e)) {
      if (b.type !== "tool_use") continue;
      const a = Date.parse(e.timestamp ?? "");
      if (!Number.isFinite(a)) continue;
      const end = ends.get(String(b.id));
      const done = end !== undefined && Number.isFinite(end)
        ? Math.max(a, end)
        : undefined;
      const input = (b.input ?? {}) as Record<string, unknown>;
      if (FILE_TOOLS.has(String(b.name))) {
        const p = String(input.file_path ?? input.notebook_path ?? "");
        if (!p) continue;
        const k = relPath(p, projectDir);
        writes.set(k, Math.max(writes.get(k) ?? -Infinity, done ?? a));
      } else if (b.name === "Bash") {
        windows.push([a, Math.min(done ?? Infinity, a + MAX_COMMAND_MS)]);
        windowIds.push(String(b.id));
      }
    }
  }
  return { writes, windows, windowIds };
}
