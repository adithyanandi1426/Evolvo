function versionParts(version) {
  const match = String(version ?? "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : null;
}

function versionChange(current, target) {
  const currentParts = versionParts(current);
  const targetParts = versionParts(target);
  if (!currentParts || !targetParts) return "unknown";
  if (targetParts[0] !== currentParts[0]) return "major";
  if (targetParts[1] !== currentParts[1]) return "minor";
  if (targetParts[2] !== currentParts[2]) return "patch";
  return "current";
}

function targetFromDependency(dependency, report) {
  const lifecycle = dependency.lifecycle ?? {};
  const recommendation = (report.recommendations ?? []).find((item) =>
    item.coordinate === `${dependency.groupId}:${dependency.artifactId}`
    && item.currentVersion === dependency.version);
  const configured = (report.configuredSuccessors ?? []).find((mapping) =>
    mapping.source.groupId === dependency.groupId
    && mapping.source.artifactId === dependency.artifactId
    && (!mapping.sourceVersion || mapping.sourceVersion === dependency.version));
  const catalog = lifecycle.catalogRelationship;
  const successorCandidate = lifecycle.successorCandidate;
  const pomEffective = lifecycle.pomRelocation?.effective;
  const pomRelocated = lifecycle.pomRelocation?.chain?.length
    && pomEffective
    && (pomEffective.groupId !== dependency.groupId
      || pomEffective.artifactId !== dependency.artifactId);
  const configuredTarget = configured
    ? {
        groupId: configured.target.groupId,
        artifactId: configured.target.artifactId,
        version: configured.targetVersion,
        source: "Configured successor mapping",
        verified: Boolean(configured.targetVersion),
      }
    : null;
  const catalogTarget = catalog
    ? {
        groupId: catalog.to.groupId,
        artifactId: catalog.to.artifactId,
        version: catalog.latestStable?.version ?? null,
        source: "Catalog-reported relationship",
        verified: Boolean(catalog.latestStable?.version),
      }
    : null;
  const successorCandidateTarget = successorCandidate?.latestStable?.version
    ? {
        groupId: successorCandidate.groupId,
        artifactId: successorCandidate.artifactId,
        version: successorCandidate.latestStable.version,
        source: "Maven Central successor candidate",
        verified: true,
      }
    : null;
  const pomTarget = pomRelocated
    ? {
        groupId: pomEffective.groupId,
        artifactId: pomEffective.artifactId,
        version: pomEffective.version,
        source: "Maven POM relocation",
        verified: true,
      }
    : null;
  const successor = configuredTarget ?? pomTarget ?? catalogTarget ?? successorCandidateTarget;
  if (successor) return successor;

  const sameCoordinateVersion = recommendation?.suggestedVersion
    ?? lifecycle.latestStable?.version
    ?? null;
  return sameCoordinateVersion
    ? {
        groupId: dependency.groupId,
        artifactId: dependency.artifactId,
        version: sameCoordinateVersion,
        source: recommendation ? "OSV-verified recommendation" : "Maven Central latest stable",
        verified: recommendation ? true : Boolean(lifecycle.latestStable?.version),
      }
    : null;
}

function evidenceFor(dependency, target) {
  const lifecycle = dependency.lifecycle ?? {};
  const evidence = [];
  if (target.source === "OSV-verified recommendation") {
    evidence.push("OSV advisory and fixed-version evidence");
  }
  if (lifecycle.sourceUrl) evidence.push(lifecycle.sourceUrl);
  if (lifecycle.catalogRelationship?.source) evidence.push(lifecycle.catalogRelationship.source);
  if (lifecycle.successorCandidate?.sourceUrl) evidence.push(lifecycle.successorCandidate.sourceUrl);
  if (lifecycle.pomRelocation?.chain?.length) {
    evidence.push(...lifecycle.pomRelocation.chain.map(({ to }) => to));
  }
  if (lifecycle.scm?.url) evidence.push(lifecycle.scm.url);
  if (lifecycle.maintenance?.sourceUrl) evidence.push(lifecycle.maintenance.sourceUrl);
  return [...new Set(evidence)];
}

function buildNextVersionPlan(report) {
  const entries = (report.dependencies ?? []).map((dependency) => {
    const coordinate = `${dependency.groupId}:${dependency.artifactId}`;
    const target = targetFromDependency(dependency, report);
    const sourceReferences = report.sourceReferences?.[coordinate] ?? [];
    if (!target?.version) {
      return {
        coordinate,
        currentVersion: dependency.version,
        nextCoordinate: null,
        nextVersion: null,
        migrationType: "unknown",
        agentEligible: false,
        approvalRequired: false,
        status: "leave-for-now",
        nextStep: "Leave for now; no verified next usable version was found.",
        sourceEvidence: evidenceFor(dependency, target ?? { source: "" }),
        sourceReferences,
        proposedChange: null,
      };
    }

    const coordinateReplacement = target.groupId !== dependency.groupId
      || target.artifactId !== dependency.artifactId;
    const changeType = coordinateReplacement
      ? "coordinate-replacement"
      : versionChange(dependency.version, target.version);
    const approvalRequired = coordinateReplacement || changeType === "major";
    const agentEligible = !approvalRequired && ["minor", "patch"].includes(changeType)
      && target.verified;
    const status = approvalRequired
      ? "awaiting-human-approval"
      : agentEligible
        ? "agent-eligible"
        : "leave-for-now";
    const nextStep = approvalRequired
      ? "Create a migration report, obtain developer approval, then update the Java code and Maven coordinates."
      : agentEligible
        ? "Apply the target version to Maven declarations, update affected source references if required, and run targeted tests."
        : "Leave for now; the target is not a verified minor or patch migration.";

    return {
      coordinate,
      currentVersion: dependency.version,
      nextCoordinate: `${target.groupId}:${target.artifactId}`,
      nextVersion: target.version,
      migrationType: changeType,
      agentEligible,
      approvalRequired,
      status,
      nextStep,
      targetSource: target.source,
      targetVerified: target.verified,
      sourceEvidence: evidenceFor(dependency, target),
      sourceReferences,
      proposedChange: {
        from: `${coordinate}:${dependency.version}`,
        to: `${target.groupId}:${target.artifactId}:${target.version}`,
        changeType: coordinateReplacement ? "coordinate-and-version" : "version-only",
        applyMode: approvalRequired ? "approval-required" : "agent-eligible",
      },
    };
  });

  const summary = {
    totalLibraries: entries.length,
    agentEligible: entries.filter(({ agentEligible }) => agentEligible).length,
    awaitingHumanApproval: entries.filter(({ approvalRequired }) => approvalRequired).length,
    leaveForNow: entries.filter(({ status }) => status === "leave-for-now").length,
  };
  return { status: entries.length ? "review-required" : "no-libraries", summary, entries };
}

export { buildNextVersionPlan, versionChange };
