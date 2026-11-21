import { createStructuredSource } from '../connectors.js';
import type { ConnectorDefinition, ConnectorHooks } from '../connectors.js';
import type { Config } from '../types.js';
import { crateVersionTarget, locImageId, rustDocTarget, usgsEventId, w3cTarget } from '../official-targets.js';
import { sourceConfig } from '../source-config.js';
import { date, document, htmlText, object, plain, requirePageBody, rows, string } from './shared.js';
import type { Row } from './shared.js';

function readSource(config: Config, definition: Omit<ConnectorDefinition, 'type' | 'operations' | 'auth'>, contentTypes: string[], read: NonNullable<ConnectorHooks['read']>) {
  const source = createStructuredSource(config, { type: 'rest', operations: {}, auth: { type: 'none' }, ...definition }, { read });
  source.capability.contentTypes = contentTypes;
  return source;
}

const usgsHost = 'https://earthquake.usgs.gov';
const w3cApi = 'https://api.w3.org/';
const locImageApi = 'https://tile.loc.gov/image-services/iiif/';
const cratesApi = 'https://crates.io/api/v1/';

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const readUsgs: NonNullable<ConnectorHooks['read']> = async (url, signal, _options, client) => {
  const requested = usgsEventId(new URL(url));
  if (!requested) throw Object.assign(new Error('请提供 USGS 事件页、精确事件查询链接或 usgs:事件ID'), { code: 'UNSUPPORTED_URL' });
  const path = 'query', query = { eventid: requested, format: 'geojson' };
  const apiUrl = `${usgsHost}/fdsnws/event/1/query?${new URLSearchParams(query)}`;
  const data = object(await client(path, signal, query), 'USGS 事件');
  const properties = object(data.properties, 'USGS 事件属性'), geometry = object(data.geometry, 'USGS 事件位置');
  const id = string(data.id), aliases = string(properties.ids).split(',').filter(Boolean), coordinates = geometry.coordinates;
  if (data.type !== 'Feature' || geometry.type !== 'Point' || !Array.isArray(coordinates) || coordinates.length < 3
    || !coordinates.slice(0, 3).every(value => typeof value === 'number' && Number.isFinite(value))) {
    throw Object.assign(new Error('USGS 未返回有效的单事件 GeoJSON'), { code: 'CONTENT_INVALID' });
  }
  if (!id || id !== requested && !aliases.includes(requested)) throw Object.assign(new Error('USGS 返回的事件 ID 与请求不符'), { code: 'CONTENT_MISMATCH' });
  const time = number(properties.time);
  const eventTime = time !== undefined && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : undefined;
  const preferred = { magnitude: number(properties.mag), magnitudeType: properties.magType, eventTime,
    longitude: coordinates[0], latitude: coordinates[1], depthKm: coordinates[2], reviewStatus: properties.status };
  const originProducts = (properties.products as Row | undefined)?.origin ?? [];
  const origins = rows(originProducts, 'USGS 震源解').map(item => {
    const detail = object(item.properties ?? {}, 'USGS 震源解属性');
    return { source: item.source, code: item.code, status: item.status, preferredWeight: number(item.preferredWeight),
      magnitude: number(detail.magnitude), magnitudeType: detail['magnitude-type'], eventTime: date(detail.eventtime),
      longitude: number(detail.longitude), latitude: number(detail.latitude), depthKm: number(detail.depth), reviewStatus: detail['review-status'] };
  }).sort((a, b) => (b.preferredWeight ?? 0) - (a.preferredWeight ?? 0));
  const title = string(properties.title) || string(properties.place) || id;
  return document('usgs-comcat', `${usgsHost}/earthquakes/eventpage/${encodeURIComponent(id)}`, title,
    JSON.stringify({ id, aliases, title, preferred, originCount: origins.length, origins, apiUrl }, null, 2), {
      contentKind: 'metadata', locator: { kind: 'event', id, occurredAt: eventTime },
      metadata: { contentType: 'earthquake-event', contentScope: 'comcat-event-and-origin-solutions', preferred, originCount: origins.length, apiUrl },
    });
};

function href(link: unknown) { return string((link as Row | undefined)?.href) || undefined; }

