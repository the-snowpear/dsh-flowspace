import { replyMessage } from "./reply.mjs";

const base = "/gmail/v1/users/me";

function mailbox(config, ctx) {
  if (!config.account) throw new Error("Select a Gmail account");
  return (path, options = {}) => ctx.connection.fetch("gmail", {
    accountId: config.account, path: base + path, ...options,
  });
}

function event(message) {
  return { id: message.id, summary: message.subject || message.id, outputs: { out: message } };
}

async function baseline(fetch, gap = false) {
  const { data } = await fetch("/profile");
  if (!data.historyId) throw new Error("Gmail profile is missing historyId");
  return { events: [], cursor: { historyId: data.historyId }, gap };
}

async function poll({ config, cursor }, ctx) {
  const fetch = mailbox(config, ctx);
  if (!cursor) return baseline(fetch);
  let path = `/history?historyTypes=messageAdded&labelId=INBOX&maxResults=50&startHistoryId=${encodeURIComponent(cursor.historyId)}`;
  if (cursor.pageToken) path += "&pageToken=" + encodeURIComponent(cursor.pageToken);
  const response = await fetch(path, { allowStatuses: [404] });
  if (response.status === 404) return baseline(fetch, true);
  const page = response.data;
  const messages = new Map();
  for (const record of page.history ?? []) {
    for (const { message } of record.messagesAdded ?? []) messages.set(message.id, message);
  }
  // maxResults counts history records. A single record can contain many more messages.
  const offset = cursor.offset ?? 0;
  const events = [...messages.values()].slice(offset, offset + 100).map(event);
  if (offset + events.length < messages.size) return { events, cursor: { ...cursor, offset: offset + events.length } };
  if (page.nextPageToken) return { events, cursor: { historyId: cursor.historyId, pageToken: page.nextPageToken } };
  if (!page.historyId) throw new Error("Gmail history page is missing historyId");
  return { events, cursor: { historyId: page.historyId } };
}

async function metadata(fetch, id) {
  const names = ["Subject", "From", "Reply-To", "Message-ID", "References"];
  const query = names.map(name => "metadataHeaders=" + name).join("&");
  const { data } = await fetch(`/messages/${encodeURIComponent(id)}?format=metadata&${query}`);
  const headers = Object.fromEntries((data.payload?.headers ?? []).map(h => [h.name.toLowerCase(), h.value]));
  return { id: data.id, threadId: data.threadId, subject: headers.subject ?? "", from: headers.from ?? "",
    snippet: data.snippet ?? "", headers };
}

async function search(fetch, query) {
  const { data } = await fetch("/messages?" + query);
  const messages = [];
  for (const item of data.messages ?? []) {
    const { headers, ...summary } = await metadata(fetch, item.id);
    messages.push(summary);
  }
  return { messages, nextPageToken: data.nextPageToken };
}

export default {
  "gmail/inbox": {
    poll,
    async sample({ config }, ctx) {
      const { messages } = await search(mailbox(config, ctx), "labelIds=INBOX&maxResults=1");
      return messages.length ? event(messages[0]) : null;
    },
  },
  "gmail/search": {
    async tool({ args, config }, ctx) {
      let query = "maxResults=10&q=" + encodeURIComponent(args.query);
      if (args.pageToken) query += "&pageToken=" + encodeURIComponent(args.pageToken);
      const structured = await search(mailbox(config, ctx), query);
      return { content: JSON.stringify(structured), structured };
    },
  },
  "gmail/reply": {
    async tool({ args, config }, ctx) {
      const fetch = mailbox(config, ctx);
      const message = await metadata(fetch, args.messageId);
      const { data: profile } = await fetch("/profile");
      const raw = replyMessage(profile.emailAddress, message.headers, args.body);
      const { data } = await fetch("/messages/send", { method: "POST", json: { threadId: message.threadId, raw } });
      return { content: `Sent reply ${data.id}`, structured: { id: data.id, threadId: data.threadId } };
    },
  },
};
