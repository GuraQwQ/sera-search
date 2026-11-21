import { z } from 'zod';
import { compactMetadata } from '../types.js';
import { createStructuredSource } from '../connectors.js';
import type { ConnectorDefinition, ConnectorOperation, StructuredClient } from '../connectors.js';
import { sourceConfig } from '../source-config.js';
import type { Config, DataCoverage, Document, SearchHit, SearchRequest, Source } from '../types.js';
import { date, document, hit, object, permitted, plain, rows, string } from './shared.js';
import type { Row } from './shared.js';
import { reportCoverage } from './operations.js';

const value = z.string().trim().min(1).max(2000), page = z.number().int().min(1).max(10000).default(1);
function operation(description: string, types: string[], schema: z.ZodType): ConnectorOperation { return { description, content_types: types, input_schema: z.toJSONSchema(schema) }; }
function definition(id: string, base: string, label: string, evidence: string, operations: Record<string, ConnectorOperation>, extra: Partial<ConnectorDefinition> = {}): ConnectorDefinition {
  return { id, type: 'rest', base_url: base, label, auth: { type: 'none' }, access: { authentication: 'none', billing: 'free', evidence }, limits: { min_interval_ms: 250 }, operations, ...extra };
}
function results(request: SearchRequest, id: string, values: SearchHit[], scope: string, extra: Partial<DataCoverage> = {}) {
  reportCoverage(request, scope, { completeness: 'partial', ...extra, truncated: Boolean(extra.truncated) || values.length > request.limit });
  return values.filter(item => permitted(request.domains, new URL(item.url).hostname)).slice(0, request.limit);
}
function record(source: string, url: string, id: string, title: string, data: unknown, metadata: Record<string, unknown> = {}): Document {
  return document(source, url, title, JSON.stringify(data, null, 2), { contentKind: 'metadata', locator: { kind: 'record', id }, metadata: { contentScope: 'structured-public-record', ...metadata } });
}
function pathId(url: string, hosts: string[], pattern: RegExp): string { const p = new URL(url), match = hosts.includes(p.hostname) ? p.pathname.match(pattern) : undefined; if (!match?.[1]) throw new Error('链接不属于此数据来源'); return decodeURIComponent(match[1]); }
function queryUrl(origin: string, path: string, params: Record<string, unknown>): string { const url = new URL(path, origin); for (const [key, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(key, String(v)); return url.href; }

function tradeSummary(entries: ReturnType<typeof rows>) {
  const examples: string[] = [];
  for (const item of entries) {
    const values = [Number.isFinite(item.primaryValue) ? `${item.primaryValue} USD` : '', Number.isFinite(item.netWgt) ? `净重字段 ${item.netWgt} kg` : ''].filter(Boolean);
    if (!values.length) continue;
    const label = [item.period, item.cmdCode, item.flowCode].filter(Boolean).join(' ');
    examples.push([label, values.join(' / ')].filter(Boolean).join(' '));
    if (examples.length === 2) break;
  }
  return [`本页 ${entries.length} 条贸易记录`, examples.length ? `样本 ${examples.join('；')}` : '本页未提供可用金额或净重'].join(' · ');
}

function eurostatSummary(data: Record<string, any>) {
  const dimensions: string[] = Array.isArray(data.id) ? data.id : [];
  const title = dimensions.join(' × ');
  for (const index in data.value ?? {}) {
    const value = data.value[index];
    if (!Number.isFinite(value)) continue;
    let cell = Number(index);
    const labels: string[] = [];
    for (let i = dimensions.length - 1; i >= 0; i--) {
      const key = dimensions[i]!, size = data.size?.[i];
      if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(cell) || cell < 0) break;
      const category = data.dimension?.[key]?.category, categories = category?.index;
      const position = cell % size;
      const code = Array.isArray(categories) ? categories[position] : Object.keys(categories ?? {}).find(code => categories[code] === position);
      if (typeof code !== 'string') break;
      const name = category.label?.[code];
      labels.push(`${key}=${code}${name && name !== code ? ` (${name})` : ''}`);
      cell = Math.floor(cell / size);
    }
    const location = labels.length && labels.length === dimensions.length && cell === 0 ? labels.reverse().join(', ') : `索引 ${index}`;
    const status = Array.isArray(data.status) || typeof data.status === 'object' ? data.status?.[index] : undefined;
    return `观测样本 ${location}：${value}${status ? ` [${status}]` : ''}`;
  }
  return [title, '响应无数值观测'].filter(Boolean).join(' · ');
}

const worldBankSourceId = z.number().int().positive().max(9999);
const worldBankPageSize = 2000;
const worldBankPageNumber = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]);
const worldBankSeries = z.tuple([z.looseObject({ page: worldBankPageNumber, pages: worldBankPageNumber }), z.array(z.looseObject({})).nullable()]);
function worldBankObservationPage(data: unknown) {
  const header = Array.isArray(data) ? data[0] as Row | undefined : undefined;
  const messages = header?.message;
  if (Array.isArray(messages) && messages.length) {
    const issue = messages[0] as Row | undefined;
    const detail = [issue?.id, issue?.key ?? issue?.value].filter(value => typeof value === 'string' || typeof value === 'number').join(' ').slice(0, 200);
    throw Object.assign(new Error(`World Bank 查询失败${detail ? `（${detail}）` : ''}`), { code: 'WORLD_BANK_ERROR' });
  }
  const parsed = worldBankSeries.safeParse(data);
  if (!parsed.success) throw Object.assign(new Error('World Bank 未返回有效的统计分页'), { code: 'CONTENT_INVALID' });
  return parsed.data;
}
interface IndicatorNote { note: string; unit: unknown }
const worldBankDirectory = new Map<string, { entries: { id: string; title: string }[]; notes: Map<string, IndicatorNote>; more: boolean; expires: number }>();

