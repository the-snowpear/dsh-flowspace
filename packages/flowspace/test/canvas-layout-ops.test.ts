import test from "node:test";
import { emptyDocument, newNode, newEdge, sanitizeDocumentForWire, newFlowNode, deriveDraftTitle, syncUntitledAgentTitles, sample } from "../src/core/document.ts";
import { nodeBox, reflowCanvasItem, type Box, canvasItemBox, groupBox, comfortableFit, COMFORT_ZOOM, LOD_ZOOM, portY, alignedWireDropPosition, endpoint, capsuleStateOf, computeInputHubLayout, hubFilamentPath } from "../src/client/geometry.ts";
import assert from "node:assert/strict";
import { buildChildTree } from "../src/client/childTree.ts";
import { arrangeCanvas, computeAutoLayout } from "../src/client/canvasLayout.ts";
import { addWire, matchesWire, wirePortIds, removeCanvasNodes } from "../src/client/canvas/canvasGraphOps.ts";
import { createFanoutPair } from "../src/core/fanout.ts";
import { localizedStarterDocument } from "../src/client/templates.ts";
import { type FlowspaceDocument } from "../src/types.ts";
import { documentSchema, checkDocument } from "../src/host/storage.ts";
import { serializeSubgraphClipboard, pasteSubgraphClipboard, toggleNodesRunMode } from "../src/client/subgraphs.ts";
import { launchPlan } from "../src/core/graph.ts";
import { buildDerivedStructure, resolveDraftAffiliation } from "../src/client/structure.ts";
import { nodeStatusOf } from "../src/client/SurfaceViews.tsx";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { computeFileNodeFingerprint } from "../src/host/runtime.ts";

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function assertSeparate(items: Box[]) {
  for (const [index, box] of items.entries()) {
    for (const other of items.slice(index + 1)) {
      assert.ok(!overlaps(box, other), `${JSON.stringify(box)} overlaps ${JSON.stringify(other)}`);
    }
  }
}

test("expansion clears a pinned neighbour, cascades through other obstacles, and restores when folded", () => {
  const doc = emptyDocument();
  const card = { ...newNode("agent", 0, 0), expanded: false, height: 550 };
  const fixed = { ...newNode("file", -2, 160), pinned: true };
  const row = Array.from({ length: 9 }, (_, i) => newNode("note", 326 + i * 300, 0));
  const stub = { ...newNode("agent", 326, 324), window: { x: 15, y: 15, w: 460, h: 460, z: 2 } };
  doc.nodes = [card, fixed, stub, ...row.toReversed()];
  const original = structuredClone(doc.nodes);
  const before = nodeBox(card);
  card.expanded = true;
  reflowCanvasItem(doc, card, before);
  assert.deepEqual(fixed, original[1]);
  assert.deepEqual(stub, original[2]);
  assertSeparate(doc.nodes.map((node) => canvasItemBox(doc, node)));

  const grown = nodeBox(card);
  card.expanded = false;
  reflowCanvasItem(doc, card, grown);
  assert.deepEqual(doc.nodes, original);
});

test("when a nested frame grows its sibling moves, then returns after both frames shrink", () => {
  const doc = emptyDocument();
  const outer = { ...newNode("group", 0, 0), width: 416, height: 280 };
  const inner = { ...newNode("group", 24, 56), parentId: outer.id, width: 368, height: 200 };
  const card = { ...newNode("agent", 48, 112), parentId: inner.id, expanded: false, width: 530 };
  const neighbour = newNode("board", 470, 6);
  doc.nodes = [outer, inner, card, neighbour];
  const original = structuredClone(doc.nodes);
  const before = nodeBox(card);
  card.expanded = true;
  reflowCanvasItem(doc, card, before);
  assert.ok(inner.width >= card.width + 48);
  assert.ok(outer.width >= inner.width + 48);
  assertSeparate([canvasItemBox(doc, outer), nodeBox(neighbour)]);
  assert.ok(neighbour.nudge);

  const grown = nodeBox(card);
  card.expanded = false;
  reflowCanvasItem(doc, card, grown);
  assert.deepEqual(doc.nodes, original);
});

