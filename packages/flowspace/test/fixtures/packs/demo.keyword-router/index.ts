export default {
  "demo.keyword-router/route": {
    async run({ inputs, config }: { inputs: { in: string }; config: { words: string[] } }) {
      const hit = config.words.find((w) => inputs.in.includes(w));
      const route = hit ? `word:${hit}` : "else";
      return { route, outputs: { [route]: inputs.in }, summary: hit ? `命中: ${hit}` : "未命中 → else" };
    },
  },
};
