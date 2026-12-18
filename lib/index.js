// src/index.ts
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";

// src/git.ts
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
var GitError = class extends Error {
  /** What git printed, trimmed, for a model or a person to act on. */
  output;
  constructor(message, output) {
    super(message);
    this.name = "GitError";
    this.output = output;
  }
};
var TIMEOUT_MS = 6e4;
var FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: "dsh-projects",
  GIT_AUTHOR_EMAIL: "dsh-projects@localhost",
  GIT_COMMITTER_NAME: "dsh-projects",
  GIT_COMMITTER_EMAIL: "dsh-projects@localhost"
};
function run(cwd, args, env) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
      // Never open an editor or a credential prompt from the Host process.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no", ...env }
    }).trim();
  } catch (error) {
    const failure2 = error;
    const output = `${failure2.stdout ?? ""}
${failure2.stderr ?? ""}`.trim();
    throw new GitError(`git ${args[0]} failed`, output === "" ? failure2.message ?? "" : output);
  }
}
function tryRun(cwd, args) {
  try {
    return run(cwd, args);
  } catch {
    return void 0;
  }
}
function identity(cwd) {
  return tryRun(cwd, ["config", "user.email"]) === void 0 || tryRun(cwd, ["config", "user.name"]) === void 0 ? FALLBACK_IDENTITY : void 0;
}
function canIsolate(cwd) {
  const top = tryRun(cwd, ["rev-parse", "--show-toplevel"]);
  if (top === void 0) return false;
  if (tryRun(cwd, ["rev-parse", "--show-prefix"]) !== "") return false;
  return tryRun(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) !== void 0;
}
function initRepository(cwd) {
  run(cwd, ["init", "--quiet", "--initial-branch=main"]);
  run(cwd, ["commit", "--quiet", "--allow-empty", "-m", "Start project"], identity(cwd));
}
var BYPRODUCTS = ["__pycache__/", "*.pyc", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", "node_modules/", ".venv/", "venv/", ".DS_Store", "*.swp"];
var EXCLUDE_MARK = "# dsh-projects: not committed by thread checkpoints";
function excludeByproducts(repository) {
  const common = run(repository, ["rev-parse", "--git-common-dir"]);
  const file = join(isAbsolute(common) ? common : join(repository, common), "info", "exclude");
  let existing = "";
  try {
    existing = readFileSync(file, "utf8");
  } catch {
  }
  if (existing.includes(EXCLUDE_MARK)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${EXCLUDE_MARK}
${BYPRODUCTS.join("\n")}
`);
}
function head(cwd) {
  return run(cwd, ["rev-parse", "HEAD"]);
}
function addWorktree(repository, path, branch) {
  mkdirSync(dirname(path), { recursive: true });
  excludeByproducts(repository);
  tryRun(repository, ["worktree", "prune"]);
  let name2 = branch;
  for (let n = 2; tryRun(repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${name2}`]) !== void 0; n += 1) name2 = `${branch}-${n}`;
  run(repository, ["worktree", "add", "--quiet", "-b", name2, path, "HEAD"]);
  return { base: head(path), branch: name2 };
}
function checkpoint(worktree, message) {
  run(worktree, ["add", "--all"]);
  const dirty = tryRun(worktree, ["diff", "--cached", "--quiet"]) === void 0;
  const merging = tryRun(worktree, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) !== void 0;
  if (dirty || merging) run(worktree, ["commit", "--quiet", "--no-verify", "-m", message], identity(worktree));
  return { head: head(worktree), committed: dirty || merging };
}
function conflicts(worktree) {
  const out = tryRun(worktree, ["diff", "--name-only", "--diff-filter=U"]) ?? "";
  return out === "" ? [] : out.split("\n");
}
function ahead(cwd, ref) {
  return Number(tryRun(cwd, ["rev-list", "--count", `HEAD..${ref}`]) ?? "0");
}
function mergeBranch(repository, branch, message) {
  try {
    run(repository, ["merge", "--no-ff", "--no-edit", "-m", message, branch], identity(repository));
  } catch (error) {
    const files = conflicts(repository);
    tryRun(repository, ["merge", "--abort"]);
    if (error instanceof GitError && files.length > 0) {
      throw new GitError("merge conflict", `Conflicting files: ${files.join(", ")}`);
    }
    throw error;
  }
  return head(repository);
}
function mergeInto(worktree, ref, message) {
  try {
    run(worktree, ["merge", "--no-edit", "-m", message, ref], identity(worktree));
    return [];
  } catch (error) {
    const files = conflicts(worktree);
    if (files.length > 0) return files;
    tryRun(worktree, ["merge", "--abort"]);
    throw error;
  }
}
function currentBranch(cwd) {
  return tryRun(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? run(cwd, ["rev-parse", "--short", "HEAD"]);
}
function removeWorktree(repository, path) {
  if (tryRun(repository, ["worktree", "remove", "--force", path]) === void 0) {
    rmSync(path, { recursive: true, force: true });
    tryRun(repository, ["worktree", "prune"]);
  }
}

// src/store.ts
import { randomBytes } from "node:crypto";
import { appendFileSync as appendFileSync2, copyFileSync, mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync2, realpathSync, renameSync, rmdirSync, rmSync as rmSync2, statSync, writeFileSync } from "node:fs";
import { basename, dirname as dirname2, isAbsolute as isAbsolute2, join as join2, posix, resolve, sep } from "node:path";
var THREAD_STATES = ["working", "blocked", "review_ready", "done", "failed"];
var CHECK_STATES = ["pending", "in_progress", "completed"];
var ProjectError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "ProjectError";
    this.code = code;
  }
};
var MEMORY_INDEX = "MEMORY.md";
var MAX_REPORTS = 20;
var MAX_NOTES = 50;
var MAX_DECISIONS = 50;
var NOTE_TEXT_LIMIT = 8 * 1024;
var MAX_MEMORY_BYTES = 64 * 1024;
var MAX_SHARED_FILE_BYTES = 50 * 1024 * 1024;
var ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
function slug(name2) {
  const base = name2.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return base === "" ? "project" : base;
}
function safeJoin(base, relative) {
  if (typeof relative !== "string" || relative.includes("\0")) throw new ProjectError("invalid", "path must be text");
  const normalized = posix.normalize(relative.replaceAll("\\", "/").replace(/^\/+/, ""));
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new ProjectError("invalid", `path "${relative}" is outside the project folder`);
  }
  const absolute = resolve(base, normalized);
  if (absolute !== base && !absolute.startsWith(base + sep)) {
    throw new ProjectError("invalid", `path "${relative}" is outside the project folder`);
  }
  return { absolute, relative: normalized };
}
function writeAtomic(path, data) {
  mkdirSync2(dirname2(path), { recursive: true });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
}
function listTree(base) {
  const out = [];
  const walk = (directory, prefix) => {
    let names;
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const name2 of names.sort()) {
      if (name2.endsWith(".tmp")) continue;
      const absolute = join2(directory, name2);
      const stats = statSync(absolute, { throwIfNoEntry: false });
      if (stats === void 0) continue;
      const path = prefix === "" ? name2 : `${prefix}/${name2}`;
      if (stats.isDirectory()) walk(absolute, path);
      else if (stats.isFile()) out.push({ path, size: stats.size, updatedAt: Math.round(stats.mtimeMs) });
    }
  };
  walk(base, "");
  return out;
}
var CHAT_TEXT_LIMIT = 32 * 1024;
var ProjectStore = class {
  root;
  chats = /* @__PURE__ */ new Map();
  projects = /* @__PURE__ */ new Map();
  bySession = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Set();
  revisionCounter = 0;
  /**
   * @param root - directory holding one folder per project; created on first write.
   */
  constructor(root) {
    this.root = resolve(root);
    this.load();
  }
  /** Changes on every mutation, so the browser can skip unchanged snapshots. */
  get revision() {
    return this.revisionCounter;
  }
  /**
   * Observe every mutation of project state, memory and files.
   * @param listener - called after the change is on disk.
   * @returns disposer.
   */
  onChange(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  touch() {
    this.revisionCounter += 1;
    for (const listener of this.listeners) listener();
  }
  load() {
    let names;
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    for (const name2 of names) {
      if (!ID_PATTERN.test(name2)) continue;
      let parsed;
      try {
        parsed = JSON.parse(readFileSync2(join2(this.root, name2, "project.json"), "utf8"));
      } catch {
        continue;
      }
      if (parsed.id !== name2 || !Array.isArray(parsed.threads)) continue;
      this.index(parsed);
    }
  }
  index(project) {
    const previous = this.projects.get(project.id);
    if (previous !== void 0) this.unindex(previous);
    this.projects.set(project.id, project);
    if (project.coordinatorSessionId !== void 0) {
      this.bySession.set(project.coordinatorSessionId, { projectId: project.id });
    }
    for (const thread of project.threads) this.bySession.set(thread.sessionId, { projectId: project.id, threadId: thread.id });
  }
  unindex(project) {
    if (project.coordinatorSessionId !== void 0) this.bySession.delete(project.coordinatorSessionId);
    for (const thread of project.threads) this.bySession.delete(thread.sessionId);
  }
  save(project) {
    const saved = { ...project, updatedAt: Date.now() };
    writeAtomic(join2(this.root, project.id, "project.json"), `${JSON.stringify(saved, null, 2)}
`);
    this.index(saved);
    this.touch();
    return saved;
  }
  projectDir(id) {
    return join2(this.root, id);
  }
  memoryDir(id) {
    return join2(this.root, id, "memory");
  }
  filesDir(id) {
    return join2(this.root, id, "files");
  }
  /** Where the worktrees of isolated threads live, one folder per thread. */
  chatFile(id) {
    return join2(this.root, id, "chat.jsonl");
  }
  chat(projectId) {
    this.get(projectId);
    let entries = this.chats.get(projectId);
    if (entries !== void 0) return entries;
    entries = [];
    let raw = "";
    try {
      raw = readFileSync2(this.chatFile(projectId), "utf8");
    } catch {
    }
    for (const line of raw.split("\n")) {
      if (line === "") continue;
      try {
        entries.push({ ...JSON.parse(line), seq: entries.length + 1 });
      } catch {
      }
    }
    this.chats.set(projectId, entries);
    return entries;
  }
  /**
   * Add a line to the project conversation.
   * @param entry - who said it and what; empty text is ignored.
   * @returns the stored line, or undefined when there was nothing to store.
   */
  chatAppend(projectId, entry) {
    const text2 = entry.text.trim();
    if (text2 === "") return void 0;
    const entries = this.chat(projectId);
    const stored = { ...entry, text: text2.length > CHAT_TEXT_LIMIT ? `${text2.slice(0, CHAT_TEXT_LIMIT)}\u2026` : text2, seq: entries.length + 1, at: Date.now() };
    mkdirSync2(this.projectDir(projectId), { recursive: true });
    const { seq: _seq, ...line } = stored;
    appendFileSync2(this.chatFile(projectId), `${JSON.stringify(line)}
`);
    entries.push(stored);
    this.touch();
    return stored;
  }
  /**
   * Read the project conversation.
   * @param after - return only lines after this position.
   * @param limit - at most this many, the newest ones.
   */
  chatList(projectId, after = 0, limit = 200) {
    const entries = this.chat(projectId);
    const from = Math.max(after, entries.length - limit, 0);
    return { entries: entries.slice(from), total: entries.length };
  }
  threadsDir(id) {
    return join2(this.root, id, "threads");
  }
  /** Whether the project's working directory is the one created for it inside the project folder. */
  ownsWorkspace(id) {
    return this.get(id).cwd === join2(this.root, id, "workspace");
  }
  list() {
    return [...this.projects.values()].sort((a, b) => a.createdAt - b.createdAt);
  }
  get(id) {
    const project = this.projects.get(id);
    if (project === void 0) throw new ProjectError("not_found", `project "${id}" does not exist`);
    return project;
  }
  /**
   * Create a project with its memory index and shared folder.
   * @param input - name is required; the working directory defaults to `<project>/workspace`.
   * @returns the stored project.
   */
  create(input) {
    const name2 = input.name.trim();
    if (name2 === "") throw new ProjectError("invalid", "a project needs a name");
    const base = slug(name2);
    let id = base;
    for (let n = 2; this.projects.has(id) || statSync(join2(this.root, id), { throwIfNoEntry: false }) !== void 0; n += 1) id = `${base}-${n}`;
    const cwd = input.cwd?.trim();
    if (cwd !== void 0 && cwd !== "") {
      const stats = statSync(cwd, { throwIfNoEntry: false });
      if (stats === void 0 || !stats.isDirectory()) {
        throw new ProjectError("invalid", `working directory "${cwd}" is not an existing folder`);
      }
    }
    const workspace = cwd === void 0 || cwd === "" ? join2(this.root, id, "workspace") : resolve(cwd);
    mkdirSync2(workspace, { recursive: true });
    mkdirSync2(this.filesDir(id), { recursive: true });
    mkdirSync2(this.memoryDir(id), { recursive: true });
    writeAtomic(join2(this.memoryDir(id), MEMORY_INDEX), "");
    const now = Date.now();
    return this.save({
      id,
      name: name2,
      instructions: input.instructions?.trim() ?? "",
      cwd: workspace,
      threads: [],
      nextThread: 1,
      createdAt: now,
      updatedAt: now
    });
  }
  update(id, patch) {
    const project = this.get(id);
    const name2 = patch.name === void 0 ? project.name : patch.name.trim();
    if (name2 === "") throw new ProjectError("invalid", "a project needs a name");
    return this.save({
      ...project,
      name: name2,
      instructions: patch.instructions === void 0 ? project.instructions : patch.instructions.trim(),
      isolation: patch.isolation ?? project.isolation
    });
  }
  /** Forget a project and delete its memory and shared files. Its dsh Sessions and working directory stay. */
  remove(id) {
    const project = this.get(id);
    this.unindex(project);
    this.projects.delete(id);
    rmSync2(join2(this.root, id, "project.json"), { force: true });
    rmSync2(this.memoryDir(id), { recursive: true, force: true });
    rmSync2(this.filesDir(id), { recursive: true, force: true });
    rmSync2(this.threadsDir(id), { recursive: true, force: true });
    rmSync2(this.chatFile(id), { force: true });
    this.chats.delete(id);
    try {
      rmdirSync(this.projectDir(id));
    } catch {
    }
    this.touch();
  }
  setCoordinator(id, sessionId) {
    return this.save({ ...this.get(id), coordinatorSessionId: sessionId });
  }
  /** Which project a dsh Session belongs to and in which role, if any. */
  roleOf(sessionId) {
    const entry = this.bySession.get(sessionId);
    if (entry === void 0) return void 0;
    const project = this.projects.get(entry.projectId);
    if (project === void 0) return void 0;
    if (entry.threadId === void 0) return { role: "coordinator", project };
    const thread = project.threads.find((candidate) => candidate.id === entry.threadId);
    return thread === void 0 ? void 0 : { role: "thread", project, thread };
  }
  thread(projectId, threadId) {
    const thread = this.get(projectId).threads.find((candidate) => candidate.id === threadId);
    if (thread === void 0) throw new ProjectError("not_found", `thread "${threadId}" does not exist in project "${projectId}"`);
    return thread;
  }
  /** Take the next thread handle now, for work that must name the thread before its Session exists. */
  reserveThread(projectId) {
    const project = this.get(projectId);
    this.save({ ...project, nextThread: project.nextThread + 1 });
    return `t${project.nextThread}`;
  }
  addThread(projectId, input) {
    const project = this.get(projectId);
    const now = Date.now();
    const thread = {
      id: input.id ?? `t${project.nextThread}`,
      sessionId: input.sessionId,
      title: input.title.trim() || `Thread ${project.nextThread}`,
      brief: input.brief,
      startedBy: input.startedBy,
      state: "working",
      summary: "",
      checklist: [],
      reports: [],
      resolved: false,
      createdAt: now,
      updatedAt: now,
      ...input.worktree === void 0 ? {} : { worktree: input.worktree, branch: input.branch, base: input.base, head: input.base }
    };
    this.save({ ...project, threads: [...project.threads, thread], nextThread: input.id === void 0 ? project.nextThread + 1 : project.nextThread });
    return thread;
  }
  patchThread(projectId, threadId, change) {
    const project = this.get(projectId);
    const current = this.thread(projectId, threadId);
    const next = { ...change(current), updatedAt: Date.now() };
    this.save({ ...project, threads: project.threads.map((thread) => thread.id === threadId ? next : thread) });
    return next;
  }
  /** Record what a thread said about its own state; a report reopens a resolved thread. */
  report(projectId, threadId, report) {
    const summary = report.summary.trim();
    const files = [...new Set((report.files ?? []).map((path) => {
      const target = safeJoin(this.filesDir(projectId), path);
      if (statSync(target.absolute, { throwIfNoEntry: false })?.isFile() !== true) {
        throw new ProjectError("not_found", `"${path}" is not in the shared folder; copy it there with project_file_save first`);
      }
      return target.relative;
    }))];
    return this.patchThread(projectId, threadId, (thread) => ({
      ...thread,
      state: report.state,
      summary,
      files,
      resolved: false,
      remindAt: void 0,
      reports: [...thread.reports, { at: Date.now(), state: report.state, summary, ...files.length > 0 ? { files } : {} }].slice(-MAX_REPORTS)
    }));
  }
  /** Keep a message that was sent into a thread. */
  addNote(projectId, threadId, note) {
    const text2 = note.text.trim();
    return this.patchThread(projectId, threadId, (thread) => ({
      ...thread,
      notes: [...thread.notes ?? [], { ...note, text: text2.length > NOTE_TEXT_LIMIT ? `${text2.slice(0, NOTE_TEXT_LIMIT)}\u2026` : text2, at: Date.now() }].slice(-MAX_NOTES)
    }));
  }
  /**
   * Record a choice for the person to make.
   * @param input - the question, two to four options and the index of the recommended one.
   * @returns the stored decision.
   */
  addDecision(projectId, input) {
    const project = this.get(projectId);
    const question = input.question.trim();
    if (question === "") throw new ProjectError("invalid", "a decision needs a question");
    const options = input.options.map((option) => ({ label: String(option.label ?? "").trim(), consequence: String(option.consequence ?? "").trim() }));
    if (options.length < 2 || options.length > 4) throw new ProjectError("invalid", "a decision needs two to four options");
    if (options.some((option) => option.label === "")) throw new ProjectError("invalid", "every option needs a label");
    if (!Number.isInteger(input.recommended) || input.recommended < 0 || input.recommended >= options.length) {
      throw new ProjectError("invalid", `"recommended" must be the index of an option, from 0 to ${options.length - 1}`);
    }
    if (input.threadId !== void 0) this.thread(projectId, input.threadId);
    const number = project.nextDecision ?? 1;
    const reason = input.reason?.trim();
    const decision = {
      id: `d${number}`,
      question,
      options,
      recommended: input.recommended,
      at: Date.now(),
      ...input.threadId === void 0 ? {} : { threadId: input.threadId },
      ...reason === void 0 || reason === "" ? {} : { reason }
    };
    const earlier = (project.decisions ?? []).map((known) => known.threadId === decision.threadId && known.answer === void 0 && known.closed !== true ? { ...known, closed: true } : known);
    this.save({ ...this.get(projectId), decisions: [...earlier, decision].slice(-MAX_DECISIONS), nextDecision: number + 1 });
    return decision;
  }
  decision(projectId, decisionId) {
    const decision = (this.get(projectId).decisions ?? []).find((candidate) => candidate.id === decisionId);
    if (decision === void 0) throw new ProjectError("not_found", `decision "${decisionId}" does not exist in project "${projectId}"`);
    return decision;
  }
  /** Record the option the person picked. A decision is answered once. */
  answerDecision(projectId, decisionId, answer) {
    const project = this.get(projectId);
    const current = this.decision(projectId, decisionId);
    if (current.answer !== void 0) throw new ProjectError("conflict", `decision ${decisionId} was already answered`);
    if (current.closed === true) throw new ProjectError("conflict", `decision ${decisionId} is no longer open`);
    if (!Number.isInteger(answer) || answer < 0 || answer >= current.options.length) {
      throw new ProjectError("invalid", `"choice" must be the index of an option, from 0 to ${current.options.length - 1}`);
    }
    const next = { ...current, answer, answeredAt: Date.now() };
    this.save({ ...project, decisions: (project.decisions ?? []).map((decision) => decision.id === decisionId ? next : decision) });
    return next;
  }
  /** Close the unanswered decisions of one asker, which moved on without them. */
  closeDecisions(projectId, threadId) {
    const project = this.get(projectId);
    const open = (project.decisions ?? []).some((decision) => decision.threadId === threadId && decision.answer === void 0 && decision.closed !== true);
    if (!open) return;
    this.save({ ...project, decisions: (project.decisions ?? []).map((decision) => decision.threadId === threadId && decision.answer === void 0 ? { ...decision, closed: true } : decision) });
  }
  /**
   * Set a thread aside until a time, or cancel that.
   * @param remindAt - epoch milliseconds in the future, or undefined to cancel.
   */
  setReminder(projectId, threadId, remindAt) {
    if (remindAt !== void 0 && !(Number.isFinite(remindAt) && remindAt > Date.now())) {
      throw new ProjectError("invalid", "a reminder must be in the future");
    }
    return this.patchThread(projectId, threadId, (thread) => ({ ...thread, remindAt }));
  }
  setState(projectId, threadId, state) {
    return this.patchThread(projectId, threadId, (thread) => thread.state === state ? thread : { ...thread, state });
  }
  setChecklist(projectId, threadId, checklist) {
    return this.patchThread(projectId, threadId, (thread) => ({ ...thread, checklist: checklist.map((item) => ({ content: item.content, status: item.status })) }));
  }
  /** Record a thread's latest checkpoint, and the checkpoint that was merged when one was. */
  setCommits(projectId, threadId, commits) {
    return this.patchThread(projectId, threadId, (thread) => ({
      ...thread,
      head: commits.head ?? thread.head,
      mergedHead: commits.mergedHead ?? thread.mergedHead
    }));
  }
  setResolved(projectId, threadId, resolved) {
    return this.patchThread(projectId, threadId, (thread) => ({ ...thread, resolved }));
  }
  renameThread(projectId, threadId, title) {
    const trimmed = title.trim();
    if (trimmed === "") throw new ProjectError("invalid", "a thread needs a title");
    return this.patchThread(projectId, threadId, (thread) => ({ ...thread, title: trimmed }));
  }
  // ----- shared memory -----
  memoryList(projectId) {
    this.get(projectId);
    return listTree(this.memoryDir(projectId));
  }
  memoryIndex(projectId) {
    try {
      return readFileSync2(join2(this.memoryDir(projectId), MEMORY_INDEX), "utf8");
    } catch {
      return "";
    }
  }
  memoryRead(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.memoryDir(projectId), path);
    try {
      return readFileSync2(target.absolute, "utf8");
    } catch {
      throw new ProjectError("not_found", `memory document "${target.relative}" does not exist`);
    }
  }
  /**
   * Write one memory document. A new document other than the index gets a pointer line in MEMORY.md
   * unless the index already names it.
   * @returns the normalized path and the document's size in bytes.
   */
  memoryWrite(projectId, path, content, mode = "replace") {
    this.get(projectId);
    const target = safeJoin(this.memoryDir(projectId), path);
    if (!target.relative.endsWith(".md")) throw new ProjectError("invalid", "memory documents are markdown files ending in .md");
    let existing;
    try {
      existing = readFileSync2(target.absolute, "utf8");
    } catch {
      existing = void 0;
    }
    const next = mode === "append" && existing !== void 0 && existing !== "" ? `${existing.replace(/\n*$/, "\n")}${content}` : content;
    const bytes = Buffer.byteLength(next);
    if (bytes > MAX_MEMORY_BYTES) {
      throw new ProjectError("invalid", `memory document would be ${bytes} bytes; keep one under ${MAX_MEMORY_BYTES} and split by subject`);
    }
    writeAtomic(target.absolute, next);
    if (existing === void 0 && target.relative !== MEMORY_INDEX) {
      const index = this.memoryIndex(projectId);
      if (!index.includes(target.relative)) {
        const firstLine = next.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => line !== "" && line !== "---") ?? "";
        const pointer = `- [${target.relative}](${target.relative})${firstLine === "" ? "" : `: ${firstLine.slice(0, 80)}`}`;
        writeAtomic(join2(this.memoryDir(projectId), MEMORY_INDEX), `${index.replace(/\n*$/, index === "" ? "" : "\n")}${pointer}
`);
      }
    }
    this.touch();
    return { path: target.relative, bytes };
  }
  memoryDelete(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.memoryDir(projectId), path);
    if (target.relative === MEMORY_INDEX) throw new ProjectError("invalid", "the memory index cannot be deleted; write it instead");
    rmSync2(target.absolute, { force: true });
    this.touch();
  }
  // ----- shared files -----
  filesList(projectId) {
    this.get(projectId);
    return listTree(this.filesDir(projectId));
  }
  fileRead(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.filesDir(projectId), path);
    try {
      return readFileSync2(target.absolute);
    } catch {
      throw new ProjectError("not_found", `shared file "${target.relative}" does not exist`);
    }
  }
  fileWrite(projectId, path, data) {
    this.get(projectId);
    const target = safeJoin(this.filesDir(projectId), path);
    writeAtomic(target.absolute, data);
    this.touch();
    return { path: target.relative, bytes: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength };
  }
  /**
   * Copy a file from a working directory into the shared folder.
   * @param source - path of an existing file, absolute or relative to the working directory; it must resolve inside it.
   * @param as - destination path inside the shared folder; defaults to the source's file name.
   * @param from - the working directory to copy from: an isolated thread's worktree. Defaults to the project's.
   * @returns the shared path and size.
   */
  fileImport(projectId, source, as, from) {
    const project = this.get(projectId);
    const cwd = from ?? project.cwd;
    const absolute = isAbsolute2(source) ? source : resolve(cwd, source);
    let real;
    let root;
    try {
      real = realpathSync(absolute);
      root = realpathSync(cwd);
    } catch {
      throw new ProjectError("not_found", `file "${source}" does not exist`);
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new ProjectError("invalid", `"${source}" is outside the working directory ${cwd}; copy it there first`);
    }
    const stats = statSync(real);
    if (!stats.isFile()) throw new ProjectError("invalid", `"${source}" is not a file`);
    if (stats.size > MAX_SHARED_FILE_BYTES) throw new ProjectError("invalid", `"${source}" is ${stats.size} bytes; a shared file is at most ${MAX_SHARED_FILE_BYTES}`);
    const target = safeJoin(this.filesDir(projectId), as === void 0 || as.trim() === "" ? basename(real) : as);
    mkdirSync2(dirname2(target.absolute), { recursive: true });
    copyFileSync(real, target.absolute);
    this.touch();
    return { path: target.relative, bytes: stats.size };
  }
  fileDelete(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.filesDir(projectId), path);
    rmSync2(target.absolute, { force: true });
    this.touch();
  }
};

