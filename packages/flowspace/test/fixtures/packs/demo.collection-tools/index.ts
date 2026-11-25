export default {
  "demo.collection-tools/concat": {
    async run({ inputs, config }: { inputs: Record<string, unknown>; config: { separator: string } }) {
      const items = Object.keys(inputs)
        .filter((k) => k.startsWith("item_"))
        .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
        .map((k) => inputs[k])
        .filter((v) => v !== undefined);
      if (items.every(Array.isArray)) return { outputs: { out: items.flat() } };
      if (items.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
        return { outputs: { out: Object.assign({}, ...items) } };
      }
      return { outputs: { out: items.map(String).join(config.separator ?? "\n") } };
    },
  },
};
