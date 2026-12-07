import * as fs from "node:fs";
import { resolve, basename, dirname, join, relative, sep, isAbsolute, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

// SQUAD_SOURCE keeps the stable `current` symlink of a release install (#168):
// Node resolves symlinks for the main module, so import.meta.url alone would
// record the versioned directory in every written MCP config.
const source = (
  process.env.SQUAD_SOURCE || fileURLToPath(new URL("../", import.meta.url))
).replace(/\/$/, "");
const workflows = ["join", "wait", "goals", "card", "clear", "prune", "fanout", "steward"];
const copyLauncherRel = ".claude/hooks/squad-mcp.mjs";
const linkedLauncherRel = ".claude/hooks/squad/squad-mcp.mjs";
const antigravityConfigRel = ".agents/mcp_config.json";
const ANTIGRAVITY_TIMEOUT_SECONDS = 300;
const ANTIGRAVITY_EAGER_TOOLS = [
  "squad_join",
  "squad_send",
  "squad_check",
  "squad_leave",
  "squad_claim",
  "squad_release",
  "squad_claims",
  "squad_goals",
];
const localReceipt = ".claude/skills/squad/.install-local.json";
const globalReceipt = ".squad-install.json";
const metaPaths = [".claude", ".agents"].map(
  (r) => `${r}/skills/squad/install-metadata.json`,
);
const validDigest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const hash = (value) => createHash("sha256").update(value).digest("hex");
// Hashes of artifacts shipped by past releases that predate ownership receipts.
// A byte-identical match proves the installer wrote it, so it can be adopted.
const legacy = JSON.parse(
  fs.readFileSync(new URL("./legacy-hashes.json", import.meta.url), "utf8"),
);
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const shellQuote = (value) =>
  "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
// Linked install mode, host side (INSTALLER-CONTRACT.md L1, L2; #357): --host
// installs into a shared link root instead of a consumer, and scripts/
// host-install.sh owns it. The consumer side (`--link[=<channel>]`, L3, L5-L8)
// commits directory symlinks into that root and keeps metadata in a repo-owned
// file outside every linked directory.
const DEFAULT_LINK_ROOT = "/opt/2amlogic";
const LINKED_METADATA_REL = ".claude/squad-install-metadata.json";
const LINKED_LAYOUT_VERSION = 1;
const hookSpecs = [
  { label: "reentry", script: "squad-reentry.sh", events: ["Stop"] },
  { label: "inbox", script: "squad-inbox.sh", events: ["PostToolUse", "UserPromptSubmit"] },
];
const VALID_CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PIN_FILES = [
  ".claude/skills/squad/resync-ignore",
  ".agents/skills/squad/resync-ignore",
];
const HOST_ONLY_OPTIONS = [
  "--host",
  "--channel",
  "--activate",
  "--list",
  "--prune",
];
const HOST_OPTIONS = [...HOST_ONLY_OPTIONS, "--root"];
const SHARED_OPTIONS = ["-y", "--dry-run", "-h", "--help"];

function options() {
  const [action, ...args] = process.argv.slice(2);
  const opts = {
    action,
    target: ".",
    codex: true,
    opencode: true,
    antigravity: true,
    link: true,
    global: false,
    yes: false,
    check: false,
    dry: false,
    reentry: false,
    inbox: false,
    waker: undefined,
    host: null,
    linked: null,
  };
  const positionals = [];
  let hostSeen = false;
  let linkedSeen = false;
  let linkedChannel = "stable";
  let rootArg = undefined;
  let firstHostFlag = "";
  let firstConsumerFlag = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      arg.startsWith("-") &&
      !HOST_OPTIONS.includes(arg) &&
      !SHARED_OPTIONS.includes(arg)
    )
      firstConsumerFlag ||= arg;
    if (arg === "-y") opts.yes = true;
    else if (arg === "--no-codex") {
      opts.codex = false;
      opts.link = false;
    } else if (arg === "--no-opencode") opts.opencode = false;
    else if (arg === "--no-antigravity") opts.antigravity = false;
    else if (arg === "--no-link") opts.link = false;
    else if (arg === "--link" || arg.startsWith("--link=")) {
      linkedSeen = true;
      if (arg.startsWith("--link=")) {
        const ch = arg.slice("--link=".length);
        if (!ch) throw new Error("--link=<channel> requires a channel name");
        if (!VALID_CHANNEL_RE.test(ch) || ch === "versions")
          throw new Error(`invalid channel name: ${ch}`);
        linkedChannel = ch;
      } else {
        linkedChannel = "stable";
      }
    } else if (arg === "--root") {
      const value = args[++i];
      if (value === undefined || value.startsWith("-"))
        throw new Error("--root requires a value");
      rootArg = value;
    } else if (arg === "--global") opts.global = true;
    else if (arg === "--check") opts.check = true;
    else if (arg === "--dry-run") opts.dry = true;
    else if (arg === "--reentry") opts.reentry = true;
    else if (arg === "--no-reentry") opts.reentry = false;
    else if (arg === "--inbox") opts.inbox = true;
    else if (arg === "--no-inbox") opts.inbox = false;
    else if (arg === "--waker") opts.waker = true;
    else if (arg === "--no-waker") opts.waker = false;
    else if (HOST_ONLY_OPTIONS.includes(arg)) {
      const key = arg.slice(2);
      const host = (opts.host ??= {
        root: undefined,
        channel: undefined,
        activate: undefined,
        list: false,
        prune: false,
        versions: [],
      });
      if (key === "host") hostSeen = true;
      else {
        firstHostFlag ||= arg;
        if (key === "list" || key === "prune") host[key] = true;
        else {
          const value = args[++i];
          if (value === undefined || value.startsWith("-"))
            throw new Error(`${arg} requires a value`);
          host[key] = value;
        }
      }
    }
    else if (arg === "-h" || arg === "--help") {
      console.log(`usage: ./${action}.sh [options] [target-repo]
Install/update copies canonical workflows for Claude, Codex, opencode and Antigravity. Modified or
unowned files are preserved and reported; resolve conflicts and rerun.
  -y              accept optional machine-wide Codex registration / npm link
  --no-codex      skip ALL global setup
  --no-opencode   skip repo-scoped opencode wiring (opencode.json + .opencode/commands)
  --no-antigravity  skip repo-scoped Antigravity MCP wiring (.agents/mcp_config.json)
  --no-link       skip the optional npm link
  --link[=<ch>]   linked install mode, consumer side: commit directory symlinks
                  into <root>/squad/<ch> (default channel: stable, default
                  --root: /opt/2amlogic) and repo-owned linked metadata
  --reentry       opt-in hook; requires SQUAD_CLAUDE_PERSONA=<unique-name>
  --no-reentry    do not add a hook (existing managed hooks remain installed)
  --inbox         opt-in mid-turn inbox hook; same persona requirement
  --no-inbox      do not add it (existing managed hooks remain installed)
  --waker         opt-in: install a launchd/systemd user unit running
                  'squad waker --follow' (never enabled by a plain install)
  --no-waker      remove that unit if present (uninstall also removes it)
  --host          linked install mode, host side: install this checkout's version
                  under a shared link root (the same path on every machine)
                  instead of into a consumer; takes no target, never prompts
    --root <dir>    link root for --host or --link (default /opt/2amlogic)
    --channel <n>   also point channel <n> at the installed version
    --activate <v>  with --channel <n>: point channel <n> at version <v> instead
    --list          print installed versions and the channels pointing at them
    --prune [v...]  remove version trees no channel points at
  --check         read-only status against this source; nonzero means attention
  --dry-run       preflight and print planned changes without writing
  --global        uninstall only: also remove owned global Codex artifacts
Global Codex home: CODEX_HOME, or ~/.codex. Repo uninstall leaves globals alone.
Runtime stays in this checkout; build it and rerun install to refresh adapters.
Local metadata: each installed runtime skill directory (or .claude/squad-install-metadata.json in linked mode). Global receipt: .squad-install.json.
CLI npm links are machine-wide and are never removed by repo uninstall.
An actual install/update also runs 'squad heal' once over the parent of this
source checkout (SQUAD_HEAL_ROOT overrides it), so rooms earlier versions left
untracked get a local .git/info/exclude entry. --check, --dry-run, --link and
uninstall never heal.`);
      process.exit(0);
    } else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else positionals.push(arg);
  }
  if (!["install", "uninstall"].includes(action))
    throw new Error("expected install or uninstall");
  if (opts.host && !hostSeen) throw new Error(`${firstHostFlag} requires --host`);
  if (opts.host) {
    if (action !== "install") throw new Error("--host is an install option");
    if (firstConsumerFlag)
      throw new Error(
        `${firstConsumerFlag} installs into a consumer; --host takes none`,
      );
    if (rootArg !== undefined) opts.host.root = rootArg;
    if (opts.host.prune) opts.host.versions = positionals;
    else if (positionals.length)
      throw new Error("--host takes no consumer argument; the link root is --root");
    return opts;
  }
  if (rootArg !== undefined && !linkedSeen)
    throw new Error("--root requires --host or --link");
  if (linkedSeen) {
    if (action !== "install") throw new Error("--link is an install option");
    const linkRoot = rootArg ?? DEFAULT_LINK_ROOT;
    if (!isAbsolute(linkRoot))
      throw new Error(`--root must be an absolute path: ${linkRoot}`);
    opts.linked = {
      root: linkRoot.length > 1 ? linkRoot.replace(/\/+$/, "") : linkRoot,
      channel: linkedChannel,
    };
  }
  if (positionals.length > 1)
    throw new Error("only one target repository is accepted");
  if (positionals.length) opts.target = positionals[0];
  if (opts.waker === true && action !== "install")
    throw new Error("--waker is an install option");
  if (opts.global && action !== "uninstall")
    throw new Error("--global is an uninstall option");
  if (opts.check && action !== "install")
    throw new Error("--check is an install option");
  opts.target = fs.realpathSync(opts.target);
  opts.codexHome = resolve(
    process.env.CODEX_HOME || join(process.env.HOME || "", ".codex"),
  );
  return opts;
}

// Do not follow destination symlinks, including ancestor directories. Resolve
// macOS's /var -> /private/var through the caller's canonical target root only.
function safePath(root, rel, removedLinks) {
  if (
    typeof rel !== "string" ||
    !rel ||
    rel.startsWith("/") ||
    rel.split(/[\\/]/).some((p) => p === ".." || p === ".")
  )
    throw new Error(`unsafe receipt path: ${rel}`);
  const file = resolve(root, rel);
  if (!file.startsWith(root + sep))
    throw new Error(`path escapes install root: ${rel}`);
  let current = root;
  for (const part of rel.split("/")) {
    current = join(current, part);
    if (removedLinks?.has(current)) break;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink())
      throw new Error(`symlink destination preserved: ${current}`);
    if (current !== file && !stat.isDirectory())
      throw new Error(`destination ancestor is not a directory: ${current}`);
    if (current === file && !stat.isFile())
      throw new Error(`destination is not a regular file: ${current}`);
  }
  return file;
}
function safeGlobalRoot(path) {
  let current = sep;
  for (const part of resolve(path).split(sep).filter(Boolean)) {
    current = join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      // macOS exposes its system temporary directories through these aliases.
      if (process.platform === "darwin" && ["/var", "/tmp"].includes(current))
        current = fs.realpathSync(current);
      else throw new Error(`symlink Codex ancestor preserved: ${current}`);
    } else if (!stat.isDirectory())
      throw new Error(`Codex home ancestor is not a directory: ${current}`);
  }
  return current;
}

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
function parseJson(text, file) {
  const value = text === null ? {} : JSON.parse(text);
  if (!object(value)) throw new Error(`expected JSON object: ${file}`);
  return value;
}

class Plan {
  constructor(opts, removal) {
    this.removal = removal;
    this.removedLinks = removal && new Set(removal.linksToUnlink.map(link => link.abs));
    this.opts = opts;
    this.changes = new Map();
    this.messages = [];
    this.conflicts = [];
    this.attention = [];
  }
  // Plan the copy against the consumer as it will look after linked removal.
  // apply() still validates each real destination before making any copy writes.
  path(root, rel) {
    return safePath(root, rel, this.removedLinks);
  }
  read(file) {
    if (this.removal?.fileChanges.has(file)) return this.removal.fileChanges.get(file).content;
    if (this.removal?.linksToUnlink.some(link => file === link.abs || file.startsWith(link.abs + sep)))
      return null;
    return read(file);
  }
  note(message) {
    this.messages.push(message);
  }
  conflict(message) {
    this.conflicts.push(message);
    this.note(`preserved: ${message}`);
  }
  change(file, content, mode) {
    const before = this.read(file);
    const modeChanged =
      before !== null &&
      content !== null &&
      mode !== undefined &&
      (fs.statSync(file).mode & 0o777) !== mode;
    if (before !== content || modeChanged)
      this.changes.set(file, { before, content, mode });
  }
  apply() {
    // Recheck the entire preflight snapshot before the first write, catching
    // edits that happened during prompts/dependency verification.
    for (const [file, entry] of this.changes) {
      if (read(file) !== entry.before)
        throw new Error(`file changed during preflight: ${file}`);
      const root = file.startsWith(this.opts.target + sep)
        ? this.opts.target
        : this.opts.codexHome;
      safePath(root, relative(root, file));
    }
    const applied = [];
    const createdDirs = [];
    const undo = () => {
      const failures = [];
      for (const old of applied.reverse()) {
        attemptUndo(failures, () => {
          if (old.before === null) fs.rmSync(old.file, { force: true });
          else atomicWrite(old.file, old.before, old.mode);
        });
      }
      attemptUndo(failures, () => removeCreatedDirs(createdDirs));
      return failures;
    };
    try {
      for (const [file, entry] of this.changes) {
        const oldMode =
          entry.before === null ? 0o644 : fs.statSync(file).mode & 0o777;
        if (entry.content === null) fs.unlinkSync(file);
        else atomicWrite(file, entry.content, entry.mode ?? oldMode, createdDirs);
        applied.push({ file, before: entry.before, mode: oldMode });
      }
      if (this.opts.action === "uninstall") {
        for (const [file, entry] of this.changes) {
          if (entry.content !== null) continue;
          const root = file.startsWith(this.opts.target + sep) ? this.opts.target : this.opts.codexHome;
          pruneEmptyParents(root, file);
        }
      }
    } catch (error) {
      throw rollbackFailure(error, undo());
    }
    return undo;
  }
}

// Rollback is best-effort per step: one step that cannot be undone must not
// strand the steps recorded before it. Only mutations that completed are
// recorded, so a failed write is never "restored" over itself.
function attemptUndo(failures, step) {
  try {
    step();
  } catch (error) {
    failures.push(error.message);
  }
}

function rollbackFailure(error, failures) {
  if (failures.length)
    error.message += `; rollback incomplete: ${failures.join("; ")}`;
  return error;
}

function ensureParent(file, createdDirs) {
  const parent = dirname(file);
  const first = fs.mkdirSync(parent, { recursive: true });
  if (!first || !createdDirs) return;
  const added = [];
  for (let dir = parent; dir !== dirname(first); dir = dirname(dir)) added.push(dir);
  createdDirs.push(...added.reverse());
}

function removeCreatedDirs(createdDirs) {
  for (const dir of createdDirs.reverse()) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
    }
  }
}

