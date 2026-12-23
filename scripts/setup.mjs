import { access, copyFile, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function nodeVersionSupported(version = process.version) {
  const match = version.match(/^v?(\d+)/);
  return match ? Number(match[1]) >= 20 : false;
}

function mavenCandidates(configured = process.env.MAVEN_CMD) {
  const command = process.platform === "win32" ? "mvn.cmd" : "mvn";
  return configured ? [configured] : [command];
}

function mavenAvailable(configured = process.env.MAVEN_CMD) {
  for (const command of mavenCandidates(configured)) {
    const result = spawnSync(command, ["-v"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      timeout: 15_000,
    });
    if (!result.error && result.status === 0) return { available: true, command };
  }
  return { available: false, command: mavenCandidates(configured)[0] };
}

async function createNativeEnvironment(root) {
  const destination = resolve(root, ".env");
  try {
    await access(destination, constants.F_OK);
    return false;
  } catch {
    const source = await readFile(resolve(root, ".env.example"), "utf8");
    const nativeEnvironment = source.replace(/^HOST=0\.0\.0\.0$/m, "HOST=127.0.0.1");
    await writeFile(destination, nativeEnvironment, "utf8");
    return true;
  }
}

async function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  if (!nodeVersionSupported()) {
    throw new Error(`Node.js 20 or newer is required; found ${process.version}.`);
  }

  const maven = mavenAvailable();
  if (!maven.available) {
    throw new Error(
      `Apache Maven was not found (${maven.command}). Install Maven and add it to PATH, or set MAVEN_CMD.`,
    );
  }

  const createdEnvironment = await createNativeEnvironment(root);
  console.log(`Node.js ${process.version} detected.`);
  console.log(`Apache Maven detected (${maven.command}).`);
  console.log(createdEnvironment ? "Created .env with loopback defaults." : "Kept existing .env.");
  console.log("Native setup is ready.");
  console.log("Next: npm run verify");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message || "Native setup failed.");
    process.exitCode = 1;
  });
}

export { createNativeEnvironment, mavenCandidates, nodeVersionSupported };
