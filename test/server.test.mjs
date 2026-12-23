import test from "node:test";
import assert from "node:assert/strict";
import { parseArguments } from "../cli.mjs";
import {
  attachRelocations,
  compareVersions,
  dependenciesFromTree,
  fixedVersions,
  isStableVersion,
  parseGitHubPomUrl,
  parseGitHubUrl,
  relocationsFromMavenOutput,
  severityOf,
} from "../server.mjs";

test("parses the supplied GitHub pom URL", () => {
  assert.deepEqual(parseGitHubPomUrl("https://github.com/CloudSlang/cs-actions/blob/master/cs-amazon/pom.xml"), {
    owner: "CloudSlang",
    repository: "cs-actions",
    branch: "master",
    pomPath: "cs-amazon/pom.xml",
  });
});

test("parses the migration CLI trigger and output", () => {
  assert.deepEqual(parseArguments([
    "--pom-url", "https://github.com/example/repository/blob/main/pom.xml",
    "--out", "migration-plan.json",
    "--trigger", "scheduled",
  ]), {
    pomUrl: "https://github.com/example/repository/blob/main/pom.xml",
    output: "migration-plan.json",
    trigger: "scheduled",
    help: false,
  });
});

test("rejects non-GitHub and non-pom links", () => {
  assert.throws(() => parseGitHubPomUrl("https://example.com/pom.xml"), /Only public HTTPS GitHub/);
  assert.throws(() => parseGitHubPomUrl("https://github.com/org/repo/blob/main/README.md"), /must point to a pom.xml/);
});

test("recognizes repository URLs and POM URLs", () => {
  assert.deepEqual(parseGitHubUrl("https://github.com/CloudSlang/cs-actions"), {
    kind: "repository",
    owner: "CloudSlang",
    repository: "cs-actions",
    branch: null,
  });
  assert.deepEqual(parseGitHubUrl("https://github.com/CloudSlang/cs-actions/tree/master"), {
    kind: "repository",
    owner: "CloudSlang",
    repository: "cs-actions",
    branch: "master",
  });
  assert.equal(parseGitHubUrl("https://github.com/CloudSlang/cs-actions/blob/master/cs-amazon/pom.xml").kind, "pom");
});

test("recognizes stable releases and sorts numeric versions", () => {
  assert.equal(isStableVersion("2.10.0"), true);
  assert.equal(isStableVersion("2.10.0.Final"), true);
  assert.equal(isStableVersion("2.10.0-rc1"), false);
  assert.equal(isStableVersion("2.10.0-M1"), false);
  assert.ok(compareVersions("2.10.0", "2.9.9") > 0);
});

test("extracts stable fixed versions from OSV affected ranges", () => {
  const versions = fixedVersions({
    affected: [{
      package: { name: "org.example:library" },
      ranges: [{ events: [{ introduced: "0" }, { fixed: "1.4.0-rc1" }, { fixed: "1.3.8" }, { fixed: "1.5.0" }] }],
    }],
  }, { groupId: "org.example", artifactId: "library" });
  assert.deepEqual(versions, ["1.3.8", "1.5.0"]);
});

test("maps OSV moderate severity to the UI medium severity", () => {
  assert.deepEqual(severityOf({
    database_specific: { severity: "MODERATE" },
  }), { label: "Medium", score: null });
});

test("reports Maven artifact relocation targets", () => {
  assert.deepEqual(relocationsFromMavenOutput(
    "[WARNING] The artifact old.group:legacy:jar:1.0 has been relocated to new.group:replacement:jar:2.1",
  ), [{ from: "old.group:legacy:1.0", to: "new.group:replacement:2.1" }]);
});

test("lists direct and transitive resolved dependencies with version status and paths", () => {
  const dependencies = dependenciesFromTree({
    groupId: "org.example",
    artifactId: "demo",
    version: "1.0",
    children: [
      {
        groupId: "org.example",
        artifactId: "direct",
        version: "2.0",
        scope: "compile",
        type: "jar",
        children: [{
          groupId: "org.example",
          artifactId: "shared",
          version: "3.0-SNAPSHOT",
          scope: "runtime",
          children: [],
        }],
      },
      {
        groupId: "org.example",
        artifactId: "other",
        version: "1.0",
        scope: "test",
        children: [{
          groupId: "org.example",
          artifactId: "shared",
          version: "3.0-SNAPSHOT",
          scope: "runtime",
          children: [],
        }],
      },
    ],
  }, "org.example:demo");

  assert.equal(dependencies.length, 3);
  assert.equal(dependencies.find(({ artifactId }) => artifactId === "direct").kind, "Direct");
  const shared = dependencies.find(({ artifactId }) => artifactId === "shared");
  assert.equal(shared.kind, "Transitive");
  assert.equal(shared.depth, 2);
  assert.equal(shared.versionStatus, "Pre-release");
  assert.equal(shared.paths.length, 2);
  assert.deepEqual(shared.scopes, ["runtime"]);
});

test("associates a relocation notice with both source and target artifacts", () => {
  const dependencies = [
    { groupId: "old.group", artifactId: "legacy", version: "1.0", relocation: null },
    { groupId: "new.group", artifactId: "replacement", version: "2.1", relocation: null },
    { groupId: "new.group", artifactId: "replacement", version: "2.2", relocation: null },
  ];
  attachRelocations(dependencies, [{
    from: "old.group:legacy:1.0",
    to: "new.group:replacement:2.1",
  }]);

  assert.equal(dependencies[0].relocation.role, "Relocated from");
  assert.equal(dependencies[1].relocation.role, "Relocated target");
  assert.equal(dependencies[2].relocation, null);
});
