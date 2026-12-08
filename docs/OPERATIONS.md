# Operations

## Requirements

Use OpenClaw 2026.11.12 and the host's supported Node versions. The runtime pin is Kujo 1.10.0. The resolver checks an operator cache, `~/.local/bin/kujo` and conventional system locations against the release fingerprint. A local build reporting the same version needs the matching release binary. Standard macOS and Linux targeting is defined in the [dependency lock](../manifests/dependencies.json). Windows and other architectures are unqualified.

Install the package using [the root guide](../README.md). The plugin installation has zero npm runtime dependencies and no lifecycle scripts. Kujo and canonical sources are provisioned separately with explicit operator setup. For an offline setup, put the pinned archives under one local directory and set `KUJO_OPENCLAW_OFFLINE_ARTIFACTS` for the setup command. `plan` prints the required filenames and checksums.

## Configuration

Merge the relevant entries into your existing OpenClaw configuration. This example enables review for one operator-managed agent. Its host workspace must be the canonical checkout printed by setup. Keep an existing sandbox enabled for agents that need isolation. The repository tools require a separate, specifically authorized nonsandboxed agent.

```json
{
  "plugins": {
    "entries": {
      "kujo-openclaw": {
        "enabled": true,
        "config": { "reviewAgents": ["main"] }
      }
    }
  },
  "tools": {
    "alsoAllow": ["kujo_spec_validate", "kujo_dispatch_validate", "kujo_patchbrief", "kujo_changebucket", "kujo_shipcheck", "kujo_receipt"]
  }
}
```

`reviewAgents` defaults to empty. It accepts up to 32 distinct OpenClaw agent IDs. Use the narrowest appropriate host allowlist, including a per-agent list where available. Host denials still apply. Tool Search may defer schemas. Ask for the tool by name or use OpenClaw's tool search. The package supplies concise independent instructions through the `kujo-engineering` skill.

`KUJO_OPENCLAW_STATE` optionally selects a private absolute state directory without a colon. Use the same setting for the Gateway or agent process and the operator CLI. The default is `~/.local/share/kujo-openclaw`. Configure it in the service process environment under the same user. The package neither imports credentials nor reads a user-selectable executable from model arguments.

`setup --ship` enables the ShipCheck metadata scan for that checkout. `setup --validators` installs Spec and Dispatch sources for inline validation. Each call verifies applicable source integrity. Setup only changes Kujo's own state and its binding to the selected checkout.

## Troubleshoot

| Symptom | Action |
| --- | --- |
| Tools missing | Run `openclaw plugins inspect kujo-openclaw --runtime`. Check plugin enablement, tools policies and deferred Tool Search. |
| `runtime_unavailable` | Run `node bin/kujo-openclaw.mjs plan`. Compare the runtime target and official checksums. |
| `workspace_denied` | Bind the exact local workspace and authorize the agent. Verify the run has host session identity and is eligible for local review. |
| `checkout_layout_denied` or `checkout_config_denied` | Use a standalone local checkout with ordinary Git metadata. Review any local includes, filters, linked worktrees or submodules first. |
| `dependency_unavailable` | Run Doctor and then setup. A modified cache needs operator review before replacing anything. |
| `validator_unavailable` | Review the plan and run setup with `--validators`. |
| `evidence_capacity` | Archive older evidence while the plugin is idle, retaining the invocation IDs and original checksums. |
| Cancellation, timeout or uncertain completion | Check the invocation ID and retained evidence before repeating the review. |

## Uninstall

```sh
openclaw plugins uninstall kujo-openclaw
node bin/kujo-openclaw.mjs disable-workspace --workspace /absolute/canonical/checkout
```

Run the second command from a retained source or unpacked release to remove the operator binding and retain evidence, audit events and cached sources. OpenClaw may leave a disabled entry. Remove Kujo-specific names from tool allowlists if you added them. The package never deletes workspace files, source caches or retained receipts during uninstall.

## Record a session verdict

Enable the RunLedger tools for an agent in `workflowAgents` and run operator setup with `--validators`. Ask the agent to open a record using `kujo_runledger_start`, then approve the request in the active OpenClaw session. To finish, ask the agent to use that record ID and a terminal status. Review and approve the verdict in its own approval request. Use `kujo_runledger_report` in the same session to recover the ID or inspect the final status. A product receipt provides independent verification evidence.

## Index and search a local corpus

Enable the two Kujo RAG tools for an agent listed in `workflowAgents` and run setup with `--validators`. Supply a JSON map such as `{"handbook.txt":"The test runner stores a receipt after verification."}` to `kujo_rag_ingest`. Native approval covers the exact supplied bytes and permits their storage in the private checkout, agent and session state. Supply the returned index ID and digest with a question to `kujo_rag_query`. It returns ranked locations with no provider calls.

Indexes contain the supplied text and stay on the local filesystem through uninstall. Supply non-secret material. Use filesystem encryption for protection at rest and archive old session indexes if the local limit is reached.

To enable the Watchdog health tool, set the plugin's `watchdogPort` to the port of an existing loopback Watchdog service and allow the tool for the named review agent. The adapter sends only a bounded request to `127.0.0.1` and the fixed `/healthz` route. It does not start or configure Watchdog.

## Create a reviewed project starter

Enable the starter tools for a named `workflowAgents` entry and provision their pinned sources with `--validators`. Choose a script, fixture agent, API or MCP starter. Preview the files, then approve the exact returned creation input. The creation tool writes only to a new directory directly under the bound checkout. Inspect with the same reviewed input after creation or a cancellation. Starter generation does not install dependencies or start the generated project.

