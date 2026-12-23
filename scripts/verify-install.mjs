import { spawn } from "node:child_process";
import { createServer } from "node:net";

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close(() => port ? resolve(port) : reject(new Error("Could not allocate a test port.")));
    });
  });
}

async function waitForHealth(url, process, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error(`Evolvo exited before health verification (${process.exitCode}).`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const body = await response.json();
        if (body.status === "ok") return;
      }
    } catch {
      // Retry until the server reaches the health endpoint.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Evolvo did not become healthy within 15 seconds.");
}

async function main() {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  try {
    await waitForHealth(`http://127.0.0.1:${port}/health`, child);
    console.log(`Evolvo health check passed at http://127.0.0.1:${port}/health`);
  } finally {
    child.kill();
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 2_000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  if (output && process.env.DEBUG_EVOLVO_VERIFY === "true") process.stdout.write(output);
}

main().catch((error) => {
  console.error(error.message || "Installation verification failed.");
  process.exitCode = 1;
});
