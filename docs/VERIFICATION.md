# Verification and release

## Development

Use the [locked dependency sources](../manifests/dependencies.json) and the [source audit](AUDIT.md) when changing a binding. Preserve the capability matrix across upstream updates and add the affected contract or fixture check. Keep registered schemas narrow, and keep project-specific workflows in their owning products.

```sh
npm test
npm run test:kujo
OPENCLAW_ENTRY=/path/to/openclaw/openclaw.mjs npm run test:host
```

- `npm test` checks manifest, schemas, parity, default admission, worker cancellation, deadlines and output limits with local fixtures.
- `test:kujo` exercises the real pinned runtime and canonical sources in a disposable checkout. Set `KUJO_AGENT_REGISTRY_CHECKOUT` to add the pinned role translation check.
- `test:host` installs the tarball in a disposable OpenClaw profile, inspects registered tools and skills, executes a real embedded agent loop against a deterministic loopback model, tests canonical calls and uninstalls the package. Set `KUJO_OPENCLAW_GATEWAY_MODE` to `approval`, `denied`, `runledger`, `delegation`, `casefile`, `documents`, `services`, `source-workcell` or `workcell-products` for focused loopback Gateway cases. Delegation requires the pinned `KUJO_AGENT_REGISTRY_CHECKOUT`. The approval fixture uses a paired operator and a deterministic fixture-only allow-once response. See the GitHub release for qualification results. Paid providers, the Codex harness and external chat channels are outside these fixtures.
- `release.spec.json` defines release acceptance. `release-eval.json` is an independent file-contract suite for canonical Kujo Eval. It does not substitute for the native fixture.

Use an isolated temporary disk path through `KUJO_OPENCLAW_TEST_TMP` if needed. The host test reports actual packed bytes, host timings and retained receipt bytes. The benchmark command records registration, repeated worker latency and context byte measurements independently from host startup.

## Compatibility

The tested host is OpenClaw 2026.11.12 at `d8f98b6`, with Node.js 26.12.1 and Kujo 1.10.0. The dependency lock lists runtime builds for macOS and Linux on x64 and arm64. Host qualification depends on the platform and workload. See the release notes for the checks run on the published archive. Windows and older OpenClaw versions remain unqualified.

## Distribution

GitHub Releases carries the install archive and its SHA-256 checksum. Use the [README](../README.md) to install the tagged archive. npm and ClawHub require separate publication.

To build an archive, run `npm pack --json --pack-destination /path/to/artifacts`. Inspect its file list, hash the tarball, and compare the hash with the archive reported by the native fixture. The package has no npm runtime dependencies or install scripts.

## Public release gates

Run the adapter and pinned-runtime suites, then install and exercise the exact archive on the pinned OpenClaw host. Publish a checksum and record the platforms and workloads you verified. Paid providers, general factory missions, and registry listings need separate qualification or approval.

[OpenClaw plugin installation](https://docs.openclaw.ai/cli/plugins/install) · [Plugin package setup](https://docs.openclaw.ai/plugins/sdk-setup)

## Catalog maintenance

When changing the authoritative capability manifest, regenerate both catalog indexes from the plugin directory. Keep one canonical JSON record per line.

```sh
kujo run src/kujo/catalog-index.kujo --interpreter --isolated-imports > manifests/catalog-index.json
kujo run src/kujo/catalog-layout.kujo --interpreter --isolated-imports > manifests/catalog-layout.json
npm test
```

The contract test requires the generated index to match the authoritative manifest in row order and searchable fields. Discovery and Doctor use the compact index. Exact inspection and handoff preparation read the canonical record using its indexed line when the manifest digest matches. Locally edited or reformatted catalogs use the full canonical JSON parser.