test("collapse leaves a displaced card in place if the user placed a different node in its original spot", () => {
  const doc = emptyDocument();
  const card = { ...newNode("agent", 0, 0), expanded: false };
  const neighbour = newNode("note", 0, 164);
  doc.nodes = [card, neighbour];
  const before = nodeBox(card);
  card.expanded = true;
  reflowCanvasItem(doc, card, before);
  assert.ok(neighbour.y > 164);
  const movedY = neighbour.y;
  const dropped = newNode("note", 0, 164);
  doc.nodes.push(dropped);
  const grown = nodeBox(card);
  card.expanded = false;
  reflowCanvasItem(doc, card, grown);
  assert.equal(neighbour.y, movedY);
  assertSeparate(doc.nodes.map((node) => canvasItemBox(doc, node)));
});

test("leaving the conversation keeps the offsets needed by the expanded form until it is folded", () => {
  const doc = emptyDocument();
  const group = { ...newNode("group", -24, -56), width: 660, height: 450 };
  const card = { ...newNode("agent", 0, 0), parentId: group.id, sessionId: "session", expanded: false };
  const below = { ...newNode("note", 0, 168), parentId: group.id };
  const beside = { ...newNode("file", 348, 0), parentId: group.id };
  doc.nodes = [group, card, below, beside];
  const original = structuredClone(doc.nodes);
  const compact = nodeBox(card);
  card.expanded = true;
  reflowCanvasItem(doc, card, compact);
  const overview = nodeBox(card);
  card.tab = "conversation";
  reflowCanvasItem(doc, card, overview);

  const live = nodeBox(card);
  card.tab = "task";
  reflowCanvasItem(doc, card, live);
  assert.equal(beside.x, original[3].x);
  assert.ok(below.y > original[2].y);
  assert.ok(group.y + group.height >= below.y + nodeBox(below).h);
  assertSeparate([card, below, beside].map((node) => nodeBox(node)));
  card.expanded = false;
  reflowCanvasItem(doc, card, overview);
  assert.deepEqual(doc.nodes, original);
});

test("subagent rows avoid canvas nodes and other subagent rows", () => {
  const first = { ...newNode("agent", 0, 0), sessionId: "first" };
  const second = { ...newNode("agent", 330, 0), sessionId: "second" };
  const note = newNode("note", 200, 450);
  const composite = { x: 0, y: 450, w: 312, h: 320 };
  const nodes = [first, second, note];
  const { cards } = buildChildTree({
    nodes, box: nodeBox, obstacles: [composite], teams: undefined,
    subagents: [first, first, second, second].map((parent, i) => ({
      parentSessionId: parent.sessionId, sessionId: `child-${i}`, title: `Child ${i}`, running: false,
    })),
  });
  const children = cards.map(({ box }) => box);
  assert.equal(children.length, 4);
  assertSeparate(children);
  assert.ok(children.every((box) => ![...nodes.map((node) => nodeBox(node)), composite].some((other) => overlaps(box, other))));
});

