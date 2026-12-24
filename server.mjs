import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { answerQuestion } from "./lib/assistant.mjs";
import { buildMigrationPlan } from "./lib/migration-workflow.mjs";
import { enrichDependencies } from "./lib/release-intelligence.mjs";

const execFileAsync = promisify(execFile);

function loadEnvironmentFile(path) {
  let content;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

loadEnvironmentFile(resolve(process.cwd(), ".env"));

const root = fileURLToPath(new URL(".", import.meta.url));
const publicDir = resolve(root, "public");
const port = Number(process.argv[2] ?? process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
const maxConcurrentAnalyses = Math.max(1, Number(process.env.MAX_CONCURRENT_ANALYSES ?? 2));
const analysisRateLimit = Math.max(1, Number(process.env.ANALYSIS_RATE_LIMIT_PER_MINUTE ?? 5));
const maxRequestBytes = 32 * 1024;
const maxArchiveBytes = 100 * 1024 * 1024;
const maxExtractedBytes = 500 * 1024 * 1024;
const analysisContexts = new Map();
const activeAnalyses = new Map();
const analysisRequests = new Map();
const ANALYSIS_CONTEXT_TTL_MS = 30 * 60 * 1000;

function isStableVersion(version) {
  return /^\d/.test(version)
    && !/(?:^|[.-])(?:alpha|beta|rc|cr|milestone|m|snapshot|preview|eap)(?:[.-]?\d+)?(?:$|[.-])/i.test(version);
}

function compareVersions(left, right) {
  const a = left.split(/[.-]/);
  const b = right.split(/[.-]/);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index] ?? "0";
    const y = b[index] ?? "0";
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (x !== y) return x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
  }
  return 0;
}

function parseGitHubPomUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Enter a valid public GitHub POM URL.");
  }

  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password) {
    throw new Error("Only public HTTPS GitHub POM links are supported.");
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 5 || !/^[\w.-]+$/.test(parts[0]) || !/^[\w.-]+$/.test(parts[1])) {
    throw new Error("Use a GitHub file link in the form github.com/owner/repository/blob/branch/path/pom.xml.");
  }
  if (parts[2] !== "blob" || !parts.at(-1).toLowerCase().endsWith("pom.xml")) {
    throw new Error("The link must point to a pom.xml file using GitHub's /blob/ URL format.");
  }

  const [owner, repository, , branch, ...pomPath] = parts;
  if (!branch || !/^[\w./-]+$/.test(branch) || branch.startsWith("-") || pomPath.length === 0) {
    throw new Error("The GitHub branch or POM path in that URL is not supported.");
  }

  return { owner, repository, branch, pomPath: pomPath.join("/") };
}

function parseGitHubUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Enter a valid public GitHub URL.");
  }

  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password) {
    throw new Error("Only public HTTPS GitHub URLs are supported.");
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || !/^[\w.-]+$/.test(parts[0]) || !/^[\w.-]+$/.test(parts[1])) {
    throw new Error("Use a GitHub repository URL or a GitHub /blob/ POM URL.");
  }

  if (parts[2] === "blob") {
    return { kind: "pom", ...parseGitHubPomUrl(input) };
  }

  if (parts.length > 2 && parts[2] !== "tree") {
    throw new Error("Use a GitHub repository URL or a GitHub /blob/ POM URL.");
  }

  const branch = parts[2] === "tree" ? parts.slice(3).join("/") : null;
  if (branch && (!branch || !/^[\w./-]+$/.test(branch) || branch.startsWith("-"))) {
    throw new Error("The GitHub branch in that URL is not supported.");
  }

  return {
    kind: "repository",
    owner: parts[0],
    repository: parts[1],
    branch,
  };
}

async function getDefaultBranch(owner, repository) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "Evolvo-local-dependency-intelligence",
  };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${owner}/${repository}`, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Could not resolve the repository default branch (${response.status}).`);
  const repositoryData = await response.json();
  if (typeof repositoryData.default_branch !== "string" || !repositoryData.default_branch) {
    throw new Error("GitHub did not provide a default branch for this repository.");
  }
  return repositoryData.default_branch;
}

