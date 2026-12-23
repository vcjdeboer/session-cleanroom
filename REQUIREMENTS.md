# Requirements

What you need to use `session-cleanroom`, what it must do, and what it does not do yet.

## To run it

| Needed | Why | When missing |
|---|---|---|
| macOS or Linux with Docker running | every run gets its own container | stops: "Docker is not running" |
| swamp, and a swamp repo with a vault | runs the behavior and holds the token and all records | nothing runs |
| a Claude subscription, and a token from `claude setup-token` in that vault | the only accepted credential | stops: "no token" or "not a Claude subscription token" |
| a context folder with `context.yaml`, `prompt.md`, `system-prompt.md` | everything the agent gets | stops and names what is missing |
| internet access | building the image, reaching Claude, the agent's own web use | the image build or the run fails |
| about 2 GB of disk per image | Debian, Claude Code, R and Python | the image build fails |

An API key is not needed, and is refused.

## What it must do

Each requirement is checked by the named tests. The tests use a fake model, so they cost nothing.

### Subscription and context

| Id | Requirement | Test |
|---|---|---|
| R1 | Runs only on a Claude subscription; an API key is refused before anything starts. | `token: only a subscription token is accepted` |
| R2 | The whole context is declared up front in one folder; an unknown file, setting or link is an error. | `context: refuses what is not declared properly` |
| R3 | The context is hashed, and any change to it changes the hash. | `context: loads, hashes, and the hash follows every declared part` |
| R4 | Undeclared context (memory, CLAUDE.md, plugins, skills, tools, MCP servers) is found by a free preflight, and stops the run before any model call. | `checks: a clean start and request pass; anything extra is reported`, `docker: undeclared context is refused before any model call` |
| R5 | The first request the model really gets is the one the preflight stored. | `docker: a whole run is clean, collected and scrubbed` |
| R6 | Each run has a new container with no folder of this computer in it, and the container is removed afterwards. | `docker: a whole run is clean, collected and scrubbed`, `docker: a timeout keeps the work and removes the container` |

### Recording

| Id | Requirement | Test |
|---|---|---|
| R7 | Every shell command is recorded with its output, times and exit code, and linked to the step that ran it. | `docker: records R and Python runs, files, web calls and subagents as they happened` |
| R8 | Every R and Python process is recorded, however it was started: script and its SHA-256, its own exit code, loaded packages and the full environment. | `docker: records R and Python runs, files, web calls and subagents as they happened`, `trace: interrupted calls, escapes, hosts and killed processes` |
| R9 | The files each command read and changed are recorded with their SHA-256, and files up to 10 MB are kept as they were before and after each command. A .gitignore or nested repository hides nothing. | `docker: records R and Python runs, files, web calls and subagents as they happened`, `docker: background processes, folders and git rules do not blur the record` |
| R10 | The web stays open. Every search and fetch is recorded, and the hosts that commands contacted. A copy of each fetched page is stored only when `keepPages` is on. | `docker: records R and Python runs, files, web calls and subagents as they happened`, `context: copies of web pages are off unless asked for` |
| R11 | Subagents are recorded like steps and linked to the step that started them. | `docker: records R and Python runs, files, web calls and subagents as they happened` |

### Storage and safety

| Id | Requirement | Test |
|---|---|---|
| R12 | Everything a run leaves goes to the datastore and never expires, also when it fails or times out. | `docker: a timeout keeps the work and removes the container`, `outcomes` |
| R13 | The token is in nothing that is stored, file names included. | `docker: a whole run is clean, collected and scrubbed`, `docker: a hostile agent cannot lose the run, leak the token or fool the collection` |
| R14 | A fault in the recording never costs the run; `run.recording` shows what is missing. | `docker: an agent that destroys the recording does not cost the run`, `docker: a hostile agent cannot lose the run, leak the token or fool the collection` |
| R15 | Files from the container cannot lead to files of this computer. | `unpack: links out of the container are dropped` |
| R16 | Bulky data is stored once: input files once for all runs that use them, and per run only what the agent made or changed; package folders are not stored. | `docker: records R and Python runs, files, web calls and subagents as they happened`, `docker: an agent that destroys the recording does not cost the run` |
| R17 | A cancelled run does not go on using the subscription. | `docker: a cancelled run spends nothing, and the last page is still copied` |
| R18 | A follow-up question goes on in the same environment, with the same declared context, and stores only what is new. | `docker: a follow-up goes on in the same environment and stores only what is new` |

By design, without a test of its own: steps, subagents, environments and long outputs have the format of `@vcjdeboer/session-agent`, because its parser is copied unchanged (`scripts/sync-session-agent.sh`).

## Not met yet

| Gap | Consequence |
|---|---|
| The environment of a conversation is kept in Docker on this computer, not in the datastore. | It cannot go on elsewhere, or after the image is removed; the records stay. |
| A page copy (`keepPages`) is a second download, right after the agent's own. | The site may have served something else; compare `bytes` with `agentBytes`. |
| An agent that sets out to forge its own record can: the recorder runs as the same user. | It is a record, not a proof against a malicious agent. |
| Downloads inside R, Python or `curl` show the host name, not the full address. | The script or command shows the address, if it is written there. |
| Package versions are read after the run. | A package updated halfway shows its last version. |
| The base image is only fixed when `image` has a digest, and apt packages follow Debian. | A rebuilt image can have newer versions; the environment record shows them. |
| The agent can find the token inside the container. | Do not give a run untrusted prompts or files. |
| A token that was encoded or compressed is not recognised when files are stored. | As above. |
| Input files up to 10 MB are also in each run's `history`. | Keep large inputs in files over 10 MB, or accept the copy. |
| The datastore is one copy on this computer unless you configure another. | Back it up. |
