import assert from "node:assert/strict";
import nodes from "./index.mjs";
import recording from "./recordings.json" with { type: "json" };

const account = "fixture";
const sends = [];
const ctx = { connection: { async fetch(key, { accountId, path, json }) {
  assert.equal(key, "gmail"); assert.equal(accountId, account);
  const url = new URL(path, "https://gmail.googleapis.com");
  switch (url.pathname) {
    case "/gmail/v1/users/me/profile": return { data: recording.profile };
    case "/gmail/v1/users/me/messages":
      assert.ok(url.searchParams.get("q") === "subject:会议" || url.searchParams.get("labelIds") === "INBOX");
      return { data: recording.list };
    case "/gmail/v1/users/me/messages/m1": return { data: recording.message };
    case "/gmail/v1/users/me/messages/send": sends.push(json); return { data: { id: "reply", threadId: "t1" } };
    default: throw Error("Missing recording for " + path);
  }
} } };
const config = { account };
const sample = await nodes["gmail/inbox"].sample({ config }, ctx);
assert.equal(sample.summary, "下次会议");
const found = await nodes["gmail/search"].tool({ config, args: { query: "subject:会议" } }, ctx);
assert.equal(found.structured.nextPageToken, "more");
assert.deepEqual(found.structured.messages, [sample.outputs.out]);
const reply = await nodes["gmail/reply"].tool({ config, args: { messageId: "m1", body: "好\nSee you!" } }, ctx);
assert.deepEqual(reply.structured, { id: "reply", threadId: "t1" });
const [{ threadId, raw }] = sends;
assert.equal(threadId, "t1");
assert.match(raw, /^[A-Za-z0-9_-]+$/);
const [headers, body] = Buffer.from(raw, "base64url").toString().split("\r\n\r\n");
assert.ok(headers.includes("To: reply@example.invalid\r\n"));
assert.ok(headers.includes("In-Reply-To: <m1@example.invalid>"));
assert.ok(headers.includes("References: <first@example.invalid>\r\n <m1@example.invalid>"));
assert.ok(headers.includes("Subject: =?UTF-8?B?" + Buffer.from("下次会议").toString("base64") + "?="));
assert.equal(Buffer.from(body, "base64").toString(), "好\r\nSee you!");

// One history record can exceed the Host's inbox headroom even with maxResults=1.
const additions = Array.from({ length: 205 }, (_, n) => ({ message: { id: String(n), threadId: "t1" } }));
const burst = { connection: { fetch: async () => ({ status: 200, data: { historyId: "999", history: [{ messagesAdded: additions }] } }) } };
let cursor = { historyId: "100" };
const delivered = [];
for (const count of [100, 100, 5]) {
  const page = await nodes["gmail/inbox"].poll({ config, cursor }, burst);
  assert.equal(page.events.length, count);
  delivered.push(...page.events.map(ev => ev.id));
  cursor = page.cursor;
}
assert.deepEqual(cursor, { historyId: "999" });
assert.deepEqual(delivered, additions.map(({ message }) => message.id));
