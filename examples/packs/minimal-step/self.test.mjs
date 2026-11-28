import assert from "node:assert/strict";
import nodes from "./index.mjs";

const { run } = nodes["minimal-step/step"];
const config = { prefix: "Hi " };
assert.equal(run({ config, inputs: {} }).outputs.out, "Hi world");
assert.equal(run({ config, inputs: { in: " Ada " } }).outputs.out, "Hi Ada");
assert.throws(() => run({ config, inputs: { in: " " } }), /Enter a name/);
