import { z } from "zod";
import { withPortTemplates } from "../portTemplates.ts";
import type { NodeDescriptor } from "../types.ts";
import { branchSchema, judgeBase, judgePortTemplates, uniqueIds } from "./common.ts";

export const codeScript = z.object({
  source: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(5000).default(1000),
});
const schema = codeScript.extend({
  branches: z.array(branchSchema).min(1).refine(uniqueIds, "分支 ID 重复"),
});
export type CodeConfig = z.infer<typeof schema>;

export const code: NodeDescriptor<CodeConfig> = withPortTemplates({
  ...judgeBase, flowType: "flowspace/code", titleKey: "flow_code", descKey: "flow_code_desc",
  configSchema: schema, capabilities: { runsCode: true, acceptsEvents: true, emitsStatusEvents: true },
  checkStyle: "code", faces: ["run", "check"],
  defaultConfig: { source: '(input) => Boolean(input.text)', timeoutMs: 1000, branches: [{ id: "pass", label: "A" }] },
  portTemplates: [...judgePortTemplates("branches", "else"),
    { kind: "fixed", id: "check", role: "reference", direction: "out", dataType: "signal", purpose: "check", labelKey: "flow_slot_check" }],
});
