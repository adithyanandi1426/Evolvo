import { classifyMaintenance } from "./maintenance.mjs";
import { classifyVersion, compareMavenVersions, latestReleaseInYear, parsePublicationDate } from "./maven-versions.mjs";
import { fetchCatalogRelationship, resolveRelocationChain } from "./relocations.mjs";

const CENTRAL_SEARCH = "https://search.maven.org/solrsearch/select";
const CENTRAL_REPOSITORY = "https://repo.maven.apache.org/maven2";
const GITHUB_API = "https://api.github.com/repos/";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value, ttlMs = CACHE_TTL_MS) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (cache.size > 2000) {
    for (const [cacheKey, entry] of cache) if (entry.expiresAt <= Date.now()) cache.delete(cacheKey);
  }
  return value;
}

function cacheHas(key) {
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return false;
  }
  return true;
}

async function fetchText(url, timeoutMs = 12_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) return null;
  return response.text();
}

function validCoordinate({ groupId, artifactId }) {
  return /^[A-Za-z0-9_.-]+$/.test(groupId) && /^[A-Za-z0-9_.-]+$/.test(artifactId);
}

function metadataVersions(coordinate, xml) {
  const versionBlock = xml?.match(/<versions\b[^>]*>([\s\S]*?)<\/versions>/i)?.[1];
  if (!versionBlock) return null;
  const versions = [...versionBlock.matchAll(/<version\b[^>]*>\s*([^<]+)\s*<\/version>/gi)]
    .map(([, version]) => version.trim())
    .filter(Boolean);
  if (!versions.length) return null;
  const groupPath = coordinate.groupId.split(".").map(encodeURIComponent).join("/");
  const artifact = encodeURIComponent(coordinate.artifactId);
  return {
    versions: versions.map((version) => ({
      version,
      publishedAt: null,
      stability: classifyVersion(version),
      source: `https://repo.maven.apache.org/maven2/${groupPath}/${artifact}/`,
    })),
    retrievedAt: new Date().toISOString(),
    totalVersions: versions.length,
    truncated: false,
    metadataFallback: true,
    sourceUrl: `https://repo.maven.apache.org/maven2/${groupPath}/${artifact}/maven-metadata.xml`,
  };
}

async function fetchCentralVersions(coordinates) {
  const unique = [...new Map(coordinates.map((item) => [`${item.groupId}:${item.artifactId}`, item])).values()]
    .filter(validCoordinate);
  const uncached = unique.filter(({ groupId, artifactId }) => !cacheGet(`central:${groupId}:${artifactId}`));
  for (let index = 0; index < uncached.length; index += 8) {
    const batch = uncached.slice(index, index + 8);
    await Promise.all(batch.map(async ({ groupId, artifactId }) => {
      const key = `central:${groupId}:${artifactId}`;
      const url = new URL(CENTRAL_SEARCH);
      url.searchParams.set("q", `g:${groupId} AND a:${artifactId}`);
      url.searchParams.set("core", "gav");
      url.searchParams.set("rows", "2000");
      url.searchParams.set("wt", "json");
      url.searchParams.set("sort", "timestamp desc");
      try {
        const text = await fetchText(url, 20_000);
        if (!text) {
          const fallbackXml = await fetchText(
            `https://repo.maven.apache.org/maven2/${groupId.replaceAll(".", "/")}/${encodeURIComponent(artifactId)}/maven-metadata.xml`,
          );
          const fallback = metadataVersions({ groupId, artifactId }, fallbackXml);
          cacheSet(key, fallback ?? { error: "Maven Central release metadata is unavailable." });
          return;
        }
        const payload = JSON.parse(text);
        if (payload.responseHeader?.status !== 0) throw new Error("Maven Central returned an unsuccessful search response.");
        const docs = (payload.response?.docs ?? []).filter((doc) =>
          doc.g === groupId && doc.a === artifactId && typeof doc.v === "string",
        );
        cacheSet(key, {
          versions: docs.map((doc) => ({
            version: doc.v,
            publishedAt: parsePublicationDate(doc.timestamp),
            stability: classifyVersion(doc.v),
            source: `https://search.maven.org/artifact/${encodeURIComponent(groupId)}/${encodeURIComponent(artifactId)}/${encodeURIComponent(doc.v)}/jar`,
          })),
          retrievedAt: new Date().toISOString(),
          totalVersions: payload.response?.numFound ?? docs.length,
          truncated: (payload.response?.numFound ?? docs.length) > docs.length,
        });
      } catch (error) {
        const fallbackXml = await fetchText(
          `https://repo.maven.apache.org/maven2/${groupId.replaceAll(".", "/")}/${encodeURIComponent(artifactId)}/maven-metadata.xml`,
        ).catch(() => null);
        const fallback = metadataVersions({ groupId, artifactId }, fallbackXml);
        cacheSet(key, fallback ?? { error: error.message || "Maven Central release lookup failed." });
      }
    }));
  }
  return new Map(unique.map(({ groupId, artifactId }) => [
    `${groupId}:${artifactId}`,
    cacheGet(`central:${groupId}:${artifactId}`) ?? { error: "Maven Central metadata unavailable." },
  ]));
}

