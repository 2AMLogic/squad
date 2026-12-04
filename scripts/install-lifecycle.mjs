import * as fs from "node:fs";
import { resolve, dirname, join, relative, sep, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
let parseToml;

// SQUAD_SOURCE keeps the stable `current` symlink of a release install (#168):
// Node resolves symlinks for the main module, so import.meta.url alone would
// record the versioned directory in every written MCP config.
const source = (
  process.env.SQUAD_SOURCE || fileURLToPath(new URL("../", import.meta.url))
).replace(/\/$/, "");
const workflows = ["join", "wait", "goals", "card", "clear", "fanout", "steward"];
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
// host-install.sh owns it. The rest of this file is the consumer install.
const HOST_OPTIONS = [
  "--host",
  "--root",
  "--channel",
  "--activate",
  "--list",
  "--prune",
];
const SHARED_OPTIONS = ["-y", "--dry-run", "-h", "--help"];

function options() {
  const [action, ...args] = process.argv.slice(2);
  const opts = {
    action,
    target: ".",
    codex: true,
    opencode: true,
    link: true,
    global: false,
    yes: false,
    check: false,
    dry: false,
    reentry: false,
    inbox: false,
    waker: undefined,
    host: null,
  };
  const positionals = [];
  let hostSeen = false;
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
    else if (arg === "--no-link") opts.link = false;
    else if (arg === "--global") opts.global = true;
    else if (arg === "--check") opts.check = true;
    else if (arg === "--dry-run") opts.dry = true;
    else if (arg === "--reentry") opts.reentry = true;
    else if (arg === "--no-reentry") opts.reentry = false;
    else if (arg === "--inbox") opts.inbox = true;
    else if (arg === "--no-inbox") opts.inbox = false;
    else if (arg === "--waker") opts.waker = true;
    else if (arg === "--no-waker") opts.waker = false;
    else if (HOST_OPTIONS.includes(arg)) {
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
Install/update copies canonical workflows for Claude, Codex and opencode. Modified or
unowned files are preserved and reported; resolve conflicts and rerun.
  -y              accept optional machine-wide Codex registration / npm link
  --no-codex      skip ALL global setup
  --no-opencode   skip repo-scoped opencode wiring (opencode.json + .opencode/commands)
  --no-link       skip the optional npm link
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
    --root <dir>    link root (default /opt/2amlogic)
    --channel <n>   also point channel <n> at the installed version
    --activate <v>  with --channel <n>: point channel <n> at version <v> instead
    --list          print installed versions and the channels pointing at them
    --prune [v...]  remove version trees no channel points at
  --check         read-only status against this source; nonzero means attention
  --dry-run       preflight and print planned changes without writing
  --global        uninstall only: also remove owned global Codex artifacts
Global Codex home: CODEX_HOME, or ~/.codex. Repo uninstall leaves globals alone.
Runtime stays in this checkout; build it and rerun install to refresh adapters.
Local metadata: each installed runtime skill directory. Global receipt: .squad-install.json.
CLI npm links are machine-wide and are never removed by repo uninstall.
An actual install/update also runs 'squad heal' once over the parent of this
source checkout (SQUAD_HEAL_ROOT overrides it), so rooms earlier versions left
untracked get a local .git/info/exclude entry. --check, --dry-run and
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
    if (opts.host.prune) opts.host.versions = positionals;
    else if (positionals.length)
      throw new Error("--host takes no consumer argument; the link root is --root");
    return opts;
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
function safePath(root, rel) {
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
  constructor(opts) {
    this.opts = opts;
    this.changes = new Map();
    this.messages = [];
    this.conflicts = [];
    this.attention = [];
  }
  note(message) {
    this.messages.push(message);
  }
  conflict(message) {
    this.conflicts.push(message);
    this.note(`preserved: ${message}`);
  }
  change(file, content, mode) {
    const before = read(file);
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
    try {
      for (const [file, entry] of this.changes) {
        const oldMode =
          entry.before === null ? 0o644 : fs.statSync(file).mode & 0o777;
        applied.push({ file, before: entry.before, mode: oldMode });
        if (entry.content === null) fs.unlinkSync(file);
        else atomicWrite(file, entry.content, entry.mode ?? oldMode);
      }
    } catch (error) {
      for (const old of applied.reverse()) {
        if (old.before === null) fs.rmSync(old.file, { force: true });
        else atomicWrite(old.file, old.before, old.mode);
      }
      throw error;
    }
    if (this.opts.action === "uninstall") {
      const dirs = [...this.changes.keys()].flatMap((file) => {
        const root = file.startsWith(this.opts.target + sep)
          ? this.opts.target
          : this.opts.codexHome;
        const result = [];
        for (
          let p = dirname(file);
          p !== root && p.startsWith(root + sep);
          p = dirname(p)
        )
          result.push(p);
        return result;
      });
      for (const dir of [...new Set(dirs)].sort(
        (a, b) => b.length - a.length,
      )) {
        try {
          fs.rmdirSync(dir);
        } catch (e) {
          if (!["ENOTEMPTY", "ENOENT"].includes(e.code)) throw e;
        }
      }
    }
  }
}
function atomicWrite(file, content, mode) {
  fs.mkdirSync(dirname(file), { recursive: true });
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
    const file = safePath(root, receiptRel),
      text = read(file);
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
        else safePath(root, rel);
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
    const path = safePath(this.root, rel),
      current = read(path),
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
    const path = safePath(this.root, rel),
      original = read(path),
      current = original ?? "";
    const starts = [...current.matchAll(new RegExp(escapeRe(begin), "g"))],
      ends = [...current.matchAll(new RegExp(escapeRe(end), "g"))];
    if (
      starts.length !== ends.length ||
      starts.length > 1 ||
      (starts.length && starts[0].index > ends[0].index)
    )
      throw new Error(`malformed or duplicate markers: ${path}`);
    const existing = starts.length
      ? current.slice(starts[0].index, ends[0].index + end.length)
      : null;
    const wrap = (text) => `${begin}\n${text.trimEnd()}\n${end}`;
    const desired = wrap(body);
    const alternates = alternateBodies.map(wrap);
    const old = this.old.fragments?.[rel];
    if (old && (old.kind !== "block" || typeof old.text !== "string"))
      throw new Error(`invalid block receipt: ${rel}`);
    const removing = this.plan.opts.action === "uninstall";
    // Hash adoption is scoped to the two Squad Markdown instruction blocks:
    // the marker blocks in config.toml or other files are never adopted by
    // hash, even when their bytes match a past release's text.
    const legacyBlock =
      !old &&
      ["CLAUDE.md", "AGENTS.md"].includes(rel) &&
      existing !== null &&
      (legacy.blocks.includes(hash(existing)) ||
        alternates.includes(existing));
    if (
      existing !== null &&
      existing !== old?.text &&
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
        let after = current.slice(starts[0].index + existing.length);
        if (after.startsWith("\n")) after = after.slice(1);
        const content = current.slice(0, starts[0].index) + after;
        this.plan.change(path, content || (old.created ? null : ""));
      }
    } else {
      const content =
        existing === null
          ? current +
            (current && !current.endsWith("\n") ? "\n" : "") +
            desired +
            "\n"
          : current.replace(existing, desired);
      this.plan.change(path, content);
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
    const path = safePath(this.root, rel),
      text = read(path),
      cfg = parseJson(text, path),
      prior = this.old.fragments?.[rel];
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
    const path = safePath(this.root, this.receiptRel);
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

async function main() {
  const opts = options();
  if (opts.host) return hostInstall(opts);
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
  if ((opts.action === "install" && opts.codex) || opts.global) {
    opts.codexHome = safeGlobalRoot(opts.codexHome);
    try {
      ({ parse: parseToml } = await import("smol-toml"));
    } catch {
      throw new Error(
        `installer dependency missing; run CI=true pnpm install --frozen-lockfile in ${source}, then rerun (no target files changed)`,
      );
    }
  }
  const plan = new Plan(opts);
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
  if (
    opts.action === "install" &&
    !process.env.SQUAD_DEV &&
    fs.existsSync(join(source, ".git"))
  )
    plan.note(
      "note: installing from a development clone; agents' squad MCP will break when it is cleaned or switched. Use scripts/release-install.sh and install from its 'current' path (SQUAD_DEV=1 silences this)",
    );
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
  // opencode commands. `--no-opencode` only stops adding/updating them: files
  // an earlier install already owns stay owned (like --no-reentry); uninstall
  // always removes them.
  const opencodeRels = workflows.map((n) => `.opencode/commands/squad-${n}.md`);
  const opencodeOn = opts.opencode || opts.action === "uninstall";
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
  const launcherRel = ".claude/hooks/squad-mcp.mjs";
  artifacts.set(
    launcherRel,
    fs.readFileSync(join(source, "hooks/squad-mcp.mjs"), "utf8"),
  );
  const hookRel = ".claude/hooks/squad-reentry.sh";
  const inboxRel = ".claude/hooks/squad-inbox.sh";
  const allowed = new Set([...artifacts.keys(), ...opencodeRels, ...metaPaths, hookRel, inboxRel]);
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
    const tracked = read(safePath(opts.target, metaPaths[0]));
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
          const copy = read(safePath(opts.target, rel));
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
  const launcherPath = join(opts.target, launcherRel);
  const fields = {
    "mcpServers/squad/command": "node",
    "mcpServers/squad/args": [launcherRel],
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
  const beforeMcp = parseJson(
    read(safePath(opts.target, ".mcp.json")),
    ".mcp.json",
  );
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
  const externalLauncher =
    !legacyLauncher &&
    (beforeMcp.mcpServers?.squad?.command !== undefined ||
      beforeMcp.mcpServers?.squad?.args !== undefined) &&
    !previousLauncher?.["mcpServers/squad/command"] &&
    !previousLauncher?.["mcpServers/squad/args"];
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
  opencodeConfig(scope, plan, opts, opencodeOn, launcherRel, portableRuntime);
  for (const flag of ["reentry", "inbox"])
    if (
      opts[flag] &&
      cfg.mcpServers?.squad?.env?.SQUAD_PERSONA !==
        process.env.SQUAD_CLAUDE_PERSONA
    )
      throw new Error(
        `--${flag} persona conflicts with preserved MCP configuration`,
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
  const hooks = [
    {
      rel: hookRel,
      source: "hooks/squad-reentry.sh",
      label: "reentry",
      events: ["Stop"],
      requested: opts.reentry || Boolean(scope.old.files?.[hookRel]),
    },
    {
      rel: inboxRel,
      source: "hooks/squad-inbox.sh",
      label: "inbox",
      events: ["PostToolUse", "UserPromptSubmit"],
      requested: opts.inbox || Boolean(scope.old.files?.[inboxRel]),
    },
  ];
  // Custom MCP launchers own their environment. Keep the source for their
  // copied hooks in the consumer's private receipt, with the same relocation
  // rules as a managed launcher. Release installs use the per-user default.
  if (externalLauncher && portableRuntime && hooks.some((hook) => hook.requested))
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
        // Receipt key: the legacy reentry receipt is keyed by the bare file so
        // existing installations keep their ownership record.
        fragment:
          hook.label === "reentry"
            ? ".claude/settings.json"
            : `.claude/settings.json#${event}`,
        requested: hook.requested,
      })),
    ),
  );
  for (const hook of hooks) {
    if (!hook.requested) continue;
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
    scope.file(hook.rel, fs.readFileSync(join(source, hook.source), "utf8"), 0o755);
  }
  gitignore(scope);
  const metadata = {
    package: "@rjwalters/squad",
    version,
    commit,
    layout_version: 2,
    artifacts: Object.fromEntries(
      [...artifacts].map(([rel, body]) => [rel, hash(body)]),
    ),
  };
  for (const rel of selectedMetaPaths) {
    // v1 metadata is recognized, but does not confer ownership on payloads.
    const file = safePath(opts.target, rel),
      existing = read(file);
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
    scope.file(rel, json(metadata));
  }
  scope.finish(version, commit);
  if ((opts.action === "install" && opts.codex) || opts.global)
    globalScope(plan, opts, version, commit);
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
  plan.apply();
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
  await wakerUnit(opts);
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

/**
 * Opt-in waker service unit (#175). Only `--waker` ever installs it; `--no-waker`
 * and uninstall remove it. The unit runs this source checkout's built
 * dist/index.js -- the same runtime path install already resolves for the MCP
 * launcher -- and follows the target repo's room. SQUAD_WAKER_NO_SERVICE=1
 * writes/removes the unit file but skips launchctl/systemctl (tests).
 */
async function wakerUnit(opts) {
  const removing = opts.action === "uninstall" || opts.waker === false;
  if (!removing && opts.waker !== true) return;
  const unit = await import(join(source, "dist/waker-unit.js"));
  const platform = unit.supportedPlatform();
  if (!platform) {
    console.error(`waker: unsupported platform ${process.platform}; unit not ${removing ? "removed" : "installed"}`);
    return;
  }
  const deps = { platform, home: process.env.HOME || undefined };
  if (process.env.SQUAD_WAKER_NO_SERVICE === "1") deps.run = () => ({ status: 0, stdout: "" });
  if (removing) {
    const r = unit.uninstallWakerUnit(deps);
    if (r.removed) console.log(`removed waker unit: ${r.path}`);
    return;
  }
  const squadDir = join(opts.target, ".squad");
  const r = unit.installWakerUnit(
    {
      node: process.execPath,
      entry: join(source, "dist/index.js"),
      squadDir,
      intervalSeconds: unit.DEFAULT_UNIT_INTERVAL_SECONDS,
      logPath: join(squadDir, "waker", "waker.log"),
    },
    deps,
  );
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
    path = safePath(scope.root, rel),
    text = read(path);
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
    if (spec.prior) scope.next.fragments[spec.fragment] = spec.prior;
    else if (!spec.requested) continue;
    else if (invoked())
      scope.plan.note(`preserved external ${spec.event} hook: ${path}`);
    else {
      cfg.hooks ??= {};
      cfg.hooks[spec.event] ??= [];
      cfg.hooks[spec.event].push(desired);
      changed = true;
      scope.next.fragments[spec.fragment] = {
        kind: "hook",
        entry: desired,
        created: createdFile,
        createdHooks,
        createdEvent: createdEvent.get(spec.event),
      };
    }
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
  const text = read(safePath(opts.target, rel));
  let existing = null;
  let skip = null;
  if (text === null && read(safePath(opts.target, "opencode.jsonc")) !== null)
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
function gitignore(scope) {
  const rel = ".gitignore",
    path = safePath(scope.root, rel),
    text = read(path),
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
function globalScope(plan, opts, version, commit) {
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
