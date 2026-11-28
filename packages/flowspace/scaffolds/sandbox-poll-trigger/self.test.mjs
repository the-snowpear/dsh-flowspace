import assert from "node:assert/strict";
import nodes from "./index.mjs";

const trigger = nodes["sandbox-poll-trigger/tick"];
assert.deepEqual(trigger.poll({}), { cursor: 0, events: [] });
assert.deepEqual(trigger.poll({ cursor: 0 }), { cursor: 1, events: [trigger.sample()] });
assert.equal(trigger.sample().outputs.out, "Tick 1");