function successorCandidateFromDocs(dependency, docs) {
  const currentArtifact = dependency.artifactId;
  const currentGroup = dependency.groupId;
  const candidates = docs
    .filter((doc) =>
      typeof doc.g === "string"
      && typeof doc.a === "string"
      && doc.a !== currentArtifact
      && doc.a.startsWith(currentArtifact)
      && /^\d+$/.test(doc.a.slice(currentArtifact.length))
      && (doc.g === currentGroup || doc.g.startsWith(`${currentGroup}.`)))
    .map((doc) => ({ groupId: doc.g, artifactId: doc.a }))
    .filter((candidate, index, all) =>
      all.findIndex((item) =>
        item.groupId === candidate.groupId && item.artifactId === candidate.artifactId) === index);
  return candidates.sort((left, right) =>
    Number(right.artifactId.slice(currentArtifact.length))
    - Number(left.artifactId.slice(currentArtifact.length))
    || left.groupId.localeCompare(right.groupId))[0] ?? null;
}

async function discoverSuccessorCandidate(dependency) {
  const key = `successor:${dependency.groupId}:${dependency.artifactId}`;
  const cached = cacheGet(key);
  if (cached !== null) return cached;
  const currentArtifact = dependency.artifactId;
  const candidateNames = Array.from({ length: 8 }, (_, index) =>
    `${currentArtifact}${index + 2}`);
  const candidates = [];
  await Promise.all(candidateNames.map(async (candidateArtifact) => {
    const url = new URL(CENTRAL_SEARCH);
    url.searchParams.set("q", `a:${candidateArtifact}`);
    url.searchParams.set("core", "gav");
    url.searchParams.set("rows", "100");
    url.searchParams.set("wt", "json");
    try {
      const text = await fetchText(url, 12_000);
      if (!text) return;
      const payload = JSON.parse(text);
      const candidate = successorCandidateFromDocs(dependency, payload.response?.docs ?? []);
      if (candidate) candidates.push(candidate);
    } catch {
      return;
    }
  }));
  const candidate = candidates.sort((left, right) =>
    Number(right.artifactId.slice(currentArtifact.length))
    - Number(left.artifactId.slice(currentArtifact.length))
    || left.groupId.localeCompare(right.groupId))[0] ?? null;
  if (!candidate) return cacheSet(key, null);
  return cacheSet(key, {
    ...candidate,
    sourceUrl: `https://search.maven.org/search?q=a:${encodeURIComponent(candidate.artifactId)}`,
    source: "Maven Central successor candidate search",
    retrievedAt: new Date().toISOString(),
  });
}

function mavenPomPath({ groupId, artifactId, version }) {
  const encodedGroup = groupId.split(".").map(encodeURIComponent).join("/");
  const encodedArtifact = encodeURIComponent(artifactId);
  const encodedVersion = encodeURIComponent(version);
  return `${encodedGroup}/${encodedArtifact}/${encodedVersion}/${encodedArtifact}-${encodedVersion}.pom`;
}

async function fetchArtifactPom(coordinate) {
  if (!validCoordinate(coordinate) || !/^[A-Za-z0-9_.+-]+$/.test(coordinate.version)) return null;
  const key = `pom:${coordinate.groupId}:${coordinate.artifactId}:${coordinate.version}`;
  if (cacheHas(key)) return cache.get(key).value;
  const xml = await fetchText(`${CENTRAL_REPOSITORY}/${mavenPomPath(coordinate)}`);
  return cacheSet(key, xml);
}

function xmlValue(xml, tag) {
  return xml?.match(new RegExp(`<${tag}\\b[^>]*>\\s*([^<]+)\\s*<\\/${tag}>`, "i"))?.[1]?.trim() ?? null;
}

