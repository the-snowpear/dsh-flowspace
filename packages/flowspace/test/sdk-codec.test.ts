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


test("catalog RPC supports optional recursive port conditions without weakening JSON validation", () => {
  const method = (TYPERT as { invocations: readonly InvocationDescriptor[] }).invocations
    .find(method => method.namespace === "flowspace" && method.method === "catalog");
  assert.ok(method && isTypertRemoteMethod(method));
  const response = { catalogRevision: 1, packs: [], types: [], converters: [], widgets: {}, nodes: [{
    flowType: "codec/example", version: 1, family: "data", title: "Codec", icon: "braces", faces: ["run"], capabilities: {},
    configSchema: { type: "object", properties: { mode: { type: "string" } }, additionalProperties: false },
    ports: [{ kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text", when: {
      not: { or: [{ field: "mode", eq: "off" }, { and: [{ field: "mode", notEmpty: false }] }] },
    } }],
  }] };
  const schema = method.result.create();
  assert.deepEqual(schema.parse(response), response);
  const invalid = structuredClone(response);
  invalid.nodes[0].ports[0].when.not.or[0].field = 42 as never;
  assert.throws(() => schema.parse(invalid));
});