function indicatorRank(query: string, id: string, title: string) {
  const name = title.normalize('NFKC').toLowerCase();
  if (name === query || id.toLowerCase() === query) return 0;
  const term = query === 'gross domestic product' ? 'gdp' : query;
  if (name.startsWith(term + ' (') || name.startsWith(term + ',')) return 1;
  if (name.startsWith(term + ' ')) return 2;
  if (name.includes(term)) return 3;
  if (term.split(/\s+/).every(word => name.includes(word) || id.toLowerCase().includes(word))) return 4;
  return Infinity;
}

const tradeParams = z.strictObject({ period: z.string().regex(/^\d{4}(?:\d{2})?$/), reporter: z.number().int().nonnegative(), partner: z.number().int().nonnegative().default(0), commodity: z.string().regex(/^(?:TOTAL|\d{2,6})$/).default('TOTAL'), flow: z.enum(['M', 'X', 'RM', 'RX']).default('X'), frequency: z.enum(['A', 'M']).default('A') });
export const publicDataDefinitions: ConnectorDefinition[] = [
  definition('fred', 'https://api.stlouisfed.org/', 'FRED 指标、观测值与历史修订', 'https://fred.stlouisfed.org/docs/api/fred/', {
    series: operation('关键词查找指标；日期约束在 observations 动作中表示观测日期', ['economic-series'], z.strictObject({ offset: z.number().int().nonnegative().default(0) })),
    observations: operation('按指标 ID 读取观测值，可选择实时修订日期', ['economic-timeseries'], z.strictObject({ series: value.optional(), offset: z.number().int().nonnegative().default(0), vintage: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() })),
  }, { auth: { type: 'api-key', query: 'api_key' }, access: { authentication: 'api-key', billing: 'free', quota: '免费Key；按当前服务限速和Retry-After响应重试', evidence: 'https://fred.stlouisfed.org/docs/api/api_key.html' }, limits: { min_interval_ms: 500 } }),
  definition('world-bank', 'https://api.worldbank.org/v2/', 'World Bank 国家与发展指标', 'https://datahelpdesk.worldbank.org/knowledgebase/articles/889392-about-the-indicators-api-documentation', {
    indicators: operation('按代码精确查找，或检索指定数据源的指标名称和代码；默认世界发展指标（2），按返回游标续查', ['statistical-indicator'],
      z.strictObject({ sourceId: worldBankSourceId.optional(), page, resultOffset: z.number().int().min(0).max(worldBankPageSize).default(0) })),
    observations: operation('按指标代码、国家和年份查询统计序列，保留原单位与缺失值', ['statistical-timeseries'], z.strictObject({ indicator: value.optional(), country: z.string().regex(/^[A-Za-z\d;-]+$/).default('all'), page })),
  }),
  definition('un-comtrade', 'https://comtradeapi.un.org/', 'UN Comtrade 免费贸易统计', 'https://uncomtrade.org/docs/subscriptions/', {
    preview: { ...operation('匿名预览单时期、报告国、伙伴和商品贸易记录；最多500条', ['trade-statistics'], tradeParams), access: { authentication: 'none', billing: 'free-quota', quota: '匿名最多500记录/次、单period/product，1次/秒', evidence: 'https://uncomtrade.org/docs/subscriptions/' } },
    data: { ...operation('免费注册 Key 查询单时期贸易统计；不调用 Premium 批量或异步端点', ['trade-statistics'], tradeParams), access: { authentication: 'api-key', billing: 'free-quota', quota: '免费注册档500次/日、最多100K记录/次；本动作按SERA结果预算截断', evidence: 'https://uncomtrade.org/docs/subscriptions/' } },
  }, { auth: { type: 'api-key', query: 'subscription-key' }, access: { authentication: 'optional', billing: 'free-quota', quota: '匿名预览优先；注册免费Key档单独动作且限500次/日', evidence: 'https://uncomtrade.org/docs/subscriptions/' }, limits: { min_interval_ms: 1000 } }),
  definition('eurostat', 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/', 'Eurostat 多维统计数据', 'https://ec.europa.eu/eurostat/web/user-guides/data-browser/api-data-access/api-introduction', {
    dataset: operation('按数据集代码与维度代码读取 JSON-stat 数据；query 可作为 dataset', ['statistical-dataset'], z.strictObject({ dataset: z.string().regex(/^[A-Za-z][A-Za-z\d_]+$/).optional(), dimensions: z.record(z.string().regex(/^[A-Za-z][A-Za-z\d_]*$/), value).default({}), language: z.enum(['en', 'fr', 'de']).default('en') })),
  }, { limitations: ['此动作使用Eurostat统计REST的JSON-stat返回；每个数据集的维度与单位不同，保留缺失值和状态码'] }),
  definition('courtlistener', 'https://www.courtlistener.com/', 'CourtListener 免费法律检索与判决', 'https://www.courtlistener.com/help/api/rest/', {
    opinions: operation('免费认证档按关键词检索判例；支持法院筛选和原生游标', ['legal-opinion'], z.strictObject({ cursor: value.optional(), court: value.optional(), semantic: z.boolean().default(false) })),
  }, { auth: { type: 'api-key', header: 'Authorization' }, access: { authentication: 'api-key', billing: 'free-quota', quota: '免费默认5次/分钟、50次/小时、125次/日；商业扩容不在此动作中', evidence: 'https://www.courtlistener.com/help/api/rest/' }, limits: { min_interval_ms: 12000 } }),
  definition('federal-register', 'https://www.federalregister.gov/', 'Federal Register 规则与公告原始记录', 'https://www.federalregister.gov/developers/documentation/api/v1', {
    documents: operation('按关键词、机构和公开日期发现规则、拟议规则与公告', ['legal-document'], z.strictObject({ agency: value.optional(), cursor: value.optional(), page })),
  }, { limitations: ['API展示不是正式法律版；保留govinfo正式PDF与原文XML链接，法定文本核验继续到正式版本'] }),
  definition('osm-overpass', 'https://overpass-api.de/', 'OpenStreetMap 范围与标签查询', 'https://dev.overpass-api.de/overpass-doc/en/preface/commons.html', {
    objects: operation('按bbox与OSM标签发现设施对象，query不作自由文本检索；复用SERA统一HTTP和限速', ['geographic-object'], z.strictObject({ bbox: z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180), z.number().min(-90).max(90), z.number().min(-180).max(180)]), tags: z.record(z.string().min(1).max(100), z.string().max(500)).refine(v => Object.keys(v).length > 0 && Object.keys(v).length <= 8, '需要1至8个OSM标签'), type: z.enum(['node', 'way', 'relation', 'nwr']).default('nwr') })),
  }, { limits: { min_interval_ms: 1000 }, access: { authentication: 'none', billing: 'free', quota: '公共实例动态资源槽；约10000次/日及1GB/日是使用建议，非固定硬日额度', evidence: 'https://dev.overpass-api.de/overpass-doc/en/preface/commons.html' }, limitations: ['与gods-eye-view共用OSM上游数据；两个接口不是独立证据。bbox顺序为南、西、北、东'] }),
  definition('met', 'https://collectionapi.metmuseum.org/public/collection/', 'The Met 馆藏、年代与开放图像', 'https://metmuseum.github.io/', {
    artworks: operation('馆藏关键词搜索，读取对象详情并保留开放图像许可', ['artwork'], z.strictObject({ offset: z.number().int().min(0).max(9999).default(0), department: z.number().int().positive().optional(), hasImages: z.boolean().optional() })),
  }, { limits: { min_interval_ms: 25 }, limitations: ['搜索窗口前10000条；全部枚举使用objects或开放数据集。图片仅在对象声明为public domain时作为开放图像'] }),
  definition('artic', 'https://api.artic.edu/api/v1/', '芝加哥艺术博物馆作品与IIIF图像', 'https://api.artic.edu/docs/', {
    artworks: operation('关键词查找馆藏作品、年代和作者，按page续查', ['artwork'], z.strictObject({ page })),
  }, { limits: { min_interval_ms: 1000 }, limitations: ['匿名60次/分钟，批量采集建议1次/秒；搜索窗口10000条，完整数据使用官方dump。图像许可随作品核验'] }),
];

