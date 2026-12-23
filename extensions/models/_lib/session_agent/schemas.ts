/**
 * Zod schemas for every record session-agent writes. They are the single source of truth:
 * the model declares them as its resource schemas, and the TypeScript types are inferred from them.
 */
import { z } from "npm:zod@4";

const Iso = z.string().describe("ISO 8601 time, as written by Claude Code");

export const CommandSchema = z.object({
  toolUseId: z.string().optional().describe(
    "The Bash tool call that ran the command",
  ),
  command: z.string().describe("The full command line"),
  result: z.string().describe(
    "Printed output (head and tail only when capped; see toolOutputRecord)",
  ),
  toolOutputRecord: z.string().optional().describe(
    "Name of the toolOutput record holding the full text, when the result is capped",
  ),
  output: z.string().optional().describe(
    "Older name of toolOutputRecord (records written before 2026.12.07); read only",
  ),
  isError: z.boolean().describe("The tool reported an error"),
  startedAt: Iso.optional(),
  endedAt: Iso.optional(),
}).describe("One shell command the agent ran");

export const WebLinkSchema = z.object({
  title: z.string(),
  url: z.string(),
}).describe("One search hit as Claude Code returned it to the agent");

export const WebSearchCaptureSchema = z.object({
  kind: z.literal("web_search"),
  query: z.string().describe("The query the agent sent"),
  mode: z.string().optional().describe(
    "Search mode the agent asked for (for example standard, extended)",
  ),
  allowedDomains: z.array(z.string()).optional(),
  blockedDomains: z.array(z.string()).optional(),
  searches: z.array(z.object({
    id: z.string().describe("Server-side search id (srvtoolu_…)"),
    links: z.array(WebLinkSchema),
  })).describe(
    "The hits of each server-side search, in order; the summary text the agent read is in result",
  ),
  searchCount: z.number().int().optional().describe(
    "Number of server-side searches (absent in some older entries)",
  ),
  durationSeconds: z.number().optional(),
}).describe(
  "A WebSearch call: what was asked and which links came back (the pages themselves are not fetched)",
);

export const WebFetchCaptureSchema = z.object({
  kind: z.literal("web_fetch"),
  url: z.string().describe("The URL the agent asked for"),
  fetchedUrl: z.string().optional().describe(
    "The URL actually fetched, when it differs (redirect)",
  ),
  prompt: z.string().optional().describe(
    "The question the agent asked about the page",
  ),
  offset: z.number().optional(),
  httpStatus: z.number().int(),
  httpStatusText: z.string().optional(),
  bytes: z.number().int().optional().describe("Size of the fetched content"),
  durationMs: z.number().optional(),
}).describe(
  "A WebFetch call: page, question and HTTP outcome; the answer the agent read is in result (the raw page is not kept)",
);

export const WebCaptureSchema = z.discriminatedUnion("kind", [
  WebSearchCaptureSchema,
  WebFetchCaptureSchema,
]);

export const ToolCallSchema = z.object({
  id: z.string().describe("Tool-use id"),
  name: z.string().describe("Tool name (Bash, Write, Edit, Read, Agent, …)"),
  input: z.unknown().describe("The tool's input, as the agent sent it"),
  result: z.string().describe("The tool's result text (capped like commands)"),
  isError: z.boolean().describe("The tool reported an error"),
  web: WebCaptureSchema.optional().describe(
    "For WebSearch and WebFetch: the structured outcome Claude Code stored beside the result (records from 2026.12.08 on)",
  ),
  startedAt: Iso.optional(),
  endedAt: Iso.optional(),
}).describe("One tool call");

/** A tool call as stored: a Bash result is not repeated here (it is in commands[], same toolUseId). */
export const StoredToolCallSchema = ToolCallSchema.extend({
  result: z.string().optional().describe(
    "The tool's result text (capped like commands). Absent for a Bash call: its result is in commands[] (same toolUseId); records written before 2026.12.07 repeat it here",
  ),
});

export const TokensSchema = z.object({
  input: z.number().describe("Input tokens"),
  output: z.number().describe("Output tokens"),
  cacheRead: z.number().describe("Cache-read input tokens"),
  cacheWrite: z.number().describe("Cache-write input tokens"),
}).describe("Token counts summed over the step's model calls");