async function downloadArchive(owner, repository, branch) {
  const apiHeaders = {
    accept: "application/vnd.github+json",
    "user-agent": "Evolvo-local-dependency-intelligence",
  };
  if (process.env.GITHUB_TOKEN) apiHeaders.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const candidates = [
    {
      url: `https://api.github.com/repos/${owner}/${repository}/zipball/${encodeURIComponent(branch)}`,
      headers: apiHeaders,
    },
    {
      url: `https://github.com/${owner}/${repository}/archive/${branch === "HEAD" ? "HEAD" : `refs/heads/${branch}`}.zip`,
      headers: { "user-agent": "Evolvo-local-dependency-intelligence" },
    },
  ];
  let response;
  let lastStatus = null;
  for (const candidate of candidates) {
    response = await fetch(candidate.url, {
      headers: candidate.headers,
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) break;
    lastStatus = response.status;
  }
  if (!response?.ok) {
    throw new Error(`Could not download the public GitHub project (${lastStatus ?? "network error"}).`);
  }
  const declaredSize = Number(response.headers.get("content-length"));
  if (declaredSize > maxArchiveBytes) throw new Error("The project archive exceeds the 100 MB download limit.");

  const reader = response.body?.getReader();
  if (!reader) throw new Error("GitHub returned an empty project archive.");
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxArchiveBytes) {
      await reader.cancel();
      throw new Error("The project archive exceeds the 100 MB download limit.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

function findEndOfCentralDirectory(archive) {
  const start = Math.max(0, archive.length - 65_557);
  for (let offset = archive.length - 22; offset >= start; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error("The GitHub project archive is not a valid ZIP file.");
}

async function extractArchive(archive, destination) {
  const endOffset = findEndOfCentralDirectory(archive);
  const entryCount = archive.readUInt16LE(endOffset + 10);
  let offset = archive.readUInt32LE(endOffset + 16);
  const textDecoder = new TextDecoder("utf-8", { fatal: true });
  let extractedBytes = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error("The project archive has a malformed ZIP directory.");
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const externalAttributes = archive.readUInt32LE(offset + 38);
    const localHeaderOffset = archive.readUInt32LE(offset + 42);
    const name = textDecoder.decode(archive.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;

    if (flags & 1) throw new Error("Encrypted files are not supported in project archives.");
    const parts = name.replaceAll("\\", "/").split("/");
    if (parts.some((part) => part === "..") || name.startsWith("/")) {
      throw new Error("The project archive contains an unsafe path.");
    }
    const relativePath = parts.slice(1).join("/");
    if (!relativePath || name.endsWith("/")) continue;
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0xf000) === 0xa000) continue;
    if (uncompressedSize > maxExtractedBytes || extractedBytes + uncompressedSize > maxExtractedBytes) {
      throw new Error("The unpacked project exceeds the 500 MB safety limit.");
    }
    if (method !== 0 && method !== 8) throw new Error("The project archive uses an unsupported compression method.");
    if (archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) throw new Error("The project archive contains a malformed file entry.");
    const localNameLength = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    const contents = method === 8 ? inflateRawSync(compressed, { maxOutputLength: maxExtractedBytes }) : compressed;
    if (contents.length !== uncompressedSize) throw new Error("The project archive contains a file with an invalid size.");
    const filePath = resolve(destination, relativePath);
    if (!filePath.startsWith(`${resolve(destination)}${sep}`)) throw new Error("The project archive contains an unsafe path.");
    await mkdir(resolve(filePath, ".."), { recursive: true });
    await writeFile(filePath, contents, { flag: "wx" });
    extractedBytes += contents.length;
  }
}

function dependenciesFromTree(tree, projectCoordinates) {
  const result = new Map();
  const visit = (node, depth = 0, parentPath = []) => {
    if (!node || typeof node !== "object") return;
    const hasCoordinates = typeof node.groupId === "string"
      && typeof node.artifactId === "string"
      && typeof node.version === "string";
    let childPath = parentPath;
    if (depth > 0 && hasCoordinates) {
      const coordinate = `${node.groupId}:${node.artifactId}`;
      if (coordinate !== projectCoordinates) {
        const key = `${coordinate}:${node.version}:${node.type ?? "jar"}:${node.classifier ?? ""}`;
        const item = result.get(key) ?? {
          groupId: node.groupId,
          artifactId: node.artifactId,
          version: node.version,
          type: node.type ?? "jar",
          classifier: node.classifier ?? null,
          scope: node.scope ?? "compile",
          scopes: [],
          depth,
          kind: depth === 1 ? "Direct" : "Transitive",
          paths: [],
          versionStatus: isStableVersion(node.version) ? "Stable" : "Pre-release",
          vulnerabilities: [],
          relocation: null,
        };
        if (!item.scopes.includes(node.scope ?? "compile")) item.scopes.push(node.scope ?? "compile");
        if (depth < item.depth) {
          item.depth = depth;
          item.kind = depth === 1 ? "Direct" : "Transitive";
        }

        childPath = [...parentPath, `${coordinate}:${node.version}`];
        const path = childPath.join(" → ");
        if (!item.paths.includes(path)) item.paths.push(path);
        result.set(key, item);
      }
    }
    if (Array.isArray(node.children)) {
      node.children.forEach((child) => visit(child, depth + 1, childPath));
    }
  };
  visit(tree);
  return [...result.values()];
}

function parseVerboseDependencyTree(text) {
  const documents = [];
  const headerPattern = /^\[INFO\]\s+--- .*:tree(?: \([^)]*\))? @ ([^ ]+) ---$/;
  const treePattern = /^\[INFO\]\s+((?:\|  |   )*)(?:\+-|\\-)\s+(.+)$/;
  const omittedPattern = /\s+- omitted for (.+?)\)?$/;
  let current = null;
  let stack = [];

  for (const line of text.split(/\r?\n/)) {
    const header = line.match(headerPattern);
    if (header) {
      current = { artifactId: header[1], dependencies: [] };
      documents.push(current);
      stack = [];
      continue;
    }
    const match = line.match(treePattern);
    if (!match || !current) continue;
    const depth = match[1].length / 3;
    let body = match[2].trim();
    const omitted = body.match(omittedPattern);
    const omittedReason = omitted?.[1]?.trim() ?? "";
    if (omitted) body = body.slice(0, omitted.index).trim();
    const coordinate = body.replace(/[()]/g, "").trim().split(/\s+/)[0].split(":");
    let groupId;
    let artifactId;
    let type;
    let classifier = "";
    let version;
    let scope;
    if (coordinate.length === 5) {
      [groupId, artifactId, type, version, scope] = coordinate;
    } else if (coordinate.length === 6) {
      [groupId, artifactId, type, classifier, version, scope] = coordinate;
    } else {
      continue;
    }
    const node = {
      groupId,
      artifactId,
      type,
      classifier,
      version,
      scope,
      optional: body.includes("(optional)"),
      omitted: Boolean(omittedReason),
      omittedReason,
      path: [],
      children: [],
    };
    if (depth === 0) {
      current.dependencies.push(node);
    } else if (depth <= stack.length) {
      stack[depth - 1].children.push(node);
    } else {
      continue;
    }
    stack = stack.slice(0, depth);
    stack.push(node);
  }
  return documents;
}

function dependencyInventoryFromVerbose(text, moduleName = null) {
  const artifacts = new Map();
  const visit = (module, node, parentPath = []) => {
    const key = `${node.groupId}:${node.artifactId}:${node.type}:${node.classifier}`;
    const path = [...parentPath, `${node.groupId}:${node.artifactId}:${node.type}:${node.version}`];
    const artifact = artifacts.get(key) ?? {
      groupId: node.groupId,
      artifactId: node.artifactId,
      type: node.type,
      classifier: node.classifier,
      selectedVersions: new Set(),
      observedVersions: new Set(),
      paths: [],
      moduleVersions: new Map(),
    };
    artifact.observedVersions.add(node.version);
    if (!node.omitted) artifact.selectedVersions.add(node.version);
    artifact.paths.push({
      module,
      version: node.version,
      scope: node.scope,
      direct: parentPath.length === 0,
      omitted: node.omitted,
      omittedReason: node.omittedReason,
      path,
    });
    const moduleVersions = artifact.moduleVersions.get(module) ?? {
      selectedVersions: new Set(),
      observedVersions: new Set(),
      conflict: false,
    };
    moduleVersions.observedVersions.add(node.version);
    if (!node.omitted) moduleVersions.selectedVersions.add(node.version);
    if (node.omitted && /conflict/i.test(node.omittedReason)) moduleVersions.conflict = true;
    artifact.moduleVersions.set(module, moduleVersions);
    node.children.forEach((child) => visit(module, child, path));
    artifacts.set(key, artifact);
  };

  parseVerboseDependencyTree(text).forEach((document) => {
    document.dependencies.forEach((node) => visit(moduleName ?? document.artifactId, node));
  });

  return [...artifacts.values()].map((artifact) => {
    const selectedVersions = [...artifact.selectedVersions].sort();
    const moduleVersions = [...artifact.moduleVersions.entries()].map(([module, values]) => ({
      module,
      selectedVersions: [...values.selectedVersions].sort(),
      observedVersions: [...values.observedVersions].sort(),
      conflict: values.conflict || values.selectedVersions.size > 1,
    }));
    return {
      groupId: artifact.groupId,
      artifactId: artifact.artifactId,
      type: artifact.type,
      classifier: artifact.classifier,
      selectedVersion: selectedVersions.length === 1 ? selectedVersions[0] : null,
      selectedVersions,
      observedVersions: [...artifact.observedVersions].sort(),
      versionSkewAcrossModules: selectedVersions.length > 1,
      conflict: moduleVersions.some((item) => item.conflict),
      moduleVersions,
      paths: artifact.paths,
    };
  });
}