export function createPublicDataSources(config: Config): Source[] {
  return publicDataDefinitions.map(def => {
    const id = def.id, settings = sourceConfig(config, id);
    if (id === 'fred') {
      const seriesRecord = async (key: string, client: StructuredClient, signal: AbortSignal) => { const raw = await client('fred/series', signal, { series_id: key, file_type: 'json' }); const item = rows(raw.seriess, 'FRED')[0]; if (!item) throw new Error('FRED 指标不存在'); return item; };
      return createStructuredSource(config, def, { search: {
        series: async (request, p, client) => { const v = await client('fred/series/search', request.signal, { search_text: request.query, file_type: 'json', limit: request.limit, offset: p.offset }), entries = rows(v.seriess, 'FRED'), more = Number(v.count) > p.offset + entries.length; return results(request, id, entries.flatMap(item => hit(id, { title: string(item.title), url: `https://fred.stlouisfed.org/series/${item.id}`, snippet: `${item.units ?? ''} · ${item.frequency ?? ''} · ${item.seasonal_adjustment ?? ''}`, locator: { kind: 'record', id: string(item.id) }, metadata: { record: item } })), 'economic-series-directory', { truncated: more, nextCursor: more ? String(p.offset + entries.length) : undefined, limitations: ['此动作检索指标目录；观测时间过滤使用observations'] }); },
        observations: async (request, p, client) => { const key = p.series ?? request.query, meta = await seriesRecord(key, client, request.signal), query = { series_id: key, file_type: 'json', observation_start: request.since, observation_end: request.until, realtime_start: p.vintage, realtime_end: p.vintage, limit: request.limit, offset: p.offset }; const v = await client('fred/series/observations', request.signal, query), url = queryUrl('https://fred.stlouisfed.org/', `series/${encodeURIComponent(key)}`, { cosd: request.since, coed: request.until, vintage: p.vintage, offset: p.offset, limit: request.limit }); return results(request, id, hit(id, { title: string(meta.title), url, snippet: `${meta.units ?? ''} · ${meta.frequency ?? ''}`, locator: { kind: 'record', id: key }, metadata: { record: { series: meta, observations: v.observations }, units: meta.units, vintage: p.vintage } }), 'economic-observation-page', { truncated: Number(v.count) > p.offset + (v.observations?.length ?? 0), nextCursor: Number(v.count) > p.offset + (v.observations?.length ?? 0) ? String(p.offset + v.observations.length) : undefined }); },
      }, read: async (url, signal, _options, client) => { const parsed = new URL(url), key = pathId(url, ['fred.stlouisfed.org'], /^\/series\/([\w.-]+)\/?$/), meta = await seriesRecord(key, client, signal), vintage = parsed.searchParams.get('vintage') ?? undefined; const offset = z.coerce.number().int().nonnegative().max(100000).parse(parsed.searchParams.get('offset') ?? 0), limit = z.coerce.number().int().min(1).max(100).parse(parsed.searchParams.get('limit') ?? 100); const observations = await client('fred/series/observations', signal, { series_id: key, file_type: 'json', limit, offset, observation_start: parsed.searchParams.get('cosd') ?? undefined, observation_end: parsed.searchParams.get('coed') ?? undefined, realtime_start: vintage, realtime_end: vintage }); return record(id, url, key, string(meta.title), { series: meta, observations }, { units: meta.units, frequency: meta.frequency, seasonalAdjustment: meta.seasonal_adjustment, truncated: Number(observations.count) > offset + observations.observations.length, vintage }); } });
    }
    if (id === 'world-bank') {
      const exactIndicator = async (code: string, sourceId: number | undefined, signal: AbortSignal, client: StructuredClient) => {
        const response = await client(`indicator/${encodeURIComponent(code)}`, signal, { format: 'json', source: sourceId });
        if (response?.[0]?.message?.some((message: { id?: string }) => message.id === '120')) return [];
        if (!Array.isArray(response) || response.length < 2) throw new Error('World Bank 未返回指标详情');
        return rows(response[1] ?? [], 'World Bank 指标').filter(item => string(item.id).toUpperCase() === code.toUpperCase());
      };
      return createStructuredSource(config, def, { search: {
        indicators: async (request, p, client) => {
          const query = request.query.normalize('NFKC').trim();
          const indicatorHit = (code: string, title: string, sourceId: number | undefined, details?: Record<string, unknown>, note?: IndicatorNote) => hit(id, {
            title, url: queryUrl('https://data.worldbank.org/', `indicator/${encodeURIComponent(code)}`, { source: sourceId }),
            snippet: note?.note ?? string(details?.sourceNote), locator: { kind: 'record', id: code },
            metadata: { record: details, [compactMetadata]: { indicator: code, sourceId, unit: note?.unit ?? details?.unit } },
          });
          if (/^[a-z\d_-]+(?:\.[a-z\d_-]+)+$/i.test(query)) {
            const entries = await exactIndicator(query, p.sourceId, request.signal, client);
            return results(request, id, entries.flatMap(item => {
              const sourceId = Number((item.source as { id?: string } | undefined)?.id) || p.sourceId;
              return indicatorHit(string(item.id), string(item.name), sourceId, item);
            }), 'indicator-code-lookup', { completeness: 'complete' });
          }
          const sourceId = p.sourceId ?? 2;
          const cacheKey = config.connectors?.some(item => item.id === id) || settings.apiKey ? undefined
            : JSON.stringify([config.home, settings.baseUrl ?? def.base_url, sourceId, p.page]);
          let directory = cacheKey === undefined ? undefined : worldBankDirectory.get(cacheKey);
          if (!directory || directory.expires <= Date.now()) {
            const response = await client(`sources/${sourceId}/series/data`, request.signal, { format: 'json', page: p.page, per_page: worldBankPageSize });
            const sources = rows(response.source, 'World Bank 数据源');
            const series = sources.flatMap(source => rows(source.concept, 'World Bank 维度')).find(concept => string(concept.id).toLowerCase() === 'series');
            if (!series) throw new Error('World Bank 未返回指标目录');
            const entries = rows(series.variable ?? [], 'World Bank 指标目录').flatMap(item => {
              const code = string(item.id), title = string(item.value);
              return code && title ? [{ id: code, title }] : [];
            });
            directory = { entries, notes: new Map(), more: p.page < Number(response.pages), expires: Date.now() + 300_000 };
            if (cacheKey !== undefined) {
              worldBankDirectory.delete(cacheKey);
              if (worldBankDirectory.size >= 8) worldBankDirectory.delete(worldBankDirectory.keys().next().value!);
              worldBankDirectory.set(cacheKey, directory);
            }
          }
          const matches = directory.entries.map(item => ({ ...item, rank: indicatorRank(query.toLowerCase(), item.id, item.title) }))
            .filter(item => Number.isFinite(item.rank)).sort((a, b) => a.rank - b.rank || a.title.length - b.title.length || a.id.localeCompare(b.id));
          const end = p.resultOffset + request.limit;
          const next = end < matches.length ? { sourceId, page: p.page, resultOffset: end } : directory.more ? { sourceId, page: p.page + 1, resultOffset: 0 } : undefined;
          const selected = matches.slice(p.resultOffset, end);
          const first = selected[0];
          let noteUnavailable = false;
          if (first && !directory.notes.has(first.id)) {
            try {
              const signal = AbortSignal.any([request.signal, AbortSignal.timeout(2500)]);
              const item = (await exactIndicator(first.id, sourceId, signal, client))[0];
              const definition = string(item?.sourceNote).replace(/\s+/g, ' ').trim();
              const characters = Array.from(definition);
              const note = characters.length > 120 ? characters.slice(0, 119).join('') + '…' : definition;
              if (directory.notes.size >= 24) directory.notes.delete(directory.notes.keys().next().value!);
              directory.notes.set(first.id, { note, unit: item?.unit });
            } catch { noteUnavailable = true; }
          }
          return results(request, id, selected.flatMap(item => indicatorHit(item.id, item.title, sourceId, undefined, directory.notes.get(item.id))), 'indicator-directory-page', {
            completeness: !next && p.page === 1 && !p.resultOffset ? 'complete' : 'partial', truncated: Boolean(next),
            nextCursor: next ? JSON.stringify(next) : undefined,
            limitations: [`仅在数据源 ${sourceId} 的指标名称和代码中匹配；已扫描目录第 ${p.page} 页（${directory.entries.length} 条）`, ...(noteUnavailable ? ['首条指标口径暂未取得，可按指标代码读取'] : [])],
          });
        },
        observations: async (request, p, client) => {
          const indicator = p.indicator ?? request.query;
          const span = request.since || request.until ? `${request.since?.slice(0, 4) ?? '1960'}:${request.until?.slice(0, 4) ?? new Date().getUTCFullYear()}` : undefined;
          const query = { format: 'json', date: span, page: p.page, per_page: request.limit };
          const path = `country/${encodeURIComponent(p.country)}/indicator/${encodeURIComponent(indicator)}`;
          const data = worldBankObservationPage(await client(path, request.signal, query));
          const length = data[1]?.length ?? 0, more = p.page < Number(data[0].pages);
          const url = queryUrl('https://api.worldbank.org/v2/', path, query);
          return results(request, id, length ? hit(id, { title: `${indicator} · ${p.country}`, url,
            snippet: `${length} 条观测；单位与缺失值见记录`, locator: { kind: 'record', id: url },
            metadata: { record: data, indicator, country: p.country, timePrecision: 'year' } }) : [], 'country-indicator-page',
          { truncated: more, nextCursor: more ? String(p.page + 1) : undefined, limitations: ['日期条件按年映射，年内精度不可由该序列保证'] });
        },
      }, read: async (url, signal, _options, client) => { const parsed = new URL(url); if (parsed.hostname === 'data.worldbank.org') {
        const key = pathId(url, ['data.worldbank.org'], /^\/indicator\/([\w.-]+)\/?$/), source = parsed.searchParams.get('source');
        const item = (await exactIndicator(key, source ? worldBankSourceId.parse(Number(source)) : undefined, signal, client))[0];
        if (!item) throw new Error('指标不存在');
        return record(id, url, key, string(item.name), item, { units: item.unit });
      }
        if (parsed.hostname !== 'api.worldbank.org' || !/^\/v2\/countr(?:y|ies)\/[^/]+\/indicators?\/[^/]+\/?$/.test(parsed.pathname)) throw new Error('需要 World Bank 指标或序列链接');
        const query = { ...Object.fromEntries(parsed.searchParams), format: 'json' };
        const data = worldBankObservationPage(await client(parsed.pathname.slice(4), signal, query));
        return record(id, url, url, 'World Bank 统计序列', data, { contentType: 'statistical-timeseries', contentScope: 'indicator-observation-page' });
      } });
    }
    if (id === 'un-comtrade') {
      const search = async (request: SearchRequest, p: Record<string, any>, client: StructuredClient) => {
        const full = request.operation === 'data';
        if (full && !settings.apiKey) throw Object.assign(new Error('免费注册数据动作需要UN Comtrade API Key'), { code: 'NOT_LOGGED_IN' });
        const path = `${full ? 'data/v1/get' : 'public/v1/preview'}/C/${p.frequency}/HS`;
        const query = { period: p.period, reporterCode: p.reporter, partnerCode: p.partner, partner2Code: 0, cmdCode: p.commodity, flowCode: p.flow, customsCode: 'C00', motCode: 0, maxRecords: request.limit, includeDesc: true };
        const v = await client(path, request.signal, query);
        if (v.error) throw new Error(`UN Comtrade 查询失败：${JSON.stringify(v.error)}`);
        const entries = rows(v.data ?? [], 'UN Comtrade'), url = queryUrl(def.base_url, path, query);
        return results(request, id, hit(id, { title: `${p.period} ${p.reporter}→${p.partner} ${p.commodity} ${p.flow}`, url,
          snippet: tradeSummary(entries), locator: { kind: 'record', id: url },
          metadata: { record: entries, units: { primaryValue: 'USD', netWgt: 'kg', qty: 'qtyUnitAbbr字段' }, query, count: v.count },
        }), 'trade-statistics-query', { truncated: entries.length >= request.limit, limitations: ['返回截断时请缩小商品、国家或时期，不把首批记录当完整贸易总额'] });
      };
      return createStructuredSource(config, def, { search: { preview: search, data: search }, read: async (url, signal, _options, client) => {
        const parsed = new URL(url);
        if (parsed.hostname !== 'comtradeapi.un.org' || !/^\/(public\/v1\/preview|data\/v1\/get)\/C\/[AM]\/HS$/.test(parsed.pathname)) throw new Error('需要免费Comtrade预览或数据查询链接');
        if (parsed.pathname.startsWith('/data/') && !settings.apiKey) throw Object.assign(new Error('数据读取需要免费注册Key'), { code: 'NOT_LOGGED_IN' });
        const v = await client(parsed.pathname.slice(1), signal, Object.fromEntries([...parsed.searchParams].filter(([key]) => key !== 'subscription-key')));
        if (v.error) throw new Error(`UN Comtrade 读取失败：${JSON.stringify(v.error)}`);
        return record(id, url, url, 'UN Comtrade 贸易记录', v, { contentScope: 'trade-query-page', summary: tradeSummary(rows(v.data ?? [], 'UN Comtrade')), units: { primaryValue: 'USD', netWgt: 'kg' } });
      } });
    }
    if (id === 'eurostat') return createStructuredSource(config, def, { search: { dataset: async (request, p, client) => {
      const dataset = p.dataset ?? request.query;
      if (!/^[a-z][a-z\d_]+$/i.test(dataset)) throw new Error('Eurostat需要数据集代码，如nama_10_gdp');
      const query = { ...p.dimensions, lang: p.language, sinceTimePeriod: request.since?.slice(0, 4), untilTimePeriod: request.until?.slice(0, 4) };
      const path = `data/${dataset}`, v = await client(path, request.signal, query), url = queryUrl(def.base_url, path, query);
      if (v.error) throw new Error('Eurostat维度或数据集查询失败');
      return results(request, id, hit(id, { title: string(v.label) || dataset, url, snippet: eurostatSummary(v), locator: { kind: 'record', id: url },
        metadata: { record: v, updatedAt: v.updated, dimensionOrder: v.id, size: v.size },
      }), 'json-stat-dataset', { limitations: ['时间参数按年限制；月度/季度序列需要按返回time维度核验', '维度索引顺序与value/status一起保留，不猜测缺失值为零'] });
    } }, read: async (url, signal, _options, client) => {
      const parsed = new URL(url), dataset = pathId(url, ['ec.europa.eu'], /^\/eurostat\/api\/dissemination\/statistics\/1\.0\/data\/([\w]+)$/);
      const v = await client(`data/${dataset}`, signal, Object.fromEntries(parsed.searchParams));
      if (v.error) throw new Error('Eurostat维度或数据集读取失败');
      return record(id, url, url, string(v.label) || dataset, v, { contentScope: 'json-stat-dataset', summary: eurostatSummary(v), updatedAt: v.updated });
    } });
    if (id === 'courtlistener') {
      const headers = { Authorization: `Token ${settings.apiKey ?? ''}` };
      return createStructuredSource(config, def, { search: { opinions: async (request, p, client) => {
        const cursorState = p.cursor?.startsWith('sera:') ? z.tuple([z.string().nullable().optional(), z.number().int().nonnegative().max(100)]).parse(JSON.parse(Buffer.from(p.cursor.slice(5), 'base64url').toString('utf8'))) : [p.cursor, 0];
        const upstreamCursor = cursorState[0] ?? undefined, offset = Number(cursorState[1]);
        const v = await client('api/rest/v4/search/', request.signal, { q: `${request.query}${p.court ? ` court:${p.court}` : ''}`, type: 'o', cursor: upstreamCursor, semantic: p.semantic || undefined, order_by: 'score desc', filed_after: request.since, filed_before: request.until }, undefined, 'json', headers), entries = rows(v.results, 'CourtListener');
        const nextUpstream = v.next ? new URL(v.next).searchParams.get('cursor') ?? undefined : undefined;
        const nextOffset = offset + request.limit, cursor = nextOffset < entries.length ? 'sera:' + Buffer.from(JSON.stringify([upstreamCursor ?? null, nextOffset])).toString('base64url') : nextUpstream;
        return results(request, id, entries.slice(offset, nextOffset).flatMap(item => { const key = String(item.cluster_id ?? item.id); return hit(id, { title: string(item.caseName), url: new URL(string(item.absolute_url), 'https://www.courtlistener.com').href, snippet: plain(item.snippet) || string(item.court), locator: { kind: 'record', id: key }, publishedAt: date(item.dateFiled), metadata: { record: item, court: item.court_id, docketNumber: item.docketNumber, citations: item.citation } }); }), 'legal-search-page', { truncated: Boolean(cursor), nextCursor: cursor });
      } }, read: async (url, signal, _options, client) => {
        const parsed = new URL(url), opinion = ['www.courtlistener.com', 'courtlistener.com'].includes(parsed.hostname) ? parsed.pathname.match(/^\/api\/rest\/v4\/opinions\/(\d+)\/?$/) : undefined;
        if (opinion) { const key = opinion[1]!, v = await client(`api/rest/v4/opinions/${key}/`, signal, {}, undefined, 'json', headers); return record(id, url, `opinion:${key}`, `CourtListener opinion ${key}`, v, { contentScope: 'opinion-record-with-text', cluster: v.cluster }); }
        const key = pathId(url, ['www.courtlistener.com', 'courtlistener.com'], /^\/opinion\/(\d+)(?:\/[^/]*)?\/?$/), cluster = await client(`api/rest/v4/clusters/${key}/`, signal, {}, undefined, 'json', headers);
        return record(id, url, key, string(cluster.case_name), cluster, { contentScope: 'opinion-cluster-metadata', citation: cluster.citations, opinionUrls: cluster.sub_opinions, fullTextRetrieved: false });
      } });
    }
    if (id === 'federal-register') return createStructuredSource(config, def, { search: { documents: async (request, p, client) => { const v = await client('api/v1/documents.json', request.signal, { 'conditions[term]': request.query, 'conditions[agencies][]': p.agency, 'conditions[publication_date][gte]': request.since, 'conditions[publication_date][lte]': request.until, per_page: request.limit, page: p.cursor ? undefined : p.page, search_after_cursor: p.cursor }), entries = rows(v.results, 'Federal Register'), cursor = v.next_page_url ? new URL(v.next_page_url).searchParams.get('search_after_cursor') ?? undefined : undefined; return results(request, id, entries.flatMap(item => hit(id, { title: string(item.title), url: string(item.html_url), snippet: string(item.abstract) || plain(item.excerpts), publishedAt: date(item.publication_date), locator: { kind: 'record', id: string(item.document_number) }, metadata: { record: item, officialPdf: item.pdf_url } })), 'federal-document-page', { truncated: Boolean(v.next_page_url), nextCursor: cursor ?? (v.next_page_url ? String(p.page + 1) : undefined) }); } }, read: async (url, signal, _options, client) => { const key = pathId(url, ['www.federalregister.gov', 'federalregister.gov'], /^\/documents\/\d{4}\/\d{2}\/\d{2}\/([a-z\d-]+)(?:\/[^/]*)?\/?$/i), v = await client(`api/v1/documents/${key}.json`, signal); return record(id, url, key, string(v.title), v, { contentScope: 'federal-register-document-record', officialPdf: v.pdf_url, fullTextXml: v.full_text_xml_url, rawText: v.raw_text_url, publicationDate: v.publication_date, effectiveDate: v.effective_on }); } });
    if (id === 'osm-overpass') {
      const query = async (client: StructuredClient, signal: AbortSignal, q: string) => client('api/interpreter', signal, {}, `data=${encodeURIComponent(q)}`, 'json', { 'Content-Type': 'application/x-www-form-urlencoded' });
      return createStructuredSource(config, def, { search: { objects: async (request, p, client) => { if (p.bbox[0] > p.bbox[2] || p.bbox[1] > p.bbox[3]) throw new Error('bbox需要南≤北、西≤东'); const entriesOfTags = Object.entries(p.tags as Record<string, string>); if (!entriesOfTags.length || entriesOfTags.length > 8) throw new Error('需要1至8个OSM标签'); const tags = entriesOfTags.map(([key, v]) => `[${JSON.stringify(key)}=${JSON.stringify(v)}]`).join(''), v = await query(client, request.signal, `[out:json][timeout:20];${p.type}${tags}(${p.bbox.join(',')});out meta center ${request.limit};`), entries = rows(v.elements, 'Overpass'); return results(request, id, entries.flatMap(item => hit(id, { title: string((item.tags as any)?.name) || `${item.type}/${item.id}`, url: `https://www.openstreetmap.org/${item.type}/${item.id}`, snippet: JSON.stringify(item.tags ?? {}), locator: { kind: 'record', id: `${item.type}/${item.id}` }, metadata: { record: item, attribution: '© OpenStreetMap contributors', license: 'ODbL', osmBaseTimestamp: v.osm3s?.timestamp_osm_base } })), 'osm-bounded-query', { truncated: entries.length >= request.limit, limitations: ['首批对象不是范围内完整清单，OSM覆盖与实际设施现状分别核验'] }); } }, read: async (url, signal, _options, client) => { const parsed = new URL(url), match = ['www.openstreetmap.org', 'openstreetmap.org'].includes(parsed.hostname) ? parsed.pathname.match(/^\/(node|way|relation)\/(\d+)\/?$/) : undefined; if (!match) throw new Error('需要OSM node/way/relation记录链接'); const key = `${match[1]}/${match[2]}`, v = await query(client, signal, `[out:json][timeout:20];${match[1]}(${match[2]});out meta center;`); if (!v.elements?.length) throw new Error('OSM对象不存在或未返回'); return record(id, url, key, key, v.elements[0], { attribution: '© OpenStreetMap contributors', license: 'ODbL', osmBaseTimestamp: v.osm3s?.timestamp_osm_base }); } });
    }
    if (id === 'met') return createStructuredSource(config, def, { search: { artworks: async (request, p, client) => {
      if (p.offset + request.limit > 10000) throw new Error('Met搜索窗口最多10000条，请缩小条件或改用开放数据集');
      const v = await client('v1.1/search', request.signal, { q: request.query, offset: p.offset, limit: request.limit, departmentId: p.department,
        hasImages: p.hasImages, dateBegin: request.since?.slice(0, 4), dateEnd: request.until?.slice(0, 4) });
      const ids: number[] = Array.isArray(v.objectIDs) ? v.objectIDs.slice(0, request.limit) : [], entries = [];
      // 详情按原排序交付，连接器仍在请求边界执行限速。
      for (let index = 0; index < ids.length; index += 3) {
        request.signal.throwIfAborted();
        entries.push(...await Promise.all(ids.slice(index, index + 3).map(key => client(`v1/objects/${key}`, request.signal))));
      }
      const next = p.offset + ids.length, more = Number(v.total) > next;
      return results(request, id, entries.flatMap(item => hit(id, { title: string(item.title), url: string(item.objectURL) || `https://www.metmuseum.org/art/collection/search/${item.objectID}`,
        snippet: [item.artistDisplayName, item.objectDate, item.medium].filter(Boolean).join(' · '), locator: { kind: 'record', id: String(item.objectID) },
        metadata: { isPublicDomain: item.isPublicDomain, imageUrl: item.isPublicDomain ? item.primaryImage : undefined, attribution: 'The Metropolitan Museum of Art' } })),
      'met-collection-search', { truncated: more, nextCursor: more && ids.length && next < 10000 ? String(next) : undefined });
    } }, read: async (url, signal, _options, client) => {
      const key = pathId(url, ['www.metmuseum.org', 'metmuseum.org'], /^\/art\/collection\/search\/(\d+)\/?$/), v = await client(`v1/objects/${key}`, signal);
      return record(id, url, key, string(v.title), v, { contentScope: 'museum-object', isPublicDomain: v.isPublicDomain, imageUrl: v.isPublicDomain ? v.primaryImage : undefined, attribution: 'The Metropolitan Museum of Art' });
    } });
    if (id === 'artic') return createStructuredSource(config, def, { search: { artworks: async (request, p, client) => { const v = await client('artworks/search', request.signal, { q: request.query, page: p.page, limit: request.limit, fields: 'id,title,date_display,artist_display,image_id,is_public_domain,thumbnail' }), entries = rows(v.data, 'AIC'), more = p.page < Number(v.pagination?.total_pages); return results(request, id, entries.flatMap(item => hit(id, { title: string(item.title), url: `https://www.artic.edu/artworks/${item.id}`, snippet: [item.artist_display, item.date_display].filter(Boolean).join(' · '), locator: { kind: 'record', id: String(item.id) }, metadata: { record: item, imageId: item.image_id, iiifBase: v.config?.iiif_url, isPublicDomain: item.is_public_domain, attribution: 'Art Institute of Chicago' } })), 'artic-collection-search', { truncated: more, nextCursor: more ? String(p.page + 1) : undefined }); } }, read: async (url, signal, _options, client) => {
      const address = new URL(url);
      const key = address.hostname === 'api.artic.edu'
        ? pathId(url, ['api.artic.edu'], /^\/api\/v1\/artworks\/(\d+)\/?$/)
        : pathId(url, ['www.artic.edu', 'artic.edu'], /^\/artworks\/(\d+)(?:\/[^/]*)?\/?$/);
      const fields = address.searchParams.get('fields');
      const v = await client(`artworks/${key}`, signal, { fields: fields ? [...new Set([...fields.split(','), 'id', 'title', 'image_id', 'is_public_domain'])].join(',') : undefined });
      const item = object(v.data, 'AIC 馆藏作品');
      if (String(item.id) !== key) throw Object.assign(new Error('AIC 返回的作品 ID 与请求不符'), { code: 'CONTENT_MISMATCH' });
      return record(id, url, key, string(item.title), item, { contentType: 'artwork', contentScope: 'museum-object', iiifBase: v.config?.iiif_url,
        imageId: item.image_id, isPublicDomain: item.is_public_domain, attribution: 'Art Institute of Chicago' });
    } });
    throw new Error(`公共数据连接器尚未映射：${id}`);
  });
}
