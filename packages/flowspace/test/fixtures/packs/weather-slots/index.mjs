export default {
  "weather-slots/current": {
    async poll(request, ctx) {
      const { data } = await ctx.http.fetch("https://weather.example/current");
      await ctx.state.put("node", "weather", data);
      return { events: [] };
    },
    async read({ portId = "temp" }, ctx) {
      const weather = await ctx.state.get("node", "weather");
      return { type: "text", value: weather?.[portId] ?? "—" };
    },
    async tool(request, ctx) {
      return { content: (await ctx.state.get("node", "weather"))?.advice ?? "—" };
    },
    check({ output }) { return output ? { ok: true } : { ok: false, feedback: "Missing forecast" }; },
  },
};