function mergeDependencies(dependencies) {
  const merged = new Map();
  for (const dependency of dependencies) {
    const key = `${dependency.groupId}:${dependency.artifactId}:${dependency.version}:${dependency.type ?? "jar"}:${dependency.classifier ?? ""}`;
    const item = merged.get(key) ?? {
      ...dependency,
      scopes: [],
      paths: [],
      affectedModules: [],
      vulnerabilities: [],
    };
    for (const scope of dependency.scopes ?? [dependency.scope]) {
      if (scope && !item.scopes.includes(scope)) item.scopes.push(scope);
    }
    for (const path of dependency.paths ?? []) {
      if (!item.paths.includes(path)) item.paths.push(path);
    }
    for (const module of dependency.affectedModules ?? []) {
      if (!item.affectedModules.includes(module)) item.affectedModules.push(module);
    }
    if (dependency.depth < item.depth) {
      item.depth = dependency.depth;
      item.kind = dependency.kind;
    }
    merged.set(key, item);
  }
  return [...merged.values()];
}

function mergeDependencyInventory(inventory) {
  const merged = new Map();
  for (const artifact of inventory) {
    const key = `${artifact.groupId}:${artifact.artifactId}:${artifact.type}:${artifact.classifier}`;
    const item = merged.get(key) ?? {
      groupId: artifact.groupId,
      artifactId: artifact.artifactId,
      type: artifact.type,
      classifier: artifact.classifier,
      selectedVersions: new Set(),
      observedVersions: new Set(),
      paths: [],
      moduleVersions: new Map(),
    };
    artifact.selectedVersions.forEach((version) => item.selectedVersions.add(version));
    artifact.observedVersions.forEach((version) => item.observedVersions.add(version));
    artifact.paths.forEach((path) => item.paths.push(path));
    artifact.moduleVersions.forEach((moduleVersion) => {
      const existing = item.moduleVersions.get(moduleVersion.module) ?? {
        selectedVersions: new Set(),
        observedVersions: new Set(),
        conflict: false,
      };
      moduleVersion.selectedVersions.forEach((version) => existing.selectedVersions.add(version));
      moduleVersion.observedVersions.forEach((version) => existing.observedVersions.add(version));
      existing.conflict ||= moduleVersion.conflict;
      item.moduleVersions.set(moduleVersion.module, existing);
    });
    merged.set(key, item);
  }
  return [...merged.values()].map((artifact) => {
    const selectedVersions = [...artifact.selectedVersions].sort();
    const moduleVersions = [...artifact.moduleVersions.entries()].map(([module, values]) => ({
      module,
      selectedVersions: [...values.selectedVersions].sort(),
      observedVersions: [...values.observedVersions].sort(),
      conflict: values.conflict || values.selectedVersions.size > 1,
    }));
    return {
      groupId: artifact.groupId,
      artifactId: artifact.artifactId,
      type: artifact.type,
      classifier: artifact.classifier,
      selectedVersion: selectedVersions.length === 1 ? selectedVersions[0] : null,
      selectedVersions,
      observedVersions: [...artifact.observedVersions].sort(),
      versionSkewAcrossModules: selectedVersions.length > 1,
      conflict: moduleVersions.some((item) => item.conflict),
      moduleVersions,
      paths: artifact.paths,
    };
  });
}

async function findPomFiles(directory, relativeDirectory = "") {
  const result = [];
  const entries = await readdir(join(directory, relativeDirectory), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "target" || entry.name === "node_modules") continue;
    const relativePath = relativeDirectory ? join(relativeDirectory, entry.name) : entry.name;
    if (entry.isDirectory()) result.push(...await findPomFiles(directory, relativePath));
    else if (entry.isFile() && entry.name.toLowerCase() === "pom.xml") result.push(relativePath.replaceAll(sep, "/"));
  }
  return result;
}

async function findJavaFiles(directory, relativeDirectory = "", result = []) {
  if (result.length >= 500) return result;
  const entries = await readdir(join(directory, relativeDirectory), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "target" || entry.name === "node_modules") continue;
    const relativePath = relativeDirectory ? join(relativeDirectory, entry.name) : entry.name;
    if (entry.isDirectory()) {
      await findJavaFiles(directory, relativePath, result);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".java")) {
      result.push(relativePath.replaceAll(sep, "/"));
    }
    if (result.length >= 500) break;
  }
  return result;
}

function packageHints(dependency) {
  const hints = new Set([dependency.groupId]);
  const artifact = dependency.artifactId.toLowerCase();
  const service = artifact.replace(/^aws-java-sdk-/, "").replace(/-/g, ".");
  if (artifact.startsWith("aws-java-sdk-")) hints.add(`com.amazonaws.services.${service}`);
  if (artifact.startsWith("http")) hints.add("org.apache.http");
  if (artifact.startsWith("log4j")) hints.add("org.apache.logging.log4j");
  if (artifact.startsWith("commons-")) hints.add(`org.apache.commons.${artifact.slice(8).replace(/-/g, ".")}`);
  if (artifact.startsWith("jackson-")) hints.add("com.fasterxml.jackson");
  if (artifact === "gson") hints.add("com.google.gson");
  if (artifact === "json-path") hints.add("com.jayway.jsonpath");
  if (artifact === "jdom") hints.add("org.jdom");
  if (artifact.startsWith("poi")) hints.add("org.apache.poi");
  return [...hints];
}

async function sourceReferencesForDependencies(checkoutDir, dependencies) {
  const javaFiles = await findJavaFiles(checkoutDir);
  const references = {};
  const importPattern = /^\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+)(?:\.\*)?\s*;/;
  for (const dependency of dependencies) {
    const coordinate = `${dependency.groupId}:${dependency.artifactId}`;
    const hints = packageHints(dependency);
    const found = [];
    for (const file of javaFiles) {
      const content = await readFile(resolve(checkoutDir, file), "utf8").catch(() => "");
      if (!content) continue;
      const lines = content.split(/\r?\n/);
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const importMatch = lines[lineIndex].match(importPattern);
        if (!importMatch) continue;
        const importName = importMatch[1];
        if (!hints.some((hint) => importName === hint || importName.startsWith(`${hint}.`))) continue;
        const symbol = importName.split(".").at(-1);
        const usageLine = lines.findIndex((line, index) =>
          index > lineIndex && new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(line));
        const line = usageLine >= 0 ? usageLine : lineIndex;
        const start = Math.max(0, line - 1);
        const end = Math.min(lines.length - 1, line + 1);
        found.push({
          file,
          lineStart: start + 1,
          lineEnd: end + 1,
          symbol,
          importName,
          excerpt: lines.slice(start, end + 1).join("\n").trim(),
        });
        if (found.length >= 20) break;
      }
      if (found.length >= 20) break;
    }
    references[coordinate] = found;
  }
  return references;
}

