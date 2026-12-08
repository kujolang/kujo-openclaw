# Isolated operations

Use `setup --validators` in the authorized checkout and add the agent to `workflowAgents`. Keep the relevant OpenClaw tools optional and enable them only for that agent. Approval-capable Gateway clients can issue an allow-once decision for the exact plan and checkout checksums displayed in the native prompt.

## Workcell

Prepare a canonical Workcell v1 JSON definition for local Docker. It must use a digest-qualified image reference and require that digest, use a Git worktree with a read-only root filesystem and network disabled, and stay within the local admission limits. Supply a regular, committed Git source. The adapter copies the exact bound commit before launching the canonical Workcell CLI. The original checkout may change afterward without altering the run input.

Example definition. Replace the image and digest with an operator-reviewed image already present in the engine.

```json
{
  "version": 1,
  "name": "check-project",
  "runtime": {
    "backend": "docker",
    "image": "kujolang/workcell-base@sha256:REPLACE_WITH_64_HEX_DIGITS",
    "image_digest": "sha256:REPLACE_WITH_64_HEX_DIGITS",
    "require_digest": true
  },
  "workspace": {
    "strategy": "git-worktree",
    "mount_path": "/workspace",
    "scan": {"max_files": 4096, "max_bytes": 67108864, "max_depth": 32}
  },
  "command": ["sh", "-c", "test -f /workspace/README.md"],
  "resources": {"cpus": 1, "memory": "256m", "pids": 64, "timeout_ms": 30000, "max_output_bytes": 65536},
  "network": {"mode": "none"},
  "filesystem": {"read_only_root": true, "tmpfs": ["/tmp"]}
}
```

```sh
node bin/kujo-openclaw.mjs bind-workcell \
  --workspace /absolute/checkout --plan-file /absolute/workcell.json \
  --select check-project --docker-bin /absolute/docker --docker-socket /absolute/docker.sock
```

Use `kujo_workcell_plan`, then pass the returned plan ID and both checksums to `kujo_workcell_run`. The plugin gives the scoped run ID and checksum after canonical Workcell evidence verification. `kujo_workcell_receipt` rechecks the retained result in the calling session.

This profile allows up to 60 seconds per workload, two CPUs, 1 GiB of memory, 128 PIDs, and at most 64 MiB of committed source. It disables image pulls, host integrations, environment forwards, secrets, extra mounts, additional verification containers and network access. Generic plans disable artifact export. Named product plans have fixed export rules. Put your checks in the primary Workcell command. Workcell receives an explicit cancellation file. A controller timeout with incomplete cleanup needs operator reconciliation before a fresh attempt. The state directory must be shared with the Docker VM on macOS.

## Software Factory CLI verification

Provision the canonical Software Factory checkout at `8c9d6bc2c4716893fdc91d6e14815cd9f7eba92d`, its pinned dependencies outside the agent workspace on a macOS or Linux x64 host, and a rootless Docker engine with its qualified Python CLI image already present. Run the factory's documented setup before binding. Review the candidate `main.py` and one to four exact argument, stdout and exit-code cases.

```sh
node bin/kujo-openclaw.mjs bind-software-verification \
  --workspace /absolute/checkout --factory-root /absolute/software-factory \
  --source-file /absolute/main.py --cases-file /absolute/reviewed-cases.json \
  --select check-python --docker-bin /absolute/docker --docker-socket /absolute/rootless.sock
```

Use `kujo_factory_plan`, then request `kujo_factory_run` with the plan ID and both checksums. The adapter invokes the pinned factory's `runtime verify python-cli` command. Software Factory owns isolated case execution, candidate identity, and Workcell evidence. The adapter verifies the controller tree and runtime bytes. The installed product dependencies are operator-managed, and the factory may use its private `.runtime/workcell-tmp` directory. It makes zero model calls. `kujo_factory_receipt` rechecks the exact retained factory result in the same session. Full idea-to-code missions remain with the owning factory and require their own provider and review configuration.

