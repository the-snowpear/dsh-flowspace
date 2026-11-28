export default {
  "minimal-step/step": {
    run({ inputs, config }) {
      const name = (inputs.in ?? "world").trim();
      if (!name) throw new Error("Enter a name");
      return { outputs: { out: config.prefix + name } };
    },
  },
};
