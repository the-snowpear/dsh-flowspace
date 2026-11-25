import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import { flowOutletLayout, dataCardHeight, portY } from "../src/client/geometry.ts";
import { FlowShell } from "../src/client/nodes/FlowShell.tsx";

test("new reusable data and check references leave execution row positions and preview height unchanged", () => {
  const data = newFlowNode("flowspace/split", 0, 0);
  assert.equal(dataCardHeight(data, 0, 1, false), 200);
  assert.deepEqual(flowOutletLayout(data).rows.map(port => port.role + ":" + port.id), ["continuation:out", "continuation:error"]);
  assert.deepEqual(flowOutletLayout(data).auxiliary.map(port => port.role + ":" + port.id), ["reference:out"]);
  for (const compact of [false, true]) {
    assert.equal(portY(data, "continuation", compact, "out", 0, undefined, "out"), compact ? 30.5 : 113);
    assert.equal(portY(data, "continuation", compact, "error", 0, undefined, "out"), compact ? 65.5 : 145);
    assert.equal(portY(data, "reference", compact, "out", 0, undefined, "out"), compact ? 11 : 63);
  }
  const condition = newFlowNode("flowspace/condition", 0, 0);
  assert.deepEqual(flowOutletLayout(condition).rows.map(port => port.id), ["pass", "else", "error"]);
  assert.equal(portY(condition, "continuation", false, "error", 0, undefined, "out"), 177);
  assert.equal(portY(condition, "reference", false, "check", 0, undefined, "out"), 63);
  const constant = newFlowNode("flowspace/constant", 0, 0);
  assert.deepEqual(flowOutletLayout(constant).rows.map(port => port.role + ":" + port.id),
    ["continuation:out", "reference:out", "continuation:error"], "the pre-existing constant reference keeps its original row");
});

test("flow body rows match the same layout used for port geometry", (t) => {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const before = globals.React; globals.React = React;
  t.after(() => { if (before) globals.React = before; else delete globals.React; });
  const node = newFlowNode("flowspace/split", 0, 0);
  const markup = renderToStaticMarkup(React.createElement(FlowShell, {
    node, doc: emptyDocument(), snapshot: null, bridge: {} as never, fixedHeight: true, lead: "Preview",
  }));
  assert.equal(markup.match(/data-branch-id="out"/g)?.length, 1);
  assert.equal(markup.match(/data-branch-id=/g)?.length, 2);
});
