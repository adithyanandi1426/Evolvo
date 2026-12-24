import test from "node:test";
import assert from "node:assert/strict";
import { parseArguments } from "../cli.mjs";
import {
  attachRelocations,
  compareVersions,
  dependenciesFromTree,
  dependencyInventoryFromVerbose,
  fixedVersions,
  isStableVersion,
  parseGitHubPomUrl,
  parseGitHubUrl,
  parseCoordinate,
  sourceReferencesForDependencies,
  parsePomInventory,
  parseVerboseDependencyTree,
  parseSuccessorMappings,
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
    coordinates: [],
    successors: null,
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

test("parses direct Maven coordinates and configured successor mappings", () => {
  assert.deepEqual(parseCoordinate("org.example:core:1.2.3"), {
    groupId: "org.example",
    artifactId: "core",
    version: "1.2.3",
  });

  test("coordinate URL query parameter is a valid direct coordinate", () => {
    const query = new URLSearchParams("coordinate=com.amazonaws%3Aaws-java-sdk-cloudformation");
    assert.equal(query.get("coordinate"), "com.amazonaws:aws-java-sdk-cloudformation");
  });
  assert.deepEqual(parseSuccessorMappings(
    "# Example\norg.example:old=org.example:new:2.0.0\n",
  ), [{
    source: { groupId: "org.example", artifactId: "old" },
    target: { groupId: "org.example", artifactId: "new" },
    sourceVersion: null,
    targetVersion: "2.0.0",
    configured: true,
  }]);
});

  test("preserves omitted Maven conflict nodes in the dependency inventory", () => {
    const verbose = [
      "[INFO] --- maven-dependency-plugin:3.8.1:tree (default-cli) @ demo ---",
      "[INFO] +- org.example:direct:jar:1.0:compile",
      "[INFO] |  +- org.example:shared:jar:2.0:compile",
      "[INFO] |  \\- org.example:shared:jar:1.0:compile - omitted for conflict with 2.0",
    ].join("\n");
    const documents = parseVerboseDependencyTree(verbose);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].dependencies[0].children[1].omitted, true);
    const inventory = dependencyInventoryFromVerbose(verbose, "demo/pom.xml");
    const shared = inventory.find(({ artifactId }) => artifactId === "shared");
    assert.deepEqual(shared.selectedVersions, ["2.0"]);
    assert.deepEqual(shared.observedVersions, ["1.0", "2.0"]);
    assert.equal(shared.conflict, true);
    assert.equal(shared.moduleVersions[0].module, "demo/pom.xml");
  });

  test("inventories Maven POM modules, properties, and declared dependencies", () => {
    const module = parsePomInventory(`
      <project>
        <parent><groupId>org.example</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
        <artifactId>demo</artifactId>
        <properties><java.version>17</java.version><lib.version>2.3.4</lib.version></properties>
        <modules><module>child</module></modules>
        <dependencies><dependency>
          <groupId>org.example</groupId><artifactId>core</artifactId><version>\${lib.version}</version>
          <exclusions><exclusion><groupId>org.example</groupId><artifactId>unused</artifactId></exclusion></exclusions>
        </dependency></dependencies>
        <profiles><profile><id>integration</id><activation><activeByDefault>true</activeByDefault></activation></profile></profiles>
      </project>
    `, "pom.xml");
    assert.equal(module.artifactId, "demo");
    assert.equal(module.groupId, "org.example");
    assert.equal(module.javaVersions["java.version"], "17");
    assert.deepEqual(module.modules, ["child"]);
    assert.deepEqual(module.modulePoms, ["child/pom.xml"]);
    assert.equal(module.dependencies[0].version, "2.3.4");
    assert.equal(module.dependencies[0].exclusions[0].artifactId, "unused");
    assert.equal(module.profiles[0].activeByDefault, true);
  });

  test("finds bounded Java source references for a dependency package", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "evolvo-source-"));
    try {
      await mkdir(join(directory, "src"), { recursive: true });
      await writeFile(join(directory, "src", "Example.java"), [
        "import org.apache.http.client.HttpClient;",
        "class Example {",
        "  HttpClient client;",
        "}",
      ].join("\n"));
      const references = await sourceReferencesForDependencies(directory, [{
        groupId: "org.apache.httpcomponents",
        artifactId: "httpclient",
      }]);
      assert.equal(references["org.apache.httpcomponents:httpclient"].length, 1);
      assert.equal(references["org.apache.httpcomponents:httpclient"][0].file, "src/Example.java");
      assert.equal(references["org.apache.httpcomponents:httpclient"][0].symbol, "HttpClient");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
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