function tagText(xml, tagName, fallback = "") {
  const pattern = new RegExp(`<(?:[^:>]+:)?${tagName}(?:\\s[^>]*)?>([^<]*)</(?:[^:>]+:)?${tagName}>`, "i");
  return xml.match(pattern)?.[1]?.trim() || fallback;
}

function xmlBlocks(xml, tagName) {
  const pattern = new RegExp(`<(?:[^:>]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[^:>]+:)?${tagName}>`, "gi");
  return [...xml.matchAll(pattern)].map((match) => match[1]);
}

function parsePomInventory(pomXml, pomPath) {
  const withoutComments = pomXml.replace(/<!--[\s\S]*?-->/g, "");
  const parentBlock = xmlBlocks(withoutComments, "parent")[0] ?? "";
  const projectXml = withoutComments.replace(
    /<(?:[^:>]+:)?parent(?:\s[^>]*)?>[\s\S]*?<\/(?:[^:>]+:)?parent>/i,
    "",
  );
  const propertiesBlock = xmlBlocks(withoutComments, "properties")[0] ?? "";
  const properties = {};
  for (const match of propertiesBlock.matchAll(/<(?:[^:>]+:)?([^ >]+)(?:\s[^>]*)?>([^<]*)<\/(?:[^:>]+:)?\1>/g)) {
    properties[match[1]] = match[2].trim();
  }
  const resolve = (value = "") => value.replace(/\$\{([^}]+)\}/g, (_, name) => properties[name] ?? `\${${name}}`);
  const dependencyBlocks = (xml) => {
    const blocks = [];
    for (const match of xml.matchAll(/<(?:[^:>]+:)?dependency(?:\s[^>]*)?>([\s\S]*?)<\/(?:[^:>]+:)?dependency>/gi)) {
      blocks.push(match[1]);
    }
    return blocks;
  };
  const dependencyList = (block) => dependencyBlocks(block).map((dependency) => {
    const exclusions = xmlBlocks(dependency, "exclusion").map((exclusion) => ({
      groupId: resolve(tagText(exclusion, "groupId")),
      artifactId: resolve(tagText(exclusion, "artifactId")),
    }));
    return {
      groupId: resolve(tagText(dependency, "groupId")),
      artifactId: resolve(tagText(dependency, "artifactId")),
      version: resolve(tagText(dependency, "version")),
      scope: resolve(tagText(dependency, "scope", "compile")),
      type: resolve(tagText(dependency, "type", "jar")),
      optional: tagText(dependency, "optional", "false").toLowerCase() === "true",
      exclusions,
    };
  });
  const managementBlock = xmlBlocks(withoutComments, "dependencyManagement")[0] ?? "";
  const projectDependencies = withoutComments.replace(/<(?:[^:>]+:)?dependencyManagement[\s\S]*?<\/(?:[^:>]+:)?dependencyManagement>/gi, "");
  const projectDependenciesBlock = xmlBlocks(projectDependencies, "dependencies")[0] ?? "";
  const profiles = xmlBlocks(withoutComments, "profile").map((profile) => ({
    id: tagText(profile, "id"),
    activeByDefault: tagText(profile, "activeByDefault", "false").toLowerCase() === "true",
  }));
  const modules = xmlBlocks(withoutComments, "modules").flatMap((block) =>
    [...block.matchAll(/<(?:[^:>]+:)?module(?:\s[^>]*)?>([^<]+)<\/(?:[^:>]+:)?module>/gi)]
      .map((match) => match[1].trim()));
  const pomDirectory = pomPath.includes("/") ? pomPath.slice(0, pomPath.lastIndexOf("/")) : "";
  const modulePoms = modules.map((module) => {
    const path = module.toLowerCase().endsWith("pom.xml") ? module : `${module}/pom.xml`;
    return pomDirectory ? `${pomDirectory}/${path}` : path;
  });
  const javaVersions = {};
  for (const name of ["java.version", "maven.compiler.source", "maven.compiler.target"]) {
    if (properties[name]) javaVersions[name] = resolve(properties[name]);
  }
  return {
    pom: pomPath,
    artifactId: resolve(tagText(projectXml, "artifactId")),
    groupId: resolve(tagText(projectXml, "groupId") || tagText(parentBlock, "groupId")),
    version: resolve(tagText(projectXml, "version") || tagText(parentBlock, "version")),
    packaging: tagText(projectXml, "packaging", "jar"),
    parent: {
      groupId: resolve(tagText(parentBlock, "groupId")),
      artifactId: resolve(tagText(parentBlock, "artifactId")),
      version: resolve(tagText(parentBlock, "version")),
    },
    modules,
    modulePoms,
    profiles,
    javaVersions,
    properties,
    dependencies: dependencyList(projectDependenciesBlock),
    managedDependencies: dependencyList(managementBlock),
  };
}

async function buildPomInventory(checkoutDir, pomPaths) {
  const modules = [];
  for (const pomPath of pomPaths) {
    const content = await readFile(resolve(checkoutDir, pomPath), "utf8");
    const module = parsePomInventory(content, pomPath);
    const moduleDirectory = resolve(checkoutDir, pomPath, "..");
    module.sourceDirectories = [];
    for (const sourceDirectory of ["src/main/java", "src/test/java"]) {
      const sourcePath = resolve(moduleDirectory, sourceDirectory);
      if ((await stat(sourcePath).catch(() => null))?.isDirectory()) {
        module.sourceDirectories.push(sourcePath.slice(resolve(checkoutDir).length + 1).replaceAll(sep, "/"));
      }
    }
    modules.push(module);
  }
  return {
    moduleCount: modules.length,
    modules,
  };
}

function dependenciesFromText(text) {
  const result = new Map();
  const coordinatePattern = /([A-Za-z0-9_.-]+):([^:\s]+):([^:\s]+):([^:\s]+):([^:\s]+)/g;
  for (const line of text.split(/\r?\n/)) {
    if (!/^\[INFO\]\s+[|+\\ -]/.test(line)) continue;
    for (const match of line.matchAll(coordinatePattern)) {
      const [, groupId, artifactId, , version, scope] = match;
      if (version === "?" || version.startsWith("(")) continue;
      result.set(`${groupId}:${artifactId}:${version}`, { groupId, artifactId, version, scope });
    }
  }
  return [...result.values()];
}

function relocationsFromMavenOutput(text) {
  const relocations = new Map();
  const pattern = /The artifact\s+([^\s:]+):([^\s:]+):[^:\s]+:([^\s]+)\s+has been relocated to\s+([^\s:]+):([^\s:]+):[^:\s]+:([^\s]+)/gi;
  for (const match of text.matchAll(pattern)) {
    const [, fromGroup, fromArtifact, fromVersion, toGroup, toArtifact, toVersion] = match;
    const from = `${fromGroup}:${fromArtifact}:${fromVersion}`;
    const to = `${toGroup}:${toArtifact}:${toVersion}`;
    relocations.set(from, { from, to });
  }
  return [...relocations.values()];
}