The bound Docker binary, socket and factory installation are operator-managed trust dependencies. A replacement engine socket or checkout requires a fresh binding. Software Factory verification settles under the owning controller deadline after it starts. Cancelling the OpenClaw response does not cancel the factory subprocess. A timeout or shutdown can leave an admission record. Inspect the private run directory and the canonical engine evidence before retrying.


## Named product plans

Build a trusted Linux image with the pinned Kujo binary at `/usr/local/bin/kujo` and product source trees under `/opt/kujo-products`. Use the Workcell runtime digest from [the dependency lock](../manifests/dependencies.json) and the source revisions from [the plan compiler](../src/kujo/product_workcell.kujo). For Dispatch, Foreman and Kennel the dependency lock identifies the verified archives. For Muzzle and Workflows, use the archived Git revision specified in the plan compiler. Put the 40-character revision in a text file beside each product tree, for example `/opt/kujo-products/muzzle.revision`. Copy [the Foreman adapter](../src/kujo/foreman-workcell.kujo) into `/opt/kujo-openclaw/foreman-workcell.kujo`. The trusted image needs Bash, POSIX utilities and any commands required by the reviewed checks. Use regular files, no credentials, and an immutable image digest available in local Docker.

Run `kujo-openclaw plan-source-workcell --image NAME@DIGEST --image-platform linux-x64 --mode OPERATION`. Add `--operation-selection` for a checkpoint ID, check ID or workflow name when the table calls for one. Save the JSON definition and bind it to the reviewed checkout and local engine using `bind-workcell`. The plugin takes the committed checkout snapshot. `kujo_workcell_plan` shows the mode, selection, source revision, image digest and exact plan and workspace checksums. Pass its `plan_id`, `plan_sha256` and `workspace_sha256` to the named product tool. The operator reviews the snapshot contents and the approval request before issuing allow-once.

| Mode | Native tool | Committed input | Inspectable result |
| --- | --- | --- | --- |
| `dispatch-decide` | `kujo_dispatch_checkpoint_decide` | Inspect and publish a canonical v2 checkpoint in `dispatch-runs/`. Commit the matching revision-bound decision as `.kujo-openclaw-job/dispatch-decision.json`. Select the exact `cp_` checkpoint ID. | Canonical resumed run files and embedded Workcell evidence. Later checkpoints still require decisions. |
| `foreman-repair` | `kujo_foreman_repair` | `.kujo-openclaw-job/foreman-repair.json` with the canonical `path`, `expected_digest`, `find` and `replace`. The operation accepts one deterministic proposal with one occurrence in one portable TXT or Markdown file. | Canonical repair result and retained Workcell patch. The original checkout is read-only at this boundary. |
| `foreman-verify` | `kujo_foreman_verify` | Select a check ID from `kujo_foreman_plan`. Provision required check commands in the image. | Canonical Foreman verification result in Workcell logs. |
| `kennel-install` | `kujo_kennel_install` | Commit `kennel.toml` with reviewed dependencies already available offline. Dependency installation takes place in the disposable snapshot. | Canonical `kennel.lock` and Workcell evidence. |
| `muzzle-run` | `kujo_muzzle_run` | Select the exact committed Muzzle manifest name. The native plan supplies zero workflow arguments and enforces canonical policy. | Canonical Muzzle result in Workcell logs. |
| `workflow-loop` | `kujo_workflows_loop` | Commit `loop.yml` with the exact offline Loop Engineering configuration and bounded evaluation commands. | Canonical loop output in Workcell logs and a patch of changes. |

Workcell verifies receipts from the same agent, session and checkout using `kujo_workcell_receipt`. Product attempts run in a fresh disposable copy. Syncing or applying results to a live repository requires a separate action. Bind a new snapshot to continue a returned Dispatch checkpoint. Remove transient locks from a paused source export using the canonical product workflow before binding it. A cap on artifact size or count can fail a run that generates more evidence than the profile allows.
