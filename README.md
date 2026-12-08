# Kujo OpenClaw

[![Version](https://img.shields.io/badge/version-0.11.0-black)](https://github.com/kujolang/kujo-openclaw/releases/tag/v0.11.0)
[![License](https://img.shields.io/badge/license-MIT-lightgrey)](LICENSE)
[![Built with Kujo](https://img.shields.io/badge/built%20with-Kujo-white.svg)](https://github.com/kujolang/kujo)

Run local engineering checks from [OpenClaw](https://openclaw.ai/). Validate a spec, review Git changes with PatchBrief, or run an approved Dispatch or Workcell plan. Kujo keeps receipts you can inspect and verify. OpenClaw manages the model, tool permissions, and approvals.

**[Watch the 64-second walkthrough](https://github.com/kujolang/kujo-openclaw/releases/download/v0.11.0/kujo-openclaw-walkthrough.mp4).** See the ClawHub install, a Git change review, and how to verify a receipt.

## Install

Use Node.js 26.12.1 and OpenClaw 2026.11.12 for the tested setup. Review the [ClawHub listing](https://clawhub.ai/kujolang/plugins/kujo-openclaw) and [plugin permissions](docs/SECURITY.md), then run these commands on the machine running your OpenClaw Gateway.

```sh
openclaw plugins install clawhub:kujo-openclaw@0.11.0 --accept-capabilities
openclaw plugins inspect kujo-openclaw --runtime
openclaw skills info kujo-engineering
```

The plugin has no npm runtime dependencies. Kujo runs locally and needs no Kujo account.

### Install from GitHub

Download `kujo-openclaw-0.11.0.tgz` and `SHA256SUMS` from the [v0.11.0 release](https://github.com/kujolang/kujo-openclaw/releases/tag/v0.11.0). Verify the archive from the download directory, then install it after reviewing the [plugin permissions](docs/SECURITY.md).

```sh
shasum -a 256 -c SHA256SUMS
openclaw plugins install --force ./kujo-openclaw-0.11.0.tgz --accept-capabilities
```

## Set up a checkout

Download and extract the GitHub release archive to run the setup command. `plan` lists the pinned downloads. `setup` installs them and binds the checkout you choose. Drop `--ship` to skip ShipCheck, or `--validators` to skip the optional validator and product sources.

```sh
tar -xzf kujo-openclaw-0.11.0.tgz
node package/bin/kujo-openclaw.mjs plan --ship --validators
node package/bin/kujo-openclaw.mjs setup --workspace /absolute/path/to/checkout --ship --validators
```

Follow the [configuration guide](docs/OPERATIONS.md) to grant the tools to an agent. Then ask:

> Run Kujo Doctor, review this checkout with PatchBrief, and give me the invocation ID and evidence checksum.

Workcell and Software Factory require separate operator setup and approval. The Software Factory binding verifies a Python CLI in rootless Docker. Other factory bindings inspect retained exports. [Isolated runs](docs/ISOLATED-OPERATIONS.md) · [Capability reference](docs/CAPABILITIES.md)

## Guides

- [Configure, troubleshoot, and uninstall](docs/OPERATIONS.md)
- [Permissions and evidence](docs/SECURITY.md)
- [Agents, teams, factories, and examples](docs/EXAMPLES.md)
- [Approved Dispatch workflows and factory exports](docs/NATIVE-WORKFLOWS.md)
- [Compatibility and verification](docs/VERIFICATION.md)
- [Changelog](CHANGELOG.md)