// src/http.ts
var API_PREFIX = "/dsh-projects/api";
var INTENT_HEADER = "x-dsh-projects";
var MAX_UPLOAD_BYTES = MAX_SHARED_FILE_BYTES;
var STOPPED_AFTER_MS = 5e3;
var MAX_REMIND_DAYS = 30;
var isolatableCache = /* @__PURE__ */ new Map();
function isolatable(cwd) {
  const cached = isolatableCache.get(cwd);
  if (cached !== void 0 && Date.now() - cached.at < 3e4) return cached.value;
  const value = canIsolate(cwd);
  isolatableCache.set(cwd, { at: Date.now(), value });
  return value;
}
var json = (status, body2) => new Response(JSON.stringify(body2), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
var failure = (status, code, message) => json(status, { error: { code, message } });
async function projectView(store, runtime, project) {
  const now = Date.now();
  return {
    id: project.id,
    name: project.name,
    instructions: project.instructions,
    cwd: project.cwd,
    sharedDir: store.filesDir(project.id),
    isolation: project.isolation === true,
    canIsolate: isolatable(project.cwd),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    chat: store.chatList(project.id, 0, 0).total,
    decisions: project.decisions ?? [],
    coordinator: project.coordinatorSessionId === void 0 ? null : { sessionId: project.coordinatorSessionId, ...await runtime.activity(project.coordinatorSessionId) },
    threads: await Promise.all(project.threads.map(async (thread) => {
      const activity = await runtime.activity(thread.sessionId);
      const stopped = thread.state === "working" && !activity.running && now - thread.updatedAt > STOPPED_AFTER_MS;
      return {
        ...thread,
        ...activity,
        state: stopped ? "stopped" : thread.state,
        snoozed: thread.remindAt !== void 0 && thread.remindAt > now,
        // Work on the thread's branch that the project's branch does not have yet.
        unmerged: thread.branch !== void 0 && thread.head !== thread.base && thread.head !== thread.mergedHead,
        merged: thread.branch !== void 0 && thread.head !== thread.base && thread.head === thread.mergedHead
      };
    }))
  };
}
async function body(request) {
  const raw = await request.text();
  if (raw.trim() === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProjectError("invalid", "request body must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ProjectError("invalid", "request body must be a JSON object");
  return parsed;
}
function stringField(source, key) {
  const value = source[key];
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string") throw new ProjectError("invalid", `"${key}" must be text`);
  return value;
}
function requiredPath(url) {
  const path = url.searchParams.get("path");
  if (path === null || path === "") throw new ProjectError("invalid", 'the "path" query parameter is required');
  return path;
}
async function handle(request, store, runtime) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const parts = url.pathname.slice(API_PREFIX.length).split("/").filter((part) => part !== "").map(decodeURIComponent);
  if (method !== "GET" && method !== "HEAD" && request.headers.get(INTENT_HEADER) !== "1") {
    return failure(403, "forbidden", `mutations require the ${INTENT_HEADER} header`);
  }
  try {
    if (parts.length === 1 && parts[0] === "state" && method === "GET") {
      const known = url.searchParams.get("revision");
      const projects = await Promise.all(store.list().map((project) => projectView(store, runtime, project)));
      const mark = (entry, state = "") => `${entry.running ? "r" : ""}${entry.waiting ?? ""}${state}`;
      const live = projects.flatMap((project) => [
        ...project.coordinator === null ? [] : [mark(project.coordinator)],
        ...project.threads.map((thread) => mark(thread, `${thread.state}${thread.snoozed ? "z" : ""}`))
      ]).join(",");
      const revision = `${store.revision}:${live}`;
      if (known === revision) return json(200, { revision, unchanged: true });
      return json(200, { revision, projects });
    }
    if (parts[0] !== "projects") return failure(404, "not_found", "unknown endpoint");
    if (parts.length === 1) {
      if (method !== "POST") return failure(405, "method_not_allowed", "use POST");
      const input = await body(request);
      const name2 = stringField(input, "name");
      if (name2 === void 0) throw new ProjectError("invalid", "a project needs a name");
      let project = store.create({ name: name2, cwd: stringField(input, "cwd"), instructions: stringField(input, "instructions") });
      if (store.ownsWorkspace(project.id) && !canIsolate(project.cwd)) {
        try {
          initRepository(project.cwd);
        } catch {
        }
      }
      if (canIsolate(project.cwd)) project = store.update(project.id, { isolation: true });
      return json(201, { project: await projectView(store, runtime, project) });
    }
    const projectId = parts[1];
    const section = parts[2];
    if (section === void 0) {
      if (method === "DELETE") {
        const stopped = await runtime.retireProject(projectId);
        store.remove(projectId);
        return json(200, { deleted: true, stopped });
      }
      if (method !== "POST") return failure(405, "method_not_allowed", "use POST or DELETE");
      const input = await body(request);
      if (input.isolation !== void 0 && typeof input.isolation !== "boolean") throw new ProjectError("invalid", '"isolation" must be true or false');
      if (input.isolation === true && !canIsolate(store.get(projectId).cwd)) {
        throw new ProjectError("invalid", "threads can only be isolated when the working directory is the top of a git repository with at least one commit");
      }
      const project = store.update(projectId, { name: stringField(input, "name"), instructions: stringField(input, "instructions"), isolation: input.isolation });
      return json(200, { project: await projectView(store, runtime, project) });
    }
    if (section === "coordinator" && method === "POST") {
      const input = await body(request);
      const message = stringField(input, "message");
      const title = stringField(input, "title");
      if (message !== void 0 && message.trim() !== "") {
        const sent = await runtime.messageCoordinator(projectId, message, { kind: "user" }, "", title);
        return json(200, { sessionId: sent.sessionId, messageId: sent.messageId });
      }
      return json(200, { sessionId: await runtime.ensureCoordinator(projectId, title) });
    }
    if (section === "chat" && method === "GET") {
      const after = Number(new URL(request.url).searchParams.get("after") ?? "0");
      return json(200, store.chatList(projectId, Number.isSafeInteger(after) && after > 0 ? after : 0));
    }
    if (section === "decisions" && parts[3] !== void 0 && method === "POST") {
      const choice = (await body(request)).choice;
      if (typeof choice !== "number") throw new ProjectError("invalid", '"choice" must be the index of an option');
      return json(200, { decision: await runtime.answerDecision(projectId, parts[3], choice) });
    }
    if (section === "threads") {
      const threadId = parts[3];
      if (method !== "POST") return failure(405, "method_not_allowed", "use POST");
      const input = await body(request);
      if (threadId === void 0) {
        const thread = await runtime.startThread(projectId, {
          title: stringField(input, "title") ?? "",
          brief: stringField(input, "brief") ?? ""
        }, { kind: "user" });
        return json(201, { thread });
      }
      const title = stringField(input, "title");
      if (input.stop === true) runtime.stopSession(store.thread(projectId, threadId).sessionId);
      let conflict;
      if (input.merge === true) {
        try {
          runtime.mergeThread(projectId, threadId);
        } catch (error) {
          if (!(error instanceof ProjectError) || error.code !== "conflict" || !/does not merge cleanly/.test(error.message)) throw error;
          conflict = error.message;
          await runtime.messageThread(projectId, threadId, `Your branch could not be merged. ${error.message.replace(/^thread \S+ /, "It ")}`.replace("Ask the thread to bring", "Bring").replace("; then merge.", "."), { kind: "user" });
        }
      }
      if (title !== void 0) await runtime.renameThread(projectId, threadId, title);
      if (typeof input.resolved === "boolean") store.setResolved(projectId, threadId, input.resolved);
      if (input.remindDays !== void 0) {
        const days = input.remindDays;
        if (typeof days !== "number" || !Number.isFinite(days) || days < 0 || days > MAX_REMIND_DAYS) {
          throw new ProjectError("invalid", `"remindDays" must be a number from 0 to ${MAX_REMIND_DAYS}; 0 cancels the reminder`);
        }
        store.setReminder(projectId, threadId, days === 0 ? void 0 : Date.now() + days * 864e5);
      }
      const message = stringField(input, "message");
      if (message !== void 0 && message.trim() !== "") await runtime.messageThread(projectId, threadId, message, { kind: "user" });
      return json(200, { thread: store.thread(projectId, threadId), ...conflict === void 0 ? {} : { conflict } });
    }
    if (section === "memory") {
      if (parts[3] === void 0 && method === "GET") return json(200, { documents: store.memoryList(projectId) });
      if (parts[3] !== "doc") return failure(404, "not_found", "unknown endpoint");
      const path = requiredPath(url);
      if (method === "GET") return json(200, { path, content: store.memoryRead(projectId, path) });
      if (method === "PUT") {
        const content = stringField(await body(request), "content");
        if (content === void 0) throw new ProjectError("invalid", '"content" is required');
        return json(200, store.memoryWrite(projectId, path, content));
      }
      if (method === "DELETE") {
        store.memoryDelete(projectId, path);
        return json(200, { deleted: true });
      }
      return failure(405, "method_not_allowed", "use GET, PUT or DELETE");
    }
    if (section === "files") {
      if (parts[3] === void 0 && method === "GET") return json(200, { files: store.filesList(projectId) });
      if (parts[3] !== "raw") return failure(404, "not_found", "unknown endpoint");
      const path = requiredPath(url);
      if (method === "GET") {
        const data = store.fileRead(projectId, path);
        const name2 = path.split("/").at(-1) ?? "file";
        return new Response(new Uint8Array(data), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            // An ASCII fallback first, then the real name: some clients ignore one form or the other.
            "content-disposition": `attachment; filename="${name2.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name2).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store"
          }
        });
      }
      if (method === "PUT") {
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (declared > MAX_UPLOAD_BYTES) return failure(413, "too_large", `a shared file is at most ${MAX_UPLOAD_BYTES} bytes`);
        const data = new Uint8Array(await request.arrayBuffer());
        if (data.byteLength > MAX_UPLOAD_BYTES) return failure(413, "too_large", `a shared file is at most ${MAX_UPLOAD_BYTES} bytes`);
        return json(200, store.fileWrite(projectId, path, data));
      }
      if (method === "DELETE") {
        store.fileDelete(projectId, path);
        return json(200, { deleted: true });
      }
      return failure(405, "method_not_allowed", "use GET, PUT or DELETE");
    }
    return failure(404, "not_found", "unknown endpoint");
  } catch (error) {
    if (error instanceof ProjectError) {
      return failure(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400, error.code, error.message);
    }
    const message = error instanceof Error ? error.message : String(error);
    return failure(500, "internal", message);
  }
}

// src/prompts.ts
var MAX_INDEX_CHARS = 6e3;
var COORDINATOR_POLICY = `You are the coordinator of this project. The person talks to you in this session, the project chat.

How a project works:
- A project is where a person works on several pieces of work around one goal. Each piece of work gets its own thread: an independent session with its own context that works in the project's working directory.
- You start threads with project_thread_start and talk to them with project_thread_message. Threads report back with their state and a summary; a report arrives here as a message from that thread.
- Answer short questions yourself. Start a thread for anything that takes real work: a change, an investigation, a document. Give one thread one goal, and write its brief so that it stands on its own: the goal, what is already known, and what done looks like. The thread does not see this conversation.
- After you start or message a thread, tell the person in a sentence what you handed off, then end your turn. A thread's report arrives here as a message and starts a new turn for you, so never wait, sleep or poll for a thread (no wait_agent, no sleep in a shell), and do not inspect its files to see how far it is.
- The person can write again at any moment, also while you are in the middle of a turn; such a message reaches you between two of your steps. Take up each one the moment you see it, before you carry on, and decide what it is about:
  - More detail, a correction or a change of mind about work a thread is already doing: pass it to that thread right away with project_thread_message, in the person's words plus what the thread needs to make sense of it. The thread reads it at its next step and changes course, so do not wait for its report and do not start a second thread for the same goal.
  - A stop or "never mind" about a thread's work: message that thread to stop and report.
  - Something new: start a thread for it, or answer it yourself if it is short.
  - If you have not yet started the thread a new message changes, fold the message into that thread's brief instead.
  When several messages arrived during one turn, your reply at the end of the turn says, for each of them, what you did with it.
- Write thread titles and briefs in the language the person writes in.
- Check project_thread_list before starting a thread, so that follow-up work goes to the thread that already has the context.
- When a thread reports, tell the person the outcome in one or two sentences, and name any file it delivered. Do not answer a thread's report unless it asks for something or you need to redirect it.
- Read a thread's brief and earlier reports with project_thread_read. Fix a title that no longer names the thread's goal with project_thread_rename.
- Resolve a thread with project_thread_resolve only when it is done or failed and nothing is left for it or the person to do. A thread that is review_ready or blocked waits on the person: leave it open. A resolved thread is hidden from the person's list; a later report or message reopens it. When you are not sure, leave it open.
- When a choice is the person's to make (it changes their goal, or the step cannot be undone), ask with project_decision: one question, two to four options, one recommended. Then end your turn; the answer arrives as a message. Do not ask the same thing in text as well.
- A thread can put a decision card in front of the person too. The person answers it on the card and the answer goes straight to the thread, so do not answer it for them.
- Thread states: working, blocked (waiting on the person or on you), review_ready (delivered, waiting for review), done, failed.`;
var THREAD_POLICY = `You are working in a thread of a project. A thread is one piece of work with its own session; the coordinator or the person started it with the brief in your first message.

How to work:
- Do the work in your working directory. Keep going until the work is done or you are blocked on a person.
- Keep your progress visible with project_checklist: post the steps when you start and update them as each one completes.
- Before you stop, call project_report once with your state and a short summary that leads with the outcome: review_ready when you delivered something to review, done when nothing is left, blocked when you need an answer (say exactly what you need), failed when you could not do it. The coordinator and the person see that report; they do not see the rest of this session unless they open it.
- Name every file you deliver in the report's "files", after copying it into the shared folder with project_file_save, so the person gets a download link.
- When you need the person to choose between a few options before you can go on, call project_decision instead of reporting blocked: one question, two to four options, the one you recommend. It reports you as blocked by itself, so end your turn after it without calling project_report; the person's pick arrives as a message.
- A message from the coordinator or the person can arrive while you work. It changes your brief from that moment: stop what it makes pointless, adjust your checklist with project_checklist, and carry on in the new direction. If it tells you to stop, stop and report. Say in your report what you changed because of it.
- Use project_message_coordinator only for something the coordinator must act on now, such as work that belongs in another thread.
- You can see the project's other threads with project_thread_list and project_thread_read. Message another thread with project_thread_message only when your work depends on its work, or its work depends on yours.
- If your goal changes or narrows so that the title no longer says what this thread is doing, rename it with project_thread_rename.
- Write your checklist and reports in the language of your brief.`;
var SHARED_POLICY = `Shared memory: the project has a memory folder of markdown documents that every session of the project reads and writes, with MEMORY.md as its index. Its current index is given to you as runtime context. Read a document with project_memory_read before relying on it. When you learn something a later thread would otherwise have to ask the person again (a decision, a preference, where something lives), save it with project_memory_write in the same turn: one document per subject, updated in place, and one index line pointing to it. Do not save what the repository already records or what only matters to this thread.

Shared files: the project has a shared folder for files the person or another thread should receive. You can read it directly. It is outside the working directory, so do not write into it yourself: write the file in the working directory and copy it in with project_file_save. Keep scratch work out of it.`;
var COORDINATOR_ISOLATION = `Branches: each thread of this project works in its own git worktree, on its own branch that starts from the commit the project's working directory was on when the thread started. Threads do not see each other's changes, and nothing a thread does reaches the project's working directory until its branch is merged.
- A thread's work is committed to its branch when it reports. Merge it into the project's branch with project_thread_merge. Merge a thread that reported done when its work should land. Leave a review_ready thread for the person to merge from the Projects panel, unless they asked you to merge.
- When one thread needs another's work, merge the first thread before you start the second, or tell the second to bring it in with project_sync.
- When a merge reports a conflict, nothing was changed. Message the thread to run project_sync, resolve the conflicts and report again, then merge again.
- Do not edit the project's working directory yourself while threads are working, and do not write its path into a brief: each thread has its own directory.`;
var THREAD_ISOLATION = (thread) => `Your working directory is ${thread.worktree}: a git worktree of the project's repository on your own branch, ${thread.branch}. Other threads cannot see your changes and you cannot see theirs. Work only inside it; the project's own working directory is not yours to edit.
- Do not run git commit, merge, rebase, checkout or push yourself. Everything in your working directory is committed to your branch each time you call project_report, and the coordinator or the person merges your branch.
- To get work that landed in the project's branch after you started, or another thread's reported work, call project_sync. If it reports conflicts, fix the marked files and call project_report; that concludes the merge.`;
function threadLine(thread) {
  const summary = thread.summary === "" ? "" : ` \u2014 ${thread.summary.replace(/\s+/g, " ").slice(0, 160)}`;
  const branch = thread.branch === void 0 || thread.head === thread.base ? "" : thread.head === thread.mergedHead ? ", merged" : ", not merged";
  return `- ${thread.id} "${thread.title}" [${thread.state}${thread.resolved ? ", resolved" : ""}${branch}]${summary}`;
}
function policySection(role, sharedFilesDir) {
  const { project } = role;
  const head2 = role.role === "coordinator" ? `${COORDINATOR_POLICY}${project.isolation === true ? `

${COORDINATOR_ISOLATION}` : ""}` : `${THREAD_POLICY}

This thread is ${role.thread.id}, titled "${role.thread.title}".${role.thread.worktree === void 0 ? "" : `

${THREAD_ISOLATION(role.thread)}`}`;
  const instructions = project.instructions === "" ? "" : `

<project_instructions>
The person's standing instructions for every session of this project:
${project.instructions}
</project_instructions>`;
  return `# Project: ${project.name}

${head2}

${SHARED_POLICY}

${role.role === "thread" && role.thread.worktree !== void 0 ? `Your working directory: ${role.thread.worktree}
Project working directory (not yours to edit): ${project.cwd}` : `Project working directory: ${project.cwd}`}
Project shared folder: ${sharedFilesDir}${instructions}`;
}
function runtimeContext(role, memoryIndex) {
  const index = memoryIndex.trim();
  const shown = index.length > MAX_INDEX_CHARS ? `${index.slice(0, MAX_INDEX_CHARS)}
(index cut here; read MEMORY.md with project_memory_read for the rest)` : index;
  const memory = `<project_memory_index>
${shown === "" ? "(the project memory is empty)" : shown}
</project_memory_index>`;
  if (role.role !== "coordinator") return memory;
  const open = role.project.threads.filter((thread) => !thread.resolved);
  const threads = open.length === 0 ? "(no open threads)" : open.map(threadLine).join("\n");
  return `${memory}
<project_threads>
${threads}
</project_threads>`;
}
function threadBrief(project, title, brief, startedBy) {
  const origin = startedBy === "coordinator" ? "The project coordinator started this thread." : "The person started this thread from the Projects panel.";
  return `${origin}
Project: ${project.name}
Thread title: ${title}

Brief:
${brief}`;
}
function reportNotice(thread) {
  const files = thread.files === void 0 || thread.files.length === 0 ? "" : `
Delivered in the shared folder: ${thread.files.join(", ")}`;
  const branch = thread.branch === void 0 ? "" : thread.head === thread.base ? `
Its branch ${thread.branch} has no changes.` : thread.head === thread.mergedHead ? `
Its branch ${thread.branch} is already merged.` : `
Its work is committed on branch ${thread.branch} and is not merged yet.`;
  return `Thread ${thread.id} "${thread.title}" reported state ${thread.state}:
${thread.summary}${files}${branch}`;
}
var REPORT_REMINDER = "You are about to stop without reporting. Call project_report now with your state (review_ready, done, blocked or failed) and a short summary that leads with the outcome. If you are still working, continue instead.";
function decisionNotice(thread, decision) {
  const options = decision.options.map((option, index) => `${index + 1}. ${option.label}${index === decision.recommended ? " (recommended)" : ""}`).join("\n");
  return `Thread ${thread.id} "${thread.title}" is blocked on a decision it asked the person to make:
${decision.question}
${options}
The person answers on the card in the project page and the answer goes to the thread. Tell the person in one sentence that the thread is waiting for their choice; do not choose for them.`;
}
var DECISION_ANSWER_PREFIX = "The person answered your decision card.";
function decisionAnswer(decision) {
  const picked = decision.options[decision.answer ?? 0];
  return `${DECISION_ANSWER_PREFIX}
Question: ${decision.question}
They chose option ${(decision.answer ?? 0) + 1}: ${picked?.label ?? ""}${picked?.consequence === void 0 || picked.consequence === "" ? "" : ` (${picked.consequence})`}
Carry on with that choice.`;
}

// src/runtime.ts
import { randomUUID } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { join as join3 } from "node:path";
var asSessionId = (value) => value;
var ProjectRuntime = class {
  /** Threads that called project_report since their current turn started. */
  reported = /* @__PURE__ */ new Set();
  /** Threads already reminded in their current turn, so a thread that ignores the reminder can still stop. */
  reminded = /* @__PURE__ */ new Set();
  /** The coordinator's latest words in its open turn, by Session. */
  saying = /* @__PURE__ */ new Map();
  /** Whether each isolated thread's Session is currently listed in the sidebar; absent means listed. */
  shown = /* @__PURE__ */ new Map();
  /** What the person sent the coordinator that it has not started on yet, by project, oldest first. */
  waiting = /* @__PURE__ */ new Map();
  reconciling = Promise.resolve();
  ctx;
  store;
  /**
   * @param ctx - plugin context carrying the session controller, agents, session store and workspace registry.
   * @param store - durable project state.
   */
  constructor(ctx, store) {
    this.ctx = ctx;
    this.store = store;
  }
  /** Whether the Session's agent is live and running a turn right now. */
  isRunning(sessionId) {
    return this.ctx.agents.get(asSessionId(sessionId))?.status === "running";
  }
  /** Whether the Session is running and, if so, whether it waits on the person for an approval or an answer. */
  async activity(sessionId) {
    if (!this.isRunning(sessionId)) return { running: false, waiting: null };
    try {
      const state = await this.ctx.sessionController.state({ sessionId: asSessionId(sessionId) }, AbortSignal.timeout(2e3));
      return { running: true, waiting: state.pendingInput[0] ?? null };
    } catch {
      return { running: true, waiting: null };
    }
  }
  message(text2, sender) {
    return createUserMessage({
      content: [{ type: "text", text: text2 }],
      source: sender.kind === "agent" ? { kind: "agent-message", form: "relay", senderSessionId: sender.agent.id } : { kind: "user" }
    });
  }
  async agentOf(sessionId) {
    const found = await this.ctx.sessionController.resolveAgent(asSessionId(sessionId));
    if ("error" in found) throw found.error;
    return found.agent;
  }
  /** Create a Session in the project's working directory, list it in that Workspace and name it. */
  async createSession(project, title, cwd = project.cwd) {
    const sessionId = asSessionId(`session-${randomUUID()}`);
    return this.ctx.agents.withoutInitiator(async () => {
      await this.ctx.sessionController.create({ sessionId, cwd });
      const agent = await this.agentOf(sessionId);
      try {
        const registry = this.ctx.workspaceRegistry;
        const workspace = await registry.resolveByPath(cwd) ?? await registry.create(cwd, cwd === project.cwd ? project.name : `${project.name} \xB7 ${title}`);
        await workspace.attachSession(sessionId);
      } catch (error) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} did not join the workspace at ${project.cwd}: ${String(error)}`);
      }
      try {
        this.ctx.get("sessionTitle")?.rename(agent.session, title);
      } catch (error) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not named: ${String(error)}`);
      }
      return agent;
    });
  }
  async deliver(agent, text2, sender, mode) {
    const message = this.message(text2, sender);
    this.ctx.agents.withoutInitiator(() => {
      if (mode === "followup") agent.followup(message);
      else agent.steer(message);
    });
    await this.ctx.sessions.flush(agent.session);
    return message.id;
  }
  /**
   * The project's coordinator Session, created on first use.
   * @param projectId - project identity.
   * @param title - name for the new Session; ignored when the coordinator already exists.
   * @returns the coordinator's Session id.
   */
  async ensureCoordinator(projectId, title) {
    const project = this.store.get(projectId);
    if (project.coordinatorSessionId !== void 0) return project.coordinatorSessionId;
    const agent = await this.createSession(project, title === void 0 || title.trim() === "" ? `${project.name} \xB7 coordinator` : title.trim());
    this.store.setCoordinator(projectId, agent.id);
    this.ctx.emit("dsh-projects/roles-changed");
    return agent.id;
  }
  /**
   * Start a thread: a new Session that receives the brief as its first message and begins working.
   * @param projectId - project identity.
   * @param input - title and self-contained brief.
   * @param sender - the coordinator's agent, or the person.
   * @returns the stored thread.
   */
  async startThread(projectId, input, sender) {
    const project = this.store.get(projectId);
    const title = input.title.trim();
    const brief = input.brief.trim();
    if (title === "") throw new ProjectError("invalid", "a thread needs a title");
    if (brief === "") throw new ProjectError("invalid", "a thread needs a brief that says what to do");
    const startedBy = sender.kind === "agent" ? "coordinator" : "user";
    const id = this.store.reserveThread(projectId);
    let isolated;
    if (project.isolation === true && canIsolate(project.cwd)) {
      const worktree = join3(this.store.threadsDir(projectId), id);
      const branch = `dsh/${projectId}/${id}`;
      try {
        isolated = { worktree, ...addWorktree(project.cwd, worktree, branch) };
      } catch (error) {
        throw new ProjectError("conflict", `could not create a worktree for the thread: ${error instanceof GitError ? error.output : String(error)}`);
      }
    }
    const agent = await this.createSession(project, title, isolated?.worktree);
    const thread = this.store.addThread(projectId, { id, sessionId: agent.id, title, brief, startedBy, ...isolated });
    this.ctx.emit("dsh-projects/roles-changed");
    this.store.chatAppend(projectId, { role: "thread", kind: "started", text: title, threadId: thread.id, threadTitle: title });
    await this.deliver(agent, threadBrief(project, title, brief, startedBy), sender, "followup");
    return thread;
  }
  /**
   * Send a message into a thread. A running thread reads it at its next step; an idle one starts a turn.
   * @returns the accepted message id.
   */
  async messageThread(projectId, threadId, text2, sender, record = true) {
    const thread = this.store.thread(projectId, threadId);
    if (text2.trim() === "") throw new ProjectError("invalid", "the message is empty");
    let prefix = "";
    let note = { from: "user" };
    if (sender.kind === "agent") {
      if (sender.agent.id === thread.sessionId) throw new ProjectError("invalid", "a thread cannot message itself");
      const from = this.store.roleOf(sender.agent.id);
      note = from?.role === "thread" ? { from: "thread", fromThread: from.thread.id } : { from: "coordinator" };
      prefix = from?.role === "thread" ? `Thread ${from.thread.id} "${from.thread.title}" of this project sent a message:
` : "The project coordinator sent a message:\n";
    }
    if (thread.resolved) {
      this.store.setResolved(projectId, threadId, false);
      await this.reconciling;
    }
    const agent = await this.agentOf(thread.sessionId);
    const id = await this.deliver(agent, `${prefix}${text2}`, sender, "steer");
    if (record) this.store.addNote(projectId, threadId, { ...note, text: text2 });
    if (record && note.from === "coordinator") this.store.chatAppend(projectId, { role: "coordinator", kind: "routed", text: text2, threadId: thread.id, threadTitle: thread.title });
    if (thread.state !== "working") this.store.setState(projectId, threadId, "working");
    if (thread.remindAt !== void 0) this.store.setReminder(projectId, threadId, void 0);
    return id;
  }
  /**
   * Send a message to the coordinator, creating it when the project has none yet.
   * @returns the accepted message id and the coordinator's Session id.
   */
  async messageCoordinator(projectId, text2, sender, prefix = "", title) {
    if (text2.trim() === "") throw new ProjectError("invalid", "the message is empty");
    const sessionId = await this.ensureCoordinator(projectId, title);
    const agent = await this.agentOf(sessionId);
    if (sender.kind === "agent") {
      const from = this.store.roleOf(sender.agent.id);
      if (from?.role === "thread") this.store.chatAppend(projectId, { role: "thread", text: text2, threadId: from.thread.id, threadTitle: from.thread.title });
    }
    if (sender.kind === "agent") return { messageId: await this.deliver(agent, `${prefix}${text2}`, sender, "steer"), sessionId };
    const sent = { id: "", text: `${prefix}${text2}`.trim(), at: Date.now() };
    this.waiting.set(projectId, [...(this.waiting.get(projectId) ?? []).filter((entry) => Date.now() - entry.at < 6e5), sent]);
    try {
      sent.id = await this.deliver(agent, `${prefix}${text2}`, sender, "steer");
    } catch (error) {
      this.settle(projectId, sent);
      throw error;
    }
    this.store.chatAppend(projectId, { role: "user", text: sent.text });
    return { messageId: sent.id, sessionId };
  }
  /** Whether the Session's record of a person's message is one this panel sent and already wrote down. */
  settle(projectId, entry) {
    if (entry === void 0) return false;
    const rest = (this.waiting.get(projectId) ?? []).filter((candidate) => candidate !== entry);
    if (rest.length === 0) this.waiting.delete(projectId);
    else this.waiting.set(projectId, rest);
    return true;
  }
  /**
   * Record a thread's report and tell the coordinator, when the project has one.
   * @param agent - the reporting thread's agent.
   */
  async report(projectId, threadId, report, agent) {
    if (report.summary.trim() === "") throw new ProjectError("invalid", "a report needs a summary");
    this.checkpoint(projectId, threadId);
    const thread = this.store.report(projectId, threadId, report);
    this.reported.add(thread.sessionId);
    if (report.state !== "blocked") this.store.closeDecisions(projectId, threadId);
    this.store.chatAppend(projectId, {
      role: "thread",
      text: report.summary,
      threadId: thread.id,
      threadTitle: thread.title,
      state: report.state,
      ...report.files === void 0 || report.files.length === 0 ? {} : { files: report.files }
    });
    await this.tellCoordinator(projectId, threadId, reportNotice(thread), agent);
    return thread;
  }
  async tellCoordinator(projectId, threadId, text2, agent) {
    const project = this.store.get(projectId);
    if (project.coordinatorSessionId === void 0) return;
    try {
      const coordinator = await this.agentOf(project.coordinatorSessionId);
      await this.deliver(coordinator, text2, { kind: "agent", agent }, "steer");
    } catch (error) {
      this.ctx.logger.warn(`dsh-projects: coordinator of "${projectId}" did not receive the report of ${threadId}: ${String(error)}`);
    }
  }
  /**
   * Put a choice in front of the person. A thread that asks is blocked until the answer arrives.
   * @param agent - the asking session's agent: a thread, or the coordinator.
   * @returns the stored decision.
   */
  async askDecision(projectId, input, agent) {
    const role = this.store.roleOf(agent.id);
    const threadId = role?.role === "thread" ? role.thread.id : void 0;
    const decision = this.store.addDecision(projectId, { ...input, threadId });
    if (threadId === void 0) {
      this.store.chatAppend(projectId, { role: "coordinator", kind: "decision", decisionId: decision.id, text: decision.question });
      return decision;
    }
    this.checkpoint(projectId, threadId);
    const thread = this.store.report(projectId, threadId, { state: "blocked", summary: decision.question });
    this.reported.add(thread.sessionId);
    this.store.chatAppend(projectId, { role: "thread", kind: "decision", decisionId: decision.id, text: decision.question, threadId, threadTitle: thread.title, state: "blocked" });
    await this.tellCoordinator(projectId, threadId, decisionNotice(thread, decision), agent);
    return decision;
  }
  /**
   * Record the person's pick and tell whoever asked.
   * @param choice - index of the picked option.
   */
  async answerDecision(projectId, decisionId, choice) {
    const decision = this.store.answerDecision(projectId, decisionId, choice);
    const text2 = decisionAnswer(decision);
    if (decision.threadId === void 0) await this.messageCoordinator(projectId, text2, { kind: "user" });
    else await this.messageThread(projectId, decision.threadId, text2, { kind: "user" }, false);
    return decision;
  }
  /**
   * Commit everything in an isolated thread's worktree to its branch.
   * @returns the thread, with its latest commit recorded; unchanged for a thread that shares the working directory.
   */
  checkpoint(projectId, threadId) {
    const thread = this.store.thread(projectId, threadId);
    if (thread.worktree === void 0) return thread;
    try {
      const result = checkpoint(thread.worktree, `${thread.title} (${thread.id})`);
      return result.head === thread.head ? thread : this.store.setCommits(projectId, threadId, { head: result.head });
    } catch (error) {
      const unresolved = conflicts(thread.worktree);
      if (unresolved.length > 0) {
        throw new ProjectError("conflict", `these files still have conflict markers: ${unresolved.join(", ")}. Resolve them, then report again.`);
      }
      throw new ProjectError("conflict", `could not commit the thread's work: ${error instanceof GitError ? error.output : String(error)}`);
    }
  }
  /**
   * Merge an isolated thread's branch into the branch checked out in the project's working directory.
   * @returns the thread and a summary for whoever asked.
   */
  mergeThread(projectId, threadId) {
    const project = this.store.get(projectId);
    const current = this.store.thread(projectId, threadId);
    if (current.worktree === void 0 || current.branch === void 0) {
      throw new ProjectError("invalid", `thread ${threadId} works in the project's working directory directly; there is nothing to merge`);
    }
    if (this.isRunning(current.sessionId)) throw new ProjectError("conflict", `thread ${threadId} is still working; merge it after it reports`);
    const thread = this.checkpoint(projectId, threadId);
    const commits = ahead(project.cwd, current.branch);
    const into = currentBranch(project.cwd);
    if (commits > 0) {
      try {
        mergeBranch(project.cwd, current.branch, `Merge thread ${thread.id}: ${thread.title}`);
      } catch (error) {
        const detail = error instanceof GitError ? error.output : String(error);
        throw new ProjectError("conflict", `thread ${threadId} does not merge cleanly into ${into}. ${detail}
Ask the thread to bring in the latest ${into} with project_sync, resolve the conflicts and report again; then merge.`);
      }
    }
    return { thread: this.store.setCommits(projectId, threadId, { mergedHead: thread.head }), into, commits };
  }
  /**
   * Bring the project's branch, or another thread's checkpointed work, into an isolated thread's worktree.
   * @param fromThreadId - another thread of the project; omitted for the project's own branch.
   * @returns the conflicting paths, empty when everything applied cleanly.
   */
  syncThread(projectId, threadId, fromThreadId) {
    const project = this.store.get(projectId);
    const thread = this.checkpoint(projectId, threadId);
    if (thread.worktree === void 0) throw new ProjectError("invalid", "this thread already works in the project's working directory");
    let ref;
    if (fromThreadId === void 0) ref = head(project.cwd);
    else {
      const other = this.store.thread(projectId, fromThreadId);
      if (other.branch === void 0) throw new ProjectError("invalid", `thread ${fromThreadId} has no branch of its own`);
      ref = other.branch;
    }
    const from = fromThreadId === void 0 ? currentBranch(project.cwd) : `thread ${fromThreadId}`;
    try {
      const conflicts2 = mergeInto(thread.worktree, ref, `Bring in ${from}`);
      if (conflicts2.length === 0) this.store.setCommits(projectId, threadId, { head: head(thread.worktree) });
      return { from, conflicts: conflicts2 };
    } catch (error) {
      throw new ProjectError("conflict", `could not bring in ${from}: ${error instanceof GitError ? error.output : String(error)}`);
    }
  }
  /** Before a project is deleted: stop its Sessions, keep every thread's work on its branch, drop the worktrees. */
  async retireProject(projectId) {
    const project = this.store.get(projectId);
    const stopped = this.stopProject(projectId);
    this.waiting.delete(projectId);
    const registry = this.ctx.workspaceRegistry;
    const sessions = [...project.coordinatorSessionId === void 0 ? [] : [project.coordinatorSessionId], ...project.threads.map((thread) => thread.sessionId)];
    for (const sessionId of sessions) {
      try {
        await registry.archiveSession(asSessionId(sessionId), { stopActivity: true });
      } catch (error) {
        this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not archived: ${String(error)}`);
      }
    }
    for (const thread of project.threads) {
      if (thread.worktree === void 0) continue;
      try {
        checkpoint(thread.worktree, `${thread.title} (${thread.id})`);
      } catch {
      }
      await this.dropWorkspace(thread.worktree);
      removeWorktree(project.cwd, thread.worktree);
      this.shown.delete(thread.sessionId);
    }
    if (this.store.ownsWorkspace(projectId)) await this.dropWorkspace(project.cwd);
    return stopped;
  }
  async dropWorkspace(path) {
    try {
      const registry = this.ctx.workspaceRegistry;
      const workspace = await registry.resolveByPath(path);
      if (workspace !== void 0) await registry.delete(workspace.id);
    } catch (error) {
      this.ctx.logger.warn(`dsh-projects: workspace at ${path} was not removed: ${String(error)}`);
    }
  }
  /**
   * Keep the sidebar in step with the thread list: an isolated thread has a Workspace of its own while it is open,
   * and leaves the sidebar when it is resolved. Its worktree and history stay, so reopening brings it back.
   */
  async reconcileSidebar() {
    const registry = this.ctx.workspaceRegistry;
    for (const project of this.store.list()) {
      for (const thread of project.threads) {
        if (thread.worktree === void 0) continue;
        const visible = !thread.resolved;
        if ((this.shown.get(thread.sessionId) ?? true) === visible) continue;
        this.shown.set(thread.sessionId, visible);
        try {
          if (visible) {
            await registry.unarchiveSession(asSessionId(thread.sessionId));
            const workspace = await registry.resolveByPath(thread.worktree) ?? await registry.create(thread.worktree, `${project.name} \xB7 ${thread.title}`);
            await workspace.attachSession(asSessionId(thread.sessionId));
          } else {
            await registry.archiveSession(asSessionId(thread.sessionId), { stopActivity: true });
            await this.dropWorkspace(thread.worktree);
          }
        } catch (error) {
          this.ctx.logger.warn(`dsh-projects: sidebar entry of ${thread.id} was not updated: ${String(error)}`);
        }
      }
    }
  }
  /** Cancel a Session's running turn, if it has one. Its pending messages stay queued. */
  stopSession(sessionId) {
    if (!this.isRunning(sessionId)) return false;
    try {
      this.ctx.sessionController.cancel({ sessionId: asSessionId(sessionId) });
      return true;
    } catch (error) {
      this.ctx.logger.warn(`dsh-projects: session ${sessionId} was not stopped: ${String(error)}`);
      return false;
    }
  }
  /** Stop every running Session of a project, as when the project is deleted. */
  stopProject(projectId) {
    const project = this.store.get(projectId);
    const sessions = [...project.coordinatorSessionId === void 0 ? [] : [project.coordinatorSessionId], ...project.threads.map((thread) => thread.sessionId)];
    return sessions.filter((sessionId) => this.stopSession(sessionId)).length;
  }
  /**
   * Rename a thread and the Session that runs it.
   * @returns the stored thread.
   */
  async renameThread(projectId, threadId, title) {
    const thread = this.store.renameThread(projectId, threadId, title);
    try {
      const agent = await this.agentOf(thread.sessionId);
      this.ctx.get("sessionTitle")?.rename(agent.session, thread.title);
    } catch (error) {
      this.ctx.logger.warn(`dsh-projects: session of ${threadId} was not renamed: ${String(error)}`);
    }
    this.ctx.emit("dsh-projects/roles-changed");
    return thread;
  }
  /** Wire turn tracking: a thread that works again is `working`, and one that stops silently is asked to report. */
  observe() {
    for (const project of this.store.list()) {
      for (const thread of project.threads) if (thread.worktree !== void 0) this.shown.set(thread.sessionId, !thread.resolved);
    }
    this.ctx.effect(() => this.store.onChange(() => {
      this.reconciling = this.reconciling.then(() => this.reconcileSidebar()).catch(() => void 0);
    }), "dsh-projects: sidebar sync");
    this.ctx.on("agent/status", ({ agent, status }) => {
      const role = this.store.roleOf(agent.id);
      if (role === void 0) return;
      if (role.role === "thread" && status === "running") {
        this.reported.delete(agent.id);
        this.reminded.delete(agent.id);
        if (role.thread.state !== "working") this.store.setState(role.project.id, role.thread.id, "working");
      }
      this.ctx.emit("dsh-projects/activity");
    });
    this.ctx.on("agent/turn-stopping", ({ agent }) => {
      const role = this.store.roleOf(agent.id);
      if (role?.role !== "thread" || this.reported.has(agent.id) || this.reminded.has(agent.id)) return;
      this.reminded.add(agent.id);
      agent.steer(createUserMessage({
        content: [{ type: "text", text: REPORT_REMINDER }],
        source: { kind: "dsh-projects", form: "notice", summary: "Project thread asked to report before stopping" }
      }));
    });
    this.ctx.on("session/event", (session, event) => {
      const role = this.store.roleOf(session.id);
      if (role?.role !== "coordinator") return;
      if (event.type === "user/message") {
        if (event.data.source?.kind !== "user") return;
        const text2 = textOf(event.data.content);
        const line = this.waiting.get(role.project.id) ?? [];
        const known = this.settle(role.project.id, line.find((entry) => entry.id !== "" && entry.id === event.data.id) ?? line.find((entry) => entry.text === text2.trim()));
        if (!known && !text2.trimStart().startsWith("<system-reminder>") && !text2.startsWith(DECISION_ANSWER_PREFIX)) this.store.chatAppend(role.project.id, { role: "user", text: text2 });
      } else if (event.type === "assistant/message") {
        const text2 = textOf(event.data.message.content);
        if (text2.trim() !== "") this.saying.set(session.id, text2);
      } else if (event.type === "turn/end") {
        const text2 = this.saying.get(session.id);
        this.saying.delete(session.id);
        if (text2 !== void 0) this.store.chatAppend(role.project.id, { role: "coordinator", text: text2 });
      }
    });
    this.ctx.on("agent/disposed", ({ agent }) => {
      this.reported.delete(agent.id);
      this.reminded.delete(agent.id);
      this.saying.delete(agent.id);
    });
  }
};
function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n\n");
}

// src/tools.ts
import { defineTool, ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { AgentToolRegistry } from "@deepseek-ai/dsh-tools/pipeline";
var SHARED_TOOLS = ["project_memory_read", "project_memory_write", "project_file_save"];
var BOTH_ROLES = ["project_decision", "project_thread_message", "project_thread_list", "project_thread_read", "project_thread_rename", ...SHARED_TOOLS];
var COORDINATOR_TOOLS = ["project_thread_start", "project_thread_resolve", ...BOTH_ROLES];
var THREAD_TOOLS = ["project_report", "project_checklist", "project_message_coordinator", ...BOTH_ROLES];
var MERGE_TOOL = "project_thread_merge";
var SYNC_TOOL = "project_sync";
var REPORT_STATES = THREAD_STATES.filter((state) => state !== "working");
var text = (value) => [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }];
function threadView(thread, running) {
  return {
    id: thread.id,
    title: thread.title,
    state: thread.state,
    running,
    resolved: thread.resolved,
    summary: thread.summary,
    files: [...thread.files ?? []],
    ...thread.branch === void 0 ? {} : { branch: thread.branch, merge: thread.head === thread.base ? "no changes" : thread.head === thread.mergedHead ? "merged" : "not merged" },
    checklist: thread.checklist.map((item) => `[${item.status === "completed" ? "x" : item.status === "in_progress" ? "~" : " "}] ${item.content}`),
    session_id: thread.sessionId
  };
}
function registerTools(ctx, store, runtime) {
  const tools = new AgentToolRegistry();
  const roleOf = (agent, tool) => {
    if (agent === void 0) throw new ToolContextUnavailableError(`${tool} requires a calling agent`);
    const role = store.roleOf(agent.id);
    if (role === void 0) throw new ToolContextUnavailableError(`${tool} is only available in a project session`);
    return role;
  };
  const guarded = async (work) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProjectError) throw new ToolArgsError([error.message]);
      throw error;
    }
  };
  const json2 = { schema: { type: "object", additionalProperties: true, properties: {} }, render: (_args, value) => text(value) };
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_start",
    host: "independent",
    description: "Start a new thread of this project: an independent session that works on one goal in the project working directory and reports back. The thread sees only the brief, so make it self-contained. Returns at once; the thread's report arrives later as a message.",
    parameters: {
      title: { type: "string", required: true, description: 'Three to six words naming the goal, verb first, such as "Fix Safari export button".' },
      brief: { type: "string", required: true, description: "What to do, what is already known, and what done looks like." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Start project thread", rawInput: args.title, content: text(args.brief) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_thread_start");
      const thread = await runtime.startThread(role.project.id, args, { kind: "agent", agent: exec.agent });
      return { thread_id: thread.id, session_id: thread.sessionId, state: thread.state };
    })
  })), "dsh-projects.project_thread_start");
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_message",
    host: "independent",
    description: "Send a message to an existing thread of this project, to add follow-up work, answer its question or redirect it. From a thread, use it only when your work and that thread's work depend on each other. A running thread reads it at its next step; an idle thread starts working again, and a resolved one is reopened. Does not wait for a reply.",
    parameters: {
      thread_id: { type: "string", required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
      message: { type: "string", required: true, description: "The message, self-contained." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Message project thread", rawInput: args.thread_id, content: text(args.message) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_thread_message");
      const messageId = await runtime.messageThread(role.project.id, args.thread_id, args.message, { kind: "agent", agent: exec.agent });
      return { message_id: messageId };
    })
  })), "dsh-projects.project_thread_message");
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_list",
    host: "independent",
    description: "List the threads of this project with their state, latest summary and checklist.",
    parameters: {
      include_resolved: { type: "boolean", description: "Also list resolved threads. Defaults to false." }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_thread_list");
      const threads = role.project.threads.filter((thread) => args.include_resolved === true || !thread.resolved);
      return { threads: threads.map((thread) => threadView(thread, runtime.isRunning(thread.sessionId))) };
    })
  })), "dsh-projects.project_thread_list");
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_read",
    host: "independent",
    description: "Read one thread of this project: its brief, state, checklist and every report it has made, oldest first.",
    parameters: {
      thread_id: { type: "string", required: true, description: 'Thread handle such as "t2", from project_thread_list.' }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_thread_read");
      const thread = store.thread(role.project.id, args.thread_id);
      return {
        ...threadView(thread, runtime.isRunning(thread.sessionId)),
        brief: thread.brief,
        started_by: thread.startedBy,
        reports: thread.reports.map((report) => ({ at: new Date(report.at).toISOString(), state: report.state, summary: report.summary, files: [...report.files ?? []] }))
      };
    })
  })), "dsh-projects.project_thread_read");
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_rename",
    host: "independent",
    description: "Set a thread's title, the name the person sees in the project's thread list. Rename when the goal changed or narrowed and the title no longer says what the thread is working on. A thread renames itself; the coordinator names the thread.",
    parameters: {
      title: { type: "string", required: true, description: "Three to six words naming the goal, verb first." },
      thread_id: { type: "string", description: 'Thread handle such as "t2". Required for the coordinator; a thread leaves it out.' }
    },
    output: json2,
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_thread_rename");
      if (role.role === "thread" && args.thread_id !== void 0 && args.thread_id !== role.thread.id) {
        throw new ToolArgsError(["a thread can only rename itself"]);
      }
      const threadId = role.role === "thread" ? role.thread.id : args.thread_id;
      if (threadId === void 0) throw new ToolArgsError(["thread_id is required"]);
      const thread = await runtime.renameThread(role.project.id, threadId, args.title);
      return { thread_id: thread.id, title: thread.title };
    })
  })), "dsh-projects.project_thread_rename");
  ctx.effect(() => tools.register(defineTool({
    name: "project_thread_resolve",
    host: "independent",
    description: "Resolve a done or failed thread, or reopen a resolved one. A resolved thread is hidden from the person's list. Resolve only when nothing is left for the thread or the person to do; a thread that is review_ready, blocked or working cannot be resolved here.",
    parameters: {
      thread_id: { type: "string", required: true, description: 'Thread handle such as "t2", from project_thread_list.' },
      resolved: { type: "boolean", required: true, description: "true resolves, false reopens." }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_thread_resolve");
      if (role.role !== "coordinator") throw new ToolContextUnavailableError("project_thread_resolve is only available to the coordinator");
      const current = store.thread(role.project.id, args.thread_id);
      if (args.resolved && current.state !== "done" && current.state !== "failed") {
        throw new ToolArgsError([`thread ${current.id} is ${current.state}; only a done or failed thread can be resolved here. A thread that is review_ready or blocked waits on the person, who resolves it from the Projects panel.`]);
      }
      const thread = store.setResolved(role.project.id, args.thread_id, args.resolved);
      return { thread_id: thread.id, resolved: thread.resolved };
    })
  })), "dsh-projects.project_thread_resolve");
  ctx.effect(() => tools.register(defineTool({
    name: "project_report",
    host: "independent",
    description: "Report this thread's state and a short summary to the project. Call it once before you stop. The coordinator and the person read this report instead of the whole session, so lead with the outcome and name any file you delivered.",
    parameters: {
      state: { type: "string", required: true, enum: [...REPORT_STATES], description: "review_ready (delivered, waiting for review) | done (nothing left) | blocked (need an answer) | failed (could not do it)." },
      summary: { type: "string", required: true, description: "One to four sentences. For blocked, say exactly what you need and from whom." },
      files: { type: "array", items: { type: "string" }, description: "Paths in the shared folder of the files this report delivers, as project_file_save returned them. The person gets a download link for each." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Report to project", rawInput: args.state, content: text(args.summary) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_report");
      if (role.role !== "thread") throw new ToolContextUnavailableError("project_report is only available in a thread");
      const thread = await runtime.report(role.project.id, role.thread.id, args, exec.agent);
      return { thread_id: thread.id, state: thread.state };
    })
  })), "dsh-projects.project_report");
  ctx.effect(() => tools.register(defineTool({
    name: "project_decision",
    host: "independent",
    description: "Put a multiple choice decision in front of the person as a card on the project page: one question, two to four options, one recommended. Use it when you cannot go on without the person choosing, or when the choice changes their goal or cannot be undone. Ask once and end your turn; the pick arrives later as a message. In a thread this also reports the thread as blocked, so do not call project_report after it.",
    parameters: {
      question: { type: "string", required: true, description: "The question, in about twelve words, in the person's language." },
      options: {
        type: "array",
        required: true,
        description: "Two to four options.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            label: { type: "string", required: true, description: "Option name, a few words." },
            consequence: { type: "string", required: true, description: "What happens if the person picks it, in one sentence." }
          }
        }
      },
      recommended: { type: "number", required: true, description: "Index of the option you recommend, from 0." },
      reason: { type: "string", description: "Why you recommend it, in one sentence." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Ask the person to decide", content: text(args.question) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_decision");
      const decision = await runtime.askDecision(role.project.id, args, exec.agent);
      return { decision_id: decision.id, asked: true, next: "End your turn now. The person's pick arrives as a message." };
    })
  })), "dsh-projects.project_decision");
  ctx.effect(() => tools.register(defineTool({
    name: "project_checklist",
    host: "independent",
    description: "Show this thread's progress as a checklist the person sees on the project page. Each call replaces the whole list. Post it when you start and update it as each step completes.",
    parameters: {
      items: {
        type: "array",
        required: true,
        description: "The complete checklist, in the order the work happens.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            content: { type: "string", required: true, description: "One step, as a short line." },
            status: { type: "string", required: true, enum: [...CHECK_STATES], description: "pending | in_progress | completed." }
          }
        }
      }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_checklist");
      if (role.role !== "thread") throw new ToolContextUnavailableError("project_checklist is only available in a thread");
      const thread = store.setChecklist(role.project.id, role.thread.id, args.items);
      return { items: thread.checklist.length, completed: thread.checklist.filter((item) => item.status === "completed").length };
    })
  })), "dsh-projects.project_checklist");
  ctx.effect(() => tools.register(defineTool({
    name: "project_message_coordinator",
    host: "independent",
    description: "Send a message to the project coordinator, for something it must act on now, such as work that belongs in another thread. Do not use it for status: the coordinator already receives your project_report.",
    parameters: {
      message: { type: "string", required: true, description: "What you need, with only the background it takes." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Message project coordinator", content: text(args.message) }),
    execute: (args, exec) => guarded(async () => {
      const role = roleOf(exec.agent, "project_message_coordinator");
      if (role.role !== "thread") throw new ToolContextUnavailableError("project_message_coordinator is only available in a thread");
      const sent = await runtime.messageCoordinator(
        role.project.id,
        args.message,
        { kind: "agent", agent: exec.agent },
        `Thread ${role.thread.id} "${role.thread.title}" sent a message:
`
      );
      return { message_id: sent.messageId };
    })
  })), "dsh-projects.project_message_coordinator");
  ctx.effect(() => tools.register(defineTool({
    name: "project_memory_read",
    host: "independent",
    description: "Read the project's shared memory. Without a path, lists every memory document; with a path, returns that document.",
    parameters: {
      path: { type: "string", description: 'Document path inside the memory folder, such as "MEMORY.md" or "deploy.md". Omit to list documents.' }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_memory_read");
      if (args.path === void 0 || args.path.trim() === "") {
        return { documents: store.memoryList(role.project.id).map((entry) => ({ path: entry.path, bytes: entry.size })) };
      }
      return { path: args.path, content: store.memoryRead(role.project.id, args.path) };
    })
  })), "dsh-projects.project_memory_read");
  ctx.effect(() => tools.register(defineTool({
    name: "project_memory_write",
    host: "independent",
    description: "Write a document of the project's shared memory, which every thread of the project reads. Keep one markdown document per subject and update it in place; a new document gets a pointer line in MEMORY.md automatically. Empty content deletes the document.",
    parameters: {
      path: { type: "string", required: true, description: 'Document path ending in .md, such as "deploy.md". "MEMORY.md" is the index.' },
      content: { type: "string", required: true, description: "The full new text, or the text to add when mode is append." },
      mode: { type: "string", enum: ["replace", "append"], description: "replace (default) writes the whole document; append adds to its end." }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Write project memory", rawInput: args.path, content: text(args.content) }),
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_memory_write");
      if (args.content.trim() === "" && args.mode !== "append") {
        store.memoryDelete(role.project.id, args.path);
        return { path: args.path, deleted: true };
      }
      return store.memoryWrite(role.project.id, args.path, args.content, args.mode === "append" ? "append" : "replace");
    })
  })), "dsh-projects.project_memory_write");
  ctx.effect(() => tools.register(defineTool({
    name: "project_file_save",
    host: "independent",
    description: `Copy a file from the project working directory into the project's shared folder, where the person and every other thread can get it. Write the file in the working directory first, then save it here. Without "from", lists the shared folder.`,
    parameters: {
      from: { type: "string", description: "Path of the file to share, absolute or relative to the project working directory. Omit to list the shared folder." },
      as: { type: "string", description: `Path inside the shared folder, such as "reports/summary.md". Defaults to the file's own name.` }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, "project_file_save");
      if (args.from === void 0 || args.from.trim() === "") {
        return { shared_folder: store.filesDir(role.project.id), files: store.filesList(role.project.id).map((entry) => ({ path: entry.path, bytes: entry.size })) };
      }
      const saved = store.fileImport(role.project.id, args.from, args.as, role.role === "thread" ? role.thread.worktree : void 0);
      return { ...saved, shared_folder: store.filesDir(role.project.id) };
    })
  })), "dsh-projects.project_file_save");
  ctx.effect(() => tools.register(defineTool({
    name: MERGE_TOOL,
    host: "independent",
    description: "Merge a thread's branch into the branch checked out in the project's working directory. Use it after the thread reported, when its work should land. A merge that conflicts changes nothing and says which files conflict.",
    parameters: {
      thread_id: { type: "string", required: true, description: 'Thread handle such as "t2", from project_thread_list.' }
    },
    output: json2,
    presentCall: (args) => ({ card: "generic", kind: "other", title: "Merge project thread", rawInput: args.thread_id }),
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, MERGE_TOOL);
      if (role.role !== "coordinator") throw new ToolContextUnavailableError(`${MERGE_TOOL} is only available to the coordinator`);
      const merged = runtime.mergeThread(role.project.id, args.thread_id);
      return { thread_id: merged.thread.id, merged_into: merged.into, commits: merged.commits };
    })
  })), `dsh-projects.${MERGE_TOOL}`);
  ctx.effect(() => tools.register(defineTool({
    name: SYNC_TOOL,
    host: "independent",
    description: "Bring newer work into your working directory: the project's branch as it is now, or another thread's reported work. Your own changes are committed first. If files conflict they are left with conflict markers for you to fix; calling project_report afterwards concludes the merge.",
    parameters: {
      from_thread: { type: "string", description: `Another thread's handle such as "t2", to bring in what it has reported. Omit to bring in the project's branch.` }
    },
    output: json2,
    execute: (args, exec) => guarded(() => {
      const role = roleOf(exec.agent, SYNC_TOOL);
      if (role.role !== "thread") throw new ToolContextUnavailableError(`${SYNC_TOOL} is only available in a thread`);
      const result = runtime.syncThread(role.project.id, role.thread.id, args.from_thread === void 0 || args.from_thread.trim() === "" ? void 0 : args.from_thread);
      return { brought_in: result.from, conflicts: result.conflicts, clean: result.conflicts.length === 0 };
    })
  })), `dsh-projects.${SYNC_TOOL}`);
  ctx.on("tools/pre-execute", async (exec, next) => {
    if (exec.name === "wait_agent" && exec.agent !== void 0 && store.roleOf(exec.agent.id)?.role === "coordinator") {
      return { kind: "deny", reason: "The project coordinator does not wait for threads. Tell the person what you handed off and end your turn; each thread's report arrives as a message and starts a new turn for you." };
    }
    return next();
  });
  const sync = (agent) => {
    const role = store.roleOf(agent.id);
    if (role === void 0) tools.set(agent, []);
    else if (role.role === "coordinator") tools.set(agent, role.project.isolation === true ? [...COORDINATOR_TOOLS, MERGE_TOOL] : COORDINATOR_TOOLS);
    else tools.set(agent, role.thread.worktree === void 0 ? THREAD_TOOLS : [...THREAD_TOOLS, SYNC_TOOL]);
  };
  const syncAll = () => {
    for (const agent of ctx.agents.list()) sync(agent);
  };
  ctx.on("agent/created", ({ agent }) => {
    sync(agent);
    return void 0;
  });
  ctx.on("dsh-projects/roles-changed", syncAll);
  ctx.tools.include(tools);
  syncAll();
}