export const FileRecordSchema = z.object({
  path: z.string().describe(
    "Path relative to the project (absolute when outside it)",
  ),
  sha256: z.string().describe(
    "SHA-256 of the file content; empty for a deletion",
  ),
  bytes: z.number().describe("File size"),
  committed: z.boolean().describe("Whether the step's commit holds it"),
  reason: z.enum([
    "large",
    "data-dir",
    "deleted",
    "ignored",
    "outside",
    "changed-later",
    "secret",
    "ambiguous",
  ]).optional()
    .describe(
      "Why it is not committed (or deleted). changed-later: changed again after the step ended; its content at this step is unavailable (sha256 empty). ambiguous: it changed while commands of this agent and of another agent working at the same time ran, so its owner is unknown; hashed, committed by neither",
    ),
}).describe("A file the step created, changed or deleted");

export const InputSchema = z.object({
  path: z.string().describe("Path relative to the project"),
  via: z.enum(["read", "argument"]).describe(
    "read: opened with the Read tool; argument: named in a command",
  ),
  sha256: z.string().describe(
    "SHA-256 of the content; empty when it changed after the step ended",
  ),
  bytes: z.number().describe("File size"),
  reason: z.literal("changed-later").optional().describe(
    "Changed after the step ended; its content at the step is unavailable",
  ),
}).describe("A project file the step read without changing it");

export const OutsideChangeSchema = z.object({
  path: z.string().describe("Path relative to the project"),
  status: z.enum(["modified", "added", "untracked", "deleted"]).describe(
    "Git status of the change",
  ),
}).describe("A change in the project that is not the step's own");

export const EnvSummarySchema = z.object({
  status: z.enum(["ok", "unavailable"]).describe(
    "Whether the interpreter could be snapshotted",
  ),
  interpreter: z.string().describe(
    "Interpreter as the commands named it (Rscript, python3, .venv/bin/python …)",
  ),
  version: z.string().optional().describe("Interpreter version"),
  packagesHash: z.string().optional().describe("SHA-256 of the package list"),
  record: z.string().optional().describe(
    "Name of the environment record (identity: language, version, interpreter path and packages)",
  ),
  error: z.string().optional().describe("Why the snapshot failed"),
}).describe("One interpreter the step used");

export const RunSchema = z.object({
  source: z.literal("agent-runner").optional().describe(
    "Which launcher ran the turn (absent on records from the direct CLI)",
  ),
  sessionId: z.string().optional().describe("Claude Code session of the turn"),
  exitCode: z.number().optional().describe("The agent's exit code"),
  capacityStop: z.boolean().optional().describe(
    "The run stopped on a usage limit, rate limit or overload",
  ),
  costUsd: z.number().optional().describe("Cost of the turn in USD"),
  usage: z.unknown().optional().describe(
    "Token usage as the launcher reported it",
  ),
  numTurns: z.number().optional().describe(
    "Model turns (direct-CLI records, before 2026.12.07)",
  ),
  durationMs: z.number().optional().describe(
    "Wall time (direct-CLI records, before 2026.12.07)",
  ),
  isError: z.boolean().optional().describe(
    "Claude Code reported an error (direct-CLI records, before 2026.12.07)",
  ),
}).describe(
  "The run result of an ask turn: agent-runner's runResult essentials (the full runResult shares this step's workflowRunId)",
);

/** Fields shared by step and subagent records. */
const StepCore = {
  index: z.number().int().describe(
    "Step number; for a subagent turn, its position in that subagent's transcript (0, 1, …)",
  ),
  status: z.enum(["complete", "interrupted"]).describe(
    "interrupted: a later prompt came before the agent finished",
  ),
  trigger: z.enum([
    "prompt",
    "notification",
    "command",
    "message",
    "continuation",
  ]).optional()
    .describe(
      "What started the step: a prompt, a background-task notification, a slash command, a teammate message, or a continuation (the agent worked on without a new prompt, e.g. after Stop hook feedback)",
    ),
  sessionId: z.string().describe("Claude Code session"),
  input: z.string().describe("The prompt, harness notices removed"),
  output: z.string().describe("The final reply"),
  commands: z.array(CommandSchema).describe(
    "Shell commands with their results",
  ),
  toolCalls: z.array(StoredToolCallSchema).describe("Every tool call"),
  tokens: TokensSchema,
  model: z.string().optional().describe("Model id"),
  claudeCodeVersion: z.string().optional().describe("Claude Code version"),
  startedAt: Iso.optional().describe("First entry of the step"),
  endedAt: Iso.optional().describe("Last entry of the step"),
};