function attachRelocations(dependencies, relocations) {
  for (const relocation of relocations) {
    for (const dependency of dependencies) {
      const coordinate = `${dependency.groupId}:${dependency.artifactId}:${dependency.version}`;
      if (coordinate === relocation.from || coordinate === relocation.to) {
        dependency.relocation = {
          from: relocation.from,
          to: relocation.to,
          role: coordinate === relocation.from ? "Relocated from" : "Relocated target",
        };
      }
    }
  }
}

async function getVulnerabilityResults(dependencies) {
  const matches = new Map();
  for (let index = 0; index < dependencies.length; index += 100) {
    const batch = dependencies.slice(index, index + 100);
    const response = await fetch("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        queries: batch.map(({ groupId, artifactId, version }) => ({
          package: { name: `${groupId}:${artifactId}`, ecosystem: "Maven" },
          version,
        })),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`OSV vulnerability lookup failed (${response.status}).`);
    const data = await response.json();
    for (let offset = 0; offset < batch.length; offset += 1) {
      matches.set(`${batch[offset].groupId}:${batch[offset].artifactId}:${batch[offset].version}`, data.results?.[offset]?.vulns ?? []);
    }
  }
  return matches;
}

async function enrichVulnerabilityDetails(vulnerabilityMap) {
  const unique = new Map();
  for (const vulnerabilities of vulnerabilityMap.values()) {
    for (const vulnerability of vulnerabilities) {
      if (vulnerability.id && !unique.has(vulnerability.id)) unique.set(vulnerability.id, vulnerability);
    }
  }

  const detailsById = new Map();
  const errors = [];
  const entries = [...unique.values()];
  for (let index = 0; index < entries.length; index += 10) {
    const results = await Promise.all(entries.slice(index, index + 10).map(async (vulnerability) => {
      try {
        const response = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(vulnerability.id)}`, {
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`OSV advisory detail lookup failed (${response.status}).`);
        const details = await response.json();
        return { id: vulnerability.id, details };
      } catch (error) {
        return { id: vulnerability.id, error: error.message || "OSV advisory detail lookup failed." };
      }
    }));
    for (const result of results) {
      if (result.details) detailsById.set(result.id, result.details);
      else errors.push(`${result.id}: ${result.error}`);
    }
  }

  for (const [key, vulnerabilities] of vulnerabilityMap) {
    vulnerabilityMap.set(key, vulnerabilities.map((vulnerability) =>
      detailsById.has(vulnerability.id)
        ? { ...vulnerability, ...detailsById.get(vulnerability.id) }
        : vulnerability));
  }
  return errors;
}

function severityOf(vulnerability) {
  const scores = (vulnerability.severity ?? [])
    .map(({ score }) => Number.parseFloat(score))
    .filter(Number.isFinite);
  const score = scores.length ? Math.max(...scores) : null;
  const declaredSeverity = vulnerability.database_specific?.severity
    ?? vulnerability.ecosystem_specific?.severity
    ?? "Unknown";
  if (score === null) {
    const label = ["critical", "high", "moderate", "medium", "low"].find(
      (severity) => String(declaredSeverity).toLowerCase() === severity,
    );
    const normalized = label === "moderate" ? "medium" : label;
    return { label: normalized ? `${normalized[0].toUpperCase()}${normalized.slice(1)}` : "Unknown", score: null };
  }
  if (score >= 9) return { label: "Critical", score };
  if (score >= 7) return { label: "High", score };
  if (score >= 4) return { label: "Medium", score };
  return { label: "Low", score };
}

function fixedVersions(vulnerability, dependency) {
  const versions = new Set();
  for (const affected of vulnerability.affected ?? []) {
    const packageName = affected.package?.name;
    if (packageName && packageName !== `${dependency.groupId}:${dependency.artifactId}`) continue;
    for (const range of affected.ranges ?? []) {
      for (const event of range.events ?? []) {
        if (event.fixed && isStableVersion(event.fixed)) versions.add(event.fixed);
      }
    }
  }
  return [...versions].sort(compareVersions);
}

async function latestStableVersion(dependency) {
  const path = `${dependency.groupId.replaceAll(".", "/")}/${dependency.artifactId}/maven-metadata.xml`;
  const response = await fetch(`https://repo.maven.apache.org/maven2/${path}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const metadata = await response.text();
  const release = metadata.match(/<release>\s*([^<]+)\s*<\/release>/i)?.[1]?.trim();
  const versions = [...metadata.matchAll(/<version>\s*([^<]+)\s*<\/version>/gi)]
    .map((match) => match[1].trim())
    .filter(isStableVersion);
  if (release && isStableVersion(release)) versions.push(release);
  return versions.sort(compareVersions).at(-1) ?? null;
}

async function recommendationsFor(dependencies, findings) {
  const candidates = new Map();
  for (const finding of findings) {
    const key = `${finding.dependency.groupId}:${finding.dependency.artifactId}`;
    if (!candidates.has(key)) candidates.set(key, { dependency: finding.dependency, fixed: [] });
    candidates.get(key).fixed.push(...finding.fixedVersions);
  }

  const entries = [...candidates.values()];
  const prepared = [];
  for (let index = 0; index < entries.length; index += 10) {
    const batch = await Promise.all(entries.slice(index, index + 10).map(async ({ dependency, fixed }) => {
    const fixedVersion = [...new Set(fixed)]
      .filter((version) => compareVersions(version, dependency.version) > 0)
      .sort(compareVersions)
      .at(-1) ?? null;
    let latest = null;
    try {
      latest = await latestStableVersion(dependency);
    } catch (error) {
      console.warn(`Could not read Maven metadata for ${dependency.groupId}:${dependency.artifactId}: ${error.message}`);
    }
    const candidateVersions = [...new Set([latest, fixedVersion])]
      .filter((version) => version && compareVersions(version, dependency.version) > 0)
      .sort((left, right) => compareVersions(right, left));
      return { dependency, latest, candidateVersions };
    }));
    prepared.push(...batch);
  }
  const candidatesToCheck = prepared.flatMap(({ dependency, candidateVersions }) =>
    candidateVersions.map((version) => ({ ...dependency, version })));
  const candidateResults = candidatesToCheck.length
    ? await getVulnerabilityResults(candidatesToCheck)
    : new Map();

  return prepared.map(({ dependency, latest, candidateVersions }) => {
    const version = candidateVersions.find((candidate) =>
      (candidateResults.get(`${dependency.groupId}:${dependency.artifactId}:${candidate}`) ?? []).length === 0,
    ) ?? null;
    return {
      coordinate: `${dependency.groupId}:${dependency.artifactId}`,
      currentVersion: dependency.version,
      suggestedVersion: version,
      basis: version
        ? version === latest
          ? "Latest stable Maven Central release; no OSV advisories matched this version."
          : "Stable fixed version reported by OSV; no OSV advisories matched this version."
        : "No newer stable version was verified against OSV.",
      knownFixedVersions: [...new Set(candidates.get(`${dependency.groupId}:${dependency.artifactId}`).fixed)].sort(compareVersions),
      metadataChecked: Boolean(latest),
    };
  });
}

async function findMavenCommand() {
  const commandName = process.platform === "win32" ? "mvn.cmd" : "mvn";
  const configured = process.env.MAVEN_CMD;
  const pathValue = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const pathCandidates = pathValue.split(process.platform === "win32" ? ";" : ":")
    .filter(Boolean)
    .map((directory) => join(directory, commandName));
  const homeCandidates = [];

  if (process.env.MAVEN_HOME) homeCandidates.push(join(process.env.MAVEN_HOME, "bin", commandName));
  if (process.env.M2_HOME) homeCandidates.push(join(process.env.M2_HOME, "bin", commandName));
  if (process.platform === "win32") {
    const entries = await readdir(homedir(), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^apache-maven-.*-bin$/i.test(entry.name)) continue;
      const distribution = join(homedir(), entry.name);
      const nested = await readdir(distribution, { withFileTypes: true }).catch(() => []);
      for (const child of nested) {
        if (child.isDirectory() && /^apache-maven-/i.test(child.name)) {
          homeCandidates.push(join(distribution, child.name, "bin", commandName));
        }
      }
      homeCandidates.push(join(distribution, "bin", commandName));
    }
  }

  const candidates = configured
    ? [configured]
    : [...homeCandidates, ...pathCandidates, commandName];
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(configured
    ? `Maven executable not found at MAVEN_CMD=${configured}. Set MAVEN_CMD to the full path of mvn.cmd or mvn.`
    : "Maven is not available to the running server. Install Maven, add its bin directory to PATH, or set MAVEN_CMD to the full path of mvn.cmd.");
}

async function runMaven(args, options) {
  const mavenCommand = await findMavenCommand();
  return execFileAsync(mavenCommand, args, {
    ...options,
    ...(process.platform === "win32" ? { shell: true } : {}),
  });
}

async function resolvePomDependencies(pomFile, pomPath, workDir, checkoutDir, index) {
  const treeFile = join(workDir, `dependency-tree-${index}.json`);
  const mavenArgs = [
    "-B", "-ntp", "-Dstyle.color=never", "-f", pomFile,
    "-Dverbose",
    "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:tree",
    "-DoutputType=json", `-DoutputFile=${treeFile}`,
  ];
  let mavenOutput = "";
  try {
    const execution = await runMaven(mavenArgs, {
      cwd: checkoutDir,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, MAVEN_OPTS: `${process.env.MAVEN_OPTS ?? ""} -Dstyle.color=never`.trim() },
    });
    mavenOutput = `${execution.stdout}\n${execution.stderr}`;
  } catch (error) {
    mavenOutput = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
    if (error.code === "ENOENT") {
      throw new Error("Maven (mvn) is required on the server to resolve transitive dependencies. Install Maven and retry.");
    }
    if (error.killed || error.signal) throw new Error(`Maven dependency resolution timed out for ${pomPath}.`);
    const details = mavenOutput.split(/\r?\n/).filter((line) => /\[ERROR\]/.test(line)).slice(-3).join(" ");
    throw new Error(details || `Maven could not resolve ${pomPath}: ${error.message}`);
  }

  let dependencies = [];
  let treeParsed = false;
  try {
    const tree = JSON.parse(await readFile(treeFile, "utf8"));
    const projectCoordinates = `${tree.groupId ?? ""}:${tree.artifactId ?? ""}`;
    dependencies = dependenciesFromTree(tree, projectCoordinates);
    treeParsed = true;
  } catch {
    dependencies = dependenciesFromText(mavenOutput);
  }
  if (!dependencies.length && !treeParsed && /\[INFO\].*No dependencies/i.test(mavenOutput)) {
    treeParsed = true;
  }
  if (!dependencies.length && !treeParsed) {
    const detail = mavenOutput.split(/\r?\n/).filter((line) => /\[ERROR\]/.test(line)).slice(-3).join(" ");
    throw new Error(detail || `Maven completed without a dependency tree for ${pomPath}.`);
  }
  dependencies.forEach((dependency) => {
    dependency.affectedModules = [pomPath];
  });
  return {
    dependencies,
    relocations: relocationsFromMavenOutput(mavenOutput),
    dependencyInventory: dependencyInventoryFromVerbose(mavenOutput, pomPath),
  };
}

function parseCoordinate(input) {
  const parts = String(input ?? "").trim().split(":");
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) {
    throw new Error("Use a Maven coordinate in groupId:artifactId or groupId:artifactId:version form.");
  }
  return { groupId: parts[0], artifactId: parts[1], version: parts[2] ?? null };
}

function parseSuccessorMappings(text) {
  const mappings = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const source = parseCoordinate(trimmed.slice(0, separator));
    const target = parseCoordinate(trimmed.slice(separator + 1));
    mappings.push({
      source: { groupId: source.groupId, artifactId: source.artifactId },
      target: { groupId: target.groupId, artifactId: target.artifactId },
      sourceVersion: source.version,
      targetVersion: target.version,
      configured: true,
    });
  }
  return mappings;
}

