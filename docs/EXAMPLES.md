# Examples and product boundaries

Complete the [operator setup](OPERATIONS.md) first. The [native fixture](VERIFICATION.md) is credential-free and runs a real OpenClaw embedded agent with a deterministic loopback model response stub.

## A. Verified repair

Create a Spec naming the behavior to change and the evidence to prove it. Send the JSON as `document` to `kujo_spec_validate`. Apply the repair and run the acceptance test through your existing authorized OpenClaw workflow. Ask for PatchBrief and then look up its invocation with `kujo_receipt`. The fixture validated a Spec, reviewed one changed file and verified the checksum. The fixture creates its change as test setup. For an inline acceptance check, pass a JSON fixture and a value or shape assertion to `kujo_eval_inline`. The fixture proves Spec validation, an Eval assertion and repository review. The actual repair remains an authorized OpenClaw action.

## B. Accountable workflow

Prepare a Dispatch JSON workflow and send it to `kujo_dispatch_validate`. A malformed workflow reports a failed structural or routing check. Bind the [checksum plan](NATIVE-WORKFLOWS.md#run-a-verified-dispatch-plan), request an approval and inspect its trace with `kujo_workflow_status`. The canonical runtime suite checks a parallel dependency graph, artifact tampering and a fresh replay. This workflow profile verifies existing files.

## C. Agent and team provisioning

Discover with `{"kind":"agent","query":"code-reviewer"}` or `{"kind":"team"}`. Inspect the canonical role and its limits. Use [role staging](NATIVE-WORKFLOWS.md#project-a-canonical-agent-or-team-into-openclaw) with `chain.code-reviewer`, `team.chain-of-command`, or `all`, then preview the generated config patch. Stage the selected role with an explicit deny-all tool policy and allow its ID in the parent's native `subagents.allowAgents`. Ask `kujo_handoff_prepare` to prepare a scoped review with an acceptance check. Use native `sessions_spawn` with that target and handoff. The expected host result is an accepted child run and session, followed by its completion. Parent and child permissions remain under OpenClaw.

## D. Policy enforcement

Attempt `kujo_patchbrief` with an unbound workspace, a sandboxed agent or a model-supplied `path`. Expect the host to omit the tool or the adapter to return a permission or input error. The local contract and runtime tests verify these denials, absence of execution and successful recovery after restoring an authorized state. In an approval-disabled client, also try an operator-bound workflow. Expect an approval error with no new run ID. Pre-admission denials produce no canonical execution receipt.

## E. Factory discovery and operator handoff

Discover with `{"kind":"factory"}` and inspect e.g. `software-factory`. The result points to the product's pinned source, setup requirements and scripts. Follow that project's approved mission submission and artifact instructions. The real OpenClaw fixture inspected Software Factory and found five factory packages. For a retained export, [bind the reviewed manifest](NATIVE-WORKFLOWS.md#verify-a-retained-factory-export) and call `kujo_factory_verify_export`. The real host reverified 75 listed files from the published WebOps example. Submit live missions through their owning factory.

| Factory | Canonical owner |
| --- | --- |
| Software Factory | [Installation and mission docs](https://github.com/kujolang/software-factory) |
| WebOps Factory | [Setup and WebOps run evidence](https://github.com/kujolang/webops-factory) |
| VideoOps Factory | [Media requirements and workflows](https://github.com/kujolang/videoops-factory) |
| Publishing House Factory | [Editorial mission contracts](https://github.com/kujolang/publishing-house-factory) |
| Product Launch Factory | [Launch contracts and package evidence](https://github.com/kujolang/product-launch-factory) |

The legacy Agent City factory points to the standalone Software Factory. The Howl content factory remains a workflow-pack entry.
