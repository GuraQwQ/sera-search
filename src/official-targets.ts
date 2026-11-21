const versionPattern = '\\d+\\.\\d+\\.\\d+(?:-[\\w.-]+)?(?:\\+[\\w.-]+)?';
const crateVersionPattern = new RegExp(`^/(?:api/v1/)?crates/([\\w-]+)/(${versionPattern})/?$`);
const rustDocPattern = new RegExp(`^/([\\w-]+)/(${versionPattern})/`);

export function rustDocTarget(url: URL) {
  const path = url.hostname === 'docs.rs' && url.pathname.match(rustDocPattern);
  const anchor = url.hash.slice(1);
  return path && /^(?:method|tymethod)\.[\w.-]+$/.test(anchor) ? { crate: path[1]!, version: path[2]!, anchor } : undefined;
}

export function crateVersionTarget(url: URL) {
  const match = url.hostname === 'crates.io' && url.pathname.match(crateVersionPattern);
  return match ? { crate: match[1]!, version: match[2]! } : undefined;
}

export function usgsEventId(url: URL) {
  if (url.hostname !== 'earthquake.usgs.gov') return undefined;
  const id = url.pathname === '/fdsnws/event/1/query' ? url.searchParams.get('eventid')
    : url.pathname.match(/^\/earthquakes\/eventpage\/([\w-]+)(?:\/[\w-]+)?\/?$/)?.[1]
      ?? url.pathname.match(/^\/earthquakes\/feed\/v1\.0\/detail\/([\w-]+)\.geojson$/)?.[1];
  return id && /^[\w-]{1,80}$/.test(id) ? id : undefined;
}

export function locImageId(url: URL) {
  return url.hostname === 'tile.loc.gov' ? url.pathname.match(/^\/image-services\/iiif\/([\w.:%-]+)\/info\.json$/)?.[1] : undefined;
}

export function w3cTarget(url: URL): { name: string; version?: string; kind: 'history' | 'metadata' | 'text' } | undefined {
  if (url.hostname === 'api.w3.org') {
    const match = url.pathname.match(/^\/specifications\/([\w.-]+)(\/versions(?:\/(\d{8}))?)?\/?$/);
    return match && { name: match[1]!, version: match[3], kind: match[2] && !match[3] ? 'history' : 'metadata' } || undefined;
  }
  if (url.hostname !== 'www.w3.org' && url.hostname !== 'w3.org') return undefined;
  const dated = url.pathname.match(/^\/TR\/\d{4}\/(?:[A-Z]+|WG-NOTE)-([\w.-]+)-(\d{8})\/?$/);
  if (dated) return { name: dated[1]!, version: dated[2], kind: 'text' };
  const short = url.pathname.match(/^\/(TR|standards\/history)\/([\w.-]+)\/?$/);
  return short ? { name: short[2]!, kind: short[1] === 'TR' ? 'text' : 'history' } : undefined;
}
