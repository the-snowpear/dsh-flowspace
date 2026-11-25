export default {
  "demo.feed-trigger/new-item": {
    async options({ field, config }: any, ctx: any) {
      if (field !== "channelId" || !config.account) return [];
      const { data } = await ctx.connection.fetch("feed", {
        accountId: config.account,
        url: "https://api.example.com/v1/channels",
      });
      return data.items.map((c: { id: string; name: string }) => ({ label: c.name, value: c.id }));
    },
    async poll({ config, cursor }: any, ctx: any) {
      const ch = encodeURIComponent(config.channelId);
      const since = cursor ? `?cursor=${encodeURIComponent(String(cursor))}` : "?limit=0";
      const res = await ctx.connection.fetch("feed", {
        accountId: config.account,
        url: `https://api.example.com/v1/channels/${ch}/events${since}`,
        allowStatuses: [200, 410],
      });
      if (res.status === 410) {
        const head = await ctx.connection.fetch("feed", {
          accountId: config.account,
          url: `https://api.example.com/v1/channels/${ch}/events?limit=0`,
        });
        return { events: [], cursor: head.data.nextCursor, gap: true };
      }
      return {
        cursor: res.data.nextCursor,
        events: (cursor ? res.data.events : []).map((ev: any) => ({
          id: String(ev.id),
          summary: ev.title,
          outputs: { out: ev, text: `${ev.title}\n\n${ev.body}` },
        })),
      };
    },
    async sample({ config }: any, ctx: any) {
      const ch = encodeURIComponent(config.channelId);
      const { data } = await ctx.connection.fetch("feed", {
        accountId: config.account,
        url: `https://api.example.com/v1/channels/${ch}/events?limit=1`,
      });
      const ev = data.events[0];
      return ev ? { id: `sample:${ev.id}`, summary: ev.title, outputs: { out: ev, text: ev.body } } : null;
    },
  },
};
