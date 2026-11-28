function tick(number) {
  const text = `Tick ${number}`;
  return { id: `tick:${number}`, summary: text, outputs: { out: text } };
}

export default {
  "sandbox-poll-trigger/tick": {
    poll({ cursor }) {
      if (cursor === undefined) return { cursor: 0, events: [] };
      const next = cursor + 1;
      return { cursor: next, events: [tick(next)] };
    },
    sample() { return tick(1); },
  },
};
