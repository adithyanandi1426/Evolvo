function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function overallRisk(triage) {
  const counts = triage?.severityCounts ?? {};
  if ((counts.Critical ?? 0) > 0) return "Critical";
  if ((counts.High ?? 0) > 0) return "High";
  if ((counts.Medium ?? 0) > 0) return "Medium";
  if ((counts.Low ?? 0) > 0) return "Low";
  return "No known CVE matched";
}

function buildDetailedReport(report) {
  const plan = report.migrationPlan ?? {};
  const triage = plan.cveTriage ?? {};
  const records = triage.records ?? [];
  const migrationRecords = plan.migrationRecords ?? [];
  const counts = triage.severityCounts ?? {};
  const risk = overallRisk(triage);
  const status = records.length ? "Review required" : "No known CVE matched";
  const humanApproval = migrationRecords.some((record) => record.requiresHumanApproval)
    || plan.pullRequest?.requiresHumanApproval;
  const modules = plan.scanSummary?.affectedModules ?? report.affectedModules ?? [report.project];

  return {
    schemaVersion: "1.0",
    reportType: "Maven Dependency Risk and Migration Report",
    generatedAt: plan.generatedAt ?? report.analyzedAt ?? new Date().toISOString(),
    project: report.project,
    reportId: report.reportId ?? null,
    executiveSummary: {
      status,
      overallRisk: risk,
      totalDependencies: report.dependencyCount ?? 0,
      vulnerableDependencies: report.vulnerableDependencyCount ?? 0,
      uniqueCves: triage.uniqueCves ?? 0,
      severityCounts: {
        Critical: counts.Critical ?? 0,
        High: counts.High ?? 0,
        Medium: counts.Medium ?? 0,
        Low: counts.Low ?? 0,
        Unknown: counts.Unknown ?? 0,
      },
      verifiedUpgradeTargets: migrationRecords.length,
      humanApprovalRequired: Boolean(humanApproval),
    },
    scope: {
      scanMode: plan.scanMode ?? report.scanMode ?? "single-pom",
      affectedModules: modules,
      scannedModuleCount: plan.scanSummary?.scannedModuleCount ?? report.scannedModuleCount ?? 1,
      failedModuleCount: plan.scanSummary?.failedModuleCount ?? report.failedModuleCount ?? 0,
    },
    nextVersionPlan: plan.nextVersionPlan ?? { status: "no-libraries", summary: {}, entries: [] },
    moduleInventory: report.moduleInventory ?? { moduleCount: 0, modules: [] },
    dependencyInventory: report.dependencyInventory ?? [],
    methodology: [
      "Maven resolves the effective dependency graph, including direct and transitive dependencies.",
      "Resolved Maven coordinates are queried against OSV advisory data.",
      "OSV advisory details enrich CVE aliases, severity, and fixed-version evidence.",
      "Maven Central metadata verifies newer stable candidate versions.",
      "API comparison, OpenRewrite discovery, deterministic edits, AI fallback, and validation remain explicit workflow stages.",
    ],
    cveFindings: records.map((record) => {
      const sourceFinding = (report.findings ?? []).find((finding) =>
        finding.dependency?.groupId === record.groupId
        && finding.dependency?.artifactId === record.artifactId
        && finding.dependency?.version === record.currentVersion
        && (finding.aliases ?? []).includes(record.cve));
      return {
        cve: record.cve,
        advisoryId: record.advisoryId,
        severity: record.severity,
        dependency: `${record.groupId}:${record.artifactId}:${record.currentVersion}`,
        directOrTransitive: record.directOrTransitive,
        fixedVersions: record.fixedVersions ?? [],
        targetVersion: record.targetVersion,
        targetVerified: record.targetVerified,
        affectedModules: record.affectedModules ?? [],
        dependencyPaths: record.dependencyPaths ?? [],
        advisoryReferences: sourceFinding?.references ?? [],
        status: record.status,
        requiresHumanApproval: record.requiresHumanApproval,
      };
    }),
    verifiedUpgradeTargets: migrationRecords.map((record) => {
      const recommendation = (report.recommendations ?? []).find((item) =>
        item.coordinate === `${record.groupId}:${record.artifactId}`
        && item.currentVersion === record.oldVersion);
      return {
        coordinate: `${record.groupId}:${record.artifactId}`,
        oldVersion: record.oldVersion,
        newVersion: record.newVersion,
        directOrTransitive: record.directOrTransitive,
        cves: record.cve ?? [],
        affectedModules: record.affectedModules ?? [],
        dependencyPaths: record.dependencyPath ?? [],
        risk: record.risk,
        requiresHumanApproval: record.requiresHumanApproval,
        targetVerified: record.targetVerified,
        targetMetadataVerified: record.targetMetadataVerified,
        verificationBasis: recommendation?.basis ?? "Not recorded",
      };
    }),
    workflowStages: {
      apiChangeManifest: plan.apiChangeManifest?.status ?? "pending",
      affectedCodeDiscovery: plan.affectedCode?.status ?? "pending",
      deterministicChanges: plan.deterministicChanges?.status ?? "pending",
      aiFallback: plan.aiFallback?.status ?? "not-needed",
      validation: plan.validation?.status ?? "pending",
      pullRequest: plan.pullRequest?.status ?? "pending",
    },
    evidenceLimitations: [
      "No matching OSV record does not prove that a dependency is secure.",
      "A verified target version is evidence of advisory remediation, not proof of source or behavioral compatibility.",
      "API-diff evidence is not a complete migration guide and cannot infer all behavioral changes.",
      "Advisory, release, maintenance, and catalog data are time-sensitive and can be incomplete.",
      "Maven plugins and extensions can execute during analysis; only trusted repositories should be scanned.",
    ],
    metadataWarnings: report.metadataWarnings ?? [],
    recommendedActions: records.length
      ? [
          "Prioritize Critical and High CVEs and review the affected dependency paths.",
          "Confirm target versions with the owning team and run API comparison before changing code.",
          "Apply deterministic OpenRewrite rules first, then run compilation and targeted tests.",
          "Escalate unresolved or behavior-sensitive changes for human review.",
        ]
      : [
          "Continue routine dependency monitoring because OSV may be incomplete or advisory data may change.",
          "Review release and maintenance evidence before planning non-security upgrades.",
          "Re-run the scan after dependency or advisory data changes.",
        ],
  };
}

