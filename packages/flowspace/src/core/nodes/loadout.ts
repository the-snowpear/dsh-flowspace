import { z } from "zod";
import type { NodeDescriptor } from "./types.ts";
import { withPortTemplates } from "./portTemplates.ts";
import { judgeBase } from "./judge/common.ts";

/** A resource assembly; its authored reference wires are the ordered equipment list. */
export const loadout: NodeDescriptor = withPortTemplates({
  ...judgeBase, flowType: "flowspace/loadout", family: "container", icon: "box",
  titleKey: "flow_loadout", descKey: "flow_loadout_desc", configSchema: z.object({}), defaultConfig: {},
  capabilities: { resourceOnly: true }, faces: [],
  quickCreate: { canvas: true, afterReferenceOut: true },
  portTemplates: [
    { kind: "fixed", id: "ref", role: "reference", direction: "in", dataType: "text" },
    { kind: "fixed", id: "out", role: "reference", direction: "out", dataType: "text" },
  ],
});

export const isLoadoutNode = (node: { flowType?: string } | undefined): boolean => node?.flowType === loadout.flowType;