function atomicWrite(file, content, mode, createdDirs) {
  ensureParent(file, createdDirs);
  const temp = `${file}.squad-${randomUUID()}`;
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

class Scope {
  constructor(plan, root, receiptRel, allowed, skipped = new Set()) {
    this.plan = plan;
    this.root = root;
    this.receiptRel = receiptRel;
    this.allowed = allowed;
    const file = plan.path(root, receiptRel),
      text = plan.read(file);
    this.old = parseJson(text, file);
    if (text !== null && this.old.layout_version !== 2) {
      if (
        receiptRel !== localReceipt ||
        typeof this.old.source !== "string" ||
        typeof this.old.installed_at !== "string" ||
        Object.keys(this.old).some(
          (k) => !["source", "installed_at"].includes(k),
        )
      )
        throw new Error(`unrecognized receipt preserved: ${file}`);
      plan.note(
        `legacy receipt: ${file}; only exact matching artifacts can be adopted`,
      );
      this.old = {};
    }
    if (this.old.layout_version === 2) {
      if (
        this.old.package !== "@rjwalters/squad" ||
        !object(this.old.files) ||
        !object(this.old.fragments)
      )
        throw new Error(`invalid ownership receipt: ${file}`);
      for (const [rel, value] of Object.entries(this.old.files)) {
        if (!allowed.has(rel) || !validDigest(value))
          throw new Error(`invalid artifact in receipt: ${rel}`);
        if (skipped.has(rel)) delete this.old.files[rel];
        else plan.path(root, rel);
      }
    }
    this.next = {
      package: "@rjwalters/squad",
      layout_version: 2,
      source,
      files: {},
      fragments: {},
    };
  }
  file(rel, desired, mode) {
    if (!this.allowed.has(rel))
      throw new Error(`unrecognized artifact: ${rel}`);
    const path = this.plan.path(this.root, rel),
      current = this.plan.read(path),
      prior = this.old.files?.[rel];
    const removing = this.plan.opts.action === "uninstall";
    if (removing) desired = null;
    if (current === null) {
      if (desired !== null) this.plan.change(path, desired, mode);
    } else if (
      (prior && hash(current) === prior) ||
      (!removing && current === desired) ||
      (!removing && !prior && legacy.files[rel]?.includes(hash(current)))
    )
      this.plan.change(path, desired, mode);
    else if (removing && !prior) return;
    else {
      this.plan.conflict(`${path} differs from its installed copy`);
      if (prior) this.next.files[rel] = prior;
      return;
    }
    if (!removing) this.next.files[rel] = hash(desired);
  }
  block(rel, begin, end, body, alternateBodies = []) {
    const path = this.plan.path(this.root, rel),
      original = this.plan.read(path),
      current = original ?? "";
    const instructions = ["CLAUDE.md", "AGENTS.md"].includes(rel);
    const block = markerBlock(current, begin, end, path, instructions);
    const existing = block.text;
    const wrap = text => `${begin}\n${block.normalize(text).trimEnd()}\n${end}`;
    const desired = wrap(body);
    const alternates = alternateBodies.map(wrap);
    const old = this.old.fragments?.[rel] ??
      this.plan.removal?.preserved.instructionBlocks.get(path);
    if (old && (old.kind !== "block" || typeof old.text !== "string"))
      throw new Error(`invalid block receipt: ${rel}`);
    const removing = this.plan.opts.action === "uninstall";
    // Hash adoption is scoped to the two Squad Markdown instruction blocks:
    // the marker blocks in config.toml or other files are never adopted by
    // hash, even when their bytes match a past release's text.
    const legacyBlock =
      !old &&
      instructions &&
      existing !== null &&
      (legacy.blocks.includes(hash(existing)) ||
        alternates.includes(existing));
    if (
      existing !== null &&
      (!old || existing !== block.normalize(old.text)) &&
      existing !== desired &&
      !legacyBlock
    ) {
      this.plan.conflict(`${path} has a modified or legacy unmanaged block`);
      if (old) this.next.fragments[rel] = old;
      return;
    }
    if (removing && !old) return;
    if (removing) {
      if (existing !== null) {
        const content = block.replace(null);
        this.plan.change(path, content || (old.created ? null : ""));
      }
    } else {
      this.plan.change(path, block.replace(desired));
      this.next.fragments[rel] = {
        kind: "block",
        text: desired,
        created: old?.created ?? original === null,
      };
    }
  }
  jsonFields(
    rel,
    fields,
    preserve = [],
    retain = [],
    equivalent = [],
    adopt = [],
  ) {
    const path = this.plan.path(this.root, rel),
      text = this.plan.read(path),
      cfg = parseJson(text, path),
      prior = this.old.fragments?.[rel];
    // A mode switch must leave the launcher's environment and ownership with
    // the consumer when the linked removal kept its server.
    if (this.plan.removal?.preserved.externalServerFiles.has(path)) return cfg;
    if (
      prior &&
      (prior.kind !== "fields" ||
        !object(prior.values) ||
        !Array.isArray(prior.containers))
    )
      throw new Error(`invalid JSON receipt: ${rel}`);
    const next = {
      kind: "fields",
      values: {},
      containers: prior?.containers ?? [],
      created: prior?.created ?? text === null,
    };
    const removing = this.plan.opts.action === "uninstall";
    let changed = false;
    for (const [key, desired] of Object.entries(fields)) {
      if (retain.includes(key) && prior?.values[key]) {
        next.values[key] = prior.values[key];
        this.plan.conflict(`${path}:${key} retained for customized launcher`);
        continue;
      }
      if (preserve.includes(key) && !prior?.values[key]) {
        this.plan.note(
          `preserved external launcher: ${path}:${key} (it names neither the managed launcher nor this checkout's runtime; to migrate, point args at this checkout's dist/index.js or remove the squad entry and reinstall)`,
        );
        continue;
      }
      const parts = key.split("/");
      let node = cfg;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i],
          prefix = parts.slice(0, i + 1).join("/");
        if (!own(node, part)) {
          if (removing) {
            node = null;
            break;
          }
          node[part] = {};
          next.containers.push(prefix);
        }
        if (!object(node[part]))
          throw new Error(`expected config object at ${rel}:${prefix}`);
        node = node[part];
      }
      if (!node) continue;
      const leaf = parts.at(-1),
        existing = node[leaf],
        previous = prior?.values[key];
      if (previous && (!object(previous) || !own(previous, "installed")))
        throw new Error(`invalid config field receipt: ${key}`);
      if (removing) {
        if (!previous) continue;
        if (equal(existing, previous.installed)) {
          delete node[leaf];
          changed = true;
        } else if (existing !== undefined) {
          this.plan.conflict(`${path}:${key} was customized`);
          next.values[key] = previous;
        }
      } else if (desired === undefined) {
        // A field this install no longer records (#347): remove the value we
        // wrote (or a receipt-less release wrote), never one the user set.
        if (
          existing !== undefined &&
          ((previous &&
            (equal(existing, previous.installed) || equivalent.includes(key))) ||
            adopt.includes(key))
        ) {
          delete node[leaf];
          changed = true;
        } else if (existing !== undefined)
          this.plan.note(`preserved external config: ${path}:${key}`);
      } else if (previous) {
        if (!equal(existing, previous.installed)) {
          if (equivalent.includes(key)) {
            // Accept alternate path spelling without adopting user edits.
            next.values[key] = previous;
            continue;
          }
          this.plan.conflict(`${path}:${key} was customized`);
          next.values[key] = previous;
        } else {
          node[leaf] = desired;
          changed ||= !equal(existing, desired);
          next.values[key] = { installed: desired };
        }
      } else if (existing === undefined || (adopt.includes(key) && !removing)) {
        // `adopt` is only passed for an entry a receipt-less release wrote.
        changed ||= !equal(existing, desired);
        node[leaf] = desired;
        next.values[key] = { installed: desired };
      } else {
        this.plan.note(`preserved external config: ${path}:${key}`);
      }
    }
    // Receipts never grant arbitrary JSON pointer deletion privileges.
    if (prior && Object.keys(prior.values).some((k) => !own(fields, k)))
      throw new Error(`unknown config field in receipt: ${rel}`);
    if (removing) {
      for (const key of [...new Set(next.containers)].sort(
        (a, b) => b.length - a.length,
      )) {
        if (!Object.keys(fields).some((k) => k.startsWith(key + "/")))
          throw new Error(`invalid container receipt: ${key}`);
        const parts = key.split("/");
        let node = cfg;
        for (const part of parts.slice(0, -1)) node = node?.[part];
        if (
          node &&
          object(node[parts.at(-1)]) &&
          Object.keys(node[parts.at(-1)]).length === 0
        )
          delete node[parts.at(-1)];
      }
    }
    if (changed)
      this.plan.change(
        path,
        next.created && Object.keys(cfg).length === 0 ? null : json(cfg),
      );
    if (Object.keys(next.values).length) this.next.fragments[rel] = next;
    return cfg;
  }
  finish(version, commit) {
    const removing = this.plan.opts.action === "uninstall";
    const path = this.plan.path(this.root, this.receiptRel);
    if (removing) {
      if (this.old.layout_version === 2)
        this.plan.change(
          path,
          Object.keys(this.next.files).length ||
            Object.keys(this.next.fragments).length
            ? json({
                ...this.old,
                files: this.next.files,
                fragments: this.next.fragments,
              })
            : null,
        );
    } else {
      this.next.version = version;
      this.next.commit = commit;
      this.plan.change(path, json(this.next), 0o600);
    }
  }
}
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const normalizeLineEndings = text => text.replaceAll("\r\n", "\n");

// Compare canonical block text, but splice at offsets in the original file.
function markerBlock(current, begin, end, path, useFileEol = true) {
  const starts = [...current.matchAll(new RegExp(escapeRe(begin), "g"))];
  const ends = [...current.matchAll(new RegExp(escapeRe(end), "g"))];
  if (
    starts.length !== ends.length ||
    starts.length > 1 ||
    (starts.length && starts[0].index > ends[0].index)
  )
    throw new Error(`malformed or duplicate markers: ${path}`);

  const start = starts[0]?.index ?? current.length;
  const stop = ends.length ? ends[0].index + end.length : start;
  const raw = current.slice(start, stop);
  const normalize = useFileEol ? normalizeLineEndings : value => value;
  const text = starts.length ? normalize(raw) : null;
  return {
    text,
    normalize,
    replace(desired) {
      if (desired === text) return current;
      const before = current.slice(0, start);
      const after = current.slice(stop);
      if (desired === null) return before + after.replace(useFileEol ? /^\r?\n/ : /^\n/, "");
      const newline = useFileEol
        ? (raw.match(/\r?\n/) ?? current.match(/\r?\n/))?.[0] ?? "\n"
        : "\n";
      const rendered = desired.replaceAll("\n", newline);
      if (text !== null) return before + rendered + after;
      return current + (current && !current.endsWith("\n") ? newline : "") + rendered + newline;
    },
  };
}

async function main() {
  const opts = options();
  if (opts.host) return hostInstall(opts);
  if (opts.linked) return linkedInstall(opts);
  const existingLinked = readLinkedMetadata(opts.target);
  if (existingLinked) {
    if (opts.action === "uninstall")
      return linkedUninstall(opts, existingLinked);
    if (opts.check) return linkedCheck(opts, existingLinked);
    return switchLinkedToCopy(opts, existingLinked);
  }
  return copyLifecycle(opts);
}

function readCopySource(opencodeOn) {
  const version = fs.readFileSync(join(source, "VERSION"), "utf8").trim();
  if (!version) throw new Error("VERSION is empty");
  // A release dir has no .git; release-install.sh records the commit in COMMIT.
  let commit = "";
  try {
    commit = fs.readFileSync(join(source, "COMMIT"), "utf8").trim();
  } catch {}
  if (!commit) {
    const commitResult = spawnSync(
      "git",
      ["-C", source, "rev-parse", "--short", "HEAD"],
      { encoding: "utf8" },
    );
    commit = commitResult.status === 0 ? commitResult.stdout.trim() : "unknown";
  }
  const artifacts = new Map();
  for (const runtime of [".claude", ".agents"]) {
    artifacts.set(
      `${runtime}/skills/squad/SKILL.md`,
      fs.readFileSync(join(source, "skills/squad/SKILL.md"), "utf8"),
    );
    for (const name of fs
      .readdirSync(join(source, "skills/squad/references"))
      .filter((name) => name.endsWith(".md")))
      artifacts.set(
        `${runtime}/skills/squad/references/${name}`,
        fs.readFileSync(join(source, "skills/squad/references", name), "utf8"),
      );
  }
  for (const name of workflows)
    artifacts.set(
      `.claude/commands/squad/${name}.md`,
      fs.readFileSync(join(source, `commands/squad/${name}.md`), "utf8"),
    );
  if (opencodeOn)
    for (const name of workflows)
      artifacts.set(
        `.opencode/commands/squad-${name}.md`,
        fs.readFileSync(join(source, `opencode/commands/squad-${name}.md`), "utf8"),
      );
  // The project MCP launcher .mcp.json names instead of the runtime itself, so
  // that a linked git worktree can spawn the server at all: a worktree checkout
  // has this repository-relative file, but not the sibling squad checkout a
  // runtime-relative path would need (#95). It is byte-identical in every
  // consumer on every machine — the machine-local runtime path travels in
  // .mcp.json's SQUAD_RUNTIME — so it is an ordinary tracked artifact.
  artifacts.set(
    copyLauncherRel,
    fs.readFileSync(join(source, "hooks/squad-mcp.mjs"), "utf8"),
  );
  return { version, commit, artifacts };
}

function copyMetadata({ version, commit, artifacts }) {
  return json({
    package: "@rjwalters/squad",
    version,
    commit,
    layout_version: 2,
    artifacts: Object.fromEntries(
      [...artifacts].map(([rel, body]) => [rel, hash(body)]),
    ),
  });
}

