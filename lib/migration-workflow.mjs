function parseVersion(version) {
  const match = String(version ?? "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : [0, 0, 0];
}

function isMajorUpgrade(oldVersion, newVersion) {
  return parseVersion(newVersion)[0] > parseVersion(oldVersion)[0];
}

function cveIdentifiers(finding) {
  const identifiers = [finding.id, ...(finding.aliases ?? [])].filter(Boolean);
  return identifiers.filter((identifier) => /^CVE-/i.test(identifier));
}

function severityRank(severity) {
  const label = String(severity?.label ?? severity ?? "Unknown").toLowerCase();
  return { critical: 4, high: 3, medium: 2, low: 1 }[label] ?? 0;
}

function buildCveTriage(report) {
  const recommendations = (report.recommendations ?? []);
  const records = [];
  for (const finding of report.findings ?? []) {
    const dependency = finding.dependency;
    const recommendation = recommendations.find((item) =>
      item.coordinate === `${dependency.groupId}:${dependency.artifactId}`
      && item.currentVersion === dependency.version);
    const identifiers = cveIdentifiers(finding);
    const cveIds = identifiers.length ? identifiers : [finding.id].filter(Boolean);
    const affectedDependency = (report.dependencies ?? []).find((item) =>
      item.groupId === dependency.groupId
      && item.artifactId === dependency.artifactId
      && item.version === dependency.version);
    for (const cve of cveIds) {
      records.push({
        cve,
        advisoryId: finding.id,
        severity: finding.severity?.label ?? "Unknown",
        priorityRank: severityRank(finding.severity),
        currentVersion: dependency.version,
        fixedVersions: finding.fixedVersions ?? [],
        targetVersion: recommendation?.suggestedVersion ?? null,
        targetVerified: Boolean(recommendation?.suggestedVersion),
        groupId: dependency.groupId,
        artifactId: dependency.artifactId,
        directOrTransitive: affectedDependency?.kind?.toLowerCase() ?? "unknown",
        dependencyPaths: affectedDependency?.paths ?? [],
        affectedModules: affectedDependency?.affectedModules ?? report.affectedModules ?? [report.project],
        status: recommendation?.suggestedVersion ? "upgrade-recommended" : "manual-review",
        requiresHumanApproval: isMajorUpgrade(dependency.version, recommendation?.suggestedVersion)
          || Boolean(affectedDependency?.relocation),
      });
    }
  }

  const unique = new Map();
  records.forEach((record) => {
    const key = `${record.cve}:${record.groupId}:${record.artifactId}:${record.currentVersion}`;
    const existing = unique.get(key);
    if (!existing || record.priorityRank > existing.priorityRank) unique.set(key, record);
  });
  const sorted = [...unique.values()].sort((left, right) =>
    right.priorityRank - left.priorityRank
    || left.groupId.localeCompare(right.groupId)
    || left.artifactId.localeCompare(right.artifactId));
  const severityCounts = Object.fromEntries(["Critical", "High", "Medium", "Low", "Unknown"]
    .map((label) => [label, sorted.filter((record) => record.severity === label).length]));
  return {
    status: sorted.length ? "review-required" : "no-known-cves",
    totalCveRecords: sorted.length,
    uniqueCves: [...new Set(sorted.map((record) => record.cve))].length,
    severityCounts,
    upgradeRecommended: sorted.filter((record) => record.status === "upgrade-recommended").length,
    manualReview: sorted.filter((record) => record.status === "manual-review").length,
    records: sorted,
  };
}

function buildMigrationRecord(recommendation, report) {
  const dependency = (report.dependencies ?? []).find((item) =>
    `${item.groupId}:${item.artifactId}` === recommendation.coordinate
    && item.version === recommendation.currentVersion);
  const findings = (report.findings ?? []).filter((finding) =>
    `${finding.dependency.groupId}:${finding.dependency.artifactId}` === recommendation.coordinate
    && finding.dependency.version === recommendation.currentVersion);
  const cves = [...new Set(findings.flatMap(cveIdentifiers))];
  const relocation = dependency?.relocation ?? null;
  const configuredSuccessor = (report.configuredSuccessors ?? []).find((mapping) =>
    mapping.source.groupId === (dependency?.groupId ?? recommendation.coordinate.split(":")[0])
    && mapping.source.artifactId === (dependency?.artifactId ?? recommendation.coordinate.split(":")[1])
    && (!mapping.sourceVersion || mapping.sourceVersion === recommendation.currentVersion));
  const majorUpgrade = isMajorUpgrade(recommendation.currentVersion, recommendation.suggestedVersion);
  const risk = relocation ? "relocated-artifact" : majorUpgrade ? "major-version" : "version-bump";

  return {
    groupId: dependency?.groupId ?? recommendation.coordinate.split(":")[0],
    artifactId: dependency?.artifactId ?? recommendation.coordinate.split(":")[1],
    oldVersion: recommendation.currentVersion,
    newVersion: recommendation.suggestedVersion,
    directOrTransitive: dependency?.kind?.toLowerCase() ?? "unknown",
    dependencyPath: dependency?.paths ?? [],
    affectedModules: dependency?.affectedModules ?? report.affectedModules ?? [report.project],
    cve: cves,
    targetVerified: recommendation.basis !== "No newer stable version was verified against OSV.",
    targetMetadataVerified: recommendation.metadataChecked === true,
    relocation,
    configuredSuccessor: configuredSuccessor
      ? {
          groupId: configuredSuccessor.target.groupId,
          artifactId: configuredSuccessor.target.artifactId,
          version: configuredSuccessor.targetVersion,
          configured: true,
        }
      : null,
    risk,
    requiresHumanApproval: risk !== "version-bump",
  };
}

function buildApiChangeManifest(records) {
  return {
    status: "pending",
    tool: "Revapi or japicmp",
    evidence: "API differences are evidence of possible breakage, not a complete migration guide.",
    entries: records.map((record) => ({
      oldArtifact: `${record.groupId}:${record.artifactId}:${record.oldVersion}`,
      newArtifact: `${record.groupId}:${record.artifactId}:${record.newVersion}`,
      status: "not-run",
      changes: [],
      command: `mvn -B -ntp org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get -Dartifact=${record.groupId}:${record.artifactId}:${record.oldVersion} -Dtransitive=false && mvn -B -ntp org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get -Dartifact=${record.groupId}:${record.artifactId}:${record.newVersion} -Dtransitive=false`,
    })),
  };
}

function buildAffectedCodeManifest(records) {
  return {
    status: "pending",
    tool: "OpenRewrite",
    model: "type-attributed-java",
    scope: "changed-library-symbols-only",
    entries: records.map((record) => ({
      oldArtifact: `${record.groupId}:${record.artifactId}:${record.oldVersion}`,
      newArtifact: `${record.groupId}:${record.artifactId}:${record.newVersion}`,
      status: "not-run",
      usages: [],
    })),
  };
}

function buildMigrationPlan(report) {
  const recommendations = (report.recommendations ?? [])
    .filter((recommendation) => recommendation.suggestedVersion);
  const migrationRecords = recommendations.map((recommendation) =>
    buildMigrationRecord(recommendation, report));
  const cveTriage = buildCveTriage(report);
  const nextVersionPlan = buildNextVersionPlan(report);

  return {
    schemaVersion: "1.0",
    trigger: report.trigger ?? "on-demand",
    project: report.project,
    configuredSuccessors: report.configuredSuccessors ?? [],
    scanMode: report.scanMode ?? "single-pom",
    scanSummary: {
      affectedModules: report.affectedModules ?? [report.project],
      scannedModuleCount: report.scannedModuleCount ?? 1,
      failedModuleCount: report.failedModuleCount ?? 0,
      dependencyCount: report.dependencyCount ?? 0,
      vulnerableDependencyCount: report.vulnerableDependencyCount ?? 0,
      uniqueCves: cveTriage.uniqueCves,
    },
    generatedAt: report.analyzedAt ?? new Date().toISOString(),
    cveTriage,
    nextVersionPlan,
    migrationRecords,
    apiChangeManifest: buildApiChangeManifest(migrationRecords),
    affectedCode: buildAffectedCodeManifest(migrationRecords),
    deterministicChanges: {
      status: "pending",
      recipeRunner: "OpenRewrite",
      recipes: [],
      coordinateUpdates: migrationRecords.map((record) => ({
        from: `${record.groupId}:${record.artifactId}:${record.oldVersion}`,
        to: `${record.groupId}:${record.artifactId}:${record.newVersion}`,
      })),
    },
    aiFallback: {
      status: "not-needed",
      hardContextBudget: {
        maxTokens: 12_000,
        maxFiles: 8,
        maxCallSitesPerRequest: 20,
      },
      promptIncludes: [
        "old and new API signatures",
        "relevant migration-guide excerpts",
        "affected method or expression with required imports and local type definitions",
        "exact compiler or test failures",
      ],
      correctionRequests: 1,
    },
    validation: {
      status: "pending",
      compileCommand: "mvn -B -ntp -DskipTests compile",
      targetedTestCommand: "mvn -B -ntp -DskipTests=false test",
      stopAfterFailure: true,
    },
    pullRequest: {
      status: "pending",
      requiredSections: [
        "dependency and CVE",
        "API changes detected",
        "deterministic rules applied",
        "AI-edited files",
        "build and test results",
      ],
      requiresHumanApproval: migrationRecords.some((record) => record.requiresHumanApproval),
    },
  };
}

export {
  buildApiChangeManifest,
  buildAffectedCodeManifest,
  buildCveTriage,
  buildMigrationPlan,
  buildMigrationRecord,
  isMajorUpgrade,
};
import { buildNextVersionPlan } from "./next-version.mjs";

