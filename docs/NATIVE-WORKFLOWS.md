# Approved workflows, delegation and factory exports

## Run a verified Dispatch plan

Run operator setup with `--validators` in the exact checkout assigned to the OpenClaw agent. That fetches pinned sources for Spec, Dispatch, Eval and Workcell. Add the agent to `plugins.entries.kujo-openclaw.config.workflowAgents` and allow the specific `kujo_workflow_*` tools in OpenClaw. Configure an approval-capable OpenClaw surface.

Prepare a local Dispatch plan with a maximum of 16 checksum steps. Artifact digests must come from a trusted source. The example verifies a checked-in release artifact.

```json
{
  "workflow": {
    "id": "release-artifact",
    "name": "Verify release artifact",
    "steps": [
      {"id":"archive","name":"Check archive","type":"tool","tool_name":"kujo_artifact_sha256","output_key":"archive"}
    ]
  },
  "artifacts": {
    "archive": {"path":"dist/release.tgz","sha256":"REPLACE_WITH_REVIEWED_64_HEX_DIGEST"}
  }
}
```

```sh
node bin/kujo-openclaw.mjs bind-workflow --workspace /path/to/checkout --plan-file ./plan.json
```

Use `kujo_workflow_inspect` with that ID. Pass the returned workflow ID, plan checksum and checkout checksum to `kujo_workflow_run`. OpenClaw requests human approval for those exact parameters. The plugin issues an expiring one-use grant only on the native allow-once callback and checks the current invocation again at launch. The plan and checkout must still match. CLI turns without an approval-capable initiating surface fail closed.

Dispatch runs dependency-ordered checksum steps locally. The only backend step can hash a bounded file beneath the bound checkout. There are no model, shell, process, network or source mutations in this execution profile. The outer worker can be stopped without leaving subprocesses. Earlier repository review workers have a separate nested-process hard-stop limitation. The plugin retains an admission envelope, canonical Dispatch state and trace, terminal evidence and artifact checksums under the workspace's private state. A cancelled or interrupted call can leave only an admission record.

Use `kujo_workflow_history` to find runs from the same agent, session and checkout. Use `kujo_workflow_status` to check the envelope and canonical artifact checksums. Use `replay_of` with a completed matching run to request a fresh checksum check after explicit approval. The recheck uses current approved artifacts and records a new canonical Dispatch run ID. The proof is a checksum-bound local record and does not substitute for OpenClaw's native approval history.

## Project a canonical agent or team into OpenClaw

```sh
node bin/kujo-openclaw.mjs stage-agents \
  --registry /path/to/pinned/kujo-agents \
  --select team.chain-of-command \
  --dest /path/to/new/role-workspaces
openclaw config patch --file /path/to/new/role-workspaces/openclaw.patch.json --dry-run
openclaw config patch --file /path/to/new/role-workspaces/openclaw.patch.json
```

Choose a canonical agent ID, a named team or `all`. The staging command requires a fresh directory and emits a patch with explicit deny-all tool policy. Review the patch and check for existing agent IDs before applying it. Keep agent workspaces isolated. Configure a specific `subagents.allowAgents` list, run timeout and permissions on the parent in OpenClaw.

`kujo_handoff_prepare` builds a canonical Dispatch handoff with the host agent as its source, a pinned Kujo role as its target, and the task, scope, and acceptance checks. It returns the projected agent ID and a checksum. Pass the handoff as the assignment to OpenClaw's native `sessions_spawn`. OpenClaw owns provider selection, target permissions, run and session IDs, and completion delivery. Use its native lifecycle evidence for delegation history. Preparation by itself starts no child and makes no model call.

## Verify a retained factory export

Ask the operator to review the factory's manifest and obtain its trusted SHA-256 first. Then bind the actual export directory to an alias.

```sh
node bin/kujo-openclaw.mjs bind-factory-export \
  --workspace /path/to/checkout --factory webops-factory \
  --export-directory /path/to/retained-run \
  --manifest-sha256 REVIEWED_DIGEST --select reviewed-export
```

Use `kujo_factory_verify_export` with `factory_id` and `export_id`. Kujo rechecks the manifest and the listed artifact bytes. A workspace-only OpenClaw policy must cover the canonical export root or explicitly list an authorized read-only root. The tool returns checksums and counts. It does not return raw files, claim an observed mission, authorize deployment, or replace product-specific signatures, acceptance checks or approval state.

| Factory | Manifest checked from the export root |
| --- | --- |
| WebOps | `package.json` |
| Publishing House | `output/package.json` |
| Product Launch | `package/manifest.json` |
| VideoOps | `review/decision.json` and the referenced checksum for `output/draft.mp4` |
| Software | `manifest.json` with the canonical export hash map |

VideoOps verification checks the candidate bytes. It does not validate playback, establish perceptual approval, or promote the draft. Factory mission execution remains with the product runners. Discover and inspect their canonical setup using Kujo.