async function copyLifecycle(opts, { linkedMeta, removal, applyRemoval } = {}) {
  if (opts.reentry && !process.env.SQUAD_CLAUDE_PERSONA)
    throw new Error("--reentry requires SQUAD_CLAUDE_PERSONA=<unique-name>");
  // Same reason as --reentry: a separate hook process cannot discover an
  // automatically generated session identity, so @mention delivery needs a pin.
  if (opts.inbox && !process.env.SQUAD_CLAUDE_PERSONA)
    throw new Error("--inbox requires SQUAD_CLAUDE_PERSONA=<unique-name>");
  if (!opts.check && !opts.dry) {
    if (opts.action === "install" && opts.codex)
      opts.codex = await confirm(
        opts,
        "Register/update global Codex prompts and managed MCP configuration?",
      );
    if (opts.action === "install" && opts.link)
      opts.link = await confirm(
        opts,
        "Link squad CLI with npm link (machine-wide)?",
      );
    if (opts.action === "uninstall" && opts.global)
      opts.global = await confirm(
        opts,
        "Remove unchanged Squad global Codex wiring for ALL repositories?",
      );
  }
  const plan = new Plan(opts, removal);
  // opencode commands. `--no-opencode` only stops adding/updating them: files
  // an earlier install already owns stay owned (like --no-reentry); uninstall
  // always removes them.
  const opencodeRels = workflows.map((n) => `.opencode/commands/squad-${n}.md`);
  const opencodeOn = opts.opencode || opts.action === "uninstall";
  const antigravityOn = opts.antigravity || opts.action === "uninstall";
  const { version, commit, artifacts } = readCopySource(opencodeOn);
  if (
    opts.action === "install" &&
    !process.env.SQUAD_DEV &&
    fs.existsSync(join(source, ".git"))
  )
    plan.note(
      "note: installing from a development clone; agents' squad MCP will break when it is cleaned or switched. Use scripts/release-install.sh and install from its 'current' path (SQUAD_DEV=1 silences this)",
    );
  const hooks = hookSpecs.map(spec => ({
    ...spec,
    rel: `.claude/hooks/${spec.script}`,
    selectedEvents: spec.events.filter(event =>
      opts[spec.label] || removal?.preserved.hookEvents.has(event)
    ),
  }));
  const allowed = new Set([...artifacts.keys(), ...opencodeRels, ...metaPaths, ...hooks.map(hook => hook.rel)]);
  // A real .agents directory may link its skills to another project's defaults.
  // Keep the full allowlist for validating receipts, but never inspect the target.
  const agentsDir = join(opts.target, ".agents");
  const skipped = new Set();
  if (
    fs.lstatSync(agentsDir, { throwIfNoEntry: false })?.isDirectory() &&
    fs
      .lstatSync(join(agentsDir, "skills"), { throwIfNoEntry: false })
      ?.isSymbolicLink()
  ) {
    for (const rel of allowed) {
      if (rel.startsWith(".agents/skills/squad/")) {
        skipped.add(rel);
        artifacts.delete(rel);
      }
    }
    for (const rel of opencodeRels)
      if (artifacts.has(rel))
        artifacts.set(
          rel,
          artifacts
            .get(rel)
            .replaceAll(".agents/skills/squad/", ".claude/skills/squad/"),
        );
    plan.note("skipped: .agents/skills/squad (.agents/skills is a symlink)");
  }
  const selectedMetaPaths = metaPaths.filter((rel) => !skipped.has(rel));
  const scope = new Scope(plan, opts.target, localReceipt, allowed, skipped);
  // A cloned consumer has tracked artifact hashes but no machine-local config
  // receipt. Recover only file ownership; never infer config ownership.
  if (!scope.old.layout_version && opts.action === "install") {
    const tracked = plan.read(plan.path(opts.target, metaPaths[0]));
    if (tracked) {
      const metadata = parseJson(tracked, metaPaths[0]);
      if (
        metadata.layout_version === 2 &&
        metadata.package === "@rjwalters/squad" &&
        object(metadata.artifacts)
      ) {
        scope.old.files = {};
        for (const [rel, digest] of Object.entries(metadata.artifacts)) {
          if (!allowed.has(rel) || !validDigest(digest))
            throw new Error(`invalid tracked ownership artifact: ${rel}`);
          if (!skipped.has(rel)) scope.old.files[rel] = digest;
        }
        for (const rel of selectedMetaPaths) {
          const copy = plan.read(plan.path(opts.target, rel));
          if (copy === tracked) scope.old.files[rel] = hash(copy);
        }
        plan.note(
          "recovered tracked artifact ownership; configuration remains externally managed",
        );
      }
    }
  }
  for (const [rel, body] of artifacts) scope.file(rel, body);
  if (!opencodeOn)
    for (const rel of opencodeRels)
      if (scope.old.files?.[rel]) scope.next.files[rel] = scope.old.files[rel];
  const runtimePath = join(source, "dist/index.js");
  const siblingSource = dirname(source) === dirname(opts.target);
  // A release install (`${SQUAD_HOME:-~/.local/share/squad}/current`) records no
  // runtime path: the launcher defaults to that location for each user, so the
  // tracked config carries no machine-specific path (#347).
  const releaseCurrent = join(
    process.env.SQUAD_HOME || join(homedir(), ".local/share/squad"),
    "current",
  );
  const releaseInstall =
    !siblingSource &&
    (source === releaseCurrent || sameRealPath(source, releaseCurrent));
  const portableRuntime = releaseInstall
    ? undefined
    : siblingSource
      ? relative(opts.target, runtimePath)
      : runtimePath;
  if (!siblingSource && !releaseInstall && opts.action === "install")
    plan.note(
      "warning: Squad source is not a sibling of the target; the project MCP launcher records an absolute path and must be refreshed after moving checkouts",
    );
  // args names the launcher, never the runtime: a repository-relative path is
  // the only kind every linked worktree of the target also has. The launcher
  // resolves SQUAD_RUNTIME (and a relative SQUAD_DIR) against the primary clone.
  const launcherPath = join(opts.target, copyLauncherRel);
  const fields = {
    "mcpServers/squad/command": "node",
    "mcpServers/squad/args": [copyLauncherRel],
    "mcpServers/squad/env/SQUAD_DIR": ".squad",
    "mcpServers/squad/env/SQUAD_RUNTIME": portableRuntime,
  };
  // Retain recorded pins on ordinary refresh. Explicit new pins only populate
  // missing values; changing an existing user pin remains a direct config edit.
  const oldPin =
    scope.old.fragments?.[".mcp.json"]?.values?.[
      "mcpServers/squad/env/SQUAD_PERSONA"
    ]?.installed;
  if (process.env.SQUAD_CLAUDE_PERSONA || oldPin)
    fields["mcpServers/squad/env/SQUAD_PERSONA"] =
      process.env.SQUAD_CLAUDE_PERSONA || oldPin;
  const mcpPath = plan.path(opts.target, ".mcp.json");
  const beforeMcp = parseJson(plan.read(mcpPath), ".mcp.json");
  const previousLauncher = scope.old.fragments?.[".mcp.json"]?.values;
  // A receipt-less entry in the exact form a pre-receipt release wrote
  // (`node <this runtime>`) is ours to migrate; any other is the user's.
  const legacyServer = beforeMcp.mcpServers?.squad;
  const legacyLauncher =
    !previousLauncher &&
    opts.action === "install" &&
    legacyServer?.command === "node" &&
    Array.isArray(legacyServer.args) &&
    legacyServer.args.length === 1 &&
    typeof legacyServer.args[0] === "string" &&
    resolve(opts.target, legacyServer.args[0]) === runtimePath;
  if (
    legacyLauncher &&
    !process.env.SQUAD_CLAUDE_PERSONA &&
    typeof legacyServer.env?.SQUAD_PERSONA === "string"
  )
    fields["mcpServers/squad/env/SQUAD_PERSONA"] =
      legacyServer.env.SQUAD_PERSONA;
  const externalLauncher = removal?.preserved.externalServerFiles.has(mcpPath) || (
    !legacyLauncher &&
    (beforeMcp.mcpServers?.squad?.command !== undefined ||
      beforeMcp.mcpServers?.squad?.args !== undefined) &&
    !previousLauncher?.["mcpServers/squad/command"] &&
    !previousLauncher?.["mcpServers/squad/args"]
  );
  const launcherKeys = ["mcpServers/squad/command", "mcpServers/squad/args"];
  // SQUAD_RUNTIME only means anything to the managed launcher, so it follows
  // command/args: never injected into an unmanaged one, retained with them.
  const launcherFields = [...launcherKeys, "mcpServers/squad/env/SQUAD_RUNTIME"];
  const changedLauncher =
    opts.action === "uninstall" &&
    launcherKeys.some(
      (key) =>
        previousLauncher?.[key] &&
        !equal(
          beforeMcp.mcpServers?.squad?.[key.split("/").at(-1)],
          previousLauncher[key].installed,
        ),
    );
  const existingServer = beforeMcp.mcpServers?.squad;
  const equivalentPaths = [];
  if (
    existingServer?.command === "node" &&
    Array.isArray(existingServer.args) &&
    existingServer.args.length === 1 &&
    typeof existingServer.args[0] === "string" &&
    // The managed launcher, or a pre-launcher install naming the runtime
    // directly: both reach this source, so neither is a customization to fight.
    [launcherPath, runtimePath].includes(
      resolve(opts.target, existingServer.args[0]),
    )
  )
    equivalentPaths.push("mcpServers/squad/args");
  if (
    typeof existingServer?.env?.SQUAD_RUNTIME === "string" &&
    resolve(opts.target, existingServer.env.SQUAD_RUNTIME) === runtimePath
  )
    equivalentPaths.push("mcpServers/squad/env/SQUAD_RUNTIME");
  if (
    typeof existingServer?.env?.SQUAD_DIR === "string" &&
    resolve(opts.target, existingServer.env.SQUAD_DIR) === join(opts.target, ".squad")
  )
    equivalentPaths.push("mcpServers/squad/env/SQUAD_DIR");
  const cfg = scope.jsonFields(
    ".mcp.json",
    fields,
    externalLauncher ? launcherFields : [],
    changedLauncher ? launcherFields : [],
    equivalentPaths,
    legacyLauncher ? Object.keys(fields) : [],
  );
  if (opts.check && externalLauncher)
    plan.attention.push(
      "unmanaged Claude launcher: .mcp.json; verify its command/args separately",
    );
  if (
    opts.check &&
    cfg.mcpServers?.squad?.command === "node" &&
    typeof cfg.mcpServers.squad.args?.[0] === "string"
  ) {
    const configured = cfg.mcpServers.squad;
    const launched = resolve(opts.target, configured.args[0]);
    if (!fs.existsSync(launched))
      plan.attention.push(`broken Claude launcher path: ${configured.args[0]}`);
    // The managed launcher takes the runtime from SQUAD_RUNTIME; a pre-launcher
    // or custom configuration names the runtime directly in args.
    const spec =
      launched === launcherPath
        ? configured.env?.SQUAD_RUNTIME ||
          (releaseInstall ? runtimePath : undefined)
        : configured.args[0];
    if (typeof spec !== "string" || !spec)
      plan.attention.push(
        "missing Claude runtime path: the managed launcher needs SQUAD_RUNTIME in .mcp.json",
      );
    else {
      if (!fs.existsSync(resolve(opts.target, spec)))
        plan.attention.push(`broken Claude runtime path: ${spec}`);
      if (resolve(opts.target, spec) !== runtimePath)
        plan.attention.push(`stale/different Claude runtime source: ${spec}`);
    }
  }
  opencodeConfig(scope, plan, opts, opencodeOn, copyLauncherRel, portableRuntime);
  antigravityConfig(
    scope,
    plan,
    opts,
    antigravityOn,
    copyLauncherRel,
    portableRuntime,
    runtimePath,
    removal,
  );
  for (const { label, selectedEvents } of hooks)
    if (
      selectedEvents.length &&
      cfg.mcpServers?.squad?.env?.SQUAD_PERSONA !==
        process.env.SQUAD_CLAUDE_PERSONA
    )
      throw new Error(
        `--${label} persona conflicts with preserved MCP configuration`,
      );
  const canonicalBlock = fs.readFileSync(
    join(source, "skills/squad/instructions.md"),
    "utf8",
  );
  const fallbackBlock = canonicalBlock.replaceAll(
    ".agents/skills/squad/",
    ".claude/skills/squad/",
  );
  const block = skipped.size ? fallbackBlock : canonicalBlock;
  const alternateBlocks = [skipped.size ? canonicalBlock : fallbackBlock];
  for (const name of ["CLAUDE.md", "AGENTS.md"])
    scope.block(
      name,
      "<!-- BEGIN SQUAD -->",
      "<!-- END SQUAD -->",
      block,
      alternateBlocks,
    );
  // Each opt-in hook script: requested explicitly, or already installed (an
  // ordinary refresh never silently drops a hook the operator opted into).
  // `events` is every settings.json hooks array the script is wired into; the
  // script file survives uninstall while any of them still references it.
  // Both are copied verbatim: each resolves its payload and its persona at run
  // time, from SQUAD_PERSONA / SQUAD_RUNTIME and the consumer's .mcp.json
  // (#357), so nothing in a shipped hook is rendered for one consumer.
  const needsScript = hook => hook.selectedEvents.length > 0 || Boolean(scope.old.files?.[hook.rel]);
  // Custom MCP launchers own their environment. Keep the source for their
  // copied hooks in the consumer's private receipt, with the same relocation
  // rules as a managed launcher. Release installs use the per-user default.
  if (externalLauncher && portableRuntime && hooks.some(needsScript))
    scope.next.hookRuntime = portableRuntime;

  // One pass over .claude/settings.json for every event of every hook: the
  // plan holds a single change per file, so each array cannot be edited from
  // its own independently-read copy.
  const retained = hookSettings(
    scope,
    hooks.flatMap((hook) =>
      hook.events.map((event) => ({
        event,
        command: `\${CLAUDE_PROJECT_DIR}/${hook.rel}`,
        linkedCommand: linkedMeta && linkedHookCommand(
          linkedMeta.link_root, linkedMeta.channel, hook.script,
        ),
        // Receipt key: the legacy reentry receipt is keyed by the bare file so
        // existing installations keep their ownership record.
        fragment:
          hook.label === "reentry"
            ? ".claude/settings.json"
            : `.claude/settings.json#${event}`,
        // On uninstall, inspect all bindings that could still use the file.
        // On install, owning the shared script does not opt into another event.
        requested: opts.action === "uninstall"
          ? needsScript(hook)
          : hook.selectedEvents.includes(event),
      })),
    ),
  );
  for (const hook of hooks) {
    if (!needsScript(hook)) continue;
    const stillWired = hook.events.some((event) =>
      retained.get(
        hook.label === "reentry"
          ? ".claude/settings.json"
          : `.claude/settings.json#${event}`,
      ),
    );
    if (stillWired && opts.action === "uninstall") {
      if (scope.old.files?.[hook.rel])
        scope.next.files[hook.rel] = scope.old.files[hook.rel];
      plan.conflict(
        `${hook.rel} retained because a surviving hook still uses it`,
      );
      continue;
    }
    // The hook reads this pin from .mcp.json at run time, so an install that
    // wires it must leave one there.
    const persona =
      process.env.SQUAD_CLAUDE_PERSONA ||
      cfg.mcpServers?.squad?.env?.SQUAD_PERSONA;
    if (opts.action === "install" && !persona)
      throw new Error(
        `managed ${hook.label} hook requires its explicit MCP persona`,
      );
    scope.file(hook.rel, fs.readFileSync(join(source, "hooks", hook.script), "utf8"), 0o755);
  }
  gitignore(scope);
  const metadata = copyMetadata({ version, commit, artifacts });
  for (const rel of selectedMetaPaths) {
    // v1 metadata is recognized, but does not confer ownership on payloads.
    const file = plan.path(opts.target, rel),
      existing = plan.read(file);
    if (!scope.old.files?.[rel] && existing && opts.action === "install") {
      const old = parseJson(existing, file);
      if (
        old.layout_version === 1 &&
        typeof old.version === "string" &&
        typeof old.commit === "string" &&
        Object.keys(old).every((k) =>
          ["version", "commit", "layout_version"].includes(k),
        )
      )
        scope.old.files = { ...scope.old.files, [rel]: hash(existing) };
    }
    scope.file(rel, metadata);
  }
  scope.finish(version, commit);
  if (removal) checkLinkedRemovalReferences(opts.target, removal, plan.changes);
  if ((opts.action === "install" && opts.codex) || opts.global)
    await globalScope(plan, opts, version, commit);
  const stale = plan.changes.size > 0;
  if (opts.action === "install") {
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./dist/mcp.js')"],
      { cwd: source, encoding: "utf8" },
    );
    if (result.status !== 0 || !fs.existsSync(join(source, "dist/index.js")))
      plan.attention.push(
        "runtime unavailable: run CI=true pnpm install --frozen-lockfile && pnpm build in the Squad source checkout",
      );
  }
  for (const message of plan.messages) console.log(message);
  for (const [file, entry] of plan.changes)
    console.log(
      `${entry.content === null ? "remove" : entry.before === null ? "install" : "update"}: ${file}`,
    );
  for (const message of plan.attention) console.error(message);
  if (opts.check) {
    if (stale || plan.conflicts.length || plan.attention.length) {
      console.log(
        `attention required; update with: bash ${shellQuote(join(source, "install.sh"))} --no-link ${shellQuote(opts.target)}`,
      );
      process.exitCode = 1;
    } else if (skipped.size) {
      console.log(
        "check incomplete: all evaluated artifacts match this source",
      );
      process.exitCode = 1;
    } else {
      console.log(
        "current: local and selected global Squad artifacts match this source",
      );
    }
    return;
  }
  if (opts.dry) {
    if (removal && !plan.conflicts.length && !plan.attention.length)
      console.log("dry-run: would switch consumer from linked mode to copy mode");
    console.log("dry-run: no files changed");
    process.exitCode = plan.conflicts.length || plan.attention.length ? 1 : 0;
    return;
  }
  if (plan.conflicts.length && opts.action === "install")
    throw new Error(
      "installation aborted before writing; back up and resolve the listed conflicts, then rerun",
    );
  if (plan.attention.length)
    throw new Error(
      "installation aborted before writing; repair the source runtime first",
    );
  applyRemoval?.();
  const undoCopy = plan.apply();
  if (linkedMeta) {
    try {
      await wakerUnit(opts, true);
    } catch (error) {
      throw rollbackFailure(error, undoCopy());
    }
  }
  if (opts.action === "install" && opts.link) {
    const link = spawnSync("npm", ["link", "--silent"], {
      cwd: source,
      stdio: "inherit",
    });
    if (link.status !== 0)
      console.log(
        `npm link unavailable; use node ${shellQuote(join(source, "dist/index.js"))} <command>`,
      );
  }
  if (opts.action === "install") healDormantRooms();
  if (!linkedMeta) await wakerUnit(opts);
  console.log(
    opts.action === "install"
      ? "installed runtime workflows; start Claude, Codex or opencode inside the target repository"
      : "removed unchanged managed artifacts; room data and machine-wide CLI links remain",
  );
  process.exitCode = plan.conflicts.length ? 1 : 0;
}

/**
 * Linked install mode, host side (#357, INSTALLER-CONTRACT L1, L2): hand the
 * parsed host options to scripts/host-install.sh, which shares the release
 * build with the per-user install and never touches a consumer. `-y` is not
 * forwarded: nothing outside a consumer is ever consented to by it (C3).
 */
function hostInstall(opts) {
  const host = opts.host;
  const args = [];
  for (const key of ["root", "channel", "activate"])
    if (host[key] !== undefined) args.push(`--${key}`, host[key]);
  for (const key of ["list", "prune"]) if (host[key]) args.push(`--${key}`);
  if (opts.dry) args.push("--dry-run");
  const result = spawnSync(
    "bash",
    [join(source, "scripts/host-install.sh"), ...args, ...host.versions],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

function compareSemver(a, b) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      String(value).trim(),
    );
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ? match[4].split(".") : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const an = /^\d+$/.test(ai);
    const bn = /^\d+$/.test(bi);
    if (an && bn) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Committed directory symlinks for linked layout_version 1 (L3; #360).
 * 5 directory symlinks by default; 4 when --no-opencode omits opencode.
 */
function linkedLayoutEntries(channelRoot, includeOpencode = true) {
  const entries = [
    { rel: ".claude/skills/squad", subdir: "skills/squad" },
    { rel: ".agents/skills/squad", subdir: "skills/squad" },
    { rel: ".claude/commands/squad", subdir: "commands/squad" },
    { rel: ".claude/hooks/squad", subdir: "hooks" },
  ];
  if (includeOpencode) {
    entries.push({
      rel: ".opencode/commands/squad",
      subdir: "opencode/commands",
    });
  }
  return entries.map((entry) => ({
    ...entry,
    target: join(channelRoot, entry.subdir),
  }));
}

// The four-link layout grants no ownership under .opencode. An optional
// link belongs to this install only if its parents are local directories.
function ownsOpenCodeLink(root, channelRoot) {
  const commands = join(root, ".opencode/commands");
  if (!fs.lstatSync(dirname(commands), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(commands, { throwIfNoEntry: false })?.isDirectory()) return false;
  const link = join(commands, "squad");
  return fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() &&
    fs.readlinkSync(link) === join(channelRoot, "opencode/commands");
}

// Embedded in both MCP configs so the floor is enforced even on hosts whose
// launcher predates it. Paths stay in argv. Keep harness variable expansion
// out of the embedded JavaScript, and pin one tree across a channel activation.
async function startLinkedMcp(channelRoot, linkRoot, channel) {
  const fs = require("node:fs");
  const { dirname, join, resolve } = require("node:path");
  const { pathToFileURL } = require("node:url");
  const recovery = hostRecoveryCommand(linkRoot, channel);
  let launcher;
  let version;
  try {
    const tree = fs.realpathSync(channelRoot);
    launcher = join(tree, "hooks/squad-mcp.mjs");
    fs.accessSync(launcher, fs.constants.R_OK);
    version = fs.readFileSync(join(tree, "VERSION"), "utf8").trim();
  } catch {
    throw new Error("linked channel missing at " + channelRoot + "; restore it with: " + recovery);
  }
  let dir = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  while (!fs.existsSync(join(dir, ".mcp.json")) && !fs.existsSync(join(dir, ".git"))) {
    if (dirname(dir) === dir) throw new Error("cannot locate linked consumer metadata");
    dir = dirname(dir);
  }
  const meta = JSON.parse(fs.readFileSync(join(dir, ".claude/squad-install-metadata.json"), "utf8"));
  const cmp = compareSemver(version, meta.min_version);
  if (meta.mode !== "linked" || meta.link_root !== linkRoot || meta.channel !== channel || cmp === null)
    throw new Error("cannot verify linked channel " + channelRoot + " against consumer metadata in " + dir);
  if (cmp < 0)
    throw new Error("channel version " + version + " at " + channelRoot + " is older than min_version " + meta.min_version + "; update it with: " + recovery);
  process.argv = [process.execPath, launcher];
  await import(pathToFileURL(launcher).href);
}

function hostRecoveryCommand(linkRoot, channel) {
  return "install.sh --host --root " + shellQuote(linkRoot) + " --channel " + channel;
}

function linkedMcpArgs(linkRoot, channel) {
  return [
    "-e",
    [
      "const shellQuote = " + shellQuote.toString() + ";",
      hostRecoveryCommand.toString(),
      compareSemver.toString(),
      startLinkedMcp.toString(),
      'startLinkedMcp(...process.argv.slice(2)).catch(error => { console.error("squad:", error.message); process.exitCode = 1; });',
    ].join("\n"),
    "squad-mcp",
    join(linkRoot, "squad", channel),
    linkRoot,
    channel,
  ];
}

/**
 * Version-independent opt-in hook wiring for linked mode (L6; #360).
 * Squad has no safety guards: a missing channel exits 0 without blocking.
 */
function linkedHookCommand(linkRoot, channel, scriptName) {
  const scriptPath = join(linkRoot, "squad", channel, "hooks", scriptName);
  return `h=${shellQuote(scriptPath)}; [ -f "$h" ] && exec bash "$h"; exit 0`;
}

// Recognize the complete launcher we wrote, including the pre-floor shell
// launcher, and only for the channel the consumer metadata identifies.
function ownsLinkedLauncher(command, meta) {
  if (!meta || !Array.isArray(command)) return false;
  const args = linkedMcpArgs(meta.link_root, meta.channel);
  if (equal(command, ["node", ...args])) return true;
  // Exact digest of the previous Node bootstrap, which left the recovery
  // path unquoted. Its executable, flags and channel arguments must match too.
  const [exe, flag, script, ...channelArgs] = command;
  if (exe === "node" && flag === "-e" && typeof script === "string" &&
      hash(script) === "4c7ad492e44a06ecde664cdddc0265b7b8607ae7f92df92c171d0aa73460dc02" &&
      equal(channelArgs, args.slice(2))) return true;
  const oldScript = 'f="$1/hooks/squad-mcp.mjs"; [ -f "$f" ] && exec node "$f"; printf \'squad: linked channel missing at %s (link root %s); restore it with: install.sh --host --root %s --channel %s\\n\' "$1" "$2" "$2" "$3" >&2; exit 1';
  return equal(command, ["sh", "-c", oldScript, ...args.slice(2)]);
}

// A hook group can contain user commands, matchers and per-command options.
// Change only the command string we installed, wherever it sits in the group.
function replaceHookCommands(groups, fromCommands, toCommand) {
  const matched = [];
  for (const group of groups) {
    if (!Array.isArray(group?.hooks)) continue;
    const hooks = group.hooks.filter(hook =>
      hook?.type === "command" && fromCommands.includes(hook.command),
    );
    if (!hooks.length) continue;
    for (const hook of hooks) hook.command = toCommand;
    matched.push(group);
  }
  return matched;
}

// Match hooks/squad-mcp.mjs when checking a copy install without a receipt.
// A worktree's relative runtime was recorded against the primary checkout.
function resolveCopyRuntime(target, runtime) {
  const local = resolve(target, runtime);
  if (isAbsolute(runtime) || !fs.statSync(join(target, ".git"), { throwIfNoEntry: false })?.isFile())
    return local;

  const git = spawnSync("git", ["-C", target, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  });
  const common = git.stdout?.trim();
  if (git.status !== 0 || !common || basename(common) !== ".git") return local;

  const primary = resolve(dirname(common), runtime);
  return fs.existsSync(primary) ? primary : local;
}

function linkedServerEnv(existing = {}, persona, target, runtimeReceipt) {
  if (!object(existing)) throw new Error("expected MCP server environment to be an object");
  const env = { ...existing };
  if (own(env, "SQUAD_RUNTIME")) {
    const runtime = env.SQUAD_RUNTIME;
    if (!equal(runtime, runtimeReceipt?.installed) &&
        !(typeof runtime === "string" && resolveCopyRuntime(target, runtime) === join(source, "dist/index.js"))) {
      throw new Error(
        "custom SQUAD_RUNTIME conflicts with the linked channel. If a development checkout generated this path, " +
        "rerun install.sh from the original Squad checkout with the same --link channel, --root and consumer path. " +
        "Otherwise resolve the custom runtime before linking.",
      );
    }
    delete env.SQUAD_RUNTIME;
  }
  env.SQUAD_DIR ??= ".squad";
  if (persona) env.SQUAD_PERSONA = persona;
  return env;
}

function isCopyMcpServer(server, target) {
  return (
    object(server) &&
    server.command === "node" &&
    Array.isArray(server.args) &&
    server.args.length === 1 &&
    typeof server.args[0] === "string" &&
    (server.args[0] === copyLauncherRel ||
      resolve(target, server.args[0]) === join(source, "dist/index.js"))
  );
}

function isCopyOpencodeServer(server) {
  return (
    object(server) &&
    server.type === "local" &&
    Array.isArray(server.command) &&
    server.command[0] === "node" &&
    server.command.length === 2 &&
    typeof server.command[1] === "string" &&
    server.command[1] === copyLauncherRel
  );
}

function isCopyAntigravityServer(server) {
  return (
    object(server) &&
    server.command === "node" &&
    Array.isArray(server.args) &&
    server.args.length === 1 &&
    server.args[0] === copyLauncherRel
  );
}

// OpenCode accepts comments and trailing commas. Read both config files during
// preflight even though only strict JSON in opencode.json can be migrated.
function parseOpencodeConfig(text, file) {
  const keepString = token => token.startsWith('"') ? token : " ";
  const uncommented = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, keepString);
  const strict = uncommented.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, keepString);
  try {
    return parseJson(strict, file);
  } catch {
    throw new Error(`cannot verify ${file} before removing launcher dependencies. Repair the config and retry.`);
  }
}

function readConfigFile(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`cannot verify config: ${file} is not a regular file`);
  return read(file);
}

