const form = document.querySelector("#analyze-form");
const input = document.querySelector("#pom-url");
const button = document.querySelector("#analyze-button");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
const coordinateForm = document.querySelector("#coordinate-form");
const coordinateInput = document.querySelector("#maven-coordinate");
const coordinateButton = document.querySelector("#coordinate-button");
let activeReport = null;
let chatHistory = [];

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function downloadTextFile(content, fileName, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

function openDetailedReport() {
  const reportWindow = window.open("", "_blank");
  if (!reportWindow) {
    showStatus("Your browser blocked the report window. Allow pop-ups and try again.", "error");
    return;
  }
  reportWindow.document.write(detailedReportHtml(activeReport));
  reportWindow.document.close();
}

function downloadDetailedReport(format) {
  const reportData = buildDetailedReport(activeReport);
  if (format === "markdown") {
    downloadTextFile(detailedReportMarkdown(activeReport), "evolvo-detailed-report.md", "text/markdown");
  } else {
    downloadTextFile(JSON.stringify(reportData, null, 2), "evolvo-detailed-report.json", "application/json");
  }
}

async function copyExecutiveSummary() {
  const reportData = buildDetailedReport(activeReport);
  const summary = reportData.executiveSummary;
  const text = [
    `Evolvo report: ${reportData.project}`,
    `Status: ${summary.status}`,
    `Overall risk: ${summary.overallRisk}`,
    `Resolved dependencies: ${summary.totalDependencies}`,
    `Unique CVEs: ${summary.uniqueCves}`,
    `Verified upgrade targets: ${summary.verifiedUpgradeTargets}`,
  ].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    showStatus("Executive summary copied to the clipboard.", "");
  } catch {
    showStatus("Clipboard access was unavailable. Download the report instead.", "error");
  }
}

function showStatus(message, kind = "") {
  status.hidden = !message;
  status.className = `status ${kind}`.trim();
  status.textContent = message;
}

function renderFinding(finding) {
  const severity = finding.severity?.label?.toLowerCase() ?? "unknown";
  const cve = finding.aliases?.find((alias) => alias.startsWith("CVE-"));
  const identifier = cve || finding.id;
  const references = (finding.references ?? []).map((url) =>
    `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">Advisory ↗</a>`).join("");
  const fixed = finding.fixedVersions?.length
    ? `Stable fixed: ${escapeHtml(finding.fixedVersions.join(", "))}`
    : "No fixed version listed by OSV";
  return `<article class="finding">
    <div class="finding-top">
      <span class="coordinate">${escapeHtml(finding.dependency.groupId)}:${escapeHtml(finding.dependency.artifactId)}:${escapeHtml(finding.dependency.version)}</span>
      <span class="pill ${escapeHtml(severity)}">${escapeHtml(finding.severity?.label ?? "Unknown")}${finding.severity?.score !== null ? ` · ${escapeHtml(finding.severity.score)}` : ""}</span>
    </div>
    <p>${escapeHtml(finding.summary)}</p>
    <div class="finding-meta"><span>${escapeHtml(identifier)}</span><span>${escapeHtml(finding.dependency.scope)} scope</span><span>${fixed}</span>${references}</div>
  </article>`;
}

function renderCveTriage(triage) {
  const severityCards = ["Critical", "High", "Medium", "Low", "Unknown"]
    .map((label) => `<div><strong>${escapeHtml(triage.severityCounts[label] ?? 0)}</strong><span>${label}</span></div>`).join("");
  const records = (triage.records ?? []).map((record) => `
    <article class="cve-record">
      <div><span class="cve-id">${escapeHtml(record.cve)}</span><p>${escapeHtml(record.groupId)}:${escapeHtml(record.artifactId)}:${escapeHtml(record.currentVersion)}</p></div>
      <div><span class="cve-severity ${escapeHtml(record.severity.toLowerCase())}">${escapeHtml(record.severity)}</span><span>${escapeHtml(record.status)}</span></div>
      <div><strong>${record.targetVersion ? `${escapeHtml(record.currentVersion)} → ${escapeHtml(record.targetVersion)}` : "No verified target"}</strong><span>${escapeHtml(record.directOrTransitive)} · ${escapeHtml(record.affectedModules.join(", "))}</span></div>
    </article>`).join("");
  return `
    <div class="results-heading"><h3>CVE-first triage</h3><span>${escapeHtml(triage.uniqueCves)} unique CVE${triage.uniqueCves === 1 ? "" : "s"} · priority-ranked</span></div>
    <div class="cve-triage">
      <div class="cve-metrics">${severityCards}</div>
      <div class="cve-summary"><strong>${escapeHtml(triage.upgradeRecommended)}</strong> upgrade recommended · <strong>${escapeHtml(triage.manualReview)}</strong> manual review</div>
      ${records || `<div class="empty-state">No known CVE was returned by OSV for the resolved dependency versions.</div>`}
    </div>`;
}

