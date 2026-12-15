/**
 * The git operations behind thread isolation: one worktree and branch per thread, checkpoints, merges.
 * Pure Node. Every call runs in the Host process, outside any session sandbox, because a linked
 * worktree keeps its index and refs in the main repository, where a sandboxed thread may not write.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

export class GitError extends Error {
  /** What git printed, trimmed, for a model or a person to act on. */
  readonly output: string
  constructor(message: string, output: string) {
    super(message)
    this.name = 'GitError'
    this.output = output
  }
}

const TIMEOUT_MS = 60_000
/** Used only when the repository and the machine configure no identity. */
const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: 'dsh-projects', GIT_AUTHOR_EMAIL: 'dsh-projects@localhost',
  GIT_COMMITTER_NAME: 'dsh-projects', GIT_COMMITTER_EMAIL: 'dsh-projects@localhost',
}

function run(cwd: string, args: readonly string[], env?: Record<string, string>): string {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
      // Never open an editor or a credential prompt from the Host process.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', ...env },
    }).trim()
  } catch (error: unknown) {
    const failure = error as { stdout?: string; stderr?: string; message?: string }
    const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`.trim()
    throw new GitError(`git ${args[0]} failed`, output === '' ? failure.message ?? '' : output)
  }
}

function tryRun(cwd: string, args: readonly string[]): string | undefined {
  try { return run(cwd, args) } catch { return undefined }
}

function identity(cwd: string): Record<string, string> | undefined {
  return tryRun(cwd, ['config', 'user.email']) === undefined || tryRun(cwd, ['config', 'user.name']) === undefined
    ? FALLBACK_IDENTITY
    : undefined
}

/** Whether `cwd` is the top of a git working tree that has at least one commit to branch from. */
export function canIsolate(cwd: string): boolean {
  const top = tryRun(cwd, ['rev-parse', '--show-toplevel'])
  if (top === undefined) return false
  // A project in a subfolder of a repository would get worktrees of the whole repository; keep those shared.
  if (tryRun(cwd, ['rev-parse', '--show-prefix']) !== '') return false
  return tryRun(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) !== undefined
}

/** Make a new, empty folder a repository with one empty commit, so threads have something to branch from. */
export function initRepository(cwd: string): void {
  run(cwd, ['init', '--quiet', '--initial-branch=main'])
  run(cwd, ['commit', '--quiet', '--allow-empty', '-m', 'Start project'], identity(cwd))
}

/** Build and tool leftovers that a checkpoint must not commit, since a checkpoint adds everything it finds. */
const BYPRODUCTS = ['__pycache__/', '*.pyc', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', 'node_modules/', '.venv/', 'venv/', '.DS_Store', '*.swp']
const EXCLUDE_MARK = '# dsh-projects: not committed by thread checkpoints'

/** List the byproducts in the repository's local exclude file, which every worktree reads and no commit carries. */
function excludeByproducts(repository: string): void {
  const common = run(repository, ['rev-parse', '--git-common-dir'])
  const file = join(isAbsolute(common) ? common : join(repository, common), 'info', 'exclude')
  let existing = ''
  try { existing = readFileSync(file, 'utf8') } catch { /* no exclude file yet */ }
  if (existing.includes(EXCLUDE_MARK)) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${existing === '' || existing.endsWith('\n') ? '' : '\n'}${EXCLUDE_MARK}\n${BYPRODUCTS.join('\n')}\n`)
}

export function head(cwd: string): string {
  return run(cwd, ['rev-parse', 'HEAD'])
}

/**
 * Create a thread's worktree on a new branch that starts at the repository's current commit.
 * @returns the commit the branch starts from and the branch name actually used.
 */
export function addWorktree(repository: string, path: string, branch: string): { readonly base: string; readonly branch: string } {
  mkdirSync(dirname(path), { recursive: true })
  excludeByproducts(repository)
  tryRun(repository, ['worktree', 'prune'])
  // An earlier project of the same name may have left a branch behind; its work is kept, and this thread gets a new name.
  let name = branch
  for (let n = 2; tryRun(repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]) !== undefined; n += 1) name = `${branch}-${n}`
  run(repository, ['worktree', 'add', '--quiet', '-b', name, path, 'HEAD'])
  return { base: head(path), branch: name }
}

/**
 * Commit everything in a worktree, concluding a merge that was left open there.
 * @returns the worktree's commit afterwards and whether a commit was made.
 */
export function checkpoint(worktree: string, message: string): { readonly head: string; readonly committed: boolean } {
  run(worktree, ['add', '--all'])
  const dirty = tryRun(worktree, ['diff', '--cached', '--quiet']) === undefined
  const merging = tryRun(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']) !== undefined
  if (dirty || merging) run(worktree, ['commit', '--quiet', '--no-verify', '-m', message], identity(worktree))
  return { head: head(worktree), committed: dirty || merging }
}

/** Paths with unresolved conflict markers in a worktree. */
export function conflicts(worktree: string): string[] {
  const out = tryRun(worktree, ['diff', '--name-only', '--diff-filter=U']) ?? ''
  return out === '' ? [] : out.split('\n')
}

/** How many commits `ref` has that the checked-out branch of `cwd` lacks. */
export function ahead(cwd: string, ref: string): number {
  return Number(tryRun(cwd, ['rev-list', '--count', `HEAD..${ref}`]) ?? '0')
}

/** A one-line-per-file summary of what `ref` changes relative to where it left the checked-out branch. */
export function changeSummary(cwd: string, ref: string): string {
  return tryRun(cwd, ['diff', '--stat', `HEAD...${ref}`]) ?? ''
}

/**
 * Merge a thread's branch into the branch checked out in the project's working directory.
 * A merge that does not apply cleanly is undone, so the working directory is never left half merged.
 * @returns the merge result commit.
 */
export function mergeBranch(repository: string, branch: string, message: string): string {
  try {
    run(repository, ['merge', '--no-ff', '--no-edit', '-m', message, branch], identity(repository))
  } catch (error: unknown) {
    const files = conflicts(repository)
    tryRun(repository, ['merge', '--abort'])
    if (error instanceof GitError && files.length > 0) {
      throw new GitError('merge conflict', `Conflicting files: ${files.join(', ')}`)
    }
    throw error
  }
  return head(repository)
}

/**
 * Bring another line of work into a thread's worktree. Conflicts are left in the files for the thread to resolve;
 * the next checkpoint concludes the merge.
 * @returns the conflicting paths, empty when the merge applied cleanly.
 */
export function mergeInto(worktree: string, ref: string, message: string): string[] {
  try {
    run(worktree, ['merge', '--no-edit', '-m', message, ref], identity(worktree))
    return []
  } catch (error: unknown) {
    const files = conflicts(worktree)
    if (files.length > 0) return files
    tryRun(worktree, ['merge', '--abort'])
    throw error
  }
}

/** The branch checked out in a working directory, or a short commit id when detached. */
export function currentBranch(cwd: string): string {
  return tryRun(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) ?? run(cwd, ['rev-parse', '--short', 'HEAD'])
}

/** Remove a thread's worktree. Its branch, and so every checkpointed commit, stays in the repository. */
export function removeWorktree(repository: string, path: string): void {
  if (tryRun(repository, ['worktree', 'remove', '--force', path]) === undefined) {
    rmSync(path, { recursive: true, force: true })
    tryRun(repository, ['worktree', 'prune'])
  }
}
