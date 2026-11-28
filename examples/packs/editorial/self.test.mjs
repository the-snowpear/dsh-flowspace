import assert from "node:assert/strict";
import test from "node:test";
import nodes from "./index.mjs";

test("a draft publishes previews before the final copy", async () => {
  const draft = nodes["editorial/draft"], progress = [];
  const run = draft.run({ config: { title: "Copy" }, inputs: {} }, { progress: ratio => progress.push(ratio) });
  assert.equal((await run.next()).value.summary, "Copy · outline");
  assert.equal((await run.next()).value.summary, "Copy · proof");
  assert.deepEqual(await run.next(), { done: true, value: { outputs: { out: "Copy" }, summary: "Copy" } });
  assert.deepEqual(progress, [0.5]);
});
