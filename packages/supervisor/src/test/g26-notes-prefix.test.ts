// Release fix 26 (second round, adversarial check K6): notes.ts dropped one fixed path prefix, the developer's own
// vault path with the project name in it. The rule now follows from the configured notes root.
// Temp folders only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NotYoluHatasi, notesCreate, notesRead, resolveNotePath, stripRootPrefix } from '../notes.js'

function rootAt(...folders: string[]): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-notes-'))
  const root = path.join(base, ...folders)
  fs.mkdirSync(root, { recursive: true })
  return root
}

test('a path written from the vault or install root resolves inside the notes root (any project name, any layout)', () => {
  // a vault: <vault>/projects/<project>/<notes folder>
  const vault = rootAt('projects', 'my-world', 'bot')
  assert.equal(resolveNotePath(vault, 'projects/my-world/bot/people.md'), path.join(vault, 'people.md'))
  assert.equal(resolveNotePath(vault, 'Projects/My-World/Bot/sub/people.md'), path.join(vault, 'sub', 'people.md'), 'compared without case')
  assert.equal(resolveNotePath(vault, 'my-world/bot/people.md'), path.join(vault, 'people.md'), 'a shorter tail of the root works too')
  // the open-source default shape: <install>/data/notes
  const install = rootAt('data', 'notes')
  assert.equal(resolveNotePath(install, 'data/notes/people.md'), path.join(install, 'people.md'))
  // plain relative paths are untouched
  assert.equal(resolveNotePath(install, 'people.md'), path.join(install, 'people.md'))
  assert.equal(resolveNotePath(install, 'sub/people.md'), path.join(install, 'sub', 'people.md'))
})

test('the behaviour the fixed prefix gave is kept: projects/<project>/<last folder of the root>/ is dropped', () => {
  const root = rootAt('bot') // not under projects/ at all (how the older unit test builds its root)
  assert.equal(resolveNotePath(root, 'projects/some-project/bot/people.md'), path.join(root, 'people.md'))
  assert.equal(resolveNotePath(root, 'projects/another/bot/sub/x.md'), path.join(root, 'sub', 'x.md'))
  // not this root's folder: nothing is dropped
  assert.equal(resolveNotePath(root, 'projects/some-project/other/people.md'), path.join(root, 'projects', 'some-project', 'other', 'people.md'))
})

test('one matching folder is not a prefix; a folder inside the root keeps its name', () => {
  const root = rootAt('data', 'notes')
  assert.equal(resolveNotePath(root, 'notes/people.md'), path.join(root, 'notes', 'people.md'), 'a subfolder that happens to be called like the root')
  assert.equal(stripRootPrefix(root, 'data/notes.md'), 'data/notes.md', 'the file name is never part of the prefix')
  assert.equal(stripRootPrefix(root, 'data/notes/x.md'), 'x.md')
  assert.equal(stripRootPrefix(root, 'data/notes/x.md', { MCMATE_NOTES_ROOT_PREFIX: '0' }), 'data/notes/x.md', 'switch: the path as written')
})

test('dropping a prefix opens nothing: every path check still runs on what is left', () => {
  const root = rootAt('projects', 'my-world', 'bot')
  for (const bad of ['projects/my-world/bot/../x.md', 'projects/my-world/bot/.hidden.md', 'projects/my-world/bot/x.txt', 'projects/my-world/bot/', 'projects/my-world/bot/nul.md', 'my-world/bot/sub/../../x.md']) {
    assert.throws(() => resolveNotePath(root, bad), NotYoluHatasi, bad)
  }
  // through the tools: a note created with the long form is the same file as the short form
  const o = { root, maxBytes: 4096 }
  notesCreate(o, 'projects/my-world/bot/diary.md', 'first line')
  assert.match(notesRead(o, 'diary.md').content, /first line/)
  assert.equal(fs.existsSync(path.join(root, 'projects')), false, 'no nested copy of the prefix was created')
})

test('second review: a folder that really exists inside the notes root wins over the prefix rules (no silent write to another file)', () => {
  const root = rootAt('data', 'notes')
  // <root>/data/notes/ and <root>/projects/base/notes/ exist as real folders of the notes
  fs.mkdirSync(path.join(root, 'data', 'notes'), { recursive: true })
  fs.mkdirSync(path.join(root, 'projects', 'base', 'notes'), { recursive: true })
  assert.equal(resolveNotePath(root, 'data/notes/x.md'), path.join(root, 'data', 'notes', 'x.md'))
  assert.equal(resolveNotePath(root, 'projects/base/notes/todo.md'), path.join(root, 'projects', 'base', 'notes', 'todo.md'))
  // without such a folder the prefix is dropped as before
  const plain = rootAt('data', 'notes')
  assert.equal(resolveNotePath(plain, 'data/notes/x.md'), path.join(plain, 'x.md'))
  assert.equal(resolveNotePath(plain, 'projects/base/notes/todo.md'), path.join(plain, 'todo.md'))
  // a file (not a folder) with that name does not count
  fs.writeFileSync(path.join(plain, 'data'), 'x')
  assert.equal(stripRootPrefix(plain, 'data/notes/x.md'), 'x.md')
})