test("whole-canvas tidy includes workflows, satellite cards, loose tools, and fixed anchors", () => {
  const doc = emptyDocument();
  const group = newNode("group", 0, 0);
  const input = { ...newNode("file", 10, 10), parentId: group.id };
  const first = { ...newNode("agent", 10, 10), parentId: group.id, width: 700, height: 610 };
  const second = { ...newNode("agent", 10, 10), parentId: group.id, sessionId: "bound", tab: "conversation" as const };
  const role = { ...newNode("role", 10, 10), parentId: group.id, staffOf: first.id };
  const result = { ...newNode("display", 10, 10), parentId: group.id };
  const collapsed = { ...newNode("group", 4, 6), collapsed: true };
  const hidden = { ...newNode("agent", 44, 88), parentId: collapsed.id };
  const blocked = { ...newNode("git", 0, 0), pinned: true };
  const stub = { ...newNode("agent", 470, 0), window: { x: 20, y: 30, w: 500, h: 320, z: 2 } };
  const loose = newNode("note", 40, 40);
  doc.nodes = [group, first, second, input, role, result, collapsed, hidden, blocked, stub, loose];
  doc.edges = [newEdge(input.id, first.id, "reference"), newEdge(first.id, second.id, "continuation"), newEdge(second.id, hidden.id, "continuation"),
    newEdge(second.id, result.id, "reference")];
  const edges = structuredClone(doc.edges);
  const fixed = structuredClone([blocked, stub]);
  assert.equal(arrangeCanvas(doc), true);
  assertSeparate([group, collapsed, blocked, stub, loose].map((node) => canvasItemBox(doc, node)));
  assertSeparate([first, second, input, role, result].map((node) => nodeBox(node)));
  assert.ok(nodeBox(input).x + nodeBox(input).w < first.x);
  assert.ok(first.x + nodeBox(first).w < second.x);
  assert.ok(second.x + nodeBox(second).w < result.x);
  assert.ok(first.y + nodeBox(first).h < role.y);
  assert.ok(group.x + group.width < collapsed.x);
  assert.deepEqual([hidden.x - collapsed.x, hidden.y - collapsed.y], [40, 82]);
  assert.deepEqual([blocked, stub], fixed);
  assert.deepEqual(doc.edges, edges);
  assert.equal(arrangeCanvas(doc), false);
});

test("selection tidy sizes tool-only groups, preserves out-of-scope items, and avoids an existing frame", () => {
  const doc = emptyDocument();
  const outer = { ...newNode("group", 0, 0), width: 420, height: 410 };
  const inner = { ...newNode("group", 24, 56), parentId: outer.id, width: 350, height: 268 };
  const fixed = { ...newNode("note", 48, 110), parentId: inner.id, pinned: true };
  const board = { ...newNode("board", 53, 112), parentId: inner.id };
  const file = { ...newNode("file", 53, 112), parentId: inner.id };
  const unrelated = { ...newNode("group", 0, 350), width: 650, height: 200, collapsed: false };
  doc.nodes = [outer, inner, fixed, board, file, unrelated];
  const untouched = structuredClone([fixed, unrelated]);
  assert.equal(arrangeCanvas(doc, [board.id, file.id]), true);
  assert.deepEqual([fixed, unrelated], untouched);
  assertSeparate([fixed, board, file, unrelated].map((node) => canvasItemBox(doc, node)));
  assert.ok(inner.y + inner.height >= Math.max(board.y + nodeBox(board).h, file.y + nodeBox(file).h));
  assert.ok(outer.y + outer.height >= inner.y + inner.height);
});

test("tidy ranks a continuation cycle deterministically without changing its edges", () => {
  const doc = emptyDocument();
  const [first, second, third] = [0, 1, 2].map(() => newNode("agent", 20, 20));
  doc.nodes = [first, second, third];
  doc.edges = [newEdge(first.id, second.id, "continuation"), newEdge(second.id, third.id, "continuation"), newEdge(third.id, first.id, "continuation")];
  const originalEdges = structuredClone(doc.edges);
  assert.equal(arrangeCanvas(doc), true);
  assert.ok(first.x < second.x && second.x < third.x);
  assertSeparate(doc.nodes.map((node) => nodeBox(node)));
  assert.deepEqual(doc.edges, originalEdges);
});

test("canvasGraphOps addWire deduplicates matching edges and removeCanvasNodes cleans fanout brackets", () => {
  const doc = emptyDocument();
  const a = newNode("agent", 0, 0, "A");
  const b = newNode("agent", 400, 0, "B");
  doc.nodes.push(a, b);

  addWire(doc, a, b, "continuation");
  addWire(doc, a, b, "continuation");
  assert.equal(doc.edges.length, 1);
  assert.equal(matchesWire(doc.edges[0], { source: a.id, target: b.id, kind: "continuation" }), true);
  assert.deepEqual(wirePortIds(a, "continuation", "out"), ["out", "error"]);
  addWire(doc, a, b, "continuation", { sourcePort: "error" });
  addWire(doc, a, b, "continuation", { sourcePort: "error" });
  assert.equal(doc.edges.length, 2, "error and ordinary outlets retain separate deduplicated wires");

  const { group, fan, master, merge } = createFanoutPair(doc, 0, 400);
  removeCanvasNodes(doc, [fan.id]);
  assert.equal(doc.nodes.some((n) => n.id === group.id || n.id === fan.id || n.id === master.id || n.id === merge.id), false);
  assert.equal(doc.nodes.length, 2);
});

