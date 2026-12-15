import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "squad-test-tail-"));
process.env.SQUAD_DIR = join(scratch, "boot");
const { openDb } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const { tailMessages } = await import("../dist/cli.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

let rooms = 0;
function freshRoom() {
  process.env.SQUAD_DIR = join(scratch, `room-${++rooms}`);
  return openDb();
}

test("tail delivers a message committed after history capture and before the first poll", async () => {
  const db = freshRoom();
  const follower = new Squad(db, "follower");
  const peer = new Squad(db, "peer");
  const first = peer.send("history-1");

  const emitted = [];
  const ac = new AbortController();
  let polls = 0;
  let injected;

  await tailMessages({
    readHistory: (limit) => follower.read(limit),
    readAfter: (last) =>
      db.prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC").all(last),
    emit: (m) => {
      emitted.push(m);
      if (m.id === first.id && !injected) {
        injected = peer.send("live-between-history-and-poll");
      }
    },
    wait: async () => {
      polls += 1;
      if (polls > 1) ac.abort();
    },
    signal: ac.signal,
  });

  assert.deepEqual(
    emitted.map((m) => [m.id, m.body]),
    [
      [first.id, "history-1"],
      [injected.id, "live-between-history-and-poll"],
    ],
  );
  assert.equal(
    follower.check({ peek: true }).length,
    2,
    "tail must not advance the persisted read cursor",
  );
  db.close();
});

test("tail starts from cursor 0 when history is empty", async () => {
  const db = freshRoom();
  const follower = new Squad(db, "follower");
  const peer = new Squad(db, "peer");

  const emitted = [];
  const ac = new AbortController();
  let polls = 0;
  let sent;

  await tailMessages({
    readHistory: (limit) => follower.read(limit),
    readAfter: (last) =>
      db.prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC").all(last),
    emit: (m) => emitted.push(m),
    wait: async () => {
      polls += 1;
      if (polls === 1) {
        sent = peer.send("first-ever-message");
      } else {
        ac.abort();
      }
    },
    signal: ac.signal,
  });

  assert.deepEqual(
    emitted.map((m) => [m.id, m.body]),
    [[sent.id, "first-ever-message"]],
  );
  db.close();
});

test("tail prints the most recent 15 messages in ascending order then each subsequent message once", async () => {
  const db = freshRoom();
  const follower = new Squad(db, "follower");
  const peer = new Squad(db, "peer");

  const initial = [];
  for (let i = 1; i <= 18; i += 1) {
    initial.push(peer.send(`msg-${i}`));
  }

  const emitted = [];
  const ac = new AbortController();
  let polls = 0;
  let next1;
  let next2;

  await tailMessages({
    readHistory: (limit) => follower.read(limit),
    readAfter: (last) =>
      db.prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC").all(last),
    emit: (m) => emitted.push(m),
    wait: async () => {
      polls += 1;
      if (polls === 1) {
        next1 = peer.send("msg-19");
        next2 = peer.send("msg-20");
      } else if (polls > 2) {
        ac.abort();
      }
    },
    signal: ac.signal,
  });

  const expected = [...initial.slice(-15), next1, next2];
  assert.deepEqual(
    emitted.map((m) => [m.id, m.body]),
    expected.map((m) => [m.id, m.body]),
  );
  db.close();
});
