import { createStructuredSource } from '../connectors.js';
import type { ConnectorDefinition, StructuredClient } from '../connectors.js';
import type { Config } from '../types.js';
import { date, document, object, rows, string } from './shared.js';

const rfcSource = 'ietf-rfc', npmSource = 'npm-registry';
const rfcEditor = 'https://www.rfc-editor.org', npmRegistry = 'https://registry.npmjs.org/';

export function rfcNumber(url: URL): string | undefined {
  const patterns = url.hostname === 'datatracker.ietf.org' ? /^\/(?:doc|api\/v1\/doc\/document)\/rfc([1-9]\d{0,7})\/?$/i
    : /^(?:www\.)?rfc-editor\.org$/.test(url.hostname) ? /^\/(?:info\/rfc([1-9]\d{0,7})\/?|rfc\/rfc([1-9]\d{0,7})\.(?:txt|html|xml))$/i : undefined;
  const match = patterns && url.pathname.match(patterns);
  return match?.[1] ?? match?.[2];
}

export function npmVersionTarget(url: URL) {
  if (url.hostname !== 'registry.npmjs.org') return undefined;
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return undefined; }
  const match = path.match(/^\/((?:@[\w.-]+\/)?[\w.-]+)\/(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\/?$/);
  return match ? { name: match[1]!, version: match[2]! } : undefined;
}

function terminal(value: unknown) { return string(value).split('/').filter(Boolean).at(-1); }

async function rfcRelationships(client: StructuredClient, name: string, direction: 'source' | 'target', signal: AbortSignal) {
  const result = await client('relateddocument/', signal, { [`${direction}__name`]: name, relationship__in: 'updates,obs', limit: 50, format: 'json' });
  const records = rows(result.objects, 'IETF RFC 关系');
  const otherSide = direction === 'source' ? 'target' : 'source';
  const ids = (relation: string) => [...new Set(records.flatMap(item => {
    const id = terminal(item[otherSide]);
    return id && /^rfc[1-9]\d*$/.test(id) && terminal(item.relationship) === relation ? [Number(id.slice(3))] : [];
  }))].sort((a, b) => a - b);
  return { updates: ids('updates'), obsoletes: ids('obs'), truncated: Boolean(result.meta?.next) };
}

const rfcDefinition: ConnectorDefinition = {
  id: rfcSource, type: 'rest', base_url: 'https://datatracker.ietf.org/api/v1/doc/', label: 'IETF RFC 编号、标准状态和官方原文',
  platforms: ['ietf'], auth: { type: 'none' }, access: { authentication: 'none', billing: 'free', evidence: 'https://datatracker.ietf.org/api/' },
  limits: { max_response_bytes: 4 * 1024 * 1024 }, operations: {},
};
const npmDefinition: ConnectorDefinition = {
  id: npmSource, type: 'rest', base_url: npmRegistry, label: 'npm Registry 官方包版本与发布物完整性字段',
  platforms: ['npm'], auth: { type: 'none' }, access: { authentication: 'none', billing: 'free', evidence: 'https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md' },
  limits: { max_response_bytes: 1024 * 1024 }, operations: {},
};

export function createOfficialRecordSources(config: Config) {
  const rfc = createStructuredSource(config, rfcDefinition, { read: async (url, signal, _options, client) => {
    const address = new URL(url), number = rfcNumber(address);
    if (!number) throw Object.assign(new Error('请提供 RFC Editor、IETF Datatracker 的 RFC 链接或 RFC 编号'), { code: 'UNSUPPORTED_URL' });
    const name = `rfc${number}`, metadataOnly = address.pathname.startsWith('/api/');
    const metadataUrl = `https://datatracker.ietf.org/api/v1/doc/document/${name}/?format=json`;
    const bodyUrl = `${rfcEditor}/rfc/${name}.txt`;
    const [data, content, relationships] = await Promise.all([
      client(`document/${name}/`, signal, { format: 'json' }),
      metadataOnly ? undefined : client(bodyUrl, signal, {}, undefined, 'text'),
      Promise.allSettled([rfcRelationships(client, name, 'source', signal), rfcRelationships(client, name, 'target', signal)]),
    ]);
    signal.throwIfAborted();
    const record = object(data, 'IETF RFC');
    if (String(record.rfc_number) !== number || !string(record.title)) throw Object.assign(new Error('IETF 未返回对应 RFC 记录'), { code: 'CONTENT_MISMATCH' });
    const [outbound, inbound] = relationships.map(result => result.status === 'fulfilled' ? result.value : undefined);
    const partial = !outbound || !inbound || outbound.truncated || inbound.truncated;
    const metadata = { contentType: 'standard', contentScope: metadataOnly ? 'rfc-document-metadata' : 'official-rfc-text',
      rfcNumber: Number(number), standardStatus: terminal(record.std_level), stream: terminal(record.stream),
      metadataUrl, bodyUrl, modifiedAt: date(record.time),
      updates: outbound?.updates, obsoletes: outbound?.obsoletes, updatedBy: inbound?.updates, obsoletedBy: inbound?.obsoletes,
      ...(partial ? { partial: true, relationshipCoverage: 'partial' } : {}) };
    return document(rfcSource, metadataOnly ? metadataUrl : bodyUrl, `RFC ${number} · ${record.title}`, metadataOnly ? JSON.stringify(record, null, 2) : content, {
      contentKind: metadataOnly ? 'metadata' : 'page', locator: { kind: 'record', id: name }, metadata,
    });
  } });
  rfc.capability.contentTypes = ['standard'];
  const npm = createStructuredSource(config, npmDefinition, { read: async (url, signal, _options, client) => {
    const target = npmVersionTarget(new URL(url));
    if (!target) throw Object.assign(new Error('请提供 npm Registry 的包版本链接'), { code: 'UNSUPPORTED_URL' });
    const { name, version } = target, path = `${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
    const value = object(await client(path, signal), 'npm Registry 包版本');
    if (value.name !== name || value.version !== version) throw Object.assign(new Error('npm Registry 未返回请求中的包版本'), { code: 'CONTENT_MISMATCH' });
    const { description, license, engines, dependencies, optionalDependencies, peerDependencies, deprecated } = value;
    const { integrity, shasum, tarball } = value.dist == null ? {} : object(value.dist, 'npm Registry 发布物');
    const nodeEngine = engines && typeof engines === 'object' && 'node' in engines ? string(engines.node) || undefined : undefined;
    const record = { name, version, engines, dependencies, optionalDependencies, peerDependencies, dist: { integrity, shasum, tarball }, license, deprecated, description };
    return document(npmSource, new URL(path, npmRegistry).href, `${name}@${version}`, JSON.stringify(record, null, 2), {
      contentKind: 'metadata', locator: { kind: 'record', id: `${name}@${version}` },
      metadata: { contentType: 'package-version', contentScope: 'registry-version-manifest', name, version, nodeEngine,
        dependencyCount: Object.keys(dependencies ?? {}).length, integrity, license },
    });
  } });
  npm.capability.contentTypes = ['package-version'];
  return [rfc, npm];
}