async function analyzeCoordinate(input, successorMappings = []) {
  const coordinate = parseCoordinate(input);
  const version = coordinate.version ?? await latestStableVersion({
    groupId: coordinate.groupId,
    artifactId: coordinate.artifactId,
  });
  if (!version) {
    throw new Error(`No stable Maven version could be resolved for ${coordinate.groupId}:${coordinate.artifactId}.`);
  }
  const dependency = {
    groupId: coordinate.groupId,
    artifactId: coordinate.artifactId,
    version,
    type: "jar",
    classifier: null,
    scope: "compile",
    scopes: ["compile"],
    depth: 1,
    kind: "Direct",
    paths: [`${coordinate.groupId}:${coordinate.artifactId}:${version}`],
    versionStatus: isStableVersion(version) ? "Stable" : "Pre-release",
    vulnerabilities: [],
    relocation: null,
    affectedModules: [],
  };
  const vulnerabilityMap = await getVulnerabilityResults([dependency]);
  await enrichVulnerabilityDetails(vulnerabilityMap);
  const findings = [];
  for (const vulnerability of vulnerabilityMap.get(`${dependency.groupId}:${dependency.artifactId}:${dependency.version}`) ?? []) {
    const fixed = fixedVersions(vulnerability, dependency);
    const finding = {
      id: vulnerability.id,
      aliases: vulnerability.aliases ?? [],
      summary: vulnerability.summary || vulnerability.details?.slice(0, 500) || "No summary provided by OSV.",
      modified: vulnerability.modified ?? null,
      references: (vulnerability.references ?? []).slice(0, 4).map(({ url }) => url),
      severity: severityOf(vulnerability),
      fixedVersions: fixed,
    };
    dependency.vulnerabilities.push({
      id: finding.id,
      severity: finding.severity.label,
      aliases: finding.aliases,
    });
    findings.push({ ...finding, dependency });
  }
  const metadataWarnings = [];
  try {
    const lifecycleData = await enrichDependencies([dependency]);
    Object.assign(dependency, lifecycleData[0]);
  } catch (error) {
    metadataWarnings.push(`Release lifecycle enrichment failed: ${error.message}`);
  }
  const recommendations = await recommendationsFor([dependency], findings);
  const report = {
    project: `${coordinate.groupId}:${coordinate.artifactId}:${version}`,
    affectedModules: [],
    scanMode: "coordinate",
    scannedModuleCount: 0,
    failedModuleCount: 0,
    trigger: "on-demand",
    analyzedAt: new Date().toISOString(),
    dependencyCount: 1,
    directDependencyCount: 1,
    transitiveDependencyCount: 0,
    stableDependencyCount: isStableVersion(version) ? 1 : 0,
    preReleaseDependencyCount: isStableVersion(version) ? 0 : 1,
    vulnerableDependencyCount: findings.length ? 1 : 0,
    metadataWarnings,
    relocations: [],
    dependencies: [dependency],
    findings,
    recommendations,
    configuredSuccessors: successorMappings,
  };
  report.migrationPlan = buildMigrationPlan(report);
  return report;
}