const CJK = /[㐀-鿿豈-﫿]/;

function starterStrings(doc: FlowspaceDocument): string[] {
  return doc.nodes.flatMap((n) => [
    n.title,
    n.instruction,
    n.draft,
    n.text,
    ...(n.ports ?? []).map((p) => p.name),
  ]);
}

test("localized starter is pure per language and fits at a readable zoom", () => {
  const en = localizedStarterDocument("en");
  const zh = localizedStarterDocument("zh");
  for (const s of starterStrings(en)) {
    assert.equal(CJK.test(s ?? ""), false, `English starter leaked CJK: ${s}`);
  }
  assert.ok(
    starterStrings(zh).some((s) => CJK.test(s ?? "")),
    "Chinese starter is localized",
  );
  documentSchema.parse(sanitizeDocumentForWire(en));
  checkDocument(sanitizeDocumentForWire(en));

  const group = en.nodes.find((n) => n.kind === "group")!;
  const box = groupBox(group, 2, { doc: en });
  for (const [width, height] of [
    [1920, 1080],
    [1440, 900],
    [1280, 720],
    [960, 640],
    [760, 520],
    [520, 400],
  ]) {
    const view = comfortableFit({ width, height }, [box]);
    assert.ok(
      view.zoom >= COMFORT_ZOOM.min && view.zoom <= COMFORT_ZOOM.max,
      `zoom ${view.zoom} at ${width}x${height} stays within 82%–95%`,
    );
    assert.ok(view.zoom > LOD_ZOOM, "never folds into LOD cards");
  }
});

test("wire-drop placement keeps a horizontal continuation at 0px vertical offset", () => {
  const source = newNode("agent", 100, 100, "Source");
  const sourceBox = nodeBox(source, false, true);
  const sourcePortY = sourceBox.y + portY(source, "continuation", false);
  const drop = { x: sourceBox.x + sourceBox.w + 140, y: sourcePortY + 20 };
  const pos = alignedWireDropPosition(sourceBox, "continuation", drop, "agent", {
    direction: "out",
    sourceKind: "agent",
    targetCompact: false,
  });
  const target = { ...newNode("agent", pos.x, pos.y, "Target") };
  assert.equal(pos.y + portY(target, "continuation", false), sourcePortY);
  assert.ok(pos.x >= sourceBox.x + sourceBox.w + 56, "lands right of source");
});

test("merge item and list sockets stay individually selectable in both levels of detail", () => {
  const doc = emptyDocument();
  const merge = newFlowNode("flowspace/merge-sort", 250, 300);
  doc.nodes.push(merge);
  for (const compact of [false, true]) {
    const ordinary = endpoint(doc, merge.id, "continuation", "in", compact, undefined, undefined, "in");
    const list = endpoint(doc, merge.id, "continuation", "in", compact, undefined, undefined, "list");
    assert.equal(ordinary.x, list.x);
    assert.ok(list.y - ordinary.y >= 28);
    assert.equal(list.y - list.box.y, portY(merge, "continuation", compact, "list", 0, list.box.h, "in"));
    const fan = newFlowNode("flowspace/fanout", 0, 0);
    assert.notEqual(portY(fan, "reference", compact, "ref", 0, undefined, "in"),
      portY(fan, "continuation", compact, "in", 0, undefined, "in"));
  }
});

