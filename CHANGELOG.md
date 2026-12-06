# Changelog

All notable changes to NexusCrew are tracked here.

## 0.9.87 — 2026-12-04

- **A live cell launched by this version is attested again after a daemon restart, once its supervisor reconnects, under the conditions below.** The stop control used to be armed only at launch and to live in memory, so after a restart every cell read `unqualified` once its lease was live again, until it was relaunched: no cooperative stop, and a boot-time `up` could report a running cell as a duplicate. The per-cell state now carries the control binding of the launch — launch id, token hash and epoch, authenticated with the per-installation key; the token never reaches the disk — and the launch proof is registered before the lease endpoints open. On the reconnection that passes today's gates (HMAC proof, grace bound) the control is re-armed only when all of this holds: the binding authenticates; the launch record on disk is qualified, is not marked uncertain, names this cell and that launch in its attested phase and carries the full identity of this node (platform, boot id, process namespace and owner), all present and equal; the supervisor is alive with the recorded birth (a zombie is not, on Linux and Android too); and the original grace and the proof are still valid after that proof. The epoch of the re-armed control restarts from the persisted value — which can be 0 right after the launch is armed — and the persisted epoch never goes back. Without all of that the control does not re-arm: an old state file without a binding, an altered file, a reconnection past the bound, a record without node identity (the node could not be read at launch), a record in the old format, or a different, dead or unreadable supervisor. A cell whose lease is live again then reads `unqualified`, the state of a live lease without the control proofs; a refused reconnect leaves the public state to follow the lease and the session (`none`, `expired`, `inactive`, `unverifiable`, or `reconnecting` while the lease is in its grace). So the known issue of 0.9.86 closes only for cells launched from this version on: a cell launched by an earlier version has no binding on disk and still needs a relaunch at a clean point after the upgrade. An uncertain stop and a revoked control do not re-arm either, as long as at least one of two durable writes reaches the disk: the launch record marked uncertain, or the binding removed. When one of the two writes cannot be made, the other is attempted: a stop whose uncertain marking cannot be written attempts to revoke the control binding; a revocation whose binding removal cannot be written attempts to have the record of that launch marked uncertain, and the removal stays pending, retried on every revocation and reconnection. If both writes fail, the protection lives only in the running process, until the daemon restarts. In the stop the two outcomes are told apart and the daemon logs a line when neither barrier succeeds; in a direct revocation the lease manager answers `false` and logs the failed persistence, and logs the record as uncertain only when that marking succeeded. Two further consequences of the same code: if the epoch of a re-armed control cannot be persisted at the bind, the control of that connection stays disarmed and the cell reads `unqualified` for as long as its lease stays live in that life of the daemon, until it is relaunched — a later restart can re-arm it from a binding that is still valid when every proof succeeds; and the tmux control channel of a launch is re-attached after a restart only to a live supervisor. The coordinator, the group stop, the session names and the definitions are untouched. The restart of a real daemon is not exercised by the tests: the canary is to cover it.
### Known limitations

- if both durable writes fail — the launch record marked uncertain and the control binding removed, after an uncertain stop or a revocation — the protection lives only in the running process, until the daemon restarts; the failure is logged: one line in the stop when neither barrier succeeds, and in a direct revocation the failed persistence, with the record logged as uncertain only when that marking succeeded
- a cell launched by an earlier version, or whose launch record carries no node identity (the node could not be read at launch), does not get its control re-armed after a daemon restart until it is relaunched: it reads `unqualified` once its lease is live again, with the control proofs missing

## 0.9.86 — 2026-12-03

- on macOS the process group of a cell is read with `ps`, on Darwin only (there is no `/proc` there), so a stop that really happened is no longer left unknown just because `/proc` is missing; a complete and readable `ps` table alone does not make the stop conclusive (the exit proof and the other attestation requirements still apply), and a live member that the table does not show is not taken as gone: only an identity read that says it is absent clears it
- a stop whose cell exits shortly after the deadline now waits for the exit proof in a window of up to 3 seconds past that deadline, instead of leaving the stop undecided: the `down` extends its deadline that far once the stop reached ready or commit with a conclusive, empty census of the known members, when the caller provides both the exit-proof and the deadline-extension callbacks — the rollback that follows a failed readiness check provides only the first and gets no window. The extended deadline bounds the exit proof and the checks that follow the exit. The final tmux teardown command of the `down` has its own timeout (5000 ms by default) and can finish later. A supervisor that never exits, in that qualified case without an exit proof, ends as `STOP_UNKNOWN`
- the other fixes since 0.9.85 cover the Termux/Android runtime chain, VL node stop and pairing, model profiles, and same-name cell diagnostics
- on Termux a VL cell whose Node runs from the app prefix is no longer refused on the chain of the runtime: on Android, and only there, the ancestors above the app root owned by the system user (uid 1000, never writable by others, group-writable only for gid 1000) are admitted, both for the runtime chain and for the cell root chain. From the app root down, and on every other platform, nothing changes
- `nexuscrew vl-pin` no longer invites a provisioning on macOS: VL cells driven through the fleet are not supported there in this version and the command says so, in `show` and in the refused `provision`
- Z.AI on Claude Code now defaults to `glm-5.4[1m]` for the `claude.zai` profile and its two legacy profiles: the default and the selectable models are declared once, `glm-5.3[1m]`, `glm-5.2[1m]` and `glm-5.3-flash` stay selectable, and an explicit model is never rewritten. The reason is on the provider's side: its Anthropic endpoint refuses a tool result whose content is only tool references (400, code 1210) on `glm-5.3`, `glm-5.2`, `glm-5.1` and `glm-5`, and accepts it on `glm-5.4`. The Responses profiles (`codex-vl.zai-a`, `codex-vl.zai-p`) keep their default and their list, and the context window handed to the client on the `zai` provider is unchanged: it is not a measurement of the new model
- Z.AI on Claude Code now starts with `ENABLE_TOOL_SEARCH=false` on `glm-5.3`, `glm-5.2`, `glm-5.1` and `glm-5`, with or without the `[1m]` suffix. On those models only, the provider's Anthropic endpoint refuses a tool result whose content is only tool references, which is the form the CLI sends after a tool search. `glm-5.4` and `glm-5.3-flash` are left alone, and so is every other provider. The cost is about 25,000 more tokens of tool definitions in each session on those models, in cache after the first turn (measured with five MCP servers). An engine that declares `ENABLE_TOOL_SEARCH` in `envPassthrough` keeps its own value. The setting is to be removed when the endpoint accepts that form again on those models
- the root of the MCP client cache is resolved per platform, and the `Server stderr:` records of a server's startup are told apart from its readiness records
- the web panel has a prompt composer for VL sessions, which tracks the delivery of a prompt and correlates its ACK; a provisional state caused by a foreign id is resolved when the correct ACK arrives, or becomes permanently unknown when the observation timeout expires
- a poll of a VL node bounds the ACK results it accepts, drops an ACK that matches no request and logs a failed poll by reason, never by the error text; when a v1 poll fails after the store has answered, the poll log classifies the phase as internal while the HTTP response says `poll-failed`, and the v3 poll has its own path
- an endpoint probe that receives 401 or 403 keeps its auth-ready verdict for ten minutes
- an edit request to `edit-cell`, `edit-engine` or `edit-model` with nothing to apply, empty or malformed, is refused with HTTP 400, and those requests are read through one shared validator; an `edit-engine` with an empty patch is legitimate when it carries real changes in `envChanges`
- the budget for the claim of the VL root starts after the pin is prepared, and running out of it is refused with an explicit reason
- the v3 routes of the VL nodes are mounted next to the v1 ones: a node enrolled as v3 polls, takes the owner commands and can be unpaired; the pair of v1 states its protocol, answers 503 when the v3 store cannot be read and refuses with 409 an id already present in v3; a node already paired on v1 keeps its protocol, while the ACKs of its polls get the new treatment above
- Known issue: restarting the daemon drops the stop-control attestation of running cells until they are relaunched; relaunch each running cell at a clean point after an upgrade.

## 0.9.85 — 2026-11-22

- on macOS a reused pid no longer makes a stale runtime record look alive: pidfiles carry additive process-birth and node-boot identity, locks and launch records prove their owner by birth, boot and platform contract before any decision, and Darwin identity comes from a strict `ps`/`sysctl` reading with its own platform contract — the managed stop, status and updater paths refuse or close a record only on positive evidence, so a restart after a reboot or a recycled pid keeps working instead of refusing forever
- stop, status, start, boot and service/init operations now isolate the managed runtime by HOME: when the caller's HOME differs from the account home, or its identity cannot be verified, the CLI never queries or mutates `systemctl --user`, `launchctl` or `loginctl`, operates only on the portable runtime under that HOME, and says why; installation, activation, boot on/off, launchd reinstall, tmux survival and the updater boot heal follow the same fail-closed rule, while a normal account HOME keeps its exact previous behavior on Linux, macOS and Termux
- known issue, one-time upgrade step on macOS: a launch writer lock left by 0.9.84 carries no process-birth or boot identity, so if the Mac rebooted before the upgrade and its old pid was reused, 0.9.85 still treats that lock as held and `fleet-boot` refuses with `STOP_UNKNOWN` (another writer). Stop NexusCrew, move `launch-targets/.writer-lock.json` and the stale `launch-targets/*.json` records out of the NexusCrew data directory (by default `~/.nexuscrew`), then start again; locks and records written by 0.9.85 recover automatically after later reboots

## 0.9.84 — 2026-11-19

- on Termux the service guard admits the Android app's own private group on the app-root ancestor chain and re-checks the identity of every ancestor both before and after the lock is taken
- MCP readiness now matches the normalized client log directory for server names containing characters outside ASCII letters, digits and hyphens, so servers with underscores, dots, spaces or parentheses no longer stall as pending until the readiness budget expires
- a failed service startup publishes its bounded failure cause in the shutdown line instead of exiting silently, and the failure cause rides the incomplete journal line with its residues
- /api/version is a JSON route behind the API token answering exactly the name and version keys: the app shell is no longer returned to machine reads
- a recorded server is qualified by pid and start time, never by the pid alone: a second up that no blocker proves a duplicate is refused as an unknown stop rather than a duplicate session, and a crashed attested record without a birth time rejects the same way
- a materialized launch record without a server identity never closes on a foreign listener and proves the original session by id first
- a launch whose server identity cannot be proven waits for an explicit operator confirmation — a read-only preview, then a compare-and-swap archive offered as a local secondary action; an ambiguous confirmation outcome is never a repeatable send, and the preview outcome is shown even when the node keeps the attested path off
- the identity-uncertain attestation practice sits behind a dedicated node gate, on by default: it binds to the record and its preview, blocks every pending commit journal, binds the preview time-to-live to the monotonic clock, and an unverifiable commit journal reads pending, never absent
- a process group held by an unreaped child closes after two complete censuses of the known members instead of waiting a fixed extra delay
- an EOF on the control channel after a teardown proves the server incarnation, frees the control lease of the launch the lost response proved exited, and the incarnation re-read follows only the event that closes the operation
- after a supervisor reconnect, frames arriving in the same chunk as the new lease are no longer lost, so the first read of prompt delivery status after a daemon restart no longer falls back to unknown for that reason
- power actions in the fleet panel show their real outcome with an honest notice when a stop does not close
- shared fleet state reads isolate consumer errors: one throwing consumer does not stop delivery to the others
- the ask fan-out to peers dispatches concurrently under named per-target budgets with a total cap that covers target discovery too, closes the fan-out phase before shaping the answer, and a discovery timeout is reported instead of dropped
- one restart POST per click: the panel latches the in-flight action per route and cell and releases it when the action settles or errors
- the fleet suites expect the current refusal causes (a proven-dead record, an unknown stop on a second up), the recovery fakes answer the concatenated pane probe, a plain up expects the generic started notice, and the control-channel EOF is awaited observably before a down

## 0.9.83 — 2026-11-17

- each process keeps its qualified node runtime in its own instance directory and publishes the per-home pins under its own namespace: sibling processes of the same user and tmpdir, even sharing one home, no longer share a snapshot inode, so concurrent claims cannot refuse each other's stable read anymore
- a new qwen client joins the defaults with a single native profile, 0.x-only: authentication stays with the Qwen Code CLI login, every launch pins an explicit approval mode (default/yolo), the cell identity rides --append-system-prompt and the first turn --prompt-interactive, MCP stays in the user/project Qwen configuration (no generated --mcp-config), the binary is qualified by isolated --version/--help probes (stable 0.x releases from 0.27.2 only: every 1.x, preview or stable, is refused with a family reason) and existing installs get qwen.native through an idempotent platform-aware backfill; the experimental 1.0 selector fields qwenBinary/qwenConfigDir are retired and refused by the backend in any shape — a definition that still carries them is rejected with a reason naming the field and is never migrated automatically
- tests can no longer write launch records into the real NexusFiles store
- VL cells whose selected profile differs from the cell model start again: the readiness probe uses the launch profile
- the initial prompt is delivered again with Claude Code versions that show a dimmed suggestion in the empty composer; prompt delivery records keep the outcome of every generation and say why a delivery expired
- the auto-compact window passed to Claude Code is capped at its accepted maximum (1,000,000)
- an up after a reboot closes an uncertain launch record that is proven dead instead of refusing it, and still refuses with the proofs when it is not
- a launch record left by a previous boot no longer looks like a replaced tmux server: the current socket is probed directly and the record closes when nothing serves it
- stopping a tunnel supervisor that does not exit on SIGTERM escalates to SIGKILL on the same pid and reports a stop only after the exit is proven
- stopping a shell cell with an attested control channel works: the supervisor stops its own interactive child even when it left the process group
- on Termux a vl cell can start again: an operator registers a local pin of the toolchain for flock with an explicit command (node is qualified at runtime by the interpreter that runs it, never a pinned hash, and the critical-section helper stays release-pinned), and the local pin is never created, replaced or downgraded on its own
- a vl root claim refused because of the pinned toolchain says which pin, on which platform and for which component, instead of a generic lock failure
- a quarantine directory that is not private says why — expected and found mode, owner, link or special bits — and extra group/other bits are repaired through the directory's own descriptor, never by path
- a vl launch whose readiness fails rolls back its own launch inside one deadline: the supervisor is stopped on the attested control channel, its exit is proven before the host leg, and a missing identity leaves a declared incomplete rollback instead of promising no orphans
- an uncertain launch record whose session is proven live on the reattached channel refuses the new up immediately, keeping the record and the channel
- the bearer of the fleet token can close the practice of one unprovable legacy launch record at a time: reconcile gains a read-only preview and a compare-and-swap confirmation (record hash, boot id, owner instance) that re-verify everything at confirmation time, quarantine the record and leave a durable intent trace — who as a channel, when, which record, under which node and boot — with no token or token derivative anywhere, no host command ever run, and the node flag `reconcileLegacyAttest` off by default
- on filesystems that deny hard links (some Android mounts) the pinned toolchain objects, the local pin, the node snapshot and the operator act trace are published by exclusive creation verified through the same descriptor instead of failing with a generic version error; the fallback is entered only for the link errors EACCES, EPERM, ENOSYS, ENOTSUP and EXDEV, never overwrites or truncates an existing name, and keeps the result as a residue to diagnose when any later step fails; a staging failure is reported as a staging failure, not as an unrecognised flock version
- on Termux the service takes a kernel liveness lock before judging or reserving its pid file and keeps it for its whole life: a record left by a crash or a reboot is recognised stale through the lock even when the pid was reused and the process table is unreadable, a record that cannot be attested is refused by name and left untouched, and the service entry never needs the pid file to be removed by hand
- a pid file whose pid probe is denied with EPERM or fails for an unknown reason is no longer deleted: without an attested death the record is neither signalled nor removed, and the refusal says so instead of silently dropping an unowned record
- the service lifecycle commands, doctor and the auto-update restart path judge the pid file by positive evidence only: a record that cannot be attested reads unverifiable instead of stopped or inactive, and the updater aborts the restart rather than removing the record to make room
- the Termux service guard attests the Android app root from the installed runtime path rather than from the environment, admits only the platform owners above it — including the /data/data alias — and re-checks the identity of every ancestor both before and after the lock is taken
- vl claim records and the launch writer lock publish through the same link-less fallback used by the pinned objects: a partial final name is occupied or uncertain and is never reaped by a contender, and a writer removes only the object it can prove it just created, leaving every other residue in place
- the operations guide documents the manual operator procedure for quarantining a partial claim or writer-lock residue: no command removes these objects by design, every producer must be excluded first, and the evidence is kept before anything is moved
- stopping a vl cell reports a clean stop only after the exit of the host process is proven in the kernel: after an attested shutdown acknowledgement, the registered pid must be absent from the same boot domain observed by the same node, and a proof that lands on the deadline does not promote the stop
- the expected stop keeps its historical operative path: the recovery adapter that routed the stop through the recovery module was withdrawn with explicit reverts, and no launch path reaches that module in this version; the host recovery module ships in the package and is not reached by the runtime in this version
- on Linux, when a package update changes the system `flock` so that it no longer matches the release catalog, the reservation is refused with the pin, platform and component named, and an operator can restore it by registering the local pin explicitly (`nexuscrew vl-pin provision --again`): the pin is never created or refreshed by any launch path, and the interface says so in Italian, English and Spanish
- this correction covers Linux and Android: on macOS the local pin is not defined in this version (the authorized platform set is android-arm64, linux-x64, linux-arm64; darwin stays out); on macOS this correction is deferred to a later version
- new operator-facing messages of the server and the command line are in English
- stopping a cell retries the after-exit group probe inside the stop's own remaining budget before answering stop-unknown: an unreaped zombie keeps the process group alive and a single probe never sees the final disappearance, so the refusal fired even though the supervisor was proven gone — the probe now repeats at a short interval with a bounded number of attempts inside the residual deadline and only the kernel's final absence closes, while the attempt count and the elapsed time ride along as additive fields
- a stop-unknown refusal says why the after-exit probe could not decide: the bounded probe reason travels beside the counts, so an unknown outcome now distinguishes a deadline expiry from an unreadable or unstable process-group identity instead of saying only that the counts were unknown
- the last user-facing messages that were still Italian are now English, matching the rest of the surface: the fleet routes, the token rotate and update notices, the boot notification title, the notify failure line and the local toolchain pin interface
- the event-feed client logs the reason of every resync with one bounded line per event, carrying a cause from a closed set — HTTP reset, oversized frame, unparsable frame, foreign owner, epoch change, sequence gap — and any unmapped value collapses to a generic reason, so nothing outside the set ever reaches the log
- the boot process test stops every cell it started and waits a bounded window for the sandbox process list to drain before declaring an orphan, instead of one instantaneous inventory that could catch a supervisor still walking through its asynchronous exit
- the release gate refuses when a qualified artifact changes after the snapshot: the qualified binaries and the interpreter are measured once more after the correlation records are written, so a change landing in that last window stops the gate with the artifact's fingerprint in the message

## 0.9.82 — 2026-11-08

- **The boot companion is a client of the daemon, and an operative launch without real supervision refuses before any effect.** The one-shot boot no longer builds a local fleet of its own — no provider selection, no runtime, no lease manager inside the boot process: the daemon of the same installation stays the single owner of launches, and the lease of a booted cell renews through the daemon after the CLI exits. Discovery reads port, token and expected identity from the installation's own files; a bounded readiness budget requires the config answer, the fleet status and a live supervision — lease and control — and a missing daemon, a rejected token, a wrong identity or an absent supervision are terminal exits with a closed reason and zero POSTs, with a daemon that does not expose supervision yet treated fail-closed as absent. Every up outcome is decided on structured fields only: a duplicate-session skip counts solely with the current proof for that cell — a live classification, an attested record and a live lease — a lost response, an unreadable 2xx body included, is followed by a bounded launch-state consultation and never by a second POST, and what cannot be attested is declared unconfirmed. In the daemon, the operative mode now refuses before the ticket and any spawn when there is no lease manager or the cell lease or the stop control cannot be armed (the closed codes `LEASE_MANAGER_MISSING`, `LEASE_ARM_FAILED`, `CONTROL_ARM_FAILED`), and the fleet status carries a node supervision readiness derived from the live manager state — `ready | starting | absent` — never from a config boolean.
- **A launch that provably never happened leaves no record behind.** A live lease on the root — another launch of the same cell, or a foreign owner — is a known refusal declared in the read-only preflight, with zero writes before it. A reservation that is refused dry, or collides with a lease that appeared between admission and reservation, is certainly not materialized: the launch never held the claim and could not have created anything, so the prepared record of that attempt is removed right there and only a removal that fails keeps the record and the in-process guard. A record still in phase `prepared` is provably prior to any possible host or client creation — its transition is committed and synced before the new-session — so the reconciliation of a never-materialized record closes on that phase proof and the attempt's own preparatory effects, without demanding a host context the previous launch owns and without a lease that certainly belongs to another launch blocking the close.
- **Per-cell control supervision state is honest, in the API, the CLI and the PWA.** The runtime derives an `ncControl` verdict per cell — `attested`, `none`, `reconnecting`, `expired`, `unqualified`, `unverifiable`, `inactive` — from a single lease read. `attested` requires the control id to match the current launch of that very session, across daemon restarts; an older server without the field stays `unverifiable` rather than a rebuilt `none`, a lease answer without an explicit state is a silent source and not a read that says none, readiness is a required source rather than an assumption, and an absent session becomes `inactive` only when the tmux listing was conclusive — a refused listing proves nothing. The CLI reads the fleet status when the local server answers and shows the localized label; in the PWA the cell card keeps only the NC label that asks for an operator action — the `expired` verdict, rendered in its own element beside the row state, never concatenated into it — while the full label of every other verdict lives in the power sheet, and stale or preserved fleet data degrades the shown verdict to `unverifiable`, never to `none`, never lending a current attestation. A read-only view whose armed control id matched the registry record used to read `unqualified` because a whole record met an id string in a strict comparison: the binding is compared by launch id, and that verdict is `attested` again.
- **The VL cell gets a read-only conversation view, honest down to the dot.** Contiguous text and thinking fragments join into one row instead of one row per fragment, and the conversation restarts when the session changes — profile, attachment or generation — instead of appending to another session's cursor. Health follows what the device declares: a bare running self-report is not a healthy host, an unknown vocabulary is no statement at all, no health means no indicator rather than a synthetic alert — also for the group dot — and a reading that is out of date, without a usable last-seen, or in the future is never green, with the detail saying it does not prove the present; a node that never sent a heartbeat reads «never connected», not «offline». The open conversation follows the live list, not the click: the selection is owner-qualified, the peer is resolved from the live list on every render, and a peer that is no longer current closes the view instead of showing a stale one; where the last-seen is usable, a stale peer is shown and declared as the last known value, its polling suspended until it is current again. On mobile, where the group list does not exist, one light read of the owner's VL nodes runs every four seconds while the view is open. Answers are guarded: a reply that is no longer current is not published, an outcome belongs to the key that produced it, a nodes answer counts only for the owner it declares, freshness suspends the read without erasing what was already read, and the VL freshness rule applies to VL nodes only — a fleet peer without VL heartbeat fields is no longer degraded by it.
- **An up no longer refuses a cell whose old launch is provably over.** A leftover launch record with no owned control channel — a daemon restart, a dead channel — made the up preflight refuse with a duplicate-session error without even evaluating the death proofs, so a cell whose previous launch was provably finished could not start again until an operator closed the record by hand. Before refusing, the preflight now runs the shared reconciliation path under the up lock, with the launch id of the record just read and no client input: only when every proof closes does the launch continue, and when they do not the refusal stays a duplicate-session one, now carrying the classification and the blockers the down already reports. The uncertain-record branch is untouched.
- **A proven live launch is re-adopted after a service restart.** The control connection lived only in memory, so a daemon restart lost it and a down or an up could only refuse, even when the launch record carried the full identity of a live server and supervisor. A read-only format query on the owned socket now backs a proven re-adoption: same socket, and an exact pid/session/pane match answered on the very connection being adopted, re-checked after. The identity guarantees follow what the record version carries: an attested v2 record additionally proves the same node identity — boot id, pid namespace, owner where the record declares them — and the same live births for server and supervisor, while a complete v1 record, which never stored the server birth or the v2 node fields, proves the supervisor's live birth and leaves the server to the pid answered on that same connection. One discrepancy closes the fresh connection and keeps today's refusal. The re-adoption runs in the down just before the no-channel refusal and in the up preflight before the stale-record reconciliation.
- **The Claude Code composer is qualified by a real captured contract, and the initial prompt delivery resumes for that client.** Parser and delivery follow a real cold-start capture: reset-only SGR sequences (39, 49, 22, 23, 24, 27, 0 and their combinations) normalize to default attributes, and the rendering separator after the prompt glyph is one space or one non-breaking space, stripped once. A named composer contract ships for the claude client — an empty placeholder set, text typed at default attributes — and with it a bare glyph line whose region closes on a blank line or the box border resolves «empty», typed content in any declared attributes stays «occupied», and unknown attributes stay «unknown». The supervisor passes the contract to the bootstrap delivery for that client only; a client without a qualified composer keeps skipping conservatively, as before.
- **The delivery deadline now covers the MCP budget, and a failed fresh check is retried safely inside the window.** The phase window of the bootstrap delivery is composed from the same durations that shape the pending outcome record — the readiness wait plus the MCP budget, the same values composed once at admission — so the delivery's operational coverage and the record's declared window are built from shared inputs. The two deadlines are not the same instant, and this entry does not claim they are: the record's `deadlineTs` is a civil observability indication stamped at admission, including the readiness delay before delivery, while the delivery's operational deadline runs on the monotonic clock from the moment delivery begins — a delayed schedule or a different start shifts the two apart while the covered durations stay the same. A fresh pre-paste check that fails without the window being over (a busy or unknown composer, an unresolvable pane) no longer closes the delivery at the first negative outcome: the loop sleeps one poll, bounded to the remaining window, and re-runs the whole classification — capture, readiness, identity, composer — until the window closes. The check has zero effects, so the at-most-once delivery is unchanged: the paste still happens at most once and only after a fully successful check, the MCP gate does not restart with the retries, and when the window closes between rounds the bounded skip keeps the last negative kind observed.
- **The cell row reads presence and turn, the card asks only for what needs an answer, and the power sheet carries current evidence.** The main row now reads «on - working», «on - waiting», «on - permission required», or «off» followed by the terminal reason; a finished turn is never named «stopped» anymore, and without a qualified turn the row shows the presence word alone instead of guessing from the pane title. The card keeps only what asks for an operator response — the action prompt badge and the expired control label — while every other delivery outcome and the full supervision line move to the power sheet, which gains an «Initial prompt» section with the record's local time and a readable reason. The sheet receives the reading authority from its callers exactly like the card, so a stale remote group or a failed local fleet read presents the delivery as last-known and never claims a current attestation; while the sheet is open, its execution evidence — presence, session, launch id, prompt delivery, control — follows the current reading, and a cell that a successful current inventory no longer contains stops attesting its launch: the opening snapshot stays for the interface but is degraded to last-known instead of being shown as current. All the new copy ships in the interface's languages. `frontend/dist` is rebuilt from this same tree in the release commit.
- **The launch writer lock works on filesystems without hard links (Android/Termux).** Where `link(2)` is denied — the app folders of Android answer `EPERM` or `EACCES`, other kernels `ENOSYS` or `ENOTSUP` — every up refused with a closed `scrittura` preflight even with a single process running, because the denial was read as a generic write failure rather than as «the file exists». The lock and the takeover mutex keep the same exclusive publication: the hard link of a completed temporary stays the first choice, and only when it is denied with one of those codes does the destination get created directly with an exclusive `open(2)` — `'wx'`, mode 0600 — then written, chmod-ed, synced, closed, and the directory synced. An `EEXIST` from that creation still means another writer holds the file, exactly as the `EEXIST` of the link always did; a reader that catches the file mid-write keeps judging it unreadable and failing closed; and no rename ever overwrites another writer's file.

## 0.9.81 — 2026-11-07

- **A delivery outcome that cannot be attested reads as unattested, not as a failure.** The roster's prompt badge had one word for the case where the supervisor cannot prove what happened to the last prompt: it said *delivery failed*. That state now has its own neutral tone and its own text — *outcome unverified* — and the failure wording stays for a delivery that was refused for a proven reason. The backend was already telling the difference; only the label was not.

- **A cell that is running is no longer described by the stop of an earlier launch.** A launch's terminal record is the outcome of that launch, not the state of the cell: the row uses it when the cell is not alive, and while the cell is alive it keeps showing what the cell is doing. A tmux session that outlived its supervisor (remain-on-exit) therefore stops reporting an operator stop recorded days earlier, with the cell up and its lease live.

## 0.9.80 — 2026-11-06

- **The delivery outcome of a prompt is now durable and canonical: one record per launch, one generation field as the arbiter.** For every launch and every generation the supervisor writes `prompt-<launchId>.json` in the session's private directory — closed schema, whitelisted scalars only (never prompt text, captures, argv or raw errors), `state` in `pending|submitted|skipped|unknown` with a finite closed reason catalog and the launch-id shape defined once in a pure module whose predicate explicitly rejects the `.` and `..` components. The write is durable (exclusive `0600` temp, write, file fsync, rename, directory fsync — parent too when newly created): any failed step returns false with no half file left, and a directory-fsync failure after a successful rename reports durability-not-attested without deleting the visible destination. Transitions are monotone per generation — a terminal is immutable and idempotent, an older generation never overwrites a newer one, and an in-memory fence updated at admission (even when the write then fails) rejects out-of-order writes before touching the disk. The `pending` is written synchronously at generation admission, before the spawn; if it cannot be persisted the delivery is withheld entirely — zero load/paste/Enter, a fixed stderr line, the volatile `skipped-unknown` marker, and the cell does not become failed. Generations that cannot receive a prompt write the terminal directly (`vl-bootstrap-*`, the new `reprompt-disabled`), never a synthetic pending. Every terminal outcome maps through one pure canonical table (with a closed `claim` second input): `paste-delivered` is `unknown`/`paste-only-no-enter`, a certain pre-paste cancellation is `skipped`, post-paste uncertainty stays `unknown`, and for the vl bootstrap the single claim settle happens BEFORE the one terminal — an unupdated or missing claim reads `unknown`/`claim-settle-failed`, never `submitted` by deduction; the claim is never released, rewritten or retried. The reader is bound to the launch identity held by the launch registry, works with activity hooks off, distinguishes `absent` (verified ENOENT only — an EACCES/I-O error is not absence) from `unknown`/`record-broken`, and derives `unknown`/`deadline-exceeded` in reads past `deadlineTs + 2000 ms` (a civil observability indication composed once at admission from the payload's effective values) without rewriting the record. The channel is dedicated and independent of `activityHooks`: the launch payload always carries `{ dir, launchId }` when the private reference is qualified, a present-but-malformed channel rejects the payload, and an absent channel (old caller) withholds supervised delivery rather than delivering without an attestable barrier. Retention keeps eight prompt records in total with the current launch always inside the eight, lstat-only so a `prompt-*.json` symlink is never followed nor removed. Declared limits: no exposure in `cellStatus`, `/api/fleet/status`, routes or ACL yet; applicability composition, the async `up()` report and the migration of the `up().prompt` tests belong to the next layer.

- **No prompt is delivered at or past its deadline, and no first paste happens without a fresh verification.** The bootstrap delivery of a prompt now checks its deadline after every await and before accepting a ready observation: a capture or an mcp-gate wait that lands past the limit yields zero paste — the outcome is `skipped-unknown` with the already-qualified kind (busy, auth, consent…) kept as a bounded detail and a single bounded `deadlineExceeded` marker in the function's return value, while the pane report format and the public API stay unchanged. The capture timeout and every poll sleep are clamped to the remaining budget, never a new window, and the gate lives in the function itself: `readyWaitMs: 0` — also reachable from negative inputs through the clamp — never delivers and grants no privileged observation at zero budget. The certain pre-paste retry stays inside the original bound: a first attempt that provably failed before the paste with the budget exhausted settles as `failed-pre-paste` with the deadline detail and no second attempt, and `securePaste` gained a minimal optional deadline parameter executing the check immediately before the paste-buffer effect — so a slow `load-buffer` between the verification and the effect can never authorize a late paste and aborts as a certain pre-paste failure — no transport rewrite, no post-paste check, at-most-once unchanged. Before the first paste and before that retry, one shared zero-effect verification re-resolves and pins the pane the readiness observed (the owner binding — cancellation and child state re-evaluated after every await — is what qualifies the pane, never a bare `%N`), captures the pinned pane again, requires the classification to still be `ready`, and for Claude and Kimi requires the composer to be verifiably empty: a new pure parser reads an attributes capture (`capture-pane -p -e`, visible viewport only, injected only as a test seam) into a closed `empty | occupied | unknown` enum, where stripped or missing attributes, unknown themes and indistinguishable cases are `unknown`, never `empty` by deduction, with no phrase whitelist and no two-capture shortcut. The gray placeholder is only recognized through a qualified rendering contract with declared provenance; the product ships with none, so a real Claude or Kimi composer currently resolves `unknown` and the delivery is skipped conservatively — the terminal stays alive and usable, the skip is the declared limit of this layer, and no synthetic fixture qualifies a real client. The submit opt-in path of custom engines gets the same deadline discipline and a fresh pinned-pane identity check before its first effect, with no composer classifier (a custom engine has none). Time is now kept on two clocks that never mix: delivery deadlines and budgets run on the monotonic primitive the supervisor already uses (never serialized into files, payloads or logs), while the mcp gate reads its `notBeforeMs` from a distinct civil seam because it is compared against log-file stamps on disk, and passes the same monotonic clock explicitly to its consumer so the gate can never compare a monotonic deadline against a civil clock.
- **The interrupted launch of a cell is observable without touching it.** `GET /api/fleet/launch-state?cell=<id>` returns one diagnostic snapshot of the launch record: `classification` (closed enum, `busy` included), `launchId`, `phase`, `family`, `proof`, a `proofs` map of per-proof enums, `reconcilable` and `blockers`. The view creates nothing — no lock, no directory, no child: the record is read, the root is qualified in read-only form, and the root claim is observed without preparing the claims directory, so a foreign claim reads `held-other` and stays distinct from `none` (`held`, `released`, `unreadable`, `unresolvable` complete the enum). A cell with no record is the honest `classification: "none"` with the orphan-claim diagnosis, not an error. An occupied lifecycle chain is reported as `busy` with `inFlight: true` immediately — the GET never waits for the lock. The route is not gated by READONLY because it mutates nothing; a missing or unknown cell is a 400. The scope guard reads the target from the QUERY (a body cell is not the target of a GET), and the federation allowlist classifies the resource as a read of the operator class.
- **The interrupted launch of a cell is closed by an explicit, confirmed mutation.** `POST /api/fleet/reconcile {cell, launchId}` recomputes every proof under the cell's lifecycle chain — a snapshot read before the POST proves nothing — and runs the same shared engine as `down`: passive host barrier, exact claim release, quarantined record commit. The wait for the chain is bounded: an occupied chain answers `outcome: "busy"` with zero actions — the request stops waiting, but the ownership chain it queued onto stays represented until the previous owner (and any already-queued successors) drain, so later up/down/restart calls and the GET keep seeing `busy`/`inFlight: true` instead of slipping past the exclusion, and FIFO holds for third parties enqueued before or after the timeout. Exhausted proof time answers `outcome: "budget"` with the record left in place and the case repeatable. Wait budget and proof deadline are two distinct limits, not one overall HTTP maximum: a single POST can spend up to two sequential budgets, one waiting for the chain and one running the proofs. `launchId` is mandatory, sixteen lowercase hex, and must match the current record: a stale id answers `launch-mismatch` with the current `currentLaunchId` and touches nothing, so the POST confirms one exact case instead of "whatever is there". The client supplies no path, pid, family, boot id or proof: those fields are ignored, never consumed. The closed outcome enum is `reconciled | blocked | not-needed | launch-mismatch | busy | budget`; a live owned channel reads `not-needed`, a missing record reads `not-needed` with `classification: "none"`. A successful close answers `backup: true` — the quarantine is indicated as a flag, never by name or path; no response of either endpoint carries a filesystem path. READONLY rejects the mutation with 403 while the GET stays readable. The scope guard takes the target from the BODY like every lifecycle action; federation classifies the resource as a POST-only mutation of the operator class, owner-qualified like the rest of the fleet family. No reconciliation happens implicitly in up, restart or boot-autostart: only an explicit down or this POST.
- **The delivery state of a prompt is read from the canonical record, and `up` answers at once.** `cellStatus` (and so `GET /api/fleet/status`) now carries a `promptDelivery` field per cell: `{ state, reason?, notReady?, launchId?, generation?, ts? }` with the four closed states. It is composed in one place from read-only sources — the launch registry, one short (250 ms) read-only consultation of the owner's generation fence over the authenticated lease channel, and the canonical record reader bound to the generation the owner attested. Without a fresh attestation the field is a conservative `unknown`; a record of another launch or of an earlier generation is never shown as current, and no field is invented to complete the shape. The field is omitted when the delivery is not owned by the supervisor, and for a stopped cell only when the tmux listing conclusively proves the closure. `up` no longer waits for the volatile delivery report inside the per-cell lock: after the synchronous attestations it reads the canonical state once and answers; `actionRequired` and the bootstrap outcome are projections of a terminal the owner persisted, and a MCP observation the owner already knows for the same launch is kept as an accessory. A detached, abortable observer records a single `PROMPT_DELIVERY_TERMINAL` diagnostic event per observed cycle (never from a GET or a daemon restart, nothing for polls or derived unknowns); `down`, `restart` and shutdown abort it without touching the lock chain. The diagnostics store accepts `launchId` and `generation` with exact validators. Known limits: after a daemon restart the state stays `unknown` until the supervisor's lease reconnects (up to its 20 s retry cadence); a peer without the consultation capability is reported as `unknown`; the MCP accessory depends on the owner process and is not durable; the legacy `send-keys` injection branch has no canonical state; the diagnostics store is an in-memory ring, not a durable journal.