function renderModuleInventory(moduleInventory) {
  const modules = moduleInventory?.modules ?? [];
  const rows = modules.map((module) => `
    <tr>
      <td><code>${escapeHtml(module.pom)}</code></td>
      <td>${escapeHtml(module.groupId)}:${escapeHtml(module.artifactId)}:${escapeHtml(module.version)}</td>
      <td>${escapeHtml(Object.values(module.javaVersions ?? {}).join(", ") || "Not declared")}</td>
      <td>${escapeHtml(module.profiles?.map(({ id }) => id).join(", ") || "None")}</td>
      <td>${escapeHtml(module.dependencies?.length ?? 0)} declared · ${escapeHtml(module.managedDependencies?.length ?? 0)} managed</td>
    </tr>`).join("");
  return `
    <div class="results-heading"><h3>Maven module inventory</h3><span>${modules.length} POM${modules.length === 1 ? "" : "s"} · declared configuration</span></div>
    <div class="dependency-table-wrap"><table class="dependency-table module-inventory-table">
      <thead><tr><th>POM</th><th>Coordinates</th><th>Java settings</th><th>Profiles</th><th>Dependencies</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5">No POM inventory was returned.</td></tr>`}</tbody>
    </table></div>`;
}

function renderDependencyInventory(dependencyInventory) {
  const artifacts = dependencyInventory ?? [];
  const rows = artifacts.map((artifact) => `
    <tr>
      <td><code>${escapeHtml(artifact.groupId)}:${escapeHtml(artifact.artifactId)}</code></td>
      <td>${escapeHtml(artifact.selectedVersions.join(", ") || "None")}</td>
      <td>${escapeHtml(artifact.observedVersions.join(", ") || "None")}</td>
      <td>${artifact.conflict ? "Conflict" : "No conflict"}${artifact.versionSkewAcrossModules ? " · version skew" : ""}</td>
      <td>${escapeHtml(artifact.moduleVersions.map(({ module, selectedVersions }) =>
        `${module}: ${selectedVersions.join(", ") || "none"}`).join(" · "))}</td>
    </tr>`).join("");
  return `
    <div class="results-heading"><h3>Consolidated dependency inventory</h3><span>${artifacts.length} artifacts · selected and observed versions</span></div>
    <div class="dependency-table-wrap"><table class="dependency-table inventory-table">
      <thead><tr><th>Artifact</th><th>Selected versions</th><th>Observed versions</th><th>Conflict status</th><th>Module versions</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5">No consolidated dependency inventory was returned.</td></tr>`}</tbody>
    </table></div>`;
}

function renderNextVersionPlan(nextVersionPlan) {
  const entries = nextVersionPlan?.entries ?? [];
  const rows = entries.map((entry) => {
    const target = entry.nextVersion
      ? `${escapeHtml(entry.nextCoordinate)}:${escapeHtml(entry.nextVersion)}`
      : "Unknown";
    const sourceReferences = entry.sourceReferences?.length
      ? entry.sourceReferences.map(({ file, lineStart, lineEnd, symbol }) =>
        `${escapeHtml(file)}:${lineStart}-${lineEnd} (${escapeHtml(symbol)})`).join("<br>")
      : "No Java reference found";
    return `
      <article class="next-version-entry">
        <div><span class="next-coordinate">${escapeHtml(entry.coordinate)}:${escapeHtml(entry.currentVersion)}</span><p>${target}</p></div>
        <div><span class="next-status ${escapeHtml(entry.status)}">${escapeHtml(entry.status)}</span><span>${escapeHtml(entry.migrationType)}</span></div>
        <div><strong>${escapeHtml(entry.nextStep)}</strong><p>${sourceReferences}</p></div>
      </article>`;
  }).join("");
  const summary = nextVersionPlan?.summary ?? {};
  return `
    <div class="results-heading"><h3>Next usable version plan</h3><span>${escapeHtml(summary.agentEligible ?? 0)} agent eligible · ${escapeHtml(summary.awaitingHumanApproval ?? 0)} approval required · ${escapeHtml(summary.leaveForNow ?? 0)} leave for now</span></div>
    <div class="next-version-panel">${rows || `<div class="empty-state">No next-version decisions were produced.</div>`}</div>`;
}

function renderRecommendation(item) {
  const version = item.suggestedVersion
    ? `${escapeHtml(item.coordinate)}:${escapeHtml(item.suggestedVersion)}`
    : "No stable fixed version identified";
  return `<article class="recommendation">
    <div><strong>${escapeHtml(item.coordinate)}:${escapeHtml(item.currentVersion)}</strong><p>${escapeHtml(item.basis)}</p></div>
    <div class="version-target">${version}</div>
  </article>`;
}

function renderMigrationPlan(plan) {
  const records = plan?.migrationRecords ?? [];
  const recordMarkup = records.map((record) => `
    <article class="migration-record">
      <div><strong>${escapeHtml(record.groupId)}:${escapeHtml(record.artifactId)}</strong>
        <p>${escapeHtml(record.oldVersion)} → ${escapeHtml(record.newVersion)} · ${escapeHtml(record.directOrTransitive)}</p></div>
      <div><span class="migration-risk ${escapeHtml(record.risk)}">${escapeHtml(record.risk)}</span>
        <span>${escapeHtml(record.cve.length ? record.cve.join(", ") : "No CVE alias returned")}</span></div>
    </article>`).join("");
  return `
    <div class="results-heading"><h3>Migration workflow</h3><span>Machine-readable plan · evidence-led</span></div>
    <div class="migration-panel">
      <div class="migration-summary">
        <span><strong>${records.length}</strong> upgrade records</span>
        <span><strong>${escapeHtml(plan.apiChangeManifest.status)}</strong> API manifest</span>
        <span><strong>${escapeHtml(plan.affectedCode.status)}</strong> affected-code discovery</span>
        <span><strong>${escapeHtml(plan.validation.status)}</strong> validation</span>
      </div>
      ${recordMarkup || `<div class="empty-state">No verified upgrade target was returned for this analysis.</div>`}
      <div class="migration-actions">
        <button id="download-migration-plan" type="button">Download migration plan JSON</button>
        <span>API diffs and OpenRewrite usages remain pending until their tools run.</span>
      </div>
      <div class="report-actions">
        <div><strong>Detailed developer report</strong><p>Share a clear, print-ready report with scope, CVE evidence, targets, workflow status, limitations, and recommended actions.</p></div>
        <div>
          <button id="open-detailed-report" type="button">Open report / Print PDF</button>
          <button id="download-report-markdown" type="button">Download Markdown</button>
          <button id="download-report-json" type="button">Download JSON</button>
          <button id="copy-report-summary" type="button">Copy summary</button>
        </div>
      </div>
    </div>`;
}

function downloadMigrationPlan() {
  const blob = new Blob([JSON.stringify(activeReport.migrationPlan, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "evolvo-migration-plan.json";
  link.click();
  URL.revokeObjectURL(url);
}

function renderRelocation(item) {
  return `<article class="recommendation">
    <div><strong>${escapeHtml(item.from)}</strong><p>Maven reports this artifact as relocated.</p></div>
    <div class="version-target">→ ${escapeHtml(item.to)}</div>
  </article>`;
}

function renderDependency(dependency, index) {
  const lifecycle = dependency.lifecycle ?? {};
  const latestStable = lifecycle.latestStable;
  const maintenance = lifecycle.maintenance?.status ?? "Unknown";
  const vulnerabilityText = dependency.vulnerabilities?.length
    ? dependency.vulnerabilities.map(({ id, severity }) => `${id} (${severity})`).join(", ")
    : "None found";
  const relocation = dependency.relocation
    ? `<a href="https://mvnrepository.com/artifact/${encodeURIComponent(dependency.relocation.to.split(":")[0])}/${encodeURIComponent(dependency.relocation.to.split(":")[1])}" target="_blank" rel="noreferrer">${escapeHtml(dependency.relocation.role)} → ${escapeHtml(dependency.relocation.to)}</a>`
    : "None detected";
  const paths = dependency.paths ?? [];
  const pathMarkup = paths.length
    ? `<details class="dependency-path"><summary>${paths.length} path${paths.length === 1 ? "" : "s"}</summary><ul>${paths.map((path) => `<li>${escapeHtml(path)}</li>`).join("")}</ul></details>`
    : "";
  const artifactUrl = `https://mvnrepository.com/artifact/${encodeURIComponent(dependency.groupId)}/${encodeURIComponent(dependency.artifactId)}`;
  const level = dependency.kind === "Direct" ? "Direct" : `Transitive · level ${dependency.depth}`;
  const searchable = [
    dependency.groupId, dependency.artifactId, dependency.version, dependency.kind,
    dependency.scope, dependency.versionStatus, vulnerabilityText,
    dependency.relocation?.from, dependency.relocation?.to, ...paths,
    maintenance, lifecycle.catalogRelationship?.to?.groupId, lifecycle.catalogRelationship?.to?.artifactId,
    lifecycle.pomRelocation?.chain?.map(({ to }) => to).join(" "),
  ].filter(Boolean).join(" ").toLowerCase();
  const stableYears = (lifecycle.stableReleaseYears ?? []).join(",");
  const maintenanceState = maintenance === "Actively maintained" ? "maintained" : "needs-review";
  const releaseSummary = latestStable
    ? `${escapeHtml(latestStable.version)}<span class="artifact-type">${latestStable.publishedAt ? escapeHtml(latestStable.publishedAt.slice(0, 10)) : lifecycle.metadataFallback ? "Version-order fallback · date unavailable" : "Date unavailable"}</span>`
    : "Unavailable";
  const successor = lifecycle.catalogRelationship
    ? `<span class="successor-label">Catalog-reported relocation</span><span class="artifact-type">${escapeHtml(lifecycle.catalogRelationship.to.groupId)}:${escapeHtml(lifecycle.catalogRelationship.to.artifactId)}</span>`
    : lifecycle.pomRelocation?.chain?.length
      ? `<span class="successor-label">POM relocation</span><span class="artifact-type">${escapeHtml(lifecycle.pomRelocation.effective?.groupId)}:${escapeHtml(lifecycle.pomRelocation.effective?.artifactId)}</span>`
      : lifecycle.catalogRelationshipError
        ? `<span class="artifact-type">Catalog unavailable</span>`
        : "None identified";

  return `<tr data-kind="${escapeHtml(dependency.kind.toLowerCase())}"
      data-stability="${escapeHtml(dependency.versionStatus.toLowerCase())}"
      data-vulnerable="${dependency.vulnerabilities?.length ? "yes" : "no"}"
      data-maintenance-state="${maintenanceState}"
      data-years="${escapeHtml(stableYears)}"
      data-search="${escapeHtml(searchable)}">
    <td class="row-number">${index + 1}</td>
    <td><span class="dependency-kind ${dependency.kind === "Direct" ? "direct" : "transitive"}">${escapeHtml(level)}</span>${pathMarkup}</td>
    <td><a class="table-coordinate" href="${artifactUrl}" target="_blank" rel="noreferrer">${escapeHtml(dependency.groupId)}:${escapeHtml(dependency.artifactId)}</a><span class="artifact-type">${escapeHtml(dependency.type ?? "jar")}${dependency.classifier ? ` · ${escapeHtml(dependency.classifier)}` : ""}</span></td>
    <td><code class="resolved-version">${escapeHtml(dependency.version)}</code></td>
    <td><span class="stability ${dependency.versionStatus === "Stable" ? "stable" : "prerelease"}">${escapeHtml(dependency.versionStatus)}</span></td>
    <td>${escapeHtml((dependency.scopes ?? [dependency.scope]).filter(Boolean).join(", "))}</td>
    <td class="${dependency.vulnerabilities?.length ? "vulnerable-cell" : "safe-cell"}">${escapeHtml(vulnerabilityText)}</td>
    <td class="relocation-cell">${relocation}</td>
    <td>${releaseSummary}</td>
    <td><span class="maintenance-status ${escapeHtml(maintenance.toLowerCase().replaceAll(" ", "-"))}">${escapeHtml(maintenance)}</span></td>
    <td>${successor}</td>
    <td><button class="details-button" type="button" data-artifact-index="${index}">Details</button></td>
  </tr>`;
}