function scmInformation(xml, fallback) {
  const scm = xml?.match(/<scm\b[^>]*>([\s\S]*?)<\/scm>/i)?.[1] ?? "";
  const url = xmlValue(scm, "url") ?? xmlValue(scm, "connection") ?? "";
  const github = url.match(/github\.com[:/]([^/\s:]+)\/([^/\s#.]+)(?:\.git)?/i);
  return {
    url: url || null,
    githubRepository: github ? `${github[1]}/${github[2]}` : null,
    pomUrl: `https://repo.maven.apache.org/maven2/${mavenPomPath(fallback)}`,
  };
}

async function fetchGitHubRepository(repository) {
  const key = `github:${repository.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached !== null) return cached;
  const token = process.env.GITHUB_TOKEN;
  const headers = { accept: "application/vnd.github+json", "user-agent": "Evolvo-local-dependency-intelligence" };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const response = await fetch(`${GITHUB_API}${repository}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return cacheSet(key, { error: `GitHub returned ${response.status}.` });
    const data = await response.json();
    return cacheSet(key, {
      archived: data.archived === true,
      pushedAt: data.pushed_at ?? null,
      url: data.html_url ?? `https://github.com/${repository}`,
      source: `https://api.github.com/repos/${repository}`,
      retrievedAt: new Date().toISOString(),
    });
  } catch (error) {
    return cacheSet(key, { error: error.message || "GitHub repository metadata is unavailable." });
  }
}

async function mapLimited(items, limit, mapper) {
  const result = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await mapper(items[index]);
    }
  }));
  return result;
}