- **A cell starts with a usable terminal environment even when the one it inherits is not.** Interactive cells, the plain shell included, now get their base environment from one pure function, applied where the launch payload is composed and nowhere else: an inherited `TERM` that is missing, empty, `dumb` or `unknown` is replaced by `xterm-256color` — matched after normalisation, so odd casing does not slip through — while every other `TERM` is passed through untouched. `NO_COLOR` and `FORCE_COLOR` are removed from that inherited base only; nothing else about `COLORTERM`, the UTF-8 locale, the Termux paths or the socket resolution changes, and the base is not redefined for any other tmux client or service. A choice made on purpose still wins: the engine's own environment and the operator's configured passthrough are applied after the base, so an explicit `TERM=dumb` or `NO_COLOR` reaches the cell as asked. No new dependency, no new variable, and no runtime override.
- **The prompt readiness wait has one definition, and what is saved is not what is in use.** The launch payload, the supervisor's validator and the prompt delivery now read the same contract — a default of 15000 ms, a minimum of 1000 and a maximum of 120000 — and none of them coerces: a numeric string, a fraction and a value out of range are refused, never rounded, clamped or turned into the default. A configuration written before the contract is read once with an explicit cause: an unavailable value falls back to the default and is reported as one fixed diagnostic code in the diagnostics store, without ever printing the value; a valid value and an absent one stay silent and are not reported twice for the same configuration. On the API, `GET /api/settings` returns the value the runtime is actually using and, separately, the saved value, with `applyState` and `restartRequired` saying whether the two agree; `POST /api/settings/config` validates the value before writing (a bad value is a 400 with the closed reason), then persists and only afterwards asks the runtime to apply it — serialised, so two concurrent writes cannot leave the file and the runtime on different values without saying so — and answers with what really happened: `applied` may be null, and a saved value is never reported as applied on the strength of the 200. The cell launch keeps using the effective value, and a cell already started is not changed.
- **The PWA shows and edits that wait, and shows what happened to the prompt of each cell.** System → Diagnostics → Terminal carries the readiness wait in seconds, from 1 to 120 with at most three decimals, reading a comma or a dot as the decimal separator and showing the one of the interface language; the conversion is exact to the millisecond and round-trips, and exponents, text, a second separator or a fourth decimal are refused instead of rounded. The field starts from the saved value, or from the value in use, or from the default — saying so instead of pretending — and after a save it repeats the answer: applied to the running node, saved and effective from the next start, or saved but not applied. When the settings read is not current the field is read-only and says that what it shows is the last known value, and no write is allowed until the node answers; a failure of the peer read does not affect it. Under the field, one line states the limit: this is the longest the prompt delivery waits for the terminal to be ready, not a guarantee on the whole preflight nor an automatic answer to dialogs. The roster gains a delivery row beside the cell state, never in place of it: a cell waiting for an answer, a delivery that failed, one in progress and one delivered are four distinct badges, the normal generation skip of a VL bootstrap is not an alarm, and a state read from a cached or non-authoritative inventory is labelled as the last known one rather than presented as current — a cell awaiting a response stays visible, marked as remembered. When a federated request loses its answer the gateway's own 504 is recognised next to the legacy 502, with one uncertainty notice for both and no replay of the action: the state is read once, in a short deferral tied to that cell, which does not survive a change of credential or owner and does not fire after the view is gone. `frontend/dist` is rebuilt from this same tree in the candidate commit.

## 0.9.79 — 2026-11-02

- **The model of a `vl.native` cell is chosen among the profiles of the node that runs it.** The engine and cell editors list `<model> · <profile id>`, read from `vl models --json` of the binary that will actually run, with the cell's environment and no turn; the profile id is what is saved and passed, accounts that share a model stay two entries, a profile with no key is listed and marked, and the built-in presets are not offered. A profile name goes in `VL_MODEL` only when `vl status` of that binary declares `capabilities.model_selector = "profile"`; an old binary, or a `vl status` that does not answer, never receives one (the `-p` bridge carries a catalog profile, the raw model travels otherwise). The inventory is validated before use — schema version, closed vocabularies, identifier shapes — and only value-free fields leave NexusCrew. At launch, a value the inventory does not hold, or a model shared by several profiles, refuses the start with a clear reason. The saved value is an opaque selector: model aliases never rewrite a profile id. The built-in presets are neither offered nor accepted, also when the configuration declares no profile (the editors then say so). A new engine gets the list from the node's definitions, and a form that declares its own binary, catalog or fixed profile says the list is not read there instead of reusing another binary's. Remote and custom variants are unchanged.
- **A custom engine can ask for the prompt to be submitted with one Enter.** A new optional field, `submit: "enter"`, exists only for engines that inject the prompt with `send-keys`, and only with that one value: anything else, or the field on an engine whose prompt travels as a command-line argument, refuses the definition explicitly instead of being dropped in silence. When it is absent the behaviour is exactly the historical one — a delimited paste with no Enter — and the field never appears on the engines the server manages itself. With the opt-in the prompt is pasted once and then submitted once, on the same pane and the same generation: the pane is resolved before the paste and resolved again before the Enter, and a pane that changed means no Enter at all. A paste whose outcome is uncertain is never repeated, an uncertain Enter is never sent twice, and a cancellation is honoured at every step. The success of the terminal command is not a claim that the client consumed the prompt: the outcomes are distinct — `submitted`, `staged-not-submitted`, `delivery-unknown`, `failed-pre-paste`, `transport-unsupported` — and `submitted` means pasted and submitted, never accepted. There is no fallback to typing the text as separate keystrokes. The opt-in is an intention, not a proof: a terminal that does not honour a delimited paste receives the text raw, and no reliable signal of that capability exists today, so an engine with `submit: "enter"` currently reports `transport-unsupported` and types nothing at all. The paste-and-Enter path stays in the product behind that gate, reachable only once something can attest the delimited transport — the editor and the API say so instead of promising a delivery that would not happen. The field also survives the engine editor and the definition backup, and switching an engine back to argument mode clears it.
- **The lifecycle of a `vl` host is qualified by the identity of the process that runs it, at every step.** At up, the pinned binary is asked for its own status before anything is spawned: both the versioned stop capability and the support for observing the host peer are facts of the binary, and a binary that cannot attest the host process it would have to stop is never spawned against — the refusal comes before any effect, with a stable cause, and the reserved root claim is released. The host the status declares is recorded at up as a tuple, and the pid read is the field the binary actually emits; a number that names no live process is no peer at all, so the isolation cannot be demonstrated and nothing is stopped. At down, the stop runs only on a host whose identity was observed in the kernel — process stat, status, pid namespace and the machine boot id — so a reused pid or a different birth is a different host. The stop itself uses the host-stop command the binary declares, called with `--expected` on the tuple registered at up, and its three protected refusals are outcomes with their own codes — `HOST_PEER_MISMATCH`, `HOST_PEER_UNKNOWN`, `HOST_EXPECTED_INVALID`: a different peer, an unknown peer and an invalid expectation are each a no with no fallback, the older shutdown command never runs as a replacement, and a control line that cannot be attested is not an outcome at all. A genuinely clean stop is accepted by the down preflight as safe, so it closes the launch instead of leaving it uncertain and blocking the next start.
- **A `vl` launch refuses at zero effects when the node has no qualified owner identity.** The launch used to fall back to a `local` owner id when the node identity was missing, and the shape of the id was checked only after the spawn: a session was created and a broker ticket issued before the launch failed in readiness. The owner identity is now resolved once and validated — shape and availability — in the preflight, before the root claim, the launch context, the broker and the new-session request; a node without a qualified owner never starts a `vl` cell, and no substitute id is generated. The same qualified value feeds the server root, the per-cell catalog, the binary pin and the registration, and the launch-context chain is requalified on every write: a directory that exists is not proof of a sync that succeeded, so every ring of the chain is synced together with its parent entry, and a failure propagates to a visible refusal instead of leaving a silent durability debt.
- **The prompt of a `vl` cell is delivered at most once per launch, and its outcome is visible.** Delivery happens in the first generation of a launch — whether the host is new or pre-existing — and only when the launch claim and the pane readiness allow it. A claim that is not eligible, or any generation after the first, is an explicit skip with no paste; a cancellation honoured before the paste, a pane whose state cannot be read, and a pane that does not reach readiness within its budget are outcomes without a paste too — `skipped-unknown` and `skipped-not-ready` — so a launch can honestly end with no delivery at all. A failure that is certain before the paste is retried once; a paste that was attempted is never repeated, whatever its outcome, and a respawn of the interactive session or a reattach within the same launch never delivers again. The delivery is guarded by a per-launch claim that is settled atomically and durably with bounded states — pending, submitted, failed, uncertain — where submitted means the paste and the Enter succeeded, never that the model acted on the text, and a crash that settles nothing reads as uncertain rather than as delivered or lost. The outcome and its reason are persisted with the launch and surfaced as a notice, instead of being discarded.
- **The opt-in prompt delivery has one owner across every generation, and uncertainty is kept until it settles.** The first generation of an engine with the submit opt-in is delivered by the same single owner as every later one — the supervisor — because a pane id survives a restart and re-resolving it never proves which generation is running; a delivery in flight is cancelled, awaited to its settled outcome, and only then is a respawn considered. A generation invalidated after the paste reached the pane settles as delivery-unknown instead of disappearing, because those bytes survive a restart on the reused pane: the supervisor stops instead of respawning over them. The delivery report is published on the custom supervisor path too, so a transport the terminal cannot attest reaches the operator as the real refusal instead of a timeout. A custom engine can also declare `restartReprompt: false` to stop re-sending the prompt on every restart; the policy applies to restarts only and is refused on the engines the server manages, and when the field is absent the behaviour is the historical one.
- **Short-lived generations cannot restart forever, and the stop is persistent and visible.** A supervisor can no longer relaunch a client that dies immediately in an endless loop: a per-burst restart budget — twelve restarts beyond the first generation by default, bounded between 1 and 200 — is committed only when a new spawn is certain, after the backoff and past the stop check, and a generation that runs long enough resets it. The lifetime of a child is measured on a monotonic clock captured when it exits, so slow cleanup after an exit can no longer inflate a generation and reset the budget. When the budget is exhausted the supervisor stops instead of relaunching, and that stop is durable and visible rather than another attempt.
- **The terminal diagnosis of a launch is bound to the launch that owns it, and the authority survives restarts.** A failed selector publish used to leave the previous launch's terminal record readable as the current launch's diagnosis. The current launch identity is now tracked in a launch registry outside the session directory, ordered by a persistent revision instead of the wall clock, so an admitted launch stays the most recent authority across runtime restarts regardless of which copy went stale, and divergent records at the same revision read as an honest absence instead of a fixed preference. The registry persists to two independent locations and the reader follows the most recent record; when no location accepts the write the launch is refused outright, because an authority with no durable trace would only live until the next restart — and a launch whose copy revision cannot be observed is refused as well.
- **A control command's answer that was cut at the collection limit is not an outcome, and launcher reads fail closed.** The output of a control command was collected only while it stayed under 64 KiB and the rest was dropped without a trace, so an acknowledgement line followed by more bytes was read as the whole answer. The overflow is now flagged: the collection closes at the first byte past the limit, the rest is drained and never stored, and an overflowed status or stop line is not attested — no capability, no absence, no stop is read from a prefix, while exactly at the limit is kept whole. The same closed discipline covers the launcher qualification: manifests and launchers are read from non-blocking descriptors, a cached launcher pin is requalified with the same discipline as a fresh staging and its executability is judged by the class of the launching service, and an I/O exception of the verifier becomes a bounded preflight refusal instead of an open error.
- **A cell launch lives on the node's shared tmux server, with one `cloud-<cell>` session per launch.** The launch resolves one configured default socket — `$TMUX_TMPDIR` when that value is an absolute path, otherwise `/tmp/tmux-<uid>/default` — and passes that path explicitly. A relative or empty `TMUX_TMPDIR` is removed from the client environment, so the client and the resolver both use that `/tmp` base instead of the client's working directory. Every tmux client the service dispatchers start has `TMUX` removed from its environment, so a command without `-S` reaches that same default: paste, the PWA terminal, `/sessions`, ASK replies and cell messages cannot select a different server from the one the launch created the session on. NexusCrew does not interpret `TMUX`. The helper `skills/nexuscrew-agent/bin/nc-deliver` is not one of those dispatchers: when `NEXUSCREW_SESSION` is unset it still runs `tmux display-message` in the current shell, and it does not clear `TMUX`. A tmux client started outside NexusCrew, including `tmux ls` or attach from a shell that still has `TMUX` set, follows tmux's own rule and can select a different socket. No tmux server is created for a launch, so no per-launch server socket is left behind. The shared server is protected before the session exists: it does not exit when its last session closes, and an accidental server kill is refused. If that protection cannot be applied, the launch is refused and no session is created. The operator stop is attestable in production, and a `has-session` read that failed or timed out is not evidence. On the control channel the launch has owned since creation, the session counts as absent only when tmux reports that it cannot find that session id; a generic error, a timeout, and the death of the control client are not that observation. A proven supervisor exit together with that observation closes the launch cleanly. A census that cannot read every process neither replaces that observation nor waives it. When the channel does not give the verdict, the same `down` can still close, and only when three reads all succeed and the host barrier then succeeds: `has-session` for the session name reports the session gone, the recorded supervisor is proven dead, and the lease is already not live. The name read counts the session as gone only on tmux's own report that it cannot find the session, or that no server is running; a connection error is a failed read and is not that report. Proven dead means the recorded pid is gone, or the pid is live with a start time different from the one recorded at launch. An unreadable or malformed process stat is not death: a missing command delimiter, an empty field before the start time, an empty start-time token, or a value that is not a safe integer stays unknown and is not birth zero. An empty column does not move a later field into the start time. A record with no recorded birth proves nothing from the pid alone. The lease is not revoked in order to make it look non-live. If any proof is missing, the budget runs out, or the host barrier fails, the record stays and the outcome is not clean. The three reads share that same deadline: the client timeout is only the time still left, and a result that arrives after the deadline does not remove the record or the uncertain guard. A later `down`, when no control channel is held, closes on those same three proofs and the same host barrier.
- **Test and release-tooling maintenance.** The real-binary harnesses of the fleet suite run on private tmux servers with private homes and short top-level temp roots, isolated from any live server and demonstrated to leave it untouched; the two-host runtime harness leaves the server root for the host itself to create and waits for readiness with the production pane classifier. A release gate runner refuses to start without the exact qualified binaries — hash-verified and capability-checked — and an interpreter bound by full hash to the claim pin manifest, runs the suite under a memory cap, and reports the verdict by test name, where a skip is never a pass and the only tolerated skips are listed by name with the reason each must carry.

## 0.9.78 — 2026-10-22

- **A `vl` engine can name its binary, its profile catalog, its profile and its effort level.** Four optional fields on a `vl` engine, all paths and names — never secrets. `vlBinary` is an absolute path on the node that runs the cell: when it is declared it is the only binary considered, the `PATH` is not consulted as a fallback, and a declared binary that is missing, is not a regular file or is not executable refuses the start with a declared reason instead of quietly launching something else. The same resolved file answers the version probes and the spawn, so a gate never interrogates a different executable than the one launched; spaces in the path are legal. Without the field the `PATH` is used exactly as before. `vlConfigFile` points at a shared `config.toml` catalog of profiles: every launch copies it into the cell's own `config/vl/config.toml` (atomic write, mode 0600), the cell's `selected.toml` is never created nor touched, and no `secrets.env` is ever written — keys travel by name only. `vlProfile` is a single `-p <name>` argument, valid on `vl.native` only (the remote variants already compose provider and endpoint, and the two choices exclude each other); a profile absent from the catalog refuses the start explicitly, and in profile mode `VL_PROVIDER` and `VL_BASE_URL` are neutralized — as are `VL_MODEL` and `VL_EFFORT` when NexusCrew carries no explicit choice — with the precedence explicit operator choice > profile > the cell's own `selected.toml`. `effort` is accepted only among the levels declared for the model and only when the selected binary is new enough to read `VL_EFFORT`; an unsupported or unknown level refuses the start with a declared error instead of being ignored or promoted to another level.
- **Every `vl` cell keeps its own identity, state and configuration.** Each cell gets a private directory under the NexusCrew state tree, keyed by owner instance id and cell id, with its own `XDG_STATE_HOME`, `XDG_DATA_HOME` and `XDG_CONFIG_HOME` — two cells on the same engine are isolated down to the host, not just in their environment. The paths are computed on the node that runs the cell, never from a remote viewer, and they do not depend on the engine, the model, the display name, the tmux session or the PID. An unsafe cell id or a hostile symlink refuses the start with a declared reason rather than degrading to a shared folder.
- **A new session is an explicit, one-shot request, and the launches of a cell are serialized.** An ordinary start or restart never passes `--new`. The explicit action writes a persistent request that the launch cycle consumes exactly once, atomically and before the spawn, so a double click does not stack a second request and a retry or a supervised restart does not repeat the rotation. An uncertain outcome is reported, never retried with a second automatic `--new`. Two concurrent starts of the same cell are serialized, and a minimum pause between two launches of the same cell is enforced on an injected clock, so a failing launch does not become a storm. The cell prompt still travels only through `VL_SYSTEM_APPEND_FILE`; NexusCrew does not read, rewrite, archive, rotate or delete `vl` sessions, does not delete a lock and never puts a credential on the command line.
- **The old shared `vl` state directories are inventoried, never migrated.** A read-only diagnostic lists the legacy `vl` and `vl-*` directories under the local state root with the sessions found in them. Nothing is moved, copied or deleted, and no shared folder is ever handed to a cell automatically: the attribution of sessions that used one is ambiguous, and that decision belongs to the operator.
- **VL fleet routes enforce the peer's grants and resolved cell scope.** The explicit new-session request and its read-only state view require operator access and reject a target outside the peer's resolved scope. The legacy inventory describes shared node state that cannot be attributed reliably to individual cells: a federated peer needs operator access and full cell visibility to read it. A restricted scope receives no inventory, even when another hop has broader visibility. These routes are explicitly classified and allowlisted with their declared HTTP methods.
- **The built-in Ollama catalog knows `minimax-m3.1-flash`.** The model joins the hosted Ollama list with the context its card declares — 1M — and with the output limit the same card carries, so the fields shown for it are the declared ones and not the values that belong to its predecessor. The same id is offered by the gateway families that already carry the Minimax line, so an engine that reaches them does not show a model the fleet catalog would deny. The catalog stays static: the id is the operator's choice, and nothing is fetched to learn that the model exists.
- **A cell message can no longer close its own envelope.** The body of a message was copied into the envelope as it came: a line that began with a delimiter marker closed the envelope early and made the rest of the text look like a message from another sender, and a lone carriage return — a line break for a terminal — could forge such a line without any newline in the payload. The envelope now has one contract for every delivery path, the send route and the outbox of a node: the line endings are normalized and a line that starts with a marker is escaped, so the leading bracket is no longer a delimiter. What counts as the start of a line is the whitespace a reader trims, the same rule that reader applies, and the escape is placed where it survives that trim. No message text is dropped. Apart from normalizing CRLF and lone CR to LF, only delimiter-like lines are escaped; all other body content is preserved.
- **A paired VL node can send a bounded text message to an authorized local cell through its poll outbox.** Delivery is denied unless the node's cell allowlist permits the target and the local cell is active and can receive messages. Operators can read and update that allowlist per node. A plain cell name addresses the local owner; cross-owner delivery is refused. The broker processes at most one item per poll, with a 2 KiB UTF-8 text limit and per-node limits of six deliveries per minute and twenty per hour. Concurrent submissions of the same message id share one result, and recently settled ids return their stored result within the bounded retention window. The poll carries an outcome cursor; `submitted` confirms submission to the cell, not execution or completion.
- **The outbox of a node obeys the read-only gate, and re-reads it at every delivery.** The send route refused every delivery on a read-only server, the outbox did not: a message waiting in the outbox of a paired node was pasted into the cell with the gate raised. The outbox now passes the same gate before anything else, and the outcome is the same refusal the other refusals of the outbox use. The gate is read from its source at every point where the decision matters — at the entry, right after the fleet directory resolves, and immediately before the delivery — so a server that becomes read-only while the directory is resolving ends in a refusal, with no delivery and no rate limit consumed. It is the gate the rest of the server uses, not a second one with a different meaning, and the other checks keep their place: the dedup, the access list and the rate limit are untouched. The text of an outbox message is validated with the rule of the send route, so the two paths agree on what a cell message must be to be delivered at all.
- **A chat tile is available, behind a build-time flag that is off by default.** The tile shows a session as a conversation instead of a terminal: the transcript, the status of the run, the tools it used, the approvals it asks for and the composer. The flag is a build-time environment variable — there is no runtime override in the bundle — so the tile is off in every ordinary build and nothing changes for the operator who does not ask for it. A hermetic demo surface comes with it: a self-contained grid that needs no authentication, no service worker and no network, reachable only when the flag is on and the page asks for it. The demo renders synthetic sessions only and never touches a live one.
- **The state of a new-session request is readable per cell, without mutating anything.** A consumed request was observable only by asking for another one: a mutation, and another possible rotation, just to find out that the request had already been consumed. The state is now a read-only view with the cell as the declared target, so a peer outside the cell scope gets a refusal instead of the state, and the route is classified like the other fleet reads. Every managed cell carries the state in the fleet status, and a launch that fails after the consumption says so in its error and in the fleet diagnostics, with a bounded marker. Reading the state creates nothing on disk: a read that leaves a directory behind is not a read.
- **A profile catalog is read only from a regular file, and never from the cell's own overlay.** The source of the catalog is now checked before any read: it must be a regular file, so a fifo, a socket, a device or a directory is refused with a declared reason instead of blocking the thread on a read, and it cannot be the generated overlay of the cell nor an alias of it, compared by device and inode. The bytes copied into the cell are the ones verified on the descriptor, so a file that changes between the verification and the read is refused instead of copied. The refusal is explicit: there is no previous catalog and no implicit default to fall back on.
- **The VL command bridge can carry the operator's text to a device session.** A `prompt` command joins the bounded verbs of the bridge: the text travels as an argument, bounded to 4 KiB of UTF-8, and is validated at the bridge — an empty or oversized text raises a readable error there instead of departing as a delivery that the device would refuse. The submission confirms the delivery of the command, not the execution of the text, as for every other verb.

## 0.9.77 — 2026-10-19

- **An engine that exposes no model listing still gets its known ids and their catalog defaults.** The discovery proposal is now composed for every engine, not only those with an HTTP listing: the ids the operator declared, the profile backup, and — when it is the only known id — the engine's own active model are merged with the public catalog, so an engine whose client owns its own endpoint — the `pi` family included — shows its models with the same field-by-field sources, the same default badge and the same edit/confirm actions. The API layer is explicitly unavailable in that case: `supported` and `source: unsupported` stay truthful, no collector and no request are invented, the authentication diagnosis reports no attempt and no cause, and `inApi` is absent rather than false because no API answered. The precedence is unchanged (user, then API, then the public catalog, then the backup); an explicit user `false` still wins, no model id is ever added from the catalog, and with no known id the snapshot is not fetched at all. The missing-data dialog also works on this proposal, so a default can be confirmed into a user value without any automatic write.
- **A `pi` profile with a resolved transport is interrogated through the collector of that transport, not its name.** The endpoint follows the launcher's precedence (normalized spec, generated provider extension, profile), and the wire name is normalized across its hyphenated and underscored spellings: OpenAI-compatible endpoints use the OpenAI-compatible collector, Ollama uses the native Ollama listing, and Anthropic Messages uses its own. Native or login flows (`pi_native`), including Z.AI through the client's own login, remain unsupported unless an explicit listing contract exists — an endpoint alone is not proof of a listing API. Credentials are only the ones the node is already authorized to resolve for that profile and endpoint, in memory; the client's own auth store is never read, and when only delegated authentication exists the listing can be unavailable while the client stays configured, with no false prompt to repair a login. The public snapshot remains the fixed keyless URL, and nothing about an engine's endpoint, model names or keys is sent to it.

## 0.9.76 — 2026-10-19

- **A listing that refuses the request now says why, without guessing about the key.** The model listing in the engine editor carries a curated diagnosis built from facts the node already has: the credential's resolution state (none, configured, missing, unreadable), whether the credential header was actually applied to the request that failed, and whether a fresh cache answered instead of a request. The causes are fixed strings: a 401 without a credential is a missing key (naming the environment variable only when it is already public in the editor); a 401 with the header applied is a key the server did not accept, never a claim that the key is wrong or expired; a 403 is access denied with or without a key, because permissions and policy can produce it; an unreadable credential is unavailable, not missing; a network or timeout failure is an unreachable endpoint; any other status or an invalid response is a provider error; and a successful anonymous listing says the listing came back without a key, not that the endpoint never asks for one. A fresh cache answer makes no claim at all. The line stays visible with stale or backup data and with an empty list, and credential values never leave the node — not in the route, not in the cache, not in an error.
- **Missing fields are filled from the public catalog by model id, local endpoints included.** When the engine's explicit provider mapping does not carry a field, the catalog is searched by id in deterministic tiers: the mapped provider first, then the namespace of a vendor prefix recognized by an explicit table (only for this resolution, and the row keeps its original id), then global exact, case-folded, and the service suffix `:cloud`/`-cloud`. Within the winning tier every candidate is considered and the agreement is per field: a value enters only when at least one valid value exists and every valid value is equal; an absent or invalid value abstains instead of voting for zero or false; `false` is a value and conflicts with `true`; a conflict leaves the field absent and is counted in every tier, the mapped provider's namespace included, and a field is never counted twice. The snapshot index is built once per snapshot and never persisted, a single snapshot fetch serves the whole operation, and no model is added: only ids already in the proposal are enriched, with the cap and order unchanged. Ollama, LM Studio and a custom OpenAI-compatible endpoint in front of llama-server participate like any other engine, and their user or API values still win over a catalog default — the catalog value is a marked default, not a verification of what the runtime can load. No model id, endpoint or key is ever sent to the catalog, which is read without credentials.
- **This release supersedes the 0.9.75 sentence that a missing mapping means no data.** That sentence described 0.9.75's behavior and is left in its entry as written; from 0.9.76 an engine without a mapping still gets no mapped layer, but its models are enriched by id from the same credential-less snapshot, and the fallback chain on error remains valid snapshot, then backup, then the field absent.
- **A catalog value is shown as «models.dev · default», and every field can be made the operator's own.** Fields whose source is the public catalog carry that label in the view — mapped or found by id — in the panel's languages. The label lives in the view only: nothing is written by discovery and no default mark reaches the fleet file. Every field, on every row including one the APIs no longer list, gets an action that edits or confirms that field, and every row gets an action that groups the same controls; both use the same write path, so the field's source becomes the user for real and not just as a badge changed in memory. The dialog can be reused but no longer restricts booleans to digits. A number outside the parser's bounds is shown as an error next to its field and Confirm stays disabled, so an out-of-range value is never dropped silently and never produces a partial declaration; a value typed into the dialog is kept, and the dialog closes only after the write succeeds — if the write fails, the values stay there with a visible error that the periodic refresh does not clear. The view reloads after a successful confirmation, not before it.
- **All five visible parameters are stored now: contextWindow, maxTokens, tools, vision and reasoning.** Declarations accept `tools` and `vision` as typed booleans; edit and define accept them; the user layer projects them into discovery so an explicit `false` beats a catalog or API `true` before the merge; the federated schema declares the same shape; and definitions round-trip through backup and restore with `false` preserved. The three booleans are tri-state in the editor — leave empty, yes, no — so an empty field is an absence and `false` is a real answer that survives a re-read, a backup and a restore. The numeric bounds are the parser's (1024 to 100000000) in both dialogs that accept numbers, in the command and in the file, so a value a form accepts cannot fail the whole save, and a non-empty value outside them is rejected explicitly instead of being omitted from the patch. Cancel and leave-empty write nothing; the write actions appear only with the `edit-model` capability, and the engine, the original id, the other declarations and the cap are untouched. `deprecated`, prices and quantization are not edited here.
## 0.9.75 — 2026-10-19

- **The engine editor can now show the models an engine actually serves.** Every managed engine with an HTTP endpoint can be asked for its listing: one collector per endpoint kind (OpenAI-compatible, Anthropic, Ollama, llama-server, LM Studio) reads it with the same credentials the launcher uses — the key is resolved in memory, travels only in the request headers, and never reaches a file, a log or an error string. The section in the engine editor has a refresh button that forces a fresh fetch, shows every merged field with the layer it came from, marks the models the APIs no longer list, and names the proposal cap. The listing is a diagnostic read behind the same authentication as the editor: the engine's key and endpoint never cross the API route, the answers are curated, and the errors are fixed strings. The llama-server collector only reads the listing route plus one properties call for the resident model and never issues per-model requests, because a single-model router can unload its resident model on them.
- **What the section shows is a merge with a declared precedence, and discovery never writes the fleet file.** Field by field: what the user declared in the fleet file wins over the provider API, which wins over the public catalog, which wins over the built-in backup catalog; a last layer keeps the bare ids of models a previous fetch knew and the API no longer lists — no fields invented below the real layers, the row kept alive with a "no longer in the APIs" mark. The user layer also fixes the order, so the cap (128, the same limit the fleet file itself enforces) can never cut a model the user declared. Discovery proposes; the only writes to the fleet file are the operator's own, in the editor.
- **A key-less public catalog backs the engines that have a mapping.** A snapshot of the models.dev catalog is cached on disk with its own 24-hour TTL and joins the merge below the provider API through an explicit, tested provider and model-id mapping. Providers without a mapping — local runtimes, login accounts, custom gateways on unknown hosts — get no public layer at all: a missing mapping means no data, never a guess. The snapshot is fetched without credentials. On error or timeout the fallback chain is the last good cached value first (marked stale, with the reason shown), then the built-in backup catalog; when neither exists the answer says so.
- **Models that disappear stay visible one fetch longer, and a missing field can be confirmed once.** The previous listing is read as history — never served as the answer — to compute what the APIs dropped; the cache stores only the fresh listing, so the delta exhausts on the next fetch. When the engine's active model lacks a field the engine depends on, a dialog names what is missing, pre-fills the internal catalog's proposal (a proposal only: it never joins the merge, confirming is what makes it a value) and offers confirm, change or leave-empty: confirming writes a user declaration with top precedence, leaving empty writes nothing, and the dialog does not reopen on its own for the same defect — a button keeps the way in, and the strings exist in the panel's languages.
- **Cache, TTL and refresh follow one contract on both layers.** The per-engine disk cache under the NexusCrew home (private directory, atomic rename) is keyed by the declared engine id and carries an endpoint fingerprint — a truncated hash of the normalized base URL, the URL only — so two custom engines of the same client never share a listing, and a listing fetched from another endpoint is neither served nor kept as last-good after the engine's endpoint changed; records from the older layout are ignored, not deleted. The TTL follows the endpoint, not the caller: one minute for local runtimes, twelve hours for hosted listings, one day for the public snapshot. Only successful fetches are cached — failures never poison the file — and a successful empty listing is a valid result: a provider that dropped every model replaces the previous listing instead of serving it forever. A forced refresh (`noCache`) means one thing on both the API and the public-catalog layer: the cached value is never served as the answer, nothing is written, and on error the fallback is the backup, not yesterday's file — the only cached value still used is the API history above. The request deadline stays armed until the JSON body has been parsed, not only until the headers arrive; and the user's explicit `reasoning: false` survives the view: an API that answers true does not override the fleet file's declared false.
- **Engines that log in on their own stay out of HTTP discovery, and the limit is stated.** A client that owns its own login — the native OpenCode client — has no HTTP endpoint for this server to read, and the discovery answers not-supported for it; custom engines of the same clients with an OpenAI- or Anthropic-compatible endpoint do participate. A listing through the client's own CLI would be separate work and is not promised here.
- **Test maintenance.** The test runner's real-home guard now watches the destination of copy and rename operations too, the harness that copies the runner carries the guard with it, two discovery tests no longer demand a real tmux server, and the file-panel tests no longer depend on where the wall clock falls around midnight. No product behavior changes.

## 0.9.74 — 2026-10-18

