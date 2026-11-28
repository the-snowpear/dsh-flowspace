export default {
  "sandbox-step/step": {
    run({ inputs, config }) {
      return { outputs: { out: config.prefix + (inputs.in ?? "world") } };
    },
  },
};
