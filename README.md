# Evolvo

Evolvo is a local-first Maven dependency intelligence application. It resolves a public project's Maven dependency tree, checks resolved versions against OSV, and enriches artifacts with dated Maven Central release history, version classification, maintenance evidence, Maven POM relocations, and separately sourced catalog relationships.

## Project ownership

Evolvo is created and led by **Aditya** and **Yamini**, who are the concept and project owners.

The public [About Evolvo](public/about.html) page explains the product idea, capabilities, audiences, integration options, and current automation boundaries.

## Requirements

- Node.js 20 or newer
- Apache Maven (`mvn`) available on `PATH`
- Network access to GitHub, Maven Central, Maven Central Search, and OSV

## Native installation — Windows, Linux, and macOS

Requirements:

- Node.js 20 or newer
- Apache Maven available as `mvn` or `mvn.cmd`
- Network access to GitHub, Maven Central, OSV, and optional AI providers

```sh
npm install
npm run setup
npm run verify
npm start
```

`npm run setup` validates Node.js and Maven, creates a local `.env` with loopback defaults, and preserves an existing `.env`.

If Maven is installed under a custom executable name or path:

```sh
MAVEN_CMD=/absolute/path/to/mvn npm run setup
```

On Windows PowerShell:

```powershell
$env:MAVEN_CMD = "C:\path\to\apache-maven\bin\mvn.cmd"
npm run setup
```

Open `http://localhost:3000`.

## Run locally

```sh
npm start
```

Open `http://localhost:3000` and paste a GitHub repository URL or POM file URL.

For a CVE-focused demo, use:

```text
https://github.com/LiveOverflow/log4shell/blob/main/pom.xml
```

This demo POM resolves `org.apache.logging.log4j:log4j-core:2.14.1` and produces CVE-first triage, including CVE-2021-44228 and CVE-2021-45046.

For a repository without a known CVE match, use:

```text
https://github.com/CloudSlang/cs-actions/blob/master/cs-amazon/pom.xml
```

Repository URL:

```text
https://github.com/CloudSlang/cs-actions
```

Set `PORT` to change the listening port. Set `MAVEN_CMD` if Maven is installed under a non-default executable name.

## Maven analyzer features

Evolvo now combines repository scanning with focused coordinate analysis:

- Maven `-Dverbose` dependency trees preserve omitted conflict nodes and conflict reasons.
- Consolidated inventory records selected and observed versions, paths, version skew, and conflicts.
- Repository scans include POM module inventory for coordinates, parent relationships, properties, Java settings, profiles, declared dependencies, dependency management, and exclusions.
- Direct Maven coordinates can be analyzed without a repository URL:

```sh
npm run migration -- --coordinate "org.apache.logging.log4j:log4j-core:2.14.1" --out direct-plan.json
```

- Multiple coordinates can be supplied by repeating `--coordinate`.
- Configured successor mappings can be supplied with `--successors`:

```properties
com.example:old-artifact=org.example:new-artifact
```

```sh
npm run migration -- --coordinate "com.example:old-artifact:1.2.3" --successors successors.properties
```

Configured mappings are labeled as configured; they are not treated as formal Maven POM relocations.

The web UI exposes the same direct-coordinate path and displays Maven module inventory plus consolidated conflict/version-skew evidence.

## Next usable version planning

For each resolved library, Evolvo creates a next-version decision:

- **Agent eligible:** a verified minor or patch update. The plan identifies the target version, proposed Maven change, affected Java references, and required validation.
- **Awaiting human approval:** a major version change or artifact-coordinate replacement. The plan creates migration evidence and requires developer approval before code changes.
- **Leave for now:** no verified next usable version or successor coordinate was found.

The decision uses Maven Central release metadata, OSV-verified recommendations, Maven POM relocation chains, catalog-reported relationships, and configured successor mappings. It does not treat a catalog relationship as proof of source or behavioral compatibility.

Maven Central successor-candidate discovery searches numbered artifact names such as `httpcore5` when the current artifact is `httpcore`. A candidate is accepted only when it has a related Maven group and a verified stable release.

A coordinate replacement is always approval-required. For example, `org.apache.httpcomponents:httpcore:4.4.16` can resolve to `org.apache.httpcomponents.core5:httpcore5:5.4.2` as a major migration decision.

When repository source is available, Evolvo records bounded Java references with file paths, line ranges, imported symbols, and short excerpts. The source reference layer is evidence for code review; it does not claim a complete API migration or automatically edit source.

## Install as a container

For a production-like public deployment, use Docker Compose:

```sh
cp .env.example .env
docker compose up -d
```

Open `http://localhost:3000`. See [INSTALL.md](INSTALL.md) for configuration, GHCR installation, upgrades, security boundaries, and verification.

## Release and maintenance data

