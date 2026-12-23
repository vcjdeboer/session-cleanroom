# @vcjdeboer/session-cleanroom

Run Claude Code on **your own Claude subscription**, in a **fresh Docker container**, with a **context you declare up front**, and keep **everything it leaves** in the swamp datastore.

`REQUIREMENTS.md` lists what you need, what the extension must do with the test for each point, and what it does not do yet.

## A context is one folder

```
context.yaml      Claude Code version, model, tools, image, limits
prompt.md         the prompt (a `prompt` argument replaces it)
system-prompt.md  the whole system prompt
files/            becomes /work, the agent's working folder
skills/<name>/    skills, each with a SKILL.md
```

Anything else in the folder is an error, so a file never goes unnoticed. Two complete ones are [on GitHub](https://github.com/vcjdeboer/session-cleanroom/tree/main/examples): `hello`, and `r-python-web`, which uses R, Python and the web.

| `context.yaml` | Default | Meaning |
|---|---|---|
| `claudeCode` | required | exact Claude Code version |
| `model`, `effort` | required, Claude Code's own | full model id; `low` to `max` |
| `tools` | none | built-in tools, e.g. `[Bash, Read, Write, Skill]` |
| `systemPrompt` | `file` | `claude-code` uses Claude Code's own prompt instead of `system-prompt.md` |
| `image`, `packages` | `debian:bookworm-slim`, none | Debian or Ubuntu base image and extra apt packages |
| `timeoutMinutes`, `maxTurns`, `maxBudgetUsd` | 30, none, none | limits; the budget is counted at list price |
| `cpus`, `memoryMb` | 2, 4096 | container size |
| `followUps` | `true` | keep the environment after a run, so that `ask` can go on |
| `keepPages` | `false` | also store a copy of each web page the agent fetches |
| `strict` | `true` | refuse to run when undeclared context is found |

## Use

```bash
swamp extension pull @vcjdeboer/session-cleanroom        # in your swamp repo
claude setup-token                                       # a one-year subscription token
swamp vault put default CLAUDE_CODE_OAUTH_TOKEN          # prompts for it
swamp behavior create @vcjdeboer/session-cleanroom hello \
  --global-arg contextDir=/path/to/context \
  --global-arg 'token=${{ vault.get("default", "CLAUDE_CODE_OAUTH_TOKEN") }}'

swamp behavior run hello preview                         # free: shows what would be sent
swamp behavior run hello run
swamp behavior run hello ask --input prompt="A follow-up question"
swamp behavior run hello run --input prompt="Another question"   # a new conversation
```

## Follow-up questions

`run` starts a conversation in a fresh container. `ask` goes on in **the same environment**: the agent still has the conversation, its files in `/work` and whatever it installed. It follows the latest run, and refuses when that one failed before it could be kept; go on from an earlier one with `--input run=<run id>`.

- **New data:** put new or changed files in the context folder's `files/` before you ask; they are added to `/work` first, over a file of the same name. A file you remove there stays in `/work`. Tell the agent about them in the question.
- **May change between turns:** the prompt, files, `model`, `effort` and the limits. Anything else that defines the environment (tools, skills, system prompt, packages, Claude Code version) is refused: start a new conversation for that.
- **Stored per turn:** only what is new. Every turn has its own run id; all share the tag `conversation`, and steps are numbered on. The history of a follow-up continues the one before: `git clone` the first, then `git pull <next file> main`.
- **Stays clean:** before each turn, whatever the agent left among Claude Code's settings, hooks, skills and instruction files is removed. A `CLAUDE.md` in `/work` is an ordinary file: Claude Code does not load it. Claude Code itself may tell the agent that a background command of the turn before has ended.
- **Tokens:** `usage` and `listPriceUsd` count the conversation so far; `step.tokens` has those of one turn.
- **Where it lives:** the environment between turns is a Docker image on your computer, `session-cleanroom-run:<run id>`, not in the datastore. Once it is removed, the records stay but that conversation cannot go on. Docker allows roughly 100 turns in a row. Free the space with `docker rmi $(docker images -q session-cleanroom-run)`, or set `followUps: false` for runs you never follow up.

```bash
swamp data query 'specName == "step" && tags.conversation == "<first run id>"' --sort createdAt --select '{"question": content.input, "answer": content.output}'
```

## What makes it clean

1. The folder is copied once, hashed and stored **before** anything runs.
2. A **preflight** starts the same Claude Code with a fake token against a stub on your machine. It stores the exact request the model would get and compares it with what you declared. Undeclared text, tools, skills, plugins, MCP servers or memory: the run is refused before any model call.
3. The run happens in a new container without any folder of your computer. No CLAUDE.md, memory, personal skills, plugins or settings exist there.
4. What Claude Code reports at the start of the real run is checked again.

Claude Code always adds a version line, one sentence ("You are a Claude agent, …") and a token counter. The model is not told its working folder or the date: say so in `system-prompt.md` when it matters. Tools that bring their own text, such as `Agent`, are refused unless `strict: false`; the additions are then recorded in `problems`.

## What is stored

Names contain the run id, and records are tagged `runId` and `contextHash`. Two kinds are shared between runs and named by their content: `bundle` and `environment`.

| Record | Content |
|---|---|
| `context`, `bundle` | the declared context: settings, prompts, file hashes; the files and skills themselves, stored once for all runs that use the same ones |
| `request` | the first model request, as captured by the preflight |
| `run` | outcome, answer, what was loaded, tokens per model, subscription limits, changed files |
| `transcript` | Claude Code's event stream, written while it runs |
| `session` | Claude Code's own session files |
| `workspace` | every file of `/work` the agent made or changed, as it was at the end |
| `step`, `subagent` | each turn: prompt, answer, commands, tool calls, web searches and fetches, files, inputs, environments |
| `execution` | each shell command as it really ran (below) |
| `environment` | each R or Python installation used, with every installed package |
| `page`, `pageContent` | only with `keepPages: true`: each page the agent fetched: address, status, SHA-256, and the content |
| `toolOutput` | the full text of results over 64,000 characters |
| `history` | the files up to 10 MB in `/work` before and after each shell command and at the end, as one git bundle: save it and `git clone` it; `commit…` fields name its commits |

Failed and timed-out runs are stored too. Files written outside `/work` are listed in `strayPaths`, not kept. Package folders (`node_modules`, `.venv`, `venv`, `renv/library`, `__pycache__`) are not stored: the `environment` records list the packages.

```bash
swamp data query 'specName == "run"' --select 'content.answer'
# the files one run made, unpacked into ./out (the same works for session and bundle)
mkdir out && swamp data query 'name == "workspace-<run id>"' --single --json --select content |
  python3 -c 'import sys,json,base64; sys.stdout.buffer.write(base64.b64decode(json.load(sys.stdin)))' |
  tar -xzf - -C out
```

## What is recorded while it runs

`step`, `subagent`, `environment` and `toolOutput` have the format of `@vcjdeboer/session-agent`: its transcript parser is copied unchanged (`scripts/sync-session-agent.sh`). A `WebSearch` keeps its query and links; a `WebFetch` keeps the address, HTTP status, size and the answer the agent read. With `keepPages: true`, a `page` record adds a copy of the page itself (`pageContent`), downloaded again right after the agent's fetch; when `bytes` differs from `agentBytes`, the site served something else the second time.

Claude Code starts every shell command through a small recorder in the image (`strace` and a git snapshot before and after). The command runs unchanged and the model is not told. The recorder runs as the same user as the agent: it shows what an agent did, but cannot stop one that sets out to forge its own record. An `execution` holds:

- the command's own exit code and times, and the tool call it belongs to;
- **every R and Python process**, also when started by `make`, a shell script, a `#!` line or another program: script and its SHA-256, arguments, its own exit code, packages it loaded with versions, and its `environment`;
- the files in `/work` it read and changed, with their SHA-256;
- the host names it looked up, so a download in R or Python is visible.

```bash
# commands with a Python run where something failed, also inside a command that succeeded
swamp data query 'specName == "execution" && tags.language.contains("python") && tags.failed == "true"' --select 'content.command'
```

What it does not see: versions of a file that the agent's own tools overwrote between two commands (the step's tool calls hold that text), the address or content of a download made by a command (only the host), connections to a bare IP address, symbolic links the agent makes, hosts looked up by programs with their own resolver (some Go programs), and changes in `node_modules`, `.venv`, `renv/library`, `__pycache__` and files over 10 MB (named in `unkept`; their final version is in `workspace`). Package versions are read after the run. Commands running at the same time share their file changes. `run.recording` says how many commands and pages were recorded, how many could not be linked to a tool call, and in `error` what is missing.

