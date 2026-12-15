import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as git from '../src/git.ts'

function fresh() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-'))
  const repo = mkdtempSync(join(root, 'repo-'))
  assert.equal(git.canIsolate(repo), false)
  git.initRepository(repo)
  assert.equal(git.canIsolate(repo), true)
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git.checkpoint(repo, 'add a')
  return { root, repo }
}

test('two threads work on their own branches and both merge', () => {
  const { root, repo } = fresh()
  const one = join(root, 'threads', 't1')
  const two = join(root, 'threads', 't2')
  const { base } = git.addWorktree(repo, one, 'dsh/p/t1')
  assert.equal(git.addWorktree(repo, two, 'dsh/p/t2').base, base)
  writeFileSync(join(one, 'one.txt'), '1\n')
  writeFileSync(join(two, 'two.txt'), '2\n')
  assert.equal(existsSync(join(two, 'one.txt')), false)
  assert.equal(existsSync(join(repo, 'one.txt')), false)
  const first = git.checkpoint(one, 'one')
  assert.equal(first.committed, true)
  assert.equal(git.checkpoint(one, 'again').committed, false)
  git.checkpoint(two, 'two')
  assert.equal(git.ahead(repo, 'dsh/p/t1'), 1)
  git.mergeBranch(repo, 'dsh/p/t1', 'Merge t1')
  git.mergeBranch(repo, 'dsh/p/t2', 'Merge t2')
  assert.equal(readFileSync(join(repo, 'one.txt'), 'utf8'), '1\n')
  assert.equal(readFileSync(join(repo, 'two.txt'), 'utf8'), '2\n')
  assert.equal(git.ahead(repo, 'dsh/p/t1'), 0)
})

test('a conflicting merge changes nothing, and the thread resolves it by syncing', () => {
  const { root, repo } = fresh()
  const one = join(root, 'threads', 't1')
  const two = join(root, 'threads', 't2')
  git.addWorktree(repo, one, 'dsh/p/t1')
  git.addWorktree(repo, two, 'dsh/p/t2')
  writeFileSync(join(one, 'a.txt'), 'from one\n')
  writeFileSync(join(two, 'a.txt'), 'from two\n')
  git.checkpoint(one, 'one')
  git.checkpoint(two, 'two')
  git.mergeBranch(repo, 'dsh/p/t1', 'Merge t1')
  const before = git.head(repo)
  assert.throws(() => git.mergeBranch(repo, 'dsh/p/t2', 'Merge t2'), (error: unknown) => error instanceof git.GitError && /a\.txt/.test(error.output))
  assert.equal(git.head(repo), before)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'from one\n')
  assert.deepEqual(git.conflicts(repo), [])
  // The thread brings the project's branch in, sees the conflict, fixes the file; the checkpoint concludes the merge.
  assert.deepEqual(git.mergeInto(two, git.head(repo), 'Bring in main'), ['a.txt'])
  assert.match(readFileSync(join(two, 'a.txt'), 'utf8'), /<<<<<<</)
  writeFileSync(join(two, 'a.txt'), 'from one and two\n')
  assert.equal(git.checkpoint(two, 'resolve').committed, true)
  git.mergeBranch(repo, 'dsh/p/t2', 'Merge t2')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'from one and two\n')
})

test('removing a worktree keeps its branch', () => {
  const { root, repo } = fresh()
  const one = join(root, 'threads', 't1')
  git.addWorktree(repo, one, 'dsh/p/t1')
  writeFileSync(join(one, 'kept.txt'), 'kept\n')
  git.checkpoint(one, 'keep')
  git.removeWorktree(repo, one)
  assert.equal(existsSync(one), false)
  assert.equal(git.ahead(repo, 'dsh/p/t1'), 1)
  // A later thread that would reuse the name gets its own branch instead of failing or taking over the old one.
  assert.equal(git.addWorktree(repo, one, 'dsh/p/t1').branch, 'dsh/p/t1-2')
})

test('a subfolder of a repository and a folder without git are not isolated', () => {
  const { repo } = fresh()
  const plain = mkdtempSync(join(tmpdir(), 'dsh-plain-'))
  assert.equal(git.canIsolate(plain), false)
  const sub = mkdtempSync(join(repo, 'sub-'))
  assert.equal(git.canIsolate(sub), false)
})

test('checkpoints leave caches and dependency folders out', () => {
  const { root, repo } = fresh()
  const one = join(root, 'threads', 't1')
  git.addWorktree(repo, one, 'dsh/p/t1')
  mkdirSync(join(one, '__pycache__'))
  mkdirSync(join(one, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(one, '__pycache__', 'a.pyc'), 'x')
  writeFileSync(join(one, 'node_modules', 'x', 'index.js'), 'x')
  writeFileSync(join(one, 'real.py'), 'x')
  git.checkpoint(one, 'work')
  git.mergeBranch(repo, 'dsh/p/t1', 'Merge t1')
  assert.equal(existsSync(join(repo, 'real.py')), true)
  assert.equal(existsSync(join(repo, '__pycache__')), false)
  assert.equal(existsSync(join(repo, 'node_modules')), false)
})
