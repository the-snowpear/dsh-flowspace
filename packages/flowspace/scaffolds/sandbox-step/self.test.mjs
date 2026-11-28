import assert from "node:assert/strict";
import nodes from "./index.mjs";

const step = nodes["sandbox-step/step"];
assert.deepEqual(step.run({ config: { prefix: "Hi " }, inputs: { in: "Ada" } }),
  { outputs: { out: "Hi Ada" } });
