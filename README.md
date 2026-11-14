# Cosmic Agent — EREN 6A

EREN 6A covers four workstreams: duplicate-session/event protection, the EREN terminal shell mode, action details (ToolCallView), and the canonical ToolIcon map.

## EREN terminal shell mode

`EREN_TERMINAL_MODE` controls what the terminal can do:

- `checks` (default, today's behaviour): only `run_check` is available. `run_check` runs package.json verification scripts (for example `npm test`) and is the preferred, bounded way to verify a project.
- `shell`: full `run_command` plus long-lived process management (`start_process`, `read_process_logs`, `stop_process`).

### Shell mode capabilities

When `EREN_TERMINAL_MODE=shell`:

- `run_command(command, cwd)` runs a non-interactive command inside the project with a scrubbed environment (`PATH`, `HOME` set to a temp dir, `LANG`, `CI=1`, `NODE_ENV` only; API keys, `DATABASE_URL` and session secrets are stripped). Default timeout is 120 s (configurable). On timeout or `Stop` the whole process tree is killed. It returns exit code, duration, and head+tail of output capped at about 20 KB with a `truncated` flag.
- `start_process(name, command)` starts a long-lived process (max one per project). The server picks a free port and passes it as `PORT`. Processes are stopped on `Stop`, session end, or 15 minutes idle.
- Every command is audited.
- A visible banner **"Terminal: shell (trusted instance)"** is shown in the Eren panel while shell mode is on.

### Shell mode limitations (read before enabling)

**Shell mode is not a sandbox.** The deny list (`sudo`, `rm -rf /`, `curl | sh`, `wget | sh`) is only a speed bump — it does not prevent a determined or careless command from reading or writing files, exfiltrating data, or modifying the host. Environment scrubbing removes secrets from the child process, but a command can still read anything the server process can read.

Because `run_check` also runs `package.json` scripts, a malicious or compromised dependency can execute arbitrary code through `run_check` too.

**Only use shell mode on a single-user instance.** Real multi-user hosting needs a per-run container (out of scope for this change).

### System prompt

The Eren system prompt tells the model how to use the terminal: install dependencies, run tests, run the build, start a dev server, and read logs. It explicitly forbids using the terminal to read other projects or secrets.

## Duplicates

The client sends a `clientRequestId` with every `POST /api/eren/sessions`; the server returns the existing session for the same id instead of starting a duplicate run. Events carry a monotonic `seq` and the UI dedupes by `(sessionId, seq)`. SSE reconnects replay with `Last-Event-ID`, so a double click, StrictMode double mount, or reconnect yields exactly one bubble, one session, and no repeated events.

## Action Details

Each tool call is rendered by `ToolCallView` with `kind`, `verb`, `target`, `summary`, `status`, `duration`, and `detail`. Collapsed batches show icons plus "N actions" (and a one-line peek of the latest action while running). Expanded rows show one human line per call, per-kind expansion (read range/first lines, search matches, edit diff via DiffView, create first lines, rename/delete both paths, command with copy/exit code/duration/stdout-stderr, preview device/errors, error message), clickable file paths that open the read-only file viewer, and a "Raw" toggle for debug JSON. Identical consecutive calls are grouped (x N).

## Icons

One `ToolIcon` map using `lucide-react` (already installed): 16 px, `strokeWidth` 1.5, `currentColor`. Mapping: read=BookOpen, list=FolderOpen, search=Search, edit=FilePen, create=FilePlus, delete=Trash2, rename=PencilLine, command=SquareTerminal, process=Activity, plan=ListChecks, thinking=Brain, preview=Eye, screenshot=Camera, test=FlaskConical, undo=Undo2, checkpoint=History, error=CircleAlert, done=CircleCheck, stop=Square, resume=Play, time=Timer.

Chat, Normal Agent, Ruflo, and Antigravity are not touched by this change.