function detailedReportMarkdown(report) {
  const reportData = buildDetailedReport(report);
  const summary = reportData.executiveSummary;
  const findings = reportData.cveFindings;
  const targets = reportData.verifiedUpgradeTargets;
  const moduleInventory = reportData.moduleInventory?.modules ?? [];
  const dependencyInventory = reportData.dependencyInventory ?? [];
  const nextVersionEntries = reportData.nextVersionPlan?.entries ?? [];
  const lines = [
    "# Evolvo Dependency Risk and Migration Report",
    "",
    `**Project:** ${reportData.project}`,
    `**Generated:** ${reportData.generatedAt}`,
    `**Overall status:** ${summary.status}`,
    `**Overall risk:** ${summary.overallRisk}`,
    "",
    "## Executive Summary",
    "",
    `- Resolved dependencies: ${summary.totalDependencies}`,
    `- Vulnerable dependencies: ${summary.vulnerableDependencies}`,
    `- Unique CVEs: ${summary.uniqueCves}`,
    `- Verified upgrade targets: ${summary.verifiedUpgradeTargets}`,
    `- Human approval required: ${summary.humanApprovalRequired ? "Yes" : "No"}`,
    `- Severity: Critical ${summary.severityCounts.Critical}, High ${summary.severityCounts.High}, Medium ${summary.severityCounts.Medium}, Low ${summary.severityCounts.Low}, Unknown ${summary.severityCounts.Unknown}`,
    "",
    "## Scope",
    "",
    `- Scan mode: ${reportData.scope.scanMode}`,
    `- Scanned modules: ${reportData.scope.scannedModuleCount}`,
    `- Failed modules: ${reportData.scope.failedModuleCount}`,
    `- Affected modules: ${reportData.scope.affectedModules.join(", ") || "None"}`,
    "",
    "## Maven Module Inventory",
    "",
  ];
  if (!moduleInventory.length) {
    lines.push("No POM module inventory was returned.");
  } else {
    moduleInventory.forEach((module) => {
      lines.push(`- ${module.pom}: ${module.groupId}:${module.artifactId}:${module.version}; Java ${Object.values(module.javaVersions ?? {}).join(", ") || "not declared"}; profiles ${module.profiles?.map(({ id }) => id).join(", ") || "none"}`);
    });
  }
  lines.push("", "## Consolidated Dependency Inventory", "");
  if (!dependencyInventory.length) {
    lines.push("No consolidated dependency inventory was returned.");
  } else {
    dependencyInventory.forEach((artifact) => {
      lines.push(`- ${artifact.groupId}:${artifact.artifactId}: selected ${artifact.selectedVersions.join(", ") || "none"}; observed ${artifact.observedVersions.join(", ") || "none"}; ${artifact.conflict ? "conflict" : "no conflict"}${artifact.versionSkewAcrossModules ? "; version skew" : ""}`);
    });
  }
  lines.push("", "## Next Usable Version Plan", "");
  if (!nextVersionEntries.length) {
    lines.push("No next-version decisions were produced.");
  } else {
    nextVersionEntries.forEach((entry) => {
      lines.push(`- ${entry.coordinate}:${entry.currentVersion} -> ${entry.nextCoordinate ?? "unknown"}:${entry.nextVersion ?? "unknown"}; ${entry.migrationType}; ${entry.status}; ${entry.nextStep}`);
      entry.sourceReferences.forEach((reference) => {
        lines.push(`  - Source: ${reference.file}:${reference.lineStart}-${reference.lineEnd} (${reference.symbol})`);
      });
    });
  }
  lines.push(
    "",
    "## CVE Findings",
    "",
  );

  if (!findings.length) {
    lines.push("No matching OSV CVE record was returned during this scan.");
  } else {
    lines.push("| Severity | CVE | Dependency | Target | Modules | Dependency paths | Evidence |");
    lines.push("|---|---|---|---|---|---|---|");
    findings.forEach((finding) => {
      lines.push(`| ${finding.severity} | ${finding.cve} | ${finding.dependency} | ${finding.targetVersion ?? "Manual review"} | ${finding.affectedModules.join(", ") || "Not recorded"} | ${finding.dependencyPaths.join("<br>") || "Not recorded"} | ${finding.advisoryReferences.join(", ") || "Not recorded"} |`);
    });
  }

  lines.push("", "## Verified Upgrade Targets", "");
  if (!targets.length) {
    lines.push("No verified upgrade target was produced.");
  } else {
    targets.forEach((target) => {
      lines.push(`- ${target.coordinate}: ${target.oldVersion} -> ${target.newVersion} (${target.risk}; ${target.directOrTransitive})`);
    });
  }

  lines.push("", "## Workflow Status", "");
  Object.entries(reportData.workflowStages).forEach(([name, status]) => {
    lines.push(`- ${name}: ${status}`);
  });
  lines.push("", "## Methodology", "");
  reportData.methodology.forEach((item) => lines.push(`- ${item}`));
  lines.push("", "## Evidence Limitations", "");
  reportData.evidenceLimitations.forEach((item) => lines.push(`- ${item}`));
  lines.push("", "## Recommended Actions", "");
  reportData.recommendedActions.forEach((item) => lines.push(`- ${item}`));
  lines.push("", "## Data Warnings", "");
  if (reportData.metadataWarnings.length) {
    reportData.metadataWarnings.forEach((warning) => lines.push(`- ${warning}`));
  } else {
    lines.push("- No metadata warnings were returned.");
  }
  lines.push("", "---", "Generated by Evolvo. Advisory and dependency evidence is time-sensitive.");
  return lines.join("\n");
}

