/**
 * claude — how Claude Code is started in the container, and what its stream says.
 *
 * @module
 */
import { join } from "jsr:@std/path@1.1.2";
import type { Context } from "./context.ts";
import { AS_AGENT, docker, sh, tarFolder } from "./docker.ts";
import { WRAPPER } from "./recorder.ts";

/** Name of the subscription credential Claude Code reads. */
export const TOKEN_VAR = "CLAUDE_CODE_OAUTH_TOKEN";

/** Everything Claude Code would add by itself, switched off. */
const ENV: Record<string, string> = {
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1",
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
  CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  // Not a restriction: every shell command starts through the recorder.
  CLAUDE_CODE_SHELL_PREFIX: WRAPPER,
};

/** The only settings file in the container. `plugins` are built-in ones to switch off. */
export const settingsJson = (plugins: string[], keepPages = false) =>
  JSON.stringify({
    disableBundledSkills: true,
    attribution: { commit: "", pr: "" },
    // Prints nothing, so nothing reaches the model.
    ...(keepPages
      ? {
        hooks: {
          PostToolUse: [{
            matcher: "WebFetch",
            hooks: [{ type: "command", command: "/opt/cleanroom/page" }],
          }],
        },
      }
      : {}),
    enabledPlugins: Object.fromEntries(plugins.map((p) => [p, false])),
  });

/** Put the declared files, skills and system prompt into a fresh container. */
export async function install(
  id: string,
  ctx: Context,
  plugins: string[],
): Promise<void> {
  const put = async (sub: string, dest: string) => {
    if (!ctx.files.some((f) => f.path.startsWith(`${sub}/`))) return;
    await sh(
      id,
      `mkdir -p ${dest} && tar -xf - -C ${dest} --no-same-owner`,
      await tarFolder(join(ctx.dir, sub)),
    );
  };
  await put("files", "/work");
  await put("skills", "~/.claude/skills");
  const enc = new TextEncoder();
  await sh(
    id,
    "mkdir -p ~/.claude && cat > ~/.claude/settings.json",
    enc.encode(settingsJson(plugins, ctx.settings.keepPages)),
  );
  if (ctx.settings.systemPrompt === "file") {
    await sh(id, "cat > ~/system-prompt.md", enc.encode(ctx.systemPrompt!));
  }
}

/** Claude Code's arguments for this context. */
export function claudeArgs(ctx: Context): string[] {
  const s = ctx.settings;
  return [
    "-p",
    "--model",
    s.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
    "--strict-mcp-config",
    "--tools",
    s.tools.join(","),
    ...(s.effort ? ["--effort", s.effort] : []),
    ...(s.systemPrompt === "file"
      ? ["--system-prompt-file", "/home/agent/system-prompt.md"]
      : []),
    ...(s.maxTurns ? ["--max-turns", String(s.maxTurns)] : []),
    ...(s.maxBudgetUsd ? ["--max-budget-usd", String(s.maxBudgetUsd)] : []),
  ];
}

/** What Claude Code reported at the start of a session. */
export interface Init {
  model: string;
  version: string;
  tools: string[];
  skills: string[];
  plugins: string[];
  agents: string[];
  mcpServers: string[];
  memory: boolean;
  apiKeySource: string;
  sessionId: string;
}

/** What one Claude Code process did. */
export interface Turn {
  exitCode: number;
  timedOut: boolean;
  stderr: string;
  init?: Init;
  /** The last `result` event. */
  result?: Record<string, unknown>;
  /** The last subscription limit report. */
  rateLimit?: Record<string, unknown>;
}

const names = (x: unknown): string[] =>
  (Array.isArray(x) ? x : []).map((y) =>
    typeof y === "string" ? y : String(y?.source ?? y?.name ?? "?")
  ).sort();

/** Start Claude Code in the container and follow its stream to the end. */
export async function runClaude(o: {
  container: string;
  ctx: Context;
  token: string;
  timeoutSec: number;
  baseUrl?: string;
  onLine?: (line: string) => Promise<void>;
}): Promise<Turn> {
  const turn: Turn = { exitCode: -1, timedOut: false, stderr: "" };
  const env: Record<string, string> = {
    ...ENV,
    [TOKEN_VAR]: o.token,
    ...(o.baseUrl ? { ANTHROPIC_BASE_URL: o.baseUrl } : {}),
  };
  const started = Date.now();
  const r = await docker([
    "exec",
    "-i",
    ...AS_AGENT,
    "-w",
    "/work",
    ...Object.keys(env).flatMap((k) => ["-e", k]),
    o.container,
    // Inside the container, so its files can still be collected afterwards.
    "timeout",
    "-k",
    "10",
    String(Math.ceil(o.timeoutSec)),
    "claude",
    ...claudeArgs(o.ctx),
  ], {
    env,
    stdin: new TextEncoder().encode(o.ctx.prompt),
    timeoutMs: (o.timeoutSec + 60) * 1000,
    onLine: async (line) => {
      await o.onLine?.(line);
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "system" && ev.subtype === "init" && !turn.init) {
        turn.init = {
          model: String(ev.model),
          version: String(ev.claude_code_version),
          tools: names(ev.tools),
          skills: names(ev.skills),
          plugins: names(ev.plugins),
          agents: names(ev.agents),
          mcpServers: names(ev.mcp_servers),
          memory: Boolean(ev.memory_paths),
          apiKeySource: String(ev.apiKeySource),
          sessionId: String(ev.session_id),
        };
      } else if (ev.type === "result") turn.result = ev;
      else if (ev.type === "rate_limit_event") {
        turn.rateLimit = ev.rate_limit_info as Record<string, unknown>;
      }
    },
  });
  turn.exitCode = r.code;
  // 137 is a kill: ours at the time limit, or the system's when memory ran out.
  turn.timedOut = r.code === 124 ||
    (r.code === 137 && Date.now() - started >= o.timeoutSec * 1000);
  if (r.code === 137 && !turn.timedOut) {
    turn.stderr = "Claude Code was killed, possibly out of memory (memoryMb)\n";
  }
  turn.stderr += r.stderr;
  return turn;
}
