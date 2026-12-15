// src/index.ts
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";

// src/store.ts
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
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
  mkdirSync(dirname(path), { recursive: true });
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
      const absolute = join(directory, name2);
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
var ProjectStore = class {
  root;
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
        parsed = JSON.parse(readFileSync(join(this.root, name2, "project.json"), "utf8"));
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
    writeAtomic(join(this.root, project.id, "project.json"), `${JSON.stringify(saved, null, 2)}
`);
    this.index(saved);
    this.touch();
    return saved;
  }
  projectDir(id) {
    return join(this.root, id);
  }
  memoryDir(id) {
    return join(this.root, id, "memory");
  }
  filesDir(id) {
    return join(this.root, id, "files");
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
    for (let n = 2; this.projects.has(id); n += 1) id = `${base}-${n}`;
    const cwd = input.cwd?.trim();
    if (cwd !== void 0 && cwd !== "") {
      const stats = statSync(cwd, { throwIfNoEntry: false });
      if (stats === void 0 || !stats.isDirectory()) {
        throw new ProjectError("invalid", `working directory "${cwd}" is not an existing folder`);
      }
    }
    const workspace = cwd === void 0 || cwd === "" ? join(this.root, id, "workspace") : resolve(cwd);
    mkdirSync(workspace, { recursive: true });
    mkdirSync(this.filesDir(id), { recursive: true });
    mkdirSync(this.memoryDir(id), { recursive: true });
    writeAtomic(join(this.memoryDir(id), MEMORY_INDEX), "");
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
    return this.save({ ...project, name: name2, instructions: patch.instructions === void 0 ? project.instructions : patch.instructions.trim() });
  }
  /** Forget a project and delete its memory and shared files. Its dsh Sessions and working directory stay. */
  remove(id) {
    const project = this.get(id);
    this.unindex(project);
    this.projects.delete(id);
    rmSync(join(this.root, id, "project.json"), { force: true });
    rmSync(this.memoryDir(id), { recursive: true, force: true });
    rmSync(this.filesDir(id), { recursive: true, force: true });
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
  addThread(projectId, input) {
    const project = this.get(projectId);
    const now = Date.now();
    const thread = {
      id: `t${project.nextThread}`,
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
      updatedAt: now
    };
    this.save({ ...project, threads: [...project.threads, thread], nextThread: project.nextThread + 1 });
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
      return readFileSync(join(this.memoryDir(projectId), MEMORY_INDEX), "utf8");
    } catch {
      return "";
    }
  }
  memoryRead(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.memoryDir(projectId), path);
    try {
      return readFileSync(target.absolute, "utf8");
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
      existing = readFileSync(target.absolute, "utf8");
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
        writeAtomic(join(this.memoryDir(projectId), MEMORY_INDEX), `${index.replace(/\n*$/, index === "" ? "" : "\n")}${pointer}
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
    rmSync(target.absolute, { force: true });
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
      return readFileSync(target.absolute);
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
   * Copy a file from the project's working directory into the shared folder.
   * @param source - path of an existing file, absolute or relative to the working directory; it must resolve inside it.
   * @param as - destination path inside the shared folder; defaults to the source's file name.
   * @returns the shared path and size.
   */
  fileImport(projectId, source, as) {
    const project = this.get(projectId);
    const absolute = isAbsolute(source) ? source : resolve(project.cwd, source);
    let real;
    let root;
    try {
      real = realpathSync(absolute);
      root = realpathSync(project.cwd);
    } catch {
      throw new ProjectError("not_found", `file "${source}" does not exist`);
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new ProjectError("invalid", `"${source}" is outside the project working directory ${project.cwd}; copy it there first`);
    }
    const stats = statSync(real);
    if (!stats.isFile()) throw new ProjectError("invalid", `"${source}" is not a file`);
    if (stats.size > MAX_SHARED_FILE_BYTES) throw new ProjectError("invalid", `"${source}" is ${stats.size} bytes; a shared file is at most ${MAX_SHARED_FILE_BYTES}`);
    const target = safeJoin(this.filesDir(projectId), as === void 0 || as.trim() === "" ? basename(real) : as);
    mkdirSync(dirname(target.absolute), { recursive: true });
    copyFileSync(real, target.absolute);
    this.touch();
    return { path: target.relative, bytes: stats.size };
  }
  fileDelete(projectId, path) {
    this.get(projectId);
    const target = safeJoin(this.filesDir(projectId), path);
    rmSync(target.absolute, { force: true });
    this.touch();
  }
};

// src/http.ts
var API_PREFIX = "/dsh-projects/api";
var INTENT_HEADER = "x-dsh-projects";
var MAX_UPLOAD_BYTES = MAX_SHARED_FILE_BYTES;
var STOPPED_AFTER_MS = 5e3;
var MAX_REMIND_DAYS = 30;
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
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    coordinator: project.coordinatorSessionId === void 0 ? null : { sessionId: project.coordinatorSessionId, ...await runtime.activity(project.coordinatorSessionId) },
    threads: await Promise.all(project.threads.map(async (thread) => {
      const activity = await runtime.activity(thread.sessionId);
      const stopped = thread.state === "working" && !activity.running && now - thread.updatedAt > STOPPED_AFTER_MS;
      return { ...thread, ...activity, state: stopped ? "stopped" : thread.state, snoozed: thread.remindAt !== void 0 && thread.remindAt > now };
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
      const project = store.create({ name: name2, cwd: stringField(input, "cwd"), instructions: stringField(input, "instructions") });
      return json(201, { project: await projectView(store, runtime, project) });
    }
    const projectId = parts[1];
    const section = parts[2];
    if (section === void 0) {
      if (method === "DELETE") {
        const stopped = runtime.stopProject(projectId);
        store.remove(projectId);
        return json(200, { deleted: true, stopped });
      }
      if (method !== "POST") return failure(405, "method_not_allowed", "use POST or DELETE");
      const input = await body(request);
      const project = store.update(projectId, { name: stringField(input, "name"), instructions: stringField(input, "instructions") });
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
      return json(200, { thread: store.thread(projectId, threadId) });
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
- Write thread titles and briefs in the language the person writes in.
- Check project_thread_list before starting a thread, so that follow-up work goes to the thread that already has the context.
- When a thread reports, tell the person the outcome in one or two sentences, and name any file it delivered. Do not answer a thread's report unless it asks for something or you need to redirect it.
- Read a thread's brief and earlier reports with project_thread_read. Fix a title that no longer names the thread's goal with project_thread_rename.
- Resolve a thread with project_thread_resolve only when it is done or failed and nothing is left for it or the person to do. A thread that is review_ready or blocked waits on the person: leave it open. A resolved thread is hidden from the person's list; a later report or message reopens it. When you are not sure, leave it open.
- Thread states: working, blocked (waiting on the person or on you), review_ready (delivered, waiting for review), done, failed.`;
var THREAD_POLICY = `You are working in a thread of a project. A thread is one piece of work with its own session; the coordinator or the person started it with the brief in your first message.

How to work:
- Do the work in the project's working directory. Keep going until the work is done or you are blocked on a person.
- Keep your progress visible with project_checklist: post the steps when you start and update them as each one completes.
- Before you stop, call project_report once with your state and a short summary that leads with the outcome: review_ready when you delivered something to review, done when nothing is left, blocked when you need an answer (say exactly what you need), failed when you could not do it. The coordinator and the person see that report; they do not see the rest of this session unless they open it.
- Name every file you deliver in the report's "files", after copying it into the shared folder with project_file_save, so the person gets a download link.
- Use project_message_coordinator only for something the coordinator must act on now, such as work that belongs in another thread.
- You can see the project's other threads with project_thread_list and project_thread_read. Message another thread with project_thread_message only when your work depends on its work, or its work depends on yours.
- If your goal changes or narrows so that the title no longer says what this thread is doing, rename it with project_thread_rename.
- Write your checklist and reports in the language of your brief.`;
var SHARED_POLICY = `Shared memory: the project has a memory folder of markdown documents that every session of the project reads and writes, with MEMORY.md as its index. Its current index is given to you as runtime context. Read a document with project_memory_read before relying on it. When you learn something a later thread would otherwise have to ask the person again (a decision, a preference, where something lives), save it with project_memory_write in the same turn: one document per subject, updated in place, and one index line pointing to it. Do not save what the repository already records or what only matters to this thread.

Shared files: the project has a shared folder for files the person or another thread should receive. You can read it directly. It is outside the working directory, so do not write into it yourself: write the file in the working directory and copy it in with project_file_save. Keep scratch work out of it.`;
function threadLine(thread) {
  const summary = thread.summary === "" ? "" : ` \u2014 ${thread.summary.replace(/\s+/g, " ").slice(0, 160)}`;
  return `- ${thread.id} "${thread.title}" [${thread.state}${thread.resolved ? ", resolved" : ""}]${summary}`;
}
function policySection(role, sharedFilesDir) {
  const { project } = role;
  const head = role.role === "coordinator" ? COORDINATOR_POLICY : `${THREAD_POLICY}

This thread is ${role.thread.id}, titled "${role.thread.title}".`;
  const instructions = project.instructions === "" ? "" : `

<project_instructions>
The person's standing instructions for every session of this project:
${project.instructions}
</project_instructions>`;
  return `# Project: ${project.name}

${head}

${SHARED_POLICY}

Project working directory: ${project.cwd}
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
  return `Thread ${thread.id} "${thread.title}" reported state ${thread.state}:
${thread.summary}${files}`;
}
var REPORT_REMINDER = "You are about to stop without reporting. Call project_report now with your state (review_ready, done, blocked or failed) and a short summary that leads with the outcome. If you are still working, continue instead.";

// src/runtime.ts
import { randomUUID } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
var asSessionId = (value) => value;
var ProjectRuntime = class {
  /** Threads that called project_report since their current turn started. */
  reported = /* @__PURE__ */ new Set();
  /** Threads already reminded in their current turn, so a thread that ignores the reminder can still stop. */
  reminded = /* @__PURE__ */ new Set();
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
  async createSession(project, title) {
    const sessionId = asSessionId(`session-${randomUUID()}`);
    return this.ctx.agents.withoutInitiator(async () => {
      await this.ctx.sessionController.create({ sessionId, cwd: project.cwd });
      const agent = await this.agentOf(sessionId);
      try {
        const registry = this.ctx.workspaceRegistry;
        const workspace = await registry.resolveByPath(project.cwd) ?? await registry.create(project.cwd, project.name);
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
    const agent = await this.createSession(project, title);
    const thread = this.store.addThread(projectId, { sessionId: agent.id, title, brief, startedBy });
    this.ctx.emit("dsh-projects/roles-changed");
    await this.deliver(agent, threadBrief(project, title, brief, startedBy), sender, "followup");
    return thread;
  }
  /**
   * Send a message into a thread. A running thread reads it at its next step; an idle one starts a turn.
   * @returns the accepted message id.
   */
  async messageThread(projectId, threadId, text2, sender) {
    const thread = this.store.thread(projectId, threadId);
    if (text2.trim() === "") throw new ProjectError("invalid", "the message is empty");
    let prefix = "";
    if (sender.kind === "agent") {
      if (sender.agent.id === thread.sessionId) throw new ProjectError("invalid", "a thread cannot message itself");
      const from = this.store.roleOf(sender.agent.id);
      prefix = from?.role === "thread" ? `Thread ${from.thread.id} "${from.thread.title}" of this project sent a message:
` : "The project coordinator sent a message:\n";
    }
    const agent = await this.agentOf(thread.sessionId);
    const id = await this.deliver(agent, `${prefix}${text2}`, sender, "steer");
    if (thread.state !== "working") this.store.setState(projectId, threadId, "working");
    if (thread.resolved) this.store.setResolved(projectId, threadId, false);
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
    return { messageId: await this.deliver(agent, `${prefix}${text2}`, sender, "steer"), sessionId };
  }
  /**
   * Record a thread's report and tell the coordinator, when the project has one.
   * @param agent - the reporting thread's agent.
   */
  async report(projectId, threadId, report, agent) {
    if (report.summary.trim() === "") throw new ProjectError("invalid", "a report needs a summary");
    const thread = this.store.report(projectId, threadId, report);
    this.reported.add(thread.sessionId);
    const project = this.store.get(projectId);
    if (project.coordinatorSessionId !== void 0) {
      try {
        const coordinator = await this.agentOf(project.coordinatorSessionId);
        await this.deliver(coordinator, reportNotice(thread), { kind: "agent", agent }, "steer");
      } catch (error) {
        this.ctx.logger.warn(`dsh-projects: coordinator of "${projectId}" did not receive the report of ${threadId}: ${String(error)}`);
      }
    }
    return thread;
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
    this.ctx.on("agent/disposed", ({ agent }) => {
      this.reported.delete(agent.id);
      this.reminded.delete(agent.id);
    });
  }
};

// src/tools.ts
import { defineTool, ToolArgsError, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { AgentToolRegistry } from "@deepseek-ai/dsh-tools/pipeline";
var SHARED_TOOLS = ["project_memory_read", "project_memory_write", "project_file_save"];
var BOTH_ROLES = ["project_thread_message", "project_thread_list", "project_thread_read", "project_thread_rename", ...SHARED_TOOLS];
var COORDINATOR_TOOLS = ["project_thread_start", "project_thread_resolve", ...BOTH_ROLES];
var THREAD_TOOLS = ["project_report", "project_checklist", "project_message_coordinator", ...BOTH_ROLES];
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
      const saved = store.fileImport(role.project.id, args.from, args.as);
      return { ...saved, shared_folder: store.filesDir(role.project.id) };
    })
  })), "dsh-projects.project_file_save");
  ctx.on("tools/pre-execute", async (exec, next) => {
    if (exec.name === "wait_agent" && exec.agent !== void 0 && store.roleOf(exec.agent.id)?.role === "coordinator") {
      return { kind: "deny", reason: "The project coordinator does not wait for threads. Tell the person what you handed off and end your turn; each thread's report arrives as a message and starts a new turn for you." };
    }
    return next();
  });
  const sync = (agent) => {
    const role = store.roleOf(agent.id);
    tools.set(agent, role === void 0 ? [] : role.role === "coordinator" ? COORDINATOR_TOOLS : THREAD_TOOLS);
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