async function metadataForOne(dependency, versionsInfo, year) {
  const retrievalTime = new Date().toISOString();
  const releases = versionsInfo?.versions ?? [];
  const stable = releases.filter(({ stability }) => stability.stable === true);
  const newestStableByVersion = [...stable].sort((a, b) => compareMavenVersions(b.version, a.version))[0] ?? null;
  const newestPublishedByVersion = [...releases].sort((a, b) => compareMavenVersions(b.version, a.version))[0] ?? null;
  const latestPublishedByDate = [...releases].filter(({ publishedAt }) => publishedAt)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))[0] ?? null;
  const latestStableByDate = [...stable].filter(({ publishedAt }) => publishedAt)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))[0] ?? null;
  const latestPublished = latestPublishedByDate ?? newestPublishedByVersion;
  const latestStable = latestStableByDate ?? newestStableByVersion;
  const latestStableInYear = latestReleaseInYear(releases, year, true);
  const latestPublishedInYear = latestReleaseInYear(releases, year, false);
  const fallbackVersion = dependency.version;
  const stableVersion = latestStable?.version ?? newestStableByVersion?.version ?? fallbackVersion;
  const pomTarget = { groupId: dependency.groupId, artifactId: dependency.artifactId, version: dependency.version };
  const currentPom = await fetchArtifactPom(pomTarget).catch(() => null);
  const latestPomTarget = { ...pomTarget, version: stableVersion };
  const latestPom = stableVersion === dependency.version ? currentPom : await fetchArtifactPom(latestPomTarget).catch(() => null);
  const scm = scmInformation(latestPom ?? currentPom, latestPomTarget);
  const repositoryMetadata = scm.githubRepository ? await fetchGitHubRepository(scm.githubRepository) : null;
  const maintenance = repositoryMetadata && !repositoryMetadata.error
    ? classifyMaintenance({
      archived: repositoryMetadata.archived,
      pushedAt: repositoryMetadata.pushedAt,
      latestStableDate: latestStable?.publishedAt,
    })
    : classifyMaintenance({ latestStableDate: latestStable?.publishedAt });

  const pomRelocation = currentPom
    ? await resolveRelocationChain(pomTarget, async (coordinate) => fetchArtifactPom(coordinate).catch(() => null))
    : { chain: [], cycleDetected: false, effective: pomTarget };
  const catalogKey = `catalog:${dependency.groupId}:${dependency.artifactId}`;
  let catalogResult = cacheGet(catalogKey);
  if (catalogResult === null) {
    catalogResult = await fetchCatalogRelationship(dependency);
    cacheSet(catalogKey, catalogResult, catalogResult.error ? 15 * 60 * 1000 : CACHE_TTL_MS);
  }
  let catalogRelationship = catalogResult.relationship ?? null;
  if (catalogRelationship) {
    const targetInfo = (await fetchCentralVersions([catalogRelationship.to])).get(
      `${catalogRelationship.to.groupId}:${catalogRelationship.to.artifactId}`,
    );
    const targetReleases = targetInfo?.versions ?? [];
    const targetStable = [...targetReleases].filter(({ stability }) => stability.stable === true)
      .sort((a, b) => (Date.parse(b.publishedAt ?? "") || 0) - (Date.parse(a.publishedAt ?? "") || 0)
        || compareMavenVersions(b.version, a.version))[0] ?? null;
    catalogRelationship = {
      ...catalogRelationship,
      latestStable: targetStable,
      metadataSource: targetInfo?.error ? null : "Maven Central",
      metadataError: targetInfo?.error ?? null,
      metadataFallback: Boolean(targetInfo?.metadataFallback),
      metadataRetrievedAt: targetInfo?.retrievedAt ?? null,
    };
  }

  const successorCandidate = await discoverSuccessorCandidate(dependency);
  let successorCandidateWithVersion = successorCandidate;
  if (successorCandidate) {
    const targetInfo = (await fetchCentralVersions([successorCandidate])).get(
      `${successorCandidate.groupId}:${successorCandidate.artifactId}`,
    );
    const targetStable = [...(targetInfo?.versions ?? [])]
      .filter(({ stability }) => stability.stable === true)
      .sort((a, b) => (Date.parse(b.publishedAt ?? "") || 0) - (Date.parse(a.publishedAt ?? "") || 0)
        || compareMavenVersions(b.version, a.version))[0] ?? null;
    successorCandidateWithVersion = {
      ...successorCandidate,
      latestStable: targetStable,
      metadataError: targetInfo?.error ?? null,
    };
  }

  const effective = pomRelocation.effective;
  return {
    latestPublished,
    latestStable,
    newestPublishedByVersion,
    newestStableByVersion,
    latestStableInYear,
    latestPublishedInYear,
    releaseYears: [...new Set(releases.map(({ publishedAt }) => publishedAt && new Date(publishedAt).getUTCFullYear()).filter(Boolean))].sort((a, b) => b - a),
    stableReleaseYears: [...new Set(releases.filter(({ stability }) => stability.stable)
      .map(({ publishedAt }) => publishedAt && new Date(publishedAt).getUTCFullYear()).filter(Boolean))].sort((a, b) => b - a),
    history: releases,
    source: versionsInfo.metadataFallback ? "Maven Central metadata.xml (version dates unavailable)" : "Maven Central Search API",
    metadataFallback: Boolean(versionsInfo.metadataFallback),
    sourceUrl: versionsInfo.sourceUrl
      ?? `https://search.maven.org/artifact/${encodeURIComponent(dependency.groupId)}/${encodeURIComponent(dependency.artifactId)}`,
    retrievedAt: versionsInfo.retrievedAt ?? retrievalTime,
    error: versionsInfo.error ?? null,
    truncated: versionsInfo.truncated ?? false,
    maintenance: {
      ...maintenance,
      repository: scm.githubRepository,
      sourceUrl: repositoryMetadata?.source ?? scm.url,
      checkedAt: repositoryMetadata?.retrievedAt ?? retrievalTime,
      error: repositoryMetadata?.error ?? null,
    },
    scm,
    pomRelocation,
    catalogRelationship,
    catalogRelationshipError: catalogResult.error ?? null,
    catalogSourceUrl: catalogResult.source,
    successorCandidate: successorCandidateWithVersion,
    effectiveCoordinate: {
      groupId: effective.groupId,
      artifactId: effective.artifactId,
      version: effective.version,
    },
  };
}

export async function enrichDependencies(dependencies, year = new Date().getUTCFullYear()) {
  const coordinates = await fetchCentralVersions(dependencies);
  return mapLimited(dependencies, 6, async (dependency) => ({
    ...dependency,
    lifecycle: await metadataForOne(dependency, coordinates.get(`${dependency.groupId}:${dependency.artifactId}`), year),
  }));
}

export function clearMetadataCache() {
  cache.clear();
}

export {
  classifyMaintenance,
  classifyVersion,
  compareMavenVersions,
  latestReleaseInYear,
  metadataVersions,
  parsePublicationDate,
  discoverSuccessorCandidate,
  successorCandidateFromDocs,
};