- Maven resolves the effective dependency tree, including transitive dependencies and relocation notices. The inventory identifies direct/transitive level, resolved version, scopes, paths, OSV matches, and release lifecycle data. It supports filtering by stable-release year and by whether maintenance evidence is positive or needs review.
- A repository URL scans discoverable Maven modules and aggregates dependency evidence by module. A direct POM URL scans only that POM. Repository scans are limited to 60 POM files and report module-resolution failures without hiding them.
- CVE-first triage priority-ranks OSV findings by severity, links them to candidate verified target versions, dependency paths, and affected modules, and separates upgrade-recommended records from manual-review records.
- Dated release versions are retrieved from the Maven Central Search API. Per-artifact details include the latest published release, latest stable release, year-filterable release history, retrieval time, source, and whether the source result is truncated. A missing date or unavailable API result is shown as unavailable; versions or dates are not inferred.
- “Stable” is a version-string classification, not a guarantee of compatibility, support, or security. The inventory’s year filter includes artifacts with a stable release dated in that year.
- Maven POM `<relocation>` declarations are resolved directly from Maven Central POMs. Separately, each dependency’s Maven Repository artifact page is checked for its catalog-declared `Artifact Relocated` relationship; no artifact-to-successor mappings are hard-coded. Catalog claims remain distinct from Maven POM relocation declarations and do not establish binary or source compatibility. If the catalog is unavailable or blocks a lookup, Evolvo reports that limitation instead of claiming no relationship exists.
- Maintenance status is evidence-based and deliberately cautious. An archived upstream repository is labeled Archived; recent upstream activity and a recent stable release may indicate active maintenance; mixed or missing evidence stays uncertain or unknown. These classifications are signals, not upstream support commitments.
- No matching OSV record is not proof that a dependency is secure. Maintenance, release, and advisory data are time-sensitive and external sources can be incomplete or unavailable.

## Ask Evolvo

The assistant is associated with the analyzed report and defaults to an evidence-based local response mode; no AI provider is required. To enable an OpenAI-compatible provider, configure these variables in the server environment:

```text
OPENAI_API_KEY=...
OPENAI_MODEL=...
OPENAI_BASE_URL=https://api.openai.com/v1
```

Credentials remain server-side and are never sent to the browser. Provider requests include a bounded summary and dependency inventory from the selected analysis. The assistant is instructed to distinguish POM relocations from catalog-reported relationships and not to claim compatibility without evidence. Do not configure a provider endpoint you do not trust.

Optional `GITHUB_TOKEN` raises GitHub API rate limits and enables authenticated access to private repositories. It is used only by the server to resolve repository metadata and download archives. Keep it in the server environment and never commit it.

## Safety and privacy

The server binds to loopback by default. It downloads GitHub repository archives and invokes Maven to resolve dependencies; Maven may execute project-defined extensions or plugins. Analyze only repositories you trust and run Evolvo with limited permissions. Do not expose the server publicly without adding authentication, request controls, and a deployment-specific security review.

Analysis reports are kept in memory for up to 30 minutes to support the contextual assistant, and are discarded on server restart. Maven Central, POM, upstream, and catalog metadata are cached in memory for up to six hours. Catalog lookup is network-dependent and may be limited by Maven Repository availability or bot protection. No report database is configured.

See [SECURITY.md](SECURITY.md) for vulnerability reporting and deployment boundaries.

## Development

```sh
npm test
```

## Machine-readable migration workflow

Generate the same migration plan used by the web UI from the command line:

```sh
npm run migration -- --pom-url "https://github.com/CloudSlang/cs-actions/blob/master/cs-amazon/pom.xml" --out migration-plan.json --trigger on-demand
```

The plan contains one record per verified upgrade, dependency paths, affected modules, CVE aliases, API-diff tool commands, OpenRewrite discovery scope, bounded AI fallback settings, validation commands, and pull-request requirements. API diffs and affected-code discovery are intentionally marked pending until their tools run; the plan does not claim that an API diff or behavior-preserving migration has been completed.

The `Evolvo migration plan` GitHub Actions workflow supports manual runs and a weekly schedule. Set the repository variable `EVOLVO_POM_URL` for scheduled runs, or provide the POM URL as a manual input.

## Detailed developer report

After an analysis completes, the **Detailed developer report** panel creates a share-ready report for developers, security teams, and technical stewards.

The report includes:

- Executive summary and overall risk.
- Dependency and CVE counts.
- CVE severity, affected dependency, target version, affected modules, dependency paths, and advisory evidence.
- Verified upgrade targets and human-review requirements.
- API comparison, OpenRewrite, deterministic-change, AI-fallback, validation, and PR workflow status.
- Methodology, evidence limitations, metadata warnings, and recommended next actions.

The UI can:

- Open a print-ready report and save it as PDF.
- Download a Markdown report for tickets, review documents, or pull requests.
- Download a structured JSON report for dashboards and automation.
- Copy the executive summary to the clipboard.
