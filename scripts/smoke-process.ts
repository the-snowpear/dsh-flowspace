import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { emptyDocument, newNode, newEdge, newFlowNode } from "../packages/flowspace/src/core/document.ts";
import { smoke, installPack, copyFixturePack, messageLink, until, waitRun, type Host, type Env } from "./smoke-host.ts";

async function python(host: Host) {
  const workspace = host.workspace;
  const svc = host.ctx.flowspace;
  await svc.trustPack({ packId: "py-csv" });
  const doc = emptyDocument();
  const start = newFlowNode("flowspace/trigger", 0, 0);
  const file = { ...newNode("file", 0, 260), cwd: workspace, selectedItems: ["中文数据.csv"] };
  const filter = {
    ...newNode("flow", 450, 0, "CSV过滤"),
    flowType: "py-csv/filter",
    configVersion: 1,
    config: { threshold: 0.8 },
    cwd: workspace,
  };
  doc.nodes = [start, file, filter];
  doc.edges = [
    newEdge(start.id, filter.id, "continuation"),
    { ...newEdge(file.id, filter.id, "reference"), targetPort: "csv_file" },
  ];
  await svc.save(doc);
  const run = await waitRun(svc, (await svc.launchTrigger({ nodeId: start.id })).id, ["completed", "error"], 90_000);
  assert.equal(run.state, "completed", JSON.stringify(run));
  const step = run.steps.find((item) => item.nodeId === filter.id)!;
  assert.equal(step.state, "completed", step.error);
  const outputs = step.portOutputs as Record<
    string,
    { taint?: string; content: { items?: { value: unknown }[]; value?: { kind?: string } } }
  >;
  assert.deepEqual(
    outputs.out.content.items?.map((item) => item.value),
    ["one", "two"],
  );
  assert.equal(outputs.handle.content.value?.kind, "handle");
  assert.equal(outputs.out.taint, "untrusted");
}

async function resident(host: Host) {
  const svc = host.ctx.flowspace;
  await svc.trustPack({ packId: "resident-spec" });
  const doc = emptyDocument();
  const peer = { ...newNode("flow", 0, 0), flowType: "resident-spec/peer", config: {}, configVersion: 1 };
  const agent = newNode("agent", 500, 0);
  const link = messageLink(peer, agent, "hold");
  doc.nodes = [peer, agent];
  doc.settings.automaticTriggers = true;
  doc.messageLinks = [link];
  await svc.save(doc);
  await svc.bind({ nodeId: agent.id });
  const history = await until(
    () => svc.messageHistory({ linkId: link.id }),
    (value) => value.messages.length > 0,
    15_000,
  );
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].parts[0].text, "resident 主动消息");
  assert.equal(history.messages[0].taint, "untrusted");

  const next = svc.snapshot().document;
  next.messageLinks = [];
  await svc.save(next);
  const after = await until(
    () => svc.messageHistory({ linkId: link.id }),
    (value) => value.messages[0]?.state === "cancelled",
    5_000,
  );
  assert.equal(after.messages[0].state, "cancelled");
}

async function setup(env: Env) {
  await copyFixturePack(env, "py-csv");
  await writeFile(join(env.workspace, "中文数据.csv"), "one\n\ntwo\n");
  await installPack(env, "resident-spec", {
    "pack.json": JSON.stringify({
      protocol: 1,
      id: "resident-spec",
      version: "1.0.0",
      title: "Resident",
      runtime: "node",
      entry: "./index.js",
      permissions: {},
      contributes: {
        nodes: [
          {
            flowType: "resident-spec/peer",
            version: 1,
            title: "Process peer",
            family: "data",
            icon: "chat",
            faces: ["message"],
            configSchema: { type: "object" },
            ports: [],
            messagePort: { send: true, receive: true },
            capabilities: { resourceOnly: true },
          },
        ],
      },
    }),
    "index.js":
      'export default {"resident-spec/peer":{message(){return {status:"accepted"}},async messageOpen(req,ctx){await ctx.messages.send({to:req.peers[0].nodeId,parts:[{type:"text",text:"resident 主动消息"}],clientMessageId:"once"})},messageClose(){}}};',
  });
}

await smoke(
  import.meta.filename,
  {
    async process(host) {
      const probe = spawnSync("python", ["-I", "-c", "import sys; sys.exit(sys.version_info < (3,10))"], {
        windowsHide: true,
      });
      if (probe.status === 0) {
        await python(host);
        console.log("PASS python-pack");
      } else console.log("SKIP python-pack (Python 3.10+ required)");
      await resident(host);
      console.log("PASS process-messages");
    },
  },
  setup,
);
