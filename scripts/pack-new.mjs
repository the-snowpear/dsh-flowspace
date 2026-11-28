import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { scaffoldPack } from "../packages/flowspace/src/host/packs/scaffold.ts";

try {
  const { values } = parseArgs({ options: {
    id: { type: "string", default: "my-pack" }, template: { type: "string", default: "sandbox-step" },
    title: { type: "string" }, description: { type: "string" }, workspace: { type: "string", default: process.cwd() },
  } });
  const workspace = resolve(values.workspace);
  const directory = await scaffoldPack({ ...values, workspace, title: values.title ?? values.id }, [workspace]);
  console.log(directory);
  console.log(values.template === "python-process" ? "Run python test_nodes.py in this directory." : "Run node --test self.test.mjs in this directory.");
  console.log("Open Node packs in FlowSpace to review permissions. Development mode is preselected for the new template.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