function filterDependencies() {
  const query = document.querySelector("#dependency-search").value.trim().toLowerCase();
  const kind = document.querySelector("#dependency-kind-filter").value;
  const stability = document.querySelector("#dependency-stability-filter").value;
  const vulnerable = document.querySelector("#dependency-vulnerable-filter").value;
  const year = document.querySelector("#dependency-year-filter").value;
  const maintenance = document.querySelector("#dependency-maintenance-filter").value;
  let visible = 0;
  for (const row of document.querySelectorAll("#dependency-rows tr")) {
    const matches = (!query || row.dataset.search.includes(query))
      && (!kind || row.dataset.kind === kind)
      && (!stability || row.dataset.stability === stability)
      && (!vulnerable || row.dataset.vulnerable === vulnerable)
      && (!maintenance || row.dataset.maintenanceState === maintenance)
      && (!year || row.dataset.years.split(",").includes(year));
    row.hidden = !matches;
    if (matches) visible += 1;
  }
  document.querySelector("#dependency-result-count").textContent = `${visible} shown`;
}

function addChatMessage(role, text, sources = []) {
  const message = document.createElement("article");
  message.className = `chat-message ${role}`;
  const label = document.createElement("strong");
  label.textContent = role === "assistant" ? "Evolvo" : "You";
  const content = document.createElement("p");
  content.textContent = text;
  message.append(label, content);
  if (sources.length) {
    const sourceList = document.createElement("div");
    sourceList.className = "chat-sources";
    for (const source of sources) {
      if (!source.url?.startsWith("https://")) continue;
      const link = document.createElement("a");
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = `${source.label ?? "Source"} ↗`;
      sourceList.append(link);
    }
    if (sourceList.childElementCount) message.append(sourceList);
  }
  document.querySelector("#chat-messages").append(message);
  message.scrollIntoView({ block: "nearest" });
}

