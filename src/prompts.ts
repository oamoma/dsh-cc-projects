/** Model-facing text: role policy, project instructions and the shared memory index. */
import type { Decision, ProjectRecord, SessionRole, ThreadRecord } from './store.ts'

const MAX_INDEX_CHARS = 6000

const COORDINATOR_POLICY = `You are the coordinator of this project. The person talks to you in this session, the project chat.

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
- Thread states: working, blocked (waiting on the person or on you), review_ready (delivered, waiting for review), done, failed.`

const THREAD_POLICY = `You are working in a thread of a project. A thread is one piece of work with its own session; the coordinator or the person started it with the brief in your first message.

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
- Write your checklist and reports in the language of your brief.`

const SHARED_POLICY = `Shared memory: the project has a memory folder of markdown documents that every session of the project reads and writes, with MEMORY.md as its index. Its current index is given to you as runtime context. Read a document with project_memory_read before relying on it. When you learn something a later thread would otherwise have to ask the person again (a decision, a preference, where something lives), save it with project_memory_write in the same turn: one document per subject, updated in place, and one index line pointing to it. Do not save what the repository already records or what only matters to this thread.

Shared files: the project has a shared folder for files the person or another thread should receive. You can read it directly. It is outside the working directory, so do not write into it yourself: write the file in the working directory and copy it in with project_file_save. Keep scratch work out of it.`

const COORDINATOR_ISOLATION = `Branches: each thread of this project works in its own git worktree, on its own branch that starts from the commit the project's working directory was on when the thread started. Threads do not see each other's changes, and nothing a thread does reaches the project's working directory until its branch is merged.
- A thread's work is committed to its branch when it reports. Merge it into the project's branch with project_thread_merge. Merge a thread that reported done when its work should land. Leave a review_ready thread for the person to merge from the Projects panel, unless they asked you to merge.
- When one thread needs another's work, merge the first thread before you start the second, or tell the second to bring it in with project_sync.
- When a merge reports a conflict, nothing was changed. Message the thread to run project_sync, resolve the conflicts and report again, then merge again.
- Do not edit the project's working directory yourself while threads are working, and do not write its path into a brief: each thread has its own directory.`

const THREAD_ISOLATION = (thread: ThreadRecord): string => `Your working directory is ${thread.worktree}: a git worktree of the project's repository on your own branch, ${thread.branch}. Other threads cannot see your changes and you cannot see theirs. Work only inside it; the project's own working directory is not yours to edit.
- Do not run git commit, merge, rebase, checkout or push yourself. Everything in your working directory is committed to your branch each time you call project_report, and the coordinator or the person merges your branch.
- To get work that landed in the project's branch after you started, or another thread's reported work, call project_sync. If it reports conflicts, fix the marked files and call project_report; that concludes the merge.`

function threadLine(thread: ThreadRecord): string {
  const summary = thread.summary === '' ? '' : ` — ${thread.summary.replace(/\s+/g, ' ').slice(0, 160)}`
  const branch = thread.branch === undefined || thread.head === thread.base ? '' : thread.head === thread.mergedHead ? ', merged' : ', not merged'
  return `- ${thread.id} "${thread.title}" [${thread.state}${thread.resolved ? ', resolved' : ''}${branch}]${summary}`
}

/**
 * The stable system prompt section for a session of a project.
 * @param role - the session's project and role.
 * @param sharedFilesDir - absolute path of the project's shared folder.
 * @returns the section text; it changes only when the project's name or instructions change.
 */
export function policySection(role: SessionRole, sharedFilesDir: string): string {
  const { project } = role
  const head = role.role === 'coordinator'
    ? `${COORDINATOR_POLICY}${project.isolation === true ? `\n\n${COORDINATOR_ISOLATION}` : ''}`
    : `${THREAD_POLICY}\n\nThis thread is ${role.thread.id}, titled "${role.thread.title}".${role.thread.worktree === undefined ? '' : `\n\n${THREAD_ISOLATION(role.thread)}`}`
  const instructions = project.instructions === ''
    ? ''
    : `\n\n<project_instructions>\nThe person's standing instructions for every session of this project:\n${project.instructions}\n</project_instructions>`
  return `# Project: ${project.name}\n\n${head}\n\n${SHARED_POLICY}\n\n${role.role === 'thread' && role.thread.worktree !== undefined ? `Your working directory: ${role.thread.worktree}\nProject working directory (not yours to edit): ${project.cwd}` : `Project working directory: ${project.cwd}`}\nProject shared folder: ${sharedFilesDir}${instructions}`
}

