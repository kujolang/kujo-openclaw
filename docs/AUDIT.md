# Source audit

This audit records the Kujo and OpenClaw sources used to build the standalone plugin.

| Checkout | Inspected contract | Decision |
| --- | --- | --- |
| Kujo for Grok Build / `kujo-cursor@90fbd747` | Desktop manifest and project MCP registration, compatibility evidence, `src/host/gateway.mjs`, `src/kujo/`, dependency pins, parity, threat model, package and release gates | Use its six-operation progressive discovery pattern, reviewed repository pack and independently verified dependency assets. Bind workspace and identity from the native host. |
| `kujo-hermes@4b42d54` | `plugin.yaml`, catalog, `kujo_hermes/{service,setup,approval,process,evidence}.py`, launch evidence | Account for the entire Hermes snapshot. Its plan-bound approval and workspace trust are reference patterns. Python bindings and Hermes approval tokens have a Hermes-specific trust model. |
| `kujo-cmd@f2c35c2`, `kujo-opencode@d3d6b2c` | Node package, operator setup and stdio/catalog transport, separate Muzzle policy, gateway contracts | Preserve source variants. Keep operator policy outside model arguments. |
| `kujo-pi@a90bc6a` | Native extension, setup, signed toolchain registry, headless approval distinction and packed RPC tests | Use pinned local dependencies and distinguish fixture and real-host evidence. Pi approvals remain host-specific. |
| `paperclip@8c2e166` | Package, component source manifest, Workcell coupling, local/remote profile, approval and Eval evidence | Keep workspace orchestration and deployment ownership in canonical products. |
| `mcp@0a9c18f`, `ability@1310603` | Canonical service connector, local repository-review pack, JSON process bindings, runtime and audit contracts | Reuse the Kujo runtime, registry and pack. The service connector has its own authority. |
| `agent-collaboration@a59f681`, `kujo-agents@b45fb84`, `agents.kujolang.ai@3f45b4f` | Registry JSON, package identities, Hermes and Paperclip adapters, install/uninstall and collaboration docs | Discover canonical agents and teams. Existing adapters lack an OpenClaw agent installation contract. |
| `kujo-workflows@981edc2`, factory packages | Canonical examples, locked sources, package setup and receipts | Expose discovery and inspect. Factory invocations need product-specific mission and approval bindings before admission. |

Grok Build's current pinned worker improves on earlier host adapters by binding the canonical checkout and its Git directory identity, verifying dependency bytes and trees, fixing product entry points, and invoking the canonical Ability policy and receipt runtime. Its host-specific transport, observer and profile UI do not determine OpenClaw authority.

## OpenClaw platform

The npm stable channel resolved to OpenClaw **2026.11.12** during research. Source tag resolves to `d8f98b6c6bcc6296fef81a2347bf6121138738d6`. Node must satisfy the host's `>=24.16.0 <25 || >=26.1.0` requirement.

| Surface | Verified interface and integration choice |
| --- | --- |
| Installation and config | Native npm package with `openclaw.extensions`, a plugin manifest and its config schema. Operators manage enablement and uninstallation with OpenClaw. |
| Tools and skills | `registerTool` factories, optional tools and host permission policy, plus manifest-declared skill directories. |
| Session and identity | Trusted factory context provides workspace, agent, session, run, filesystem policy and sandbox facts where populated. Missing authority fails closed for repository tools. |
| Approval | Plugin permission requests are distinct from native exec approval. A future effectful binding needs native approval and the canonical product's independent policy. |
| Lifecycle and Gateway | Typed hooks and Gateway RPC are public surfaces. This package uses a shutdown hook for in-flight worker cleanup. It exposes no extra RPC or HTTP route. |
| Delegation and scheduling | OpenClaw's session tools, multi-agent isolation and Gateway automations own admission and persistence. Product agents and factory contracts need a compatible operator-provisioned binding. |
| Distribution | Local directory and tarball support staging. npm and ClawHub require separate publication. Git installs target a standalone package root. |

- [OpenClaw plugin manifest](https://docs.openclaw.ai/plugins/manifest)
- [OpenClaw plugin setup](https://docs.openclaw.ai/plugins/sdk-setup)
- [OpenClaw tool contract at the pinned release](https://github.com/openclaw/openclaw/blob/v2026.11.12/src/plugins/tool-types.ts)
- [OpenClaw native plugin example](https://github.com/openclaw/openclaw/tree/v2026.11.12/extensions/diagnostics-otel)
- [OpenClaw plugin permission requests](https://docs.openclaw.ai/plugins/plugin-permission-requests)
- [OpenClaw typed hooks](https://docs.openclaw.ai/plugins/hooks)
- [OpenClaw skills](https://docs.openclaw.ai/skills)
- [OpenClaw session tools](https://docs.openclaw.ai/concepts/session-tool)
- [OpenClaw automations](https://docs.openclaw.ai/automation/cron-jobs)

The standalone Software Factory supersedes the Agent City demonstration checkout. Howl Content Factory remains a canonical workflow pack. The public site inventory is an additional source for discovery review, separate from the union of Ability IDs.
