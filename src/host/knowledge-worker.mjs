import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks));
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
const { previewKnowledge, indexKnowledge, knowledgeStatus, queryKnowledge, recoverKnowledge } =
  await import(pathToFileURL(join(request.source, 'lib', 'knowledge.mjs')));
const operations = {
  kujo_knowledge_preview: previewKnowledge,
  kujo_knowledge_index: indexKnowledge,
  kujo_knowledge_status: knowledgeStatus,
  kujo_knowledge_query: queryKnowledge,
  kujo_knowledge_recover: recoverKnowledge,
};
const safeFile = path => typeof path === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/.test(path) &&
  !/(?:secret|credential|password|token)/i.test(path);

try {
  if (request.tool === 'kujo_knowledge_index') {
    const preview = await previewKnowledge({ project: request.project, config: request.config, input: request.input, signal: controller.signal });
    if (preview.digest !== request.input.digest || preview.files.some(file => !safeFile(file.path))) throw new Error('Corpus changed.');
  }
  const result = await operations[request.tool]({
    project: request.project, config: request.config, input: request.input, signal: controller.signal,
  });
  if (request.tool === 'kujo_knowledge_preview') {
    const { bytes, digest, files, mode, path } = result;
    if (files.some(file => !safeFile(file.path))) throw new Error('Corpus includes unsupported source paths.');
    process.stdout.write(JSON.stringify({ ok: true, name: request.name, mode, path, bytes, files, digest }));
  } else if (request.tool === 'kujo_knowledge_query') {
    const rows = result.result?.citations;
    if (!Array.isArray(rows)) throw new Error('Canonical RAG did not return ranked rows.');
    const locations = rows.map(row => ({
      path: row.path,
      line: Number.isSafeInteger(row.line_start) ? row.line_start : undefined,
      score: Number.isFinite(row.score) ? row.score : undefined,
    })).filter(row => typeof row.path === 'string' && row.path.startsWith('corpus/') && row.path.length <= 512 && safeFile(row.path));
    process.stdout.write(JSON.stringify({ ok: true, name: request.name, state: result.state, digest: result.digest,
      citation_root: result.citation_root, locations }));
  } else {
    const { state, digest, recovered } = result;
    process.stdout.write(JSON.stringify({ ok: true, name: request.name, state, digest, recovered }));
  }
} catch {
  process.stdout.write(JSON.stringify({ ok: false, code: controller.signal.aborted ? 'cancelled' : 'knowledge_unconfirmed' }));
}
