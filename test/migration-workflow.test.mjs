import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCveTriage,
  buildMigrationPlan,
  buildMigrationRecord,
  isMajorUpgrade,
} from "../lib/migration-workflow.mjs";

test("builds machine-readable records for direct and transitive upgrades", () => {
  const report = {
    project: "owner/repository/module/pom.xml",
    affectedModules: ["module/pom.xml"],
    analyzedAt: "2026-01-01T00:00:00.000Z",
    dependencies: [
      {
        groupId: "org.example",
        artifactId: "core",
        version: "1.2.0",
        kind: "Direct",
        paths: ["org.example:demo:1.0 → org.example:core:1.2.0"],
      },
      {
        groupId: "org.example",
        artifactId: "shared",
        version: "2.0.0",
        kind: "Transitive",
        paths: ["org.example:demo:1.0 → org.example:core:1.2.0 → org.example:shared:2.0.0"],
      },
    ],
    findings: [{
      id: "OSV-1",
      aliases: ["CVE-2026-1234"],
      dependency: { groupId: "org.example", artifactId: "core", version: "1.2.0" },
    }],
    recommendations: [{
      coordinate: "org.example:core",
      currentVersion: "1.2.0",
      suggestedVersion: "1.3.0",
      basis: "Stable fixed version reported by OSV; no OSV advisories matched this version.",
      metadataChecked: true,
    }],
  };

  const record = buildMigrationRecord(report.recommendations[0], report);
  assert.equal(record.directOrTransitive, "direct");
  assert.deepEqual(record.cve, ["CVE-2026-1234"]);
  assert.deepEqual(record.affectedModules, ["module/pom.xml"]);
  assert.equal(record.targetVerified, true);
  assert.equal(record.risk, "version-bump");

  const plan = buildMigrationPlan(report);
  assert.equal(plan.schemaVersion, "1.0");
  assert.equal(plan.migrationRecords.length, 1);
  assert.equal(plan.apiChangeManifest.status, "pending");
  assert.equal(plan.affectedCode.model, "type-attributed-java");
  assert.equal(plan.aiFallback.hardContextBudget.maxTokens, 12_000);
  assert.equal(plan.validation.stopAfterFailure, true);
});

test("marks major and relocated upgrades for human approval", () => {
  assert.equal(isMajorUpgrade("1.9.0", "2.0.0"), true);
  const record = buildMigrationRecord({
    coordinate: "old.group:legacy",
    currentVersion: "1.0",
    suggestedVersion: "2.0",
    basis: "Latest stable Maven Central release; no OSV advisories matched this version.",
    metadataChecked: true,
  }, {
    project: "owner/repository/pom.xml",
    dependencies: [{
      groupId: "old.group",
      artifactId: "legacy",
      version: "1.0",
      kind: "Direct",
      paths: [],
      relocation: { from: "old.group:legacy:1.0", to: "new.group:replacement:2.0" },
    }],
  });
  assert.equal(record.risk, "relocated-artifact");
  assert.equal(record.requiresHumanApproval, true);
});

test("creates a CVE-first triage with severity, target, and module evidence", () => {
  const report = {
    project: "owner/repository",
    affectedModules: ["module-a/pom.xml", "module-b/pom.xml"],
    dependencies: [{
      groupId: "org.example",
      artifactId: "core",
      version: "1.0",
      kind: "Direct",
      paths: ["demo → core"],
      affectedModules: ["module-a/pom.xml"],
    }],
    findings: [{
      id: "GHSA-example",
      aliases: ["CVE-2026-1000"],
      severity: { label: "Critical" },
      fixedVersions: ["1.1"],
      dependency: {
        groupId: "org.example",
        artifactId: "core",
        version: "1.0",
      },
    }],
    recommendations: [{
      coordinate: "org.example:core",
      currentVersion: "1.0",
      suggestedVersion: "1.1",
    }],
  };
  const triage = buildCveTriage(report);
  assert.equal(triage.status, "review-required");
  assert.equal(triage.uniqueCves, 1);
  assert.equal(triage.severityCounts.Critical, 1);
  assert.equal(triage.records[0].targetVersion, "1.1");
  assert.deepEqual(triage.records[0].affectedModules, ["module-a/pom.xml"]);
});