const readW3c: NonNullable<ConnectorHooks['read']> = async (url, signal, options, client) => {
  const address = new URL(url), target = w3cTarget(address);
  if (!target) throw Object.assign(new Error('请提供 W3C 规范、固定版本或版本历史链接'), { code: 'UNSUPPORTED_URL' });
  const path = `specifications/${encodeURIComponent(target.name)}`;
  const historyUrl = new URL(`${path}/versions`, w3cApi).href;
  if (target.kind === 'history') {
    const query = Object.fromEntries([...address.searchParams].filter(([key]) => key === 'page' || key === 'items'));
    const data = object(await client(`${path}/versions`, signal, query), 'W3C 版本历史');
    const links = object(data._links, 'W3C 历史链接');
    const versions = rows(links['version-history'], 'W3C 版本').map(item => ({ uri: href(item), title: item.title }));
    const cursor = href(links.next);
    return document('w3c', url, `${target.name} · W3C 版本历史`, JSON.stringify({ total: data.total, page: data.page, versions, nextCursor: cursor }, null, 2), {
      contentKind: 'metadata', locator: { kind: 'record', id: `${target.name}/versions` },
      metadata: { contentType: 'standard-history', contentScope: 'w3c-version-history', historyUrl, totalResults: data.total, nextCursor: cursor },
    });
  }
  let version = target.version;
  if (!version) {
    const spec = object(await client(path, signal), 'W3C 规范');
    const latest = href((spec._links as Row | undefined)?.['latest-version']);
    const entry = latest && w3cTarget(new URL(latest));
    if (!entry || entry.name.toLowerCase() !== target.name.toLowerCase() || !entry.version) throw new Error('W3C 未返回当前发布版本');
    version = entry.version;
  }
  const versionPath = `${path}/versions/${version}`;
  const data = object(await client(versionPath, signal), 'W3C 规范版本');
  const uri = string(data.uri), fixed = uri && w3cTarget(new URL(uri));
  if (!fixed || fixed.kind !== 'text' || fixed.name.toLowerCase() !== target.name.toLowerCase() || fixed.version !== version) {
    throw Object.assign(new Error('W3C 返回的固定版本与请求不符'), { code: 'CONTENT_MISMATCH' });
  }
  const links = object(data._links ?? {}, 'W3C 版本链接');
  const publishedAt = date(data.date);
  const metadata = { contentType: 'standard', contentScope: target.kind === 'text' ? 'w3c-published-standard' : 'w3c-version-metadata',
    shortname: target.name, standardStatus: data.status, versionDate: data.date, versionUrl: uri, currentUrl: data.shortlink,
    editorDraftUrl: data['editor-draft'], historyUrl, predecessorsUrl: href(links['predecessor-version']), successorsUrl: href(links['successor-version']),
    metadataUrl: new URL(versionPath, w3cApi).href };
  const title = string(data.title) || target.name;
  let content = JSON.stringify(metadata, null, 2);
  if (target.kind === 'text') {
    const response: Response = await client(uri, signal, {}, undefined, 'response', { Accept: 'text/html' });
    const redirected = w3cTarget(new URL(response.url || uri));
    if (redirected?.version !== version || redirected.name.toLowerCase() !== target.name.toLowerCase()) {
      await response.body?.cancel();
      throw Object.assign(new Error('W3C 正文跳转至其他版本'), { code: 'CONTENT_MISMATCH' });
    }
    const html = await response.text();
    requirePageBody(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? title, html);
    const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
    content = options?.raw ? html : htmlText(body.replace(/<(nav|footer|aside|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ''), uri, true).trim();
  }
  return document('w3c', target.kind === 'text' ? uri : metadata.metadataUrl, title, content, {
    contentKind: target.kind === 'text' ? 'page' : 'metadata', publishedAt, locator: { kind: 'record', id: `${target.name}@${version}` },
    metadata: { ...metadata, ...(target.kind === 'text' ? { raw: Boolean(options?.raw) } : {}) },
  });
};

const readLocImage: NonNullable<ConnectorHooks['read']> = async (url, signal, _options, client) => {
  const id = locImageId(new URL(url));
  if (!id) throw Object.assign(new Error('请提供 tile.loc.gov 的 IIIF Image info.json 链接'), { code: 'UNSUPPORTED_URL' });
  const data = object(await client(`./${id}/info.json`, signal), 'LOC IIIF 图像');
  const serviceUrl = string(data.id ?? data['@id']), { width, height } = data;
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || !serviceUrl || decodeURIComponent(locImageId(new URL(serviceUrl.replace(/\/$/, '') + '/info.json')) ?? '') !== decodeURIComponent(id)) {
    throw Object.assign(new Error('LOC 未返回对应的 IIIF 图像尺寸和服务标识'), { code: 'CONTENT_INVALID' });
  }
  const profile = Array.isArray(data.profile) ? data.profile.find(item => typeof item === 'string') : data.profile;
  return document('loc-iiif', url, `LOC IIIF · ${id}`, JSON.stringify(data, null, 2), {
    contentKind: 'metadata', locator: { kind: 'record', id: decodeURIComponent(id) },
    metadata: { contentType: 'image-metadata', contentScope: 'iiif-image-info', serviceUrl, width, height, profile },
  });
};