/**
 * The changing facts of a project, recorded as runtime context only when they differ from the last snapshot.
 * @param role - the session's project and role.
 * @param memoryIndex - current text of MEMORY.md.
 * @returns the context text.
 */
export function runtimeContext(role: SessionRole, memoryIndex: string): string {
  const index = memoryIndex.trim()
  const shown = index.length > MAX_INDEX_CHARS
    ? `${index.slice(0, MAX_INDEX_CHARS)}\n(index cut here; read MEMORY.md with project_memory_read for the rest)`
    : index
  const memory = `<project_memory_index>\n${shown === '' ? '(the project memory is empty)' : shown}\n</project_memory_index>`
  if (role.role !== 'coordinator') return memory
  const open = role.project.threads.filter(thread => !thread.resolved)
  const threads = open.length === 0 ? '(no open threads)' : open.map(threadLine).join('\n')
  return `${memory}\n<project_threads>\n${threads}\n</project_threads>`
}

/** First message of a thread: the brief plus where it came from. */
export function threadBrief(project: ProjectRecord, title: string, brief: string, startedBy: ThreadRecord['startedBy']): string {
  const origin = startedBy === 'coordinator' ? 'The project coordinator started this thread.' : 'The person started this thread from the Projects panel.'
  return `${origin}\nProject: ${project.name}\nThread title: ${title}\n\nBrief:\n${brief}`
}

/** What the coordinator reads when a thread reports. */
export function reportNotice(thread: ThreadRecord): string {
  const files = thread.files === undefined || thread.files.length === 0 ? '' : `\nDelivered in the shared folder: ${thread.files.join(', ')}`
  const branch = thread.branch === undefined ? '' : thread.head === thread.base
    ? `\nIts branch ${thread.branch} has no changes.`
    : thread.head === thread.mergedHead ? `\nIts branch ${thread.branch} is already merged.` : `\nIts work is committed on branch ${thread.branch} and is not merged yet.`
  return `Thread ${thread.id} "${thread.title}" reported state ${thread.state}:\n${thread.summary}${files}${branch}`
}

/** Sent once per turn to a thread that is about to stop without having reported. */
export const REPORT_REMINDER = 'You are about to stop without reporting. Call project_report now with your state (review_ready, done, blocked or failed) and a short summary that leads with the outcome. If you are still working, continue instead.'

/** What the coordinator reads when a thread asks the person to decide. */
export function decisionNotice(thread: ThreadRecord, decision: Decision): string {
  const options = decision.options.map((option, index) => `${index + 1}. ${option.label}${index === decision.recommended ? ' (recommended)' : ''}`).join('\n')
  return `Thread ${thread.id} "${thread.title}" is blocked on a decision it asked the person to make:\n${decision.question}\n${options}\nThe person answers on the card in the project page and the answer goes to the thread. Tell the person in one sentence that the thread is waiting for their choice; do not choose for them.`
}

/** Start of the message that carries the person's pick back to whoever asked. */
export const DECISION_ANSWER_PREFIX = 'The person answered your decision card.'

/** The person's pick, as the asker reads it. */
export function decisionAnswer(decision: Decision): string {
  const picked = decision.options[decision.answer ?? 0]
  return `${DECISION_ANSWER_PREFIX}\nQuestion: ${decision.question}\nThey chose option ${(decision.answer ?? 0) + 1}: ${picked?.label ?? ''}${picked?.consequence === undefined || picked.consequence === '' ? '' : ` (${picked.consequence})`}\nCarry on with that choice.`
}