test("agent reference socket stays below the continuation port instead of sinking to card bottom", () => {
  const doc = emptyDocument();
  const agent = { ...newNode("agent", 100, 100, "Agent"), expanded: true, height: 520 };
  const note = { ...newNode("note", 0, 100, "Note"), expanded: true, height: 320 };
  doc.nodes.push(agent, note);
  for (const compact of [false, true]) {
    const contIn = endpoint(doc, agent.id, "continuation", "in", compact);
    const refIn = endpoint(doc, agent.id, "reference", "in", compact);
    assert.ok(refIn.y > contIn.y, "reference socket sits below continuation socket");
    assert.equal(refIn.y - refIn.box.y, portY(agent, "reference", compact, "in", 0, 280, "in"),
      "reference socket offset does not drift with card height");
    if (!compact) {
      const noteOut = endpoint(doc, note.id, "reference", "out", false);
      assert.equal(noteOut.y, refIn.y, "expanded note and agent reference ports align horizontally");
    }
  }
});

test("subgraph paste and fork drafts stay runtime-free and Host-valid", () => {
  const doc = emptyDocument();
  const bound = {
    ...newNode("agent", 80, 120, "Bound"),
    sessionId: "session-1",
    instruction: "analyze",
  };
  const next = newNode("agent", 480, 120, "Next");
  doc.nodes.push(bound, next);
  doc.edges.push(newEdge(bound.id, next.id, "continuation"));

  const clip = serializeSubgraphClipboard(doc, [bound.id, next.id]);
  assert.ok(clip);
  const res = pasteSubgraphClipboard(doc, clip, { x: 80, y: 700 });
  assert.equal(res.createdNodeIds.length, 2);
  for (const id of res.createdNodeIds) {
    const pasted = doc.nodes.find((n) => n.id === id)!;
    assert.equal(pasted.sessionId, undefined, "paste strips the live Session");
  }
  assert.equal(res.edges.length, 1, "internal continuation is cloned");
  assert.ok(
    res.edges.every((e) => res.createdNodeIds.includes(e.source)),
    "cloned edges are re-pointed at the pasted nodes",
  );

  /* Fork Hypothesis shape created by the canvas: unbound agent with sessionOrigin.fork + confirm continuation */
  const fork = { ...newNode("agent", 480, 520, "Bound ⎇ 1"), sessionOrigin: { fork: bound.id } };
  doc.nodes.push(fork);
  doc.edges.push({
    ...newEdge(bound.id, fork.id, "continuation"),
    mode: "conclusion",
    trigger: "confirm",
  });

  /* Mute/Bypass toggles cycle back to auto */
  assert.equal(toggleNodesRunMode(doc.nodes, [next.id], "bypass"), "bypass");
  assert.equal(toggleNodesRunMode(doc.nodes, [next.id], "bypass"), "auto");
  assert.equal(toggleNodesRunMode(doc.nodes, [next.id], "off"), "off");

  const wire = sanitizeDocumentForWire(doc);
  documentSchema.parse(wire);
  checkDocument(wire);
});

test("M03 & D18: 4-state capsuleStateOf and rerun on-source-update", () => {
  const doc = emptyDocument();
  const note = { ...newNode("note", 0, 0, "Spec"), text: "v1" };
  const agent = {
    ...newNode("agent", 360, 0, "Builder"),
    instruction: "Build spec",
    draft: "",
    lastSubmittedTask: "Build spec",
    rerun: "update" as const,
  };
  const ref = newEdge(note.id, agent.id, "reference");
  doc.nodes.push(note, agent);
  doc.edges.push(ref);

  assert.equal(capsuleStateOf(ref, { [note.id]: "n:1" }), "pending");
  ref.sentVersion = "n:1";
  ref.currentVersion = "n:1";
  assert.equal(capsuleStateOf(ref, { [note.id]: "n:1" }), "sent");

  // With no source update, batch launch skips Builder ("没有新输入")
  const planUnchanged = launchPlan(
    doc,
    { kind: "global", nodeIds: [] },
    new Set(),
    new Set(),
  );
  assert.equal(planUnchanged.roots.length, 0);

  // Source updates -> capsule turns "updated" and rerun="update" admits Builder!
  ref.currentVersion = "n:2";
  assert.equal(capsuleStateOf(ref, { [note.id]: "n:2" }), "updated");
  const planUpdated = launchPlan(
    doc,
    { kind: "global", nodeIds: [] },
    new Set(),
    new Set(),
  );
  assert.deepEqual(planUpdated.roots, [agent.id]);

  ref.always = true;
  assert.equal(capsuleStateOf(ref, { [note.id]: "n:2" }), "always");
});

