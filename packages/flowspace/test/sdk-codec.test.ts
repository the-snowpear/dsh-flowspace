import assert from "node:assert/strict";
import test from "node:test";
import { isTypertRemoteMethod } from "@deepseek-ai/dsh-typert-protocol/remote-info";
import type { InvocationDescriptor } from "@deepseek-ai/dsh-typert-protocol/types";
import { TYPERT } from "../lib/typert.host.js";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";

test("published Typert preserves SDK template literal constraints on the RPC boundary", () => {
  const method = (TYPERT as { invocations: readonly InvocationDescriptor[] }).invocations
    .find(method => method.namespace === "flowspace" && method.method === "save");
  assert.ok(method && isTypertRemoteMethod(method));
  const schema = method.input({ strict: true }).create();
  const document = emptyDocument();
  const node = newFlowNode("demo/typed", 0, 0);
  document.nodes.push(node);
  node.resolvedPorts = [{ id: "out", role: "continuation", direction: "out", dataType: "demo/value", typeGroup: "$T", allowedTypes: ["demo/value"] }];
  assert.deepEqual(schema.parse({ document }), { document });
  for (const invalid of [
    { dataType: "unqualified" }, { typeGroup: "T" }, { allowedTypes: ["unqualified"] },
  ]) {
    assert.throws(() => schema.parse({ document: { ...document, nodes: [{ ...node,
      resolvedPorts: [{ ...node.resolvedPorts![0], ...invalid }],
    }] } }));
  }
});