export const StepSchema = z.object({
  ...StepCore,
  files: z.array(FileRecordSchema).describe(
    "Files the step created, changed or deleted",
  ),
  inputs: z.array(InputSchema).optional().describe(
    "Project files the step read without changing them, with their hashes",
  ),
  commit: z.string().nullable().describe(
    "The step's git commit; null when it changed nothing or the commit failed",
  ),
  commitError: z.string().optional().describe(
    "Why the step's commit failed (its files are then not committed)",
  ),
  changedOutsideStep: z.array(OutsideChangeSchema).optional().describe(
    "Other changes, reported and not committed",
  ),
  environment: z.record(z.string(), EnvSummarySchema).describe(
    "Interpreters used, by name",
  ),
  subagents: z.array(z.string()).describe(
    "Names of the linked subagent records",
  ),
  run: RunSchema.optional().describe(
    "Claude Code's result for an ask turn in direct mode (cost, usage)",
  ),
}).describe("One completed agent step. Instance key step-NNNN");

const SubagentLink = {
  parentStep: z.string().describe("The step that launched it"),
  launchToolUseId: z.string().describe("The Agent tool call that launched it"),
  agentId: z.string().describe(
    "Claude Code's agent id (transcript agent-<id>.jsonl)",
  ),
};

export const SubagentTurnSchema = z.object({
  ...StepCore,
  ...SubagentLink,
  parentSubagent: z.string().optional().describe(
    "For a nested subagent: the subagent record that launched it",
  ),
  filesTouched: z.array(z.string()).describe("Files its tools wrote"),
  subagents: z.array(z.string()).optional().describe(
    "For a turn recorded late: its own (nested) subagent records",
  ),
  files: z.array(FileRecordSchema).optional().describe(
    "Its files, for turns recorded after the parent step",
  ),
  commit: z.string().nullable().optional().describe(
    "Its commit, for turns recorded after the parent step",
  ),
  commitError: z.string().optional().describe("Why that commit failed"),
  recordedLate: z.boolean().optional().describe(
    "Recorded by a later record than its parent step",
  ),
  continuation: z.boolean().optional().describe(
    "A later turn after SendMessage or a teammate message",
  ),
}).describe("One subagent turn. Instance key step-NNNN-<agentId>[-k]");

export const SubagentIncompleteSchema = z.object({
  status: z.literal("incomplete").describe(
    "Still running when its step was recorded; recorded once it finishes",
  ),
  ...SubagentLink,
  parentSubagent: z.string().optional().describe(
    "For a nested subagent: the subagent record that launched it",
  ),
}).describe("A subagent still running");

export const SubagentSchema = z.union([
  SubagentTurnSchema,
  SubagentIncompleteSchema,
]);

export const ToolOutputSchema = z.object({
  owner: z.string().describe(
    "The step or subagent record whose tool call produced it",
  ),
  toolUseId: z.string().describe("The tool call"),
  tool: z.string().describe("Tool name"),
  chars: z.number().describe("Length of the stored text"),
  sha256: z.string().describe("SHA-256 of the stored (anonymised) text"),
  text: z.string().describe("The full result text"),
}).describe(
  "Full text of a tool result too long to keep inline. Instance key <owner>-<toolUseId>",
);

export const PackageSchema = z.object({
  name: z.string().describe("Package name"),
  version: z.string().describe("Package version"),
});

export const EnvSnapshotSchema = z.object({
  status: z.enum(["ok", "unavailable"]).describe("Whether the snapshot worked"),
  language: z.enum(["R", "python"]).describe("Language"),
  interpreter: z.string().describe("Interpreter as the commands named it"),
  path: z.string().optional().describe("R home or Python executable"),
  version: z.string().optional().describe("Interpreter version"),
  packages: z.array(PackageSchema).optional().describe("Installed packages"),
  packagesHash: z.string().optional().describe(
    "SHA-256 of the sorted package list",
  ),
  error: z.string().optional().describe("Why the snapshot failed"),
}).describe(
  "An R or Python environment, written once per identity (language, version, interpreter path, packages). Instance key <language>-<hash12>",
);