function ownsLinkedOpenCodeServer(server, meta) {
  return server?.type === "local" && ownsLinkedLauncher(server.command, meta);
}

function hasLinkedOpenCode(target, meta) {
  if (!meta || meta.opencode === false) return false;
  if (ownsOpenCodeLink(target, join(meta.link_root, "squad", meta.channel))) return true;
  return ["opencode.json", "opencode.jsonc"].some(name => {
    const text = readConfigFile(join(target, name));
    return text?.trim() && ownsLinkedOpenCodeServer(parseOpencodeConfig(text, name).mcp?.squad, meta);
  });
}

function ownsLinkedAntigravityServer(server, meta) {
  return (
    Boolean(meta) &&
    meta.antigravity !== false &&
    object(server) &&
    server.command === "node" &&
    equal(server.args, [linkedLauncherRel])
  );
}

function hasLinkedAntigravity(target, meta) {
  if (!meta || meta.antigravity === false) return false;
  if (!fs.lstatSync(join(target, ".agents"), { throwIfNoEntry: false })?.isDirectory())
    return false;
  const text = readConfigFile(join(target, antigravityConfigRel));
  if (!text?.trim()) return false;
  try {
    return ownsLinkedAntigravityServer(
      parseJson(text, antigravityConfigRel).mcpServers?.squad,
      meta,
    );
  } catch {
    return false;
  }
}

function desiredAntigravityTools(existingTools) {
  const tools = object(existingTools) ? structuredClone(existingTools) : {};
  for (const name of ANTIGRAVITY_EAGER_TOOLS) {
    const entry = object(tools[name]) ? { ...tools[name] } : {};
    entry.eager ??= true;
    tools[name] = entry;
  }
  return tools;
}

