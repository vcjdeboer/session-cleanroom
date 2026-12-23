/**
 * context — the declared context: one folder, read once into a private copy,
 * hashed, and used from that copy only.
 *
 * ```
 * context.yaml      Claude Code version, model, tools, image, limits
 * prompt.md         the prompt (a `prompt` run argument replaces it)
 * system-prompt.md  the whole system prompt
 * files/            becomes /work, the agent's working folder
 * skills/<name>/    skills, each with a SKILL.md
 * ```
 *
 * @module
 */
import { join } from "jsr:@std/path@1.1.2";
import { parse } from "jsr:@std/yaml@1.0.10";
import { z } from "npm:zod@4.1.13";

/** Schema of context.yaml. Unknown keys are errors: a typo must not pass silently. */
export const SettingsSchema = z.strictObject({
  claudeCode: z.string().regex(/^\d+\.\d+\.\d+$/, "an exact version"),
  model: z.string().regex(/^[A-Za-z0-9][\w.\-[\]]*$/),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  tools: z.array(z.string().regex(/^[A-Za-z]\w*$/)).default([]),
  systemPrompt: z.enum(["file", "claude-code"]).default("file"),
  image: z.string().regex(/^[a-z0-9][\w./:@-]*$/).default(
    "debian:bookworm-slim",
  ),
  packages: z.array(z.string().regex(/^[a-z0-9][a-z0-9+.-]*$/)).default([]),
  timeoutMinutes: z.number().positive().max(1440).default(30),
  maxTurns: z.number().int().positive().optional(),
  maxBudgetUsd: z.number().positive().optional(),
  cpus: z.number().positive().default(2),
  memoryMb: z.number().int().min(512).default(4096),
  followUps: z.boolean().default(true).describe(
    "Keep the container's state as a local Docker image, so that `ask` can go on",
  ),
  keepPages: z.boolean().default(false).describe(
    "Also store a copy of each web page the agent fetches (a second download)",
  ),
  strict: z.boolean().default(true),
});
/** Parsed context.yaml. */
export type Settings = z.infer<typeof SettingsSchema>;

/** One declared file. */
export interface FileEntry {
  path: string;
  sha256: string;
  size: number;
  executable?: true;
}

/** A context, loaded from a private copy of its folder. */
export interface Context {
  /** The private copy; the caller removes it. */
  dir: string;
  settings: Settings;
  prompt: string;
  systemPrompt?: string;
  skills: string[];
  /** Each skill's description, as the model is shown it. */
  skillText: Record<string, string>;
  files: FileEntry[];
  /** SHA-256 over every declared file's path and hash, and the prompt used. */
  hash: string;
}

/** SHA-256 as hex. */
export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data;
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const TOP = new Set([
  "context.yaml",
  "prompt.md",
  "system-prompt.md",
  "files",
  "skills",
]);

async function copyTree(from: string, to: string, rel = ""): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  let empty = true;
  for await (const e of Deno.readDir(from)) {
    if (e.name === ".DS_Store") continue;
    empty = false;
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (!rel && !TOP.has(e.name)) {
      throw new Error(
        `context: "${e.name}" is not part of a context folder (allowed: ${
          [...TOP].join(", ")
        })`,
      );
    }
    const src = join(from, e.name), dst = join(to, e.name);
    if (e.isDirectory) await copyTree(src, dst, path);
    else if (e.isFile) await Deno.copyFile(src, dst);
    else throw new Error(`context: ${path} is a symlink or special file`);
  }
  if (rel && empty) {
    throw new Error(`context: ${rel}/ is empty; remove it or put a file in it`);
  }
}

async function listFiles(dir: string, rel = ""): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  for await (const e of Deno.readDir(join(dir, rel))) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory) out.push(...await listFiles(dir, path));
    else {
      const bytes = await Deno.readFile(join(dir, path));
      const x = ((await Deno.stat(join(dir, path))).mode ?? 0) & 0o100;
      out.push({
        path,
        sha256: await sha256(bytes),
        size: bytes.length,
        ...(x ? { executable: true as const } : {}),
      });
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
}

/** Copy a context folder, check it and hash it. */
export async function loadContext(
  folder: string,
  promptOverride?: string,
): Promise<Context> {
  const dir = await Deno.makeTempDir({ prefix: "session-cleanroom-" });
  try {
    await copyTree(folder, dir);
    const raw = await readOptional(join(dir, "context.yaml"));
    if (raw === undefined) throw new Error("context: context.yaml is missing");
    const parsed = SettingsSchema.safeParse(parse(raw));
    if (!parsed.success) {
      throw new Error(`context.yaml: ${z.prettifyError(parsed.error)}`);
    }
    const settings = parsed.data;
    const prompt = promptOverride ?? await readOptional(join(dir, "prompt.md"));
    if (!prompt?.trim()) {
      throw new Error("context: no prompt (prompt.md or the prompt argument)");
    }
    const systemPrompt = await readOptional(join(dir, "system-prompt.md"));
    if (settings.systemPrompt === "file" && !systemPrompt?.trim()) {
      throw new Error(
        "context: system-prompt.md is missing or empty. Write one, or set " +
          "systemPrompt: claude-code to use Claude Code's own",
      );
    }
    if (settings.systemPrompt === "claude-code" && systemPrompt !== undefined) {
      throw new Error(
        "context: system-prompt.md would be ignored with systemPrompt: claude-code",
      );
    }
    const files = await listFiles(dir);
    const skills = [
      ...new Set(
        files.filter((f) => f.path.startsWith("skills/")).map((f) =>
          f.path.split("/")[1]
        ),
      ),
    ];
    const skillText: Record<string, string> = {};
    for (const s of skills) {
      const md = await readOptional(join(dir, "skills", s, "SKILL.md"));
      if (md === undefined) {
        throw new Error(`context: skills/${s}/SKILL.md is missing`);
      }
      const front = parse(md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "") as
        | Record<string, unknown>
        | null;
      if (front?.name !== s || typeof front.description !== "string") {
        throw new Error(
          `context: skills/${s}/SKILL.md needs "name: ${s}" and a description in its front matter`,
        );
      }
      skillText[s] = front.description;
    }
    if (skills.length && !settings.tools.includes("Skill")) {
      throw new Error('context: skills need "Skill" in tools');
    }
    const hash = await sha256(
      JSON.stringify([
        files.map((f) => [f.path, f.sha256, !!f.executable]),
        prompt,
      ]),
    );
    return {
      dir,
      settings,
      prompt,
      systemPrompt,
      skills,
      skillText,
      files,
      hash,
    };
  } catch (e) {
    await Deno.remove(dir, { recursive: true });
    throw e;
  }
}