## Billing

Only a subscription token (`sk-ant-oat…`) is accepted. API keys are refused, and no Anthropic or Claude variable of your shell enters the container. A run uses your plan's 5-hour and weekly limits; `run.rateLimit` holds their state. `listPriceUsd` is what the tokens would cost on the API, not money spent.

## Limits

- **The network is open, on purpose.** Leave out `Bash`, `WebFetch` and `WebSearch` for a run that must not look anything up.
- **The agent can find the token.** It is not in its shell's environment, but a program in the container can read it from `/proc`. It is removed from everything stored, except where it was encoded or compressed first. When a file version held it, `history` is not kept, for that conversation from then on. If the agent wrote it to a file, it is also in the local image kept for follow-ups. Do not give this untrusted prompts or files.
- **It can reach your computer.** With Docker Desktop, the container can reach services on your computer through `host.docker.internal`, as every container can. Stop what should not be reached, such as an open notebook server.
- **Stopping swamp hard leaves the run going** until its time limit. End it with `docker rm -f $(docker ps -q --filter label=session-cleanroom)`; a normal cancel does this by itself.
- Outputs pass through memory: a run that makes several GB needs that much on your computer.
- Tested on macOS (Apple silicon) with Docker Desktop; not yet on Linux.
- `strace` must work in the container. Where it does not, the commands still run and are recorded without R and Python runs, files read and hosts, and `run.recording.error` says so.
- The preflight checks the first turn of a conversation. A follow-up is checked by what Claude Code reports at its start; the transcript and session files hold the rest.
- The model itself is not reproducible, and `image` is only fixed when given by digest.

## Programs it starts

On your computer: `docker` (build, run, exec, rm, image, info, diff) and `tar`, always with an argument list and never through a shell. The token goes to Docker through the environment or standard input, never on a command line. Everything else runs inside the container.

## Development

```bash
~/.swamp/deno/deno test -A extensions/models/
```

The Docker tests use a fake model: they cost nothing.

Apache License 2.0 (`LICENSE.md`, `NOTICE.md`).
