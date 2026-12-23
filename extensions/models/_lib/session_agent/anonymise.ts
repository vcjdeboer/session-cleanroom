/**
 * Anonymise local paths for records and published transcripts:
 * project folder -> <project>, home folder -> ~, any other /Users/<name> or /home/<name> -> /Users/<user>,
 * and the bare username, git user name/email and the email's local part -> <user>.
 * API keys (sk-ant-…) are always redacted, whether or not anonymisation is on.
 */

export type Anonymiser = { text: (s: string) => string; deep: <T>(v: T) => T };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A path ends where the next character cannot continue a file name. */
const END = "(?![A-Za-z0-9_.-])";
const R = "<redacted-key>";
/** Secret formats: always redacted from records and kept out of commits. Prefixes like "Bearer " are kept. */
const SECRETS: [RegExp, string][] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    R,
  ],
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, R], // Anthropic
  [/sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, R], // OpenAI
  [/github_pat_[A-Za-z0-9_]{20,}/g, R],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, R], // GitHub tokens
  [/AKIA[0-9A-Z]{16}/g, R], // AWS access key id
  [/(aws_secret_access_key\s*[=:]\s*)[A-Za-z0-9/+=]{40}/gi, `$1${R}`],
  [/AIza[0-9A-Za-z_-]{35}/g, R], // Google API key
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, R], // Slack
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, `$1${R}`],
];

/** True when the text holds something in a known secret format. */
export function containsSecret(text: string): boolean {
  return SECRETS.some(([re]) =>
    new RegExp(re.source, re.flags.replace("g", "")).test(text)
  );
}

export function anonymiser(
  o: {
    projectDirs: string[];
    homes: string[];
    names?: string[];
    enabled?: boolean;
  },
): Anonymiser {
  const rules: [RegExp, string][] = [...SECRETS];
  if (o.enabled !== false) {
    const clean = (l: string[]) =>
      [
        ...new Set(
          l.map((p) => p.replace(/\/+$/, "")).filter((p) => p.length > 1),
        ),
      ]
        .sort((x, y) => y.length - x.length);
    for (const p of clean(o.projectDirs)) {
      rules.push([new RegExp(esc(p) + END, "g"), "<project>"]);
    }
    for (const h of clean(o.homes)) {
      rules.push([new RegExp(esc(h) + END, "g"), "~"]);
    }
    rules.push([
      /\/(Users|home)\/(?!Shared(?![^/\s"'`<>:;,)\]}]))[^/\s"'`<>:;,)\]}]+/g,
      "/$1/<user>",
    ]);
    const users = new Set(
      clean(o.homes).map((h) => h.match(/^\/(?:Users|home)\/([^/]+)$/)?.[1])
        .filter((u): u is string => !!u),
    );
    // Other identities (git user.name / user.email and the email's local part, often the login handle);
    // names under 3 characters would mangle ordinary text.
    for (const n of o.names ?? []) {
      for (
        const v of [n.trim(), n.includes("@") ? n.trim().split("@")[0] : ""]
      ) if (v.length >= 3) users.add(v);
    }
    for (const u of [...users].sort((x, y) => y.length - x.length)) {
      rules.push([
        new RegExp(`(?<![A-Za-z0-9_])${esc(u)}(?![A-Za-z0-9_])`, "g"),
        "<user>",
      ]);
    }
  }
  const text = (s: string) =>
    rules.reduce((t, [re, to]) => t.replace(re, to), s);
  const deep = <T>(v: T): T => {
    if (typeof v === "string") return text(v) as T;
    if (Array.isArray(v)) return v.map(deep) as T;
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map((
          [k, x],
        ) => [text(k), deep(x)]),
      ) as T;
    }
    return v;
  };
  return { text, deep };
}