test("D38 & M05 & M06: draft auto-title, 3-tier affiliation priority, and 4-tier structure bridging", () => {
  assert.equal(
    deriveDraftTitle("# 排查登录重定向死循环\n详细复现步骤…"),
    "排查登录重定向死循环",
  );

  const doc = emptyDocument();
  const untitled = newNode("agent", 0, 0);
  untitled.draft = "## Review auth middleware\nCheck JWT expiry";
  doc.nodes.push(untitled);
  assert.equal(syncUntitledAgentTitles(doc), true);
  assert.equal(untitled.title, "Review auth middleware");

  const projects = [
    {
      id: "ws-1",
      name: "flowspace",
      path: "/repo/flowspace",
      isGitRepo: true,
      currentBranch: "master",
      branches: [
        {
          name: "master",
          current: true,
          ahead: 0,
          behind: 0,
          commitOid: "abc1234",
          worktreePath: "/repo/flowspace",
        },
        {
          name: "feat/git",
          current: false,
          ahead: 1,
          behind: 0,
          commitOid: "def5678",
          worktreePath: "/repo/flowspace-wt-git",
        },
      ],
      worktrees: [
        {
          path: "/repo/flowspace",
          head: "abc1234",
          branch: "master",
          bare: false,
          detached: false,
          locked: false,
          isMain: true,
        },
        {
          path: "/repo/flowspace-wt-git",
          head: "def5678",
          branch: "feat/git",
          bare: false,
          detached: false,
          locked: false,
          isMain: false,
        },
      ],
    },
  ];
  const agent = {
    ...newNode("agent", 300, 140, "Worker"),
    sessionId: "sess-1",
    workspaceId: "ws-1",
    branch: "feat/git",
    worktreePath: "/repo/flowspace-wt-git",
    subAgentsExpanded: true,
  };

  // Collapsed branches/worktrees -> 1 project card, bridged link
  const collapsed = buildDerivedStructure({
    projects,
    hiddenWorkspaces: [],
    showBranches: false,
    showWorktrees: false,
    visibleNodes: [agent],
    lod: false,
    keepExpandedIds: new Set(),
    runningNodeIds: new Set(),
    waitingNodeIds: new Set(),
  });
  assert.equal(
    collapsed.cards.filter((c) => c.kind === "project").length,
    1,
  );

  // Expanded branches & worktrees -> full 4-tier cards
  const expanded = buildDerivedStructure({
    projects,
    hiddenWorkspaces: [],
    showBranches: true,
    showWorktrees: true,
    visibleNodes: [agent],
    lod: false,
    keepExpandedIds: new Set(),
    runningNodeIds: new Set(),
    waitingNodeIds: new Set(),
  });
  assert.equal(expanded.cards.filter((c) => c.kind === "branch").length, 2);
  assert.equal(expanded.cards.filter((c) => c.kind === "worktree").length, 2);

  const wtCard = expanded.cards.find(
    (c) => c.kind === "worktree" && c.branch === "feat/git",
  )!;
  // Priority 1: Explicit wins over pre-selected
  assert.equal(
    resolveDraftAffiliation({
      explicit: { workspaceId: "ws-explicit", branch: "release" },
      preSelectedStructure: wtCard,
      structureCards: expanded.cards,
      workspaces: [{ id: "ws-1", name: "flowspace", path: "/repo/flowspace" }],
    }).branch,
    "release",
  );
  // Priority 2: Pre-selected structure card wins over spatial distance
  assert.equal(
    resolveDraftAffiliation({
      preSelectedStructure: wtCard,
      dropPoint: { x: -9999, y: -9999 },
      structureCards: expanded.cards,
      workspaces: [{ id: "ws-1", name: "flowspace", path: "/repo/flowspace" }],
    }).worktreePath,
    "/repo/flowspace-wt-git",
  );
  // Priority 3: Nearest visible structure card when nothing was selected
  const nearWt = resolveDraftAffiliation({
    dropPoint: { x: wtCard.box.x + 5, y: wtCard.box.y + 5 },
    structureCards: expanded.cards,
    workspaces: [{ id: "ws-1", name: "flowspace", path: "/repo/flowspace" }],
  });
  assert.equal(nearWt.branch, "feat/git");
});

