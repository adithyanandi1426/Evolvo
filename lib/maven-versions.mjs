const qualifierOrder = new Map([
  ["alpha", 1], ["a", 1],
  ["beta", 2], ["b", 2],
  ["milestone", 3], ["m", 3],
  ["rc", 4], ["cr", 4],
  ["snapshot", 5],
  ["", 6], ["final", 6], ["ga", 6], ["release", 6],
  ["sp", 7],
]);

export function classifyVersion(version) {
  const normalized = String(version ?? "").trim();
  if (!normalized) return { label: "Unknown", stable: null, reason: "Version is missing." };
  if (/(?:^|[-.])snapshot(?:$|[-.0-9])/i.test(normalized)) {
    return { label: "Snapshot", stable: false, reason: "Maven snapshot version." };
  }
  if (/(?:^|[-.])(?:alpha|beta|rc|cr|milestone|m|preview|eap)(?:[-.]?\d*)?(?:$|[-.])/i.test(normalized)) {
    return { label: "Pre-release", stable: false, reason: "Version qualifier indicates a pre-release." };
  }
  if (/^\d/.test(normalized)) {
    return { label: "Stable", stable: true, reason: "No recognized pre-release qualifier." };
  }
  return { label: "Unknown", stable: null, reason: "Version format is not recognized confidently." };
}

function tokenize(version) {
  return String(version).toLowerCase().match(/\d+|[a-z]+/g) ?? [];
}

function qualifierRank(token) {
  if (qualifierOrder.has(token)) return qualifierOrder.get(token);
  return 0;
}

export function compareMavenVersions(left, right) {
  const a = tokenize(left);
  const b = tokenize(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) {
      if (/^\d+$/.test(y)) {
        if (Number(y) !== 0) return -1;
      } else if (qualifierRank(y) < qualifierRank("")) return 1;
      else if (qualifierRank(y) > qualifierRank("")) return -1;
      continue;
    }
    if (y === undefined) {
      if (/^\d+$/.test(x)) {
        if (Number(x) !== 0) return 1;
      } else if (qualifierRank(x) < qualifierRank("")) return -1;
      else if (qualifierRank(x) > qualifierRank("")) return 1;
      continue;
    }
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference) return Math.sign(difference);
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? 1 : -1;
    if (x !== y) {
      const difference = qualifierRank(x) - qualifierRank(y);
      if (difference) return Math.sign(difference);
      return x.localeCompare(y);
    }
  }
  return 0;
}

export function latestReleaseInYear(releases, year, stableOnly = true) {
  const matches = (releases ?? []).filter((release) => {
    if (!release.publishedAt || new Date(release.publishedAt).getUTCFullYear() !== Number(year)) return false;
    return !stableOnly || release.stability?.stable === true;
  });
  return matches.sort((a, b) =>
    Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
      || compareMavenVersions(b.version, a.version),
  )[0] ?? null;
}

export function parsePublicationDate(timestamp) {
  if (timestamp === null || timestamp === undefined || timestamp === "") return null;
  const date = new Date(Number(timestamp));
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}