function detailedReportHtml(report) {
  const reportData = buildDetailedReport(report);
  const summary = reportData.executiveSummary;
  const findings = reportData.cveFindings;
  const targets = reportData.verifiedUpgradeTargets;
  const moduleInventory = reportData.moduleInventory?.modules ?? [];
  const dependencyInventory = reportData.dependencyInventory ?? [];
  const nextVersionEntries = reportData.nextVersionPlan?.entries ?? [];
  const findingRows = findings.length
    ? findings.map((finding) => `<tr><td>${escapeHtml(finding.severity)}</td><td>${escapeHtml(finding.cve)}</td><td><code>${escapeHtml(finding.dependency)}</code></td><td>${escapeHtml(finding.targetVersion ?? "Manual review")}</td><td>${escapeHtml(finding.affectedModules.join(", "))}</td><td>${finding.dependencyPaths.map(escapeHtml).join("<br>") || "Not recorded"}</td><td>${finding.advisoryReferences.map((url) => `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">Advisory source</a>`).join("<br>") || "Not recorded"}</td></tr>`).join("")
    : `<tr><td colspan="7">No matching OSV CVE record was returned during this scan.</td></tr>`;
  const targetRows = targets.length
    ? targets.map((target) => `<tr><td><code>${escapeHtml(target.coordinate)}</code></td><td>${escapeHtml(target.oldVersion)}</td><td>${escapeHtml(target.newVersion)}</td><td>${escapeHtml(target.risk)}</td><td>${escapeHtml(target.affectedModules.join(", "))}</td><td>${target.dependencyPaths.map(escapeHtml).join("<br>") || "Not recorded"}</td><td>${target.requiresHumanApproval ? "Required" : "Not required"}</td></tr>`).join("")
    : `<tr><td colspan="7">No verified upgrade target was produced.</td></tr>`;
  const workflowRows = Object.entries(reportData.workflowStages)
    .map(([name, status]) => `<tr><td>${escapeHtml(name)}</td><td>${escapeHtml(status)}</td></tr>`).join("");
  const moduleRows = moduleInventory.length
    ? moduleInventory.map((module) => `<tr><td><code>${escapeHtml(module.pom)}</code></td><td>${escapeHtml(module.groupId)}:${escapeHtml(module.artifactId)}:${escapeHtml(module.version)}</td><td>${escapeHtml(Object.values(module.javaVersions ?? {}).join(", ") || "Not declared")}</td><td>${escapeHtml(module.profiles?.map(({ id }) => id).join(", ") || "None")}</td></tr>`).join("")
    : `<tr><td colspan="4">No POM module inventory was returned.</td></tr>`;
  const dependencyRows = dependencyInventory.length
    ? dependencyInventory.map((artifact) => `<tr><td><code>${escapeHtml(artifact.groupId)}:${escapeHtml(artifact.artifactId)}</code></td><td>${escapeHtml(artifact.selectedVersions.join(", "))}</td><td>${escapeHtml(artifact.observedVersions.join(", "))}</td><td>${artifact.conflict ? "Conflict" : "No conflict"}${artifact.versionSkewAcrossModules ? " · version skew" : ""}</td></tr>`).join("")
    : `<tr><td colspan="4">No consolidated dependency inventory was returned.</td></tr>`;
  const nextVersionRows = nextVersionEntries.length
    ? nextVersionEntries.map((entry) => `<tr><td><code>${escapeHtml(entry.coordinate)}:${escapeHtml(entry.currentVersion)}</code></td><td>${entry.nextVersion ? `<code>${escapeHtml(entry.nextCoordinate)}:${escapeHtml(entry.nextVersion)}</code>` : "Unknown"}</td><td>${escapeHtml(entry.migrationType)}</td><td>${escapeHtml(entry.status)}</td><td>${escapeHtml(entry.sourceReferences.map(({ file }) => file).join(", ") || "No Java reference found")}</td></tr>`).join("")
    : `<tr><td colspan="5">No next-version decisions were produced.</td></tr>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Evolvo Dependency Risk Report — ${escapeHtml(reportData.project)}</title><style>
    body{margin:0;background:#f4f6f2;color:#172019;font:14px/1.55 Arial,sans-serif}.toolbar{position:sticky;top:0;padding:12px 24px;background:#172019;color:white;text-align:right}.toolbar button{padding:8px 13px;border:0;border-radius:5px;background:#c4f46b;color:#172019;font-weight:700;cursor:pointer}.report{max-width:980px;margin:auto;padding:42px 24px}.kicker{color:#537a25;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}h1{margin:8px 0 5px;font-size:34px}h2{margin:32px 0 12px;font-size:21px;border-bottom:1px solid #ccd5cb;padding-bottom:7px}.project{color:#586259}.summary{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:22px 0}.summary div{padding:14px;border:1px solid #ccd5cb;border-radius:7px;background:white}.summary strong,.summary span{display:block}.summary strong{font-size:24px}.summary span{color:#586259;font-size:11px}.status{padding:14px;border-left:4px solid #537a25;background:#e9f1df}.status strong{font-size:18px}table{width:100%;border-collapse:collapse;background:white}th,td{padding:9px;border:1px solid #d9dfd8;text-align:left;vertical-align:top;font-size:12px}th{background:#e8ece7}code{font-family:monospace;overflow-wrap:anywhere}.list{padding-left:18px}.warning{padding:12px;border-left:4px solid #c17b20;background:#fff2d8}.footer{margin-top:40px;padding-top:16px;border-top:1px solid #ccd5cb;color:#586259;font-size:11px}@media print{.toolbar{display:none}.report{padding:0}.summary{break-inside:avoid}table{break-inside:auto}tr{break-inside:avoid}body{background:white}}
  </style></head><body><div class="toolbar"><button type="button" onclick="window.print()">Print / Save as PDF</button></div><main class="report">
    <div class="kicker">EVOLVO · DEPENDENCY RISK AND MIGRATION REPORT</div><h1>${escapeHtml(reportData.project)}</h1><div class="project">Generated ${escapeHtml(reportData.generatedAt)}</div>
    <div class="summary"><div><strong>${escapeHtml(summary.totalDependencies)}</strong><span>Resolved dependencies</span></div><div><strong>${escapeHtml(summary.vulnerableDependencies)}</strong><span>Vulnerable dependencies</span></div><div><strong>${escapeHtml(summary.uniqueCves)}</strong><span>Unique CVEs</span></div><div><strong>${escapeHtml(summary.verifiedUpgradeTargets)}</strong><span>Verified targets</span></div></div>
    <div class="status"><strong>${escapeHtml(summary.status)}</strong><div>Overall risk: ${escapeHtml(summary.overallRisk)} · Human approval: ${summary.humanApprovalRequired ? "Required" : "Not required"}</div></div>
    <h2>Scope</h2><p>Scan mode: <strong>${escapeHtml(reportData.scope.scanMode)}</strong>. Scanned modules: <strong>${escapeHtml(reportData.scope.scannedModuleCount)}</strong>; failed modules: <strong>${escapeHtml(reportData.scope.failedModuleCount)}</strong>.</p><p>Affected modules: ${escapeHtml(reportData.scope.affectedModules.join(", ") || "None")}</p>
    <h2>Maven module inventory</h2><table><thead><tr><th>POM</th><th>Coordinates</th><th>Java settings</th><th>Profiles</th></tr></thead><tbody>${moduleRows}</tbody></table>
    <h2>Consolidated dependency inventory</h2><table><thead><tr><th>Artifact</th><th>Selected</th><th>Observed</th><th>Status</th></tr></thead><tbody>${dependencyRows}</tbody></table>
    <h2>Next usable version plan</h2><table><thead><tr><th>Current</th><th>Next usable target</th><th>Migration type</th><th>Status</th><th>Java references</th></tr></thead><tbody>${nextVersionRows}</tbody></table>
    <h2>CVE findings</h2><table><thead><tr><th>Severity</th><th>CVE</th><th>Dependency</th><th>Target</th><th>Modules</th><th>Dependency paths</th><th>Evidence</th></tr></thead><tbody>${findingRows}</tbody></table>
    <h2>Verified upgrade targets</h2><table><thead><tr><th>Coordinate</th><th>Current</th><th>Target</th><th>Risk</th><th>Modules</th><th>Dependency paths</th><th>Human approval</th></tr></thead><tbody>${targetRows}</tbody></table>
    <h2>Workflow status</h2><table><thead><tr><th>Stage</th><th>Status</th></tr></thead><tbody>${workflowRows}</tbody></table>
    <h2>Methodology</h2><ul class="list">${reportData.methodology.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
    <h2>Evidence limitations</h2><div class="warning"><ul class="list">${reportData.evidenceLimitations.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></div>
    <h2>Recommended actions</h2><ol class="list">${reportData.recommendedActions.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ol>
    <h2>Data warnings</h2>${reportData.metadataWarnings.length ? `<ul class="list">${reportData.metadataWarnings.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : `<p>No metadata warnings were returned.</p>`}
    <div class="footer">Generated by Evolvo. Advisory and dependency evidence is time-sensitive. This report is evidence for engineering review, not a complete compatibility or behavioral migration guide.</div>
  </main></body></html>`;
}

export { buildDetailedReport, detailedReportHtml, detailedReportMarkdown };