function renderReleaseRows(releases, year = "") {
  const filtered = (releases ?? []).filter((release) =>
    !year || (release.publishedAt && new Date(release.publishedAt).getUTCFullYear() === Number(year)),
  ).sort((left, right) =>
    (Date.parse(right.publishedAt ?? "") || 0) - (Date.parse(left.publishedAt ?? "") || 0)
      || String(right.version).localeCompare(String(left.version), undefined, { numeric: true }),
  );
  const rows = filtered.slice(0, 50).map((release) => `<tr>
    <td><code>${escapeHtml(release.version)}</code></td>
    <td>${escapeHtml(release.publishedAt?.slice(0, 10) ?? "Date unavailable")}</td>
    <td>${release.stability?.stable ? "Stable" : escapeHtml(release.stability?.label ?? "Unknown")}</td>
    <td>${release.source?.startsWith("https://") ? `<a href="${escapeHtml(release.source)}" target="_blank" rel="noreferrer">Maven Central ↗</a>` : ""}</td>
  </tr>`).join("");
  return rows || `<tr><td colspan="4">No dated releases are available for this selection.</td></tr>`;
}

function showArtifactDetails(dependency) {
  const lifecycle = dependency.lifecycle ?? {};
  const releases = lifecycle.history ?? [];
  const years = [...new Set(releases.map(({ publishedAt }) =>
    publishedAt ? new Date(publishedAt).getUTCFullYear() : null,
  ).filter(Boolean))].sort((a, b) => b - a);
  const releaseYears = years.map((year) => `<option value="${year}">${year}</option>`).join("");
  const relocationChain = lifecycle.pomRelocation?.chain?.length
    ? lifecycle.pomRelocation.chain.map(({ from, to }) => `<li><code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code></li>`).join("")
    : "<li>No relocation declared in the resolved Maven POM.</li>";
  const catalogRelationship = lifecycle.catalogRelationship;
  const catalogRelationshipMarkup = catalogRelationship
    ? `<p><strong>${escapeHtml(catalogRelationship.relation)}:</strong> <code>${escapeHtml(catalogRelationship.to.groupId)}:${escapeHtml(catalogRelationship.to.artifactId)}</code></p>
      <p>${escapeHtml(catalogRelationship.note)}</p>
      ${catalogRelationship.source?.startsWith("https://") ? `<a href="${escapeHtml(catalogRelationship.source)}" target="_blank" rel="noreferrer">Catalog evidence ↗</a>` : ""}
      <p>Latest stable: ${escapeHtml(catalogRelationship.latestStable?.version ?? "Unavailable")}${catalogRelationship.latestStable?.publishedAt ? ` · ${escapeHtml(catalogRelationship.latestStable.publishedAt.slice(0, 10))}` : catalogRelationship.latestStable ? " · publication date unavailable" : ""}</p>
      ${catalogRelationship.metadataFallback ? "<p class=\"evidence-line\">Maven Central’s metadata lists versions but does not provide per-release dates.</p>" : ""}
      ${catalogRelationship.metadataError ? `<p class="evidence-line">Release lookup: ${escapeHtml(catalogRelationship.metadataError)}</p>` : ""}`
    : lifecycle.catalogRelationshipError
      ? "<p>Catalog relationship unavailable.</p>"
      : "<p>No catalog-reported relocation was identified.</p>";
  const maintenance = lifecycle.maintenance ?? {};
  const scm = lifecycle.scm ?? {};
  const dialog = document.querySelector("#artifact-dialog");
  document.querySelector("#artifact-dialog-content").innerHTML = `
    <div class="detail-heading"><div><div class="section-kicker">ARTIFACT DETAILS</div><h2>${escapeHtml(dependency.groupId)}:${escapeHtml(dependency.artifactId)}</h2></div>
      <button class="dialog-close" type="button" aria-label="Close details">Close</button></div>
    <div class="detail-grid">
      <section><h3>Resolved version</h3><p><code>${escapeHtml(dependency.version)}</code> · ${escapeHtml(dependency.versionStatus)}</p><p>${dependency.kind === "Direct" ? "Direct dependency" : `Transitive · level ${escapeHtml(dependency.depth)}`} · ${(dependency.scopes ?? []).map(escapeHtml).join(", ")}</p></section>
      <section><h3>Latest releases</h3><p>Latest stable${lifecycle.metadataFallback ? " by Maven version ordering" : ""}: <code>${escapeHtml(lifecycle.latestStable?.version ?? "Unavailable")}</code> · ${escapeHtml(lifecycle.latestStable?.publishedAt?.slice(0, 10) ?? "date unavailable")}</p>
        <p>Latest published${lifecycle.metadataFallback ? " listed by Maven version ordering" : ""}: <code>${escapeHtml(lifecycle.latestPublished?.version ?? "Unavailable")}</code> · ${escapeHtml(lifecycle.latestPublished?.publishedAt?.slice(0, 10) ?? "date unavailable")}</p>
        <p>${lifecycle.truncated ? "Release history is truncated by the source API." : `${releases.length} release records retrieved.`}</p>
          ${lifecycle.metadataFallback ? "<p class=\"evidence-line\">Maven Central did not provide dated version records; dates are unavailable for this release history.</p>" : ""}</section>
      <section><h3>Maintenance evidence</h3><p><span class="maintenance-status">${escapeHtml(maintenance.status ?? "Unknown")}</span></p><p>${escapeHtml(maintenance.reason ?? "No reliable evidence available.")}</p>
        ${(maintenance.evidence ?? []).map((item) => `<p class="evidence-line">${escapeHtml(item)}</p>`).join("")}
        ${maintenance.error ? `<p class="evidence-line">Repository metadata: ${escapeHtml(maintenance.error)}</p>` : ""}
        ${scm.url?.startsWith("https://") ? `<a href="${escapeHtml(scm.url)}" target="_blank" rel="noreferrer">Upstream project ↗</a>` : ""}</section>
      <section><h3>Artifact relationships</h3><ul>${relocationChain}</ul>${catalogRelationshipMarkup}
        ${lifecycle.catalogRelationshipError ? `<p class="evidence-line">Maven Repository lookup unavailable: ${escapeHtml(lifecycle.catalogRelationshipError)}</p>${lifecycle.catalogSourceUrl ? `<a href="${escapeHtml(lifecycle.catalogSourceUrl)}" target="_blank" rel="noreferrer">Open catalog artifact page ↗</a>` : ""}` : ""}
      </section>
    </div>
    <div class="results-heading"><h3>Release history</h3><label class="year-filter-label">Published year<select id="artifact-release-year"><option value="">All years</option>${releaseYears}</select></label></div>
    <div class="release-table-wrap"><table class="release-table"><thead><tr><th>Version</th><th>Published</th><th>Classification</th><th>Source</th></tr></thead><tbody id="artifact-release-rows">${renderReleaseRows(releases)}</tbody></table></div>
    <p class="data-provenance">Release records: ${escapeHtml(lifecycle.source ?? "Maven Central Search API")}. Retrieved ${escapeHtml(lifecycle.retrievedAt ?? "time unavailable")}. ${lifecycle.error ? `Metadata note: ${escapeHtml(lifecycle.error)}` : ""}</p>`;
  dialog.showModal();
  dialog.querySelector(".dialog-close").addEventListener("click", () => dialog.close());
  dialog.querySelector("#artifact-release-year").addEventListener("change", (event) => {
    document.querySelector("#artifact-release-rows").innerHTML = renderReleaseRows(releases, event.target.value);
  });
}

