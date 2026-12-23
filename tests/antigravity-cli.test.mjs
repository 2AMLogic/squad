import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Issue #396: Antigravity CLI harness guard + stateless-subshell conversation
// identity resume (`ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`).

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "squad-antigravity-cli-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function newRoom() {
  return join(scratch, `room-${++counter}`);
}

function newRepo() {
  const dir = join(scratch, `repo-${++counter}`);
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

const SCRUB_KEYS = [
  "SQUAD_DIR",
  "SQUAD_PERSONA",
  "SQUAD_SESSION_ID",
  "SQUAD_MODEL",
  "SQUAD_PROVIDER",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
];

function squad(args, { cwd = repoRoot, env = {} } = {}) {
  const merged = { ...process.env, ...env };
  for (const key of SCRUB_KEYS) {
    if (!(key in env)) delete merged[key];
  }
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env: merged,
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("antigravityConversationId normalizes valid UUIDs and leaves identityFromEnv untouched", async () => {
  const identity = await import("../dist/identity.js");
  assert.equal(typeof identity.antigravityConversationId, "function");
  assert.equal(typeof identity.lookupReservedPersona, "function");

  assert.equal(
    identity.antigravityConversationId({
      ANTIGRAVITY_CONVERSATION_ID: "  A465A957-4594-4194-B0A4-E91952DE163B \n",
    }),
    "a465a957-4594-4194-b0a4-e91952de163b",
  );
  // v7 / v8 UUIDs are valid as well.
  assert.equal(
    identity.antigravityConversationId({
      ANTIGRAVITY_CONVERSATION_ID: "018f1234-5678-7abc-8def-0123456789ab",
    }),
    "018f1234-5678-7abc-8def-0123456789ab",
  );
  for (const invalid of [undefined, "", "   ", "not-a-uuid", "12345678-1111-4111-8111-11111111111g"]) {
    assert.equal(
      identity.antigravityConversationId(
        invalid === undefined ? {} : { ANTIGRAVITY_CONVERSATION_ID: invalid },
      ),
      undefined,
    );
  }

  // identityFromEnv() must ignore ANTIGRAVITY_* completely so MCP only trusts SQUAD_*.
  assert.deepEqual(
    identity.identityFromEnv({
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "a465a957-4594-4194-b0a4-e91952de163b",
    }),
    { provider: undefined, model: undefined, sessionId: undefined },
  );
});

test("lookupReservedPersona is read-only and never mints", async () => {
  const { openDb } = await import("../dist/db.js");
  const { lookupReservedPersona, reserveAutomaticPersona } = await import("../dist/identity.js");

  const prev = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = newRoom();
  const db = openDb();
  try {
    const id = "11111111-2222-4333-8444-555555555555";
    const beforeChanges = db.prepare("SELECT total_changes() AS n").get().n;
    db.exec("PRAGMA query_only = ON");
    try {
      assert.equal(lookupReservedPersona(db, id), null);
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
    assert.equal(db.prepare("SELECT total_changes() AS n").get().n, beforeChanges);

    const reserved = reserveAutomaticPersona(db, { sessionId: id, label: "gemini" });
    db.exec("PRAGMA query_only = ON");
    try {
      assert.equal(lookupReservedPersona(db, id.toUpperCase()), reserved.persona);
    } finally {
      db.exec("PRAGMA query_only = OFF");
    }
  } finally {
    db.close();
    if (prev === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = prev;
  }
});

test("guardImplicitHuman refuses unauthenticated squad send under ANTIGRAVITY_AGENT or unjoined ANTIGRAVITY_CONVERSATION_ID", () => {
  const sourceRepo = newRepo();
  const targetRepo = newRepo();
  // Seed both rooms so send --reply and routed send --room both hit existing rooms.
  assert.equal(squad(["send", "seed-source"], { cwd: sourceRepo, env: { SQUAD_PERSONA: "seed" } }).status, 0);
  assert.equal(squad(["send", "seed-target"], { cwd: targetRepo, env: { SQUAD_PERSONA: "seed" } }).status, 0);
  // An empty directory passes the missing-room check (#470), so the human guard is what refuses.
  const freshRoom = newRoom();
  mkdirSync(freshRoom);

  const envs = [
    { ANTIGRAVITY_AGENT: "1" },
    { ANTIGRAVITY_CONVERSATION_ID: "99999999-8888-4777-8666-555555555555" },
    {
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "99999999-8888-4777-8666-555555555555",
    },
  ];

  for (const extra of envs) {
    // 1. Fresh room: the directory exists, the database does not
    const r1 = squad(["send", "hi"], { env: { SQUAD_DIR: freshRoom, ...extra } });
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /refusing to post as 'human'/);

    // 2. Existing room where conversation UUID was never joined
    for (const args of [
      ["send", "hi"],
      ["send", "--reply", "1", "hi"],
      ["send", "--room", targetRepo, "hi"],
    ]) {
      const r = squad(args, { cwd: sourceRepo, env: extra });
      assert.notEqual(r.status, 0, `${JSON.stringify(extra)} ${args.join(" ")} must refuse`);
      assert.match(r.stderr, /refusing to post as 'human'/);
      assert.match(r.stderr, /SQUAD_PERSONA=human/);
    }

    // 3. squad wait also refuses without creating a room
    const waitRoom = newRoom();
    const w = squad(["wait", "--max", "0"], { env: { SQUAD_DIR: waitRoom, ...extra } });
    assert.equal(w.status, 1);
    assert.match(w.stderr, /squad wait needs an agent identity/);
    assert.equal(existsSync(join(waitRoom, "squad.db")), false);
  }

  assert.doesNotMatch(squad(["read"], { cwd: sourceRepo }).stdout, /<human>/);
  assert.doesNotMatch(squad(["read"], { cwd: targetRepo }).stdout, /<human>/);

  // Explicit operator escape hatch still works.
  const op = squad(["send", "operator-msg"], {
    cwd: sourceRepo,
    env: { ANTIGRAVITY_AGENT: "1", SQUAD_PERSONA: "human" },
  });
  assert.equal(op.status, 0, op.stderr);
  assert.match(op.stdout, /<human> operator-msg/);
});

test("squad join --as binds ANTIGRAVITY_CONVERSATION_ID and stateless subshells auto-resume across commands", () => {
  const mainRepo = newRepo();
  const peerRepo = newRepo();
  assert.equal(squad(["send", "peer-seed"], { cwd: peerRepo, env: { SQUAD_PERSONA: "peer" } }).status, 0);

  const convA = "AAAA1111-2222-4333-8444-555555555555";
  const convB = "bbbb1111-2222-4333-8444-666666666666";
  const agyEnvA = { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: convA };
  const agyEnvB = { ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: convB };

  // Subshell 1: join --as binds convA (normalized lowercase) in agent_identities.
  const joinedA = squad(["join", "--as", "gemini-3-1-pro"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(joinedA.status, 0, joinedA.stderr);
  const exp = joinedA.stdout.match(/^export SQUAD_PERSONA=(\S+) SQUAD_SESSION_ID=(\S+)$/m);
  assert.ok(exp, joinedA.stdout);
  const personaA = exp[1];
  const sessionA = exp[2];
  assert.match(personaA, /^gemini-3-1-pro-[0-9a-f]{4}$/);
  assert.equal(sessionA, convA.toLowerCase());

  // Subagent with distinct conversation UUID mints a distinct persona.
  const joinedB = squad(["join", "--as", "gemini-3-1-pro", "--json"], { cwd: mainRepo, env: agyEnvB });
  assert.equal(joinedB.status, 0, joinedB.stderr);
  const parsedB = JSON.parse(joinedB.stdout);
  assert.match(parsedB.persona, /^gemini-3-1-pro-[0-9a-f]{4}$/);
  assert.notEqual(parsedB.persona, personaA);
  assert.equal(parsedB.identity_id, convB);

  // Re-running join --as in the same conversation resumes personaA rather than minting a second seat.
  const rejoinedA = squad(["join", "--as", "gemini-3-1-pro", "--json"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(rejoinedA.status, 0, rejoinedA.stderr);
  assert.equal(JSON.parse(rejoinedA.stdout).persona, personaA);

  // Subshell 2: stateless `squad send` with neither SQUAD_PERSONA nor SQUAD_SESSION_ID resumes personaA.
  const sentA = squad(["send", "hello from stateless shell"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(sentA.status, 0, sentA.stderr);
  assert.match(sentA.stdout, new RegExp(`<${personaA}> hello from stateless shell`));

  // Subagent posts to personaA; Subshell 3 reads unread as personaA (seeing only subagent's post).
  assert.equal(squad(["send", `@${personaA} ping`], { cwd: mainRepo, env: agyEnvB }).status, 0);
  const unread = squad(["read", "--unread"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(unread.status, 0, unread.stderr);
  assert.match(unread.stdout, new RegExp(`<${parsedB.persona}> @${personaA} ping`));
  assert.doesNotMatch(unread.stdout, /hello from stateless shell/);
  // Cursor advanced for personaA's session: a second read --unread returns empty.
  assert.equal(squad(["read", "--unread"], { cwd: mainRepo, env: agyEnvA }).stdout.trim(), "");

  // Subshell 4: send --reply and send --room resume personaA.
  const reply = squad(["send", "--reply", "1", "acked"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stdout, new RegExp(`<${personaA}>`));

  const crossRoom = squad(["send", "--room", peerRepo, "cross-room hi"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(crossRoom.status, 0, crossRoom.stderr);
  assert.match(crossRoom.stdout, new RegExp(`replies will be routed back to ${personaA} in`));

  // Subshell 5: claim, release, goals, review, wait all resume personaA.
  const claimed = squad(["claim", "src/cli.ts"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.match(claimed.stdout, new RegExp(`claimed src/cli\\.ts \\(${personaA}\\)`));

  const released = squad(["release", "src/cli.ts"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(released.status, 0, released.stderr);
  assert.match(released.stdout, new RegExp(`was ${personaA}`));

  assert.equal(squad(["goals", "add", "ship #396"], { cwd: mainRepo, env: agyEnvA }).status, 0);
  assert.match(squad(["goals"], { cwd: mainRepo }).stdout, new RegExp(`ship #396 \\(${personaA}\\)`));

  const rev = squad(["review", "open", "--to", parsedB.persona, "check cli.ts"], {
    cwd: mainRepo,
    env: agyEnvA,
  });
  assert.equal(rev.status, 0, rev.stderr);
  const revList = squad(["review", "list"], { cwd: mainRepo, env: agyEnvB });
  assert.match(revList.stdout, new RegExp(`${personaA} -> ${parsedB.persona}`));

  const waited = squad(["wait", "--max", "0", "--json"], { cwd: mainRepo, env: agyEnvA });
  assert.ok([0, 2, 3].includes(waited.status), waited.stderr);
  assert.equal(JSON.parse(waited.stdout).persona, personaA);

  // All those stateless CLI calls reused convA's single session row (no phantom sessions!).
  const who = squad(["who"], { cwd: mainRepo }).stdout;
  const lineA = who.split("\n").find((l) => l.startsWith(`${personaA}\t`));
  assert.ok(lineA, who);
  assert.doesNotMatch(lineA, /sessions\)/, `expected 1 reused session, got:\n${who}`);

  // Explicit SQUAD_PERSONA and explicit SQUAD_SESSION_ID override ANTIGRAVITY_CONVERSATION_ID.
  const overridePersona = squad(["send", "from-override"], {
    cwd: mainRepo,
    env: { ...agyEnvA, SQUAD_PERSONA: "explicit-worker" },
  });
  assert.equal(overridePersona.status, 0, overridePersona.stderr);
  assert.match(overridePersona.stdout, /<explicit-worker> from-override/);

  const explicitToken = "cccccccc-3333-4444-8555-777777777777";
  const overrideSession = squad(["send", "from-session-override"], {
    cwd: mainRepo,
    env: { ...agyEnvA, SQUAD_SESSION_ID: explicitToken, SQUAD_MODEL: "override-model" },
  });
  assert.equal(overrideSession.status, 0, overrideSession.stderr);
  assert.match(overrideSession.stdout, /<override-model-[0-9a-f]{4}> from-session-override/);

  // Explicit SQUAD_SESSION_ID during join --as is not clobbered by ANTIGRAVITY_CONVERSATION_ID.
  const dbCheck = new DatabaseSync(join(mainRepo, ".squad", "squad.db"), { readOnly: true });
  try {
    const row = dbCheck
      .prepare("SELECT persona FROM agent_identities WHERE identity_id = ?")
      .get(convA.toLowerCase());
    assert.equal(row.persona, personaA);
  } finally {
    dbCheck.close();
  }

  // Subshell N: squad leave resumes personaA and ends its presence session.
  const left = squad(["leave"], { cwd: mainRepo, env: agyEnvA });
  assert.equal(left.status, 0, left.stderr);
  assert.match(left.stdout, new RegExp(`${personaA} left the room \\(1 session\\(s\\) ended\\)`));
});
