# A session with the cell's name and no launch record

[← Documentation index](README.md)

NexusCrew stops a cell through the ids it wrote in the launch record when it
created the session — `$N` for the session, `%N` for its pane — and never
through the name. A name is an address that anyone can take again
(`lib/fleet/launch-target.js`). When the record is missing, nothing proves that
the session carrying the cell's name is one of NexusCrew's own launches:
`/down` and `/restart` refuse it with `409` and code `IDENTITY_UNVERIFIED`, and
take no action.

This page is about that refusal: what NexusCrew reports with it, and how to
stop such a session outside NexusCrew when — and only when — no record says it
belongs to NexusCrew.

## What NexusCrew answers

With no launch record and a live session that carries the tmux session name of
the cell:

- `POST /api/fleet/down` and `POST /api/fleet/restart` answer `409`, code
  `IDENTITY_UNVERIFIED`. The fields of the diagnosis are at the top level of the
  body, next to `error`, and the message ends with the way out.
- `GET /api/fleet/launch-state?cell=<id>` keeps `classification: "none"` and
  adds a `namesake` object with the same fields.
- `fleet-boot` lists the cell under `failed` with code `SESSION_DUPLICATE`. The
  entry carries the same `namesake` object, and its log line — the one that
  lists the missing proofs — ends with the way out.

| field | value | meaning |
|---|---|---|
| `classification` | `namesake-without-record` | `has-session` found a session with that name, and the record is missing |
| `sessionId` | `$N` or `null` | id of that session in its tmux server; `null` when it could not be read |
| `serverPid` | number or `null` | pid of the tmux server that answered; `null` when it could not be read |
| `quarantinedRecord` | `none` | `launch-targets/reconciled/` was read in full and no record names that id on that server |
| | `named` | a record in quarantine names that id on that server: same pid and same start time |
| | `unproven` | a record names that id on a server with the same pid, but the start time is missing on one side: it is not proven to be this server |
| | `unreadable` | the quarantine was read only in part, or not at all |
| | `not-read` | not read, because the id or the pid of the session is missing |
| `wayOut` | `stop-outside-nc` | `quarantinedRecord` is `none`: the procedure below applies |
| | `record-in-quarantine` | `quarantinedRecord` is `named` or `unproven`: see "When the procedure does not apply" |
| | `unknown` | `quarantinedRecord` is `unreadable` or `not-read`: the proofs were not read |

The diagnosis writes nothing, stops nothing and changes no record. It runs two
tmux clients in read-only mode — `has-session`, then
`display-message -p '#{pid}' ; list-sessions` on one connection, so that the id
and the pid come from the same server — and reads the quarantine directory under
the files root (`~/NexusFiles`, unless `NEXUSCREW_FILES_ROOT` says otherwise).

launch-state says less in three cases, and never says more than it read:

- no session has that name: there is no `namesake` in the answer;
- `has-session` gives no verdict (a timeout, an error): the answer is
  `namesake: { "classification": "namesake-undeclared" }` and nothing else is
  read;
- a launch of the same cell is in flight (`inFlight: true`): nothing is read,
  because the session with that name may be the one being started.

## Procedure: stop it outside NexusCrew

Use it only when `wayOut` is `stop-outside-nc`, that is when `quarantinedRecord`
is `none`. `$7` below stands for the `sessionId` of the diagnosis: replace it
with the id you read.

1. **Read the diagnosis.** `GET /api/fleet/launch-state?cell=<id>`, or the `409`
   of `/down`. Note `sessionId`.

2. **Check the id, before anything else.** Run this as the user that runs the
   NexusCrew daemon:

   ```sh
   tmux -S "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/default" list-sessions -F '#{session_id}:#{session_name}'
   ```

   NexusCrew's tmux clients talk to that socket: `$TMUX_TMPDIR/tmux-<uid>/default`
   when the daemon has `TMUX_TMPDIR` set to an absolute path, otherwise
   `/tmp/tmux-<uid>/default`, and never to the socket named by `$TMUX`
   (`lib/runtime/env.js`, `sharedTmuxSocketPath`). With `-S` the command reaches
   the same server from any shell, inside or outside tmux. Use the daemon's
   `TMUX_TMPDIR` if it has one.

   The row that ends with `:` and the tmux session name of the cell must show
   the same `$N` as `sessionId`. If it shows another id, the session the
   diagnosis saw is already gone: stop here and read the diagnosis again. If
   there is no such row, the command did not reach the daemon's server: stop
   here.

3. **Stop it by that id, never by name.**

   ```sh
   tmux -S "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/default" kill-session -t '$7'
   ```

   Keep the single quotes around the id: without them the shell replaces `$7`
   with an empty string. Other sessions are not touched, and the id is not used
   again in that server: a session created later with the same name gets
   another id.

4. **Read it again.** launch-state has no `namesake` now, and `/down` answers
   `ok: true` with `outcome: "alreadyAbsent"` — also when that was the last
   session of a server that NexusCrew did not start, which exits with it.

### The lease

The diagnosis does not read the lease of the cell and does not release it. A
control lease stays in grace for 60 seconds after its connection closes
(`lib/fleet/cell-lease.js`, `GRACE_MS`), and a lease that is `live` or `grace`
blocks the paths that reconcile a launch (`LEASE_BLOCKS`,
`lib/fleet/launch-reconcile.js`); `up` also refuses a launch when the lease
cannot be armed in the manager (`lib/fleet/runtime.js`). If that session held
the lease of the cell — it happens with a session started by an older
NexusCrew — wait a minute after it is gone, and read the lease of the cell in
`GET /api/fleet/status` before `/up`: it has to be `none` or `expired`.

## When the procedure does not apply

`quarantinedRecord` is `named` or `unproven`, `wayOut` is
`record-in-quarantine`: a record in quarantine names this session. The commit of
a reconciliation moves the record of a launch into the quarantine
(`lib/fleet/launch-target.js`), so the session is one of this NexusCrew's own
launches, not a stranger's. This version has no route to take that record back:
`/down` still refuses it, and whether to stop it by hand is a decision for the
operator, not a routine step.

`wayOut` is `unknown`: the proofs were not read in full. Read the diagnosis
again before deciding anything.

## Why NexusCrew does not do it itself

Stopping a session by name means stopping whoever holds that name now, which
may be a session that NexusCrew never created. The launch record is the proof
of ownership: the ids it holds are never used again in the same server, a name
is. Without the record NexusCrew has no proof, so it refuses and says what it
read. The procedure above stops the session through its id, after checking that
the id is still the one of the diagnosis.

## Measured by

`tests/fleet-namesake-diagnosis.test.js` (the refusals, launch-state, the
quarantine), `tests/fleet-namesake-procedure.test.js` (this procedure's
commands on a real tmux server) and `tests/fleet-boot-namesake.test.js` (the
boot entry).
