import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const request = JSON.parse(process.argv[2]);
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
const { previewStarter, createStarter, inspectStarter } = await import(pathToFileURL(join(request.source, 'lib', 'starters.mjs')));
const { previewExecution } = await import(pathToFileURL(join(request.source, 'lib', 'source-execution.mjs')));
const operations = { kujo_starter_preview: previewStarter, kujo_starter_create: createStarter,
  kujo_starter_inspect: inspectStarter, kujo_source_preview: previewExecution };

try {
  const result = await operations[request.tool]({
    project: request.project, input: request.input, binary: request.binary, sources: request.sources, signal: controller.signal,
  });
  if (request.tool === 'kujo_source_preview') {
    const { command, total_bytes, execution_input, files } = result;
    process.stdout.write(JSON.stringify({ ok: true, command, total_bytes, execution_input,
      files: files.map(({ path, sha256, size }) => ({ path, sha256, size })), source_executed: false }));
  } else {
    delete result.destination;
    delete result.artifacts;
    if (request.tool === 'kujo_starter_create') delete result.entrypoint;
    process.stdout.write(JSON.stringify({ ok: true, ...result, output_dir: request.input.output_dir ?? request.input.name }));
  }
} catch (error) {
  const codes = { kujo_output_exists: 'starter_output_exists', kujo_starter_changed: 'starter_changed',
    ability_path_forbidden: 'starter_destination_denied', ability_path_invalid: 'starter_destination_denied' };
  const code = controller.signal.aborted ? 'cancelled' : codes[error.code] ?? (request.tool === 'kujo_source_preview' ? 'source_preview_unconfirmed' : 'starter_unconfirmed');
  process.stdout.write(JSON.stringify({ ok: false, code,
    ...(request.tool === 'kujo_starter_create' && Number.isSafeInteger(error.details?.written_files)
      ? { written_files: error.details.written_files, inspection_required: true } : {}) }));
}
