import test from "node:test";
import assert from "node:assert/strict";
import {
  mavenCandidates,
  nodeVersionSupported,
} from "../scripts/setup.mjs";

test("native setup accepts supported Node.js versions", () => {
  assert.equal(nodeVersionSupported("v20.0.0"), true);
  assert.equal(nodeVersionSupported("v22.12.0"), true);
  assert.equal(nodeVersionSupported("v18.20.0"), false);
});

test("native setup uses an explicit Maven command when configured", () => {
  assert.deepEqual(mavenCandidates("C:\\tools\\maven\\bin\\mvn.cmd"), [
    "C:\\tools\\maven\\bin\\mvn.cmd",
  ]);
});
