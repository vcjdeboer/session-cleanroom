/**
 * recorder — the scripts in the agent image that watch what the agent does.
 *
 * Claude Code starts every shell command through `CLAUDE_CODE_SHELL_PREFIX`. The wrapper keeps the
 * command, its exit code and times, a trace of the programs it started and the files it opened
 * (strace), and a snapshot of /work before and after (a git repository outside /work).
 * The command itself runs unchanged; the model is not told.
 *
 * @module
 */

/** Where the recording lives in the container. */
export const REC = "/home/agent/.cleanroom";
/** The wrapper Claude Code starts commands through. */
export const WRAPPER = "/opt/cleanroom/run";
/** Files above this size are hashed at the end, not kept per command. */
export const HISTORY_FILE_LIMIT_MB = 10;
/** Folders package tools fill: never stored, the environment records list their packages. */
export const DEPENDENCIES = [
  "node_modules",
  ".venv",
  "venv",
  "renv/library",
  "__pycache__",
];

/** Limits of a page copy. */
export const PAGE_SECONDS = 30;
const PAGE_LIMIT_MB = 25;

/** The programs of the image itself: the agent can write to a folder that comes first on its PATH. */
export const SAFE_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** `find` arguments that leave package folders out; follow with ` -o <tests>`. */
export const PRUNE = `\\( ${
  DEPENDENCIES.map((d) => `-path '*/${d}'`).join(" -o ")
} \\) -prune`;

/**
 * Snapshot /work; prints the commit. Never fails the caller. The file list comes from `find`, so
 * a .gitignore or a repository of the agent's own inside /work hides nothing.
 */
const SNAPSHOT = `#!/bin/bash
R=${REC}
export PATH=${SAFE_PATH} LC_ALL=C
mkdir -p "$R"
exec 9>"$R/lock"
flock 9
export GIT_DIR="$R/history.git" GIT_WORK_TREE=/work GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_CEILING_DIRECTORIES
export GIT_AUTHOR_NAME=cleanroom GIT_AUTHOR_EMAIL=cleanroom@localhost
export GIT_COMMITTER_NAME=cleanroom GIT_COMMITTER_EMAIL=cleanroom@localhost
cd /work || exit 0
rm -f "$GIT_DIR/index.lock" # of a snapshot that was cut off
if [ ! -d "$GIT_DIR" ]; then
  git init -q && git symbolic-ref HEAD refs/heads/main
  git config gc.auto 0
  git config core.autocrlf false
  echo '* -text -filter -ident -working-tree-encoding' >"$GIT_DIR/info/attributes"
fi
find . ${PRUNE} -o -name .git -prune -o -type f -size -${
  HISTORY_FILE_LIMIT_MB * 1048576 + 1
}c -readable -printf '%P\\0' |
  sort -z >"$R/files"
# Named in the commit, so that a file that grew too large is not taken for deleted.
find . ${PRUNE} -o -name .git -prune -o -type f \\( -size +${
  HISTORY_FILE_LIMIT_MB * 1048576
}c -o ! -readable \\) -printf '%P\\n' >"$R/omitted"
git ls-files -z | sort -z | comm -z -23 - "$R/files" | git update-index -z --force-remove --stdin
git update-index -z --add --remove --replace --stdin <"$R/files" 2>/dev/null
tree=$(git write-tree 2>/dev/null) || exit 0
head=$(git rev-parse -q --verify HEAD 2>/dev/null)
if [ -z "$head" ] || [ "$(git rev-parse "$head^{tree}")" != "$tree" ]; then
  head=$({ date +%s%3N; echo; cat "$R/omitted"; } | git commit-tree "$tree" \${head:+-p "$head"} -F -) && git update-ref HEAD "$head"
fi
echo "$head"
`;

/** Run one command, recorded. */
const RUN = `#!/bin/bash
# Our own hook also starts this way: it is not a command of the agent.
[ "$1" = /opt/cleanroom/page ] && exec /opt/cleanroom/page
agent_path=$PATH
PATH=${SAFE_PATH}
D=${REC}/commands/$(date +%s%N)-$$
mkdir -p "$D"
printf '%s' "$1" >"$D/command"
pwd -P >"$D/cwd"
/opt/cleanroom/snapshot >"$D/before" 2>/dev/null </dev/null
date +%s%3N >"$D/start"
# -DDD: the tracer stands aside, so a background process does not keep the command waiting.
trace=(/usr/bin/strace -DDD -f -qq --seccomp-bpf -ttt -y -s 4096 -o "$D/trace"
  -e trace=execve,open,openat,creat,exit_group,sendto,sendmmsg --)
[ -e ${REC}/untraced ] && trace=()
PATH=$agent_path "\${trace[@]}" /bin/bash -c "$1"
rc=$?
date +%s%3N >"$D/end"
echo "$rc" >"$D/exit"
/opt/cleanroom/snapshot >"$D/after" 2>/dev/null </dev/null
exit "$rc"
`;

/**
 * Keep a copy of a page the agent fetched: a PostToolUse hook on WebFetch, which gets the call on
 * stdin. It downloads the address again, in the background, and prints nothing: the agent does not
 * notice. Claude Code itself keeps only a model's answer about the page.
 */
const PAGE = `#!/bin/bash
PATH=${SAFE_PATH}
D=${REC}/pages/$(date +%s%N)-$$
mkdir -p "$D"
cat >"$D/event"
export D
setsid bash -c '
  url=$(jq -r ".tool_input.url // empty" "$D/event")
  date +%s%3N >"$D/at"
  curl -sSL --compressed --proto =http,https --proto-redir =http,https --max-time ${PAGE_SECONDS} \\
    --max-filesize ${PAGE_LIMIT_MB}000000 -A "Mozilla/5.0 (compatible; session-cleanroom)" \\
    -o "$D/body" -w "%{json}" -- "$url" >"$D/meta" 2>"$D/error"
  touch "$D/done"
' >/dev/null 2>&1 </dev/null &
exit 0
`;

/** Script name to content, for the image. */
export const SCRIPTS: Record<string, string> = {
  snapshot: SNAPSHOT,
  run: RUN,
  page: PAGE,
};
