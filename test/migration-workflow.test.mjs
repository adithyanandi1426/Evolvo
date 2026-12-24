import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCveTriage,
  buildMigrationPlan,
  buildMigrationRecord,
  isMajorUpgrade,
} from "../lib/migration-workflow.mjs";
import { buildNextVersionPlan, versionChange } from "../lib/next-version.mjs";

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

  test("classifies next usable versions as agent-eligible minor or approval-required major", () => {
    const report = {
      project: "owner/repository",
      dependencies: [
        {
          groupId: "org.example",
          artifactId: "minor",
          version: "2.14.1",
          lifecycle: { latestStable: { version: "2.15.0" }, sourceUrl: "https://maven.example/minor" },
        },
        {
          groupId: "org.example",
          artifactId: "major",
          version: "4.5.14",
          lifecycle: { latestStable: { version: "5.3.0" }, sourceUrl: "https://maven.example/major" },
        },
      ],
      recommendations: [
        { coordinate: "org.example:minor", currentVersion: "2.14.1", suggestedVersion: "2.15.0" },
        { coordinate: "org.example:major", currentVersion: "4.5.14", suggestedVersion: "5.3.0" },
      ],
    };
    const plan = buildNextVersionPlan(report);
    assert.equal(versionChange("2.14.1", "2.15.0"), "minor");
    assert.equal(plan.entries[0].agentEligible, true);
    assert.equal(plan.entries[0].status, "agent-eligible");
    assert.equal(plan.entries[1].migrationType, "major");
    assert.equal(plan.entries[1].approvalRequired, true);
    assert.equal(plan.entries[1].status, "awaiting-human-approval");
  });

  test("leaves libraries with no verified next usable version for later", () => {
    const plan = buildNextVersionPlan({
      dependencies: [{
        groupId: "org.example",
        artifactId: "unknown",
        version: "1.0",
        lifecycle: {},
      }],
    });

    test("marks a Maven Central successor candidate as a major approval migration", () => {
      const plan = buildNextVersionPlan({
        dependencies: [{
          groupId: "org.apache.httpcomponents",
          artifactId: "httpcore",
          version: "4.4.16",
          lifecycle: {
            latestStable: { version: "4.4.16" },
            successorCandidate: {
              groupId: "org.apache.httpcomponents.core5",
              artifactId: "httpcore5",
              latestStable: { version: "5.3.0" },
              sourceUrl: "https://search.maven.org/search?q=a:httpcore5",
            },
          },
        }],
      });
      assert.equal(plan.entries[0].nextCoordinate, "org.apache.httpcomponents.core5:httpcore5");
      assert.equal(plan.entries[0].nextVersion, "5.3.0");
      assert.equal(plan.entries[0].migrationType, "coordinate-replacement");
      assert.equal(plan.entries[0].approvalRequired, true);
      assert.equal(plan.entries[0].status, "awaiting-human-approval");
    });
    assert.equal(plan.entries[0].status, "leave-for-now");
    assert.equal(plan.entries[0].nextVersion, null);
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
