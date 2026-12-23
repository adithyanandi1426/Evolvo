function coordinates(groupId, artifactId, version = "") {
  return [groupId, artifactId, version].filter(Boolean).join(":");
}

function decodeHtml(text) {
  return text
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&raquo;|&#187;/gi, " » ")
    .replace(/&rarr;|&#8594;|&#x2192;/gi, " → ")
    .replace(/&gt;/gi, " → ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&#(\d+);/g, (entity, value) => String.fromCodePoint(Number(value)))
    .replace(/&#x([0-9a-f]+);/gi, (entity, value) => String.fromCodePoint(Number.parseInt(value, 16)));
}

function visibleText(html) {
  return decodeHtml(String(html ?? "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function parseCatalogCoordinate(text) {
  const grouped = text.match(/([A-Za-z0-9_.-]+)\s*»\s*([A-Za-z0-9_.-]+)/);
  if (grouped) return { groupId: grouped[1], artifactId: grouped[2] };
  const colonSeparated = text.match(/([A-Za-z0-9_.-]+)\s*:\s*([A-Za-z0-9_.-]+)/);
  return colonSeparated ? { groupId: colonSeparated[1], artifactId: colonSeparated[2] } : null;
}

export function parseCatalogRelationship(html, expectedCoordinate) {
  const text = visibleText(html);
  const marker = text.search(/\bartifact\s+relocated\b/i);
  if (marker < 0) return null;
  const section = text.slice(marker, marker + 1200);
  const arrowIndex = section.search(/→|->/);
  if (arrowIndex < 0) return null;
  const from = parseCatalogCoordinate(section.slice(0, arrowIndex));
  const to = parseCatalogCoordinate(section.slice(arrowIndex + 2));
  if (!from || !to) return null;
  if (from.groupId !== expectedCoordinate.groupId || from.artifactId !== expectedCoordinate.artifactId) return null;
  if (from.groupId === to.groupId && from.artifactId === to.artifactId) return null;
  return {
    from,
    to,
    relation: "Catalog-reported relocation",
    note: "This relationship is reported by the artifact catalog. It is separate from Maven POM relocation metadata; verify compatibility and migration requirements before upgrading.",
  };
}

export async function fetchCatalogRelationship(coordinate, options = {}) {
  const { fetchImpl = fetch, timeoutMs = 8000 } = options;
  if (!/^[A-Za-z0-9_.-]+$/.test(coordinate.groupId)
    || !/^[A-Za-z0-9_.-]+$/.test(coordinate.artifactId)) {
    return { error: "Artifact coordinates are not valid for a catalog lookup." };
  }
  const source = `https://mvnrepository.com/artifact/${encodeURIComponent(coordinate.groupId)}/${encodeURIComponent(coordinate.artifactId)}`;
  try {
    const response = await fetchImpl(source, {
      headers: { accept: "text/html", "user-agent": "Evolvo dependency metadata lookup" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { source, error: `Maven Repository returned HTTP ${response.status}.` };
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType && !contentType.toLowerCase().includes("text/html")) {
      return { source, error: "Maven Repository returned an unexpected content type." };
    }
    const declaredLength = Number(response.headers.get("content-length"));
    if (declaredLength > 1024 * 1024) {
      await response.body?.cancel();
      return { source, error: "Maven Repository response exceeded the 1 MiB lookup limit." };
    }
    const reader = response.body?.getReader();
    if (!reader) return { source, error: "Maven Repository returned an empty page." };
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) {
        await reader.cancel();
        return { source, error: "Maven Repository response exceeded the 1 MiB lookup limit." };
      }
      chunks.push(value);
    }
    const html = new TextDecoder().decode(Buffer.concat(chunks, size));
    const relationship = parseCatalogRelationship(html, coordinate);
    return {
      source,
      relationship: relationship ? { ...relationship, source } : null,
      retrievedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      source,
      error: error.name === "TimeoutError" || error.name === "AbortError"
        ? "Maven Repository lookup timed out."
        : error.message || "Maven Repository relationship metadata is unavailable.",
    };
  }
}

export function parsePomCoordinates(xml, fallback) {
  const relocation = xml.match(/<relocation\b[^>]*>([\s\S]*?)<\/relocation>/i)?.[1];
  if (!relocation) return null;
  const read = (field, defaultValue) => relocation.match(new RegExp(`<${field}\\b[^>]*>\\s*([^<]+)\\s*<\\/${field}>`, "i"))?.[1]?.trim() || defaultValue;
  return {
    groupId: read("groupId", fallback.groupId),
    artifactId: read("artifactId", fallback.artifactId),
    version: read("version", fallback.version),
    relation: "Maven POM relocation",
  };
}

export async function resolveRelocationChain(start, fetchPom, maxHops = 8) {
  const chain = [];
  const visited = new Set();
  let current = { ...start };
  for (let hop = 0; hop < maxHops; hop += 1) {
    const key = coordinates(current.groupId, current.artifactId, current.version);
    if (visited.has(key)) {
      return { chain, cycleDetected: true, effective: current };
    }
    visited.add(key);
    const xml = await fetchPom(current);
    if (!xml) break;
    const next = parsePomCoordinates(xml, current);
    if (!next) break;
    const targetKey = coordinates(next.groupId, next.artifactId, next.version);
    chain.push({ from: key, to: targetKey, relation: next.relation });
    if (visited.has(targetKey)) {
      return { chain, cycleDetected: true, effective: next };
    }
    current = next;
  }
  return { chain, cycleDetected: false, effective: current };
}