test("Multi-input ComfyUI fan-out layout uncrosses upstream wires and interpolates 0..1 cleanly", () => {
  const doc = emptyDocument();
  const srcBottom = newNode("agent", 40, 420, "Bottom Source");
  const srcTop = newNode("agent", 40, 60, "Top Source");
  const srcMiddle = newNode("agent", 40, 240, "Middle Source");
  const target = newNode("agent", 520, 240, "Synthesis");
  doc.nodes.push(srcBottom, srcTop, srcMiddle, target);

  // Add edges in scrambled order: layout must sort top-to-bottom so wires never cross
  const eBottom = newEdge(srcBottom.id, target.id, "continuation");
  const eTop = newEdge(srcTop.id, target.id, "continuation");
  const eMiddle = newEdge(srcMiddle.id, target.id, "continuation");
  doc.edges.push(eBottom, eTop, eMiddle);

  const portPt = endpoint(doc, target.id, "continuation", "in");
  const atZero = computeInputHubLayout({
    doc,
    nodeId: target.id,
    kind: "continuation",
    progress: 0,
  })!;
  assert.equal(atZero.satellites.length, 3);
  assert.deepEqual(
    atZero.satellites.map((s) => s.sourceNode.title),
    ["Top Source", "Middle Source", "Bottom Source"],
  );
  for (const sat of atZero.satellites) {
    assert.equal(sat.wireIn.x, portPt.x);
    assert.equal(sat.wireIn.y, portPt.y);
  }

  const atFull = computeInputHubLayout({
    doc,
    nodeId: target.id,
    kind: "continuation",
    progress: 1,
  })!;
  assert.ok(atFull.satellites[0].cy < atFull.satellites[1].cy);
  assert.ok(atFull.satellites[1].cy < atFull.satellites[2].cy);
  // Concave lens arc places outer satellites slightly further left than center satellite
  assert.ok(atFull.satellites[0].cx < atFull.satellites[1].cx);
  assert.ok(atFull.satellites[2].cx < atFull.satellites[1].cx);
  assert.ok(
    hubFilamentPath(atFull.satellites[0].wireOut, atFull.portPoint).startsWith(
      "M ",
    ),
  );
});

test("Agent Overview defaults, expanded Note/Display defaults, empty File node safety, and blank bound session status", () => {
  const grp = newNode("group", 0, 0, "Blue Group");
  assert.equal(grp.color, "blue");
  const ag = newNode("agent", 0, 0, "Overview First");
  assert.equal(ag.tab, "task");
  const note = newNode("note", 0, 0);
  assert.equal(note.expanded, true);
  const disp = newNode("display", 0, 0);
  assert.equal(disp.expanded, true);
  const file = newNode("file", 0, 0);
  assert.equal(file.text, "");
  assert.deepEqual(file.items, []);

  const seeded = sample(emptyDocument(), "review");
  assert.equal(
    seeded.nodes.find((n) => n.kind === "group")?.color,
    "blue",
  );
  assert.equal(
    seeded.nodes.find((n) => n.kind === "file")?.text,
    "",
    "sample without availableFiles must not prefill non-existent README.md",
  );

  // Pre-bound blank session (seq = -1, no steps) stays "draft" instead of falsely showing Done
  ag.sessionId = "blank-session-1";
  const doc = emptyDocument();
  doc.nodes.push(ag);
  assert.equal(
    nodeStatusOf(
      {
        document: doc,
        runs: [],
        live: [
          {
            nodeId: ag.id,
            sessionId: "blank-session-1",
            output: "",
            seq: -1,
            running: false,
            pendingInput: [],
          },
        ],
      },
      ag.id,
    ),
    "draft",
  );
  assert.equal(
    nodeStatusOf(
      {
        document: doc,
        runs: [],
        live: [
          {
            nodeId: ag.id,
            sessionId: "blank-session-1",
            output: "Done output",
            seq: 4,
            running: false,
            pendingInput: [],
          },
        ],
      },
      ag.id,
    ),
    "completed",
  );
});

