import test from "node:test";
import assert from "node:assert/strict";
import { deterministicAnswer } from "../lib/assistant.mjs";
import { classifyMaintenance } from "../lib/maintenance.mjs";
import {
  metadataVersions,
  successorCandidateFromDocs,
} from "../lib/release-intelligence.mjs";
import {
  classifyVersion,
  compareMavenVersions,
  latestReleaseInYear,
  parsePublicationDate,
} from "../lib/maven-versions.mjs";
import {
  fetchCatalogRelationship,
  parseCatalogRelationship,
  parsePomCoordinates,
  resolveRelocationChain,
} from "../lib/relocations.mjs";

test("classifies common Maven prerelease qualifiers without claiming stability for unknown formats", () => {
  assert.equal(classifyVersion("4.4.16").stable, true);
  assert.equal(classifyVersion("5.0.0-RC1").stable, false);
  assert.equal(classifyVersion("5.0.0-SNAPSHOT").label, "Snapshot");
  assert.equal(classifyVersion("release-current").stable, null);
});

test("compares numeric Maven versions and known release qualifiers", () => {
  assert.ok(compareMavenVersions("1.10.0", "1.9.9") > 0);
  assert.ok(compareMavenVersions("2.0.0-rc1", "2.0.0") < 0);
  assert.ok(compareMavenVersions("2.0.0-sp1", "2.0.0") > 0);
});

test("parses Central publication timestamps and selects the latest stable release in a year", () => {
  assert.equal(parsePublicationDate(1669455901000), "2022-11-26T09:45:01.000Z");
  assert.equal(parsePublicationDate(null), null);
  const releases = [
    { version: "1.0.0", publishedAt: "2022-01-03T00:00:00.000Z", stability: { stable: true } },
    { version: "1.1.0-rc1", publishedAt: "2022-12-01T00:00:00.000Z", stability: { stable: false } },
    { version: "1.0.1", publishedAt: "2022-08-03T00:00:00.000Z", stability: { stable: true } },
    { version: "2.0.0", publishedAt: "2023-01-01T00:00:00.000Z", stability: { stable: true } },
  ];
  assert.equal(latestReleaseInYear(releases, 2022, true).version, "1.0.1");
  assert.equal(latestReleaseInYear(releases, 2024, true), null);
});

test("uses Maven metadata as a version-only fallback without inventing publication dates", () => {
  const result = metadataVersions(
    { groupId: "org.apache.httpcomponents.core5", artifactId: "httpcore5" },
    "<metadata><versioning><versions><version>5.4.4</version><version>5.5-beta4</version></versions></versioning></metadata>",
  );
  assert.equal(result.metadataFallback, true);
  assert.equal(result.versions[0].version, "5.4.4");
  assert.equal(result.versions[0].publishedAt, null);
  assert.equal(result.versions[0].stability.stable, true);
  assert.equal(result.versions[1].stability.stable, false);
  assert.equal(metadataVersions({ groupId: "org.example", artifactId: "empty" }, "<metadata/>"), null);
});

test("discovers a numbered successor artifact from Maven Central search documents", () => {
  const candidate = successorCandidateFromDocs({
    groupId: "org.apache.httpcomponents",
    artifactId: "httpcore",
  }, [
    { g: "org.apache.httpcomponents.core5", a: "httpcore5", v: "5.3.0" },
    { g: "org.apache.httpcomponents", a: "httpcore", v: "4.4.16" },
  ]);
  assert.deepEqual(candidate, {
    groupId: "org.apache.httpcomponents.core5",
    artifactId: "httpcore5",
  });
});

test("parses Maven POM relocation separately from ordinary successor hints", () => {
  assert.deepEqual(parsePomCoordinates(
    "<distributionManagement><relocation><groupId>new.group</groupId><artifactId>new-artifact</artifactId><version>2.0</version></relocation></distributionManagement>",
    { groupId: "old.group", artifactId: "old-artifact", version: "1.0" },
  ), {
    groupId: "new.group",
    artifactId: "new-artifact",
    version: "2.0",
    relation: "Maven POM relocation",
  });
  assert.equal(parsePomCoordinates("<project/>", {
    groupId: "old.group", artifactId: "old-artifact", version: "1.0",
  }), null);
});

test("parses catalog-reported relocation coordinates dynamically from artifact page content", () => {
  const html = `<html><body>
    <h2>Artifact Relocated</h2>
    <a>com.amazonaws</a><span>&raquo;</span><a>aws-java-sdk-core</a>
    <span>&rarr;</span>
    <a>software.amazon.awssdk</a><span>&raquo;</span><a>aws-core</a>
  </body></html>`;
  const relationship = parseCatalogRelationship(html, {
    groupId: "com.amazonaws",
    artifactId: "aws-java-sdk-core",
  });
  assert.deepEqual(
    { from: relationship.from, to: relationship.to, relation: relationship.relation },
    {
      from: { groupId: "com.amazonaws", artifactId: "aws-java-sdk-core" },
      to: { groupId: "software.amazon.awssdk", artifactId: "aws-core" },
      relation: "Catalog-reported relocation",
    },
  );
  assert.equal(parseCatalogRelationship(html, {
    groupId: "org.example",
    artifactId: "different-artifact",
  }), null);
  assert.equal(parseCatalogRelationship("<html><body>Artifact details only</body></html>", {
    groupId: "com.amazonaws",
    artifactId: "aws-java-sdk-core",
  }), null);
});

