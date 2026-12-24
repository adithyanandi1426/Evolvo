import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildMigrationPlan } from "./lib/migration-workflow.mjs";
import {
  analyzeCoordinates,
  analyzeProject,
  parseSuccessorMappings,
} from "./server.mjs";

function parseArguments(argumentsList) {
  const options = {
    pomUrl: null,
    output: null,
    trigger: "on-demand",
    coordinates: [],
    successors: null,
    help: false,
  };
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--pom-url") options.pomUrl = argumentsList[++index] ?? null;
    else if (argument === "--out") options.output = argumentsList[++index] ?? null;
    else if (argument === "--trigger") options.trigger = argumentsList[++index] ?? "on-demand";
    else if (argument === "--coordinate") options.coordinates.push(argumentsList[++index] ?? "");
    else if (argument === "--successors") options.successors = argumentsList[++index] ?? null;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function usage() {
  return [
    "Usage:",
    "  npm run migration -- --pom-url <github-repository-or-pom-url> [--out <file>] [--trigger on-demand|scheduled]",
    "  npm run migration -- --coordinate <groupId:artifactId[:version]> [--coordinate ...] [--successors <file>] [--out <file>]",
    "",
    "The command writes a machine-readable migration plan to stdout or --out.",
  ].join("\n");
}

async function main(argumentsList = process.argv.slice(2)) {
  const options = parseArguments(argumentsList);
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.pomUrl && options.coordinates.length === 0) {
    throw new Error("Provide --pom-url or at least one --coordinate.");
  }
  if (options.pomUrl && options.coordinates.length > 0) {
    throw new Error("Use --pom-url or --coordinate, not both.");
  }
  let successorMappings = [];
  if (options.successors) {
    successorMappings = parseSuccessorMappings(await readFile(resolve(options.successors), "utf8"));
  }
  const report = options.pomUrl
    ? await analyzeProject(options.pomUrl, options.trigger)
    : await analyzeCoordinates(options.coordinates, successorMappings);
  const plan = buildMigrationPlan(report);
  const json = `${JSON.stringify(plan, null, 2)}\n`;
  if (options.output) {
    await writeFile(resolve(options.output), json, "utf8");
    console.log(`Migration plan written to ${resolve(options.output)}`);
  } else {
    process.stdout.write(json);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message || "Migration plan generation failed.");
    process.exitCode = 1;
  });
}

export { parseArguments, usage };