async function analyzeCoordinates(inputs, successorMappings = []) {
  const reports = [];
  for (const input of inputs) {
    reports.push(await analyzeCoordinate(input, successorMappings));
  }
  if (reports.length === 1) return reports[0];
  const dependencies = reports.flatMap((report) => report.dependencies);
  const findings = reports.flatMap((report) => report.findings);
  const recommendations = reports.flatMap((report) => report.recommendations);
  const report = {
    project: inputs.join(", "),
    affectedModules: [],
    scanMode: "coordinate",
    scannedModuleCount: 0,
    failedModuleCount: 0,
    trigger: "on-demand",
    analyzedAt: new Date().toISOString(),
    dependencyCount: dependencies.length,
    directDependencyCount: dependencies.length,
    transitiveDependencyCount: 0,
    stableDependencyCount: dependencies.filter(({ versionStatus }) => versionStatus === "Stable").length,
    preReleaseDependencyCount: dependencies.filter(({ versionStatus }) => versionStatus !== "Stable").length,
    vulnerableDependencyCount: new Set(findings.map(({ dependency }) =>
      `${dependency.groupId}:${dependency.artifactId}:${dependency.version}`)).size,
    metadataWarnings: reports.flatMap((item) => item.metadataWarnings),
    relocations: [],
    dependencies,
    findings,
    recommendations,
    configuredSuccessors: successorMappings,
  };
  report.migrationPlan = buildMigrationPlan(report);
  return report;
}

