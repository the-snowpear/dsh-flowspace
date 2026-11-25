export default {
  "demo.tracker/create-ticket": {
    async run({ inputs, config }: any, ctx: any) {
      const res = await ctx.connection.fetch("tracker", {
        accountId: config.account,
        path: "/api/tickets",
        method: "POST",
        json: { project: config.projectKey, title: inputs.in.title, body: inputs.in.body ?? "" },
      });
      return { outputs: { out: res.data }, summary: `Ticket #${res.data.id}` };
    },
    async tool({ args, config }: any, ctx: any) {
      const res = await ctx.connection.fetch("tracker", {
        accountId: config.account,
        path: "/api/tickets",
        method: "POST",
        json: { project: config.projectKey, title: args.title, body: args.body ?? "" },
      });
      return { content: `已创建工单 #${res.data.id}` };
    },
  },
};