function rustMethod(html: string, anchor: string) {
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const section = new RegExp(`<section\\b[^>]*\\bid=(["'])${escaped}\\1[^>]*>[\\s\\S]*?<\\/section>`, 'i').exec(html);
  if (!section) throw Object.assign(new Error(`固定版本文档未找到方法锚点 #${anchor}`), { code: 'ANCHOR_NOT_FOUND' });
  const after = html.slice(section.index + section[0].length);
  const body = /^\s*<\/summary>\s*<div\b[^>]*class=["'][^"']*\bdocblock\b[^"']*["'][^>]*>/i.exec(after);
  if (!body) return section[0];
  let depth = 1;
  for (const tag of after.matchAll(/<\/?details\b[^>]*>/gi)) {
    depth += /^<\//.test(tag[0]) ? -1 : 1;
    if (!depth) return section[0] + after.slice(body[0].length, tag.index);
  }
  return section[0];
}

const readRustPackage = (config: Config): NonNullable<ConnectorHooks['read']> => async (url, signal, options, client) => {
  const address = new URL(url), docs = rustDocTarget(address), versionTarget = crateVersionTarget(address);
  if (docs) {
    const page = new URL(address); page.hash = '';
    const response: Response = await client(page.href, signal, {}, undefined, 'response', { Accept: 'text/html' });
    const final = new URL(response.url || page);
    final.hash = address.hash;
    const actual = rustDocTarget(final);
    if (actual?.crate !== docs.crate || actual.version !== docs.version) {
      await response.body?.cancel();
      throw Object.assign(new Error('Rust 文档跳转至其他版本'), { code: 'CONTENT_MISMATCH' });
    }
    const html = await response.text(), title = plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    requirePageBody(title, html);
    const method = rustMethod(html, docs.anchor);
    return document('crates-io', final.href, `${title || docs.crate} · ${docs.anchor}`, options?.raw ? method : htmlText(method, final.href, true).trim(), {
      locator: { kind: 'record', id: docs.anchor },
      metadata: { contentType: 'documentation', contentScope: 'rustdoc-method', ...docs, raw: Boolean(options?.raw) },
    });
  }
  if (!versionTarget) throw Object.assign(new Error('请提供 crates.io 精确版本链接或 docs.rs 固定版本的方法锚点'), { code: 'UNSUPPORTED_URL' });
  const { crate, version } = versionTarget, path = `crates/${encodeURIComponent(crate)}/${encodeURIComponent(version)}`;
  const userAgent = sourceConfig(config, 'crates-io').userAgent ?? 'SERA (https://github.com/GuraQwQ/sera-search)';
  const data = object((await client(path, signal, {}, undefined, 'json', { 'User-Agent': userAgent })).version, 'crates.io 版本');
  if (data.crate !== crate || data.num !== version) throw Object.assign(new Error('crates.io 返回的包版本与请求不符'), { code: 'CONTENT_MISMATCH' });
  const fields = { crate, version, minRustVersion: data.rust_version, yanked: data.yanked, checksum: data.checksum,
    license: data.license, documentationUrl: `https://docs.rs/${crate}/${version}/`, publishedAt: date(data.created_at) };
  return document('crates-io', new URL(path, cratesApi).href, `${crate}@${version}`, JSON.stringify({ ...fields, features: data.features }, null, 2), {
    contentKind: 'metadata', publishedAt: fields.publishedAt, locator: { kind: 'record', id: `${crate}@${version}` },
    metadata: { contentType: 'package-version', contentScope: 'cargo-registry-version', ...fields },
  });
};

export function createPublicRecordSources(config: Config) {
  return [
    readSource(config, { id: 'usgs-comcat', label: 'USGS ComCat 事件与震源解', base_url: `${usgsHost}/fdsnws/event/1/`, platforms: ['usgs'],
      access: { authentication: 'none', billing: 'free', evidence: `${usgsHost}/fdsnws/event/1/` }, limits: { max_response_bytes: 4 * 1024 * 1024 } },
    ['earthquake-event'], readUsgs),
    readSource(config, { id: 'w3c', label: 'W3C 规范状态、版本及原文', base_url: w3cApi,
      access: { authentication: 'none', billing: 'free', evidence: 'https://www.w3.org/api/' }, limits: { min_interval_ms: 100, max_response_bytes: 4 * 1024 * 1024 } },
    ['standard', 'standard-history'], readW3c),
    readSource(config, { id: 'crates-io', label: 'crates.io 精确版本与 docs.rs 方法', base_url: cratesApi, platforms: ['cargo', 'docs-rs'],
      access: { authentication: 'none', billing: 'free', evidence: 'https://crates.io/data-access' }, limits: { min_interval_ms: 1000, max_response_bytes: 4 * 1024 * 1024 } },
    ['package-version', 'documentation'], readRustPackage(config)),
    readSource(config, { id: 'loc-iiif', label: '美国国会图书馆 IIIF 单页图像信息', base_url: locImageApi, platforms: ['loc'],
      access: { authentication: 'none', billing: 'free', evidence: 'https://www.loc.gov/apis/micro-services/image-services/' }, limits: { min_interval_ms: 400 } },
    ['image-metadata'], readLocImage),
  ];
}