test("Wire sanitization (`sanitizeDocumentForWire`), File `mtimeMs:size` versioning, and `computeAutoLayout`", async () => {
  // 1. Floating window `snap: null` and `window: null` strip cleanly for Typert validation
  const doc = emptyDocument();
  const a1 = {
    ...newNode("agent", 900, 500, "Step 1"),
    window: { x: 40, y: 40, w: 480, h: 520, snap: null },
  };
  const a2 = {
    ...newNode("agent", 100, 500, "Step 2"),
    window: null,
  };
  const a3 = newNode("agent", 500, 100, "Step 3");
  const pinnedCard = {
    ...newNode("note", 80, 80, "Pinned Anchor"),
    pinned: true,
  };
  const refFile = newNode("file", 700, 700, "Spec File");
  const outDisplay = {
    ...newNode("display", 50, 50, "Final Report"),
    sourceNodeId: a3.id,
  };
  doc.nodes.push(a1, a2, a3, pinnedCard, refFile, outDisplay);
  doc.edges.push(
    newEdge(a1.id, a2.id, "continuation"),
    newEdge(a2.id, a3.id, "continuation"),
    newEdge(refFile.id, a1.id, "reference"),
  );

  const sanitized = sanitizeDocumentForWire(doc);
  assert.equal(sanitized.nodes[0].window?.snap, undefined);
  assert.equal("snap" in (sanitized.nodes[0].window ?? {}), false);
  assert.equal(sanitized.nodes[1].window, undefined);
  assert.equal("window" in sanitized.nodes[1], false);
  documentSchema.parse(sanitized);
  checkDocument(sanitized);

  // 2. `computeAutoLayout` orders DAG left-to-right, places satellites cleanly, and never moves pinned nodes
  const positions = computeAutoLayout(sanitized.nodes, sanitized.edges);
  assert.equal(positions.has(pinnedCard.id), false, "pinned node must not move");
  const pos1 = positions.get(a1.id)!;
  const pos2 = positions.get(a2.id)!;
  const pos3 = positions.get(a3.id)!;
  const posRef = positions.get(refFile.id)!;
  const posOut = positions.get(outDisplay.id)!;
  assert.ok(pos1.x < pos2.x && pos2.x < pos3.x, "DAG ranks flow left-to-right");
  assert.ok(posRef.x < pos1.x, "layer-0 reference satellite sits to the left of consumer");
  assert.ok(posOut.x > pos3.x, "terminal display satellite sits to the right of producer");

  // 3. `computeFileNodeFingerprint` detects file creation and edits
  const tmp = await mkdtemp(join(tmpdir(), "flowspace-fp-"));
  try {
    refFile.cwd = tmp;
    refFile.selectedItems = ["spec.md"];
    const vMissing = computeFileNodeFingerprint(refFile, tmp);
    await writeFile(join(tmp, "spec.md"), "v1");
    const vCreated = computeFileNodeFingerprint(refFile, tmp);
    assert.notEqual(vMissing, vCreated);
    await writeFile(join(tmp, "spec.md"), "v2-with-more-bytes");
    const vUpdated = computeFileNodeFingerprint(refFile, tmp);
    assert.notEqual(vCreated, vUpdated);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