For a reviewed formatting change, use `kujo_source_preview` to obtain the SHA-256 of a root-level `.kujo` file, then provide that checksum to `kujo_source_format` and approve the change. Keep or remove the indicated original backup after confirming the result. If the tool reports a recovery path, inspect the backup and the current file before retrying.

Use `kujo_runledger_correlate` to link a run from the current session to a Watchdog trace or an Eval run. Approve the specific identifiers. Use Watchdog or Eval to verify the underlying evidence.

## Optional local services

Set `watchdogPort` with an explicit `watchdogReadPaths` list to use `kujo_watchdog_read`. Choose from `/healthz`, `/readyz` and `/api/stats`. The tool returns health, readiness and aggregate counters. Raw request content stays in Watchdog. Set `leashPort` for the local Leash daemon. Set `abilityGatewayPort` and `abilityGatewayIds` for an application that implements the Kujo Ability Gateway HTTP contract, such as local Kujo CMS. All three transports bind to `127.0.0.1`.

Supply credentials in the OpenClaw process environment as `KUJO_OPENCLAW_WATCHDOG_TOKEN`, `KUJO_OPENCLAW_LEASH_TOKEN`, or `KUJO_OPENCLAW_ABILITY_GATEWAY_TOKEN`. Each service also accepts its matching `_AUDIENCE` environment variable. Leash requires an enrolled device token. Gateway calls require one-time OpenClaw approval and any separate approval issued by the application.

Gateway tool results include a receipt fingerprint and a short identity projection. Configure `abilityGatewayOutput` to expose explicitly reviewed scalar fields of selected application responses. Those values enter OpenClaw transcripts. Inspect the canonical receipt in the source application.

## Isolated Kujo source execution

Use a local immutable image containing the pinned Linux Kujo executable at `/usr/local/bin/kujo` and a POSIX shell with `sha256sum` and `cut`. The package's dependency manifest contains the Linux executable checksums. Generate the Workcell definition and bind it to the committed source.

```sh
node bin/kujo-openclaw.mjs plan-source-workcell --image "$IMAGE_AT_DIGEST" --image-platform linux-x64 --mode run --file main.kujo > source-plan.json
node bin/kujo-openclaw.mjs bind-workcell --workspace "$WORKSPACE" --plan-file source-plan.json --select source-run --docker-bin "$DOCKER" --docker-socket "$DOCKER_SOCKET"
```

Ask the agent to inspect `source-run` with `kujo_source_workcell_plan`, then use `kujo_runtime_source_run` with the reviewed digests. Use `--mode test` without `--file` for committed `tests/*.kujo` fixtures with matching `.out` files and invoke `kujo_source_execute`. The operator reviews the full committed snapshot before binding. These profiles do not accept program arguments or initiate a pull. Inspect the receipt from the same OpenClaw session with `kujo_workcell_receipt`.

For Casefile, bind a specific UTF-8 `.log` or `.txt` file of up to 32 KiB from the checkout.

```sh
node bin/kujo-openclaw.mjs bind-casefile-log --workspace "$WORKSPACE" --source-file "$WORKSPACE/failure.log" --select test-failure
```

Inspect that binding with `kujo_casefile_log`, then approve `kujo_casefile_capture` for the returned digest. Casefile applies its canonical redaction rules. Evidence is retained under the workspace's private plugin state in `casefile-runs/<run_id>/evidence/<case_id>/`. Casefile redaction is pattern based. Inspect evidence before sharing it.

Use `kujo_mcp_scaffold_preview` before `kujo_mcp_scaffold_generate`. The default destination is `mcp-generated`. It must be a new checkout child directory. Generated files can describe repository operations and need an operator review before installation or execution. Failed generation retains the new directory for diagnosis.

Call `kujo_scout_inspect` with an exact commit to generate a private minimal Scout scan. Use `kujo_scent_pack` with a commit and task description to package relevant context. Set `dry_run: true` to see estimated counts first. Approved scans retain files under the workspace's `scout-runs/` or `scent-runs/` directories. Review local artifacts before sharing them.

Set `watchdogTelemetry: true` to enable approved local event submission. The tool sends one event with hashed OpenClaw identifiers and the agent's reported status. It sends no prompt, response, arguments or artifact content. Inspect records in Watchdog using the returned record ID.

Set `knowledgePaths` to the relative directories in the bound checkout that agents may index. Review those directories locally before enabling access. Preview with `kujo_knowledge_preview` and approve the exact digest with `kujo_knowledge_index`. Index contents and corpus copies are stored locally under `.kujo/knowledge/`, partitioned by agent and session. They stay after uninstall. Use `kujo_knowledge_status` before querying, and approve `kujo_knowledge_recover` only for an abandoned transaction.


## Local document and page artifacts

PackWrite accepts a reviewed prompt and an explicit provider-response JSON document. Tribunal accepts a Markdown docket and runs a mock panel. Both require a separate native allow-once decision and keep generated artifacts and their digests in private checkout state. Inspect generated text before using it as agent instructions.

For a Lens page check, set `lensPort` to a local test application's port and `lensNodeModules` to an operator-provisioned absolute Node modules directory containing `playwright-core@1.61.1` and `axe-core@4.11.4`. Set `KUJO_OPENCLAW_LENS_BROWSERS` in the gateway process to an absolute browser install directory containing the matching Playwright Chromium build. Make `kujo_lens_page_check` available to an authorized workflow agent in the OpenClaw tool policy. The test origin should expose side-effect-free GET and HEAD endpoints and use its own disposable data. Lens stores its full report and screenshots in private checkout state.