- **Standard engines come in one fixed order, everywhere.** The standard clients now have a declared order that drives what the API, the panel and the MCP tools serve: engines are grouped under their client, clients outside the list close it in a stable order, and a new fleet is seeded in that same order. The ordering is applied when the list is served, so no existing fleet file is rewritten and nothing changes on disk.
- **Engine selectors are split into standard and other.** The engine pickers of the cell editor, the import editor, the backup cell remap and the launch sheet render two groups — standard clients first, everything else under "other" — from a flag computed for each engine, never stored. Engine labels are lowercased on the way out, so the panel, the API and the MCP tools show lowercase even for labels written by hand in the fleet file, whose text is never modified.
- **Restoring a backup accepts as many models as the file itself.** The restore path rejected backups declaring more than 64 models per engine while a fleet file is valid up to 128: the restore cap now follows the same limit as the file, and a rejection names the number it enforced.
- **OpenCode joins the standard clients.** A cell can now run OpenCode: it starts in the cell's tmux pane like every other client, the chosen model travels as provider/model (the built-in gateway is prefixed when the id has no slash), the cell's prompt is pre-filled through the client's own prompt flag, and the unsafe policy maps to the client's auto-approve flag. Authentication stays in the operator's hands: NexusCrew never logs in, and never reads or stores OpenCode credentials; the gateway's free models answer even before a login. A per-cell configuration (MCP servers, custom providers) can be handed to the client with its own OPENCODE_CONFIG variable, opt-in per engine. The upgrade does not add OpenCode to existing fleets, and it is not part of a new fleet's defaults: it sits in the catalog and in the standard group, waiting to be added.
- **The test suite no longer leaves processes behind — on Linux, where /proc is readable.** Test runs used to leave tmux servers and detached tunnel supervisors alive after a green run. Every test tmux server now comes from one factory that closes it by pid, and a containment gate at the end of the run enumerates anything left alive that *belongs to that run* — belonging proved by the process environment (HOME or TMPDIR under the run's root), never by where its pidfile happens to sit — closes it by signal and fails the suite. That proof is read again immediately before every signal, the forced SIGKILL included: a process that can no longer be attributed to the run — for example because its environment stops being readable in the meantime — receives no further signal, is reported as an anomaly with its pidfile left in place, and fails the run. The check reads `/proc/<pid>/environ`, so on a platform without /proc, or where it cannot be read, the gate treats an unreadable environment as no proof and fails closed instead of guessing; the containment tests that require a readable environment skip with that reason stated, while the fail-closed path itself is asserted by explicit negative tests. When the gate records an anomaly the run root is KEPT and its path is printed, so the pidfiles it preserved can still be inspected: that root is removed by hand after the analysis, while a run without anomalies still cleans up after itself. A leak can no longer pass unnoticed on Linux, and the limit is stated here instead of being promised away.

## 0.9.73 — 2026-10-16

- **Delivering a file that is already in the outbox no longer duplicates it.** The delivery path (the MCP tool and the `nc-deliver` fallback) stamped and copied every source, including one already sitting in the destination outbox — a file the cell had written there directly, or a delivered copy being resent — leaving a prefixed duplicate next to the original, which the panel showed as two identical rows. When the realpath of the source directory is the realpath of the destination outbox, the existing file is the delivery: nothing is copied, the route answers with the existing name and `already: true`, and the notification still fires. Sources from anywhere else keep today's stamped copy, and historical duplicates are left untouched.
- **The panel marks duplicate display names with «×N».** Rows that show the same name after the panel strips the arrival stamp now carry an «×N» chip next to the name (mobile and desktop), with a readable label in the panel's languages. No row is hidden or merged, and every action keeps using the real on-disk name.

## 0.9.72 — 2026-10-16

- **File downloads from the phone are repeatable.** Saving a file used to click a download anchor that was never attached to the document and to revoke the blob URL immediately after the click, which the phone's download manager can treat as a link that disappeared: the first download worked and the next tap did nothing until the app was restarted. Downloads now go through a shared save helper that attaches the anchor to the page for the click and keeps the URL alive for a minute before revoking it, so the second download works too, with no restart.
- **A failed download says so instead of staying silent — and an error never locks the menu.** A network error while fetching a file used to leave the tap with no feedback at all, and the error of one action used to keep the actions disabled forever. An error is now a visible message that disables nothing: it stays on screen until a new action starts or the list refreshes, and the failed action can be repeated right away from the same "⋯" menu. Actions are disabled only while a request is actually in flight, an informational outcome ("preview not available") no longer disables the buttons, and the diagnostics export saves through the same helper.

## 0.9.71 — 2026-10-15

- **The file panel no longer opens by itself when a file arrives.** Delivering a file used to open the list in the cell's pane on its own, every time. The arrival is now a signal and not a change of view: the folder button in the bar gets a dot for the cell that received it, the dot is cleared when the list is opened, and a list that is already open still refreshes as before. The send notification and the "new files in outbox" badge of the session list are unchanged, and the list itself opens only when the operator opens it.
- **The tunnel tests no longer leave orphaned processes behind.** The two refused-channel supervisor tests stopped the supervisor with SIGKILL, which cannot run its own cleanup — the only place that terminates the fake ssh child, which is not detached and therefore survives its parent. They now stop it with SIGTERM (SIGKILL only as a fallback) and, as a belt, terminate by recorded pid the child the fixture started.

## 0.9.70 — 2026-10-14

- **The file panel is readable on a phone.** The list now takes the full width of the drawer with two-level rows: the file's name on one line, its arrival time and size on the next, instead of a single line that truncated the name. The arrival stamp and the sender's date prefix are stripped from what is displayed, files are grouped under day headers, and a search box filters the list as you type. The actions on a file moved into an actions sheet opened from the row's «⋯» menu, and the destructive one never fires on the first tap: deleting a file asks for a confirmation inside the sheet.
- **A desktop view joins the mobile one.** On a wide screen with a fine pointer the same panel opens as a wide drawer with a columned list — the name is never cut, next to size and arrival — filter pills for all, documents and images, and a detail pane with a preview of text files and images (a PDF is left to the browser's Open); `/` focuses the search and the arrow keys walk the list, Enter opens the actions sheet.
- **Every action keeps using the file's real name.** What the panel shows strips the arrival stamp and the date prefix; what travels in every request — download, preview, delete — is always the original on-disk name, and the actions sheet spells that name out in full before anything is acted on.

## 0.9.68 — 2026-10-14

- **The web terminal no longer goes black on the first mode query from the session.** @xterm/xterm 6.0.0's `requestMode` (the DECRQM handler, `CSI ? Ps $ p` and `CSI Ps $ p`) ships a compiled const-enum emulation that this repo's build pipeline rewrites into an assignment to an identifier nothing declares: in the shipped ES module the first DECRQM written to the terminal throws `ReferenceError: n is not defined`, the write buffer never drains again, and the terminal stops rendering while the WebSocket stays healthy — the black terminal of the phone-hosted cells, seen from any client. The web terminal now registers its own CSI handlers for both DECRQM forms ahead of the defective built-in, answers DECRPM (`Pm=0`, not recognized) over the input channel, and swallows the sequence; a view-only terminal swallows it without answering, like any other input. No published release of @xterm/xterm changes the pattern (latest is 6.0.0; the 6.1.0-beta line still carries it), so the shield lives in the app and the test that pins the rewritten bundle fails loudly the day an upgrade makes it unnecessary.
- **A parser exception can no longer take the output stream down silently.** The writes that carry the channel's output to the terminal go through a guarded helper: an exception is logged to the console, together with what was discarded, instead of escaping into the message handler and leaving a live channel with a terminal that never draws again.
- **A reconnect through a hub-held federated attach no longer leaves the terminal black.** When a client drops without a close frame (a mobile network cut, a killed tab) and reconnects while the hub still holds the upstream websocket, the returning browser's attach frame reached a bridge that was already attached on that websocket and was rejected with close 1002 "already attached", putting the client in a reconnect loop. A duplicate attach for the same session on an already-attached websocket is now an idempotent re-ack (the payload is ignored: no readonly downgrade, no size-policy change, no second pty); a duplicate attach for a different session is still a protocol violation closed with 1002.

## 0.9.67 — 2026-10-10

- **A host-only peer is closed to every legacy door.** The audience gate of 0.9.66 covered the peer-facing protocol only; the older paths that re-enter the local API with the node's own authority did not look at it. They now do, and the owner's view and the trusted peers keep their behaviour.
- **No unauthenticated federated panel route towards, or through, a host-only peer.** The panel route that lets a browser frame load a remote panel without a header is no longer opened for a route that names a host-only peer at any hop, for a request that carries any Authorization header, or for a request that arrived on a reverse (peer-bound) listener; those go through the normal token check. A host-only peer has no panel and no Live host: the panel, its ticket and every Live-host resource towards it are refused, over HTTP and WebSocket.
- **Audience is checked on every hop of the request, not only on the last.** A peer outside the audience can no longer reach a host-only peer through an audience member, and the topology served to an audience member on behalf of an outsider does not list it; the topology answer to a peer is decided again after the fan-out wait, so a grant, an audience or a publication that ended meanwhile removes the leaf, and a reader that was not entitled to a host-only peer when it asked is not handed it because the publication ended during the wait (the same holds for the local topology, the Live host and the audio dispatcher).
- **What a host-only peer answers cannot act on the origin of the app.** HTTP answers (the routes and the legacy `/node/<name>` proxy) lose their cookies, `Clear-Site-Data`, CSP and the headers that redirect (`Location`, `Content-Location`, `Refresh`), and are served with `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff`; any 3xx is refused with a 502, so a browser can no longer repeat the owner's call somewhere else with the owner's Authorization, and the app itself no longer follows redirects on a call that goes through a peer (remote API calls from the web app, `/api/route/*` and `/node/*`, to any peer, trusted or not): no API of this server redirects, so nothing changes in normal operation, while a peer that answers with a redirect gets an error instead of having the owner's Authorization replayed. WebSocket upgrade answers (the federated route and `/node/<name>/ws`) are passed along only when the first status is a `101`; the head is read the way the most lenient parser would read it (bare line feeds, folded lines, odd header names), cookies, `Clear-Site-Data` and CSP are dropped from it, anything malformed, interim or not a `101` is refused, and the frames that follow are untouched. No CSP or `nosniff` is added to a WebSocket head (a `101` has no body). A frame whose route passes through a host-only peer is also sandboxed in an opaque origin (second lock: its panel is refused anyway); the frames of trusted remote cells are unchanged.
- **Open streams towards a host-only peer end on revocation.** Server-sent events, WebSockets and held (detached) terminal attaches are re-checked about once a second against the publication they were opened under (the mode still on, the same audience and generation), the operator grant, the credentials and identity of both peers and the store; a stream whose authorization changed in any of these ways is closed, and a held attach cannot be resumed. Streams already open through a peer when its publication is turned on are closed too (the event streams and terminals that were opened under plain sharing).
- **A federated `/audio/speak` or `/audio/stop` that terminates here is not re-sent to a host-only peer.** The target actually resolved (instance id and every hop of the route) is checked just before the request leaves. Audience members keep their direct route.
- **Live host never designates, queries or bridges to a host-only peer.** A designation recorded before the mode was turned on is unusable and is not shown to a reader outside the audience.
- **Topology, configuration, diagnostics and decks do not name a host-only peer to a federated reader outside its audience.** The reader is identified only by the verified hop proof (HMAC over method, path and chain); a header that does not verify hides the peer. The decision is taken on the final result, after any wait, and covers cached and stale entries, whole diagnostic records and the tiles and windows of a deck that point at the peer; a reader that cannot see those references cannot change or delete the deck either, so it cannot save back the filtered copy it was served.
- **Two opt-ins in the same second no longer collide.** The protected backup taken before each opt-in gets a distinct name when another backup of the same bytes exists, instead of failing the command.
- **Behaviours worth knowing.** An upgrade answer from a host-only peer that is refused shows up as a WebSocket closed with code 4402 on the federated route and as a 502 on `/node/<name>/ws`; a 304 from a host-only peer is answered with a 502 like any 3xx; a refused change to a deck that holds references the reader cannot see says only that the deck cannot be changed from this node; the `Link` header of a host-only peer is not stripped.
- **The 0.9.66 note about older owners is corrected.** An ASK that arrived with an origin cell attested on this node stays dismissible even with an older owner; any other card cannot be dismissed locally and answers `cell-unresolved`.

## 0.9.66 — 2026-10-10

- **An imported ASK from a cell with a custom tmux session can be dismissed on this node.** The local dismissal looked the cell up by decoding the session name, which only works for `cloud-*` names, so an ASK from a session such as `lab-Dev` answered 404 "unknown or invisible ask" although the node holds the grants and the owner publishes the ASK. The owner now publishes, with each ASK of its snapshot, the cell it resolved through its own definitions; this node keeps it (from the snapshot, from the cell-scoped live envelope, or from the attested origin of a pushed ASK), validates it at the authenticated ingress, binds it to the owner and to the generation of the ASK, and uses it before the name. A cell is never guessed from a name, never read from this node's own definitions and never accepted from the request. A card persisted by an older release with no authenticated cell is refused with `cell-unresolved` instead of a generic 404, and an answer in flight or of uncertain delivery still blocks the dismissal. Non-canonical names resolve when the owner runs this release. With an older owner, canonical names decode as before, and an ASK that arrived with an origin cell attested on this node (a legacy card, even with the owner offline) stays dismissible too; any other card cannot be dismissed locally (the node answers `cell-unresolved`).
- **A remote peer can be published one way to your own admin nodes.** `nexuscrew nodes publish-remote <peer> on --audience <instanceId,...>` (and `off`, `status`) makes a peer you reach over your private `-L` tunnel visible and operable to an explicit audience of your operator nodes, while the peer reaches nothing of yours: no peer, no route, no topology, no protocol endpoint but the health probe. It is separate from Share and never restarts SSH, opens a reverse channel or touches the reverse pool.
- **Turning it on zeroes every grant towards the peer in the same save, and widening them is refused while it is on.** Cell scope none; events, node events, files, ASK replies, operator, panel and live host off; `eventsReceive` off. `off` ends the publication and leaves the grants at zero.
- **The topology announces the peer as a leaf, only to the audience.** What the peer reports about its own children is never requested, relayed or cached, and entries cached before the mode was turned on are purged.
- **The store moves to schema 4 only at the opt-in, after a full protected backup.** Older stores keep loading unchanged; a release before 0.9.66 cannot read a schema 4 store, so going back means restoring the backup taken at the opt-in.
- **`nodes inspect` shows the real grants.** It read the peer from a redacted view that carried no access fields, so it printed every grant as off and the peer as unconfigured while `nodes access` and the authorization code saw them granted. The redacted record now carries the grants and the configured marker.
- **The access views show the grants the resource gate applies, also for records from before the grants were configured.** `nodes inspect`, `nodes access` and the node lists of Settings printed an all-denied vector for any record without the `accessConfigured` marker, while the gate reads the stored values and ignores the marker: a legacy record with `eventsAccess` and no marker read "unconfigured, off" and was granted. The views now show the real vector (seven flags and the cell scope) and keep the label and the configured flag as provenance; `nodes inspect` adds a note for a record that is not configured. What is granted does not change, and the event stream still requires a configured vector.

## 0.9.65 — 2026-10-09

- **Notifications from a remote node can be cleared locally, one voice or all at once.** Every imported notice offers the same close action asks already have: one request dismisses a single notice or the whole visible set of an owner. The dismissal travels to the owner over the authorized routes and is judged by the origin's view; the owner records it and publishes one `notify-closed` closure per cleared notice, so every receiver empties, including the ones that were not part of the clear. When the owner cannot take it — unreachable, or without the notices surface — the request still succeeds: the node records the intent durably, as pending with a bounded retry or as blocked until the pairing changes, and the record, not the browser, is what keeps the card down. A reload or a restart of the receiving node does not bring a cleared notice back, and once the owner takes the dismissed intent he stops serving those notices himself. "Clear" means the whole visible set of that owner on this node: every notice currently shown for him, cleared in one request inside the owner's per-request budget.
- **A dismissal queue that cannot persist says so.** The queue still honours a cleared notice in memory when the disk refuses the write, but the operator's answer no longer looks like the durable success: queued answers (the single dismiss and the pending/blocked outcomes of clear-all) carry `durable: false` and a `degraded` reason (`queue-write-failed`, `queue-oversize`, `queue-read-failed`, `queue-schema`) when the queue cannot be written or read. The loss is real and now visible: after a restart the cleared card can come back, and the answer warns about it before that happens. A healthy write clears the flag again, and the answer returns to its normal shape.
- **A queue file that cannot be read is never overwritten with a partial list.** When the queue file is unreadable, foreign or oversize at the first read, the node retries the read before any write, merges what the disk holds with the dismissals accepted in the meantime, and replays them in order on top of the disk. The queue keeps its bounds (200 records, 64 KiB, 15 minutes): when it is full the oldest records leave, never the dismissal just accepted. While the disk stays unreadable the answers keep declaring `durable: false` and the reason.
- **A missed closure heals at the next read.** A browser that misses a notice's live closure frame kept the card on screen even after a fresh, complete feed-state read no longer listed the notice. For every owner whose view is fresh and authoritative, the notice panel now reconciles against that read: what the owner no longer serves goes, and a card that arrived while the read was in flight stays. Stale, incomplete or resync-flagged views keep their cards as before.
- **An owner with a full window is no longer refused as incomplete.** A snapshot page cut exactly at its cap (50 notifications, 100 asks) was marked as incomplete on every full page, so a receiving node refused the snapshot of an owner with a full window, imported nothing and never opened the stream. The marker now means that the source had more entries than the page holds; a page exactly at the cap is whole and accepted, and a page over the cap or flagged for resync is still refused.

## 0.9.64 — 2026-10-07

- **The active quick list hides stopped cells.** The active mode keeps only live cells and active degraded rows, regardless of each node's saved all or pinned preference; ordering and pins remain intact.
- **Live has its own directory identity.** A persisted thread registry exposes a reserved Live entry, verifies message labels against the current thread, and removes entries only when the matching thread is gone. The interface shows a Live badge while a thread exists.
- **Public source and packages use neutral examples.** The README no longer includes screenshots, internal work references have been removed from public files, and source and package checks enforce the publication boundary.

## 0.9.63 — 2026-10-07

- **Sidebar node names keep their own row.** The mode filter sits below the node name and aligns to the right, leaving the name readable without changing the node controls.

- **The quick cell list is derived from the main list.** It shows exactly the rows of the main list, in the same mode and order, for every node group. A directly connected hub whose fleet view comes back empty for the connected peer no longer disappears, stopped cells and unreachable nodes stay out of the "active" mode like in the main list, and the node groups are available right away when the list is opened cold from the single view. Rows whose read failed open like they do in the main list.
- **An empty tmux server reads as an empty list.** A tmux server that stays alive with no session answers "no current target" when panes are listed; that reply is now an empty inventory instead of a failed read that made the node vanish from the interface.
- **Asks and notices are recovered while the live channel is disconnected.** A bounded recovery poll (30 seconds, backing off up to 5 minutes) re-reads asks and feed state before the event channel opens and after a disconnection, and stops as soon as it opens again, so a newly accepted ask no longer stays invisible until a reload.

## 0.9.62 — 2026-10-06

- **Desktop cell actions refresh the route they touched.** Kill, visibility toggle, boot preference and the power sheet confirmation used to end with a reference error (a removed polling helper was still called there): the action succeeded on the backend but the sheet showed an error and the list stayed still. They now ask the shared fleet poll to refresh the touched route (same guard and train coalescing as the rest of the reads), covered by a render test on all four actions.
- **The quick cell switcher follows the normal list ordering.** The node groups come in the user-chosen node order (the same preference the decks grid follows) and each group keeps that node's own mode and manual/pinned cell order from the normal list; rows beyond the node's mode stay visible at the end of their group. Cells of a directly connected hub stay selectable and open even while that node's reads are unverified: opening follows the normal list (no fresh-verification requirement), with the server answering the real state. A local dismissal recorded while the owner is reachable is never queued back to the owner even with asymmetric grants (sync stays blocked without the reply grant).
- **The federated-ask close button always works on the viewing node.** Removing a card is a local intent and no longer requires the owner to be unreachable or to grant anything: the capability offers the local dismissal for any visible, quiet ask, the dismiss endpoint persists it durably on the receiving node without the former "owner channel availability" refusal (sync stays `blocked` without the reply grant — removing is not answering), and the close button stays enabled with reachable owners, older owner versions and missing grants. A locally dismissed card stays hidden across reloads and snapshots, while a newer generation of the same ask comes back; the owner-side alerts, feed watermark and owner closures are untouched, and a remote grant still dismisses on the owner as before.

## 0.9.61 — 2026-10-06

- **Fix startup crash when no explicit home is configured.** The owner question scope and the Fleet runtime now derive the fleet definitions path from one canonical helper, so a missing cfg.home falls back to os.homedir() like every other server path.
- **Files panel close button now uses the shared close style.** The outbox/inbox list close button matches the asks panel: shared class, 16px icon and a native `type=button`, with the accessibility attributes and the 40px touch target preserved and pinned by a test.

## 0.9.60 — 2026-10-06

- **Managed Codex cells keep their own identity on every platform.** Legacy launches isolate supported Codex and Codex-VL clients from a shared daemon and preserve the cell's MCP context. Conflicting identity overrides and unavailable authority are refused with an actionable update message; verified authority launches retain their existing behavior.
- **New questions remain distinct and alert once per generation.** Push notifications carry an owner-qualified question tag, and fan-out and event-feed deliveries share bounded alert admission. Replayed questions do not repeat the alert, while delivery responses retain compatibility and report channel outcomes.
- **Question cards follow authoritative owner views.** Correlated notifications do not add a second card or voice alert. Reconnects refresh the panel, stale reads preserve newer live questions, and generation-qualified closures cannot remove a replacement question.
- **Locally defined sessions retain question permissions regardless of their prefix or activity.** Capability checks, event feeds and snapshots use an exact, unique Fleet session mapping before the legacy codec. Unavailable or invalid enabled Fleet definitions fail closed, and snapshots return an error instead of certifying an empty view; disabled Fleet retains legacy resolution.
- **Fleet polling does less repeated work.** Visible panels share polling requests, hidden views suspend their polling, session reads coalesce within a bounded window, and validated definition and credential reads reuse bounded caches while preserving invalidation checks.
- **Frontend tests wait for asynchronous controls to appear.** Question relay and cell switching checks retain their original assertions without racing capability reads.

## 0.9.59 — 2026-10-05

- Delayed question events retain the original question generation separately from their emission time. Local dismissal follows the current visible generation, refuses conflicting views, and preserves historical aliases. Imported closure events identify the owner question while mixed-node clients can still resolve older alias-only closures.

- Imported questions can be dismissed locally while their owner is unavailable. Cards offer an explicit local action after capability checks, remain visible on errors, and distinguish pending origin closure from unauthorized remote closure. Local dismissals survive restarts and feed refreshes, and synchronize with the owner through authorized routes using generation checks, bounded retries, and durable history. Retry bindings use public pairing rotation counters rather than credential hashes.
- **VL nodes no longer blink away when their owner read fails.** The sidebar keeps the last known VL directory per owner, republished on every update and marked as not verified; entries survive skipped or failed reads and owners that temporarily drop out of the topology, within the same grace window used for owners. A confirmed read — even an empty one — replaces the cached entry for that owner alone, and a token or instance change drops it. Cache writes, publications, backoff successes and backoff failures are all scoped to the route's current owner: a late reply from a superseded owner (or from a route whose owner is no longer identifiable) touches neither the cache nor the backoff.

## 0.9.58 — 2026-10-03

- **Reply to questions across connected hubs.** Replies and dismissals follow the question's owner through the network. Reply availability is checked separately from the notification feed, and an uncertain reply can be verified before another is sent.
- **Interrupted event feeds recover without keeping a slot blocked.** Disconnections invalidate the cursor, owner retries retain their backoff, and health, snapshot and error-body reads have a deadline. Snapshot validation errors remain visible until a valid snapshot heals them.
- **Admin access presets enable event reception.** Existing admin peers are migrated once; later choices to turn reception off are preserved.
- **Codex on Termux keeps the active cell's MCP context.** Supported clients launch without reusing a shared daemon. Capability probes are cached while the binary is unchanged, and transient probe failures can be retried.
- **Nodes in backoff finish their pending indicator.** A skipped roster read no longer leaves discovery placeholders marked as requests still in progress.

- **Federated questions and their closures go only to admin peers.** Every hub checks its own next hop; user, host and custom peers keep questions local.
- **Slow reverse links get a bounded opportunity to answer.** Owner actions share one total deadline and reuse a verified reverse slot briefly, while channel changes and failed forwarding invalidate it.

- **Question replies to managed cells are submitted with one Enter.** Replies use the same submission as cell messages, including Codex composer handling. An uncertain delivery blocks automatic retries until it is explicitly reconciled; text already in the composer may be submitted with the reply. Manual tmux sessions retain paste-only delivery.

## 0.9.57 — 2026-10-03

- **The node list no longer flickers for nodes reached through a hub.**

## 0.9.56 — 2026-10-03

- **Le opzioni accettano il valore separato da uno spazio.** Comandi come `nodes edit --access-role user` ora funzionano; se manca il valore, il messaggio indica chiaramente quale opzione lo richiede.
- **I deck in alto seguono l'ordine della lista.** La barra dei deck rispetta l'ordine dei nodi e delle celle scelto nella lista.
- **Un aggiornamento lento non mette più un deck offline.** Il badge «in ritardo» segnala un aggiornamento che tarda ad arrivare; il deck risulta offline solo quando il nodo è giù.
- **Le liste dei nodi non si bloccano su un nodo lento o spento.** Le letture hanno un tempo massimo e ogni risposta aggiorna la lista appena arriva, senza aspettare le altre.

## 0.9.55 — 2026-10-02

Grazie a @sadoc1184-droid per le PR #7, #8 e #10.

- **Pannello file: ogni riga ha il suo scaricamento.** (PR #8) Il pannello dei file della cella mostra il tasto di scaricamento sulla riga del file, con la navigazione delle cartelle su una sola riga e i colori del tema: prima si poteva solo caricare, non scaricare un singolo file.
- **L'intestazione della home non si sovrappone più al testo.** (PR #10) Il titolo e il sottotitolo hanno la loro colonna accanto ai tasti: su schermo stretto il testo non finisce più sotto i bottoni e non viene tagliato.
- **La barra della vista singola ha i tasti «cartella» e «tastiera» visibili di default.** (PR #7, adattata alle nostre decisioni) La cartella usa l'icona disegnata nuova; il menu ⋯ resta per intero con tutti i suoi sottomenu e dalla barra non si toglie niente. AI Desktop è spenta di default. Cartella, tastiera e AI Desktop hanno ciascuno il suo interruttore in Impostazioni › input, e il renderer GPU si sceglie in Impostazioni › sistema. Un valore già salvato resta come l'operatore l'ha lasciato.
- **Niente più «+» in fondo alla lista delle celle.** Il tasto fisso in basso a destra è stato tolto: aggiungere una cella resta possibile da Impostazioni › fleet e, su desktop, dal «+ Nuovo» della barra laterale.
- **Tasti più grandi e leggibili.** Con il testo di sistema ingrandito o lo zoom del browser al 200% le icone della barra e delle intestazioni non escono più dallo schermo: vanno a capo e restano toccabili.
- **Il tasto «seconda finestra» mostra la sua icona.** (PR #7) Il bottone che affianca una cella al lato B non è più un quadrato pieno: il disegno si vede anche nello stato attivo.
- **L'aggiornamento automatico è spento di default**: si accende da Impostazioni o con `nexuscrew autoupdate on`.

## 0.9.54 — 2026-10-01

- **Il proxy federato non crolla più quando la porta del tunnel rifiuta la connessione.** Il listener degli errori sull'upstream federato viene registrato prima del connect: un rifiuto sulla porta del tunnel viene gestito come errore di connessione invece di propagarsi come eccezione non catturata e abbattere il processo.
- **Un config.json illeggibile non viene più riscritto.** Se la configurazione non si legge, il nodo non riparte da un oggetto vuoto: prima il fallback perdeva `autoUpdate` e `wizardDone` e il wizard si riapriva come al primo avvio. Ora la scrittura è fail-closed come quella di `fleet.json` e l'illeggibilità viene riportata per quello che è — una categoria di errore — invece del messaggio del parser.
- **Impostazioni, `autoupdate off` e identity rifiutano con un errore chiaro invece di perdere le chiavi.** Le tre operazioni verificano prima di scrivere: quando la configurazione non è in condizione di essere aggiornata rispondono con il motivo, senza cancellare o corrompere le chiavi esistenti.
- **L'avviso non riporta mai il contenuto del file.** Quando una scrittura fallisce, il messaggio nomina il file e il motivo, senza incollarne il contenuto.

## 0.9.53 — 2026-09-30

- **Telefono: le preferenze non si perdono più quando il browser le dimentica.** Pin, ordine delle celle e viste si sincronizzano sul nodo, per dispositivo: un telefono ritrova la sua disposizione anche dopo che lo storage del browser è stato svuotato. Il link di `show` porta l'identificativo del dispositivo; al primo uso il nodo ne emette uno. Una copia vuota non sostituisce mai una copia piena, un ripristino fallito viene riportato per quello che è e il nodo conserva la sua versione per ritentare al giro successivo. In Impostazioni c'è il diario delle ultime scritture (con copia e pulizia) e lo stato della memoria; l'app chiede al browser la memoria persistente, registra l'esito e ritenta un rifiuto al massimo una volta al giorno. I file di esportazione e importazione contengono solo pin, ordine e viste, mai il token.
- **L'ordine della lista segue il nodo, non il suo nome.** Pin, ordine e viste sono legati all'identità del nodo, non al nome: rinominare un nodo non li orfana più. Un valore salvato illeggibile si conserva invece di cadere nel default, e il default non lo sovrascrive (la copia grezza va in un campo a parte e l'evento finisce nel diario). Uno spostamento non cancella più le chiavi non visibili in quel momento: con una lista parziale un solo spostamento non rimette in fondo le celle o i nodi nascosti. Il riordino è bloccato mentre la lista è incompleta, con un avviso che dice perché. Quando il fleet non risponde a un avvio fresco, l'ultima lista buona resta come elenco non live, così le celle spente non spariscono dal roster.
- **Le domande chiuse non ricompaiono più tra nodi.** Un'ask chiusa dall'owner ricompariva perché la view del feed non conservava memoria dello scarto: ora la tiene, con scadenza ed epoca della view, e la applica sia unendo lo stream sia allo snapshot locale; la X non è più muta e un dismiss fallito mostra la causa. Lo stream federato inoltrato non viene più trattato come una richiesta ferma: il timeout iniziale è separato dal watchdog di inattività che chiude uno stream muto, e il 504 dei GET normali resta com'era.
- **Lo store delle domande illeggibile non produce più un elenco vuoto autorevole.** Se gli asks non si leggono, lo snapshot risponde 503 ritentabile invece di un elenco vuoto presentato come veritiero; un file malformato (virgola finale, JSON non a oggetto, `asks` non array) non viene mai sovrascritto con uno vuoto e le mutazioni rifiutano finché il file non è riparato, così le domande aperte non si perdono. La chiusura federata su uno store illeggibile risponde 503 ritentabile, perché la coda riprovi dopo la riparazione invece di considerare la chiusura conclusa. Un fd aperto non resta più appeso quando una guardia rifiuta il file dopo l'apertura.
- **La card di una domanda resta gestibile anche a feed esaurito.** Quando i tentativi di sincronizzazione dello snapshot si esauriscono, la view non resta congelata: un cooldown a gradini cresce a ogni esaurimento, paga un tentativo fresco a ogni scadenza e torna al primo gradino dopo un frame sano; un dismiss confermato dall'owner chiude la card subito, stream o non stream. Un tentativo di recupero fallito riarma il cooldown al gradino successivo, così il poll non ripete lo snapshot a ogni tick. Con la view non aggiornata la card avvisa che il feed non è attivo anche quando la risposta è concessa, e la X dice che lo scarto parte comunque via relay diretto.
- **Porta occupata: il messaggio dice la porta e l'azione.** Il nodo non si sposta più di porta da solo: una porta occupata aspetta l'orfano del nodo o fallisce con un messaggio che nomina la porta e dice cosa fare (liberala, o sceglierne un'altra con `nexuscrew init --port <N>`), in italiano, inglese e spagnolo. Il `show` non riscrive più la config quando la sonda della porta va in timeout.
- **Aggiornamento automatico più sicuro.** npm è lanciato con il node del daemon, così un node diverso nel PATH non installa in un altro albero; un preflight verifica il prefix e che il root globale di npm punti al pacchetto in esecuzione; la versione installata è letta dal path eseguito. Dopo il riavvio la versione in esecuzione è confrontata con il target (e uno `started:false` è un errore, a meno che il processo non giri già la versione attesa); una versione che non è stata presa viene bloccata, gli install automatici sono limitati a due per versione nelle 24 ore e uno all'ora, e il primo controllo dopo uno start aspetta il resto dell'intervallo invece di partire subito. Lo start e il riavvio sono serializzati su un lock condiviso, così due avviatori non si ammazzano a vicenda il nodo fresco.
- **Login: il token digitato non raggiunge lo storage a ogni tasto.** Il token entra nello stato dell'app e nello storage solo su «ok» o Invio; prima ogni tasto lo scriveva e la schermata spariva al primo carattere, perdendo un token inserito a mano a ogni riapertura. «Ricorda su questo dispositivo» è di default sui touch. Un 401 dal nodo locale, mai da una rotta federata o da un timeout, riapre il prompt con il motivo lasciando pin e ordine intatti.
- **Banner di aggiornamento dentro lo schermo.** Il banner non esce più dallo schermo sui telefoni stretti: è largo al massimo quanto lo schermo, va a capo e i suoi tasti non si restringono.

## 0.9.52 — 2026-09-29

- **Telefono: CTRL e ALT non chiudono più la tastiera.** Toccandoli la tastiera si apre se era chiusa e resta aperta se lo era già; gli altri tasti della barra e la preferenza di tenerla chiusa non cambiano.
- **Telefono: CTRL e ALT si combinano con quello che digiti.** Con CTRL armato il primo carattere diventa il carattere di controllo (`c` → ^C), con ALT armato parte ESC seguito dal carattere, con entrambi ESC più il carattere di controllo. Dopo quel carattere si disarmano entrambi; parole intere e testo da tastiera con predizione escono invariati.
- **Telefono: incollare con CTRL o ALT armati incolla il testo così com'è.** Prima l'incolla veniva trattata come digitazione e il testo usciva alterato; ora resta letterale e l'armamento rimane. Un tasto digitato subito dopo l'incolla torna una digitazione normale.
- Corretto: le celle mostrate in griglia o in anteprima non lanciano più un errore quando ALT è armato.
- Pacchetto: la verifica del contenuto prima della pubblicazione riconosce anche il formato di `npm pack --json` di npm 12 e respinge le sigle di lavoro interno nei file pubblicati.

## 0.9.51 — 2026-09-27

- **Mobile: la maniglia della doppia vista segue il dito.** Il confine tra le due celle si muove come lo trascini, senza inversione di verso.
- **Mobile: la doppia vista si usa anche con il telefono in orizzontale.** Ruotando, le due celle si affiancano sinistra/destra con la maniglia verticale e ogni disposizione ricorda le sue proporzioni; se la cella più stretta scende sotto ~40 colonne al font corrente si vede solo quella col focus — l'altra resta montata e nascosta, con il tasto per passarle — e il tasto di scambio diventa ⇆. Nessun terminale viene ricreato ruotando o cambiando disposizione.
- **Desktop: spostare e ridimensionare le finestre non è più rozzo.** Il bordo tra due finestre segue il mouse, cambiano solo le due vicine, le misure del terminale compaiono mentre trascini e si aggancia a un terzo, metà e due terzi (Alt per non agganciare); doppio clic sulla maniglia per dividere a metà. Per spostare una finestra c'è una copia che segue il mouse e, sulla finestra di arrivo, il centro la scambia di posto; Esc annulla.
- **Desktop: finestre staccate.** Il tastino nella barra del titolo stacca una finestra dalla griglia e la fa flottare sopra le altre: si sposta dal titolo, si ridimensiona da bordi e angolo, si aggancia ai bordi dello schermo e alle altre finestre, si riduce e si rimette nella griglia. Staccata, la finestra dà le sue misure alla sessione: per questo il terminale si ricollega una volta quando la stacchi e una quando la riattacchi; spostarla, ridimensionarla o passare da una finestra all'altra non lo ricollega.
- Le finestre staccate si salvano nel deck accanto alla griglia: un nodo o un client di versione precedente che salva quel deck vede la griglia e non le cancella. Unico limite: su un deck che appartiene a un nodo non ancora aggiornato le finestre staccate non si salvano (la griglia sì, intatta) e al ricaricamento tornano nella griglia. Se un client di versione precedente rimette nella griglia una sessione che nel deck è staccata, vince la griglia: la copia staccata si scarta e il deck resta valido. Aggiorna anche i nodi che possiedono deck condivisi.

## 0.9.50 — 2026-09-27

- **Nome del dispositivo: si prende dal nome dell'host e, quando l'host non ne ha uno (per esempio Android, dove è "localhost"), lo chiede nel primo avvio o al primo accesso; resta salvato, compare nella vista locale e nei nuovi collegamenti. I nodi già collegati non cambiano nome.**

## 0.9.49 — 2026-09-27

- **Desktop: l'esito dell'avvio o riavvio di una cella non resta più fisso in rosso nella barra dei deck: compare su una riga sua sotto la barra e sparisce dopo 10 secondi; gli errori veri restano nel foglio della cella finché non lo chiudi.**

## 0.9.48 — 2026-09-27

- **Telefono: tasto cartella nella barra in alto (tra lo zoom e il menu ⋯) per aprire i file della cella; si accende e si spegne dal menu ⋯ → Cell files e resta finché è acceso.**
- Contiene la correzione della 0.9.47 (mai pubblicata): il terminale non si svuota più a ogni aggiornamento.

## 0.9.47 — 2026-09-27

- **Corretto: nella 0.9.46 il terminale della cella si svuotava e si ridisegnava di continuo.**
- La callback dei file passata al terminale veniva ricreata a ogni render e, essendo tra le dipendenze dell'effetto di connessione, faceva ripartire il socket a ogni ciclo di aggiornamento. Ora è stabile; un test con spia su connessioni e istanze del terminale verifica che re-render consecutivi non ricostruiscono nulla.

## 0.9.46 — 2026-09-27

- **Doppia vista su telefono: una seconda cella sotto quella aperta, affiancata dalla lista rapida con un tasto; la barra scrive nella cella col focus.**

## 0.9.45 — 2026-09-24

- **The start and stop window cannot hang any more.** A start or a stop had no client-side deadline: a slow node kept the sheet busy with its buttons disabled, and the only way out was to reload the page. The action now has a 60-second cap, **Cancel** stays active while it works, and the primary button says what it is doing — "starting…" or "stopping…" — so the state of the action is never ambiguous. When the cap expires the sheet closes and the outcome arrives as a notice, because the server may still be completing the start and the roster tells the truth a moment later. (commits 6e8cdb2, 0f82958)
- **A cell that is already running is not an error.** Starting a cell that was up answered with a conflict the sheet presented as a failure, with the buttons disabled, while the cell was simply already there. That answer now closes the sheet with a notice saying the cell is already running. A stop on a cell that is already down was never an error, and it is not treated as one. (commit e682efc)
- **A slow start on a remote node is reported as in progress, not as a failure.** The federated proxy answered the same way for a node it cannot reach and for one that is answering slowly, so a remote node that took longer than the proxy budget looked dead. The waiting case now carries its own cause and reaches the operator as a start in progress to be checked, while a genuinely unreachable node stays an error. (commit e682efc)
- **Outcome notices stay visible.** The notices reporting a degraded or failed outcome were written to a surface that the following refresh cleared about a hundred milliseconds later, so they were never actually read. They now live on their own notice surface with a ten-second life, independent of the refresh, and the notices that already existed use it too. (commits 806e5f6, a2117e8)
- **One behaviour wherever the action is offered.** The start and stop flow is a single shared handler for the mobile roster, the desktop sidebar and Settings → Fleet, which used to duplicate the confirmation three times; the settings sheet no longer waits for a refresh before closing after a successful start. (commits 0f82958, f87f515)

## 0.9.44 — 2026-09-24

- **The documentation says what the runtime does.** The adapter list in the README and in the Fleet guide now names every engine a clean installation ships — Grok and VL are in the catalog and were missing from that list, so a new user had no way to learn they existed. The tmux version stops being a requirement nobody verifies: `doctor` checks that tmux is present, not which version it is, and the guide now says that instead of promising a check that does not run. The skills table also gains the one skill the package carries that the table did not mention. (commits 951ebc1, a58893b)
- **The activity hooks state their own limit.** Hooks are installed only on the CLI versions that have been verified against them; on any other version no hook is injected and the cell runs without them. That was the behaviour in the code and nowhere in the guides, so an operator on a newer client would have lost the hooks without a line saying why. (commit 951ebc1)
- **The Live lease tools are documented.** The MCP guide listed twenty of the twenty-three tools the bridge exposes: the three that keep a cell registered with the node's Live lease now have their place — the one that can answer "pending" while the supervisor has not tracked the cell yet, the one that renews a registration that is still live, and the one that resumes the same incarnation from a recently expired proof — with the difference between them stated rather than left to the reader. (commit 951ebc1)
- **`nexuscrew help` lists the runtime commands too.** `serve`, `mcp`, `fleet-boot` and `identity provision` were reachable and invisible: the help omitted them on purpose, which left an operator unable to discover the commands their own service manager was running. They now appear under their own heading, apart from the public ones, with their behaviour taken from the commands themselves, and a test asserts they stay there. (commit 951ebc1)
- **The skills describe the runtime they ship with.** The capability tables gain what was missing — the VL micro-device tools, the spoken-alert controls and the Live lease tools in the entry-point skill — the agent skill gains the helper-path recipe and the lease guide, CellForge gains the real engine cap and the built-in capability set, and the AI-desktop skill states the Docker host requirement and the boundary of what happens without Docker. The companion manifest's primary tool names follow the skills again. (commits f8130c2, ba648e2, 65df947, 7e86691, 3ddbb27)
- **Two internal design contracts no longer reach the public repository.** The statusline telemetry note and the identity verify-channel contract stay in the working repository, where they are useful to whoever reads the code, and are excluded from the public tree by the same list that already keeps planning documents out; a stale release note from an early version is gone. Nothing about the product changes — the published tree simply stops carrying work documents. (commits a58893b, 763fe06)

## 0.9.43 — 2026-09-24

- **On the phone, the first tap previews a cell and the second opens it.** A tap on a row now shows that cell's stream in the upper half of the screen, read-only and in the same font as the main terminal, and the preview's − and + move that one value; the second tap on the same row opens the cell, after a fresh re-read that still refuses a cell which died between the two taps. Rows have a fixed height and clip what is inside them, so a long name, both badges and the telemetry stay within their own row and a tap cannot land on the row below any more; a cell states **one** condition instead of showing two at once, and the node name rises once into the group header instead of repeating on every row. The dot only reports the state — looking live is the row's first tap, and the preview replaces it on this surface. A scroll is not a tap, and a gesture that is cancelled, started by a second finger, or dragged past its threshold neither selects nor opens, while Enter and Space keep working as the keyboard activation. The selection dies with its row: a cell that disappears, stops, or leaves the active filter closes the preview, and when it comes back it must be selected again rather than reopening on its own. (commits f0c0638, 20f6fea, 2dd71d0, 9678c34, 48c66ae, 1a22171, 73e218e)
- **The mobile top bar keeps the zoom controls and gathers the rest into one menu.** The keyboard, files, panel and renderer switches leave the bar and move into the ⋯ menu, which is the same actions menu the cell rows already use, in its two existing shells — the bottom sheet on the phone and the anchored popover on the desktop: no second menu to learn, and the panel entry appears only for a cell that publishes one. The centre of the bar now carries both the engine and the state, and its subtitle truncates instead of sliding under the buttons on a narrow screen. (commit f0c0638)
- **A federated question that cannot be answered now says which of the two reasons it is.** The read-only card showed one message even when the cause was not the grant but a missing feed of the owner's node — the card had arrived over push while the subscription was never activated — so the button that was offered could not have fixed anything. The state of that view is now kept next to the grants: without it the card says to enable reception, with a live view and a denied grant the message stays what it was. Permissions are unchanged; only the text is. (commit 3b06b91)
- **codex-vl 0.156.1 is accepted by the cell hooks guard.** The fork's binary after the upstream merge reports itself as 0.156.1, and the table of proven versions admits it next to 0.155.1, with a test that covers acceptance and refusal — trust stays per exact hash, never per prefix, so any other version is still turned away. (commit b544f4f)

## 0.9.42 — 2026-09-23

- **A cell that has finished stays "stopped" instead of turning unverified.** The expiry window applied to every state, so a cell whose turn had ended more than five minutes earlier fell back to "unverified": the UI showed an uncertain cell while it was simply stopped, with the right generation. Expiry exists for one case only — a turn interrupted with Ctrl-C emits no event and would stay "working" forever — and it no longer applies to "stopped", a state that stays true and that the process ending already invalidates. (commit 3594905)
- **A "stopped" state no longer outlives what should invalidate it.** Three cases the removed expiry had been hiding: an internal restart happens inside the same launch, so the generation does not change — the supervisor now declares the client's exit before every return, and that reads as "unverified", never "stopped", while the client is dead or backing off; an activity file that carries no generation is not bound to any launch and is discarded once a launch publishes one; and if a launch cannot publish its generation, no hooks are injected for it — a state nobody can invalidate is more honestly reported as unverified, with a log line saying why. (commit 700816d)
- **A client's exit wins over timestamp order, and a discarded write says so.** A stop event whose timestamp sat inside the reader's future tolerance stayed published after the client had died: the exit carried an older timestamp, the writer discarded it while still returning success, and the view kept saying "stopped" over a dead client. The exit is authoritative now — it is republished right after the state it invalidates, never into the future the reader rejects, and the reading becomes "unverified" — and any other discarded event returns a failure, so the caller can tell "your event is not in the store" from "done". An event arriving after the exit renews the state: the exit invalidates the past, not the future. (commit 5846c0e)
- **Turn state is published for codex cells too, and only where the hook is trusted.** Codex cells published no turn state at all, so the UI showed them as unverified: true, but it was information that could be had. They now use codex's own hook system, under one extra constraint — a hook passed on the command line is not trusted until its hash appears in the client's hook state, otherwise the client opens a review dialog and the cell stalls on a question nobody sees. The hash is computed the way the client expects it (of the canonical JSON of a normalized identity, not of the command text), the hook table travels inline, interruption is part of the event matrix, and the events, the writer and the format are the same as for Claude cells, with the user's own hooks untouched. Hooks are injected only on proven versions, and the gate runs the binary the cell actually resolves rather than the one on the process path, with a short time cap: where the trust key cannot be proven (Windows, Termux) nothing is injected and the cell stays unverified with a log line, which costs less than a cell stuck on a dialog. (commits 119fa86, 250d469, ed4fe2d, 91ad9f0)
- **A stale answer can no longer overwrite a fresh one in the desktop rail.** The desktop poll runs every four seconds while a federated read may take up to eight, so two rounds stayed in flight together and the older answer could land last, rolling the cell list back to a superseded outcome. A round already in flight now makes the tick skip, a superseded outcome is never applied, the guard is invalidated when the effect is cleaned up and re-checked before every write, and every request carries a time cap below the poll period — **including the body**, which used to be uncovered because the timer stopped when the headers arrived: a body that does not arrive within the cap is a failed read, not an empty answer. A failed local read is also declared to the roster instead of being presented as authoritative. (commits 8051fd6, b62d204, f00b233, fef0908)
- **The AI desktop switch governs the container and the button that opens it.** The panel button that opened a blank page was a switch with no wire: the panel existed even with its container stopped, and the proxy's 502 reached the frame as an empty page that reported itself as loaded. The container is now commanded without a shell (argument vector, fixed name, time cap, outcome always reported), an explicit key rules, and a switch nobody has ever touched loses nothing — the default is derived from the container only where it makes sense, never in the hot status path. Settings gain the switch with the true outcome of the command: the save is not rolled back, so the switch states what is wanted and the badge states whether the world got there. The page served when the panel does not answer announces itself to the window that hosts it, with the trust placed in the receiver — the frame that is actually on screen, its declared origin, the expected type — so the panel moves from "loaded" to "unreachable" with Retry, and a failed start shows the cause instead of being wiped by a reopen that promises the same outcome. "Start" appears only for the local node's desktop panel: a remote cell never starts another node's container. Other people's containers keep the behaviour they had. (commits 79ef96a, 86d148e)
- **One menu for a cell's actions, on every surface.** Assigning or removing the Live host, pinning, booting at startup and watching a cell live are now a single menu with two shells — an anchored popover on the desktop and a sheet from the bottom on the phone — and an action that does not apply (capability missing, cell off, no handler) **is absent**: not a disabled item, an item that is not there, so the menu never promises what it cannot do. (commit da211e2)
- **In the desktop sidebar the row keeps fewer buttons and says more state.** The star and the boot toggle leave the row: a cell keeps the actions menu and the power button, and its state reads at a glance — two lines instead of one clipped, activity in relative form, the new-file badge, a LIVE mark on the cell hosting the stream, the reorder handle only while the pointer or the focus is there. The line naming the Live host becomes a strip, and the outcome of the last command arrives there too. Hovering the status dot raises a small preview of that cell — the same body as the full peek, three sources, stream by default — and the pin turns it into the free window. (commit 1a7985e)
- **On the phone, the cell list and the cell selector follow the same design.** The mobile home adopts the same actions menu and the same strip, and reordering becomes a **mode**: the handles appear when it is switched on, not always. Tapping a row **opens** the cell, and a fresh re-check always comes first — if the read fails the row does not say "off", it says it could not verify, and a verified dead cell remains the only case that can be called no longer active. The dot opens the live stream **directly**: on a phone there is no hover cloud, and looking is not going. The cell selector moves its header to the top, gains the reorder mode, marks "you are here" on the cell being worked in, gets its own actions sheet, and its status line is readable at 12 px — on a switched-off row the dimming no longer drags the status text down with it. A remote cell's preview window reads the sessions of **its own node**, never a locally same-named one. (commits 52ae1af, 22b315c, 9cf0701, 28bb61b, 23f9573, 8a8fe3d, caa9469)
- **A remote row's new-file badge reads its own node's sessions.** The count was read from the **local** sessions: a same-named session on this node attributed its files to the cell of another node, and when no same-named session existed the badge disappeared even with real new files waiting. (commit d63677b)

## 0.9.41 — 2026-09-23

- **Cells show three honest states instead of a guess.** Managed Claude cells now feed a per-cell activity record from real lifecycle hooks, served through `/sessions`: working, stopped, or unverifiable. Where the terminal title proves nothing, the UI says "unverified" instead of inventing idle; expired data downgrades to unverified rather than a fake idle, and a process death invalidates the record instead of freezing it. (commits d319230, e389509, 4490e89, c66acce)
- **Claude cells start their work only with their tools connected.** The bootstrap prompt of every managed Claude engine no longer travels on the command line — where the first turn began before the MCP servers finished connecting and the cell answered without any tool, forever — but through the supervised delivery the Kimi engines already use: the cell composer must be ready (never a login, trust or permission dialog) and the MCP servers materialized for the cell must be connected, read per-server from the client's own connection logs for the current generation only (older generations never unlock a new one). If the connect budget runs out, the cell still starts but visibly degraded, with the pending and failed servers listed instead of a silent partial start. Delivery stays at-most-once per generation, cancellation stops the wait before a respawn, and the Kimi contract is unchanged. (commits 08f6da3, 9a3bbee, 08e7777, 68a6b02, 95cbb86, f73d130)
- **The MCP connection log format is a versioned adapter.** The readiness reader declares the client version it was measured on, reads every line tolerantly (variable schema, malformed rows ignored), and a future client change degrades to a visible pending instead of crashing or guessing. (commit 08f6da3)
- **Grid tiles stay stable while owners answer at different speeds.** Four verified presence states (present, absent, unknown/stale, owner unhealthy) replace the old binary: a tile is recreated only when presence genuinely flips or identity provably changes; an unreadable session list never proves a session ended; the peer cache is bound to the pairing token and generation instead of time, and stale data never enables actions. The roster declares degradation instead of inferring it from a missing field. (commits 3367509, 6199fc7, 914f616, 9d56035, 3b778e5)
- **Codex per-cell profiles are valid on their own, so saving a model works again.** The generated profile copies the minimal transport fields from the user config, so every MCP table in it passes the client's standalone validation that `/model` performs before writing: disabled servers carry only the command or url (never env, args or credentials), on-demand servers keep their full definition, and an unparsable user config now refuses the launch instead of silently granting the whole surface. (commits fd721fc, e628490, 35a4877)
- **Notices from other nodes arrive and can be reviewed calmly.** A federated notify backlog is imported as a consultable, silent list — deduplicated per owner and event, bounded, and never sourced from revoked views — instead of repeated toasts. Ask cards answered from a different node can reconcile uncertain outcomes against the asking node instead of blind-resending, and the ask relay now resolves producers over shared inbound peers. (commits 77d4d7e, d38ebf6, a9586b6, 1f7ef7a)

## 0.9.40 — 2026-09-21

- **Deck rail keeps its order while owners answer at different times.** A background owner refresh used to rebuild the list by appending that owner's decks, so with several owners answering at different moments each group jumped to the end on every answer and the rail visibly reshuffled. The merge now replaces each deck in place (same id, same index), appends only genuinely new decks, and still drops the ones the owner no longer lists.
- **A half-open terminal connection is now noticed by the client itself.** The client sends an application ping on a cadence and, if it sees neither data nor a pong within the silence budget, closes and reconnects instead of waiting for a close that a dead tunnel never sends. The bridge always answers a ping, even on a silent session, without touching the PTY.
- **The terminal stream resumes by sequence.** Output frames are numbered and the bridge keeps a bounded ring per session, so a client that comes back asks for just the missing stretch; when the gap is not covered, it asks for a repaint from the pane instead of being handed a partial delta. No duplicated output.
- **The hub keeps a federated attach alive while the client is away.** Wired into the server (one store per server, its grace and ring size from the config), on a client drop the upstream attach is retained for a grace window and its output is buffered, so a client returning with the same identity (same token fingerprint, same route, same session) resumes the same attach without opening a new one; a different identity, an unknown id or an expired grace opens a new attach. Bounded: at most eight retained attaches, the oldest closed first. If the upstream dies while the client is attached, the client is told at once with the same readable close instead of waiting for the liveness budget. The attach id is 128 random bits per session and node, kept in sessionStorage (never on disk) and carried only in the upgrade query — the proxy never unmasks frames — and the token is compared by fingerprint, never held in clear.
- **Keystrokes typed while the channel is down are queued, not lost.** Input is buffered up to a small cap and delivered in order when the link returns; beyond the cap it is refused explicitly rather than dropped silently. The reconnecting overlay states how much is queued.
- **The reconnecting overlay appears only after a second, and the view is preserved.** A shorter blip no longer makes the terminal flicker; after a repaint the reader keeps their scroll position instead of being pulled to the bottom, and a discreet boundary line marks the restore only when the overlay was actually shown.
- **The terminal parameters are configurable and they act.** Under `terminal` in the server config (per-key merge, exposed by the config API, with documented defaults): `retryBaseMs` and `retryMaxMs` (reconnect backoff), `pingMs` and `deadMs` (liveness and silence budget), `queuedInputBytes` (input queued during a reconnect), `overlayDelayMs` (when the reconnecting overlay appears), `captureLines` (how much the resync repaints from the pane), `outputRingBytes` (the resume ring on the owning node) and `hubGraceMs` (how long the hub retains a federated attach). A value that is missing, non-numeric or not positive falls back to its default, so a bad config degrades to the known behaviour instead of breaking the terminal.

## 0.9.39 — 2026-09-21

- **Deck rail and terminals stay put across topology blips and reconnects.** The owner list and the remote decks are now sticky state: a failed or empty poll never clears them, and an owner missing from a confirmed answer stays in the rail as stale until it is removed explicitly or a long grace expires. The deck refresh keeps the previous data (marked as a late update) instead of emptying the list, and a confirmed answer without the deck — or an explicit refusal — is what removes it. The last good deck list is cached so a page reload does not start from an empty rail.
- **A terminal no longer disappears when its owner becomes unreachable.** The tile keeps the terminal mounted and shows a translucent reconnecting overlay above the intact buffer, so the open content is never destroyed by an availability flip.
- **Resilient terminal stream.** Only auth/ACL/session closes are terminal now (4401/4403/4404); a network drop, a service restart or a clean close reconnects with backoff without clearing the buffer. On reconnect the client asks for a resync and the bridge repaints the screen from a real `tmux capture-pane` (scrollback capped at 2000 lines), so the buffer is never left blank.
- **A dead federated hop is reported instead of silently truncated.** The WebSocket proxy completes the handshake when needed and closes with a readable 4402 instead of leaving the browser with a mute 1006.

## 0.9.38 — 2026-09-21

- **Deck rail: remote decks no longer flicker offline on every refresh; a topology status blip no longer restarts the deck reload.** The periodic reload used to republish every remote deck as unavailable while the background per-owner fetches were still in flight, so the rail cycled offline→online every few seconds; a peer that refuses quickly still degrades, and only its own decks.

## 0.9.37 — 2026-09-20

- **Federated WebSocket attach: a peer that is out of scope, or that has no operator grant, is now closed exactly like a non-existent session (close code 4404) instead of being rejected with a raw HTTP response (which the client saw as 1006).** The refusal is completed as a WebSocket handshake first, so it no longer reveals whether the resource exists. Read-only and transit rejections are unchanged, and a non-upgrade request keeps the previous class refusal.
- **Stability: the vl-node broker poll and the endpoint readiness probe keep their timers referenced while a waiter is pending.** With an unreferenced timer and no other handle, the event loop could drain before the deadline: the promise was never settled and the test file hung. Timers now live at most for their own timeout, and pending broker waiters are settled immediately when the server closes, so shutdown stays prompt.
- **Frontend: aborting a request that has a timeout now cancels the timer and reaches the fetch.** A late response after the timeout is never consumed.
- **CI: the isolated suite log is uploaded as an artifact and its counts summarized on the run page.** The attach smoke tests are skipped with a declared reason when no PTY provider is installed, instead of failing invisibly in a truncated log.
- **Tests: the federation fixtures now grant the operator access they exercise, and two catalog tests are Node 20 compatible.**
- **Imported file notices now carry the file name as body when no caption is given, matching local delivery.** The two paths built the same alert from different code; without a caption the imported one reached the operator with no body while the local one named the file.
- **Deck loading: local decks render immediately; remote owners load in the background with an 8 s federated fetch timeout and per-owner degradation (previous decks marked unavailable, never persisted).** A peer whose tunnel was up-but-mute kept every deck — local ones included — off the screen until the browser gave up, or forever. The federated GET forward now degrades with a 504 after a 10 s peer timeout instead of sitting for 30 s.

## 0.9.36 — 2026-09-20

- **Fleet definitions: capability profiles are now preserved across cell edits (they were dropped or made the file unwritable) and exposed in the definitions view.**

## 0.9.35 — 2026-09-20

- **Federated topology: per-hop budget; slow transitive peers are served from the last good snapshot and marked stale instead of disappearing.** A hub used to answer a topology request only after its whole fan-out completed, so a single slow child pushed the hub's answer past the caller's budget and the caller dropped the entire transitive branch. A peer request now carries its remaining budget, the hub keeps a 500 ms margin for itself, and a child that misses the hop budget is served from the last good snapshot marked `stale` with `lastSeen`; a response that arrives but fails identity binding still drops the branch. Stale owners stay addressable on their cached route in the deck and VL owner lists.
- **Deck tiles: owners missing for a single poll no longer flip to unavailable; hysteresis of 3 polls; stale badge.** A tile whose owner is absent from one topology poll stays alive on the last known route with a discreet stale badge (en/it/es) and only becomes unavailable after 3 consecutive polls without it; when the owner returns the counter resets.
- **Deck layout no longer reflows or re-saves when an owner is temporarily unavailable.** Availability is ephemeral view state: it is never serialized into the saved layout, never written to local storage, and never part of the comparison that decides the autosave, so a flip causes zero saves. The post-conflict reconciliation appends local-only tiles without moving existing ones, so the window order no longer changes on its own; a view-only update can no longer stall the autosave of a real edit, and moving or reshaping a tile no longer clears its offline state.

## 0.9.34 — 2026-09-19

- **Cells can declare the integration surfaces they are allowed to use.** The fleet catalog now reads a closed `capabilities` declaration and optional capability profiles, validates references before a cell is accepted, and reports both the declaration and the effective configuration; undeclared surfaces keep the previous behavior. Invalid or dangling declarations are refused instead of being silently narrowed.
- **Claude cells can get a per-cell MCP allowlist.** Declared MCP access is materialized into a private per-cell configuration that always includes the NexusCrew core server and only the explicitly granted servers, launched with strict configuration mode; unsupported features are reported instead of being granted.
- **Codex cells can get a per-cell profile with disabled servers and skills.** Declared on-demand MCP servers, disabled servers, and omitted tools are written to a private per-cell profile without changing the user configuration; features that cannot be represented safely remain unsupported.
- **A cell launch is refused if its per-cell integration file cannot be written.** Instead of starting the cell with a stale or broader configuration, the launch fails in preflight with a named cause (`MCP_CELL_FILE_UNWRITABLE` or `CAPABILITY_PROFILE_UNWRITABLE`).
- **Stale peers stay listed in the cell directory with `failure: "stale"` and `lastSeen`.** A peer that has not reported recently remains visible as unavailable, so the directory no longer makes a temporarily offline node disappear.

## 0.9.33 — 2026-09-19

- **A declared model can be edited without detaching its engine.** `POST /api/fleet/edit-model` patches the non-identity fields of an existing declaration (`contextWindow`, `label`, `maxTokens`, `reasoning`) with the same validation as the declaration itself; an unknown model answers 404, an unknown or invalid field answers 400, and the engine that resolves the model is left untouched — no reload, no restart. The capability is `edit-model`, and the publish guards now also refuse internal node hostnames in the shipped payload and on the public surface.
- **Node hostnames are no longer publishable.** The payload and public-surface guards now reject the internal node hostnames as whole words (composed forms included) while leaving look-alike words alone, and the guard suite grew to 25 cases covering each name, its extensions, and the fact that test fixtures live outside the shipped package.

## 0.9.32 — 2026-09-19

- **Column widths from another window no longer land on the wrong columns.** When a deck's poll merged a remote layout that had restructured its columns (tiles moved between columns, columns fused or split), a merged column could inherit the width of a local column that no longer existed in that shape — a narrow column could become wide and the widths no longer summed to the layout. A remote column now keeps the locally resized width only when it holds exactly the same set of tiles as a local column; a restructured column keeps the width the other window chose.
- **A closure that reached only some of the peers is retried towards the others.** The retry queue used to take a closure only when *no* peer had received it, so as soon as one peer answered, an unreachable one dropped out of the queue for good — and its copy stayed open, because from that side there is no way to repair it. A closure now enters the queue with the peers that did not answer, a second delivery for the same closure merges the missing peers instead of being discarded, and a retry goes only to those, closing the entry when none is left.
- **An engine now says where its credential came from, and warns when two files disagree.** Every "compatible" source used to look the same, so a key taken from the shell file, from `ai.env` or from `secure/.env` was indistinguishable — and a value in `secure/.env` silently overrides the canonical `ai.env`. The credential's origin is now reported (source, file path, modification time and the first 8 hex characters of the SHA-256 of the value; the value itself is never shown, logged or returned), and when the same variable is defined in more than one file with a *different* value the engine says so instead of looking healthy — including the case where a stale `providers.zsh` overrides the keys files, which is the same fault with the two sides swapped. The doctor gained an `engine credentials` section, and the engine status carries the same information.
- **The credential precedence is written down.** `docs/CONFIGURATION.md` now states the real order — environment, NexusCrew store, `providers.zsh`, the keys files (`ai.env` then `secure/.env`, which wins), legacy file — and the per-engine `credentialSourcePolicy`, which until now existed in the code and in the UI but was documented nowhere.
- **Removing a model now counts the cells that override it.** The "model in use" check looked only at engines, so a cell that pins the model for its own engine did not stop the removal: the engine kept working and the cell was left pointing at a model that no longer existed, which surfaced at the next start. The refusal now names both — the engines and the cells — and the model stays declared.
- **The tmux server probe says when it could not look.** A server that is not running and a probe that was refused (a permission error on the socket, for instance) were reported as the same thing, so a missing answer read as a healthy server. They are now two distinct outcomes, the second naming its cause.
- **An engine with its own endpoint is reported ready only if that endpoint answers.** A managed engine whose address is declared by hand used to be "ready" as soon as its binary and credential were in place: a router that was switched off looked healthy, and the mistake surfaced when the cell failed to start. NexusCrew now asks the address itself (`GET /v1/models`, 1.5 s budget, one probe per engine every 30 s) and says which host and port did not answer; an endpoint that answers with an authentication challenge counts as alive, because whether the key is the right one is the client's business, not this check's.
- **A model can be tested on an engine with its own endpoint.** The model test used to answer "unknown profile" for any engine that is not in the public catalog — exactly the internal routers nobody watches. It now asks the engine's own address: the model is looked up in the endpoint's list, and where the list is absent or empty it falls back to a single-token completion, so "the model is there" and "the model is not there" stay distinguishable. The credential is used where the test runs and never appears in the outcome.
- **Custom engines now list their declared models in the pickers.** A custom profile has no builtin catalog, so the model lists stayed empty even when models were declared for the engine; the engine list now joins the profile catalog with the declared models (for `pi` custom engines the pinned model stays first in the list).

## 0.9.31 — 2026-09-18

- **Deck layout edits survive with several windows open.** A save now rebases and retries instead of failing: the layout is merged per window, an in-flight save is awaited before the next one, a drag that ends with the pointer still down flushes its size, and a rejected save says so in the log instead of losing the change silently.
- **A model in use is refused by the engine that declares it.** Removing a model now compares against the declaring engine's keys, so an unrelated engine sharing the name no longer blocks the removal — and the rejection names the limit it hit.
- **The doctor separates the two tmux preload outcomes.** A missing `LD_PRELOAD` support and a tmux server that is not running are reported as different causes, each with its own remedy.
- **Up to 128 declared models in the fleet catalog (was 64)**; the ceiling is named in the rejection instead of a silent stop.

## 0.9.30 — 2026-09-16

- Internal work references removed from the published package (enforced by the npm payload gate).
- **Paired nodes exchange a federated event feed.** A subscriber opens a snapshot and then a stream per owner, attributed to the node that emitted it: an imported event is re-emitted locally only, so it can never travel back, and what a peer may see follows its granted access instead of what it asks for.
- **A question from another node is answered through a durable receipt.** The receipt is written before the paste, so a crash leaves an uncertain attempt that the operator reconciles explicitly instead of a blind retry: the same request replays the stored outcome, a decision is bound to the generation of the outcomes it was taken on, and a terminal outcome refuses any further paste on every path.
- **Imported notifications ring on the phone, once per event.** A relay with its own queue and alert budget sends the OS alert, keeps a durable per-owner registry so a replay of an already-recorded event or a restart does not ring again within the registry limits (4096 ids over 24 hours); senders remain best-effort, so a single alert per phone is not universally guaranteed (provider dedup and distinct PWA origins are out of contract), and the relay can be turned off per browser.
- **An imported alert opens the question it came from.** The ask correlation travels from its creation to the alert payload, so the notification lands on that question instead of the owner's page alone.
- **An imported file delivery stays inside its cell's alert budget.** The file notice keeps the cell it belongs to on the way in, and it is the same class of alert as a local one.

## 0.9.29 — 2026-09-15

- **The Live host of a node is chosen with an explicit command.** `Use as Live host` and `Remove Live host` sit in the cell menu and in the cell selector: the star is a pin only, and a small indicator shows the current host, so the choice and its outcome stay in sight.
- **A designated Live host that lives on another node is reached through its owner.** The bridge is forwarded to the owner node and its answer — or a named refusal — comes back as it is, with no silent fallback to a local cell; federated bridge calls are rate-limited per sending node.
- **`nexuscrew init` does not restart a service it does not own.** Run from a HOME that does not own the running service it warns and skips the activation instead of restarting someone else's service (`--no-activate` skips the activation on purpose).
- **A federated request whose body was already read is refused by name.** A named 502 at once, instead of waiting 30 seconds for a body that nothing will send.

## 0.9.28 — 2026-09-15

- **The terminal renderer toggle is an icon button** (GPU/DOM stay in the tooltip and in the accessible label), so it no longer widens the bar and squeezes the cell name on phones.

## 0.9.27 — 2026-09-14

- **The terminal counts columns the way tmux and glibc do.** Emoji and East Asian wide characters take two cells, so the glyphs after a wide character are no longer stale on phones; the terminal can also paint through a GPU (WebGL) renderer, with the DOM renderer as the floor and a GPU/DOM switch in the terminal bar to compare the two.
- **The update banner never announces the version that is already running.** A served interface newer than the loaded bundle gets one silent, cache-bypassing reload and then a diagnostic banner (interface loaded vs interface served); a newer package on disk asks for a node restart instead of offering a reload that cannot help; a banner the user closes stays closed for the same versions; a second reload guard lives in the URL, so a storage that accepts a write and loses it at the next load cannot loop.
- **The star (pin, then live designation) is in the compact cell selector too.** One implementation now serves the home, the desktop sidebar and the selector, with the same cycle, labels and tap target.
- **The published entrypoint starts on Android/Termux, where `/usr/bin/env` does not exist.** `bin/nexuscrew.js` is a shell/JavaScript polyglot: it finds node next to the launcher first, then in `PATH`, and fails with a clear message and exit 127 when neither exists.
- **A deck of this node opens by its owner-qualified URL too.** A new tab on `/deck/<node>/<name>` used to show an empty grid, and the tab could not save: the two ids of the same local deck (the local one and the owner-qualified one) are now resolved in one place by every lookup.
- **The bundle version gate is line-agnostic and provable.** It works for 0.10 and beyond instead of being tied to the current release line, and it has cases that show a stale bundle failing.

## 0.9.26 — 2026-09-13

- rebuilt the frontend bundle for the shipped version (the 0.9.25 package carried a 0.9.24 bundle, so the UI kept showing the update banner); the publish gate now fails when the bundle version differs from the package version.

## 0.9.25 — 2026-09-13

- **Deprecated on npm**: the published package shipped a 0.9.24 bundle, so the
  UI kept announcing an update that was already running; superseded by 0.9.26.

- **MCP identity reads the verified binding metadata first (fail-closed).**
  `nexuscrew mcp` now evaluates the `NEXUSCREW_VERIFIED_*` metadata delivered
  by codex-vl >= 0.154.0-vl.3 launchers before any legacy source: version,
  owner instance, cell, channel and the authority introspection must all be
  coherent (source `verified-env`, verified identity in `nc_identity`), and any
  incoherence fails closed with `NEXUSCREW_MCP_IDENTITY_VERIFIED_ENV_INVALID`
  instead of falling back to the legacy variables. Without the metadata the
  legacy path is unchanged.
- **`CODEX_APP_SERVER_IDENTITY_REQUIRED=1` is exported only in authority
  mode.** The fleet launcher now exports the flag for codex-vl cells only when
  the fleet identity mode is `authority` and the authority is constructible;
  in legacy mode it exports an explicit `0` and names the reason in a
  structured log line. Explicit user overrides (`engine.env`, `cfg.env`) still win, with a
  warning when they force `1` outside authority mode.
- **Standalone cells (`CODEX_APP_SERVER_IDENTITY_REQUIRED=0`) no longer
  receive the identity channel.** The launcher created fd 3:4 and
  `NEXUSCREW_IDENTITY_FD` even when it had resolved the flag to `0`, so the
  child started an identity handshake against a legacy lease server that
  answered `revoked` and the cell died at startup. The channel decision now
  comes from the same resolution that produces the flag.
- **A configured but unavailable fleet identity authority now refuses
  protected cell launches instead of silently falling back to standalone.**
  The launch fails with `IDENTITY_AUTHORITY_UNAVAILABLE` naming the reason
  (never a value), and `nexuscrew doctor` reports the same state.
- **Upgrade NexusCrew before codex-vl**: `codex-vl >= 0.154.0-vl.3` with
  `NexusCrew <= 0.9.24` fails closed in Fleet cells (the old launcher forces
  identity without an authority).
- **`nexuscrew identity provision`.** New command that generates the two
  distinct authority credentials (32 random bytes each, files `0600` inside a
  `0700` directory under `~/.nexuscrew/identity-authority/`), never overwrites
  existing credentials without `--force`, activates
  `fleet.identity.mode = "authority"` in the config (or prints the exact keys
  with `--no-write-config`). `loadConfig` reads the credential files
  automatically and `nexuscrew doctor` shows the identity mode and authority
  constructibility (no values).
- **MCP identity remediation rewritten.** `nc_identity` and `doctor` no longer
  recommend allowlisting `TMUX`/`TMUX_PANE`/`NEXUSCREW_MCP_SESSION` in the MCP
  server `env_vars`: on a shared verified spawn that allowlist fails the launch
  (the names are reserved). The two valid paths are a verified session
  (codex-vl >= 0.154.0-vl.3 + NexusCrew >= 0.9.25 with provisioned authority)
  or a legacy session inheriting the three variables.

- **Ollama Cloud catalog refreshed against the official measured sample of
  2026-09-12.** Bare-name `gemma4` and `qwen3.5` enter the catalog (verified
  alive with a 200 on `/v1/chat/completions`; official measured sample:
  22 live ids / 8 dead variants), with context and capabilities taken from
  the channel cards (`gemma4` 128K text+image, `qwen3.5` 256K text+image).
  The 404 variants (`gemma4:12b`/`:e4b`, `qwen3.5:27b`/`:35b`/`:122b`, bare
  `mistral-large-3`, `nemotron-3-super:120b`, `nemotron-3-nano:4b`) and
  community ids stay out on purpose. `glm-5.3` and `deepseek-v4.1-flash`
  were already listed and are not duplicated.
- **Fixture-based liveness guard for the Ollama Cloud models.** New test
  (`tests/fleet-ollama-liveness.test.js`): every catalog id must belong to
  the official measured sample; when upstream retires an id, the test goes
  red naming it as "to be verified". No network calls in tests; the real
  periodic check remains a separate item.
- **OpenCode Go catalog refreshed signal-only (401 CreditsError on
  2026-09-12).** The Go plan could not generate (credits exhausted, listing
  OK): the additions are wire signals, not end-to-end measurements.
  `glm-5.3`, `glm-5.3-flash`, `longcat-2.0`, `deepseek-v4.1-flash` and
  `hy4-preview` enter all three wires; `qwen3.8-flash` enters Messages/Chat
  ONLY (Responses rejected, measured). New limits declared by models.dev
  (1M context; `hy4-preview` 1024000), marked "declared, not measured".
  Retired `glm-5`, `kimi-k2.5`, `minimax-m2.5` and `qwen3.5-plus` are
  removed from the lists, LIMITS and the catalog, with a test guard against
  re-introduction. `hy3` unchanged (diverging source on its output limit:
  to be re-checked), default `deepseek-v4-flash` unchanged, VISION
  unchanged (only the PNG-measured vision-exp id).

## 0.9.24 — 2026-09-12

- **Verifica dell'identità legata alla challenge, con claims completi.** La
  verifica online di un identity proof (metodo `nexuscrew/identity/verify`, sul
  canale di lease per cella) ora riceve dall'authority i claims che la challenge
  ha effettivamente emesso, e il risultato è legato alla challenge stessa: una
  risposta che non corrisponde alla challenge emessa viene rifiutata
  (`challenge_mismatch`) invece di essere accettata. Il `nonce` torna fra i
  claims perché il lato client lo confronta con la propria challenge al momento
  del commit, senza fallback su claim esterni.

- **Il canale serve più verifiche per connessione.** Dopo una verifica
  conclusa il relay azzera il riferimento pendente: una seconda verifica sulla
  stessa connessione (reconnect, resume, nuova incarnazione) non trovava più il
  canale libero e falliva pur essendo il canale sano. Corretto, con e2e che
  copre verifica ripetuta e challenge successiva.

- **Requisito di compatibilità — la coppia versioni conta.** `codex-vl` **≥
  0.154.0-vl.3** richiede **NexusCrew ≥ 0.9.24**: il daemon `codex-vl` con
  identità obbligatoria e canale di verifica assente o inutilizzabile **non si
  avvia** (fail-closed) e non può verificare l'identità contro un server che non
  espone `verify`. Con NexusCrew 0.9.23 una cella gestita resta quindi
  inutilizzabile; aggiornate il server prima del daemon.

## 0.9.23 — 2026-09-11

- **Frontend bundle ricostruito.** Il banner «new version available /
  reload» persisteva dopo il reload perché `frontend/dist` conteneva il bundle
  del 27/08 (versione di build 0.9.1x incorporata) mentre `dist/version.json`
  era stato scritto a mano a 0.9.22 in prep: il confronto
  `uiVersion !== __NC_BUILD_VERSION__` (`src/lib/sw-update.js`,
  `reportServerVersions`) non tornava mai e la guardia anti-loop fermava il
  ricaricamento automatico lasciando il banner. Il dist è ora ricostruito con
  vite (`npm ci && npm run build`), quindi bundle incorporato e
  `version.json` generato dalla build coincidono con la versione del server.

## 0.9.22 — 2026-09-11

- **Fleet Ollama Cloud: `deepseek-v4.1-flash`** aggiunto ai modelli dell'engine
  (contesto dichiarato 1M → 1048576; capacità text+image, reasoning; parallel
  tool calls non dichiarato finché non misurato su device) e promosso a
  **modello di default dei tre engine ollama-cloud** (`claude`, `codex-vl`,
  `codex`), al posto di `glm-5.2` (che resta disponibile in lista).
- Il tarball npm non include più gli screenshot di `docs/img/` (restano nel
  repository GitHub, referenziati dal README): il pacchetto 0.9.21 li
  spediva per errore mostrando nomi di ambiente interno.
- **Fleet codex-vl app-server identity policy.** Managed `codex-vl.*` cells now
  pass `CODEX_APP_SERVER_IDENTITY_REQUIRED=1` through the child environment so
  the app-server daemon started by the TUI enforces the Fleet identity policy;
  an explicit per-engine override remains authoritative.

## 0.9.21 — 2026-09-10

- **Identity channel generation gate is fail-closed.** The per-cell supervisor
  now inspects the resolved generation announcement before opening the identity
  channel of a new generation: only an explicit positive acknowledgement for
  the matching generation opens it. Refused, failed, timed-out or exited
  announcements keep the channel closed with a specific diagnostic, so a child
  can no longer receive identity proofs after a failed announcement.

- **Catalog update.** Declare kimi-k3 in the ollama-cloud catalog
  (`openrouter-kimi-k3.json`, `managed.js`), so cells on the ollama-cloud
  engine resolve the model with the right context window and metadata
  instead of falling back to defaults.

- **Ollama Cloud web_search disabled.** Disable the built-in web_search tool
  for Codex/Codex-VL on Ollama Cloud (the Responses endpoint rejects it before
  the first turn); MCP web search stays available.

## 0.9.20 — 2026-09-06

- **Each cell derives its own MCP device.** `MCP_DEVICE` is set from the cell
  identity at launch (`<cell>-agent`) and is rejected on engine define, edit
  and restore, so an engine env cannot impersonate another cell's device.

- **The 0.9.18 notes match that release.** The entry no longer lists upstream
  Codex/VL work or an updater change that were not shipped in 0.9.18.

## 0.9.19 — 2026-09-05

- **Ollama Cloud gains GLM-5.3.** `codex-vl.ollama-cloud` now includes
  `glm-5.3` in the model catalog with 1M context and tools/thinking metadata,
  so cells on this engine no longer fall back to default metadata.

## 0.9.18 — 2026-09-04

- **Extra models resolve by engine id first.** `extraModels` lookups try the
  engine id before the profile name, so custom Ollama/Z.AI models attach to the
  right engine.

- **Codex-VL speaks Z.AI Responses directly.** The new `zai-a` and `zai-p`
  engines use the native Z.AI Responses endpoint with catalog metadata and
  the measured 1M context window, without the AnthMorph hop.

- **Fleet validation says what it rejected.** A bad managed profile now names
  the field, value and rule that failed, and validation no longer collapses
  a bad field into a generic rule failure.

## 0.9.17 — 2026-09-01 — "The Package Reads Like The Product"

- **The installed files no longer carry the workshop's notes.** In the payload
  of 0.9.16 and earlier, a reader of the installed package could find traces of
  the environment that builds NexusCrew: device and node names, working paths
  and hostnames, and the markers of the internal review process, sitting in
  comments and metadata next to the product's own code. Nothing secret and
  nothing functional — but writing addressed to the builders has no business
  shipping to the users, and a version is never republished, so it stayed.
  The payload has been swept: the installed tree now reads as the product
  only. The sweep covers the classes above, and says so rather than claiming
  every sentence of every comment was rewritten.

- **The promise is checked by tests that read the artifact, not by a
  checklist.** The npm payload and the published git surface are both
  inspected by the suite: every forbidden pattern is listed with its reason,
  a file that cannot be read fails the check instead of being skipped, and a
  pattern list emptied to make the suite pass fails with it. What the package
  ships is now a tested property, not a step someone remembers to do.

- **The guides it points to travel with the package.** The README and three
  built-in skills cite thirteen documentation files that an npm install never
  contained: all twenty-six relative links were dead out of the box, sending
  the reader to files that were not there. The thirteen guides now ship with
  the package — those and no others.

## 0.9.16 — 2026-08-28 — "The Cap Becomes One Hundred"

- **The fleet engine cap is 100, and the backup reads its own exports.** The
  server accepted up to 100 engines and refused the 101st with an explicit
  reason, but the fleet-backup parser on the frontend still enforced the old
  cap of 24: `createFleetBackup` happily produced documents with 25–100
  engines that `parseFleetBackup` then rejected as `invalid-format`. The
  frontend copy is now aligned with the backend cap, and the parser names the
  cap in its refusal instead of reporting a generic format error — a fleet of
  any valid size round-trips.

- **WebSocket closures are classified, counted, and visible.** Inter-cell
  sends and drop counters land in the observability surface, so a connection
  that keeps falling can be told apart from one that was never stable.

- **The first health sample that says down means down.** Hysteresis only
  protects a previously authoritative `transport: up`; without one, the first
  failed probe is a real failure and is reported as such, instead of leaving
  a dead node labelled unknown.

- **Catalog and skills surface sanitized**: internal cell names are gone from
  skills, UI placeholders and comments.

## 0.9.15 — 2026-08-27 — "The Terminals Survive A Flaky Connection"

- **Terminal panes no longer rebuild because of one late health probe.** A
  single slow peer-health check declared a live node dead; the roster
  emptied, and when the node came back every terminal window was rebuilt from
  scratch — new socket, new attach, full repaint — whose traffic then caused
  the next drop on an already queued line. Transient peer-health failures are
  tolerated instead of tearing the node down.

- **PTYs survive transient terminal disconnects**, and resumes are authorized
  before scope checks, so a reconnecting pane picks its session back up
  instead of starting over.

- **The Live star distinguishes a started thread from an active one**, the
  Live bridge declares its Fleet identity on initialize, and thread status
  labels are guarded against Live claims.

- **MCP identity failures are no longer cached for life**: a blocked tool
  names the cause and gets a fresh chance instead of being failed forever.

## 0.9.14 — 2026-08-27 — "The Bundle Builds After The Bump"

- **The package installs.** 0.9.13 shipped with `frontend/dist/version.json`
  still saying `0.9.12` while the server reported `0.9.13`, so nodes refused
  to start with «incomplete installation: frontend and server do not match».
  The bundle had been rebuilt before the version was raised and carried the
  old number. No functional change against 0.9.13 — the same two fixes ship
  again, with both sides agreeing on the version.

## 0.9.13 — 2026-08-27 — "The Cells Stay When The Connection Drops"

- **One deadline per lease.** The supervisor's lease read the clock three
  times for a single transaction: the persisted bound and the proof expiry
  were taken at different instants, and a one-millisecond gap invalidated the
  proof at the next check, dropping the lease and letting cells detach and
  reattach on their own. The deadline is now computed once and the proof
  expiry derives from it.

- **The roster distinguishes "could not ask" from "nothing is there".** A
  skipped poll or a fallen node no longer empties the cell list; the last
  known roster is kept until a real state replaces it.

- **A cell's identity is refused, not borrowed.** Identity resolution fails
  closed instead of attributing a cell to another one, and a remote `vl`
  variant that is missing its Ollama pair refuses naming the offending field
  rather than silently falling back to local Ollama. A `vl` cell can live
  outside the local Ollama too, and `vl.native` no longer overrides the
  operator's choices.

- **New skill `cellforge`** (create, modify and audit a cell) and
  **opencode-go**: `deepseek-v4-flash-vision-exp` added with real
  measurements; the git publish surface now has the same gate the npm one had.

## 0.9.12 — 2026-08-22 — "Build After The Bump"

- **Fixes 0.9.11, which would not start.** `frontend/dist/version.json` said
  `0.9.10` while the server said `0.9.11`, so the UI refused with «incomplete
  installation: frontend and server do not match». Everything else in that
  package was consistent; that one byte was enough. The cause is ordering:
  `vite.config.js` writes that file from `pkg.version` **at build time**, and
  the bundle had been built before the version was raised. **Use 0.9.12; 0.9.11
  is deprecated.**

- **A test now asserts what a checklist used to.** The frontend/package version
  match had been verified by hand at every release since 0.8.2 — and a check
  that lives only in a list is skipped the day someone is in a hurry. It now
  fails on its own, and it was seen failing on a wrong value before it was
  trusted on the right one.

## 0.9.11 — 2026-08-22 — "The Cell Gets Its Own Words"

- **A `vl` cell now starts with its own prompt and the model you picked in the
  UI.** It was the only engine that came up bare: the runtime had a branch for
  it that did nothing, and the code path that hands a cell its prompt skipped
  `vl` explicitly. The prompt is now written to a private per-cell file
  (`0600`, atomic replace, symlinks refused, credentials never written there)
  and passed by path, and the model/provider/base-url travel as environment.
  A version gate compares the binary FIELD BY FIELD, so an older `vl` degrades
  to the previous behaviour instead of being handed a flag it cannot parse —
  and when it degrades it says so in the `/fleet/up` payload rather than
  failing quietly.

- **"Inbox" in the paperclip menu: upload a file without the cell reading it.**
  File/Camera/Gallery upload the attachment AND put its path in the composer,
  so the next Send makes the model read it — and a model that cannot take
  images errors out and forces a restart. The new item keeps the file in the
  inbox, reachable from `nc_inbox` and the Files panel, and leaves the composer
  untouched: the operator decides when, and whether, it gets read. Contributed
  by @sadoc1184-droid; the bundle shipped here was rebuilt from source on our
  side rather than taken from the pull request.

- Terminal selection: xterm's EXCLUSIVE end is converted at the boundary, so
  consumers no longer see it as inclusive.

## 0.9.10 — 2026-08-19 — "What The Hand Expects"

- **Selecting text now behaves the way a hand expects it to.** 0.9.9 made the
  selection follow the gesture rather than the device; this release makes the
  gesture itself match the one people already know from their phone. The
  comparison was made line by line against a real terminal implementation
  rather than from memory, and it turned out most of it already matched — the
  handles were anchored on the right cell boundaries, they hung below the row,
  a long press on a space took just that space, and the grip was preserved
  while dragging. What did not match was on the vertical axis and at the edges.

  The touch offset was **two whole rows**, and near the top of the screen it
  **flipped sign**: the same distance between finger and handle picked a
  different cell depending on where you were. It is now a fraction of the
  handle's height, measured from the layout instead of counted in rows — and
  the flip is gone, not because it was removed but because the condition that
  made it necessary no longer exists.

  At the left and right edges the handles now **mirror themselves** instead of
  running off the screen or being clipped: the body swings to the other side
  and the selection point stays exactly where it was. A 50 ms gate stops them
  flickering at the boundary, while the first turn after you grab a handle
  still happens immediately.

  Still not covered by any test, and said plainly: shape, size and overlap are
  CSS. That half is judged by a finger.

- **The cell list no longer decides on a sentence.** Whether a fleet is
  unreadable or deliberately off was worked out by pattern-matching the
  server's human-readable explanation — so rewording a message silently
  changed what the interface did. One of the eight possible messages was
  already being read the wrong way: a migration that completed but could not
  be saved mentions the configuration file while actually being a blocked
  boot, so the list kept showing cells that were no longer there.

  The server already produced a machine code for exactly those cases and the
  status route was dropping it. It now travels, and the client decides on it.
  The client deliberately keeps **no list of known codes**: the presence of the
  field is enough, because a single place produces it and every code from that
  place means the same thing — a fixed list would send a newer server's code
  back to the prose, which is the original defect. For the messages that carry
  no code the text is still read, and that limit is written where it is read.

## 0.9.9 — 2026-08-19 — "Naming the Right Cause"

- **Selecting text now follows the gesture, not the device.** A touch selection
  gets the handles and the magnifier; a mouse selection gets neither, because a
  mouse re-selects with native precision and a third element on top of a
  resolved gesture is in the way. A laptop with a touchscreen switches between
  the two **gesture by gesture**, rather than being filed under one category
  forever. The first selection of a session defaults to touch, which is the
  conservative direction: showing handles that were not needed costs less than
  withholding handles that were.

  On the desktop the magnifier is **gone**, and `Shift`+click extends the
  nearer end of an existing selection — the desktop equivalent of dragging a
  handle. Double-click no longer asks for the on-screen keyboard.

  On mobile the magnifier is no longer a bar pinned to the top: it is a bubble
  **beside the handle you are holding**, visible only while the gesture lasts.
  It flips below when the selection is near the first rows, stays inside the
  edges, and follows the handle that moves. The two handles are asymmetric —
  one leans left, one leans right — and step apart vertically when the
  selection is short, so both ends stay separately grabbable.

  Copying is never automatic: the clipboard is not touched without an explicit
  gesture, and the button states its shortcut.

  The magnifier idea remains **@sadoc1184-droid**'s (PR #5); what changed here
  is where it sits, not the observation behind it.

- **A live session can reach the NexusCrew tools again.** A Live inherits the
  environment of a shared daemon, which carries no cell identity, so every tool
  that needs to know which cell is speaking refused to act — while still
  appearing in the tool list, which is why this read as "the tools are missing"
  rather than "the tools are refusing". The bridge already knew the answer: it
  hands each Live its exact session at start. Now it also says how to use it.
  Where no session is declared, it says so instead of suggesting a command that
  would fail.

- **A cell that is alive is no longer reported as stopped.** Two separate
  causes had been collapsed into one sentence: a readiness marker the interface
  produced but never displayed, and a failed *check* worded exactly like a cell
  that is genuinely down — so the reflex was to restart a cell that was
  working. A failed check now says it failed.

- **A notification delivered to zero channels no longer calls itself
  delivered.** The status is now derived from the delivery counts instead of
  being asserted alongside them, so the label and the measurement cannot
  disagree.

- **An uploaded file that never reached the cell says so.** Three outcomes used
  to share one silent `false` behind a 200: not requested, the terminal did not
  take it, and the text was refused. They are now three answers, and the status
  code separates "reached and not taken" from "never attempted, our fault".

- **A full disk is not an invalid name.** Saving an audio group answered 400
  "invalid group" for permission errors and out-of-space alike, sending the
  reader to fix a name while the filesystem was the problem. Validation still
  answers 400; a write that fails answers 500 and names the real cause.

- The 0.9.8 entry below was missing from this file: the release notes went into
  the commit and never reached the changelog, so the published package claimed
  0.9.7 was the newest version. Restored.

## 0.9.8 — 2026-08-18 — "What The Product Knows"

Eight fixes with one thread running through them: the product knew the real
cause and reported a different one, or reported something true it had never
checked. A message that names the wrong cause sends the reader to work in the
wrong place, and costs more than silence.

- Selecting text in the terminal behaves like a phone: a long press takes **the
  word under the finger**, at the exact point pressed. The two-row offset that
  pushed the selection away from the fingertip is gone — it existed only to
  keep the selection visible, and a 2x strip of the line being selected does
  that instead. Handles stop at the edge of double-width glyphs rather than
  landing inside an emoji.
  The strip is **@sadoc1184-droid**'s idea (PR #5); the implementation is ours,
  the observation was theirs.
- A cell list that empties no longer looks like lost cells: if the read fails
  the last known list stays, marked as such, and a fleet that is genuinely
  disabled says so with the server's own reason instead of showing cells that
  are not there.
- An answer past the size limit is **refused**, not silently truncated, and the
  error states both the limit and how long the text was.
- `--help` after a subcommand prints the help instead of running the command:
  `init --help` used to run `init` and print the panel URL **including the
  token** on the terminal of someone who only wanted to read the syntax.
- Updating regenerates both boot definitions and actually activates them, on
  both paths. A definition is ours only if it carries the exact shared line
  from the template: a third-party unit that merely mentions the product is no
  longer overwritten, and an unreadable one is skipped and declared.
- Three messages that gave one cause for several: the composer on a read-only
  view, download and delete in the file panel, and the audio test.
- "Up to date" is no longer said about a check that was never run.

Found while building, and already present in 0.9.7: a selection dragged
backwards left the handles swapped, and reading the raw range let a frozen
anchor resurrect a cancelled selection.

## 0.9.7 — 2026-08-18 — "Two Handles"

- **Selecting text in the terminal now has two draggable handles.** They mark
  the start and the end of the selection and can be moved **after** the
  selection is made — the gesture people already know from mobile terminals.
  It works in a tile, in the popup and in the main session, because they share
  one terminal.

  The selection itself stays where it belongs: **inside the terminal
  emulator**. The handles are a view recomputed from the emulator's own
  selection on every render and scroll, never a remembered position — which is
  how handles drift away from what they point at. Dragging one writes back
  through the emulator's API rather than recalculating which cells are
  selected.

  Three cases decide whether this is usable rather than merely present, and
  each is pinned by a test:

  - dragging a handle past the edge **scrolls** and extends the selection,
    because the range is held in buffer coordinates rather than screen ones —
    but **not** inside a full-screen application, where scrolling belongs to
    that application and taking it over would break it;
  - the handle hangs **below** the point it sets and follows the finger by the
    offset it was grabbed at, so the finger never has to cover the thing it is
    positioning;
  - the handles cannot cross each other, and the selection survives a redraw.

- **If the text underneath a live selection is overwritten, the interface now
  says so.** A selection is held against buffer coordinates, so output that
  rewrites those lines changes what a copy would produce while the reader still
  has the old text in mind. That is a consequence of the design rather than a
  defect — and consequences that a reader cannot see are the thing this project
  keeps removing, so it is stated instead of left implicit.

  The check reads only the rendered lines that intersect the selection, not the
  whole selection on every frame; a test pins the **cost**, not just the
  outcome, by asserting that output elsewhere reads nothing at all.

  Declared limit: a change to selected lines that never enters a rendered frame
  will not raise the notice. The indicator is a courtesy, not a correctness
  gate, and everything visible passes through a render.

## 0.9.6 — 2026-08-18 — "Causes With Names"

The previous release fixed a blank panel, a service that hung on a terminal, and
a message that named the wrong cause. They were three symptoms of one defect: a
value that collapsed different states into `null`, and a low level composing
sentences about facts it could not know. This release fixes the defect itself.

- **Resolving a public key now has five distinct outcomes instead of one
  `null`**: derived, no identity configured, identity present but the actual key
  unknown, the tool itself missing, and encrypted-or-unreadable. They are data,
  not prose — nothing downstream has to parse a sentence to learn what happened.
  The pairing response carries the outcome beside the text, so a consumer has
  the fact rather than an interpretation of it.

  Previously all five answered `null`, and the message that followed had to
  guess: "I cannot derive the public key" was shown for a missing file, a
  missing binary and an encrypted key alike, and only one of the three had
  anything to do with a passphrase.

- **The sentences are now composed in one place.** A single formatter turns each
  outcome into a cause and an action. Success stays silent — there is nothing to
  say when a thing works — and an outcome the formatter does not recognise is
  **named** rather than swallowed, because a silent default rebuilds exactly the
  collapse this removes.

- **The boot service no longer points at a path that expires.** The generated
  unit and launch agent recorded the interpreter path of the moment, which on
  package managers that version their install directory disappears at the next
  upgrade — and the entry point was versioned too, so fixing only the first
  produced a service that looked repaired and failed identically. Both are now
  resolved to a stable alias when one exists and points at the very same file;
  when none exists the current path is written **and the fact is declared**,
  because a path that will expire silently is worse than a warning.

- **Unreachable peers are no longer polled at a fixed rate forever.** Three
  stopped peers used to fill the console until the service worker gave up. The
  interval now backs off with a ceiling and recovers as soon as the peer answers
  — the recovery is what the test pins, because a backoff that never resets is a
  sentence rather than a protection.

  And three different answers stopped looking alike: a peer that is absent, one
  that is present and refuses, and one missing that route each say so, with the
  action they imply — wait, grant the permission **on the remote node**, update
  that node.

- **The panel window can be moved and resized**, remembers where it was, and
  can be recentred when it gets lost. Below the mobile breakpoint it stays full
  screen and dragging is genuinely disabled rather than merely hidden.

- **The panel no longer reports "ready" and then stops watching.** It now
  distinguishes a frame that loaded from one that failed, using the events the
  element actually emits — with the limit stated where it matters: a `load`
  event fires for an error page too, so it means "a response arrived", never
  "the panel is alive".

## 0.9.5 — 2026-08-17 — "Measured From Where It Breaks"

Almost everything in this release was already broken before it, and none of it
was found by the tests that were supposed to cover it. The pattern repeats often
enough to be worth naming: a check that runs from a convenient place reports
success for a mechanism it never actually crossed. The panel tunnel was declared
ready by measuring a local bind and never a request through it. A public key was
called valid by our own parser rather than by the program that would authenticate
with it. A test that promised "leaves no orphans" left one. Each of them was
green for weeks.

- **The per-cell panel could not load, and the interface said it was ready.**
  The viewing cookie was issued with `Path=/api/panel/<cell>`, but the dedicated
  panel port serves `/panel/<cell>` — the control-plane prefix is not there. A
  browser stores that cookie and never sends it back: the first request enters
  with its ticket, and every sub-resource of the panel is refused, as is the
  WebSocket upgrade, which looks for exactly that cookie. The panel stays blank.

  The cookie path now follows the mount the request actually entered through,
  taken from the router rather than from a constant, with a strict allow-list —
  an unrecognised mount fails closed instead of guessing a scope, and it is
  checked *before* the single-use ticket is spent, so a misconfiguration cannot
  burn a ticket belonging to someone who did nothing wrong.

  Present since the panel port was separated. It survived because a neighbouring
  function in the same file already handled *both* prefixes: someone had thought
  of the case, in one place out of two.

- **Deriving a public key could hang the foreground service for five seconds.**
  Reading a key ran `ssh-keygen -y -f`, with stdin closed and the askpass helper
  disabled. Neither matters: OpenSSH does not read a passphrase from stdin, it
  opens `/dev/tty`. Against an encrypted key on a terminal, the call waited out
  its whole timeout — and the pairing path calls it synchronously, so the event
  loop stopped with it.

  Now the prompt is forced away from the terminal and onto a helper that cannot
  run, so the attempt fails in a tenth of a second instead of five seconds.
  Below OpenSSH 8.4 that control does not exist and the timeout remains the net:
  slow, but never stuck. The limit is stated in the code rather than assumed.

  This one was invisible by construction: automated runs have no controlling
  terminal, so `/dev/tty` does not exist and the defect cannot appear. The test
  now **brings its own** terminal rather than skipping, and the probe *measures*
  whether it got one instead of trusting that it did.

- **The panel tunnel was authorised to fail.** The generated `authorized_keys`
  line restricted forwarding to the node port and never listed the panel port,
  which had been separated in an earlier release — so pairing negotiated the
  port, reserved the local side, wrote the line, and the server refused the
  channel. "Forward ready" was reported after checking the local bind only,
  which is the half that always succeeds. The channel is now exercised, the
  probe gives up on a budget instead of retrying forever, and when a key cannot
  be determined the product no longer promises a line it cannot produce.

- **A public key is now derived from the private one, not read from beside it.**
  Three rounds of hardening had gone into validating the `.pub` file, which
  proves that a file contains *a* valid key — never that it is *the* key for
  that identity. Deriving it removes the question. Relatedly, whether a key is
  acceptable is now decided by the program that will use it, not by our parser.

- **Replacing a degraded forwarding channel no longer leaves stray processes.**
  Stopping and waiting now happen at a single point before any replacement.
  The test that certified this used to leave an orphan of its own, and its
  guard identified processes by number rather than by what they were — a
  recycled id could satisfy it.

- **A pidfile declares its identity at birth**, its schema marker is one-way,
  and an obstacle to writing that marker now closes the window instead of
  holding it open forever. A refusal that was uniform across two different
  causes used to break updates; the two are separated.

- **A remote cell's row resolves against its own node's sessions.** Both the
  sidebar row and the popup could show data from a same-named local session.

### Notes for anyone reading the tests

Several fixes here are in tests that were passing while proving nothing: a guard
that matched too loosely to ever fail, a timing assertion that measured a
stopwatch instead of the signal it cared about, a cleanup check that read a file
it had already deleted, and one that could not fail because the shell it relied
on rejected the syntax it used. If a test has never been seen red for the right
reason, it has not been seen at all.

## 0.9.4 — 2026-08-17 — "The Interface Was Last Week's"

- **The published interface is the one this version was built from.** 0.9.3
  shipped a `frontend/dist` compiled eight hours before the interface work it
  was supposed to contain: the popup with its three sources, the telemetry
  line, the tier labels and the panel origin fix were all in the source and
  none of them in the bundle. The server was 0.9.3 and the interface was
  0.9.2, and everything about it looked fine — the package installed, the
  service started, the pages loaded.

  What caught it is worth stating: the product's own guard did, by comparing
  the version the interface declares against the version the server is running
  and refusing to pretend they were the same. Not a test, and not the release
  check — which verified that the fixes were present in `lib/` and never looked
  at the bundle. A smoke test that inspects only the half it thinks of is a
  smoke test with a blind side.

## 0.9.3 — 2026-08-16 — "A Receipt Is Not an Outcome"

The previous release fixed the Desktop engine and shipped the fix inert. Pulling
on that thread produced most of this one: a repair that was never called, a race
underneath it, a lock that reopened the race it closed, and — at the end — a
success reported for a write that never happened. A `200 OK` for a change that
was silently dropped is worse than a refusal, because nothing downstream has any
reason to look again.

- **Every write to the fleet definitions now goes through a lock, and a
  surrendered write is no longer reported as success.** Ten code paths did
  read-modify-write on the same file with no mutual exclusion, so a concurrent
  update could be read, overwritten, and lost. The lock is taken by creating a
  file exclusively — one syscall, no window between checking and acting — and
  its owner is identified per acquisition rather than per process. Liveness is
  asked of the kernel: a lock is only broken when it is both old *and* its owner
  is gone, because age alone never proved a process dead. The first version of
  this guard evicted **live** owners, which is how a cure reopens the disease
  it was written for; the case is now pinned by tests in both directions.

  Two callers want opposite behaviour and now get it: an opportunistic
  migration gives up in silence, while a change a person asked for **fails**
  with its own cause — `409` when the lock is busy, `400` when the data is
  invalid. Previously both answered `200 OK`.

- **Creating the definitions for the first time also goes through the lock.**
  `init` wrote the file directly, so a first run racing with a live service
  could erase a configuration instead of creating one.

- **The panel's own password reaches the panel.** `Authorization` was stripped
  wholesale on the way in, so any panel behind HTTP authentication was
  impossible to log into by construction — not misconfigured, impossible. The
  header now travels for the schemes a panel actually uses (`Basic`, `Digest`,
  `NTLM`, `Negotiate`) and never for a bearer token, which belongs to the
  control plane and must not leak into a proxied application. It is a closed
  list, not a denylist: an unknown scheme is refused rather than forwarded.

- **A container that opens over the page instead of taking you away from it.**
  Opening a cell's preview, or its desktop panel, used to mean leaving whatever
  you were looking at. There is now one popup — closed by `Escape`, by clicking
  outside it, never by clicking inside it, and it takes focus when it opens —
  reached from the status dot beside each cell in the list and from the cell's
  own tile in the grid. The panel was previously reachable **only** from an
  enlarged cell, so opening a browser meant leaving the grid first. The popup
  now holds all three sources — preview, live stream, desktop panel — and on
  narrow screens they get real buttons instead of one small dot carrying three
  meanings. Looking at a cell never selects it.

  One defect found on the way, worth stating because it was invisible: the
  popup held onto the **row** it was opened from — a single frame of a list
  that refreshes every few seconds. Left open across a refresh it could show
  another cell's preview, or a dead one's. It now holds the key and re-resolves
  it on every render; a cell that disappears closes its own popup.

- **The panel opened from the list is served from its own origin again.** A
  panel reached through the new popup was passed no port, and with no port the
  frame falls back to a relative path — same-origin with the control plane,
  which is precisely what 0.9.1 separated so that a panel's own scripts cannot
  reach the operator's token. The new entry point had quietly reopened it, with
  nothing to show for it: the panel opened and worked. The port is now resolved
  per row by the same function the grid uses, and a remote cell whose node has
  no negotiated port still gets none rather than borrowing the local one —
  a wrong origin is not a fallback.

- **A lock is no longer held by a process that merely inherited its number.**
  Liveness was decided by asking the kernel whether a pid existed, but pids are
  reused: once the number was handed to an unrelated process, the lock was
  never considered abandoned and every write to the fleet definitions gave up
  in silence. The lock's token now also records **when** its owner started, so
  two processes that held the same number at different times are told apart.
  Where that cannot be read — systems without `/proc` — the lock is left alone:
  a delayed write, never an eviction. That case is documented, not closed.

  Also: a lock whose token could not be written is no longer treated as owned.
  The write was best-effort, so a failure left an **empty** lock that named
  nobody, and thirty seconds later a live owner could be evicted from it.

- **A migration no longer overwrites work committed while it was running.**
  The concurrency check compared a snapshot taken *after* the migration's own
  work, so anything written during it was already inside the snapshot: the
  comparison passed and the older state won. The baseline is now taken at the
  source, covering the whole window.

- **The cell list shows free context and tier usage, where the cell can report
  them.** The numbers come from a small file written beside the cell's own
  files; a documented snippet is included for producing it
  (`docs/STATUSLINE_TELEMETRY.md`), and nothing is written automatically. Three
  rules govern the display: a reading older than five minutes is dropped rather
  than shown as current, cells that cannot report simply have no such line —
  no dash, no "n/a" — and an unreadable or malformed file degrades to nothing
  without failing the list. Values are accepted only as integers already in
  percent: a `null` would otherwise have been converted to a perfectly credible
  `0%` — and the same conversion was found in the documented snippet, on the
  writing side, where the reader cannot defend against it: a zero written in
  place of nothing is a valid integer and would have passed.

  Freshness is checked in **both** directions. A reading stamped in the future
  was never older than the limit, so it would have stayed "current" forever;
  beyond a small tolerance for clock skew it is now dropped like any other
  unusable value. And every number carries its own direction in its label —
  `context 71% free · 5h used 33%` — because a comment claiming the labels said
  so was not the same as the labels saying so, and next to a "free" the reader
  supplies the missing word themselves.

- **The voice interface knows which cell it is attached to.** It received the
  working directory and a prompt, never an identity, so a Live session had to
  go looking through terminal sessions to guess where it was — and could
  describe another cell's work as its own. The bridge now always prepends the
  designated cell's identity to the instructions it sends, alone when no
  per-cell prompt exists. The identity travels on the bridge rather than in the
  prompt on purpose: a prompt may legitimately be absent, and if identity
  depended on it, a missing prompt would have meant a Live with no idea who it
  was. The exact session name is included only when the roster declares it,
  never inferred.

  **Please note, if you set `developer_instructions` in your configuration.**
  The bridge sends that field on every Live session now, and the consumer
  *replaces* its configured value with what it receives rather than adding to
  it. A cell with no per-cell prompt therefore no longer receives the global
  developer instructions it used to get. This is accepted rather than worked
  around: changing the field's meaning would be a new contract for every
  client, and the intended place for a cell's own instructions is its
  `LIVE_PROMPT.md`.

- **The per-cell prompt is found on machines that name their sessions
  anything.** Its directory was built by pinning the literal prefix `cloud-` in
  front of the cell name, so on a host whose sessions are named otherwise the
  file was either looked for where it does not exist, or under an invented
  path. Both ended in "absent" — the same answer as a file that genuinely is
  not there, so the defect hid inside the branch meant to report it. The
  directory is now the session the roster declares, and when the roster
  declares none there is a distinct outcome: no path is built at all, rather
  than a prefix guessed.

- **Ready-to-copy prompt templates** in `docs/live-prompt-templates/`, in
  English, Italian and Spanish, with `docs/LIVE_PROMPT.md` describing where the
  file goes and the four outcomes the bridge can report. They name no cell, no
  operator and no host: the voice takes its identity from the tools at runtime,
  so the file works as copied.

## 0.9.2 — 2026-08-16 — "Offered and Then Refused"

Both defects in this release were found by using the product, not by a test —
and both were invisible to the suite for the same reason: each test exercised
one piece in isolation, and neither defect exists in isolation.

- **The Desktop engine could be selected but never saved.** It declared
  `command: 'docker'` — a bare name — while engine validation requires an
  absolute path, so it appeared in the list and was rejected on save with
  *"command must be an absolute path"*: a message describing the shape of the
  value instead of saying the command had not been resolved. The path is now
  resolved from `PATH` through `realpath`, which matters because validation
  uses `lstat` and rejects symlinks — and in many installs the first hit on
  `PATH` is exactly that. Where Docker is absent the fallback makes the
  refusal say *"not accessible (ENOENT)"*, naming the real cause.

  Installations that already had the engine are **repaired**: the backfill
  skips what already exists, so fixing the default alone would have changed
  nothing precisely where the defect was seen. The repair only touches a
  command that is both non-absolute and still named `docker` — an absolute
  path, or a command you changed yourself, is left alone.

- **The panel reloaded without pause, leaving no time to interact with it.**
  A panel behind a login was unusable: the sign-in prompt appeared and the
  frame remounted before it could be completed. `route` is an array, so it was
  a new prop on every parent render — and the parent re-renders continuously
  to poll the fleet. With the array among the effect's dependencies, every
  render requested a fresh ticket and remounted the iframe. The dependency is
  now keyed on content, so the panel reopens when the route actually changes
  and not otherwise.

## 0.9.1 — 2026-08-16 — "What the Guard Was Not Guarding"

- **The panel now lives on its own origin, so its JavaScript can no longer
  reach the operator's token.** The panel was served from the same origin as
  the control plane, in an iframe with no `sandbox` and no CSP, while the
  token sat in `localStorage` — meaning a panel's own scripts could take it
  and act as the operator. It is now served by a second loopback listener
  (`NEXUSCREW_PANEL_PORT`, default 41821) that mounts `/panel/*` and nothing
  else: no control API, no bearer. The port is part of the origin, so the
  browser's same-origin policy does the enforcing rather than a convention.
  For a **remote** node the port is negotiated during pairing
  (`panelLocalPort`/`panelRemotePort`, as an obligatory pair) and travels on
  its own forward. A node paired before this release keeps working on the old
  path, and a remote cell without a negotiated port gets none — never a
  borrowed local one.

- **A cookie set by a panel no longer reaches our origin — including through
  the WebSocket handshake.** `Set-Cookie` was stripped on the HTTP path but
  copied verbatim on the `101` upgrade, so the same property held on one route
  and not the other. A panel could overwrite the legitimate viewing cookie and
  break the user's own panel from the inside. Hop-by-hop headers still pass on
  the upgrade — there they *are* the response.

- **Designating the Live cell works from a remote node.** The star now
  commands the node that *owns* the cell rather than the one serving the page,
  which was the main defect of 0.9.0. `liveHostAccess` is a per-peer
  permission, denied by default, granted with `nexuscrew nodes live-host <node>
  on`, and a refusal names its cause instead of failing silently. Turning the
  star **off** across federation is now covered end to end, not just turning
  it on.

- **"Retry" is offered only where retrying can change the outcome.** Any `403`
  without a named reason — a read-only node refusing a federated mutation, for
  instance — was classified as an expired ticket, so the interface said "your
  ticket is no longer valid" and offered a button that could not succeed.
  Permanent refusals and invalid credentials now have their own causes and
  messages, with no button; transient ones keep it.

- **The published-tree guard no longer reports "clean" without having
  looked.** Any blob it failed to read was silently skipped: with reads
  failing, the gate stayed green having inspected nothing at all. An unreadable
  blob is now a failure, and the number of inspected files must match the
  tree — an empty result no longer counts as "no traces found".

- **The test suite stopped measuring the machine.** Five tests that raced a
  millisecond budget turned red under load and green in isolation; each false
  alarm cost three isolated re-runs to dismiss, and a gate that is sometimes
  red for no reason teaches people to distrust red. They now wait for an
  observable condition instead. Where time *is* the property — deadlines,
  grace periods — the clock was already injectable and those tests were left
  alone. No timeout was raised and no assertion was loosened.

- **New skills: `live`, `aidesktop`, and `nexuscrew` as the entry point.**
  `aidesktop` ships a Docker recipe — Dockerfile, CDP relay, example compose —
  for a desktop a browser-driving MCP can attach to. It documents the security
  trade it makes rather than implying one it does not: the browser inside runs
  unsandboxed, because the changes that would sandbox it are exactly the ones
  that weaken the container, and on a loopback-only desktop the container is
  the stronger boundary. What that costs you is stated plainly.

## 0.9.0 — 2026-08-15 — "The Star Keeps Its Promise"

- **A cell panel finally opens — through our own route, not the raw URL.** An
  `<iframe src>` is a browser navigation and carries no headers, so the
  bearer-only gate was locking out the one consumer it existed for; and a token
  in the query string would not have saved it, because the page's
  sub-resources have relative URLs and no query — a white frame. The panel is
  now served from a first-party path. The authenticated app requests a
  one-use ticket (opaque, 30 s, bound to one cell); the frame's first request
  consumes it — truly one-use: it is torn even if the check fails — and the
  answer sets a viewing cookie: HttpOnly, SameSite=Strict, one hour, and
  `Path` scoped to that cell's panel subtree, so relative sub-resources pass
  and nothing else does. The node token never reaches the browser, a log or a
  Referer. No credential of any kind is forwarded to the panel origin: the
  ticket is stripped from the forwarded query, and `referer` joins the
  stripped headers. Tickets and cookies are not compared at all: they are
  256-bit random secrets looked up by key. The WebSocket upgrade
  accepts the cookie — the panel's sockets start from inside the frame and
  cannot carry headers — while bearer and `?token=` keep working as before.

- **A panel is reachable from another machine, but only toward peers that
  were granted it.** In the pairing model a federated peer is treated as the
  operator itself, which is a coherent choice for everything else — but not
  for panels: behind a panel sits a browser with sessions already
  authenticated, and that kind of access is not revoked by rotating a key.
  `panelAccess` is therefore a per-peer permission, denied by default and
  never inherited: a record written before the field existed does not earn
  the permission by seniority. It is granted one node at a time with
  `nodes panel <node> on|off`, and the redacted view shows it, because it is
  an operator decision, not a secret. The gate is enforced on **two** paths —
  the HTTP route and the WebSocket `forwardUpgrade`, which does not go
  through the route handler and shares none of its checks: a gate written on
  one side only would be a closed door next to an open one, and for a panel
  the open one is the door that matters. A test breaks on exactly that
  removal. The check runs before the allowlist, so a peer without the
  permission cannot even learn whether that cell has a panel.

- **On the federated path the node's own token no longer opens a panel — and
  the viewing cookie finally arrives.** A local process of the hub node could
  reach the federated panel route with no hub token at all: the iframe bypass
  forwarded the request, the last hop re-entered the owner node's API with
  the bearer the proxy had injected for itself, and the owner's panel gate
  accepted it as if it were the local app. The panel *content* of every
  granted peer walked out — not just the status codes. Provenance is now
  decided by a per-process hop proof, signed over method, path and chain and
  verified with a secret no local client can compute: with a verified hop,
  the node bearer no longer earns the content — only a ticket or a cookie
  issued by the owner node does; with no hop, local traffic works as it
  always did; with a hop that fails verification, the request is refused
  rather than guessed at. The same boundary is written twice, on the HTTP
  path and on the WebSocket upgrade, for the reason above. Closing it
  uncovered a second defect that had been hiding behind the first: the
  sanitizer stripped the entire `cookie` header on federation hops, so the
  viewing cookie never reached the owner node and a remote panel served the
  page and nothing else — a frame that looks loaded and stays empty. Now the
  one panel cookie — opaque, per-cell, short-lived, recognizable only by the
  node that issued it — crosses the federation on panel resources, and every
  other browser cookie stays home.

- **A Live gets a designated host cell, a bridge to it, and an eligibility
  that tells the truth.** One cell per node can be designated as the Live
  host — the sidebar star cycles through favorite, host, none — with a
  compare-and-set on a persisted revision: two concurrent designations
  cannot leave two cells marked, and a caller that omits the expected
  revision is refused rather than guessed about. A stopped cell *preserves*
  its designation: eligibility is derived from the roster at read time and
  never persisted. Federation cannot designate someone else's cell — the
  refusal is a distinct 403, not the anti-transitive 404. At startup the
  Live bridges to the designated cell: on native engines it opens its own
  conversation with the cell's working directory and the per-cell prompt;
  the connection is on-demand and never permanent, so a busy cell is not
  disturbed. Every `none` outcome is distinct and declared — disabled, no
  designation, host ineligible, unknown cwd, timeouts, read-only — and past
  the bridge timeout the Live simply starts unpointed, which is the standard
  behavior. Eligibility now looks at the supervisor lease, not just at a
  living session: during grace it is `false` — a supervisor that is dying is
  not a host — and when the lease provider is absent the status says
  `unavailable` instead of quietly promising a guarantee nobody confirmed.

- **Supervisor leases: a host that promised to be alive can prove it.** The
  supervisor of a Live host cell now holds a lease from the server: a stable
  permissioned endpoint, a periodic refresh, an EOF that arms a grace with a
  deadline that cannot be extended, and a reconnect — within the grace, with
  a verifiable transition — that reconstructs the lease after a supervisor
  restart. A server restart is fail-closed: no lease survives it, and the
  recovery needs no shared secret, because the proof is signed with a
  per-installation key. The durable bound is always valued — a missing bound
  used to read as "no limit" and fail open; the refresh renews the bound on
  disk *before* the acknowledgment, so a failed write means no ack and no
  proof; persisted entries are validated for shape and plausibility at boot
  instead of being trusted; and the generation transition accepted at
  reconnect is exactly `+1`, not "anything not older". The supervisor's
  capability never crosses into the child environment.

- **A hung gate is now a red, not a wait.** A test file that leaves handles
  open — servers not fully closed, sockets alive, timers without `unref` —
  produced no failure: every test passed and the process simply never
  exited. The gate hung, and hung looks like slow instead of broken, which
  is the worst way to fail: nobody goes looking for a defect in something
  that still appears to be working. The runner now arms an exit grace once
  the summary is printed, and — because the real occurrences hung *before*
  any summary, on a file whose child process stayed alive — a stall watchdog
  that looks at progress, not at a stopwatch: no reporter output for N
  minutes means hung, and it fails naming the cause. A slow gate is never
  touched: if it works, it prints. The watchdog reads a second TAP reporter
  written to a throwaway file, so watching costs nothing on stdout — the
  first version piped the output and its backpressure sat exactly on the
  tests that measure time. Test concurrency is capped, with the reason
  measured: on a saturated box, timing-sensitive tests fell at random, and a
  gate that teaches you to ignore reds is not a gate. Along the way, the
  temporal thresholds inside the tests were reworked one by one to
  event-driven waits: a test that measures a time without asserting anything
  about the time is not protected by a tight threshold — it is exposed by it.

- **GLM-5.3 in the Z.AI catalog, top effort by default.** The provider
  switched its Coding Plan to GLM-5.3 and answers 5.3 even when 5.2 is asked
  — verified on the wire — so the catalog now says the truth about what
  runs. Only the three Z.AI entries moved: the other sources still serve
  5.2, and aligning them would have been copying a name, not updating a
  configuration. `glm-5.2[1m]` remains selectable: rollback must not require
  a code change. The `[1m]` suffix stays for a reason — it is the CLI's
  window flag, stripped before the HTTP request; the literal string does not
  exist on the wire. Maximum reasoning effort is now the default, extended
  from the previous model: the provider's own measurement has accuracy up
  and tokens-per-task down at the top level, which on a time-window plan
  pays for itself.

- **`removePidfile` verifies the subject.** It was a bare `unlink`: any
  process could delete *another* process's pidfile — the very proof that
  process is alive — leaving whoever governs it believing it dead, or
  adopting an occupied slot. Removal is now legitimate in exactly three
  cases, checked inside the function: the file is ours, the pid is stale, or
  the file is not a readable pidfile at all. `allowLive` is the caller's
  attestation after a verified kill, not a bypass. A test keeps the bad case
  red: another live process's pidfile survives a removal attempt and becomes
  removable again only when that process dies.

## 0.8.58 — 2026-08-11 — "The Numbers Behind the Wire"

- **OpenCode Go models now declare their context.** 0.8.57 shipped the provider
  without a single context window, on the grounds that the preflight measured
  which wire/model pairs answer, not how much context they hold. That was the
  wrong silence: a Codex client with no catalog has no model metadata at all
  and falls back to a default of its own, Claude compacts at a threshold
  unrelated to the model in use, and the generated Pi extension was declaring
  128k for models that hold a million. The limits come from the `models.dev`
  catalogue for this provider — the source the project already treats as
  authoritative for context and output — transcribed for the 22 models in use.
  They remain *declared* numbers rather than ones we measured: a model behaving
  as though it had less should be suspected here before the client.

- **The context follows the model, and only the model.** `glm-5.1` gets its
  202752, not the million belonging to `deepseek-v4-flash`. An id that is
  admitted because it was declared for the engine, but absent from the limits
  table, receives no context at all — inheriting another model's number would
  be worse than having none, and a test breaks on exactly that case.

- **Codex gets a real catalogue.** `opencode-go.json` covers the six pairs
  measured on the Responses wire, with context and truncation policy per model.
  It was loaded into the actual client before being wired in, and each of the
  three reasoning levels it offers was exercised against every one of those six
  models on the live API — eighteen combinations, all accepted — so the menu it
  presents contains no option that fails on use.

## 0.8.57 — 2026-08-11 — "Three Wires, One Subscription"

- **OpenCode Go is a managed provider on Claude Code, Codex-VL and Pi.** One
  subscription, one environment variable (`OPENCODE_API_KEY`), three profiles —
  because the gateway is not one uniform API but three: Anthropic Messages,
  OpenAI Responses and Chat Completions. Each client gets the wire it actually
  speaks, with `deepseek-v4-flash` as the default model on all three.

- **The model lists were measured, not copied from the docs.** The published
  endpoint table assigns each model a single wire, but the gateway translates
  between them, so the table understates what works and overstates it in
  places. Every one of the 25 advertised model IDs was tried on all three
  wires, and a second pass re-tried the failures with sane parameters to tell a
  wire refusal apart from a request the gateway forwarded empty. What went into
  the catalog is that matrix: 12 models on Messages, 6 on Responses, 21 on
  Chat. Three IDs the live catalog still advertises are dead upstream — two
  deprecated, one unavailable — and are in none of the lists.

- **The Claude profile sends the key as `x-api-key`, not as a bearer token.**
  This gateway's Messages endpoint answers `401 Missing API key` to
  `Authorization: Bearer`, which is the shape every other gateway in the
  catalog uses. Copying the neighbouring profile would have produced a cell
  that fails at first use with an authentication error and no obvious cause.
  A test breaks on exactly that substitution.

- **The URL roots differ by client and both are easy to get wrong.** Claude
  receives the root without `/v1`, because the client appends `/v1/messages`;
  Codex-VL receives the base *with* `/v1` and appends `/responses`. A doubled
  `/v1` is a 404.

- **The Pi profile requires the key instead of delegating it.** Auth delegation
  belongs to the providers Pi resolves from its own login store. This one
  exists only as a generated extension whose API key is an environment
  reference, so delegating would have reported a cell as configured while no
  key existed anywhere — a failure deferred to first use. It now fails closed
  before launch, like the other extension-based provider.

- **No context window is declared for these models.** Their real limits on this
  provider have not been measured, and an invented number would quietly become
  the threshold at which cells compact.

- **What is not verified yet.** These profiles are proven at the protocol
  level: every advertised pair was exercised against the live API. They have
  not been exercised inside a running cell, so streaming, tool calls,
  interleaved reasoning and resume remain unverified. The provider also does
  not expose `/v1/messages/count_tokens`, which Claude Code uses for context
  accounting; whether the client degrades quietly or reports an error is not
  yet known.

## 0.8.56 — 2026-08-08 — "The Catalog Learns Its Order"

- **Grok Build is a managed client (`grok.native`).** xAI's `grok` TUI joins
  the engine catalog with authentication fully delegated to the CLI's own
  login (browser, API key or device-code): NexusCrew reads no credential,
  copies no token, and puts nothing secret on argv. The binary is resolved
  from its non-standard install path (`~/.grok/bin`) before the usual
  locations. Like Agy it is backfilled platform-aware on Linux and macOS
  outside Termux — the official aarch64 binary is statically linked and looks
  promising there, but stays out until it is actually proven on a device. A
  cell set to `unsafe` maps to `grok --always-approve`, the flag the CLI
  really has.

- **VL is a managed client (`vl.native`).** The Vivling runtime's inline TUI
  joins the catalog as a local client: authentication belongs to the runtime
  itself, so NexusCrew passes no credential at all. The CLI has no approval
  flags, so the client is standard-only — an `unsafe` request has no argv
  counterpart and is refused fail-closed, including through the per-cell
  override path, and both directions are now pinned by tests. A cell prompt
  cannot be delivered to `vl` (the CLI has no prompt surface); the limitation
  is declared in code and tracked for a UI hint.

- **The catalog's order is now a contract, not an accident.** The array that
  feeds the client menu, the provider menu and the fresh-install seed is
  reordered deliberately and documented as contractual: clients by first
  appearance (Claude, Codex-VL before Codex, Grok, VL, Pi, Agy, Kimi, Shell
  last), providers inside each client by category (native, subscription,
  cloud, local, custom last), legacy entries in a separate closing section.
  Labels drop the redundant `Pi · ` prefix. The seed keeps the same five
  defaults with `claude.native` first — what changes is their order, never
  their set. Six Pi providers stay deliberately out of the UI catalog,
  declared as such in place.

## 0.8.55 — 2026-08-08 — "The Mirror Needs No Hands"

- **Building the public tree is now a pure export.** Five test fixtures existed
  in a sanitized form only on the public branch: every release rebuilt that
  sanitization by hand, and the comparison between the two branches could never
  reveal a miss, because they matched exactly on the unsanitized side. On
  2026-08-07 the step was in fact missed, and the sweep — not the process —
  caught it. Those files are now sanitized at the root, so the public line is
  the working tree minus a fixed list of internal paths, with nothing left to
  redo by hand. The package-cleanliness test introduced in 0.8.54 guards the
  npm side; this closes the same gap on the mirror side.

## 0.8.54 — 2026-08-07 — "Why the Tunnel Was Left Behind"

- **An automatic update no longer leaves the reverse channel behind.** 0.8.53
  said the reason a node stayed down after a restart was not established. It is
  now, and it was not the platform: a manual restart has always stopped the
  tunnel supervisors first, and the automatic update — on the runtime where no
  service manager owns the process — did not. The new service then found a
  supervisor still alive that it could not attribute to itself, so it neither
  stopped it nor started its own, and the reverse channel stayed attached to an
  orphan nobody reconciled. The peer read as down until someone intervened by
  hand. What isolated it was a count, not a theory: on one device, restarts run
  by hand left the peer up twice out of twice, and restarts run by the updater
  left it down twice out of twice. The difference between those two paths was
  this one step.

  Failing to stop the tunnels does not block the update — that is the main job —
  but it is now reported rather than swallowed, because a silent failure here is
  what made this take a day to find.

- **The tool bridge documents all of its tools.** The skill shipped alongside
  NexusCrew described twelve of the twenty tools the bridge exposes; the audio
  surface, the caller-identity probe and the per-cell start diagnostics were
  missing entirely. An agent that cannot read what a tool does uses it by
  guessing. It now covers all of them, along with the mistakes that have
  actually been paid for: a receipt means the text was pasted and submitted, not
  that anything was accepted; a terminal that queues an incoming message while
  it works is healthy, and telling that apart from a stuck one means reading CPU
  time from the right process; a node does not listen on the port you happen to
  know, since each installation picks a free one; and answering a remote caller
  by writing into your own inbox reaches nobody, because that directory is
  per-installation.

- **The published package is checked by a test, not by a checklist.** The sweep
  before publishing was done by hand, from a list rebuilt from memory each time.
  On 2026-08-07 that list covered paths, hostnames and AI attribution but not
  the names of internal working sessions, and 0.8.53 shipped a comment naming
  one. Nothing secret — and nothing that can be taken back, since a version is
  never republished. The check now runs with the rest of the suite, reads the
  published directories from the package manifest rather than repeating them,
  and states a reason for every pattern so that no entry can be quietly dropped
  to make the suite pass. A second test proves the patterns still bite, so an
  emptied list fails instead of turning green.

## 0.8.53 — 2026-08-07 — "Coming Back Up, and Saying So"

Automatic updates are on by default and check every six hours, so a node
installs a new release and restarts itself without anyone watching. That makes
the restart path the most consequential code in the product, and this release
is about what happens when it doesn't work: today a node was measured staying
down for over twenty minutes after a restart, with its tunnel still up, while
nothing anywhere said so.

- **A restart now confirms the service came back.** `nexuscrew restart` used to
  report success as soon as the restart *command* returned — which says the
  command ran, not that anything is answering. The two look identical to whoever
  reads the exit code. The check already existed and was already used by two
  other paths: the auto-updater waits for health and fails if it doesn't come,
  and the Fleet bootstrap does the same, with a comment that literally says "a
  verified restart is needed". It was missing precisely on the command a person
  types by hand — the one where no other code is checking on your behalf.

- **A service that exited after a restart is brought back, once.** On a phone
  there is no service manager to raise the process again: if it goes, it stays
  gone. That was measured — a node stayed down for over twenty minutes after a
  restart, with its reverse tunnel still up, and nothing brought it back. Now,
  when the service does not answer, the port decides what happens: free means
  the process is gone and it is started again *once*; still busy means something
  is holding it without serving, and retrying would only hide that. Once and no
  more — repeating turns a fault into a loop. On a machine where a service
  manager owns the runtime nothing is started alongside it: that is the
  manager's job, and a process it does not know about would race its own unit
  for the port and outlive a stop.

  **Why the process exited is not established.** A plausible story — that the
  restart did not wait for the old process before starting the new one — turned
  out to be wrong on inspection: it does wait, and has since 0.8.17. So this is
  a recovery for a failure whose cause is still open, not a fix for a known one,
  and it is worth knowing which of the two you are relying on.

- **"Peer unreachable" no longer covers two different failures.** With a reverse
  SSH channel, a device that is not connected leaves no listener and the
  connection is *refused*; a device that is connected but whose NexusCrew has
  died accepts the connection and then *resets* it. Those need opposite
  remedies — one is fixed on the network, the other by going to the device —
  and one message sent the investigation to the wrong place half the time. It
  did: four hours were spent in federation and pairing while the defect was a
  service that had not come back on a phone. The two are now named, with the
  port, and an error nobody recognises is still reported as before rather than
  guessed into a layer.

- **The interface reloads itself after the node updates.** With automatic
  updates on, a node updates and restarts while an open app keeps running the
  old bundle. The only way out was closing and reopening it — the banner had to
  be tapped, and because of a service-worker defect fixed in 0.8.52, tapping it
  did not work either. The app now applies the new bundle by itself. Only for
  the case a reload can fix: when the package on the server is newer than the
  interface it serves, no amount of reloading changes that, and it is left
  alone. If the mismatch survives the reload it is not retried — a reload loop
  makes the app unusable, which is far worse than a banner, so the banner
  remains as the fallback. What you were typing is not lost: the composer draft
  was already kept across reloads, which is what made this acceptable. The
  version check now also repeats about once a minute rather than running only
  when the app starts — an app left open in front of someone is precisely the
  case this exists for, and checking only at startup would have made it work
  solely for people who had already closed and reopened it.

- **`nexuscrew autoupdate on|off|status`.** The switch already existed — a
  persisted setting, on by default, with a checkbox in Settings. It was missing
  from the command line, which is where you need it: when a node has updated
  itself and the service did not come back, the interface is the thing you
  cannot open. With the service running the command goes through the API rather
  than writing the file, because writing the file would leave the running
  process with the old value — the setting would read "off" while updates kept
  happening on schedule, and a switch that reads off without switching anything
  off is worse than no switch. If the service is up but not answering, nothing
  is written at all.

- **An error now says when the tool bridge is older than the hub.** Updating
  NexusCrew does not update the MCP bridge of an already running session: that
  process started with the previous code and keeps it until the session is
  restarted. The symptom is cruel — you install a fix, try again, and get the
  *old* error, so you conclude the fix does not work and go looking where the
  defect is not. The check runs only on the error path, which costs nothing in
  normal use and is the only moment it helps; it cannot be cached at startup
  either, since the version that changes is the hub's, and it changes while the
  bridge is running.

- **A long message sent to a cell is no longer pasted and left unsent.** The
  wait between the bracketed paste and the Enter was a constant, while the time
  a terminal interface needs to swallow a paste grows with its size — above a
  certain length the client collapses it, the Enter lands while it is still
  being processed, and it is swallowed. The message then sat in the composer
  while the sender got a delivery receipt. Measured on the same target eleven
  minutes apart: 2900 characters were never processed for nine hours, sixty
  characters were being worked on in twelve seconds. The wait now grows with the
  text, and below 500 characters nothing changes — those were already reliable,
  and slowing them would be a cost paid by everyone for a defect that is not
  theirs. This narrows the window rather than closing it: a receipt still means
  paste and Enter, not acceptance.

## 0.8.52 — 2026-08-07 — "What a Peer May See, and What a Cell May Reach"

- **Each node now has a cryptographic identity, and it changes nothing yet.**
  Every installation generates an Ed25519 key pair; the private half stays in
  its own file, readable only by its owner, and never leaves the device. Public
  halves are exchanged during pairing — inside the act that consumes the
  one-time invite, which is the only moment at which the operator has decided,
  *on both machines*, that these two nodes know each other. Binding a key
  anywhere else would bind it to a channel the peer controls alone.

  Nothing is gated on it. A node running an older version sends no key and
  pairs exactly as before; a malformed key is ignored rather than refused,
  because a fault here must never be able to stop you from pairing a device.
  This is the first step of a per-node authority model, and it is deliberately
  the step with no effect: what it buys is *time*. A key bound today has a
  history in six months; one bound when permissions start depending on it has
  none.

  Pairing is the only thing that writes a key: no other path sets one, so no
  key can be replaced by anything a peer merely asserts. That is the property
  worth having, and it is currently guaranteed by there being no second writer
  rather than by a check — the check belongs with the first path that learns a
  key outside pairing, and arrives with it.

  **What this does not do yet**: peers paired before this version have no key
  and will not have one until they are paired again, so on an existing
  installation the directory starts out empty. Keys are learned only during
  pairing, and replacing one on a peer that already has it means removing that
  peer and pairing it again.

- **A paired node can now be restricted to a subset of your cells.** Pairing
  was all or nothing: a peer saw every cell on the hub and could act on all of
  them. The permission lives in the node store of the hub that owns the cells,
  never in the body of a request, and it is keyed on the cell id — which is
  unique and immutable — rather than the tmux session, which is derived and
  accepts non-canonical overrides. A missing field means `all`: a fail-closed
  default would have silenced an entire fleet on the first upgrade without
  anyone deciding anything, so narrowing stays an explicit act. `selected` with
  an empty list means *no cells*, and it is a different thing from an absent
  field — which is exactly why the mode is its own field instead of being
  inferred from the array.

  The guard sits at the head of the `/api` router rather than on each route,
  because the channels a cell name leaks through are many and growing: reads
  (`/cells`, `/fleet/status` — the list the remote PWA actually uses,
  `/fleet/definitions`, `/sessions` including the terminal `preview`, `/decks`,
  and the `records` of `/diagnostics/logs`) and actions (fleet up, down,
  restart, engine, boot; `cells/send`; creating and deleting sessions; files)
  pass through the same predicate. Every route declares its target in a table
  instead of having one guessed, and an undeclared route that names a cell is
  refused — a 403 on something legitimate is noticed and fixed, a channel
  nobody sees is not. Defining cells is denied to a restricted peer, or it
  would create the cell it is missing and act on that.

  The WebSocket attach honours it too, and without that the rest would be
  decoration: `/ws` attaches a PTY *by session name*, so a peer whose cell we
  had hidden from every list could still attach by guessing `cloud-X`. An
  out-of-scope session is treated as nonexistent — the same code as one that
  really is not there, because answering "it exists but you may not" reveals
  precisely what the scope hides. The scope is set from the node's sheet in the
  interface and with `nexuscrew nodes cells <node> all|none|Cell1,Cell2`.

  **This is not the admin/user class.** Within what it can see, a node in scope
  is still trusted as its owner. Scope answers *which cells*, not *what
  authority* — the second is a layer that does not exist yet.

- **A peer that is not yours does not inherit a restriction of yours.** Two
  peers of the same hub, which do not know each other, stopped seeing each
  other's cells. On the node that answers, the chain is [A, B, C]: the delivering
  peer B is in its store, the origin A is not — and has no reason to be, since a
  transitive peer arrives through a hub that was authorized to route it.
  Treating the unknown as `none` looked like prudence and was a door shut in the
  face of legitimate traffic. The delivering peer's restriction still applies in
  full, and an origin that *is* in the store still carries its own across
  multiple hops; an unknown *deliverer* stays fail-closed, because that one
  spoke to us and authenticated.

- **VL micro-devices are nodes inside NexusCrew.** A bounded bridge carries a
  micro-device's cells to the hub: the node appears in the Settings list and in
  the sidebar, its session is readable in full width, and its commands come from
  the capabilities the device declares rather than from a hardcoded list. The
  hub accepts the `prompt` verb with the same 4 KiB ceiling as the device — two
  different numbers would mean handing the node commands it will refuse while
  returning a `submitted` that reads as "it left". Nodes are aggregated across
  *all* authorized owners, not just the local one: an owner that does not answer
  shows as unavailable instead of silently reading as "no nodes", every node is
  tagged with the owner it came from, and a command is routed to the node's
  actual owner rather than quietly to the local endpoint.

  What does **not** cross the boundary: the arguments and results of tools.
  They are at once the largest and the most dangerous — files, command output,
  possible secrets — and they do not leave even truncated. On the hub the events
  stay in memory and nothing more, one ring per node, lost on restart: the
  durable copy is the journal on the device, and persisting here would extend
  in time a visibility that today is only live. A gap is always reported with
  its count, because a silent absence reads as "nothing happened".

- **Models can be declared in the configuration, without waiting for a
  release.** The model catalogue lived in the package, so a provider publishing
  a new id made it unusable until the next version — four managed profiles have
  `strictModels`, and there an out-of-catalogue id is not a warning, it is a
  cell that does not start. `fleet.json` now accepts `models` alongside
  `engines`, persisted with them: id, the managed profile it applies to, and the
  fields the client expects. The built-in catalogue remains the list of *known*
  models and becomes a default rather than a wall.

  Before declaring one you can ask whether it works, from the models window:
  the check queries the provider's model list — which costs no tokens and
  answers exactly the question asked — and replies with a closed set of
  outcomes. A provider that does not expose the list gives `unverified`, never
  `unknown-model`: "I don't know" must not read as "it does not exist", or the
  right model would be declared nonexistent. And `unverified` is not `ok`: a
  proof that was not obtained does not authorize saying it works.

  Declared models travel with the backup — a round trip used to lose them, and
  the engine that used them was then refused on restore — and they are written
  *before* the engines, in the same mutation, because that order is what makes
  the restore succeed. They also follow the engines across the federation:
  `define-engine` was federated and `define-model` was not, so administering a
  paired node stopped halfway, and the models window now acts on the node you
  are *looking at* — testing a remote node's model against your own fleet
  answers a different question than the one asked.

- **`qwen3.8-max-preview` became `qwen3.8-max` without stopping the cells that
  used the old name.** The preview was promoted and the id changed; with
  `strictModels` that is not a warning but a cell that will not start, and two
  cells in the live configuration used the old name. The rename goes through an
  alias declared in one place and applied *before* the gate, so the old name
  resolves — and resolves to the new one, which means the configuration
  converges by itself at the first rewrite instead of lagging behind a silent
  compatibility. The alias covers declared renames, not arbitrary ids.

- **The same model with and without a tag now gets the same context window.**
  `deepseek-v4-flash:0731` found itself with 180k instead of 1M after upgrading
  to 0.8.51: the context map is keyed without the tag, the direct lookup missed
  it, and the generic 200000 fallback took over — the cell started, worked, and
  had a fifth of the context it should have. The fix is not to truncate at the
  first colon, because some keys have a tag that is part of the model's identity
  (`qwen3.5:397b`, `mistral-large-3:675b`) and a blind normalization would break
  those two to fix this one. The exact key is tried first, the base name only
  after.

- **A cell can be given a named subset of MCP servers.** Cells share one
  configuration, so every cell reached every tool the operator had installed,
  and there was no way to say otherwise. A cell may now declare
  `mcp` with the names it is allowed, and an absent field is not an empty one —
  without it nothing changes, which is what every existing cell gets. Only
  *names* travel, in the process arguments:
  the obvious design would generate one file per cell containing the server
  *definitions*, and on a real installation some of those carry credentials in
  their environment, so the secrets would have been duplicated once per cell.
  Granting is done by denying the complement, because a broader deny beats a
  narrower allow in the client; `mcp: []` uses the wildcard and is therefore the
  exact case. The complement is enumerated from the three sources a session
  really loads — the user configuration, the local scope of the cell's working
  directory, and a project `.mcp.json` — and the window says so, since a server
  from a source nobody enumerates would pass while the operator believed it
  excluded.

- **A cell isolated by credential no longer loses its tools.** NexusCrew gives
  the Claude client a private configuration directory on certain credential
  profiles, which is right — it separates the keys. But the client keeps the MCP
  list in that same file, and in a private profile that list is empty: measured,
  0 servers against the 8 of the main configuration. A cell there ran with no
  memory, no notifications and no web access, and from outside it just looked
  like a cell that does not use its tools. The private profile now points at the
  main configuration for the server list, so the isolation stays on the keys
  where it belongs.

- **A failed cell lookup now says which of the three things went wrong.** One
  message covered every failure — cell absent, node unreachable, id unknown to
  this hub — and it named the cell, so a mistyped node id was read as a missing
  cell and the investigation went where the defect was not. The three cases are
  now distinguished, and the third suggests copying the id from the directory
  rather than retyping it. The same diagnosis was applied to the VL tools.

- **An alert to the operator now crosses the federation.** The notification
  channel was born as cell → operator *on the same host*, with three local
  anchors: the bridge speaks only to loopback, the event hub is a set in that
  process's memory, and the push keys are files of that installation. Anyone
  working from another node received nothing, while the reply reported success
  because those counters count *attempts*, not deliveries. A notification now
  accepts an exact target instance; with a remote one the request travels the
  existing federated route and the node that owns the screen delivers with its
  own subscriptions and its own keys — so a real web push, with the app closed.

- **A refusal the hub writes down nowhere does not exist.** A node could not
  enable Share and the hub refused it thirty times, leaving no trace: the error
  lived only in the toast on the device, which is the one place the hub's
  administrator cannot look. The cause — a reverse-port grant that named another
  peer's port — surfaced only by reading sshd's log as root. The hub now records
  what it refused and why, with the port it attempted, because "channel not
  ready" does not say where to look. The record lives in the diagnostic buffer
  in memory, so it is readable while the service runs and is lost on restart —
  which is enough for the case it was written for, a refusal repeating now, and
  is not a durable audit trail. Related: `nodes test` with no argument now
  tests every direct peer in parallel and ends with the line that existed
  nowhere — which nodes report themselves as shared while their reverse channel
  does not answer.

- **Minting a pairing invite works again on a paired installation.** After
  0.8.51 moved minting to the local installation, the button could not succeed
  on a hub-paired node: the interface still implicitly picked the first outbound
  peer and delegated the minting to it — a path that now answers 404 — and the
  local form disappeared entirely whenever a hub existed, so no route was left.
  An invite is now always minted for the installation that issues it, and the
  panel says which one, which was half the reason the previous behaviour went
  unnoticed.

- **The "new version" banner can be dismissed.** The update button messaged a
  waiting service worker and waited for it to take over, but the worker
  registered no message listener: the message fell into nothing, the fallback
  reload fired, the worker stayed waiting, and on reload the banner came back.
  Permanent by construction, with a button that could not turn it off. Anyone
  with a stuck worker needs to do nothing — the new one activates itself.

- **Mobile fixes.** The keyboard closed on every letter typed into a node's
  prompt field: the sheet's focus effect was armed on a callback the parents
  recreate on each poll, so every polling round stole the focus back from under
  your thumb. `prompt` is now a field rather than a trigger — the interface
  built its buttons from the declared capabilities and sent every verb with no
  arguments, which the device correctly refused. The models window can be left
  without saving: it had only a save button, and while it also closes with
  Escape or a click outside, a phone has no Escape and the backdrop may be out
  of reach. VL cells no longer appear twice in the switcher, and the VL event
  list is idempotent by sequence number — on a slow link the poll period expired
  before the answer, the next tick started from the old cursor, and identical
  rows piled up.

- **Interface language.** Three labels stayed in English whatever the language;
  the cell prompt now explains what it does outside Italian too; two help texts
  promised things about credentials that had stopped being true, and one
  described a backup content that had changed. The end-of-turn label said
  "session ended" on every reply — host, node, cell and pump were all measurably
  alive.

- **The governance surface is pinned by name.** The routes that change who may
  do what on a node are unreachable from the federation for an implicit reason:
  they are not in the allowlist. That holds until someone adds a line, and on
  2026-08-04 the opposite had happened. A test now enumerates them and fixes
  them — and declares what it does *not* cover: `/vl-nodes/invite` is federated
  by design, and if that ever changes it should change with someone noticing.

## 0.8.51 — 2026-08-04 — "Who May Let Someone In"

- **Minting a pairing invite no longer crosses the federation.** An invite is
  bound to the hub's instance id: whoever consumes it joins the hub, not the
  node that asked for it. Exposed through the federated allowlist, any paired
  node could obtain a live invite from your hub and hand it to a third party,
  and the hub's operator would neither act nor know — trust became transitive
  without a decision. A paired node is otherwise trusted as its owner, and that
  is deliberate; this one is different in kind, because it is the capability
  that *admits* a further node. Invites are now minted on the installation that
  will host the new node, and the refusal says so rather than returning a bare
  404. The route had been federated since 0.8.10.

- **The product now says what pairing grants.** A paired node can create a
  session — including a shell — attach to it over the federated WebSocket and
  type into it as the user running NexusCrew, and can define engines and cells.
  That is owner-equivalent authority, it is a property of the current design,
  and until now it was written nowhere. README and `docs/SECURITY.md` state it:
  pair only devices you own. Per-node authority that can be granted, attenuated
  and revoked is on the roadmap and is not implemented.

- **A node row now opens a sheet instead of holding everything.** Each row
  carried its own visibility control, a checkbox for every node on the network,
  an inline editor and a delete confirmation, all expanded at once — with four
  nodes the node's name was already pushed off a phone screen, and the one
  destructive action sat inside a list you scroll with a thumb. The row now
  carries identity and a derived summary; the rest lives in a sheet that rises
  from the bottom on a narrow screen and opens at the side on a wide one.
  Selection shows what is *granted* plus a search, never the whole network as
  checkboxes, and a grant whose node has left the inventory stays visible and
  says so — it is still live on the server.

- **The interface no longer shows Italian to English readers.** Strings in the
  file panel, the grid tiles and the key bar were written in one language, so
  they stayed Italian whatever the interface language was; four new keys now
  carry them in all three. The scroll help also described behaviour that
  changed in 0.8.48, and a guard now pins what that help must explain rather
  than how it phrases it.

- A selection now survives the trip to the Copy button. An application that
  enables any-motion tracking — Claude Code does, Codex does not — receives
  every pointer movement as input, and xterm discards a selection on any input.
  Once a drag ended the gesture was no longer shielded, which is exactly when
  you start moving toward the button: the selection died halfway there, and the
  text stayed copyable only if the mouse never moved — that is, only from the
  keyboard. While a local selection is alive, pointer movement no longer
  reaches the terminal. There is no new mode and no way out to learn: a click
  without Shift still passes through and the selection goes away on its own,
  which is how one cancels a selection anyway.

  0.8.50 kept the selected *text* across this, which is why the keyboard
  shortcut worked; it did not keep the *highlight*, and the highlight is what
  tells you what you are about to copy.

## 0.8.50 — 2026-08-04 — "What You Selected, What You Rely On"

- Selected text no longer disappears before you can copy it. xterm discards a
  selection on any input sent to the application: a keystroke, and — when the
  application has enabled mouse tracking, as Claude Code does and Codex does
  not — a single click, because that click becomes an SGR mouse report. A row
  resize does the same, so on a phone the virtual keyboard alone is enough. The
  practical result was selecting with Shift, releasing Shift to reach the Copy
  button, and finding nothing left to copy before the button was pressed. The
  selected text is now kept locally until you act on it: copy or cancel. The
  highlight may still vanish, since it belongs to the terminal emulator, but
  what you copy does not.

- Touch selection works above your finger everywhere. A long press already
  lifted the working point two rows and drew a caret, so you could see what you
  were taking; selection mode — the branch reached through the SELECT key and on
  every touch after the first — instead used the cell under the fingertip, the
  one cell you cannot see while choosing it. Both paths now behave the same.

- A reverse pool that cannot be fully verified now says what that costs.
  Rotation deliberately refuses to move into a pool whose slots are not all
  proven, and the watcher that would notice a degraded channel is never armed
  while the pool is unverified — so the reverse channel has no self-healing at
  all, and nothing said so. On a live link the active slot proves and the
  standby slots do not, because nothing listens on a reserved port, which makes
  that the steady state rather than an exception. The verdict and the safety
  gate are unchanged; the state is now reported for what it is. A verification
  run also no longer stops at the first slot that fails to prove, so one broken
  standby can no longer hide a healthy one behind it, and the outcome carries
  which slots failed and with which code.

## 0.8.49 — 2026-08-04 — "Whose Identity"

- Share can be enabled over a reverse channel again. A reverse slot listener
  answers an ownership challenge signed over `(port, generation, instanceId)`,
  and the far end builds that challenge with the id of *this* installation —
  us, as seen from there. The listener announced the id of the **remote** node
  instead, so the two ends signed different tuples and the proof never matched.
  The refusal arrives as a typed `409`, which is final by design, so no amount
  of retrying could help and Share stayed off. Present since 0.8.45. The
  listener now announces its own instance id, and refuses to open at all when
  that id is unknown rather than opening one nobody can validate.

- A failed Share now says why. The server had already classified the failure
  and redacted it — `code` and `detail` travelled in the response — but the
  interface showed only the headline, which is the same four words whether the
  peer is unreachable, the credential was refused, the hub answered 5xx or a
  slot proof was refused. Both are now shown.

## 0.8.48 — 2026-08-04 — "Federated Terminal, Scroll and Names"

- Federated terminals no longer stay black. A WebSocket upgrade arriving on a
  reverse slot listener now takes the same routing as the primary listener.
  Until now those per-slot listeners served the Express app but had no
  `upgrade` handler, so the upgrade fell through to the SPA catch-all and the
  peer answered `200` with `index.html` instead of `101 Switching Protocols`:
  the cell was listed but its terminal never received a byte. Every peer
  reached through the reverse pool was affected. `attachUpgrade` is now a
  required dependency of the slot listeners, so a listener that serves the app
  without upgrade routing cannot be created by omission.

- Scrolling now reaches the application that owns it. Wheel and finger drag
  used to always drive tmux copy-mode, so in a cell running an app that
  enables mouse tracking (Claude Code does, Codex does not) the gesture
  browsed a scrollback that app never wrote as a log — repaint frames and
  status bars instead of a transcript. When the application has enabled mouse
  tracking with SGR encoding, wheel and drag are now delivered to it as SGR
  wheel reports and it scrolls itself; every other case keeps the previous
  behaviour, and a readonly terminal still never sends PTY input. Tracking
  negotiated with a legacy (non-SGR) encoding also keeps the previous
  behaviour rather than sending bytes the application cannot decode. A terminal
  reset clears that negotiation too, and coordinates negotiated in pixels keep
  the previous behaviour rather than sending cell numbers under a pixel
  contract.

- A WebSocket that never authenticates is now closed. The upgrade is accepted
  before authentication because the token travels in the first frame, and
  nothing bounded the wait for it: a socket that never sent an attach stayed
  open and unauthenticated indefinitely, on every listener serving the app.

- Turning Share on right after a pairing no longer fails. The reverse channel
  is established a moment before it is announced, so the hub could not accept
  it yet and answered with a bare 409: the peer treated that temporary state
  as final, rolled the whole transaction back and left Share off until the
  operator tried again by hand. The hub now marks it with a typed
  `share-channel-not-ready` code and waits a longer but still bounded window,
  and the peer retries a bounded number of times before giving up. Only what is
  demonstrably transient is retried — a channel not up yet, a slot proof that
  could not be obtained, a peer answering 5xx — while an invalid credential, a
  mismatched slot proof and the wrong node at the end of the tunnel are final
  and reported as such.

- Turning Share off no longer claims more than it proved. Closing the reverse
  channel returns false when ownership cannot be demonstrated, which quarantines
  the channel rather than tearing it down; that outcome was dropped, so the
  store could read private while the pool was still alive. Both the off path and
  the rollback now report it as `reversePoolPending`, including when the close
  throws, and the operator sees it in Settings instead of reading "revoked".

- A cell can now carry a readable name, and that name travels. Until now a cell
  was known only by its id, which is also its tmux session name, so a node
  reached over the federation showed the remote id rather than what the operator
  had called the cell. A cell definition accepts an optional `label`, editable
  from Fleet, kept distinct from the id and from the tmux session; it is
  reported by fleet status, `/api/cells`, the MCP cell tools, the federated
  directory and the node topology in transit, and it survives an export/restore
  round trip and a stale topology cache. A label is self-declared data: it is
  trimmed, required to be printable and bounded to 64 characters at every
  boundary it crosses, including the ones a peer can reach, and a routed peer's
  label is marked as reported rather than verified.

## 0.8.47 — 2026-07-31 — "Kimi First-Run Corrective"

- The Kimi engines (`kimi.native` and the Claude Code "Kimi Code" provider)
  no longer receive the cell prompt on the process command line. The prompt
  is delivered to the interactive prompt only, at most once per process
  generation, after a real readiness classification of the visible terminal.
- Login screens, the Claude custom-API-key consent dialog and
  onboarding/trust dialogs are treated as **not ready**: nothing is pasted
  and no Enter is sent, so a bootstrap prompt can never be lost behind a
  dialog, and the cell session is left alive for the operator. When the
  terminal stays not ready past a bounded wait, the up response carries a
  bounded `actionRequired` code with a constant-catalog recovery hint — for
  "Kimi Code" the `/config` → "Use custom API key" path (never the Anthropic
  `/login` flow), for `kimi.native` the CLI's own device-code login.
- Prompt delivery is a single bracketed paste followed by a separate Enter on
  the exact pane, with a random per-send buffer and a `0600` temporary file.
  There is no automatic retry after any paste attempt (a partial composer
  state can never be doubled); a supervised restart performs at most one new
  classified delivery for the new generation. Legacy `send-keys` custom
  engines keep their paste-without-Enter contract on the same safer
  transport.
- The PWA surfaces the recovery hint when an up action reports
  `actionRequired` (App, session list and Fleet tab).

## 0.8.46 — 2026-07-31 — "Native Kimi"

- The Fleet gains a native Kimi Code CLI engine (`kimi.native`) that launches
  the official `@moonshot-ai/kimi-code` binary directly in the cell's working
  directory. Authentication and providers stay with the CLI (device-code
  login, `config.toml`); NexusCrew never reads, stores or injects Kimi
  credentials, and existing installations receive the engine through an
  idempotent, collision-safe backfill.
- The engine defaults to interactive (standard) permissions. The unsafe
  policy maps to `--yolo`, which auto-approves regular tool calls while the
  agent may still ask questions; the fully autonomous `--auto` mode is
  deliberately not exposed.
- Because the CLI documents no interactive prompt flag (`kimi -p` is
  non-interactive and skips the TUI), the cell prompt is never placed on the
  command line: it is delivered with bracketed paste once the session is
  ready, including on supervised restarts.
- The Claude Code "Kimi Code" provider (`claude.kimi-code`) is unchanged and
  remains the managed K3 path with the 1M-context profile. The PWA presents
  the two paths under distinct names ("Kimi Code CLI" vs "Kimi Code") with an
  explanatory notice, and login-delegated engines no longer show a misleading
  credential KEY section.

## 0.8.45 — 2026-07-30 — "Resilient Directory"

- Fleet cell-directory reads no longer wait for external model catalog discovery.
  A stalled optional engine binary therefore cannot make the MCP bridge present
  a reachable local Fleet as unavailable.
- External model discovery has a bounded five-second budget and caches failures
  as well as successful results, preventing repeated hung subprocess calls.
- The MCP cell directory now marks a local timeout explicitly, so a degraded
  bridge can be distinguished from an unreachable remote node.
- Share activation now performs an authenticated, non-scanning preflight on
  the hub-assigned reverse port. A listener owned by the same verified peer is
  accepted; an unverified occupied port returns an actionable conflict without
  restarting or publishing the private tunnel.
- Peer health reports a reverse listener that remains active while Share is
  disabled, while `nexuscrew status` now states Share enabled or disabled for
  inbound peers. These diagnostics never terminate a peer tunnel automatically.
- Shared peers can use an operator-preauthorized three-port reverse pool. The
  product never writes `authorized_keys`; legacy or incompletely granted peers
  remain private/usable and are diagnosed as not rotatable instead of guessing
  another SSH port.
- A peer proposes a pool slot over its existing private channel and the hub
  assigns a bounded lease and generation. Rotation runs only after all slots
  have been independently verified, tries one candidate per ten-minute window,
  and quarantines failures rather than killing unknown listeners.
- Slot ownership now uses a per-slot HMAC proof with a fresh challenge. The
  hub never sends a peer bearer credential to a listener it is investigating;
  a relayed proof from a different slot is rejected. Retired pool bases are
  never reused automatically, protecting against stale `permitlisten` grants.

## 0.8.44 — 2026-07-28 — "Deliberate Switch"

- The mobile cell quick rail now separates selection from switching: choose a
  row, then use the explicit open action, which rechecks the target live before
  changing terminal. A touch on the rail never switches session on its own.
- Reorder cells with their dedicated drag handle. The saved order is shared by
  the mobile rail, main roster and desktop sidebar; it retains unmanaged tmux
  sessions and restores an inactive cell to its earlier place when it returns.
- The quick rail continues to show freshly verified active cells by default,
  retains degraded cells as warnings, refreshes routed Fleet state while open,
  and keeps an explicit all-cells view for inventory and recovery work.

## 0.8.43 — 2026-07-28 — "Quick Truth"

- The mobile cell switcher is now a bottom-left quick rail that lists only
  freshly verified live cells by default. It refreshes local and routed Fleet
  state while open, verifies a target again before switching, retains degraded
  cells as explicit warnings, and keeps a deliberate **all cells** view for
  Fleet inventory and recovery work.

## 0.8.42 — 2026-07-28 — "Steady Hand"

- Touch selection no longer hides its own endpoint under the finger. A long
  press keeps its anchor and moves an offset caret two rows above the touch
  point, inverted near the top edge, so the text being selected stays visible.
- KeyBar arrow and page keys repeat while held, like a physical keyboard: an
  initial delay, then a steady stream that stops on release, on leaving the key,
  on cancel, and when the page loses focus or visibility.
- The Settings tab bar is a single scrollable row with edge cues and auto-scroll
  to the active tab, instead of a grid that left an empty cell and used a third
  of a phone screen.
- The mouse wheel now browses tmux history in every case, matching the finger
  drag. The Shift modifier no longer switches to application page keys.
- Updates the frontend build toolchain (postcss 8.5.23) to clear a path
  traversal advisory in the source-map loader. Build-only dependency: the
  published package was never affected.

## 0.8.41 — 2026-07-28 — "Open Screen"

- New NexusCrew-created sessions keep tmux `alternate-screen` off by default, scoped only
  to the created session and its later windows. Full-screen TUI output now
  remains in tmux history for mobile drag and normal scrolling; set
  `alternateScreen: true` or `NEXUSCREW_ALTERNATE_SCREEN=1` to opt out. The
  change is not retroactive, so a `vim`, `less` or `htop` screen remains visible
  after it exits.
- `nexuscrew doctor` warns, without changing tmux configuration, when the
  normal-screen mode is active and `history-limit` is below 10000.
- Moves diagnostics under System in settings and groups the System panel; the
  alternate-screen toggle lives in the diagnostics section.
- Explains what a shared audio group does before stating what it is not.
- Adds a mobile cell switcher: a left drawer opens from the key bar for fast
  switching between cells without returning to the session list.

## 0.8.40 — 2026-07-27 — "Shared Voice"

- Adds opt-in **Audio Share**, a backend-native TTS path for a specific
  authorized node with an actual speaker. It is distinct from the existing
  browser-only notification voice, so synthesis no longer depends on a PWA
  tab remaining focused in the foreground.
- Supports local native adapters on Android/Termux (`termux-tts-speak`), macOS
  (`say`), and Linux (`espeak-ng`, with an explicit `spd-say` fallback). The
  implementation reports adapter start rather than inventing audibility from a
  successful exit code; physical output remains a device-side check.
- Adds local Audio settings: consent defaults off, redacted capability,
  fixed-text explicit test and a sovereign local Stop. Share, visibility and
  audio consent remain three independent controls; a remote peer cannot grant
  audio consent through federation.
- Adds signed MCP commands for exact node speech and caller-scoped receipts:
  `nc_speak`, `nc_speak_status` and `nc_speak_stop`. The MCP bridge derives a
  live Fleet origin through a node-local HMAC proof; a UI token, body field or
  header cannot impersonate a cell.
- Adds local named target groups (up to eight exact instance IDs): ordered
  primary/failover or explicit fan-out, per-endpoint receipts, target-side
  ACL/consent/READONLY/rate checks, group Stop, bounded TTL storage and no
  aggregate success boolean. `nc_play_audio` is deliberately not introduced.
- Makes reverse-forward Share failures recoverable: a repeated bind/forward
  failure enters a diagnosed degraded state and retries at a bounded cadence,
  instead of requiring the user to toggle Share off and on after a mobile
  reconnect.
- Adds explicit Fleet credential-source policy (`auto`, environment or
  NexusCrew store), preserves legacy cells as no-op `auto`, and removes the
  conflicting provider environment set when the local store is selected.

- New NexusCrew-created sessions keep tmux `alternate-screen` off by default, scoped only
  to the created session and its later windows. Full-screen TUI output now
  remains in tmux history for mobile drag and normal scrolling; set
  `alternateScreen: true` or `NEXUSCREW_ALTERNATE_SCREEN=1` to opt out. The
  change is not retroactive, so a `vim`, `less` or `htop` screen remains visible
  after it exits.
- `nexuscrew doctor` warns, without changing tmux configuration, when the
  normal-screen mode is active and `history-limit` is below 10000.

## 0.8.39 — 2026-07-25 — "Honest Peer"

- Fixes `nexuscrew nodes test` and `nexuscrew nodes doctor` falsely reporting a
  broken pairing for healthy outbound peers. The commands no longer present a
  per-peer federation credential to `/api/config`, which correctly accepts only
  the remote browser/UI token and therefore returned a misleading `401`.
- Probes the authenticated `/federation/health` endpoint instead, matching the
  live topology health path and binding a successful response to the expected
  peer instance ID. A real federation `401` remains an actionable `token-ko`;
  transport, payload and identity failures remain distinct health failures.
- Keeps the diagnostic read-only, never returns or logs the peer credential,
  and preserves the existing inbound, tunnel-down and missing-token behavior.
- Gate: **1,068 isolated Node tests** (1,067 pass / 1 platform skip),
  **300/300 frontend tests**, production PWA build and zero production
  dependency vulnerabilities in both dependency trees.

## 0.8.38 — 2026-07-25 — "Right Voice"

- Adds an optional, validated `lang` field to `nc_notify` and carries it through
  the HTTP API, live event frame and Web Push metadata. Supported Italian,
  English and Spanish locales accept both base and BCP-47 forms such as
  `it-IT`; malformed or unsupported values fail closed.
- Makes spoken alerts prefer the notification's declared content language
  instead of the interface language. Existing MCP clients that do not yet send
  `lang` retain a conservative compatibility path: only a sufficiently strong
  body-language signal can override the UI fallback, while short and mixed
  technical titles never decide the voice.
- Normalizes full locale tags, case and whitespace. Unknown language now leaves
  `SpeechSynthesisUtterance.lang` as the empty browser default instead of
  silently forcing `en-US` or assigning a stringified `undefined` sentinel.
- Selects an installed voice that matches the resolved language when available.
  The cache is populated synchronously, refreshed by `voiceschanged`, never
  delays or reorders the speech queue, and leaves `utterance.voice` untouched
  while the browser reports no matching voices.
- Labels fixed Italian service notifications for questions and delivered files
  explicitly, preserves the localized preview/priming gate, and keeps all
  existing queue, focus, privacy, redaction and visual-delivery boundaries.
- Gate: **1,063 isolated Node tests** (1,062 pass / 1 platform skip),
  **300/300 frontend tests**, production PWA build and zero production
  dependency vulnerabilities in both dependency trees.

## 0.8.37 — 2026-07-25 — "Wheel History"

- Restores desktop mouse-wheel browsing of tmux history inside writable
  alternate-screen TUIs such as Codex, Claude, vim, less and htop. A normal
  wheel gesture now enters or advances tmux copy-mode instead of accumulating
  against a page-sized threshold and appearing inert.
- Keeps an explicit escape hatch for applications that own their viewport:
  `Shift` + wheel continues to send raw PageUp/PageDown input. Normal-screen
  and readonly terminals remain server-side, mode changes discard incompatible
  remainders, and action bursts stay bounded.
- Leaves the mobile touch path unchanged. Finger drag continues to browse tmux
  history with the existing touch-specific scroll override.
- Replaces the mismatched animated mobile showcase in the public README with
  one consistently scaled static terminal view and removes the obsolete GIF.
- Gate: **1,059 isolated Node tests** (1,058 pass / 1 platform skip),
  **295/295 frontend tests**, production PWA build (168 modules) and zero
  production dependency vulnerabilities in both dependency trees.

## 0.8.36 — 2026-07-24 — "Clean Relaunch"

- Makes macOS service and Fleet LaunchAgent reinstalls wait until `launchd`
  has actually removed the previous job before bootstrapping the replacement,
  preventing intermittent unload/bootstrap races during upgrades.
- Bounds the unload check to five seconds and fails closed instead of leaving a
  partially applied activation when a successfully stopped job never
  disappears.
- Keeps Settings service regeneration non-activating on every platform: the
  unit is rewritten atomically, but applying it still requires the explicit
  service restart already shown by the UI.
- Adds opt-in, browser-local spoken alerts for new live PWA notifications.
  Enabling the setting runs an honest native delivery test and speech remains
  gated on a successful test for the current page session; unsupported, silent
  or failing engines degrade without affecting the visual toast or SSE channel.
- Speaks only from the visible, focused NexusCrew window and cancels on blur,
  background, opt-out or unmount. Duplicate reconnect frames are suppressed
  for 60 seconds, the normal queue keeps at most the two newest pending alerts,
  high urgency preempts it, and a 30-second watchdog advances past a stuck
  browser utterance.
- Leaves Web Push unchanged as the best-effort hidden/closed-app path. Speech
  uses the device voice and current UI language without a server audio route;
  credential-shaped values and private home paths are redacted first. The
  preference is off by default, works under server READONLY and is synchronized
  across windows for the same browser origin.
- Documents the one-speaker boundary: focus prevents duplicate speech across
  windows on one device, while separately opted-in devices can each speak by
  design. Persisted questions are never replayed; only new live notification
  frames enter the speech manager.
- Gate: **1,059 isolated Node tests** (1,058 pass / 1 platform skip),
  **293/293 frontend tests**, production PWA build (168 modules) and zero
  production dependency vulnerabilities in both dependency trees.

## 0.8.35 — 2026-07-23 — "Contained Fleet"

- Keeps Fleet rows inside the Settings panel on phones and narrow windows.
  Long cell and node names now truncate with an ellipsis instead of widening
  the row and clipping its controls; desktop layouts and Fleet dialogs remain
  unchanged.

## 0.8.34 — 2026-07-23 — "Local Forms"

- Adds the portable `fill-forms` skill for locally inspecting, filling and
  visually validating PDF and DOCX forms. It supports named AcroForm fields,
  coordinate overlays, checkboxes, character boxes, optional user-provided
  fonts and explicitly authorised signature images.
- Ships bounded Python helpers for PDF inspection, atomic PDF output, DOCX
  placeholder replacement and signature-background cleanup. They preserve the
  blank source, refuse silent field omissions and existing-output replacement,
  install no dependency automatically and make no network request.
- Keeps canonical instructions in English while selecting the user-facing
  language from the explicit preference, current request or reliable locale.
  Document wording and field values remain unchanged unless translation is
  explicitly requested. Filling never implies authorisation to sign, send or
  submit.
- Self-heals stale tunnel pidfiles after Android reuses a PID under another
  app UID. An `EPERM` ownership probe is no longer accepted as a live
  NexusCrew supervisor: the foreign process is never signalled, the stale
  pidfile is removed and the configured OpenSSH tunnel starts normally.
- Repairs legacy Termux:Boot definitions automatically on service start and
  restart. Both the HTTP runtime and Fleet companion enter the stable user
  home before they can create tmux, then installed scripts are regenerated
  atomically without changing the configured port, token, pairing state or
  the user's boot opt-in.

## 0.8.33 — 2026-07-23 — "Cold Boot"

- Restores Fleet on a true cold boot where no tmux server or default socket
  exists yet. The expected `error connecting to … (No such file or directory)`
  response is now treated as an empty tmux inventory, allowing the boot
  companion to create the shared server and start every `boot:true` cell. The
  migration inventory command uses the POSIX `C` message locale while
  preserving UTF-8 character handling, so this classification remains
  deterministic on localized Linux, macOS and Termux hosts.
- Keeps migration fail-closed for unexpected tmux failures such as permission
  errors, malformed output, ambiguous legacy sessions and rename collisions.
  The regression reproduces the exact stderr observed after reboot and verifies
  both provider availability and safe persistence of dotted cell identities.
- Adds an optional MCP companion guide and machine-readable catalog for
  structured Memory, searchable MSA knowledge, bounded Crew delegation and
  Mail. Agents discover existing tools first, recommend a companion only for a
  requested missing capability and never install or configure it without
  consent.
- Ships generic public `memory`, `vl-msa`, `crew` and `mail-assistant` skills.
  Their canonical instructions are in English and user-facing output follows
  the user's explicit preference or request language; Mail reply drafts follow
  the thread language unless overridden. No account, identity, folder,
  credential or machine-specific path is bundled.

## 0.8.32 — 2026-07-22 — "Touch History"

- Restores continuous mobile finger-drag navigation of tmux history in every
  terminal buffer, including alternate-screen AI clients such as Codex, Claude
  and Agy. Each 24 px of vertical travel again enters/advances tmux copy-mode by
  three lines, so a normal phone swipe is no longer discarded at touch end.
- Keeps desktop-wheel ownership unchanged: writable alternate-screen programs
  still receive bounded Page Up/Page Down input, while normal and readonly
  terminals use server-side tmux scrolling. Double tap, long-press selection,
  multi-touch cancellation, KeyBar and virtual-keyboard controls are unchanged.
- Stops composer controls from refocusing the textarea after dictated or typed
  input. Send hides/blurs the virtual keyboard best-effort, while history
  selection and input-size controls remain unfocused; only a direct textarea
  tap (or the configured terminal double tap) opens it.
- Adds a realistic regression using a 120 px swipe inside a 300 px terminal;
  the test fails on 0.8.31 with zero actions and passes only when five tmux
  scroll actions are emitted.

## 0.8.31 — 2026-07-22 — "Safe Identity"

- **tmux session naming for dotted cell ids.** tmux silently normalizes `.` to `_`
  in session names, so a cell whose id contains a dot (e.g. `agy.native`) could no
  longer be targeted by its nominal `cloud-<id>` name. Dotted ids now map
  deterministically to a dot-free, collision-free session name (`cloud-v2-…`, 55
  chars); ids without a dot keep the historical `cloud-<id>` name, so the existing
  sessions are never renamed. The real `tmuxSession` for any cell is always
  available from `nc_cells` and the Fleet UI — use that rather than guessing
  `cloud-<Cell>` for dotted ids. Cell launches are now staged (inert placeholder →
  window-local `remain-on-exit` on `@N` → `respawn-pane` on `%N`) so setup and
  early-exit diagnostics use stable tmux object IDs. Any pre-existing legacy
  session is migrated in place via `rename-session -t $N`
  (preserving the session id and the operator's attach).
- **Agy as a managed primary client** on Linux and macOS (non-Termux), with auth
  delegated to Agy's own local login (no credential store read or copied),
  `standard`/`unsafe` permission policies (`unsafe` adds
  `--dangerously-skip-permissions`, consistent with the other clients),
  free-text model selection, and an optional `--prompt-interactive` prompt passed
  as the last argument. Termux and Windows keep using Agy through `shell.local`
  with a per-cell `agy` command. Added to existing installs by an idempotent,
  non-destructive, platform-aware backfill.
- **Share revocation now converges as authorization, not availability.** Turning
  Share off persists private intent, withdraws the node from its hub over the
  still-live private forward, and only then replaces the local tunnel without
  its reverse channel. Authorized operational discovery (topology, decks and
  MCP cell directories) removes the owner after the hub acknowledgement, while
  a merely unreachable node remains visible as stale/offline. Partial failures
  remain explicit and are retried with bounded, structured boot diagnostics.

- **Selective mobile-UX PR #1 (UI only).** Three client-only behaviours ported
  onto the 0.8.31 candidate, no merge of PR #1:
  - **Optional compact KeyBar.** A new `keybarLayout: "full" | "compact"`
    preference (default `full`) renders a one-row compact bar with an expand
    toggle that temporarily reveals the exact full key set without rewriting
    the stored preference; the tall Enter and `showKeybarEnter=false` (no gap)
    apply to both layouts. Editable in Settings → Input (IT/EN/ES), reset-safe
    and synced across windows; a layout change never remounts xterm or
    reconnects its WebSocket.
  - **Live-DOM composer submit during IME.** Explicit submit reads
    `textareaRef.current.value`, syncs the React draft and sends the visible
    text after newline normalization — preserving the empty no-op, the
    failed-send draft, history, STT and the focus policy.
  - **Alternate-screen scroll as PageUp/PageDown.** A pure bounded plan routes
    writable alternate-screen (vim/less/htop) vertical gestures to raw
    `ESC[5~`/`ESC[6~` PTY input with a page-sized threshold; normal-screen and
    any readonly terminal keep the server-side `scroll-up`/`scroll-down`
    actions. Integrated into both wheel and touch paths without weakening
    double-tap unlock, long-press selection, multi-touch or VirtualKeyboard.

## 0.8.30 — 2026-07-22 — "Focused Control"

- Makes every owner/node name in the top deck bar an explicit expand/collapse control. Newly seen
  nodes start collapsed, each deck shows a compact live activity dot, and browser-local choices
  synchronize across open NexusCrew windows without exposing topology or presence to other nodes.
- Adds a full-height mobile Enter key beside Page Up/Page Down and a dedicated **Settings → Input**
  panel. Key-bar and speech-to-text actions keep the software keyboard closed by default, terminal
  input requires a nearby double tap, and every behavior can be changed or reset per browser.
- Hardens the mobile gesture state machine for movement, long press, cancel, blur, VirtualKeyboard
  geometry changes, visual-viewport recovery and sequential two-finger releases. Preference changes
  do not remount xterm or reconnect the terminal WebSocket.
- Runs configured Shell commands through an interactive login invocation on known POSIX shells so
  user PATH entries such as `agy` resolve while retaining the private launch broker. Immediate
  non-zero exits now surface a bounded `SHELL_COMMAND_FAILED` cause; successful one-shot completion
  and commands that remain active are reported distinctly.
- Adds the read-only `nc_cell_diagnostics` MCP tool for one exact local Fleet cell. It returns the
  configured Shell command with bounded credential redaction and the latest closed spawn/start
  failure cause, rejects remote targets, and preserves the existing local active-caller ACL.
- Extends regression coverage for cross-window input preferences, listener cleanup, IME relocking,
  multi-touch cancellation, redaction of generic uppercase environment assignments and the complete
  DeckBar/mobile-input/Shell/MCP integration.
- Gate: **998 isolated Node tests** (997 pass / 1 platform skip), **192/192 frontend tests**,
  production PWA build and zero production dependency vulnerabilities in both dependency trees.

## 0.8.29 — 2026-07-21 — "Stable Fleet Boot"

- Keeps the optional Fleet boot companion rooted at the stable user home on Linux, macOS and
  Termux. It can no longer create the shared tmux server from a replaceable npm package directory
  and leave later cells with an orphaned working directory after an update.
- Makes smart startup inspect and migrate both the main service and the Fleet companion. Startup
  fails closed unless regeneration, service activation and an explicit runtime restart all succeed,
  so an already-active unit cannot keep the old working directory. A private durable marker retries
  interrupted or failed migrations on the next start; a missing optional companion remains a
  non-blocking doctor warning.
- Validates imported Fleet working directories before persistence and redacts the active Shell
  command together with the existing prompt and environment secret values.
- Extends source-side diagnostic redaction to macOS home-directory paths in addition to Linux
  and Android home paths.
- Gate: **987 isolated Node tests** (986 pass / 1 platform skip), **93/93 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities in both dependency
  trees.

## 0.8.28 — 2026-07-21 — "Portable Workspaces"

- Makes Fleet backups portable across devices. Version 3 archives store a validated home-relative
  `cwdRel` instead of an absolute working directory; legacy v1/v2 archives remain readable, while
  foreign or missing paths fail closed and can be repaired explicitly from Settings.
- Adds **Shell** as a standard device-local Fleet engine. NexusCrew resolves the interactive shell
  at launch time, so no device-specific executable path is persisted. An optional per-cell command
  runs through the same shell as one opaque `-lc` string, disables restart supervision and returns
  the cell to the stopped state when complete.
- Keeps Shell commands bounded and private to cell definitions and portable backups. They are never
  exposed through status, topology, node inventory or diagnostics; prompt, model and unsafe policy
  controls do not apply to Shell.
- Preserves bounded Fleet launch causes as closed `code`/`phase` metadata. Preflight, launch-broker,
  tmux creation, readiness and spawn failures remain distinguishable without recording raw paths,
  arguments, environment values, prompts or credentials.
- Roots generated Linux services and Termux:Boot scripts at the stable user home, matching the
  macOS fix from 0.8.27. Smart startup repairs legacy service definitions, and `nexuscrew doctor`
  detects orphaned tmux working directories and stale or untrusted Termux server preloads without
  killing user sessions automatically.
- Gate: **980 isolated Node tests** (979 pass / 1 platform skip), **93/93 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities in both dependency
  trees.

## 0.8.27 — 2026-07-21 — "Portable Control"

- Restores Fleet and shell launches on current Android/Termux builds by preserving only a
  validated, owner-safe `libtermux-exec` preload under the active Termux prefix. The related
  Node-shebang workaround now detects the Termux runtime layout even when Node reports Linux.
- Surfaces stable, sanitized `ENOENT`/`EACCES` client-spawn diagnostics without exposing command
  paths, arguments, environment values or credentials, and adds an actionable `nexuscrew doctor`
  check for the Termux execution bridge.
- Keeps macOS LaunchAgents rooted at the stable user home rather than the replaceable runtime
  directory, with a blocking doctor check for stale launchd working directories.
- Adds viewer-local aliases for routed nodes, keyed by stable instance identity and stored in a
  private local file. Aliases change display text only; remote labels, routes, owners and topology
  remain untouched and the mutation is never federated.
- Adds **Settings → Diagnostics** with bounded, structured, source-redacted records, temporary
  5/15/30/60-minute verbose windows, filtering, pause, export, clear and routed read access.
  Warning and error records remain available while verbose mode is off.
- Uses the logical Fleet cell name as the visible cell title on mobile, desktop overlays and grid
  tiles, while retaining technical route context only as non-primary metadata.
- Updates the production lock to `body-parser@1.20.6`.
- Gate: **931 isolated Node tests** (930 pass / 1 platform skip), **70/70 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities in both dependency
  trees.

## 0.8.26 — 2026-07-20 — "MCP Identity"

- Makes MCP caller resolution directly diagnosable through the read-only `nc_identity` tool.
  The diagnostic works without a token or resolved session, reports only non-sensitive source
  and presence metadata, and returns stable missing/invalid identity codes with remediation.
- Keeps identity-gated tools fail-closed while improving their error contract. A missing or
  invalid tmux identity can no longer be mistaken for a transport failure, and `nc_notify`
  continues to degrade safely to an unknown sender.
- Documents the explicit `env_vars` name allowlist required by clients that clear the MCP stdio
  environment, including the matching repeatable `codex-vl mcp add --env-var NAME` form. Values
  remain outside command arguments and configuration files.
- Extends `nexuscrew doctor` with a non-failing MCP identity check: PWA-only users receive at
  most an informational warning, while MCP users can see whether `TMUX` or
  `NEXUSCREW_MCP_SESSION` is observable in the current process.
- Stabilizes the writable-provider-file security fixture across differing CI umasks without
  weakening the production permission check.
- Gate: **888 isolated Node tests** (887 pass / 1 platform skip), **39/39 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities in both the root
  and frontend dependency trees.

## 0.8.25 — 2026-07-19 — "Token Plan"

- Adds Alibaba Token Plan Personal as a first-class managed provider for Claude Code,
  Codex-VL and Pi, with `qwen3.8-max-preview` as the default and one fixed local credential
  reference, `ALIBABA_CODE_API_KEY`. Credential values stay in the existing write-only
  credential layer and selected child environment; they never enter engine definitions,
  generated extensions, argv, status responses, logs or the package.
- Configures Claude Code against the plan's Anthropic-compatible base with isolated private
  state, a 983,616-token context and explicit Qwen aliases for model, Sonnet, Opus, Haiku,
  subagents and Fable. The API-key variable remains empty while the resolved value is supplied
  only through the authentication-token variable expected by the client. Selecting a non-default
  plan model keeps every alias aligned with that model and omits qwen3.8-only context and effort
  overrides.
- Configures Codex-VL through the Responses wire API with a Qwen-only plan allowlist and a
  packaged qwen3.8 catalog: 95% effective context, `xhigh` default reasoning, text and image
  input, original image detail and parallel tool calls disabled. The profile has no OpenAI or
  pay-as-you-go fallback.
- Gives Pi a private, value-free provider extension. Response-capable Qwen models use Pi's
  Responses adapter; GLM and DeepSeek use Chat Completions with `reasoning_content` preserved
  across assistant and tool replay. Standard permissions remain the only supported policy.
- Packages the portable `alibaba-token-media` skill for Claude Code, Codex, Codex-VL and Pi.
  Its dependency-free CLI provides dry-run-first Wan 2.7 image/edit and HappyHorse video
  workflows with fixed Token Plan endpoints, one concurrent submit, explicit Credit/high-cost
  consent, private file handling and safe unique downloads under the user's Downloads folder.
- Keeps the existing public Z.AI surface unchanged: `claude.zai` remains the only generic
  Claude profile, while the historical A/P names stay hidden compatibility aliases.
- Makes the mobile Fleet header count live cells and unmanaged tmux sessions across local and
  routed inventories, so an inventory-only or Hydra view can no longer report zero while cells
  are active.
- Adds a direct per-cell boot toggle to the mobile and desktop rosters. It changes only the next
  reboot preference, never the current power state, and stays synchronized with the same boot
  setting used by the existing power sheet; desktop settlements are acknowledged once so a
  sidebar remount cannot replay stale state.
- Keeps Python bytecode outside the npm package even when skill compilation runs before packing,
  with an isolated compile-before-pack regression test for the exact `files[]` behaviour.
- Gate: **878 isolated Node tests** (877 pass / 1 platform skip), **39/39 frontend component
  tests**, production PWA build, zero production dependency vulnerabilities, sanitized package
  inspection and an offline install smoke. Provider calls and Token Plan credit consumption are
  intentionally outside the release build gate.
- Known debt: the minified PWA main chunk is 806.50 kB (231.11 kB gzip), so Vite's 500 kB
  advisory remains visible and code splitting stays on the performance backlog.

## 0.8.24 — 2026-07-18 — "Safe Pairing"

- Gives every joining installation an explicit, editable local route handle that is separate
  from its display label. The default is deterministic and readable, combines the label or
  hostname with a stable node-ID suffix, stays within 32 characters and never sends bare
  `localhost` from Termux devices.
- Keeps `nodeId` as the peer identity while treating the route slug only as a unique handle.
  Older clients that omit `localName` receive the same safe server-side derivation, so two
  phones whose operating system hostname is `localhost` can join the same hub independently.
- Returns a deterministic replacement handle when a committed or pending peer already owns the
  requested name. The PWA applies that suggestion, preserves the freely editable display label
  and retries with the same unconsumed invitation; headless pairing exposes matching
  `--local-name` and `--local-label` options.
- Restores `nexuscrew init` as a public, idempotent command with validated `--port` and
  side-effect-free `--dry-run` support, so first-run recovery instructions always name a command
  that the dispatcher actually accepts.
- Gate: **861 isolated Node tests** (860 pass / 1 platform skip), **34/34 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities.

## 0.8.23 — 2026-07-18 — "Fleet Ready"

- Repairs partial or migrated installations that have NexusCrew configuration and a token but no
  `fleet.json`. Runtime startup now creates the built-in Fleet defaults only when the file is
  absent, including service-manager and Termux:Boot paths; an existing invalid file remains
  fail-closed and is never overwritten.
- Makes smart startup restart an already-running runtime when it has just repaired the missing
  definitions, so provider selection is refreshed before the PWA is reused. `nexuscrew doctor`
  now reports missing, invalid, intentionally disabled and valid Fleet definitions explicitly.
- Separates Fleet editor loading, API failure and genuinely unavailable-provider states in the
  PWA. A disabled provider can expose a safe operational reason instead of the misleading
  “builtin provider only” message shown during initial loading or on partial Termux installs.
- Contains shared-tmux failure containment: generated Linux services require `KillMode=process`,
  lifecycle commands fail closed if that protection is absent, shared servers pin
  `exit-empty off` and guard `kill-server`, and cleanup tests require a unique private `-L`
  socket instead of ever targeting the operator's default server.
- Gate: **854 isolated Node tests** (853 pass / 1 platform skip), **33/33 frontend component
  tests**, production PWA build and zero production dependency vulnerabilities.
- Release scope at the time: npm `latest` only; 0.8.24 now carries the same changes into the
  public GitHub history.

## 0.8.22 — 2026-07-17 — "Sole Authority"

- Makes NexusCrew the only Fleet owner. The legacy executable adapter, discovery paths,
  `fleetBin` configuration and alternate boot ownership are removed; `NEXUSCREW_FLEET=0`
  remains the explicit kill switch.
- Supervises every built-in cell behind the private one-shot launch broker. A client that exits
  after readiness is restarted with bounded exponential backoff and a rapid-failure circuit
  breaker; explicit stop disarms relaunch even during backoff, while restart remains intentional.
- Adds a canonical hub peer inventory to Settings with separate direct hubs, inbound clients and
  routed inspect-only nodes. Direct peers expose direction-aware **Edit**, **Disconnect** and
  **Delete** actions, stale routed peers no longer appear healthy, and labels now have one
  server-backed source across Settings, desktop and mobile.
- Expands the headless CLI with stable `name|nodeId` lookup for list/show/doctor, edit/rename,
  visibility, connect/disconnect/reconnect, Share, revoke/remove, invite and stdin-only pair/join.
  Every mutation honors READONLY; pairing capabilities never need to appear in argv.
- Gate: **845 Node tests** (844 pass / 1 platform skip), **30 frontend component tests**, a
  production build and zero production dependency vulnerabilities.

## 0.8.21 — 2026-07-17 — "Reconciled Share"

- Reconciles the detached SSH supervisor with the persisted Share state even when the requested
  value is unchanged. A pre-upgrade process that still carries `-R` while the store says private
  is replaced through the existing verified, spec-aware pidfile lifecycle before the hub is
  notified.
- Keeps the Share checkbox usable while the tunnel is down and adds an explicit **Reconnect and
  reconcile** action that reapplies the current state without toggling consent. Desired Share
  state, verified reachability and a down private connection now have distinct UI messages.
- Reverse-forward diagnostics extract the negotiated listen port from OpenSSH and show the exact
  `permitlisten="127.0.0.1:<port>"` restriction to verify, while retaining neutral wording when a
  port collision and a key/server policy denial cannot yet be distinguished.
- Gate: **855 Node tests** (854 pass / 1 platform skip), **30 frontend component tests** and a
  production build with aligned package/UI version `0.8.21`.
- Release scope: published to npm `latest` and installed on the local runtime. GitHub commit,
  push, tag and release remain outside this maintenance rollout.

## 0.8.20 — 2026-07-17 — "Reliable Routes"

- OpenRouter is now a first-class provider for Claude Code and Codex-VL. Claude uses the
  Anthropic-compatible endpoint without guessed context limits; Codex-VL uses the beta,
  stateless Responses wire API, direct no-shell command authentication and a ten-minute stream
  idle timeout. Kimi K3 receives packaged one-million-token model metadata.
- Kimi Code is available as a non-default Claude provider with `k3[1m]`, its documented coding
  endpoint, model-specific context and effort settings, and an isolated Claude configuration
  that leaves native Anthropic account state unchanged.
- Built-in provider editors gain a write-only KEY section with value-free configured source and
  target-local “used by” impact. Credential values remain outside engine definitions, backups,
  federation payloads, argv, tmux state, logs and API responses.
- Shared-node reverse ports are reserved across pending and active pairings and bind-probed before
  use. Share desired state now fails safely, reconciles after restart, rejects duplicate peer
  names without burning invitations and returns actionable allocation conflicts.
- Remote inventory survives a missing tmux socket and partial peer failures. Topology probes are
  parallel and bounded, repeated reverse-forward failures stop retrying, and diagnostics no
  longer claim that the SSH server denied forwarding without supporting evidence.
- Desktop and mobile node groups support browser-local rename and reorder controls without
  changing node identity, routes, credentials, Share state, deck identity or cell ordering.
- Gate: **853 Node tests** (852 pass / 1 platform skip), **30 frontend component tests**,
  production build, zero dependency vulnerabilities and sanitized npm package inspection.

## 0.8.19 — 2026-07-17 — "Live Activity"

- Fleet status dots now distinguish all three cell states on mobile and desktop: gray when off,
  fixed green when powered but idle, and a pulsing green signal only while the attached AI client
  is actively working. Reduced-motion preferences disable the pulse without hiding the text state.
- Each cell keeps a single useful subtitle. Powered-off rows show the engine, credential profile
  and model when available; powered-on rows switch to a live localized status such as working,
  the current task label, or idle. The same contract covers expanded, compact and remote rosters.
- Working detection uses the tmux pane title's Braille progress frame as the primary cross-client
  signal. Pi receives a narrowly gated capture fallback, while activity timestamps and persistent
  transcript text cannot mark unrelated or stale cells as busy. The sessions API adds bounded,
  sanitized activity fields without breaking older peers.
- Gate: **830 Node tests** (829 pass / 1 platform skip), **25 frontend component tests**,
  production build and zero dependency vulnerabilities.

## 0.8.18 — 2026-07-15 — "Persistent Composer"

- The input composer now expands for long prompts and keeps a separate browser-local draft,
  size preference and bounded prompt history for each owner-qualified tmux cell. State survives
  route renames and reloads, synchronizes safely between tabs and can be cleared from System
  settings; it is never federated or included in Fleet backups.
- History can be selected from the composer menu or recalled with ArrowUp/ArrowDown only at safe
  textarea boundaries. Active IME composition is left untouched, failed sends preserve the draft,
  and a delayed successful send cannot erase newer typing or another cell's draft.
- Persistence is bounded by per-entry, per-cell and browser-wide limits with 30-day expiry and
  quota-aware eviction. Regression coverage includes long Unicode prompts above 32 KiB, async
  send races, owner/session identity changes, cross-tab ordering, hostile stored objects and
  mounted-state reset.
- Gate: **825 Node tests** (824 pass / 1 platform skip), **22 frontend component tests**,
  production build and zero dependency vulnerabilities.

## 0.8.17 — 2026-07-15 — "Modular Core"

- Termux can now start the first managed cell when no tmux server exists. NexusCrew reconstructs
  the canonical `PREFIX`, `TMPDIR` and `TMUX_TMPDIR=$PREFIX/var/run` values even when it starts
  outside an interactive shell, while generated NexusCrew and Fleet boot scripts create and
  export the same runtime paths explicitly. Existing custom `TMUX_TMPDIR` values remain
  authoritative; Linux and macOS behavior is unchanged.
- The Fleet runtime/launch layer, CLI lifecycle, MCP tool directory, pairing coordinator, shared
  roster model and Fleet settings components are split into focused modules without changing
  their public routes, commands, payloads or security boundaries. This keeps the current product
  behavior while making the next gateway and federation work reviewable in smaller units.
- Regression coverage includes a real private-socket cold start with no existing tmux server,
  profile-less Termux environment reconstruction, generated boot scripts and the extracted module
  boundaries. Gate: **819 Node tests** (818 pass / 1 platform skip), **12 frontend component
  tests**, production build and zero production dependency vulnerabilities.

## 0.8.16 — 2026-07-14 — "Honest Tunnel"

- One-link pairing now treats its embedded SSH endpoint as portable routing rather than a
  transferable identity. Authentication and SSH-stage failures automatically expose the local
  override, where a device can use the same Host alias that already selects its own key, agent,
  port or ProxyJump. The override is saved only in that node's local routing configuration;
  private keys never enter the link, NexusCrew configuration, logs or federation payloads.
- A supervised `ssh` process is no longer reported ready merely because it remains alive.
  After the stability window NexusCrew probes the exact loopback `-L` port and advertises
  transport readiness only when that forward accepts TCP; unreachable connects are bounded by
  OpenSSH's 15-second timeout and remain in an explicit probing state.
- Startup, stop and restart reconcile strict NexusCrew tunnel pidfiles against the authoritative
  node store. Verified supervisors left by a removed node or interrupted older runtime are
  stopped safely, while configured nodes, unrelated processes, symlinks and invalid names are
  untouched.
- Regression coverage exercises exact SSH argv, local-alias recovery in the real pairing
  component, TCP-forward readiness versus a merely live child, generation ownership, safe
  orphan reconciliation, server startup ordering and lifecycle cleanup. Gate: **788 Node
  tests** (787 pass / 1 platform skip), **12 frontend component tests**, production build and
  zero production dependency vulnerabilities.

## 0.8.15 — 2026-07-14 — "Steady Link"

- One-link pairing now waits against a real 20-second readiness deadline with bounded retries.
  Immediate loopback refusals can no longer exhaust the probe in 3.75 seconds and tear down a
  valid SSH session just as key negotiation completes on Termux, Linux, or macOS.
- Per-tunnel diagnostics are never empty by design: NexusCrew writes safe supervisor lifecycle
  markers and forces SSH error-level diagnostics even when a user Host stanza requests quiet
  logging. The 0600 log omits synthetic argv dumps, key contents, tokens and credentials;
  OpenSSH's own error text may identify the failed target.
- Local and federated deck tabs can be reordered inside their owner group with a dedicated
  Pointer Events handle on mouse, touch, or pen, plus keyboard left/right controls. The
  owner-qualified order autosaves per browser, survives polling/reload, and follows rename and
  deletion without changing deck ownership.
- Regression coverage includes delayed SSH readiness at eight seconds, bounded permanent
  failure, safe tunnel logging, owner-isolated deck ordering, pointer input, keyboard input,
  and cross-owner rejection. Gate: **785 Node tests** (784 pass / 1 platform skip), **11
  frontend component tests**, production build, and zero production dependency vulnerabilities.

## 0.8.14 — 2026-07-14 — "Private Launch"

- Managed provider credentials can now be supplied per node from the PWA when they are absent
  from that device's runtime environment or compatible user-owned provider files. The local
  store is write-only through the API, owner-only on disk, never federated or backed up, and the
  UI reports only configured/source state plus the exact active cells affected by a change.
- Secret-bearing launches use a private one-shot Unix-socket broker. The tmux command receives
  only the helper path, socket path and a short-lived random nonce; provider values never enter
  process arguments, `tmux -e`, tmux global/session environment, temporary files or logs. The
  helper validates the bounded payload and directly spawns the configured CLI without a shell.
- Credential lookup is deterministic across Linux, macOS and Termux: service environment,
  node-local store, `providers.zsh`, canonical `ai.env`/secure files, then the legacy store.
  Mixed-case environment names are accepted, unsafe files/symlinks are rejected, and unresolved
  shell expansion is never interpreted as a credential.
- Unmanaged tmux sessions can be explicitly marked technical. They stay hidden from normal
  all/pinned/active/off views, appear in a dedicated technical view, and every Local/Hydra count
  reflects only the rows currently displayed; managed cells remain protected from relabeling.
- Fleet reorder handles now use one Pointer Events implementation for mouse, touch and pen.
  Destination highlighting, pointer capture, edge auto-scroll, release-only commit and
  Escape/cancel rollback preserve the same owner-qualified order on mobile, expanded desktop
  and compact desktop while keeping native card-to-deck drag separate.
- Tests: **781 total** (780 pass / 1 platform-dependent skip) in the isolated Node harness plus
  8 passing frontend component tests; production build and dependency audit required before
  publication. Real cross-device drag and provider launches remain operator field tests.

## 0.8.13 — 2026-07-14 — "Fleet Network"

- The MCP bridge now exposes `nc_cells` and `nc_send_cell`. An active managed cell can discover
  the owner-qualified Fleet directory allowed by the current Hydra topology and submit bounded
  text to one exact active destination. Remote ingress is bound to the authenticated route,
  inactive cells are never silently queued, and `submitted` means only verified paste plus
  Enter—not model acceptance or task completion.
- Cell submission uses an exact Fleet-cell/tmux match, bracketed paste, pane revalidation and a
  separate submit. Codex and Codex-VL receive a paced burst flush before Enter to avoid long
  composer input loss; the printable envelope prevents Pi from treating a trailing newline as
  a second submit.
- The desktop and mobile Fleet rosters now persist the same owner-qualified manual order.
  Dedicated mouse/touch handles and keyboard move controls avoid accidental power actions,
  preserve pin priority and keep compact and expanded desktop views consistent.
- Selective backup schema v2 exports cells and reusable engines independently, accepts legacy
  cell-only v1 files, previews conflicts and confirms every overwrite before mutation. Archives
  contain environment-variable names only; secret values, tokens, live tmux IDs and provider
  credentials remain local.
- Provider variables can be resolved by name from the service environment or a user-owned
  `~/.config/ai-shell/providers.zsh` parsed strictly as data. The file is never sourced or
  executed, and values are never copied into NexusCrew config, services or backups.
- Share is now a property of the local device and uses one selected, existing hub connection.
  Outbound target cards no longer imply that the hub itself is being shared; inbound shared
  clients retain hub-controlled network/relay/selected visibility, and publication waits for a
  bounded authenticated readiness acknowledgement.
- Every Local or remote deck owner has its own inline `+ new` action, with no fallback to a
  different owner. Deck tile layout and Fleet roster order continue to autosave independently.
- npm update checks and generated services use a stable NexusCrew working directory, parse npm
  JSON-scalar and plain-semver output, and preserve a deterministic UTF-8 environment. Local
  PTYs inherit only reviewed cross-platform variables; loader injection remains stripped.
- Real Termux launches npm-installed Codex and Codex-VL scripts through the active Node binary
  when `/usr/bin/env` is unavailable, while native clients such as Pi stay direct. Immediate
  managed-client exits produce bounded, redacted diagnostics and zero-window tmux phantoms are
  removed from both session discovery and Fleet state.
- The packaged and canonical NexusCrew/tmux messaging skills plus shared AGENTS/CLAUDE guidance
  document the eight-tool contract and prefer authenticated cell delivery over direct tmux
  injection. Persistent offline queues, attachments and delegated capability workers remain
  explicitly deferred rather than being represented as implemented.
- Tests: **770 total** (769 pass / 1 platform-dependent skip) in the isolated Node harness plus
  5 passing frontend component tests; production build PASS. Real nodo-A–hub–nodo-B end-to-end
  pairing and delivery remain an operator field test and are not represented as automated.

## 0.8.12 — 2026-07-13 — "Mobile Roster"

- The mobile Fleet home now uses the same per-location roster contract as the desktop sidebar.
  Local and every Hydra route can be collapsed independently and filtered by all, pinned,
  active, or off; state persists under one shared key.
- Mobile pins are route-qualified, remote cells are pinnable, and both surfaces use the same
  deterministic order: pinned, live, fresh output, recent activity, then label. Search counts
  and scans the complete multi-node roster instead of only local sessions.
- New jsdom component tests exercise real filter, collapse, persistence, pin and multi-node
  search interactions. The official Node harness also gives every test worker its own private
  tmux socket, eliminating cross-file server-exit races without touching operator sessions.
- The SSH supervisor continuously proves ownership of its pidfile generation. Losing ownership
  or failing a state write now terminates the child SSH process and supervisor instead of
  leaving an invisible retry loop.
- Explicit Share fails closed unless its local NexusCrew port is present; reverse forwarding
  can no longer substitute the hub's remote port. macOS shutdown detects zombie supervisors
  through argv-safe `ps` when `/proc` is unavailable.
- Generated Linux user units now pull in `network-online.target`. Doctor warns when user linger
  is disabled and explains that a Termux boot script still requires the Termux:Boot app to be
  installed and launched once.
- Tests: **749 total** (748 pass / 1 platform-dependent skip), production build PASS, root and
  frontend dependency audits clean. nodo-A–nodo-B–hub end-to-end pairing was not executed in this
  release gate.

## 0.8.11 — 2026-07-13 — "Tmux Survival"

- Linux service lifecycle is now tmux-safe. Generated units use `KillMode=process`, and an
  existing installation receives a narrow atomic systemd drop-in plus `daemon-reload` before
  `nexuscrew stop` or `nexuscrew restart`. If that protection cannot be installed, lifecycle
  commands fail closed without touching the service or its tunnels.
- Managed SSH supervisors are closed before a service restart and restored only through the
  normal autostart path. The npm updater now rejects an unverified restart result instead of
  continuing to health checks or reporting a successful update.
- Token rotation verifies the tmux-safety guard before changing credentials and reports an
  incomplete operation if the runtime cannot be restarted; the direct update helper likewise
  returns failure instead of claiming that the new code is active.
- `nexuscrew doctor` treats an unsafe Linux `KillMode` as a blocking failure and explains that
  restarting the HTTP service could terminate the shared tmux server.
- The official test harness removes inherited `TMUX` identity and places every real tmux smoke
  test on a private socket below its disposable test root. Tests can no longer attach to,
  resize, or terminate an operator session.
- The mobile roster footer now keeps endpoint/version metadata and the IT/EN/ES language
  controls aligned at narrow widths, with bounded ellipsis instead of overlap.
- Tests: **739 total** (738 pass / 1 platform-dependent skip), targeted lifecycle isolation and
  full-suite before/after tmux inventory checks, production build PASS, dependency audit clean.

## 0.8.10 — 2026-07-13 — "Hydra Federation"

- Hydra pairing now creates one supervised OpenSSH connection per hub: the private `-L`
  channel is automatic, while `-R` exists only after an explicit Share toggle and a real
  authenticated readiness probe. The retired rendezvous/node-role runtime can no longer
  start a second hidden tunnel, and pairing cannot self-escalate to shared.
- Tunnel liveness no longer mistakes a surviving `autossh` wrapper for a healthy SSH child.
  `ssh` is the single runtime transport and a blocking doctor requirement; `autossh` is
  reported separately as optional and unused. PWA failures no longer recommend private or
  nonexistent CLI commands.
- The read-only MCP bridge adds owner-aware `nc_deck`: a cell can discover every local or
  authorized shared-owner deck containing its tmux session and read visually ordered members
  with stable owner IDs, Fleet cell names, exact tmux sessions, viewer-valid Hydra routes and
  self identity. The packaged NexusCrew skill documents discovery without direct state access.
- Decks are owner-qualified and resolve their tiles from the viewer's route, so identically
  named sessions on different nodes never collapse or fall back to a local session. Shared
  owner decks are read through the existing scoped Hydra channel and remain visibly unavailable
  when their owner is offline.
- The Fleet roster keeps its desktop chrome fixed and groups every local or remote location
  behind independent collapse and all/pinned/active/off controls. Pins use route-qualified
  identities and deterministic ordering; the mobile header now remains fixed while its roster
  scrolls naturally without hiding the last card under the create button.
- Fleet Settings separates location management from the whole-network overview. Managed-cell
  power opens the shared launch editor, while delete/import and engine definitions remain in
  Settings and preserve the selected Hydra route.
- A stopped managed session can restart inside its existing deck tile: only the terminal
  generation is replaced, and transient WebSocket reconnects are bounded without reviving a
  deliberately exited terminal.
- Public `status`, `stop`, and `restart` now reconcile service-managed and portable runtimes,
  clean stale PID ownership safely, stop NexusCrew-managed SSH supervisors, and refuse a silent
  HTTP-port move when paired peers depend on the configured endpoint.
- Tests: **726 total** (725 pass / 1 platform-dependent skip), frontend production build PASS,
  dependency audit clean, isolated HOME clean, and package/public-tree verification required
  before publication. Real nodo-A–nodo-B–hub interoperability remains an external follow-up and is
  not represented as an automated test.

## 0.8.9 — 2026-07-12 — "Hydra Workspaces"

- Remote Fleet tiles now attach to their real `tmuxSession`, including an idempotent migration
  for persisted 0.8.8 deck references. Automatic grid growth preserves visual row order,
  widths, tile heights and zoom; deck switches and renames flush dirty state before moving.
- Named decks switch inside the current PWA by default; only `↗` detaches a browser window.
  Fleet dialogs are viewport-owned with Escape, focus trapping/restoration and visible errors,
  while long sidebar names stay within their cards without covering actions.
- Pairing link creation reuses the configured rendezvous without confusing its published
  NexusCrew HTTP port with the SSH transport port. Peers exchange roles, so intermittent
  inbound clients become neutral `passive` entries while real node/auth failures remain errors.
- Clipboard images and OS-dropped files upload directly to the receiving terminal session,
  including federated routes, with progress and per-file errors. Saved paths are pasted without
  Enter; normal text paste and private session-card drag/drop are unchanged.
- Settings → Fleet adds selective, schema-closed cell/system-prompt backup and restore with
  engine mapping, overwrite confirmation, atomic writes, secret exclusion and explicit
  `needsRestart` reporting for active cells.
- Global npm installs gain stable-only automatic updates with no downgrade, a per-home
  interprocess lock, exact CLI/runtime verification, same-port restart, one exact-version
  rollback and blocked retry after an unhealthy update. Errors and logs are bounded/redacted.
- Tests: **693 total** (692 pass / 1 platform-dependent skip), with production build and
  package/audit verification performed before local installation.

## 0.8.8 — 2026-07-12 — "Reliable Composer"

> **Never published.** Only a preparation commit exists for this version and
> npm has no 0.8.8 — the next published release is 0.8.9. The entry stays
> because the changes it describes are real; a reader looking for the version
> on the registry should know why it is not there.

- The PWA composer now sends long and multiline drafts through xterm's explicit paste path,
  preserving the terminal application's bracketed-paste mode. Enter travels as a separate
  input only after the complete paste was accepted, so agent TUIs no longer absorb submission
  into a non-bracketed paste burst.
- WebSocket input delivery is observable instead of silently dropping writes while reconnecting.
  If the terminal is not ready or disconnects during paste, the composer keeps the full draft
  and shows a localized retry message; successful sends continue to keep the mobile keyboard
  focused.
- The README mobile Fleet image is now one metadata-free animated GIF built from the two current
  phone captures, with a compact cursor-only second frame to avoid full-screen flicker.
- Tests: **664 total** (663 pass / 1 platform-dependent skip), production dependency audit
  clean, plus a real xterm smoke proving an exact 3,000-character bracketed payload.

## 0.8.7 — 2026-07-12 — "One-Link Pairing"

- Settings → Nodes and the first-run wizard now share one prominent **Connect with one link**
  card. Deliberate paste, the clipboard button, QR scan and deep links use the same controller;
  a complete v2 link connects automatically, while old or incomplete links reveal only the
  routing details still required.
- The QR flow now opens a live rear-camera scanner with distinct permission, no-camera and
  unsupported-browser errors plus a photo fallback. Its scan region covers the QR instead of
  cropping a code that fills the phone preview, and every success, cancel or unmount releases
  the camera immediately.
- Pairing reports structured validation, SSH start/readiness, invite exchange, final tunnel,
  confirmation and health stages. Transport and protocol requests are bounded, ambiguous
  one-time joins are never replayed, provisional state is rolled back, and success requires
  authenticated federation health plus an identity match with the original link.
- Retry controls now follow the server's actual retryability, manual Enter applies embedded v2
  fields before submission, and the wizard cannot be dismissed while a pairing request is in
  flight.
- Tests: **660 total** (659 pass / 1 platform-dependent skip), production dependency audit
  clean, plus a real Chrome camera smoke that reads a generated pairing QR, enters the shared
  card and verifies MediaStream cleanup.

## 0.8.6 — 2026-07-12 — "Connected Fleet"

- Cell power now opens one shared launch editor from Home, the sidebar and Settings. When a
  cell is off, engine, model, permission policy and boot can be reviewed before every start;
  choices are remembered per cell and per engine. Provider and credential definitions remain
  in Settings → Fleet, while Pi is always constrained to Standard permissions.
- Settings → Fleet now inventories managed and unmanaged tmux sessions across Local and every
  reachable Hydra route. A live unmanaged session can be explicitly adopted as a managed cell;
  legacy `cloud-X` sessions become cell `X`, and the operator must choose an already declared
  engine so no provider or model is inferred.
- Pairing links now support a strict v2 payload containing the display label, route slug,
  OpenSSH target or Host alias, and optional SSH port. Paste, QR scan and first-run deep links
  pre-fill the same form before **Test and connect**; v1 links remain compatible. No SSH key,
  API key or PWA token is added to the link.
- Fleet inventory actions now follow the selected Hydra route and its real capabilities,
  including READONLY. Power, restart, import and removal are shown only where the remote
  provider actually permits them.
- External Fleet discovery is portable across Linux, macOS and Termux: configured paths,
  `$PREFIX/bin/fleet` and `~/.local/bin/fleet` use the same runtime and boot-owner resolver.
  Explicit external pins fail closed instead of falling through to another executable.
- Claude-compatible managed launches set matching context and auto-compaction windows,
  including one-million-token profiles where declared. Permission overrides cannot bypass
  Pi's Standard-only policy.
- Tests: **636 total** (635 pass / 1 platform-dependent skip), plus a clean production build
  and zero production dependency vulnerabilities.

## 0.8.5 — 2026-07-12 — "Clean Fleet"

- The primary `+` now creates a managed Fleet cell on Local or a selected reachable Hydra
  node. Cell IDs accept uppercase characters, and every configured node remains visible in
  the Fleet inventory while unreachable destinations are clearly disabled for creation.
- Managed cell cards expose direct power and Settings buttons. Start, stop, restart and edit
  are explicit in Settings → Fleet; deletion is confined to that settings surface, removing
  the ambiguous three-dot/delete-only lifecycle.
- The power sheet is lifecycle-only and responsive: it no longer mixes engine/provider/model
  selection into start/stop, and boot changes are persisted without resetting an existing
  boot choice on quick start.
- Fresh fleets provide four clean CLI adapters: Claude Code, Codex, Codex-VL and Pi. Provider
  choices are scoped to the selected CLI, with documented native/cloud/local options and a
  renameable custom fallback. Legacy Z.AI A/P credential profiles remain runtime-compatible
  but are absent from the new-provider catalog.
- Claude enterprise providers launch through their dedicated Bedrock, Vertex or Foundry
  environment selectors; Codex OpenAI API uses `OPENAI_API_KEY`; Pi can use its own configured
  default without NexusCrew forcing a provider or model.
- Node pairing now focuses and explains missing fields and makes explicit that the loopback
  address in a pairing link is intentional and transported through the user's SSH Host.
- Tests: **602 total** (601 pass / 1 platform-dependent skip), plus a clean production build
  and zero production dependency vulnerabilities.

## 0.8.4 — 2026-07-12 — "Hydra Everywhere"

- The fleet roster is global rather than active-only: local, direct and transitive sessions
  remain visible with route/location labels, stable slugs and offline last-seen state.
- Session creation and Fleet engine/cell management can target Local or any reachable Hydra
  route. Remote lifecycle controls use route-qualified identity and inbound peer health is
  verified instead of trusting a running tunnel process alone.
- Node cards restore explicit tunnel power controls and expose label rename independently of
  the stable route slug; pairing and capabilities remain relay-policy scoped.
- macOS terminal copying now supports Shift-drag / Shift-Control-drag local selection and
  mobile terminals support long-press then drag selection without sending mouse events to tmux.
- The composer send button writes text plus a real carriage return and preserves textarea
  focus, keeping the mobile software keyboard open between messages.
- Linux x64/ARM64, macOS x64/ARM64 and Termux Android ARM64 now resolve scriptless platform
  PTY prebuilds only. Global installs no longer require native install-script approval.

## 0.8.3 — 2026-07-12 — "Simple and Clean"

- `nexuscrew` starts or reuses the loopback server in the background, prints a compact
  status/guide, and exits. Only the first run opens the PWA wizard. `nexuscrew show` opens
  the PWA, while `nexuscrew show token` prints the clickable authenticated fragment URL.
- Startup persistence is explicit: `nexuscrew boot` installs/enables the native user service
  on Linux/macOS or the Termux:Boot script; `boot off|status` controls and reports it. A normal
  first run no longer silently opts the host into boot persistence.
- The Hydra roster retains transitive peers as offline entries with last-seen information
  while a relay is unavailable, then reconciles them when the relay returns or is removed.
- Node tunnel power is restored as a direct action in both mobile and desktop lists. Session
  menus remain session-only, avoiding ambiguity between killing a session and controlling its link.
- Settings → Fleet now selects Local or any reachable Hydra route for engine and cell
  management. Federated Fleet requests use the scoped, hop-bounded allowlist and honor READONLY.
- Managed engines expose an explicit permission policy. New Claude engines, including Z.AI,
  default to `--dangerously-skip-permissions` with a Standard opt-out; Codex and Codex-VL
  default to Standard with an opt-in for `--dangerously-bypass-approvals-and-sandbox`.
- The Nodes UI describes pairing as connecting an existing NexusCrew installation: every
  installation remains local and peer-capable, with no artificial client/server role.
- Tests: **538 total** (537 pass / 1 platform-dependent skip), including first-run PWA,
  multi-hop Fleet routing, stale roster reconciliation, boot opt-in and contaminated env runs.

## 0.8.2 — 2026-07-11 — "Simple Federated Hydra"

- Replaces client/node roles in first-run UX with one local node plus a single **Nodes**
  surface for reciprocal PWA pairing.
- One-time ten-minute link/QR pairing creates scoped per-peer credentials; the main PWA
  token is never exchanged. Invites and peer state remain local 0600 stores.
- Uses an existing OpenSSH Host alias without creating keys or editing `authorized_keys`;
  auto-selects autossh or supervised SSH and restores outbound links at boot.
- Adds bounded four-hop topology discovery and a separate capability-allowlisted federation
  ingress for HTTP and WebSocket routing. Relay visibility is enforced symmetrically.
- Session list, creation, terminal, files and termination are location-aware across Local and
  federated routes. Fleet remains local to its node.
- Reads legacy nodes schema v1 while writing the extended v2 peer schema; legacy rendezvous
  runtime behavior remains available during migration.
- Tests: **528 total** (527 pass / 1 platform-dependent skip).

## 0.8.0 — 2026-07-11 — "Many Nodes, Many Monitors"

The multi-node + multi-monitor release: one UI for the tmux fleets of several hosts,
named multi-window decks, a real CLI, an MCP operator bridge, and a first-run wizard.

- feat(mcp): **MCP bridge** — `nexuscrew mcp` runs a minimal stdio MCP server (hand-rolled
  JSON-RPC 2.0, newline-delimited, no SDK deps) that brings NexusCrew inside AI sessions as
  the cell→human channel: `nc_notify` (UI toast + web push), `nc_ask` (question with deferred
  answer pasted back into the caller's tmux session as `[human reply · ask#<id>] …`
  by default (`NEXUSCREW_REPLY_LABEL` configures the neutral operator label),
  `nc_send_file` (copy into the session outbox with badge + notification), `nc_status` and
  `nc_inbox` (read-only). Caller identity from `$TMUX` (`display-message #S`) with
  `NEXUSCREW_MCP_SESSION` fallback; fail-closed on malformed input (garbage never crashes,
  JSON-RPC errors instead).
- feat(server): notification plumbing — `POST /api/notify` (rate limit global per token +
  per session, capped LRU buckets), SSE `GET /api/events` for live UI frames, web push
  (`web-push` dep, lazy VAPID keys in `~/.nexuscrew/vapid.json` 0600, https-only endpoints
  with private-host rejection and a subscription cap, subscriptions in `push.json` 0600
  with dead-endpoint cleanup), asks store persisted in `asks.json` 0600 (hard cap on open
  asks, rate-limited creation). Answer route is READONLY-gated (paste is a PTY write),
  claims the ask atomically (concurrent answers cannot double-paste) and only commits
  after a successful paste. READONLY is a floor: ask creation and outbox delivery are 403,
  VAPID keys are never generated in READONLY, and secret stores (`vapid/push/asks.json`)
  with unsafe mode/owner or symlinked are refused fail-closed.
- feat(ui): notification toasts + open-asks panel with reply box/option buttons and counter
  badge (all views, i18n it/en/es); push enable/disable in Settings → System; service worker
  handles `push` and `notificationclick` (deep-link `/#ask=<id>`).

- feat(cli): **unified CLI** — `nexuscrew` alone smart-ups (zero-question init → start →
  URL + QR); new subcommands `up|down`, `url [--qr]`, `token rotate`, `logs [-f]`,
  `doctor`, `update`, and an extended `status [--json]` with roles and per-node tunnel
  state. The server startup log no longer prints the token.
- feat(nodes): **multi-node foundation** — `~/.nexuscrew/nodes.json` secret store (0600,
  atomic writes, strict schema) and an SSH tunnel manager with dedicated restricted keys,
  explicit loopback binds, `ExitOnForwardFailure`, and retry with backoff. CLI commands
  cover node registration, tests, tunnel lifecycle, token setup, and reachable-node mode.
- feat(proxy): **single-origin multi-node** — the hub reverse-proxies `/node/<name>/…`
  over HTTP and WebSocket. Local auth happens before node resolution; remote tokens stay
  server-side; client credentials and hop-by-hop headers are stripped; READONLY blocks
  mutations and remote PTY attach.
- feat(deck): **multi-window decks** — named workspaces at `/deck/<name>`, with one
  remembered tile layout per browser and deck. Deck tiles attach with `ignore-size`; the
  focused tile becomes size owner so browser windows do not fight real terminals.
- feat(ui): **remote nodes, settings, and first-run wizard** — per-node groups and remote
  attach in the sidebar, grid, and decks; a three-tab settings panel for roles, nodes, and
  system actions; and a skippable three-step setup wizard. Mutations use a closed-list,
  READONLY-gated API with strict validation and token-redacted responses.
- security: proxy upgrade failures return a controlled 502; WebSocket upgrades
  pre-authenticate through the injected header; local query tokens are stripped before
  forwarding; token rotation invalidates live sessions after restart.
- i18n: all new surfaces in English, Italian, and Spanish.
- tests: suite grows from 262 to **495 tests** (494 pass / 1 skip).

## 0.7.7

- feat(composer): **attachment button** to the left of the input — a File / Camera / Gallery
  menu for quick file send. The picked file lands in the session inbox and its path is
  appended to the composer text (you send it explicitly, so you can add a message). The
  camera uses the native capture hint on mobile and falls back to a picker on desktop.
- feat(fleet): **built-in fleet** — engine/cell definitions in `~/.nexuscrew/fleet.json`
  (editable, schema-validated), provider selection `external | builtin | disabled` chosen
  once at startup, and a single boot companion service installed by `nexuscrew init` (only
  when the built-in provider is active, with a migration gate that refuses a silent double
  boot). Launch path is argv-direct (no shell), with a hard command/env/cwd trust boundary.
- feat(fleet): fleet HTTP API hardening — `READONLY` blocks every mutation at the route
  level (external providers included), capability negotiation returns `501` for unsupported
  methods, `status` exposes `provider`/`bootOwner`/`capabilities`, a `restart` capability,
  and secrets (env values, prompts) are redacted from error output.

## 0.7.2

- fix(grid): fleet cell cards in the desktop sidebar are now clickable (add tile) and
  draggable into the grid when their tmux session is alive — they only exposed the
  power button before, so on fleet-only hosts nothing could be dragged. Verified
  end-to-end in a real browser (click → live tile, drag → new column).

## 0.7.6

- docs: README "License" section said MIT — corrected to Apache-2.0 (badge and LICENSE
  file were already correct since 0.7.1). No code changes.

## 0.7.5

- feat(grid): **open tiles are movable** — drag a tile by its header and drop it anywhere
  (same directional zones as sidebar drags: side-by-side, stack, new column).

## 0.7.4

- fix(desktop): **black screen** on desktop in 0.7.3 — the stale-bundle banner was declared
  inside the mobile branch but referenced by the desktop tree (TDZ ReferenceError).
  Hoisted before both branches; the banner now also covers the mobile single view.
- fix(keybar): 8+8 keys — ↑ aligned exactly above ↓ (added ⌨ composer toggle in row 2,
  matching the reference layout).

## 0.7.3 — "Window Management"

- feat(grid): directional drop zones (VS Code-style) — hover quadrant decides: left/right
  edges place side-by-side, top/bottom stack, with live preview overlay. Balanced click
  placement (grid-like growth, no endless narrow columns).
- feat(size): sessions follow the focus — `window-size latest`, web clients participate:
  going back to a bigger client and typing restores its size (real-tmux gated).
- feat(ui): collapsible + resizable sidebar (mini 48px with instant tooltips), pin sessions
  and cells to top (persisted) + activity-based auto-sort, Termux-style two-row KeyBar
  (ESC ☰ / — HOME ↑ END PGUP | ⇥ CTRL ALT ← ↓ → PGDN) with sticky ALT.
- fix(grid): xterm refits when its tile is resized (ResizeObserver) — adding tiles or
  dragging dividers adapts live terminals; resize listeners cleaned on cancel/blur/unmount;
  aborted drags clear the preview; tile cap enforced fail-safe.
- fix(mobile): high-visibility round action buttons (power/pin), SVG power icon
  (U+23FB was tofu on Android), stale-bundle update banner (tap to reload).
- Two security review passes on the cycle (all findings addressed); 155-test suite.

## 0.7.1

- License corrected to **Apache-2.0** (0.7.0 was published with MIT metadata by mistake;
  0.7.0 is deprecated on npm). Added NOTICE. No code changes.

## 0.7.0 — "Fleet Deck"

- feat(grid): desktop multi-session grid — drag from the sidebar,
  tiling a colonne con auto-reflow, divisori trascinabili, focus singolo, composer
  per-tile a scomparsa, layout persistito (`nc_grid_v1`). Tile con `takeSize:false`
  (mai resize delle sessioni vive). Zero dipendenze nuove.
- feat(fleet): logica flotta nella UI — sidebar/home unificate: celle fleet anche da
  spente (⏻ up/down, engine picker, key A/P, boot persist, stato degraded) + sessioni
  tmux generiche. Server: `lib/fleet/` shell serializzato sul binario `fleet`
  (feature-detected con trust check: no symlink, no world-writable, schema
  `kind:"ai-fleet"` obbligatorio) + `GET/POST /api/fleet/*` dietro Bearer.
- feat(sessions): lifecycle dalla UI — `POST /api/sessions` (preset allowlistati,
  cwd realpath sotto home) e `DELETE /api/sessions/:name` (409 SEMPRE su `cloud-*`,
  anche con fleet assente). Card ricche: activity, comando corrente, preview ultima
  riga (cap 240, strip ANSI, cache 3s, best-effort).
- feat(ui): mobile restyle — home grouped by Fleet/Other sessions,
  card con preview e tempo relativo, FAB nuova sessione, vista singola rifinita.
- feat(i18n): UI multilingua IT/EN/ES, picker persistito, zero deps.
- Optional fleet integration contract: `fleet status --json` (schemaVersion 1); the host
  binary is trust-checked and schema-validated, feature-detected (absent → hidden UI).
- Suite: 150 tests (149 pass + 1 skip); two independent security review passes on design
  and implementation (all findings addressed).

## 0.4.3

- fix(mobile): adapt the layout to the soft keyboard. The app now uses `100dvh` and
  `interactive-widget=resizes-content`, so when the keyboard opens the view shrinks and the
  KeyBar stays visible above it (previously the bottom KeyBar was pushed behind the keyboard
  and looked missing). The terminal also refits on `visualViewport` changes.

## 0.4.2

- fix(attach): smart resize default. When no other client is attached to the session, the
  browser now drives the size (so a small phone gets a usable, non-clipped view and clean line
  editing instead of a session frozen at a larger width). When a real terminal is already
  attached, it still defaults to `ignore-size` to avoid shrinking that terminal's window.
- feat(keybar): add the keys mobile keyboards lack — `tab`, always-available arrows (← ↑ ↓ →),
  and a sticky `ctrl` modifier that folds the next typed character into its control code.

## 0.4.1

- fix(install): make `node-pty` an optional dependency. On Termux/Android it has no prebuild
  and `node-gyp rebuild` fails (`Undefined variable android_ndk_path`), which previously aborted
  the whole global install and left the `nexuscrew` bin unlinked. As optional, its build failure
  is non-fatal: the install completes and the runtime falls back to the platform PTY provider
  (`@mmmbuto/node-pty-android-arm64` on Termux, `@lydell/node-pty-linux-x64` on Linux x64).

## 0.4.0 — "pty-core"

Core rewrite from screenshot-and-poll to a faithful tmux client.

- replaced screenshotting with a **real PTY**: each attach runs `tmux attach` and bridges its
  bytes to xterm.js over a WebSocket — full color, copy-mode scroll, special keys, panes, windows
- **stateless**: tmux is the persistence; no database, no accounts
- **localhost-only**: binds `127.0.0.1` and refuses any non-loopback bind
- non-destructive default: attaches with `-f ignore-size` so a small client never resizes a
  session a real terminal is holding (`takeSize` to opt in)
- window/pane navigation moved to **server-side, allowlisted tmux commands** instead of fragile
  client-side prefix keys
- WebSocket hardening: close on protocol violation, no second attach, clamped geometry,
  backpressure cutoff, JSON errors with codes
- token delivered via URL fragment (never logged), 0600 file, constant-time compare

## 0.2.5 — 2026-04-09 — "Discovery, Routes, Selector"

Reconstructed from the release commit and its tree: this entry was missing
from the file at the time, and the history before 0.7.1 survives only in the
`v0.2.5` tag and on npm.

- Engine discovery and explicit send routes in the runtime — the release
  commit's own summary — with the chat flow and the status bar wired to them.
- A dedicated model selector interface: new `ModelSelector` component and
  styles wired into the chat.
- A prebuilt SQLite library travels with the package instead of requiring a
  local build.

## 0.2.4

- added host-scoped tmux/session discovery so active session truth comes from the selected host
- bucketed launcher discovery into runnable, detected-only, and internal/plumbing entries
- improved send/interrupt flow with explicit host context and remote pane polling fallback
- added regression tests for host-scoped routes and launcher classification

## 0.2.3

- fixed npm CLI `bin` metadata so the published package exposes `nexuscrew` correctly
- kept the corrected stable line on the main npm dist-tags

## 0.2.2

- moved runtime to standalone tmux sessions instead of an implicit master tmux session
- made active tmux sessions the only valid chat targets
- added explicit tmux creation from detected launchers
- switched launcher discovery to runtime/shell-driven detection
- gated shell-file-only detections so they are not treated as runnable automatically
- aligned workspace defaults to the runtime user home

## 0.2.1

- older release line, now deprecated in favor of the current stable line

## 0.2.0 — 2026-04-01 — "First Published"

- The first version of the 0.2 line to reach npm: a tmux-based cockpit with
  persistent sessions for Claude Code, Codex CLI, Gemini CLI and Qwen Code,
  with remote SSH host support.
- Reconstructed from the published package's own description — no release
  notes from that date survive in this history. The line was later superseded
  by the 0.4 rewrite and deprecated.