// src/index.ts
var name = "dsh-projects";
var inject = ["tools", "agents", "systemPrompt", "sessions", "sessionController", "workspaceRegistry", "webServer"];
var Config = z.object({
  root: z.string()
});
var SECTION_ORDER = 650;
var CONTEXT_ORDER = 300;
async function toRequest(req) {
  const method = (req.method ?? "GET").toUpperCase();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk;
    size += buffer.byteLength;
    if (size <= MAX_UPLOAD_BYTES + 1) chunks.push(buffer);
  }
  return new Request(url, { method, headers, body: Buffer.concat(chunks) });
}
function apply(ctx, config = {}) {
  const store = new ProjectStore(config.root === void 0 || config.root === "" ? dshHomePath("projects") : config.root);
  const runtime = new ProjectRuntime(ctx, store);
  runtime.observe();
  registerTools(ctx, store, runtime);
  ctx.effect(() => store.onChange(() => {
    ctx.emit("dsh-projects/roles-changed");
  }), "dsh-projects: role sync");
  ctx.systemPrompt.section({
    name: "dsh-projects:policy",
    order: SECTION_ORDER,
    interpolate: false,
    retirement: "This session no longer belongs to a project. The project instructions no longer apply.",
    text: ({ agent }) => {
      const role = agent === void 0 ? void 0 : store.roleOf(agent.id);
      return role === void 0 ? "" : policySection(role, store.filesDir(role.project.id));
    }
  });
  ctx.systemPrompt.context({
    name: "dsh-projects:state",
    order: CONTEXT_ORDER,
    interpolate: false,
    text: ({ agent }) => {
      const role = agent === void 0 ? void 0 : store.roleOf(agent.id);
      return role === void 0 ? "" : runtimeContext(role, store.memoryIndex(role.project.id));
    }
  });
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    auth: "required",
    path: API_PREFIX,
    handler: async (req, res, peer) => {
      let response;
      if (peer?.principal.kind !== "owner") {
        response = new Response(JSON.stringify({ error: { code: "forbidden", message: "owner access required" } }), {
          status: 403,
          headers: { "content-type": "application/json; charset=utf-8" }
        });
      } else {
        response = await handle(await toRequest(req), store, runtime);
      }
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      res.end(Buffer.from(await response.arrayBuffer()));
    }
  }), `dsh-projects: ${API_PREFIX}`);
  ctx.logger.info(`dsh-projects: ${store.list().length} project(s) under ${store.root}`);
}
export {
  Config,
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