export const BaselineSchema = z.object({
  at: z.number().describe("When it was taken (epoch ms)"),
  paths: z.record(z.string(), z.number()).describe(
    "Uncommitted paths and their mtimes (epoch ms)",
  ),
}).describe(
  "The uncommitted baseline: what was uncommitted after the last step (finds copies that kept an old date)",
);

export const SubagentCursorSchema = z.object({
  name: z.string().describe("Base record name, step-NNNN-<agentId>"),
  parentStep: z.string().describe("The step that launched it"),
  agentId: z.string().describe("Claude Code's agent id"),
  toolUseId: z.string().describe("The launching tool call"),
  transcript: z.string().describe(
    "Transcript path relative to the transcript folder",
  ),
  endByte: z.number().describe("Where reading stopped"),
  count: z.number().describe("Turns recorded so far"),
  seen: z.string().optional().describe(
    "Transcript size and meta mtime at the last check; unchanged means nothing to read",
  ),
});

export const GlobalCursorSchema = z.object({
  nextStepIndex: z.number().int().describe("Number of the next step"),
  sessionId: z.string().optional().describe(
    "Session of the last recorded step (written by versions before 2026.12.07; read only)",
  ),
  askSessionId: z.string().optional().describe(
    "The session ask resumes; interactive turns never change it",
  ),
  files: z.record(z.string(), z.number()).describe(
    "Byte position per transcript file",
  ),
  baseline: BaselineSchema.optional().describe(
    "What was uncommitted after the last step (finds copies that kept an old date)",
  ),
  snapshot: BaselineSchema.optional().describe(
    "Older name of baseline (records written before 2026.12.07); read only",
  ),
  subagentCursors: z.record(z.string(), SubagentCursorSchema).optional()
    .describe("Byte position per subagent transcript"),
  seenStarts: z.array(z.string()).optional().describe(
    "Compact id (12 hex of SHA-256) of the first entry of every recorded step (fork detection)",
  ),
  lastStepBySession: z.record(z.string(), z.string()).optional().describe(
    "Last recorded step per session; run metadata attaches there",
  ),
  background: z.record(z.string(), z.number()).optional().describe(
    "Background commands still running: tool-use id -> start (epoch ms)",
  ),
}).describe("The recorder's progress. Instance key _global");

export const FileCursorSchema = z.object({
  sessionId: z.string().describe("Session of the transcript"),
  transcriptPath: z.string().describe("Transcript path (anonymised)"),
  nextByte: z.number().optional().describe("Where reading stopped"),
  nextStepIndex: z.number().int().describe("Next step number at that moment"),
}).describe(
  "Informational copy of one transcript's position. Instance key = transcript file name",
);

export const CursorSchema = z.union([GlobalCursorSchema, FileCursorSchema]);

/** Resource name -> schema; the model's resources use exactly these. */
export const RESOURCE_SCHEMAS = {
  step: StepSchema,
  subagent: SubagentSchema,
  toolOutput: ToolOutputSchema,
  environment: EnvSnapshotSchema,
  cursor: CursorSchema,
} as const;

export type Package = z.infer<typeof PackageSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type ToolCall = z.infer<typeof ToolCallSchema>;
export type WebCapture = z.infer<typeof WebCaptureSchema>;
export type FileRecord = z.infer<typeof FileRecordSchema>;
export type Input = z.infer<typeof InputSchema>;
export type OutsideChange = z.infer<typeof OutsideChangeSchema>;
export type EnvSnapshot = z.infer<typeof EnvSnapshotSchema>;
export type Baseline = z.infer<typeof BaselineSchema>;
export type StepRecord = z.infer<typeof StepSchema>;
export type SubagentTurnRecord = z.infer<typeof SubagentTurnSchema>;
export type SubagentIncompleteRecord = z.infer<typeof SubagentIncompleteSchema>;
export type ToolOutputRecord = z.infer<typeof ToolOutputSchema>;
export type SubagentCursor = z.infer<typeof SubagentCursorSchema>;
export type GlobalCursor = z.infer<typeof GlobalCursorSchema>;
