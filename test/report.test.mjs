import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDetailedReport,
  detailedReportHtml,
  detailedReportMarkdown,
} from "../public/report.mjs";

test("builds an industry-style detailed report with scope and limitations", () => {
  const report = {
    project: "owner/repository",
    dependencyCount: 10,
    vulnerableDependencyCount: 2,
    affectedModules: ["module-a/pom.xml"],
    moduleInventory: {
      moduleCount: 1,
      modules: [{
        pom: "module-a/pom.xml",
        groupId: "org.example",
        artifactId: "demo",
        version: "1.0",
        javaVersions: { "java.version": "17" },
        profiles: [{ id: "integration", activeByDefault: true }],
      }],
    },
    dependencyInventory: [{
      groupId: "org.example",
      artifactId: "core",
      selectedVersions: ["1.0"],
      observedVersions: ["1.0"],
      conflict: false,
      versionSkewAcrossModules: false,
    }],
    analyzedAt: "2026-01-01T00:00:00.000Z",
    migrationPlan: {
      generatedAt: "2026-01-01T00:00:00.000Z",
      scanMode: "repository",
      scanSummary: {
        affectedModules: ["module-a/pom.xml"],
        scannedModuleCount: 1,
        failedModuleCount: 0,
      },
      cveTriage: {
        uniqueCves: 1,
        severityCounts: { Critical: 1, High: 0, Medium: 0, Low: 0, Unknown: 0 },
        records: [{
          cve: "CVE-2026-1234",
          advisoryId: "GHSA-example",
          severity: "Critical",
          groupId: "org.example",
          artifactId: "core",
          currentVersion: "1.0",
          targetVersion: "1.1",
          targetVerified: true,
          directOrTransitive: "direct",
          affectedModules: ["module-a/pom.xml"],
          dependencyPaths: ["demo → core"],
          status: "upgrade-recommended",
          requiresHumanApproval: false,
        }],
      },
      migrationRecords: [{
        groupId: "org.example",
        artifactId: "core",
        oldVersion: "1.0",
        newVersion: "1.1",
        directOrTransitive: "direct",
        cve: ["CVE-2026-1234"],
        affectedModules: ["module-a/pom.xml"],
        dependencyPath: ["demo → core"],
        risk: "version-bump",
        requiresHumanApproval: false,
        targetVerified: true,
        targetMetadataVerified: true,
      }],
      apiChangeManifest: { status: "pending" },
      affectedCode: { status: "pending" },
      deterministicChanges: { status: "pending" },
      aiFallback: { status: "not-needed" },
      validation: { status: "pending" },
      pullRequest: { status: "pending", requiresHumanApproval: false },
    },
  };

  const detailed = buildDetailedReport(report);
  assert.equal(detailed.executiveSummary.overallRisk, "Critical");
  assert.equal(detailed.executiveSummary.uniqueCves, 1);
  assert.equal(detailed.cveFindings[0].cve, "CVE-2026-1234");
  assert.equal(detailed.scope.affectedModules[0], "module-a/pom.xml");
  assert.equal(detailed.moduleInventory.modules[0].artifactId, "demo");
  assert.equal(detailed.dependencyInventory[0].artifactId, "core");
  assert.ok(detailed.evidenceLimitations.some((item) => item.includes("compatibility")));

  const markdown = detailedReportMarkdown(report);
  assert.match(markdown, /# Evolvo Dependency Risk and Migration Report/);
  assert.match(markdown, /CVE-2026-1234/);
  assert.match(markdown, /Evidence Limitations/);
  assert.match(markdown, /Maven Module Inventory/);
  assert.match(markdown, /Consolidated Dependency Inventory/);

  const html = detailedReportHtml(report);
  assert.match(html, /Print \/ Save as PDF/);
  assert.match(html, /CVE-2026-1234/);
  assert.match(html, /Maven module inventory/);
});