async function analyzeProject(inputUrl, trigger = "on-demand") {
  const parsed = parseGitHubUrl(inputUrl);
  const { owner, repository } = parsed;
  let branch = parsed.branch;
  if (!branch) {
    try {
      branch = await getDefaultBranch(owner, repository);
    } catch {
      branch = "HEAD";
    }
  }

  const workDir = await mkdtemp(join(tmpdir(), "evolvo-maven-"));
  const checkoutDir = join(workDir, "source");
  try {
    await mkdir(checkoutDir, { recursive: true });
    const archive = await downloadArchive(owner, repository, branch);
    await extractArchive(archive, checkoutDir);

    const pomPaths = parsed.kind === "pom"
      ? [parsed.pomPath]
      : await findPomFiles(checkoutDir);
    if (!pomPaths.length) throw new Error("No pom.xml files were found in this repository.");
    if (pomPaths.length > 60) {
      throw new Error(`The repository contains ${pomPaths.length} POM files. The safety limit is 60 modules per scan.`);
    }

    const pomInventory = await buildPomInventory(checkoutDir, pomPaths);
    const dependenciesByModule = [];
    const dependencyInventoryByModule = [];
    const relocationMap = new Map();
    const moduleErrors = [];
    for (let index = 0; index < pomPaths.length; index += 1) {
      const pomPath = pomPaths[index];
      const pomFile = resolve(checkoutDir, pomPath);
      if (!pomFile.startsWith(`${resolve(checkoutDir)}${sep}`)) {
        throw new Error("A POM path is outside the cloned repository.");
      }
      const pomStat = await stat(pomFile).catch(() => null);
      if (!pomStat?.isFile()) {
        moduleErrors.push(`${pomPath}: POM file not found`);
        continue;
      }
      try {
        const resolved = await resolvePomDependencies(pomFile, pomPath, workDir, checkoutDir, index);
        dependenciesByModule.push(...resolved.dependencies);
        dependencyInventoryByModule.push(...resolved.dependencyInventory);
        resolved.relocations.forEach((relocation) => relocationMap.set(relocation.from, relocation));
      } catch (error) {
        if (parsed.kind === "pom") throw error;
        moduleErrors.push(`${pomPath}: ${error.message}`);
      }
    }
    if (!dependenciesByModule.length && moduleErrors.length) {
      throw new Error(`Maven could not resolve any repository modules. ${moduleErrors.slice(-3).join(" ")}`);
    }
    const dependencies = mergeDependencies(dependenciesByModule);
    const dependencyInventory = mergeDependencyInventory(dependencyInventoryByModule);
    const sourceReferences = await sourceReferencesForDependencies(checkoutDir, dependencies);
    const relocationInfo = [...relocationMap.values()];

    const vulnerabilityMap = await getVulnerabilityResults(dependencies);
    const advisoryDetailErrors = await enrichVulnerabilityDetails(vulnerabilityMap);
    const findings = [];
    attachRelocations(dependencies, relocationInfo);
    for (const dependency of dependencies) {
      const key = `${dependency.groupId}:${dependency.artifactId}:${dependency.version}`;
      for (const vulnerability of vulnerabilityMap.get(key) ?? []) {
        const fixed = fixedVersions(vulnerability, dependency);
        const finding = {
          id: vulnerability.id,
          aliases: vulnerability.aliases ?? [],
          summary: vulnerability.summary || vulnerability.details?.slice(0, 500) || "No summary provided by OSV.",
          modified: vulnerability.modified ?? null,
          references: (vulnerability.references ?? []).slice(0, 4).map(({ url }) => url),
          severity: severityOf(vulnerability),
          fixedVersions: fixed,
        };
        dependency.vulnerabilities.push({
          id: finding.id,
          severity: finding.severity.label,
          aliases: finding.aliases,
        });
        findings.push({ ...finding, dependency });
      }
    }

    const metadataWarnings = [
      ...moduleErrors,
      ...advisoryDetailErrors.map((error) => `OSV advisory detail enrichment failed: ${error}`),
    ];
    try {
      const lifecycleData = await enrichDependencies(dependencies);
      dependencies.forEach((dependency, index) => Object.assign(dependency, lifecycleData[index]));
    } catch (error) {
      const lifecycleError = error.message || "metadata sources are unavailable.";
      metadataWarnings.push(`Release lifecycle enrichment failed: ${lifecycleError}`);
      for (const dependency of dependencies) {
        dependency.lifecycle = {
          error: `Release lifecycle enrichment failed: ${lifecycleError}`,
          maintenance: { status: "Unknown", reason: "Lifecycle metadata enrichment failed; no maintenance status was inferred." },
          pomRelocation: { chain: [], cycleDetected: false },
        };
      }
    }

    const recommendations = await recommendationsFor(dependencies, findings);
    const directCount = dependencies.filter(({ kind }) => kind === "Direct").length;
    const stableCount = dependencies.filter(({ versionStatus }) => versionStatus === "Stable").length;
    const report = {
      project: parsed.kind === "pom"
        ? `${owner}/${repository}/${parsed.pomPath}`
        : `${owner}/${repository}`,
      affectedModules: pomPaths,
      moduleInventory: pomInventory,
      dependencyInventory,
      sourceReferences,
      scanMode: parsed.kind === "pom" ? "single-pom" : "repository",
      scannedModuleCount: pomPaths.length - moduleErrors.length,
      failedModuleCount: moduleErrors.length,
      trigger,
      analyzedAt: new Date().toISOString(),
      dependencyCount: dependencies.length,
      directDependencyCount: directCount,
      transitiveDependencyCount: dependencies.length - directCount,
      stableDependencyCount: stableCount,
      preReleaseDependencyCount: dependencies.length - stableCount,
      vulnerableDependencyCount: new Set(findings.map(({ dependency }) => `${dependency.groupId}:${dependency.artifactId}`)).size,
      metadataWarnings,
      relocations: relocationInfo,
      dependencies,
      findings,
      recommendations,
    };
    report.migrationPlan = buildMigrationPlan(report);
    return report;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function storeAnalysisContext(report) {
  const now = Date.now();
  for (const [id, entry] of analysisContexts) {
    if (entry.expiresAt <= now) analysisContexts.delete(id);
  }
  while (analysisContexts.size >= 20) {
    analysisContexts.delete(analysisContexts.keys().next().value);
  }
  const id = randomUUID();
  analysisContexts.set(id, { report, expiresAt: now + ANALYSIS_CONTEXT_TTL_MS });
  return id;
}

async function readJsonBody(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > maxRequestBytes) throw new Error("Request body is too large.");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

function clientAddress(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (process.env.TRUST_PROXY === "true" && typeof forwarded === "string") {
    return forwarded.split(",")[0].trim();
  }
  return request.socket.remoteAddress ?? "unknown";
}

function checkAnalysisRateLimit(request) {
  const address = clientAddress(request);
  const now = Date.now();
  for (const [key, entry] of analysisRequests) {
    if (entry.resetAt <= now) analysisRequests.delete(key);
  }
  const entry = analysisRequests.get(address);
  if (!entry || entry.resetAt <= now) {
    analysisRequests.set(address, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= analysisRateLimit) return false;
  entry.count += 1;
  return true;
}

function acquireAnalysisSlot() {
  if (activeAnalyses.size >= maxConcurrentAnalyses) return null;
  const id = randomUUID();
  activeAnalyses.set(id, true);
  return id;
}

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  if (request.method === "GET" && pathname === "/health") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ status: "ok", service: "evolvo" }));
    return;
  }
  if (request.method === "POST" && pathname === "/api/analyze") {
    if (!checkAnalysisRateLimit(request)) {
      return sendJson(response, 429, { error: "Analysis rate limit exceeded. Retry in a minute." });
    }
    const slot = acquireAnalysisSlot();
    if (!slot) {
      return sendJson(response, 503, { error: "Evolvo is busy. Retry shortly." });
    }
    try {
      const body = await readJsonBody(request);
      if (typeof body.coordinate === "string" && body.coordinate.trim()) {
        const report = await analyzeCoordinates([body.coordinate.trim()]);
        report.reportId = storeAnalysisContext(report);
        return sendJson(response, 200, report);
      }
      if (typeof body.pomUrl !== "string" || !body.pomUrl.trim()) {
        return sendJson(response, 400, { error: "Provide a GitHub repository/POM URL or Maven coordinate." });
      }
      const report = await analyzeProject(body.pomUrl.trim());
      report.reportId = storeAnalysisContext(report);
      return sendJson(response, 200, report);
    } catch (error) {
      const status = /valid public GitHub|valid public HTTPS GitHub|GitHub file link|must point|branch or POM path|Request body|Provide a GitHub|Maven coordinate/.test(error.message) ? 400 : 502;
      return sendJson(response, status, { error: error.message || "Analysis failed." });
    } finally {
      activeAnalyses.delete(slot);
    }
  }

  if (request.method === "POST" && pathname === "/api/ask") {
    try {
      const body = await readJsonBody(request);
      if (typeof body.reportId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.reportId)) {
        return sendJson(response, 400, { error: "A valid analysis report ID is required." });
      }
      if (typeof body.question !== "string" || !body.question.trim() || body.question.length > 1500) {
        return sendJson(response, 400, { error: "Enter a question of 1–1,500 characters." });
      }
      const context = analysisContexts.get(body.reportId);
      if (!context || context.expiresAt <= Date.now()) {
        analysisContexts.delete(body.reportId);
        return sendJson(response, 404, { error: "This analysis has expired. Analyze the project again to start a new conversation." });
      }
      const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
      const answer = await answerQuestion(context.report, body.question.trim(), history);
      return sendJson(response, 200, answer);
    } catch (error) {
      const status = /Request body/.test(error.message) ? 400 : 502;
      return sendJson(response, status, { error: error.message || "Ask Evolvo could not answer this question." });
    }
  }

  const asset = pathname === "/" ? "index.html" : pathname === "/about" ? "about.html" : pathname.slice(1);
  if (request.method === "GET" && ["index.html", "about.html", "app.js", "report.mjs", "styles.css"].includes(asset)) {
    try {
      const content = await readFile(join(publicDir, asset));
      const contentType = asset.endsWith(".html") ? "text/html; charset=utf-8" : asset.endsWith(".js") || asset.endsWith(".mjs") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8";
      response.writeHead(200, { "content-type": contentType, "x-content-type-options": "nosniff" });
      response.end(content);
    } catch {
      sendJson(response, 404, { error: "Not found." });
    }
    return;
  }
  sendJson(response, 404, { error: "Not found." });
});

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  server.listen(port, host, () => {
    console.log(`Evolvo running at http://${host}:${port}`);
  });
}

export {
  attachRelocations,
  compareVersions,
  dependenciesFromTree,
  dependencyInventoryFromVerbose,
  fixedVersions,
  isStableVersion,
  analyzeProject,
  parseGitHubPomUrl,
  parseGitHubUrl,
  parseCoordinate,
  sourceReferencesForDependencies,
  parsePomInventory,
  parseVerboseDependencyTree,
  parseSuccessorMappings,
  analyzeCoordinate,
  analyzeCoordinates,
  relocationsFromMavenOutput,
  severityOf,
};
