const port = (id, direction, role = "continuation") => ({ id, direction, role, dataType: "text" });
const output = text => ({ outputs: { out: text }, summary: text });

export default {
  "editorial/draft": {
    fingerprint: ({ config }) => config.title || null,
    read: ({ config }) => ({ type: "text", value: config.title }),
    define({ config, edges }) {
      const ports = [port("in", "in"), port("out", "out"), port("reference", "out", "reference")];
      if (config.extra) ports.push(port("excerpt", "out"));
      return { ports, ui: { title: { help: `${edges.length} connections` } } };
    },
    onConnect: ({ peer }) => peer.kind === "note" ? { ok: false, reason: "Send the draft to an editorial review first." } : { ok: true },
    onConfigChange: ({ newConfig }) => ({ configPatch: { title: newConfig.title.trim() } }),
    actions: ({ payload }) => ({ configPatch: { title: payload }, summary: "Draft marked ready" }),
    async *run({ config, inputs }, ctx) {
      const title = inputs.in ?? config.title;
      yield output(`${title} · outline`);
      ctx.progress(0.5, "Reviewing draft");
      yield output(`${title} · proof`);
      return output(title);
    },
  },
  "editorial/first": {
    needs: ({ availablePorts }) => availablePorts.includes("primary") ? [] : ["primary"],
    run: ({ inputs }) => output(inputs.primary),
  },
  "editorial/review": {
    run: ({ inputs }) => ({ awaiting: { question: "Review the draft", fields: [{ name: "text", label: "Reviewed text", type: "review", required: true }], initial: { text: inputs.in ?? "" } } }),
  },
  "editorial/reader": { stream: ({ chunk, index, done }) => output(`${index} ${done ? "final" : "preview"} ${chunk}`) },
  "editorial/archive": {
    async write({ content }, ctx) {
      await ctx.state.put("node", "lastDraft", content.value);
      return { summary: "Archived", data: content.value };
    },
  },
  "editorial/outline": {
    expand: () => ({ nodes: [{ id: "title", kind: "flow", flowType: "flowspace/constant", config: { value: "Outline", mode: "text" },
      title: "Headline", x: 0, y: 0, width: 260, height: 160, expanded: true, instruction: "", draft: "", nativeTrigger: "inherit", runMode: "auto", text: "", fixed: false, collapsed: false }],
      edges: [], portMap: [{ name: "out", nodeId: "title", portId: "out", role: "continuation", direction: "out" }] }),
  },
};