const quoteGlob = text => text.replace(/[[*?{(]/g, "[$&]");

// Preserve which wildcard characters were unquoted. Shell quotes around
// just the directory prefix still allow the rest of a word to be a pattern.
function hookWord(raw, cwd, target) {
  let value = "";
  let pattern = "";
  let hasGlob = false;
  const expand = text => text.replace(/\$\{(CLAUDE_PROJECT_DIR|PWD)\}|\$(CLAUDE_PROJECT_DIR|PWD)\b/g,
    (_, braced, bare) => (braced ?? bare) === "PWD" ? cwd : target);
  const fragments = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\([\s\S])|([^'"\\]+)/g;
  for (const [, single, double, escaped, plain] of raw.matchAll(fragments)) {
    const part = single ?? escaped ?? expand(double?.replace(/\\(["\\$\x60])/g, "$1") ?? plain);
    value += part;
    pattern += plain === undefined ? quoteGlob(part) : part;
    if (plain !== undefined && /[*?\[]/.test(plain)) hasGlob = true;
  }
  return { value, pattern: hasGlob ? resolve(quoteGlob(cwd), pattern) : null };
}

// Read path operands without running consumer code. A literal cd takes
// effect in the next command and is local to its subshell.
function hookPaths(command, target, matchPaths) {
  const paths = [];
  const subshells = [];
  let cwd = target;
  let nextCwd = cwd;
  let firstWord = true;
  let expectCdOperand = false;
  const tokens = command.match(/#[^\n]*|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[\s\S]|[^\s'"\\;&|()<>\x60])+|&&|\|\||[;&|()<>\n\x60]/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith("#")) continue;
    if (/^[;&|()\n\x60]+$/.test(token)) {
      if (token === "(") subshells.push(cwd);
      if (token === ")") cwd = subshells.pop() ?? target;
      else if (token !== "|" && token !== "&") cwd = nextCwd;
      nextCwd = cwd;
      firstWord = true;
      expectCdOperand = false;
      continue;
    }
    if (token === "<" || token === ">") continue;

    // Inspect assignment/option values as well as standalone operands.
    const word = token.replace(/^(?:\w+|--[\w-]+)=/, "");
    const { value, pattern } = hookWord(word, cwd, target);
    const candidates = pattern ? matchPaths(pattern) : [resolve(cwd, value)];
    // After cd, utility names, flags and other ordinary arguments are also
    // relative words. Only an existing operand can lose a working dependency.
    for (const path of candidates)
      if (cwd === target || fs.existsSync(path)) paths.push(path);
    if (expectCdOperand && !["--", "-P", "-L"].includes(value)) {
      if (candidates.length === 1 && fs.statSync(candidates[0], { throwIfNoEntry: false })?.isDirectory())
        nextCwd = candidates[0];
      expectCdOperand = false;
    }
    if (firstWord && word === token && !["{", "!", "if", "then", "elif", "else", "while", "until", "do"].includes(token)) {
      expectCdOperand = value === "cd";
      firstWord = false;
    }
  }
  return paths;
}

// Check the configuration that will survive the plan. This includes local
// hooks and JSONC, which neither writer edits. A migrated command is already
// gone from its specific file and event, so it needs no ownership exemption.
function referenceConflicts(target, fileChanges, { files, directories, retarget }) {
  if (!files.length && !directories.length && !retarget) return [];
  const conflicts = [];
  function plannedText(rel) {
    const file = safePath(target, rel);
    return fileChanges.has(file) ? fileChanges.get(file).content : read(file);
  }

  const removedFiles = new Set(files.map(rel => resolve(target, rel)));
  const removedDirs = directories.map(rel => resolve(target, rel));
  const writtenFiles = [...fileChanges.keys()].filter(file => fileChanges.get(file).content !== null);
  function matchPaths(pattern) {
    const matches = [...removedFiles].filter(file => matchesGlob(file, pattern));
    const parts = pattern.split(sep);
    // Expand only below links this plan removes. A broad hook pattern need
    // never enumerate the rest of the consumer or the host filesystem.
    for (const dir of removedDirs) {
      const depth = dir.split(sep).length;
      if (!matchesGlob(dir, parts.slice(0, depth).join(sep))) continue;
      const rest = parts.slice(depth).join(sep);
      if (rest) {
        for (const entry of fs.globSync(rest, { cwd: dir })) matches.push(join(dir, entry));
      } else matches.push(dir);
    }
    return matches;
  }
  function referencedPaths(value) {
    if (typeof value !== "string") return [];
    // Check argv verbatim. For wrapped commands, also join adjacent literal
    // shell fragments ("$PWD"/file, 'team'"'"'s repo') without executing them.
    const words = value.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\`=;|&<>()])+/g) ?? [];
    const unquote = word => word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
      (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped);
    return [value, ...words.map(unquote)].map(candidate => {
      const expanded = candidate.replace(/\$\{(?:CLAUDE_PROJECT_DIR|PWD)\}|\$(?:CLAUDE_PROJECT_DIR|PWD)\b/g, () => target);
      return resolve(target, expanded);
    });
  }
  function willRemove(absolute) {
    // The copy plan recreates both the files it writes and their parent directories.
    return removedFiles.has(absolute) || (
      removedDirs.some(dir => absolute === dir || absolute.startsWith(dir + sep)) &&
      !writtenFiles.some(file => file === absolute || file.startsWith(absolute + sep))
    );
  }
  function check(location, command, environment) {
    const paths = new Set(typeof command === "string"
      ? hookPaths(command, target, matchPaths)
      : [...command, ...Object.values(environment ?? {})].flatMap(referencedPaths));
    for (const absolute of paths) {
      if (willRemove(absolute)) {
        conflicts.push(`${location} still uses ${relative(target, absolute)}. Update the reference and retry.`);
        return;
      }
    }
    // A retarget keeps the receipt. A bootstrap still pinned to the old
    // channel will reject that receipt after the switch.
    if (retarget && !equal(command, retarget.command) &&
        paths.has(retarget.from) && paths.has(join(target, LINKED_METADATA_REL)))
      conflicts.push(`${location} still uses ${LINKED_METADATA_REL} with the previous channel ${retarget.from}. Update the reference and retry.`);
  }

  const claude = parseJson(plannedText(".mcp.json"), ".mcp.json");
  for (const [key, server] of Object.entries(claude.mcpServers ?? {})) {
    if (!object(server)) continue;
    const command = [server.command, ...(Array.isArray(server.args) ? server.args : [])];
    check(`.mcp.json:mcpServers/${key}`, command, server.env);
  }
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    // OpenCode can load a consumer-owned symlink. Inspect the effective config
    // read-only even when no OpenCode integration was installed.
    const file = join(target, name);
    const text = fileChanges.has(file) ? fileChanges.get(file).content : readConfigFile(file);
    if (!text?.trim()) continue;
    const cfg = parseOpencodeConfig(text, name);
    for (const [key, server] of Object.entries(cfg.mcp ?? {})) {
      if (!object(server)) continue;
      const command = Array.isArray(server.command) ? server.command : [];
      check(`${name}:mcp/${key}`, command, server.environment);
    }
  }
  const agFile = join(target, antigravityConfigRel);
  const agText = fileChanges.has(agFile)
    ? fileChanges.get(agFile).content
    : fs.lstatSync(join(target, ".agents"), { throwIfNoEntry: false })?.isDirectory()
      ? readConfigFile(agFile)
      : null;
  if (agText?.trim()) {
    let agCfg = null;
    try {
      agCfg = parseJson(agText, antigravityConfigRel);
    } catch {}
    for (const [key, server] of Object.entries(agCfg?.mcpServers ?? {})) {
      if (!object(server)) continue;
      const command = [server.command, ...(Array.isArray(server.args) ? server.args : [])];
      check(`${antigravityConfigRel}:mcpServers/${key}`, command, server.env);
    }
  }
  function personalSettingsText(name) {
    const file = safeAncestors(target, name);
    const text = readConfigFile(file);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      // A consumer can link to its own settings. The target must also survive
      // the plan, including when reached through a directory link we remove.
      const destinations = [resolve(dirname(file), fs.readlinkSync(file))];
      if (text !== null) destinations.push(fs.realpathSync(file));
      const changed = destinations.find(path => willRemove(path) || fileChanges.has(path));
      if (changed) conflicts.push(`${name} points to ${relative(target, changed)}, which this operation would change.`);
    }
    return text;
  }
  for (const name of [".claude/settings.json", ".claude/settings.local.json"]) {
    const text = name === ".claude/settings.local.json" ? personalSettingsText(name) : plannedText(name);
    const cfg = parseJson(text, name);
    for (const [event, groups] of Object.entries(cfg.hooks ?? {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (hook?.type === "command" && typeof hook.command === "string")
            check(`${name}:hooks/${event}`, hook.command);
        }
      }
    }
  }
  return conflicts;
}

/**
 * Verify that `rel` stays under `root` and no strict ancestor is a symlink
 * or non-directory. Unlike `safePath`, the leaf itself may be a symlink or
 * directory (caller inspects `lstatSync` on the leaf).
 */
function safeAncestors(root, rel) {
  if (
    typeof rel !== "string" ||
    !rel ||
    rel.startsWith("/") ||
    rel.split(/[\\/]/).some((p) => p === ".." || p === ".")
  )
    throw new Error(`unsafe path: ${rel}`);
  const file = resolve(root, rel);
  if (!file.startsWith(root + sep))
    throw new Error(`path escapes install root: ${rel}`);
  const parts = rel.split("/");
  let current = root;
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink())
      throw new Error(`symlink ancestor preserved: ${current}`);
    if (!stat.isDirectory())
      throw new Error(`destination ancestor is not a directory: ${current}`);
  }
  return file;
}

function atomicSymlink(dst, target, createdDirs) {
  ensureParent(dst, createdDirs);
  const temp = `${dst}.squad-${randomUUID()}`;
  try {
    fs.symlinkSync(target, temp, "dir");
    fs.renameSync(temp, dst);
  } finally {
    try {
      if (fs.lstatSync(temp, { throwIfNoEntry: false })) fs.unlinkSync(temp);
    } catch {}
  }
}

function pruneEmptyParents(root, absPath) {
  for (
    let dir = dirname(absPath);
    dir !== root && dir.startsWith(root + sep);
    dir = dirname(dir)
  ) {
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      if (!["ENOTEMPTY", "ENOENT"].includes(e.code)) throw e;
    }
  }
}

function readLinkedMetadata(root) {
  const file = safeAncestors(root, LINKED_METADATA_REL);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink())
    throw new Error(`symlink metadata preserved: ${file}`);
  if (!stat.isFile())
    throw new Error(`metadata path is not a regular file: ${file}`);
  const parsed = parseJson(fs.readFileSync(file, "utf8"), file);
  if (parsed.mode !== "linked")
    throw new Error(`unrecognized metadata at ${file}`);
  if (
    typeof parsed.link_root !== "string" ||
    !parsed.link_root ||
    !isAbsolute(parsed.link_root) ||
    typeof parsed.channel !== "string" ||
    !VALID_CHANNEL_RE.test(parsed.channel) ||
    !Number.isInteger(parsed.layout_version) ||
    typeof parsed.min_version !== "string" ||
    !parsed.min_version.trim() ||
    (own(parsed, "opencode") && typeof parsed.opencode !== "boolean") ||
    (own(parsed, "antigravity") && typeof parsed.antigravity !== "boolean")
  )
    throw new Error(`malformed linked metadata at ${file}`);
  return parsed;
}

function walkRealDir(root, relDir) {
  const files = [];
  const symlinks = [];
  const emptyDirs = [];
  // Removing an entry requires write and search access on its parent.
  const removalParents = [dirname(relDir)];
  const walk = (rel) => {
    const abs = join(root, rel);
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    if (entries.length) removalParents.push(rel);
    if (rel !== relDir && !entries.length) emptyDirs.push(rel);
    for (const entry of entries) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) symlinks.push(childRel);
      else if (entry.isDirectory()) walk(childRel);
      else files.push(childRel);
    }
  };
  walk(relDir);
  return { files: files.sort(), symlinks: symlinks.sort(), emptyDirs, removalParents };
}

function readPins(absFile) {
  const text = read(absFile);
  if (text === null) return [];
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

// Copy manifests record the bytes the installer wrote. A Git checkout can
// change line endings, but only accept the alternate digest for committed
// text that Git itself considers unchanged at this path.
function matchesCopyHash(root, rel, text, hashes) {
  if (!hashes) return false;
  if (hashes.has(hash(text))) return true;
  const lf = normalizeLineEndings(text);
  const crlf = lf.replaceAll("\n", "\r\n");
  if (text !== lf && text !== crlf) return false;
  if (!hashes.has(hash(text === lf ? crlf : lf))) return false;
  const committed = spawnSync("git", ["-C", root, "rev-parse", "--verify", `HEAD:./${rel}`], {
    encoding: "utf8",
  });
  if (committed.status !== 0) return false;
  // hash-object applies this path's clean conversion without updating the index.
  const cleaned = spawnSync("git", ["-C", root, "hash-object", `--path=${rel}`, "--stdin"], {
    input: text,
    encoding: "utf8",
  });
  return cleaned.status === 0 && cleaned.stdout === committed.stdout;
}

function gitText(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

function unchangedInIndex(root, rel) {
  return gitText(root, "diff-index", "--quiet", "--cached", "HEAD", "--", rel) !== null;
}

// Before 0.19.51 the copy installer substituted two literals into each hook.
// Its tracked manifest omits the rendered bytes. Use the runtime path from
// the original install and the MCP pin recorded when the hook last changed.
function collectRenderedHookHashes(root, manifest, version, addHash) {
  const installCommit = gitText(root, "log", "-1", "--format=%H", "--", manifest)?.trim();
  if (!installCommit) return;
  for (const { label, script } of hookSpecs) {
    const firstVersion = label === "inbox" ? "0.19.0" : "0.6.0";
    if ((compareSemver(version, firstVersion) ?? -1) < 0) continue;
    const rel = `.claude/hooks/${script}`;
    const committed = gitText(root, "cat-file", "blob", `HEAD:./${rel}`);
    if (committed === null || !unchangedInIndex(root, rel)) continue;
    let installedAt = installCommit;
    let installed = gitText(root, "cat-file", "blob", `${installedAt}:./${rel}`);
    if (installed === null) {
      // A later opt-in adds the hook without changing the release manifest.
      installedAt = gitText(root, "log", "-1", "--diff-filter=A", "--format=%H", "--", rel)?.trim();
      if (!installedAt) continue;
      installed = gitText(root, "cat-file", "blob", `${installedAt}:./${rel}`);
      if (installed === null) continue;
    }
    const pinCommit = committed === installed ? installedAt
      : gitText(root, "log", "-1", "--format=%H", "--", rel)?.trim();
    if (!pinCommit) continue;
    const mcp = gitText(root, "cat-file", "blob", `${pinCommit}:./.mcp.json`);
    let persona;
    try {
      persona = JSON.parse(mcp)?.mcpServers?.squad?.env?.SQUAD_PERSONA;
    } catch {
      continue;
    }
    if (typeof persona !== "string" || !persona) continue;

    // Undo exactly the two substitutions made by the release installer.
    // Shell escapes in the old absolute path and persona are data here.
    const body = normalizeLineEndings(committed);
    const installedBody = normalizeLineEndings(installed);
    const path = /^SQUAD_(?:INBOX|REENTRY)_JS="(\/(?:[^"\\$`\r\n]|\\["\\$`])*)"$/m.exec(installedBody)?.[1];
    if (!path?.endsWith(`/dist/${label}-hook.js`)) continue;
    const token = `SQUAD_${label.toUpperCase()}`;
    const quotedPersona = persona.replace(/[\\"$`]/g, "\\$&");
    const pin = ': "${SQUAD_PERSONA:=' + quotedPersona + '}"';
    const runtime = `${token}_JS="${path}"`;
    if (!body.includes(runtime) || !body.includes(pin)) continue;
    const template = body
      .replace(runtime, `${token}_JS="__${token}_JS__"`)
      .replace(pin, ': "${SQUAD_PERSONA:=__' + token + '_PERSONA__}"');
    if (hash(template) === legacy.hookTemplates[label]) addHash(rel, hash(committed));
  }
}

/**
 * Inspect any existing copy-mode ownership state in `root` so `copy -> linked`
 * can verify that every file inside target directories (and every flat copy
 * hook/opencode file) is unmodified Squad output before replacing it.
 */
function inspectCopyInstall(root, channelRoot) {
  let recordedFiles = {};
  const ownedHashes = new Map();
  const addHash = (rel, digest) => {
    if (!validDigest(digest) || (own(recordedFiles, rel) && recordedFiles[rel] !== digest)) return;
    let set = ownedHashes.get(rel);
    if (!set) {
      set = new Set();
      ownedHashes.set(rel, set);
    }
    set.add(digest);
  };
  let copyFragments = {};
  let hasCopy = false;

  const receiptStat = fs.lstatSync(join(root, localReceipt), {
    throwIfNoEntry: false,
  });
  if (receiptStat?.isFile()) {
    try {
      const text = fs.readFileSync(join(root, localReceipt), "utf8");
      const parsed = parseJson(text, localReceipt);
      if (
        parsed.layout_version === 2 &&
        parsed.package === "@rjwalters/squad" &&
        object(parsed.files)
      ) {
        hasCopy = true;
        recordedFiles = parsed.files;
        for (const [rel, digest] of Object.entries(recordedFiles))
          if (rel !== localReceipt) addHash(rel, digest);
        // The receipt has no independent digest. Verify its envelope before
        // letting the directory replacement remove the receipt itself.
        if (
          object(parsed.fragments) &&
          [parsed.source, parsed.version, parsed.commit].every(value => typeof value === "string") &&
          (!own(parsed, "hookRuntime") || typeof parsed.hookRuntime === "string") &&
          Object.values(recordedFiles).every(validDigest) &&
          Object.keys(parsed).every(key =>
            ["package", "layout_version", "source", "files", "fragments", "version", "commit", "hookRuntime"].includes(key))
        ) {
          addHash(localReceipt, hash(text));
        }
        if (object(parsed.fragments)) copyFragments = parsed.fragments;
      } else if (
        typeof parsed.source === "string" &&
        typeof parsed.installed_at === "string" &&
        Object.keys(parsed).every((k) => ["source", "installed_at"].includes(k))
      ) {
        hasCopy = true;
        addHash(localReceipt, hash(text));
      }
    } catch {
      // Malformed receipt is treated as unowned and refuses cleanly.
    }
  }

  for (const [rel, digests] of Object.entries(legacy.files)) {
    for (const digest of digests) addHash(rel, digest);
  }
  let sourceManifests;
  let renderedHookManifest;
  for (const rel of metaPaths) {
    const stat = fs.lstatSync(join(root, rel), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    try {
      let text;
      if (own(recordedFiles, rel)) {
        text = fs.readFileSync(join(root, rel), "utf8");
        if (!matchesCopyHash(root, rel, text, ownedHashes.get(rel))) continue;
      } else {
        // A fresh clone has no machine-local receipt. Read the manifest from
        // HEAD so neither staged nor unstaged edits can grant ownership.
        const blob = gitText(root, "cat-file", "blob", `HEAD:./${rel}`);
        if (blob !== null) {
          // Also protect an edit staged in the index if the working copy was
          // subsequently restored to the committed bytes.
          if (!unchangedInIndex(root, rel)) continue;
          text = blob;
        } else {
          // An uncommitted install can still be verified against the exact
          // manifests this source writes, with and without OpenCode.
          sourceManifests ??= [true, false].map(opencode => copyMetadata(readCopySource(opencode)));
          text = fs.readFileSync(join(root, rel), "utf8");
          if (!sourceManifests.includes(text)) continue;
        }
      }
      const digest = recordedFiles[rel] ?? hash(text);
      const parsed = parseJson(text, rel);
      if (
        parsed.layout_version === 2 &&
        parsed.package === "@rjwalters/squad" &&
        typeof parsed.version === "string" &&
        typeof parsed.commit === "string" &&
        object(parsed.artifacts) &&
        Object.values(parsed.artifacts).every(validDigest) &&
        Object.keys(parsed).every(key =>
          ["package", "layout_version", "version", "commit", "artifacts"].includes(key))
      ) {
        hasCopy = true;
        addHash(rel, digest);
        for (const [artRel, artHash] of Object.entries(parsed.artifacts))
          if (artRel !== localReceipt && !metaPaths.includes(artRel)) addHash(artRel, artHash);
        if (!receiptStat && (compareSemver(parsed.version, "0.19.50") ?? 1) <= 0)
          renderedHookManifest ??= { rel, version: parsed.version };
      } else if (
        parsed.layout_version === 1 &&
        typeof parsed.version === "string" &&
        typeof parsed.commit === "string" &&
        Object.keys(parsed).every((k) =>
          ["version", "commit", "layout_version"].includes(k),
        )
      ) {
        hasCopy = true;
        addHash(rel, digest);
      }
    } catch {
      // Malformed metadata is treated as unowned and refuses cleanly.
    }
  }

  if (renderedHookManifest) {
    collectRenderedHookHashes(root, renderedHookManifest.rel, renderedHookManifest.version, addHash);
  } else if (hasCopy) {
    // A cloned copy-mode consumer has tracked metadata but no .install-local.json;
    // opt-in hooks aren't listed in metadata.artifacts, so allow unmodified copies
    // matching the shipped hook scripts when switching copy -> linked.
    for (const dir of [channelRoot, source]) {
      if (!dir) continue;
      for (const name of ["squad-reentry.sh", "squad-inbox.sh"]) {
        const text = read(join(dir, "hooks", name));
        if (text !== null) addHash(`.claude/hooks/${name}`, hash(text));
      }
    }
  }

  return { hasCopy, ownedHashes, copyFragments };
}

function knownSquadBlocks(channelRoot, copyFragments) {
  const candidates = [];
  for (const dir of [channelRoot, source]) {
    if (!dir) continue;
    const text = read(join(dir, "skills/squad/instructions.md"));
    if (!text) continue;
    candidates.push(text);
    candidates.push(
      text.replaceAll(".agents/skills/squad/", ".claude/skills/squad/"),
    );
  }
  const wrapped = new Set(
    candidates.map(
      (body) => `<!-- BEGIN SQUAD -->\n${normalizeLineEndings(body).trimEnd()}\n<!-- END SQUAD -->`,
    ),
  );
  if (copyFragments) {
    for (const rel of ["CLAUDE.md", "AGENTS.md"]) {
      if (
        copyFragments[rel]?.kind === "block" &&
        typeof copyFragments[rel]?.text === "string"
      )
        wrapped.add(normalizeLineEndings(copyFragments[rel].text));
    }
  }
  return wrapped;
}

function planMarkerBlock(root, rel, desiredBody, knownWrapped, removing) {
  const path = safePath(root, rel);
  const original = read(path);
  const current = original ?? "";
  const begin = "<!-- BEGIN SQUAD -->";
  const end = "<!-- END SQUAD -->";
  const block = markerBlock(current, begin, end, path);
  const existing = block.text;
  // Carry the installed body digest inside each block so it survives channel
  // upgrades and host pruning without a machine-local receipt.
  const body = removing ? null : normalizeLineEndings(desiredBody).trimEnd();
  const desired = removing ? null : `${begin}\n<!-- squad:sha256=${hash(body)} -->\n${body}\n${end}`;
  const stamped = existing?.match(/^<!-- BEGIN SQUAD -->\n<!-- squad:sha256=([a-f0-9]{64}) -->\n([\s\S]*)\n<!-- END SQUAD -->$/);
  // Older stamps used the host template's native line endings.
  const validStamp = stamped && (
    hash(stamped[2]) === stamped[1] || hash(stamped[2].replaceAll("\n", "\r\n")) === stamped[1]
  );
  if ((validStamp && stamped[2] === body) || (removing && existing === null))
    return { path, before: original, next: original };
  if (existing !== null && !validStamp && !knownWrapped.has(existing) && !legacy.blocks.includes(hash(existing))) {
    return {
      path,
      conflict: `${path} has a modified or legacy unmanaged block`,
    };
  }
  const content = block.replace(desired);
  return { path, before: original, next: removing && content === "" ? null : content, existing };
}

// Layout 1 promises these entry points in every linked directory. In
// particular, older hosts also report layout 1 but lack the resync script.
function missingLinkedPayload(channelRoot, opencode) {
  const resync = "skills/squad/scripts/resync-installed.sh";
  const required = [
    "VERSION", "layout_version", "dist/index.js", "hooks/squad-mcp.mjs",
    "hooks/squad-inbox.sh", "hooks/squad-reentry.sh", resync,
    "skills/squad/SKILL.md", "skills/squad/instructions.md", "skills/squad/references/conventions.md",
    ...workflows.map(name => `skills/squad/references/${name}.md`),
    ...workflows.map(name => `commands/squad/${name}.md`),
    ...(opencode ? workflows.map(name => `opencode/commands/squad-${name}.md`) : []),
  ];
  return required.filter(rel => {
    const path = join(channelRoot, rel);
    try {
      fs.accessSync(path, rel === resync ? fs.constants.R_OK | fs.constants.X_OK : fs.constants.R_OK);
      return !fs.statSync(path).isFile();
    } catch {
      return true;
    }
  });
}

/**
 * Linked install mode, consumer side (L3, L5-L8; #360): commit directory
 * symlinks into `<root>/squad/<channel>/`, write tracked L5 metadata at
 * `.claude/squad-install-metadata.json` (no C6 sidecar), and wire version-
 * independent channel paths into merged configs.
 */
async function linkedInstall(opts) {
  const { root: linkRoot, channel } = opts.linked;
  const channelRoot = join(linkRoot, "squad", channel);
  const oldMeta = readLinkedMetadata(opts.target);

  if (opts.check) {
    return linkedCheck(
      opts,
      oldMeta ?? {
        mode: "linked",
        link_root: linkRoot,
        channel,
        layout_version: LINKED_LAYOUT_VERSION,
        min_version: "",
      },
      { expectedRoot: linkRoot, expectedChannel: channel },
    );
  }

  // The host tree is shared and immutable; a consumer destination that
  // resolves into it (directly or through the channel symlink) is never valid.
  const hostTree = join(linkRoot, "squad");
  let realHostTree = hostTree;
  try {
    realHostTree = fs.realpathSync(hostTree);
  } catch {}
  for (const tree of new Set([hostTree, realHostTree])) {
    if (opts.target === tree || opts.target.startsWith(tree + sep))
      throw new Error(
        `refusing to link into the shared Squad host tree ${hostTree} (target ${opts.target}); pass the consumer repository as the target`,
      );
  }

  if (opts.reentry && !process.env.SQUAD_CLAUDE_PERSONA)
    throw new Error("--reentry requires SQUAD_CLAUDE_PERSONA=<unique-name>");
  if (opts.inbox && !process.env.SQUAD_CLAUDE_PERSONA)
    throw new Error("--inbox requires SQUAD_CLAUDE_PERSONA=<unique-name>");

  // Check the entry points promised by this layout before touching the consumer.
  const layoutEntries = linkedLayoutEntries(channelRoot, opts.opencode);
  const versionFile = join(channelRoot, "VERSION");
  const layoutFile = join(channelRoot, "layout_version");
  const missingHostParts = missingLinkedPayload(channelRoot, opts.opencode);
  if (missingHostParts.length) {
    throw new Error(
      `linked channel "${channel}" is not installed at ${channelRoot} (link root ${linkRoot}, missing: ${missingHostParts.join(", ")}); install it with: ${hostRecoveryCommand(linkRoot, channel)}`,
    );
  }
  const channelVersion = fs.readFileSync(versionFile, "utf8").trim();
  const channelLayoutText = fs.readFileSync(layoutFile, "utf8").trim();
  const channelLayout = Number(channelLayoutText);
  if (compareSemver(channelVersion, channelVersion) === null)
    throw new Error(`invalid channel VERSION in ${versionFile}: ${channelVersion}`);
  if (
    !/^\d+$/.test(channelLayoutText) ||
    !Number.isInteger(channelLayout) ||
    channelLayout !== LINKED_LAYOUT_VERSION
  ) {
    throw new Error(
      `unsupported channel layout_version ${channelLayoutText} at ${layoutFile} (this installer supports layout_version ${LINKED_LAYOUT_VERSION})`,
    );
  }

  const minVersion = oldMeta?.min_version ?? channelVersion;
  if (oldMeta && (compareSemver(channelVersion, minVersion) ?? -1) < 0)
    throw new Error(`channel version ${channelVersion} at ${channelRoot} does not satisfy min_version ${minVersion}`);

  // Preflight: pins, destination ancestry, target directory contents, and
  // any copy-mode flat files that must be removed so no mix remains.
  const refusals = [];
  const copyInfo = inspectCopyInstall(opts.target, channelRoot);
  const dirsToRemove = [];
  const obsoleteCopyFiles = [];
  const filesToRemove = [];
  const linksToWrite = [];
  const copyHooks = hookSpecs.map(({ script }) => `.claude/hooks/${script}`);
  const flatCopyFiles = [
    copyLauncherRel, ...copyHooks,
    ...(opts.opencode ? workflows.map(name => `.opencode/commands/squad-${name}.md`) : []),
  ];
  // Git tracks the owner's execute bit. Only the opt-in hooks get it in a
  // copy install. Preserve staged chmods even if the working mode was restored.
  const indexModeEdits = new Set();
  const index = gitText(opts.target, "ls-files", "--stage", "-z", "--",
    ...layoutEntries.map(entry => entry.rel), ...flatCopyFiles);
  for (const entry of (index ?? "").split("\0")) {
    if (!entry) continue;
    const rel = entry.slice(entry.indexOf("\t") + 1);
    const expectedMode = copyHooks.includes(rel) ? "100755" : "100644";
    if (!entry.startsWith(expectedMode + " ")) indexModeEdits.add(rel);
  }
  function matchesCopyFile(rel, text, mode, hashes) {
    return Boolean(mode & 0o100) === copyHooks.includes(rel) && !indexModeEdits.has(rel) &&
      matchesCopyHash(opts.target, rel, text, hashes);
  }

  for (const pinRel of PIN_FILES) {
    const parentRel = dirname(pinRel);
    const parentStat = fs.lstatSync(join(opts.target, parentRel), {
      throwIfNoEntry: false,
    });
    if (parentStat?.isDirectory()) {
      const pinAbs = join(opts.target, pinRel);
      const pinStat = fs.lstatSync(pinAbs, { throwIfNoEntry: false });
      if (pinStat) {
        const pins = pinStat.isFile() ? readPins(pinAbs) : [];
        refusals.push(
          pins.length
            ? `consumer has pins in ${pinRel}: ${pins.join(", ")}`
            : `consumer has pin file ${pinRel}`,
        );
      }
    }
  }

  const oldChannelRoot = oldMeta
    ? join(oldMeta.link_root, "squad", oldMeta.channel)
    : null;

  if (!opts.opencode && (copyInfo.hasCopy || oldMeta)) {
    // Only a copy receipt can own the flat commands. A linked install with
    // OpenCode omitted never owned the consumer's .opencode directory.
    const ownedFlat = copyInfo.hasCopy && workflows.some(name => {
      const rel = `.opencode/commands/squad-${name}.md`;
      return copyInfo.ownedHashes.has(rel) && fs.existsSync(safeAncestors(opts.target, rel));
    });
    if (ownedFlat || hasLinkedOpenCode(opts.target, oldMeta) || copyInfo.copyFragments["opencode.json"]?.values?.["mcp/squad/command"]) {
      refusals.push("existing OpenCode installation conflicts with --no-opencode; rerun without --no-opencode to migrate it");
    }
  }
  if (!opts.antigravity && (copyInfo.hasCopy || oldMeta)) {
    if (
      hasLinkedAntigravity(opts.target, oldMeta) ||
      copyInfo.copyFragments[antigravityConfigRel]?.values?.["mcpServers/squad/command"]
    ) {
      refusals.push(
        "existing Antigravity installation conflicts with --no-antigravity; rerun without --no-antigravity to migrate it",
      );
    }
  }

  for (const entry of layoutEntries) {
    const abs = safeAncestors(opts.target, entry.rel);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) {
      linksToWrite.push({ rel: entry.rel, abs, target: entry.target, before: null });
      continue;
    }
    if (stat.isSymbolicLink()) {
      const currentTarget = fs.readlinkSync(abs);
      if (currentTarget === entry.target) continue;
      if (oldChannelRoot && currentTarget === join(oldChannelRoot, entry.subdir)) {
        linksToWrite.push({
          rel: entry.rel,
          abs,
          target: entry.target,
          before: currentTarget,
        });
      } else {
        refusals.push(
          `unowned symlink at ${entry.rel} -> ${currentTarget}`,
        );
      }
      continue;
    }
    if (!stat.isDirectory()) {
      refusals.push(
        `${entry.rel} exists and is not a directory or managed symlink`,
      );
      continue;
    }
    // Real directory at link target: allow replacement ONLY if every entry
    // inside is an unmodified Squad copy-mode artifact or receipt.
    const walked = walkRealDir(opts.target, entry.rel);
    for (const symRel of walked.symlinks) {
      refusals.push(`unowned symlink inside ${entry.rel}: ${symRel}`);
    }
    for (const empty of walked.emptyDirs) {
      refusals.push(`unowned empty directory inside ${entry.rel}: ${empty}`);
    }
    let dirClean = !walked.symlinks.length && !walked.emptyDirs.length;
    for (const fileRel of walked.files) {
      if (PIN_FILES.includes(fileRel)) {
        dirClean = false;
        continue; // already reported above as pin refusal
      }
      const known = copyInfo.ownedHashes.get(fileRel);
      if (known) {
        const file = join(opts.target, fileRel);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && matchesCopyFile(fileRel, fs.readFileSync(file, "utf8"), stat.mode, known)) continue;
      }
      dirClean = false;
      refusals.push(
        known
          ? `modified Squad file in ${entry.rel}: ${fileRel}`
          : `unowned file in ${entry.rel}: ${fileRel}`,
      );
    }
    if (dirClean) {
      // Renaming the tree only checks its parent. Its contents must also be
      // removable when the rollback backup is discarded after the switch.
      for (const dir of walked.removalParents) {
        try {
          fs.accessSync(join(opts.target, dir), fs.constants.W_OK | fs.constants.X_OK);
        } catch (error) {
          refusals.push(`cannot remove copied payload from ${dir}: ${error.message}`);
        }
      }
      // Paths still shipped under the replacement link remain usable.
      for (const rel of walked.files) {
        if (!fs.existsSync(join(entry.target, relative(entry.rel, rel)))) obsoleteCopyFiles.push(rel);
      }
      dirsToRemove.push({ rel: entry.rel, abs });
      linksToWrite.push({ rel: entry.rel, abs, target: entry.target, before: null });
    }
  }

  // Flat copy-mode files that must be cleared when switching copy -> linked
  // so no mix of copied and linked payload remains.
  for (const rel of flatCopyFiles) {
    const abs = safeAncestors(opts.target, rel);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      refusals.push(`unowned symlink at ${rel}`);
      continue;
    }
    if (!stat.isFile()) {
      refusals.push(`unowned entry at ${rel}`);
      continue;
    }
    const content = fs.readFileSync(abs, "utf8");
    const known = copyInfo.ownedHashes.get(rel);
    if (matchesCopyFile(rel, content, stat.mode, known)) {
      filesToRemove.push({ rel, abs, before: content, mode: stat.mode & 0o777 });
    } else {
      refusals.push(
        known
          ? `modified Squad file blocks switch to linked mode: ${rel}`
          : `unowned file blocks switch to linked mode: ${rel}`,
      );
    }
  }

  // Plan merged config files and metadata.
  const fileChanges = new Map();
  const messages = [];
  const conflicts = [];
  const stageFile = (abs, before, content, mode) => {
    if (before !== content) fileChanges.set(abs, { before, content, mode });
  };

  // 1. .mcp.json
  const mcpPath = safePath(opts.target, ".mcp.json");
  const mcpBefore = read(mcpPath);
  const mcpCfg = parseJson(mcpBefore, mcpPath);
  const existingMcpSquad = mcpCfg.mcpServers?.squad;
  const mcpOwnedBySquad =
    existingMcpSquad === undefined ||
    (Array.isArray(existingMcpSquad?.args) &&
      ownsLinkedLauncher([existingMcpSquad.command, ...existingMcpSquad.args], oldMeta)) ||
    isCopyMcpServer(existingMcpSquad, opts.target);
  let effectiveClaudePersona =
    process.env.SQUAD_CLAUDE_PERSONA ||
    existingMcpSquad?.env?.SQUAD_PERSONA ||
    undefined;
  if (mcpOwnedBySquad) {
    const desiredMcp = {
      ...existingMcpSquad,
      command: "node",
      args: linkedMcpArgs(linkRoot, channel),
      env: linkedServerEnv(existingMcpSquad?.env, effectiveClaudePersona, opts.target,
        copyInfo.copyFragments[".mcp.json"]?.values?.["mcpServers/squad/env/SQUAD_RUNTIME"]),
    };
    if (mcpCfg.mcpServers !== undefined && !object(mcpCfg.mcpServers))
      throw new Error("expected config object at .mcp.json:mcpServers");
    mcpCfg.mcpServers ??= {};
    if (!equal(mcpCfg.mcpServers.squad, desiredMcp)) {
      mcpCfg.mcpServers.squad = desiredMcp;
      stageFile(mcpPath, mcpBefore, json(mcpCfg));
    }
  } else {
    messages.push(
      `preserved external launcher: ${mcpPath}:mcpServers/squad`,
    );
    effectiveClaudePersona = existingMcpSquad?.env?.SQUAD_PERSONA;
  }

  for (const flag of ["reentry", "inbox"]) {
    if (
      opts[flag] &&
      effectiveClaudePersona !== process.env.SQUAD_CLAUDE_PERSONA
    ) {
      throw new Error(
        `--${flag} persona conflicts with preserved MCP configuration`,
      );
    }
  }

  // 2. opencode.json
  if (opts.opencode) {
    const ocPath = safePath(opts.target, "opencode.json");
    const ocBefore = read(ocPath);
    let ocCfg = null;
    let ocSkip = null;
    if (
      ocBefore === null &&
      read(safePath(opts.target, "opencode.jsonc")) !== null
    )
      ocSkip = "opencode.jsonc";
    else {
      try {
        ocCfg = parseJson(ocBefore, ocPath);
      } catch {
        ocSkip = "opencode.json";
      }
    }
    if (ocSkip) {
      messages.push(
        `preserved ${ocSkip} untouched (comments/unparseable); configure mcp.squad manually for ${channelRoot}`,
      );
    } else {
      const existingOcSquad = ocCfg.mcp?.squad;
      const ocOwned =
        existingOcSquad === undefined ||
        ownsLinkedOpenCodeServer(existingOcSquad, oldMeta) ||
        isCopyOpencodeServer(existingOcSquad);
      if (ocOwned) {
        if (ocCfg.mcp !== undefined && !object(ocCfg.mcp))
          throw new Error("expected config object at opencode.json:mcp");
        const ocPersona =
          process.env.SQUAD_OPENCODE_PERSONA ||
          existingOcSquad?.environment?.SQUAD_PERSONA ||
          undefined;
        const desiredOc = {
          ...existingOcSquad,
          type: "local",
          command: ["node", ...linkedMcpArgs(linkRoot, channel)],
          environment: linkedServerEnv(existingOcSquad?.environment, ocPersona, opts.target,
            copyInfo.copyFragments["opencode.json"]?.values?.["mcp/squad/environment/SQUAD_RUNTIME"]),
        };
        const nextOc = { ...ocCfg };
        const schemaReceipt = copyInfo.copyFragments["opencode.json"]?.values?.$schema;
        if (schemaReceipt && equal(nextOc.$schema, schemaReceipt.installed))
          delete nextOc.$schema;
        nextOc.mcp = { ...(ocCfg.mcp ?? {}), squad: desiredOc };
        if (!equal(ocCfg, nextOc)) stageFile(ocPath, ocBefore, json(nextOc));
      } else {
        messages.push(`preserved external config: ${ocPath}:mcp/squad`);
      }
    }
  }

  // 2b. .agents/mcp_config.json (Antigravity)
  if (opts.antigravity) {
    const agPath = safePath(opts.target, antigravityConfigRel);
    const agBefore = read(agPath);
    let agCfg = null;
    let agSkip = false;
    try {
      agCfg = parseJson(agBefore, agPath);
    } catch {
      agSkip = true;
    }
    if (agSkip) {
      messages.push(
        `preserved ${antigravityConfigRel} untouched (comments/unparseable); configure mcpServers.squad manually for ${linkedLauncherRel}`,
      );
    } else {
      const existingAgSquad = agCfg.mcpServers?.squad;
      const agOwned =
        existingAgSquad === undefined ||
        ownsLinkedAntigravityServer(existingAgSquad, oldMeta) ||
        isCopyAntigravityServer(existingAgSquad);
      if (agOwned) {
        if (agCfg.mcpServers !== undefined && !object(agCfg.mcpServers))
          throw new Error(`expected config object at ${antigravityConfigRel}:mcpServers`);
        const agPersona =
          process.env.SQUAD_ANTIGRAVITY_PERSONA ||
          existingAgSquad?.env?.SQUAD_PERSONA ||
          undefined;
        const desiredAg = {
          ...existingAgSquad,
          command: "node",
          args: [linkedLauncherRel],
          env: linkedServerEnv(
            existingAgSquad?.env,
            agPersona,
            opts.target,
            copyInfo.copyFragments[antigravityConfigRel]?.values?.[
              "mcpServers/squad/env/SQUAD_RUNTIME"
            ],
          ),
          timeoutSeconds:
            existingAgSquad?.timeoutSeconds ?? ANTIGRAVITY_TIMEOUT_SECONDS,
          tools: desiredAntigravityTools(existingAgSquad?.tools),
        };
        const nextAg = {
          ...agCfg,
          mcpServers: { ...(agCfg.mcpServers ?? {}), squad: desiredAg },
        };
        if (!equal(agCfg, nextAg)) stageFile(agPath, agBefore, json(nextAg));
      } else {
        messages.push(`preserved external launcher: ${agPath}:mcpServers/squad`);
      }
    }
  }

  // 3. .claude/settings.json (opt-in hooks)
  const settingsPath = safePath(opts.target, ".claude/settings.json");
  const settingsBefore = read(settingsPath);
  const settingsCfg = parseJson(settingsBefore, settingsPath);
  if (settingsCfg.hooks !== undefined && !object(settingsCfg.hooks))
    throw new Error("settings.hooks must be an object");
  const originalSettings = json(settingsCfg);
  for (const spec of hookSpecs) {
    const command = linkedHookCommand(linkRoot, channel, spec.script);
    const managed = [command, `\${CLAUDE_PROJECT_DIR}/.claude/hooks/${spec.script}`];
    if (oldMeta) managed.push(linkedHookCommand(oldMeta.link_root, oldMeta.channel, spec.script));
    const missingEvents = [];
    for (const event of spec.events) {
      const list = settingsCfg.hooks?.[event];
      if (list !== undefined && !Array.isArray(list))
        throw new Error(`settings.hooks.${event} must be an array`);
      if (!replaceHookCommands(list ?? [], managed, command).length) missingEvents.push(event);
    }
    if (!opts[spec.label] && missingEvents.length === spec.events.length) continue;
    if (!effectiveClaudePersona)
      throw new Error(`managed ${spec.label} hook requires its explicit MCP persona`);
    // A migration or refresh keeps the configured events. An explicit opt-in
    // also installs any missing events for that hook.
    if (!opts[spec.label]) continue;
    for (const event of missingEvents) {
      settingsCfg.hooks ??= {};
      settingsCfg.hooks[event] ??= [];
      settingsCfg.hooks[event].push({ matcher: "", hooks: [{ type: "command", command }] });
    }
  }
  const nextSettings = json(settingsCfg);
  if (nextSettings !== originalSettings)
    stageFile(settingsPath, settingsBefore, nextSettings);

  refusals.push(...referenceConflicts(opts.target, fileChanges, {
    files: [...obsoleteCopyFiles, ...filesToRemove.map(item => item.rel)],
    directories: [],
    retarget: oldMeta && oldChannelRoot !== channelRoot
      ? { from: oldChannelRoot, command: ["node", ...linkedMcpArgs(linkRoot, channel)] }
      : null,
  }));

  // 4. CLAUDE.md and AGENTS.md
  const instructionsBody =
    read(join(channelRoot, "skills/squad/instructions.md")) ??
    fs.readFileSync(join(source, "skills/squad/instructions.md"), "utf8");
  const knownBlocks = knownSquadBlocks(channelRoot, copyInfo.copyFragments);
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    const res = planMarkerBlock(
      opts.target,
      name,
      instructionsBody,
      knownBlocks,
      false,
    );
    if (res.conflict) conflicts.push(res.conflict);
    else if (res.next !== res.before) stageFile(res.path, res.before, res.next);
  }

  // 5. .gitignore (only .squad/, never a C6 sidecar)
  const giPath = safePath(opts.target, ".gitignore");
  const giBefore = read(giPath);
  const giCurrent = giBefore ?? "";
  if (!giCurrent.split(/\r?\n/).includes(".squad/")) {
    const giNext =
      giCurrent +
      (giCurrent && !giCurrent.endsWith("\n") ? "\n" : "") +
      ".squad/\n";
    stageFile(giPath, giBefore, giNext);
  }

  // 6. Tracked L5 metadata at .claude/squad-install-metadata.json (no version/commit, no C6 sidecar)
  const metaPath = safePath(opts.target, LINKED_METADATA_REL);
  const metaBefore = read(metaPath);
  const linkedMeta = {
    mode: "linked",
    link_root: linkRoot,
    channel,
    layout_version: channelLayout,
    min_version: minVersion,
    ...(!opts.opencode && { opencode: false }),
    ...(!opts.antigravity && { antigravity: false }),
  };
  stageFile(metaPath, metaBefore, json(linkedMeta));

  for (const message of messages) console.log(message);
  for (const conflict of conflicts) console.log(`preserved: ${conflict}`);
  for (const refusal of refusals) console.error(`refused: ${refusal}`);
  for (const item of filesToRemove) console.log(`remove: ${item.abs}`);
  for (const item of dirsToRemove) console.log(`replace dir: ${item.abs}`);
  for (const item of linksToWrite)
    console.log(
      `${item.before === null ? "link" : "relink"}: ${item.abs} -> ${item.target}`,
    );
  for (const [file, entry] of fileChanges)
    console.log(
      `${entry.content === null ? "remove" : entry.before === null ? "install" : "update"}: ${file}`,
    );

  if (opts.dry) {
    console.log("dry-run: no files changed");
    process.exitCode = refusals.length || conflicts.length ? 1 : 0;
    return;
  }
  if (refusals.length) {
    throw new Error(
      `linked installation refused before writing; resolve the listed files or pins and rerun:\n${refusals.map((r) => `  - ${r}`).join("\n")}`,
    );
  }
  if (conflicts.length) {
    throw new Error(
      "linked installation aborted before writing; resolve the listed conflicts and rerun",
    );
  }

  // Apply all mutations cleanly: clear copy files/dirs, write symlinks, write merged files.
  const tempBackups = [];
  const writtenFiles = [];
  const writtenLinks = [];
  const createdDirs = [];
  try {
    for (const item of filesToRemove) {
      fs.unlinkSync(item.abs);
      tempBackups.push({ kind: "file", ...item });
    }
    for (const item of dirsToRemove) {
      const stash = `${item.abs}.squad-old-${randomUUID()}`;
      fs.renameSync(item.abs, stash);
      tempBackups.push({ kind: "dir", abs: item.abs, stash });
    }
    for (const item of linksToWrite) {
      atomicSymlink(item.abs, item.target, createdDirs);
      writtenLinks.push(item);
    }
    for (const [file, entry] of fileChanges) {
      const oldMode =
        entry.before === null ? 0o644 : fs.statSync(file).mode & 0o777;
      if (entry.content === null) fs.unlinkSync(file);
      else atomicWrite(file, entry.content, entry.mode ?? oldMode, createdDirs);
      writtenFiles.push({ file, before: entry.before, mode: oldMode });
    }
    await wakerUnit(opts, true);
  } catch (error) {
    const failures = [];
    for (const old of writtenFiles.reverse()) {
      attemptUndo(failures, () => {
        if (old.before === null) fs.rmSync(old.file, { force: true });
        else atomicWrite(old.file, old.before, old.mode);
      });
    }
    for (const item of writtenLinks.reverse()) {
      attemptUndo(failures, () => {
        if (item.before === null) fs.rmSync(item.abs, { force: true });
        else atomicSymlink(item.abs, item.before);
      });
    }
    attemptUndo(failures, () => removeCreatedDirs(createdDirs));
    for (const item of tempBackups.reverse()) {
      attemptUndo(failures, () => {
        if (item.kind === "dir") fs.renameSync(item.stash, item.abs);
        else atomicWrite(item.abs, item.before, item.mode);
      });
    }
    throw rollbackFailure(error, failures);
  }
  for (const item of tempBackups) {
    if (item.kind === "dir") fs.rmSync(item.stash, { recursive: true, force: true });
  }
  for (const item of filesToRemove) pruneEmptyParents(opts.target, item.abs);
  console.log(
    `linked consumer to ${channelRoot} (layout_version ${channelLayout}, ${layoutEntries.length} directory links)`,
  );
}

// The linked receipt identifies the launcher. Only its managed fields may
// be removed; the user can extend either server and its environment.
function removeLinkedServer(servers, envKey, launcherKeys, replacing, location) {
  const server = servers.squad;
  for (const key of launcherKeys) delete server[key];
  const env = server[envKey];
  if (object(env)) {
    if (env.SQUAD_DIR === ".squad") delete env.SQUAD_DIR;
    delete env.SQUAD_PERSONA;
    if (Object.keys(env).length === 0) delete server[envKey];
  }
  const remaining = Object.keys(server);
  if (!remaining.length) delete servers.squad;
  else if (!replacing)
    throw new Error(
      `${location} has user settings (${remaining.join(", ")}) that require its launcher. ` +
      "Move or remove those settings and retry.",
    );
}

function removeLinkedAntigravityServer(servers, replacing, location) {
  const server = servers.squad;
  delete server.command;
  delete server.args;
  if (object(server.env)) {
    if (server.env.SQUAD_DIR === ".squad") delete server.env.SQUAD_DIR;
    delete server.env.SQUAD_PERSONA;
    if (Object.keys(server.env).length === 0) delete server.env;
  }
  if (server.timeoutSeconds === ANTIGRAVITY_TIMEOUT_SECONDS)
    delete server.timeoutSeconds;
  if (object(server.tools)) {
    for (const name of ANTIGRAVITY_EAGER_TOOLS) {
      if (object(server.tools[name])) {
        if (server.tools[name].eager === true) delete server.tools[name].eager;
        if (Object.keys(server.tools[name]).length === 0) delete server.tools[name];
      }
    }
    if (Object.keys(server.tools).length === 0) delete server.tools;
  }
  const remaining = Object.keys(server);
  if (!remaining.length) delete servers.squad;
  else if (!replacing)
    throw new Error(
      `${location} has user settings (${remaining.join(", ")}) that require its launcher. ` +
        "Move or remove those settings and retry.",
    );
}

/**
 * Plan removal of all Squad-owned linked artifacts in `target` without
 * touching `oldMeta.link_root`. Works even when the channel is absent
 * (dangling symlinks).
 */
function planLinkedUninstall(opts, oldMeta) {
  const { target } = opts;
  const switching = opts.action === "install";
  const oldChannelRoot = join(oldMeta.link_root, "squad", oldMeta.channel);
  const linksToUnlink = [];
  const fileChanges = new Map();
  const conflicts = [];
  const messages = [];
  const preserved = {
    externalServerFiles: new Set(),
    instructionBlocks: new Map(),
    claudePersona: undefined,
    opencodePersona: undefined,
    antigravityPersona: undefined,
    hookEvents: new Set(),
  };

  const ownedOpenCodeLink = oldMeta.opencode !== false && ownsOpenCodeLink(target, oldChannelRoot);
  for (const entry of linkedLayoutEntries(oldChannelRoot, ownedOpenCodeLink)) {
    const abs = safeAncestors(target, entry.rel);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const currentTarget = fs.readlinkSync(abs);
      if (currentTarget === entry.target) {
        linksToUnlink.push({ rel: entry.rel, abs, target: currentTarget });
      } else {
        conflicts.push(`${abs} points to ${currentTarget}, not ${entry.target}`);
      }
    } else {
      conflicts.push(`${abs} is not a managed Squad symlink`);
    }
  }

  // .mcp.json
  const mcpPath = safePath(target, ".mcp.json");
  const mcpBefore = read(mcpPath);
  if (mcpBefore !== null) {
    const mcpCfg = parseJson(mcpBefore, mcpPath);
    const squad = mcpCfg.mcpServers?.squad;
    if (squad !== undefined) {
      if (typeof squad?.env?.SQUAD_PERSONA === "string")
        preserved.claudePersona = squad.env.SQUAD_PERSONA;
      if (Array.isArray(squad?.args) && ownsLinkedLauncher([squad.command, ...squad.args], oldMeta)) {
        removeLinkedServer(mcpCfg.mcpServers, "env", ["command", "args"],
          switching, `${mcpPath}:mcpServers/squad`);
        if (Object.keys(mcpCfg.mcpServers).length === 0)
          delete mcpCfg.mcpServers;
        fileChanges.set(mcpPath, {
          before: mcpBefore,
          content: Object.keys(mcpCfg).length === 0 ? null : json(mcpCfg),
        });
      } else {
        preserved.externalServerFiles.add(mcpPath);
      }
    }
  }

  // opencode.json
  const ocPath = join(target, "opencode.json");
  const inspectOpenCode = oldMeta.opencode !== false || (switching && opts.opencode);
  const ocBefore = inspectOpenCode && fs.lstatSync(ocPath, { throwIfNoEntry: false })?.isFile()
    ? read(safePath(target, "opencode.json")) : null;
  if (ocBefore !== null) {
    let ocCfg = null;
    try {
      ocCfg = parseJson(ocBefore, ocPath);
    } catch {
      messages.push(`preserved ${ocPath} untouched (unparseable)`);
    }
    if (ocCfg && ocCfg.mcp?.squad !== undefined) {
      const squad = ocCfg.mcp.squad;
      if (oldMeta.opencode !== false && ownsLinkedOpenCodeServer(squad, oldMeta)) {
        if (typeof squad.environment?.SQUAD_PERSONA === "string")
          preserved.opencodePersona = squad.environment.SQUAD_PERSONA;
        removeLinkedServer(ocCfg.mcp, "environment", ["type", "command"],
          switching && opts.opencode, `${ocPath}:mcp/squad`);
        if (Object.keys(ocCfg.mcp).length === 0) delete ocCfg.mcp;
        fileChanges.set(ocPath, {
          before: ocBefore,
          content: Object.keys(ocCfg).length === 0 ? null : json(ocCfg),
        });
      } else {
        preserved.externalServerFiles.add(ocPath);
      }
    }
  }

  // .agents/mcp_config.json (Antigravity)
  const agPath = join(target, antigravityConfigRel);
  const inspectAntigravity =
    oldMeta.antigravity !== false || (switching && opts.antigravity);
  const agBefore =
    inspectAntigravity &&
    fs.lstatSync(join(target, ".agents"), { throwIfNoEntry: false })?.isDirectory() &&
    fs.lstatSync(agPath, { throwIfNoEntry: false })?.isFile()
      ? read(safePath(target, antigravityConfigRel))
      : null;
  if (agBefore !== null) {
    let agCfg = null;
    try {
      agCfg = parseJson(agBefore, agPath);
    } catch {
      messages.push(`preserved ${agPath} untouched (unparseable)`);
    }
    if (agCfg && agCfg.mcpServers?.squad !== undefined) {
      const squad = agCfg.mcpServers.squad;
      if (oldMeta.antigravity !== false && ownsLinkedAntigravityServer(squad, oldMeta)) {
        if (typeof squad.env?.SQUAD_PERSONA === "string")
          preserved.antigravityPersona = squad.env.SQUAD_PERSONA;
        removeLinkedAntigravityServer(
          agCfg.mcpServers,
          switching && opts.antigravity,
          `${agPath}:mcpServers/squad`,
        );
        if (Object.keys(agCfg.mcpServers).length === 0) delete agCfg.mcpServers;
        fileChanges.set(agPath, {
          before: agBefore,
          content: Object.keys(agCfg).length === 0 ? null : json(agCfg),
        });
      } else {
        preserved.externalServerFiles.add(agPath);
      }
    }
  }

  // .claude/settings.json
  const settingsPath = safePath(target, ".claude/settings.json");
  const settingsBefore = read(settingsPath);
  if (settingsBefore !== null) {
    const settingsCfg = parseJson(settingsBefore, settingsPath);
    if (object(settingsCfg.hooks)) {
      let changed = false;
      for (const { script, events } of hookSpecs) {
        for (const event of events) {
          const list = settingsCfg.hooks[event];
          if (!Array.isArray(list)) continue;
          const command = linkedHookCommand(oldMeta.link_root, oldMeta.channel, script);
          const matches = hook => hook?.type === "command" && hook.command === command;
          const kept = list.filter(group => {
            if (!Array.isArray(group?.hooks) || !group.hooks.some(matches)) return true;
            preserved.hookEvents.add(event);
            // The copy writer migrates these commands in place and records ownership.
            if (switching) return true;
            changed = true;
            group.hooks = group.hooks.filter(hook => !matches(hook));
            return group.hooks.length > 0;
          });
          if (kept.length === 0 && list.length) delete settingsCfg.hooks[event];
          else settingsCfg.hooks[event] = kept;
        }
      }
      if (changed) {
        if (Object.keys(settingsCfg.hooks).length === 0)
          delete settingsCfg.hooks;
        fileChanges.set(settingsPath, {
          before: settingsBefore,
          content:
            Object.keys(settingsCfg).length === 0 ? null : json(settingsCfg),
        });
      }
    }
  }

  // CLAUDE.md and AGENTS.md
  const knownBlocks = knownSquadBlocks(oldChannelRoot, null);
  const blockConflicts = [];
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    const res = planMarkerBlock(target, name, null, knownBlocks, true);
    if (res.conflict) blockConflicts.push(res.conflict);
    else if (res.next !== res.before) {
      // Transfer the verified block to the copy writer so it can replace it in
      // place, retaining its position and line endings even in a block-only file.
      if (switching)
        preserved.instructionBlocks.set(res.path, {
          kind: "block",
          text: res.existing,
          created: res.next === null,
        });
      else fileChanges.set(res.path, { before: res.before, content: res.next });
    }
  }
  if (blockConflicts.length) throw new Error(blockConflicts.join("\n"));

  // Tracked linked metadata
  const metaPath = safePath(target, LINKED_METADATA_REL);
  const metaBefore = read(metaPath);
  if (metaBefore !== null)
    fileChanges.set(metaPath, { before: metaBefore, content: null });

  return { linksToUnlink, fileChanges, conflicts, messages, preserved };
}

function checkLinkedRemovalReferences(target, removal, copyChanges = []) {
  const finalChanges = new Map([...removal.fileChanges, ...copyChanges]);
  const refs = referenceConflicts(target, finalChanges, {
    files: [LINKED_METADATA_REL],
    directories: removal.linksToUnlink.map(item => item.rel),
  });
  if (refs.length) throw new Error(refs.join("\n"));
}

async function linkedUninstall(opts, oldMeta) {
  if (!opts.dry && opts.global) {
    opts.global = await confirm(
      opts,
      "Remove unchanged Squad global Codex wiring for ALL repositories?",
    );
  }
  const removal = planLinkedUninstall(opts, oldMeta);
  checkLinkedRemovalReferences(opts.target, removal);
  const plan = new Plan(opts);
  plan.changes = removal.fileChanges;
  plan.messages.push(...removal.messages);
  for (const conflict of removal.conflicts) plan.conflict(conflict);
  if (opts.global) {
    const version = fs.readFileSync(join(source, "VERSION"), "utf8").trim();
    await globalScope(plan, opts, version, "unknown");
  }
  const waker = await planWakerRemoval();
  for (const msg of plan.messages) console.log(msg);
  for (const item of removal.linksToUnlink) console.log(`unlink: ${item.abs}`);
  for (const [file, entry] of plan.changes)
    console.log(`${entry.content === null ? "remove" : "update"}: ${file}`);
  if (waker) console.log(`remove waker unit: ${waker.path}`);

  if (opts.dry) {
    console.log("dry-run: no files changed");
  } else {
    const unlinked = [];
    let undoFiles;
    try {
      for (const item of removal.linksToUnlink) {
        safeAncestors(opts.target, item.rel);
        if (fs.readlinkSync(item.abs) !== item.target)
          throw new Error(`link changed during preflight: ${item.abs}`);
        fs.unlinkSync(item.abs);
        unlinked.push(item);
      }
      undoFiles = plan.apply();
      for (const item of unlinked) pruneEmptyParents(opts.target, item.abs);
      waker?.remove();
    } catch (error) {
      const failures = undoFiles ? undoFiles() : [];
      for (const item of unlinked.reverse())
        attemptUndo(failures, () => atomicSymlink(item.abs, item.target));
      throw rollbackFailure(error, failures);
    }
    console.log(
      "removed linked Squad artifacts; link root, room data and machine-wide CLI links remain",
    );
  }
  process.exitCode = plan.conflicts.length ? 1 : 0;
}

function linkedCheck(opts, meta, overrides = {}) {
  const linkRoot = overrides.expectedRoot ?? meta.link_root;
  const channel = overrides.expectedChannel ?? meta.channel;
  const channelRoot = join(linkRoot, "squad", channel);
  // A plain --check follows the recorded layout. An explicit --link checks
  // the layout requested on the command line, including its OpenCode choice.
  const opencode = opts.opencode && (overrides.expectedRoot !== undefined || meta.opencode !== false);
  const antigravity = opts.antigravity && (overrides.expectedRoot !== undefined || meta.antigravity !== false);
  const problems = [];
  if (overrides.expectedRoot !== undefined && opts.opencode && meta.opencode === false)
    problems.push("OpenCode was omitted from the installed layout");
  if (!opts.opencode && hasLinkedOpenCode(opts.target, meta))
    problems.push("the installed OpenCode integration conflicts with --no-opencode");
  if (overrides.expectedRoot !== undefined && opts.antigravity && meta.antigravity === false)
    problems.push("Antigravity was omitted from the installed layout");
  if (!opts.antigravity && hasLinkedAntigravity(opts.target, meta))
    problems.push("the installed Antigravity integration conflicts with --no-antigravity");

  if (!readLinkedMetadata(opts.target))
    problems.push(`missing linked metadata: ${LINKED_METADATA_REL}`);
  else if (meta.link_root !== linkRoot || meta.channel !== channel)
    problems.push(
      `linked metadata targets ${meta.link_root}/squad/${meta.channel}, expected ${channelRoot}`,
    );

  const versionFile = join(channelRoot, "VERSION");
  const layoutFile = join(channelRoot, "layout_version");
  const missing = missingLinkedPayload(channelRoot, opencode);
  if (missing.length) {
    problems.push(
      `linked channel incomplete at ${channelRoot} (missing or unusable: ${missing.join(", ")}); restore with: ${hostRecoveryCommand(linkRoot, channel)}`,
    );
  } else {
    const channelVersion = fs.readFileSync(versionFile, "utf8").trim();
    const channelLayout = Number(fs.readFileSync(layoutFile, "utf8").trim());
    if (meta.layout_version !== channelLayout)
      problems.push(
        `layout_version mismatch: consumer ${meta.layout_version}, channel ${channelLayout}`,
      );
    const cmp = compareSemver(channelVersion, meta.min_version);
    if (cmp === null) problems.push(`invalid version: channel ${channelVersion}, min_version ${meta.min_version}`);
    else if (cmp < 0)
      problems.push(
        `channel version ${channelVersion} is older than min_version ${meta.min_version}`,
      );
    const instructions = read(join(channelRoot, "skills/squad/instructions.md"));
    const knownBlocks = knownSquadBlocks(channelRoot, null);
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      const block = planMarkerBlock(opts.target, name, instructions, knownBlocks, false);
      if (block.conflict) problems.push(block.conflict);
      else if (block.next !== block.before) problems.push(`refresh the installed instruction block in ${name}`);
    }
  }

  for (const entry of linkedLayoutEntries(channelRoot, opencode)) {
    const abs = join(opts.target, entry.rel);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink())
      problems.push(`missing or non-symlink: ${entry.rel}`);
    else if (fs.readlinkSync(abs) !== entry.target)
      problems.push(
        `symlink target differs at ${entry.rel}: ${fs.readlinkSync(abs)} (expected ${entry.target})`,
      );
  }

  const mcpBefore = read(join(opts.target, ".mcp.json"));
  const mcpSquad = mcpBefore ? parseJson(mcpBefore, ".mcp.json").mcpServers?.squad : null;
  const args = linkedMcpArgs(linkRoot, channel);
  if (mcpSquad?.command !== "node" || !equal(mcpSquad.args, args) || mcpSquad.env?.SQUAD_RUNTIME)
    problems.push(`.mcp.json does not wire linked channel ${channelRoot}`);

  const requestedHooks = hookSpecs.filter(spec => opts[spec.label]);
  function checkPersona(file, pin, expected, requiredForHooks = false) {
    if (!expected && !requiredForHooks) return;
    if (typeof pin !== "string" || !pin.trim())
      problems.push(`${file} is missing a SQUAD_PERSONA pin`);
    else if (expected && pin !== expected)
      problems.push(`${file} pins SQUAD_PERSONA to ${pin}, expected ${expected}`);
  }
  checkPersona(".mcp.json", mcpSquad?.env?.SQUAD_PERSONA,
    process.env.SQUAD_CLAUDE_PERSONA, requestedHooks.length > 0);

  if (opencode) {
    const ocText = read(safePath(opts.target, "opencode.json"));
    const server = parseJson(ocText, "opencode.json").mcp?.squad;
    if (server?.type !== "local" || !equal(server.command, ["node", ...args]) || server.environment?.SQUAD_RUNTIME)
      problems.push(`opencode.json does not wire linked channel ${channelRoot}`);
    checkPersona("opencode.json", server?.environment?.SQUAD_PERSONA, process.env.SQUAD_OPENCODE_PERSONA);
  }

  if (antigravity) {
    let agSquad = null;
    try {
      const agText = read(safePath(opts.target, antigravityConfigRel));
      agSquad = parseJson(agText, antigravityConfigRel).mcpServers?.squad;
    } catch {
      agSquad = null;
    }
    const toolsWired =
      object(agSquad?.tools) &&
      ANTIGRAVITY_EAGER_TOOLS.every((name) => agSquad.tools[name]?.eager === true);
    if (
      agSquad?.command !== "node" ||
      !equal(agSquad.args, [linkedLauncherRel]) ||
      agSquad.env?.SQUAD_RUNTIME ||
      typeof agSquad.timeoutSeconds !== "number" ||
      !toolsWired
    )
      problems.push(`${antigravityConfigRel} does not wire linked launcher ${linkedLauncherRel}`);
    checkPersona(
      antigravityConfigRel,
      agSquad?.env?.SQUAD_PERSONA,
      process.env.SQUAD_ANTIGRAVITY_PERSONA,
    );
  }

  if (requestedHooks.length) {
    const path = safePath(opts.target, ".claude/settings.json");
    const settings = parseJson(read(path), path);
    for (const { script, events } of requestedHooks) {
      const command = linkedHookCommand(linkRoot, channel, script);
      for (const event of events) {
        const groups = settings.hooks?.[event];
        const wired = Array.isArray(groups) && groups.some(group =>
          Array.isArray(group?.hooks) && group.hooks.some(hook => hook?.type === "command" && hook.command === command)
        );
        if (!wired)
          problems.push(`.claude/settings.json does not wire ${script} for ${event}`);
      }
    }
  }

  if (problems.length) {
    const hookFlags = requestedHooks.map(({ label }) => ` --${label}`).join("");
    for (const p of problems) console.error(p);
    console.log(
      `attention required; re-link with: bash ${shellQuote(join(source, "install.sh"))} --link=${channel}${opencode ? "" : " --no-opencode"}${antigravity ? "" : " --no-antigravity"}${hookFlags} --root ${shellQuote(linkRoot)} ${shellQuote(opts.target)}`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `current: linked consumer matches ${channelRoot} (layout_version ${meta.layout_version})`,
    );
  }
}

/**
 * Switch an active linked consumer back to copy mode (`linked -> copy`, L7)
 * leaving zero linked symlinks or linked metadata behind, while preserving
 * consumer config (persona, opt-in hooks, sibling files) and rolling back if
 * the copy install fails.
 */
async function switchLinkedToCopy(opts, oldMeta) {
  const removal = planLinkedUninstall(opts, oldMeta);
  if (removal.conflicts.length) {
    for (const conflict of removal.conflicts)
      console.log(`preserved: ${conflict}`);
    if (opts.dry) {
      console.log("dry-run: no files changed");
      process.exitCode = 1;
      return;
    }
    throw new Error(
      "mode switch aborted before writing; resolve the listed conflicts and rerun",
    );
  }

  if (opts.dry) {
    for (const item of removal.linksToUnlink) console.log(`unlink: ${item.abs}`);
    for (const [file, entry] of removal.fileChanges)
      console.log(`${entry.content === null ? "remove" : "update"}: ${file}`);
  }

  const savedFiles = [];
  const unlinked = [];
  const envBackup = {
    claude: process.env.SQUAD_CLAUDE_PERSONA,
    opencode: process.env.SQUAD_OPENCODE_PERSONA,
    antigravity: process.env.SQUAD_ANTIGRAVITY_PERSONA,
  };
  const restore = () => {
    const failures = [];
    for (const old of savedFiles.reverse()) {
      attemptUndo(failures, () => {
        if (old.before === null) fs.rmSync(old.file, { force: true });
        else atomicWrite(old.file, old.before, old.mode);
      });
    }
    for (const item of unlinked.reverse())
      attemptUndo(failures, () => atomicSymlink(item.abs, item.target));
    return failures;
  };
  const applyRemoval = () => {
    // Prompts and runtime checks can run between preflight and application.
    for (const item of removal.linksToUnlink) {
      safeAncestors(opts.target, item.rel);
      if (fs.readlinkSync(item.abs) !== item.target) throw new Error(`link changed during preflight: ${item.abs}`);
    }
    for (const [file, entry] of removal.fileChanges) {
      safePath(opts.target, relative(opts.target, file));
      if (read(file) !== entry.before) throw new Error(`file changed during preflight: ${file}`);
    }
    for (const item of removal.linksToUnlink) {
      fs.unlinkSync(item.abs);
      unlinked.push(item);
    }
    for (const [file, entry] of removal.fileChanges) {
      const oldMode =
        entry.before === null ? 0o644 : fs.statSync(file).mode & 0o777;
      if (entry.content === null) fs.unlinkSync(file);
      else atomicWrite(file, entry.content, oldMode);
      savedFiles.push({ file, before: entry.before, mode: oldMode });
    }
  };
  try {
    // Carry forward consumer persona and opt-in hook selections across the mode switch.
    if (!process.env.SQUAD_CLAUDE_PERSONA && removal.preserved.claudePersona)
      process.env.SQUAD_CLAUDE_PERSONA = removal.preserved.claudePersona;
    if (!process.env.SQUAD_OPENCODE_PERSONA && removal.preserved.opencodePersona)
      process.env.SQUAD_OPENCODE_PERSONA = removal.preserved.opencodePersona;
    if (!process.env.SQUAD_ANTIGRAVITY_PERSONA && removal.preserved.antigravityPersona)
      process.env.SQUAD_ANTIGRAVITY_PERSONA = removal.preserved.antigravityPersona;
    await copyLifecycle(opts, { linkedMeta: oldMeta, removal, applyRemoval });
  } catch (error) {
    throw rollbackFailure(error, restore());
  } finally {
    if (envBackup.claude === undefined) delete process.env.SQUAD_CLAUDE_PERSONA;
    else process.env.SQUAD_CLAUDE_PERSONA = envBackup.claude;
    if (envBackup.opencode === undefined)
      delete process.env.SQUAD_OPENCODE_PERSONA;
    else process.env.SQUAD_OPENCODE_PERSONA = envBackup.opencode;
    if (envBackup.antigravity === undefined)
      delete process.env.SQUAD_ANTIGRAVITY_PERSONA;
    else process.env.SQUAD_ANTIGRAVITY_PERSONA = envBackup.antigravity;
  }
}

function wakerServiceDeps(platform) {
  const deps = { platform, home: process.env.HOME || homedir() };
  if (process.env.SQUAD_WAKER_NO_SERVICE === "1") deps.run = () => ({ status: 0, stdout: "" });
  return deps;
}

// A source-only checkout can unlink a consumer without any built runtime.
// Probe the platform's unit location before loading the service manager helper.
async function planWakerRemoval() {
  const unitFiles = {
    darwin: "Library/LaunchAgents/com.rjwalters.squad-waker.plist",
    linux: ".config/systemd/user/squad-waker.service",
  };
  const relativePath = unitFiles[process.platform];
  if (!relativePath) {
    console.error(`waker: unsupported platform ${process.platform}; unit not removed`);
    return null;
  }
  const deps = wakerServiceDeps(process.platform);
  const path = join(deps.home, relativePath);
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`expected a waker unit file at ${path}`);
  const helper = join(source, "dist/waker-unit.js");
  if (!fs.existsSync(helper))
    throw new Error(`removing the waker unit at ${path} requires ${helper}; rerun uninstall from a built Squad installation`);
  const unit = await import(helper);
  return { path, remove: () => unit.uninstallWakerUnit(deps) };
}

/**
 * Opt-in waker service unit (#175). Only `--waker` ever installs it; `--no-waker`
 * and uninstall remove it. The unit runs this source checkout's built
 * dist/index.js -- the same runtime path install already resolves for the MCP
 * launcher -- and follows the target repo's room. SQUAD_WAKER_NO_SERVICE=1
 * writes/removes the unit file but skips launchctl/systemctl (tests).
 */
async function wakerUnit(opts, transactional = false) {
  if (opts.action === "uninstall" || opts.waker === false) {
    const removal = await planWakerRemoval();
    if (removal?.remove().removed) console.log(`removed waker unit: ${removal.path}`);
    return;
  }
  if (opts.waker !== true) return;
  const unit = await import(join(source, "dist/waker-unit.js"));
  const platform = unit.supportedPlatform();
  if (!platform) {
    console.error(`waker: unsupported platform ${process.platform}; unit not installed`);
    return;
  }
  const deps = wakerServiceDeps(platform);
  const squadDir = join(opts.target, ".squad");
  const spec = {
    node: process.execPath,
    entry: join(source, "dist/index.js"),
    squadDir,
    intervalSeconds: unit.DEFAULT_UNIT_INTERVAL_SECONDS,
    logPath: join(squadDir, "waker", "waker.log"),
  };
  const dirs = [];
  const path = unit.wakerUnitPath(platform, deps.home);
  let previous;
  let r;
  try {
    if (transactional) {
      previous = read(path);
      ensureParent(path, dirs);
      ensureParent(spec.logPath, dirs);
    }
    r = unit.installWakerUnit(spec, deps);
    if (transactional && r.error) throw new Error(`waker: ${r.error}`);
  } catch (error) {
    if (transactional) {
      // A service manager can reject the unit after the file was written.
      if (previous !== undefined && read(path) !== previous) {
        if (previous === null) unit.uninstallWakerUnit(deps);
        else atomicWrite(path, previous, fs.statSync(path).mode & 0o777);
      }
      removeCreatedDirs(dirs);
    }
    throw error;
  }
  console.log(`waker unit ${r.action}: ${r.path}`);
  if (r.error) {
    console.error(`waker: ${r.error}`);
    process.exitCode = 1;
  }
}

/**
 * Run `squad heal` once after an actual install/update (#132), so updating
 * squad clears `.squad/` rooms that earlier versions left untracked in sibling
 * checkouts that squad may never run in again. Same bounded scan as the
 * command: the root's own room and each immediate child's, no recursion. Root
 * is the parent of this source checkout, or SQUAD_HEAL_ROOT when set.
 *
 * Only ever reached after plan.apply() on install (never for --check,
 * --dry-run or uninstall), and after the runtime availability check passed.
 * A failure is a warning, not a rollback: the adapters installed fine, and
 * the rooms named here can be healed later with the printed command.
 */
function healDormantRooms() {
  const root = process.env.SQUAD_HEAL_ROOT || dirname(source);
  const cli = join(source, "dist/index.js");
  const result = spawnSync(process.execPath, [cli, "heal", "--root", root], {
    cwd: source,
    encoding: "utf8",
  });
  const out = (result.stdout || "").split("\n");
  // Writes and the count; already-ignored rooms are routine and stay quiet.
  for (const line of out)
    if (/^(wrote: |heal: \d)/.test(line)) console.log(line);
  if (result.status !== 0) {
    const failed = out.filter((line) => line.startsWith("FAILED: "));
    const detail = failed.length
      ? failed
      : [(result.stderr || result.error?.message || "").trim()].filter(Boolean);
    console.error(
      [
        "warning: room healing did not finish; installation itself succeeded",
        ...detail.map((line) => `  ${line}`),
        `  rerun after fixing: node ${shellQuote(cli)} heal --root ${shellQuote(root)}`,
      ].join("\n"),
    );
  }
}

/**
 * Own one managed entry per (event, command) in .claude/settings.json.
 *
 * `specs` is `{ event, command, fragment, requested }[]`; several specs share
 * one settings.json, so this makes a single plan change from a single parse —
 * two independently-read copies of the file would each plan a write and the
 * last one would silently drop the other's entry. Returns a Map of
 * `fragment -> true` when some *surviving* hook entry still invokes that
 * command, which is what keeps the script file installed through uninstall.
 *
 * Receipts record which containers this installer created (`created` for the
 * file, `createdHooks` for `hooks`, `createdEvent` for the event's array) so
 * removal can unwind exactly as much as it built. `createdStop` is the legacy
 * spelling of `createdEvent` from when `Stop` was the only wired event.
 */
function hookSettings(scope, specs) {
  const rel = ".claude/settings.json",
    path = scope.plan.path(scope.root, rel),
    text = scope.plan.read(path);
  const cfg = parseJson(text, path);
  const removing = scope.plan.opts.action === "uninstall";
  const retained = new Map();
  const entries = specs.map((spec) => ({
    ...spec,
    prior: scope.old.fragments?.[spec.fragment],
  }));
  for (const spec of entries)
    if (spec.prior && (spec.prior.kind !== "hook" || !object(spec.prior.entry)))
      throw new Error("invalid hook receipt");
  if (entries.every((spec) => !spec.requested && !spec.prior)) return retained;
  if (cfg.hooks !== undefined && !object(cfg.hooks))
    throw new Error("settings.hooks must be an object");
  for (const { event } of entries)
    if (cfg.hooks?.[event] !== undefined && !Array.isArray(cfg.hooks[event]))
      throw new Error(`settings.hooks.${event} must be an array`);
  const createdFile = text === null;
  const createdHooks = cfg.hooks === undefined;
  const createdEvent = new Map(
    entries.map(({ event }) => [event, cfg.hooks?.[event] === undefined]),
  );
  let changed = false;
  for (const spec of entries) {
    const live = cfg.hooks?.[spec.event];
    const list = live ?? [];
    const invoked = () =>
      (cfg.hooks?.[spec.event] ?? []).some((entry) =>
        entry.hooks?.some((h) => h.command === spec.command),
      );
    const desired = {
      matcher: "",
      hooks: [{ type: "command", command: spec.command }],
    };
    const matching = list.findIndex((entry) => equal(entry, spec.prior?.entry));
    if (spec.prior && matching === -1) {
      scope.plan.conflict(
        `${path}: managed ${spec.event} hook was customized or removed`,
      );
      scope.next.fragments[spec.fragment] = spec.prior;
      retained.set(spec.fragment, true);
      continue;
    }
    if (removing) {
      if (spec.prior) {
        live.splice(matching, 1);
        changed = true;
        if (!live.length && (spec.prior.createdEvent ?? spec.prior.createdStop))
          delete cfg.hooks[spec.event];
      }
      retained.set(spec.fragment, invoked());
      continue;
    }
    if (spec.prior) {
      scope.next.fragments[spec.fragment] = spec.prior;
      continue;
    }
    if (!spec.requested) continue;
    const migrated = spec.linkedCommand
      ? replaceHookCommands(list, [spec.linkedCommand], spec.command)
      : [];
    if (migrated.length) {
      changed = true;
      // A default group can transfer its ownership to the copy receipt.
      // Customized groups retain their own settings and keep the script in use.
      if (!migrated.some(group => equal(group, desired))) continue;
    } else if (invoked()) {
      scope.plan.note(`preserved external ${spec.event} hook: ${path}`);
      continue;
    } else {
      cfg.hooks ??= {};
      cfg.hooks[spec.event] ??= [];
      cfg.hooks[spec.event].push(desired);
      changed = true;
    }
    scope.next.fragments[spec.fragment] = {
      kind: "hook",
      entry: desired,
      created: createdFile || migrated.length > 0,
      createdHooks: createdHooks || migrated.length > 0,
      createdEvent: createdEvent.get(spec.event) || migrated.length > 0,
    };
  }
  if (
    removing &&
    cfg.hooks &&
    !Object.keys(cfg.hooks).length &&
    entries.some((spec) => spec.prior?.createdHooks)
  ) {
    delete cfg.hooks;
    changed = true;
  }
  if (changed)
    scope.plan.change(
      path,
      removing &&
        !Object.keys(cfg).length &&
        entries.some((spec) => spec.prior?.created)
        ? null
        : json(cfg),
    );
  return retained;
}
/**
 * Repo-scoped opencode MCP wiring: a `mcp.squad` entry merged into
 * opencode.json through the same field-ownership machinery as .mcp.json, so
 * unrelated user keys survive install and uninstall. Schema checked against
 * https://opencode.ai/config.json: {type:"local", command:[...], environment:{}}.
 * An opencode.jsonc (comments) or unparseable opencode.json is never rewritten.
 */
function sameRealPath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}
function opencodeConfig(scope, plan, opts, on, launcherRel, portableRuntime) {
  const rel = "opencode.json";
  const prior = scope.old.fragments?.[rel];
  if (!on && opts.action !== "uninstall") {
    if (prior) scope.next.fragments[rel] = prior;
    return;
  }
  const text = plan.read(plan.path(opts.target, rel));
  let existing = null;
  let skip = null;
  if (text === null && plan.read(plan.path(opts.target, "opencode.jsonc")) !== null)
    skip = "opencode.jsonc";
  else {
    try {
      existing = parseJson(text, rel);
    } catch {
      skip = rel;
    }
  }
  if (skip) {
    const runtimeEnv = portableRuntime
      ? `, "SQUAD_RUNTIME": "${portableRuntime}"`
      : "";
    plan.note(
      `preserved ${skip} untouched (comments/unparseable); add the squad MCP server manually: "mcp": {"squad": {"type": "local", "command": ["node", "${launcherRel}"], "environment": {"SQUAD_DIR": ".squad"${runtimeEnv}}}}`,
    );
    if (prior) scope.next.fragments[rel] = prior;
    return;
  }
  const fields = {
    $schema: "https://opencode.ai/config.json",
    "mcp/squad/type": "local",
    "mcp/squad/command": ["node", launcherRel],
    "mcp/squad/environment/SQUAD_DIR": ".squad",
    "mcp/squad/environment/SQUAD_RUNTIME": portableRuntime,
  };
  const pinKey = "mcp/squad/environment/SQUAD_PERSONA";
  const pin = process.env.SQUAD_OPENCODE_PERSONA || prior?.values?.[pinKey]?.installed;
  if (pin) fields[pinKey] = pin;
  // A squad server the user defined themselves is never adopted or completed.
  const external =
    existing.mcp?.squad?.command !== undefined &&
    !prior?.values?.["mcp/squad/command"];
  scope.jsonFields(
    rel,
    fields,
    external
      ? ["mcp/squad/type", "mcp/squad/command", "mcp/squad/environment/SQUAD_RUNTIME"]
      : [],
  );
}
function antigravityConfig(
  scope,
  plan,
  opts,
  on,
  launcherRel,
  portableRuntime,
  runtimePath,
  removal,
) {
  const rel = antigravityConfigRel;
  const prior = scope.old.fragments?.[rel];
  if (!on && opts.action !== "uninstall") {
    if (prior) scope.next.fragments[rel] = prior;
    return;
  }
  const path = plan.path(opts.target, rel);
  const text = plan.read(path);
  let existing = null;
  try {
    existing = parseJson(text, rel);
  } catch {
    const runtimeEnv = portableRuntime
      ? `, "SQUAD_RUNTIME": ${JSON.stringify(portableRuntime)}`
      : "";
    plan.note(
      `preserved ${rel} untouched (comments/unparseable); add the squad MCP server manually: "mcpServers": {"squad": {"command": "node", "args": [${JSON.stringify(launcherRel)}], "env": {"SQUAD_DIR": ".squad"${runtimeEnv}}}}`,
    );
    if (prior) scope.next.fragments[rel] = prior;
    return;
  }
  const existingServer = existing.mcpServers?.squad;
  const external =
    removal?.preserved.externalServerFiles.has(path) ||
    ((existingServer?.command !== undefined ||
      existingServer?.args !== undefined) &&
      !prior?.values?.["mcpServers/squad/command"] &&
      !prior?.values?.["mcpServers/squad/args"]);
  if (external && !prior) {
    plan.note(`preserved external launcher: ${path}:mcpServers/squad`);
    return;
  }
  const fields = {
    "mcpServers/squad/command": "node",
    "mcpServers/squad/args": [launcherRel],
    "mcpServers/squad/env/SQUAD_DIR": ".squad",
    "mcpServers/squad/env/SQUAD_RUNTIME": portableRuntime,
    "mcpServers/squad/timeoutSeconds": ANTIGRAVITY_TIMEOUT_SECONDS,
  };
  for (const name of ANTIGRAVITY_EAGER_TOOLS)
    fields[`mcpServers/squad/tools/${name}/eager`] = true;
  const pinKey = "mcpServers/squad/env/SQUAD_PERSONA";
  const pin =
    process.env.SQUAD_ANTIGRAVITY_PERSONA ||
    prior?.values?.[pinKey]?.installed;
  if (pin) fields[pinKey] = pin;
  const launcherKeys = ["mcpServers/squad/command", "mcpServers/squad/args"];
  const launcherFields = [...launcherKeys, "mcpServers/squad/env/SQUAD_RUNTIME"];
  const changedLauncher =
    opts.action === "uninstall" &&
    launcherKeys.some(
      (key) =>
        prior?.values?.[key] &&
        !equal(
          existingServer?.[key.split("/").at(-1)],
          prior.values[key].installed,
        ),
    );
  const equivalentPaths = [];
  if (
    existingServer?.command === "node" &&
    Array.isArray(existingServer.args) &&
    existingServer.args.length === 1 &&
    typeof existingServer.args[0] === "string" &&
    resolve(opts.target, existingServer.args[0]) === join(opts.target, launcherRel)
  )
    equivalentPaths.push("mcpServers/squad/args");
  if (
    typeof existingServer?.env?.SQUAD_RUNTIME === "string" &&
    resolve(opts.target, existingServer.env.SQUAD_RUNTIME) === runtimePath
  )
    equivalentPaths.push("mcpServers/squad/env/SQUAD_RUNTIME");
  if (
    typeof existingServer?.env?.SQUAD_DIR === "string" &&
    resolve(opts.target, existingServer.env.SQUAD_DIR) === join(opts.target, ".squad")
  )
    equivalentPaths.push("mcpServers/squad/env/SQUAD_DIR");
  scope.jsonFields(
    rel,
    fields,
    external ? launcherFields : [],
    changedLauncher ? launcherFields : [],
    equivalentPaths,
  );
}
function gitignore(scope) {
  const rel = ".gitignore",
    path = scope.plan.path(scope.root, rel),
    text = scope.plan.read(path),
    current = text ?? "";
  const entries = [".squad/", localReceipt];
  // Keep ignores when removing: the room survives, as may customized receipts.
  // No user-owned lines are ever deleted.
  if (scope.plan.opts.action === "uninstall") return;
  let next = current;
  for (const line of entries)
    if (!next.split(/\r?\n/).includes(line))
      next += (next && !next.endsWith("\n") ? "\n" : "") + line + "\n";
  scope.plan.change(path, next);
}
async function globalScope(plan, opts, version, commit) {
  let parseToml;
  opts.codexHome = safeGlobalRoot(opts.codexHome);
  try {
    ({ parse: parseToml } = await import("smol-toml"));
  } catch {
    throw new Error(
      `installer dependency missing; run CI=true pnpm install --frozen-lockfile in ${source}, then rerun (no target files changed)`,
    );
  }
  const artifacts = new Map(
    workflows.map((name) => [
      `prompts/squad-${name}.md`,
      fs.readFileSync(join(source, `codex/prompts/squad-${name}.md`), "utf8"),
    ]),
  );
  const scope = new Scope(
    plan,
    opts.codexHome,
    globalReceipt,
    new Set(artifacts.keys()),
  );
  for (const [rel, body] of artifacts) scope.file(rel, body);
  const rel = "config.toml",
    path = safePath(scope.root, rel),
    text = read(path),
    config = parseToml(text ?? "");
  const prior = scope.old.fragments?.[rel];
  const begin = "# BEGIN SQUAD MCP",
    end = "# END SQUAD MCP";
  const pin = process.env.SQUAD_CODEX_PERSONA;
  const body = `[mcp_servers.squad]\ncommand = "node"\nargs = [${JSON.stringify(join(source, "dist/index.js"))}]\nenv = ${pin ? `{ SQUAD_PERSONA = ${JSON.stringify(pin)} }` : "{}"}\n`;
  const server = config.mcp_servers?.squad;
  if (prior) {
    // Refresh an owned block without overwriting its installed pin when the
    // caller omitted SQUAD_CODEX_PERSONA. All user block edits are preserved.
    const oldConfig = parseToml(prior.text ?? "");
    const existingPin = oldConfig.mcp_servers?.squad?.env?.SQUAD_PERSONA;
    const desired =
      !pin && existingPin
        ? body.replace(
            "env = {}",
            `env = { SQUAD_PERSONA = ${JSON.stringify(existingPin)} }`,
          )
        : body;
    scope.block(rel, begin, end, desired);
  } else if (server !== undefined) {
    plan.note(`preserved external Codex squad configuration: ${path}`);
    if (opts.check)
      plan.attention.push(
        `unmanaged Codex registration: ${path}; verify its launcher separately (existing configuration is never adopted automatically)`,
      );
  } else {
    // A marker block with no parsed squad server is malformed ownership state.
    if ((text ?? "").includes(begin) || (text ?? "").includes(end))
      throw new Error(
        `unmanaged Codex markers without a Squad server: ${path}`,
      );
    if (opts.action === "install") scope.block(rel, begin, end, body);
  }
  if (opts.check && server) {
    if (
      server.command === "node" &&
      Array.isArray(server.args) &&
      typeof server.args[0] === "string"
    ) {
      if (!isAbsolute(server.args[0])) {
        plan.attention.push(
          `relative global Codex runtime path depends on each project's working directory; verify separately: ${server.args[0]}`,
        );
      } else {
        if (!fs.existsSync(server.args[0]))
          plan.attention.push(`broken Codex runtime path: ${server.args[0]}`);
        if (server.args[0] !== join(source, "dist/index.js"))
          plan.attention.push(
            `stale/different Codex runtime source: ${server.args[0]}`,
          );
      }
    } else
      plan.attention.push(
        `custom Codex launcher requires operator verification: ${path}`,
      );
  }
  const plannedConfig = plan.changes.get(path);
  if (plannedConfig?.content !== null && plannedConfig?.content !== undefined)
    parseToml(plannedConfig.content);
  scope.finish(version, commit);
}
async function confirm(opts, question) {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) {
    console.log(`skipped: ${question} (use -y)`);
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}
main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
