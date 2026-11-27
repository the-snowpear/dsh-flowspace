import assert from "node:assert/strict";
import test from "node:test";
import { SnapshotFeed } from "../src/host/snapshotFeed.ts";

test("snapshot followers get the current state immediately and coalesce bursts without replaying stale states", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let state = 0, reads = 0;
  const feed = new SnapshotFeed(() => { reads++; return state; });
  const controller = new AbortController();
  const first = feed.follow(controller.signal);
  assert.equal((await first.next()).value, 0);
  const update = first.next();
  for (state = 1; state <= 15; state++) {
    feed.publish();
    t.mock.timers.tick(1);
  }
  assert.equal(reads, 1);
  const second = feed.follow(controller.signal);
  state = 15;
  assert.equal((await second.next()).value, 15);
  const later = second.next();
  t.mock.timers.tick(1);
  assert.equal((await update).value, 15);
  assert.equal(reads, 3);
  state = 16;
  feed.publish();
  t.mock.timers.tick(16);
  assert.equal((await later).value, 16);
  state = 17;
  feed.publish();
  t.mock.timers.tick(16);
  assert.equal((await first.next()).value, 17);

  const pending = first.next();
  controller.abort();
  assert.ok((await pending).done);
  assert.ok((await second.next()).done);
});

test("closing a feed with pending changes ends waiting streams without reading the disposed Host", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const feed = new SnapshotFeed(() => ++reads);
  feed.publish();
  assert.equal(reads, 0);
  const stream = feed.follow(new AbortController().signal);
  assert.equal((await stream.next()).value, 1);
  const pending = stream.next();
  feed.publish();
  feed.close();
  t.mock.timers.tick(32);
  assert.ok((await pending).done);
  assert.equal(reads, 1);
});