function renderReport(report) {
  activeReport = report;
  chatHistory = [];
  const recommendations = report.recommendations ?? [];
  const findings = report.findings ?? [];
  const relocations = report.relocations ?? [];
  const dependencies = [...(report.dependencies ?? [])].sort((left, right) =>
    left.depth - right.depth
      || left.groupId.localeCompare(right.groupId)
      || left.artifactId.localeCompare(right.artifactId)
      || left.version.localeCompare(right.version, undefined, { numeric: true }),
  );
  const releaseYears = [...new Set(dependencies.flatMap(({ lifecycle }) => lifecycle?.stableReleaseYears ?? []))]
    .sort((a, b) => b - a);
  results.innerHTML = `
    <div class="summary-row">
      <div><div class="section-kicker">ANALYSIS COMPLETE</div><h2>Full dependency inventory</h2></div>
      <div class="project-label">${escapeHtml(report.project)}</div>
    </div>
    <div class="metrics inventory-metrics">
      <div class="metric"><strong>${escapeHtml(report.dependencyCount)}</strong><span>Unique resolved artifacts</span></div>
      <div class="metric"><strong>${escapeHtml(report.directDependencyCount ?? 0)}</strong><span>Direct dependencies</span></div>
      <div class="metric"><strong>${escapeHtml(report.transitiveDependencyCount ?? 0)}</strong><span>Transitive dependencies</span></div>
      <div class="metric"><strong>${escapeHtml(report.stableDependencyCount ?? 0)} / ${escapeHtml(report.preReleaseDependencyCount ?? 0)}</strong><span>Stable / pre-release</span></div>
    </div>
    <div class="inventory-note">Release dates come from Maven Central. “Stable” means the version is not classified as a pre-release; it does not establish support, compatibility, or security. Maven POM relocations and catalog-reported relationships are shown separately.</div>
    ${report.metadataWarnings?.length ? `<div class="inventory-note warning-note">${report.metadataWarnings.map(escapeHtml).join("<br>")}</div>` : ""}
    ${report.moduleInventory ? renderModuleInventory(report.moduleInventory) : ""}
    ${report.dependencyInventory ? renderDependencyInventory(report.dependencyInventory) : ""}
    ${report.migrationPlan?.nextVersionPlan ? renderNextVersionPlan(report.migrationPlan.nextVersionPlan) : ""}
    <div class="results-heading"><h3>All dependencies</h3><span>Direct and transitive · resolved Maven coordinates</span></div>
    <div class="dependency-filters">
      <label class="filter-search">Search artifacts, versions, paths<input id="dependency-search" type="search" placeholder="e.g. httpcore, 4.5.14, org.apache"></label>
      <label>Dependency level<select id="dependency-kind-filter"><option value="">All levels</option><option value="direct">Direct</option><option value="transitive">Transitive</option></select></label>
      <label>Release status<select id="dependency-stability-filter"><option value="">All versions</option><option value="stable">Stable</option><option value="pre-release">Pre-release</option></select></label>
      <label>Vulnerabilities<select id="dependency-vulnerable-filter"><option value="">All dependencies</option><option value="yes">With findings</option><option value="no">No findings</option></select></label>
      <label>Stable release year<select id="dependency-year-filter"><option value="">All years</option>${releaseYears.map((year) => `<option value="${year}">${year}</option>`).join("")}</select></label>
      <label>Maintenance<select id="dependency-maintenance-filter"><option value="">All statuses</option><option value="maintained">Actively maintained</option><option value="needs-review">Needs review / unknown</option></select></label>
      <span id="dependency-result-count" class="dependency-result-count">${dependencies.length} shown</span>
    </div>
    ${dependencies.length ? `<div class="dependency-table-wrap"><table class="dependency-table">
      <thead><tr><th>#</th><th>Level</th><th>Artifact</th><th>Resolved version</th><th>Release status</th><th>Scope</th><th>OSV findings</th><th>POM relocation</th><th>Latest stable</th><th>Maintenance</th><th>Catalog relation</th><th>Details</th></tr></thead>
      <tbody id="dependency-rows">${dependencies.map((dependency, index) => renderDependency(dependency, index)).join("")}</tbody>
    </table></div>` : `<div class="empty-state">Maven did not resolve any dependencies for this project.</div>`}
    <div class="results-heading"><h3>Relocation summary</h3><span>Maven relocation notices</span></div>
    ${relocations.length ? `<div class="recommendation-list">${relocations.map(renderRelocation).join("")}</div>` : `<div class="empty-state">Maven reported no relocated artifacts for this dependency tree.</div>`}
    ${report.migrationPlan?.cveTriage ? renderCveTriage(report.migrationPlan.cveTriage) : ""}
    <div class="results-heading"><h3>Vulnerability findings</h3><span>OSV advisory data · ${findings.length} finding${findings.length === 1 ? "" : "s"}</span></div>
    ${findings.length ? `<div class="finding-list">${findings.map(renderFinding).join("")}</div>` : `<div class="empty-state">No known vulnerabilities were returned by OSV for the resolved dependency versions.</div>`}
    ${recommendations.length ? `<div class="results-heading"><h3>Stable upgrade recommendations</h3><span>Check compatibility before upgrading</span></div><div class="recommendation-list">${recommendations.map(renderRecommendation).join("")}</div>` : ""}
    ${report.migrationPlan ? renderMigrationPlan(report.migrationPlan) : ""}`;
  results.insertAdjacentHTML("beforeend", `
    <section class="assistant-panel" aria-labelledby="assistant-heading">
      <div class="section-kicker">GROUNDED PROJECT ASSISTANT</div><h3 id="assistant-heading">Ask Evolvo</h3>
      <p>Ask about an artifact’s releases, a stable version from a particular year, maintenance evidence, catalog relationships, or OSV findings. Answers use this analysis and link to available sources.</p>
      <div id="chat-messages" class="chat-messages" aria-live="polite"></div>
      <form id="chat-form" class="chat-form"><label class="visually-hidden" for="chat-question">Ask about this dependency report</label>
        <input id="chat-question" name="question" maxlength="1500" required placeholder="e.g. What was httpcore’s latest stable release in 2022?">
        <button id="chat-submit" type="submit">Ask Evolvo</button></form>
      <div class="assistant-mode">${report.reportId ? "This conversation is tied to this report." : "Report context unavailable."} Answers can only be as complete as retrieved source data.</div>
    </section>
    <dialog id="artifact-dialog" class="artifact-dialog"><div id="artifact-dialog-content"></div></dialog>`);
  results.hidden = false;
  for (const selector of ["#dependency-search", "#dependency-kind-filter", "#dependency-stability-filter", "#dependency-vulnerable-filter", "#dependency-year-filter", "#dependency-maintenance-filter"]) {
    document.querySelector(selector).addEventListener("input", filterDependencies);
    document.querySelector(selector).addEventListener("change", filterDependencies);
  }
  document.querySelector("#dependency-rows")?.addEventListener("click", (event) => {
    const buttonElement = event.target.closest("[data-artifact-index]");
    if (buttonElement) showArtifactDetails(dependencies[Number(buttonElement.dataset.artifactIndex)]);
  });
  document.querySelector("#download-migration-plan")?.addEventListener("click", downloadMigrationPlan);
  document.querySelector("#open-detailed-report")?.addEventListener("click", openDetailedReport);
  document.querySelector("#download-report-markdown")?.addEventListener("click", () => downloadDetailedReport("markdown"));
  document.querySelector("#download-report-json")?.addEventListener("click", () => downloadDetailedReport("json"));
  document.querySelector("#copy-report-summary")?.addEventListener("click", copyExecutiveSummary);
  addChatMessage("assistant", "I’m ready to answer questions about this report. Ask for an artifact by name or coordinate.");
  document.querySelector("#chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const questionInput = document.querySelector("#chat-question");
    const submit = document.querySelector("#chat-submit");
    const question = questionInput.value.trim();
    if (!question) return;
    questionInput.value = "";
    chatHistory.push({ role: "user", content: question });
    addChatMessage("user", question);
    submit.disabled = true;
    submit.textContent = "Thinking…";
    try {
      const response = await fetch("/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reportId: activeReport.reportId, question, history: chatHistory.slice(-8) }),
      });
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error || `Assistant request failed (${response.status}).`);
      chatHistory.push({ role: "assistant", content: answer.answer });
      addChatMessage("assistant", answer.answer, answer.sources);
    } catch (error) {
      addChatMessage("assistant", error.message || "The assistant request failed.");
    } finally {
      submit.disabled = false;
      submit.textContent = "Ask Evolvo";
    }
  });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  results.hidden = true;
  button.disabled = true;
  button.querySelector("span:first-child").textContent = "Analyzing…";
  showStatus("Downloading the public repository, resolving the Maven dependency tree, and checking OSV advisories. This may take a few minutes.", "loading");
  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pomUrl: input.value.trim() }),
    });

    const report = await response.json();
    if (!response.ok) throw new Error(report.error || `Analysis failed (${response.status}).`);
    renderReport(report);
    showStatus("");
  } catch (error) {
    showStatus(error.message || "The analysis failed. Please try again.", "error");
  } finally {
    button.disabled = false;
    button.querySelector("span:first-child").textContent = "Analyze project";
  }
});

async function analyzeCoordinate(coordinate) {
  results.hidden = true;
  coordinateButton.disabled = true;
  coordinateButton.querySelector("span:first-child").textContent = "Analyzing…";
  showStatus("Checking the Maven coordinate against OSV and Maven Central.", "loading");
  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ coordinate }),
    });
    const report = await response.json();
    if (!response.ok) throw new Error(report.error || `Analysis failed (${response.status}).`);
    renderReport(report);
    showStatus("");
  } catch (error) {
    showStatus(error.message || "Coordinate analysis failed.", "error");
  } finally {
    coordinateButton.disabled = false;
    coordinateButton.querySelector("span:first-child").textContent = "Analyze coordinate";
  }
}

coordinateForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  await analyzeCoordinate(coordinateInput.value.trim());
});

const initialCoordinate = new URLSearchParams(window.location.search).get("coordinate");
if (initialCoordinate) {
  coordinateInput.value = initialCoordinate;
  window.setTimeout(() => analyzeCoordinate(initialCoordinate), 0);
}
import { buildDetailedReport, detailedReportHtml, detailedReportMarkdown } from "./report.mjs";

