# Architecture and security

OpenClaw owns tool exposure and session authority. The native adapter uses context-v2 tool factories. A bounded local subprocess runs pinned Kujo code in interpreter mode with isolated imports. Kujo owns discovery, document parsing, canonical validation, checkout policy, the Ability invocation, audit records and the evidence projection. JavaScript implements OpenClaw registration, transport deadlines, POSIX process groups, file fingerprints, host admission facts and the archive setup bootstrap. JavaScript also stages private inputs for fixed canonical CLI-only operations, then filters their responses and removes the temporary files. Canonical dependencies keep their own product implementations.

## Admission

Passive installation has no configured workspace access. Optional review tools require a host opt-in, a named agent, a live nonsandboxed non-background invocation and a recorded local Git checkout. Tool schemas constrain model inputs to reviewed target names, digests, bounded documents and predefined operations. The bound checkout device and inode, Git directory identity, source pins and the executable fingerprint are checked again before launch. The host invocation guard is called at the worker-spawn boundary.

Review uses fixed, trusted entry points and a restricted environment. The runtime worker has filesystem, clock and process capabilities only where its review binding requires them. Inline validators do not receive process, environment, network or write permissions. The repository worker rejects alternate checkout metadata, Git includes, executable diff conversion, filters, gitlinks and partial clone configuration. Pinned product children also use isolated imports and disable optional Git locks. ShipCheck preflights bounded regular metadata and scan directories. Canonical product commands still require a trusted local checkout. Kujo's capabilities and the repository checks provide defense in depth. They do not isolate hostile same-user code or fully eliminate races with concurrent filesystem changes.

Reviews are classified as operator-authorized repository reads plus writes to private plugin evidence. The local canonical policy allows declared read effects. General factory submissions, deployment, money movement and permission changes require external product operation. Native RunLedger writes use one human approval per start or finish and store records in private checkout, agent and session state. The canonical worker receives no network or process permission. A finish can delete only its canonical lock through the invoked storage path. A future effectful binding needs OpenClaw's per-call approval mechanism, an exact operation and workspace grant, canonical authorization, expiry, one-use consumption, and verified denial and cancellation behavior. See [native approval docs](https://docs.openclaw.ai/plugins/plugin-permission-requests).

## Limits and lifecycle

Each plugin instance allows two simultaneous calls and bounds input and output sizes. The generic Kujo worker defaults to a 38-second deadline. Named product controllers use separate limits. Lens has a 35-second outer deadline, Workcell has a 240-second controller deadline, and Software Factory has a 330-second controller deadline. The gateway shutdown hook revokes this instance's pending work. Request cancellation kills metadata and validator workers. For an admitted repository review, it stops result delivery and lets the bounded canonical operation settle and retain evidence. A hard worker deadline stops the outer process group. Product children can have distinct groups, and full nested cleanup after a hard stop is unverified. External session history, parent tasks and events are outside this plugin's observation. Native background continuations stamped by OpenClaw are excluded from repository review. No schedule, background service, network endpoint or worker daemon is installed.

## Evidence

The review pack creates the canonical Ability receipt. The plugin stores a deliberately limited projection with a canonical receipt ID and digest, definition revision, product summary counts, policy, workspace identity and hashed OpenClaw agent, session, run and tool-invocation identifiers when present. The projection excludes raw Git output, filenames, prompt text, environment values and full canonical result bytes. Hashes aid correlation and integrity comparison and are susceptible to guessing for low-entropy identifiers.

Private `audit/` events mark canonical preflight and completion. A completed product invocation can lack a retained receipt if persistence fails. Review refuses new runs at the configured evidence directory size threshold, approximately 4,096 receipts and 8,192 audit rows per checkout. The threshold is checked per process. Keep independent copies for stronger provenance than local same-account storage provides.

Verify a retained envelope independently, then compare its digest to the original returned digest.

```sh
kujo run src/kujo/verify-evidence.kujo --untrusted --interpreter < /path/to/receipt.json
```

The saved projection can be independently checked. Original canonical bytes are discarded after projection, so their digest cannot reconstruct them or replay the run.

## RunLedger role

RunLedger uses the canonical record constructor, atomic storage and report counting. A recorded status comes from the human-approved tool call. Verification and usage fields stay unset until an independent canonical product records them. The OpenClaw binding persists no supplied task text, credentials or raw host session identifiers. If a write returns an unconfirmed result, inspect the same session's report before retrying.

## Supplied snapshots and offline indexes

The static product tools receive bounded inline text snapshots with portable relative paths. The adapter materializes them in private temporary directories and deletes them after use. Canonical validation and analysis run without process, shell or network permissions. Howl rendering output contains supplied text and should be interpreted as artifact data.

RAG ingest requires an exact native approval and writes a new canonical index using offline hash embeddings. The index is stored under the checkout, agent and session partition. Query verifies its checksum and returns citation locations without document text or excerpts. The retained index stores supplied text in plaintext under the private state directory.

Foreman change analysis invokes Git only for exact available commit IDs after the standalone configuration preflight. The host strips ambient credentials and disables Git network protocols, global configuration and replacement objects.

The OpenCode starter and source-preview bindings reuse pinned canonical JavaScript libraries in a separate worker with a minimal environment. Starter creation requires native approval and an unchanged canonical preview digest. Source preview returns digests and the proposed command while withholding the selected files' contents. The native projection limits starter destinations to direct children of the bound checkout.

Formatting requires an exact SHA-256 for a regular file at the checkout root. The plugin formats an ephemeral copy and verifies the displaced original before publishing the result to an empty destination. It retains the original in a private `.kujo-openclaw-format-*` directory inside the checkout. If a concurrent edit prevents publication or restoration, the result provides the recovery path. A RunLedger correlation can attach an identifier to a same-session record only once. Each attachment stores its own native approval fingerprint and hashed invocation context.


## Named isolated operations

A product plan admits only its canonical command template and selected operation. The operator binds the image digest, exact Git commit and local engine. The gateway binds approval to the named tool and plan and workspace checksums. The image and committed input remain operator-trusted. No provider credentials, host integrations or network routes enter the container. Dispatch uses its own checkpoint and revision validation. Foreman applies canonical authorization without injecting a synthetic human grant. Muzzle enforces its canonical policy. Product output is retained as private Workcell evidence, so commit only artifacts and input that are appropriate to retain locally.

Lens uses a pinned browser bridge with a per-run proxy restricted to the configured application origin, GET and HEAD, and no CONNECT or WebSocket upgrades. The browser receives an ephemeral profile and no gateway credentials. Configure it only for an operator-trusted application with safe GET and HEAD routes. This application-level boundary depends on the pinned bridge and browser.

## Runtime and receipt lifecycle

Approval durations use the gateway process's monotonic clock. The plugin drops the host signal listener on use, denial, cancellation and shutdown. It also removes listeners for expired grants when checking or registering a grant. Shutdown permanently closes the current approval stores. An invocation that outlives its grant needs a fresh native approval.

Private plans, workspace configuration and factory receipt envelopes must be bounded regular files with one link. Evidence readers check the opened descriptor before and after reading. Scout, Scent, Casefile, Lens, MCP, PackWrite, Tribunal and Workcell hash the retained bytes. A passing Software Factory receipt also rechecks the five case records that the pinned factory commits to in its receipt. Workcell still owns verification for each complete Workcell bundle.

Lens accepts the configured numeric loopback origin. It stores browser profiles, temporary files and the executable shim separately from the report and cleans that scratch directory when the capture exits. The retained report and admission record remain under the private run directory.