test("catalog lookup reports blocked or unavailable pages instead of treating them as no relocation", async () => {
  const result = await fetchCatalogRelationship({
    groupId: "com.amazonaws",
    artifactId: "aws-java-sdk-core",
  }, {
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ "content-type": "text/html" }),
    }),
  });
  assert.equal(result.relationship, undefined);
  assert.match(result.error, /HTTP 403/);
  assert.match(result.source, /mvnrepository\.com\/artifact\/com\.amazonaws\/aws-java-sdk-core/);
});

test("follows relocation chains and detects cycles", async () => {
  const poms = new Map([
    ["old.group:old:1.0", "<relocation><groupId>middle.group</groupId><artifactId>middle</artifactId><version>2.0</version></relocation>"],
    ["middle.group:middle:2.0", "<relocation><groupId>new.group</groupId><artifactId>new</artifactId><version>3.0</version></relocation>"],
    ["new.group:new:3.0", "<project/>"],
  ]);
  const result = await resolveRelocationChain(
    { groupId: "old.group", artifactId: "old", version: "1.0" },
    async ({ groupId, artifactId, version }) => poms.get(`${groupId}:${artifactId}:${version}`),
  );
  assert.equal(result.chain.length, 2);
  assert.equal(result.effective.groupId, "new.group");

  const cycle = await resolveRelocationChain(
    { groupId: "old.group", artifactId: "old", version: "1.0" },
    async () => "<relocation><groupId>old.group</groupId><artifactId>old</artifactId><version>1.0</version></relocation>",
  );
  assert.equal(cycle.cycleDetected, true);
});

test("maintenance classification is conservative when evidence is missing or mixed", () => {
  assert.equal(classifyMaintenance({}).status, "Unknown");
  assert.equal(classifyMaintenance({ archived: true }).status, "Archived");
  assert.equal(classifyMaintenance({
    pushedAt: "2025-12-01T00:00:00.000Z",
    latestStableDate: "2025-12-01T00:00:00.000Z",
    now: new Date("2026-01-01T00:00:00.000Z"),
  }).status, "Actively maintained");
});

test("assistant answers artifact and year questions using report evidence", () => {
  const result = deterministicAnswer({
    project: "example/project",
    dependencies: [{
      groupId: "org.apache.httpcomponents",
      artifactId: "httpcore",
      version: "4.4.15",
      versionStatus: "Stable",
      kind: "Direct",
      vulnerabilities: [],
      lifecycle: {
        sourceUrl: "https://search.maven.org/artifact/org.apache.httpcomponents/httpcore",
        latestStable: { version: "4.4.16", publishedAt: "2022-11-26T00:25:01.000Z" },
        latestPublished: { version: "4.4.16", publishedAt: "2022-11-26T00:25:01.000Z" },
        history: [{
          version: "4.4.16",
          publishedAt: "2022-11-26T00:25:01.000Z",
          stability: { stable: true },
        }],
        maintenance: { status: "Maintenance uncertain", reason: "Evidence is mixed." },
        pomRelocation: { chain: [] },
        catalogRelationship: {
          to: { groupId: "org.apache.httpcomponents.core5", artifactId: "httpcore5" },
          relation: "Catalog-reported relocation",
          source: "https://mvnrepository.com/artifact/org.apache.httpcomponents/httpcore",
          note: "Not a drop-in update.",
          latestStable: { version: "5.4.4", publishedAt: null },
        },
      },
    }],
  }, "What was httpcore's latest stable release in 2022?");
  assert.match(result.answer, /4\.4\.16/);
  assert.match(result.answer, /2022/);
  assert.match(result.answer, /separate from Maven POM relocation metadata/i);
  assert.ok(result.sources.some(({ url }) => url.includes("search.maven.org")));
});

test("assistant distinguishes artifact IDs where one is a prefix of another", () => {
  const report = {
    dependencies: [
      { groupId: "org.apache.httpcomponents", artifactId: "httpcore", version: "4.4.16", lifecycle: {} },
      { groupId: "org.apache.httpcomponents.core5", artifactId: "httpcore5", version: "5.4.4", lifecycle: {} },
    ],
  };
  assert.match(deterministicAnswer(report, "Tell me about httpcore5").answer, /5\.4\.4/);
  assert.match(deterministicAnswer(report, "Tell me about httpcore").answer, /4\.4\.16/);
});

test("assistant reports catalog lookup failure as unknown instead of no relationship", () => {
  const result = deterministicAnswer({
    dependencies: [{
      groupId: "com.amazonaws",
      artifactId: "aws-java-sdk-core",
      version: "1.12.778",
      lifecycle: {
        catalogSourceUrl: "https://mvnrepository.com/artifact/com.amazonaws/aws-java-sdk-core",
        catalogRelationshipError: "Maven Repository returned HTTP 403.",
        pomRelocation: { chain: [] },
      },
    }],
  }, "Was aws-java-sdk-core relocated?");
  assert.match(result.answer, /lookup could not be completed/i);
  assert.match(result.answer, /HTTP 403/);
  assert.doesNotMatch(result.answer, /No catalog-reported relocation was found/i);
});
