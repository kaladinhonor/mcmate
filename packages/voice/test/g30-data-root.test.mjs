// Görev 30 (DATA): the voice bridge's data folder. A checkout keeps models, the TTS Python environment and log, the
// cached short answers and the debug recordings in the voice package (unchanged); a packaged install (npm / npx) puts
// them below <install root>/data/voice and only reads program files (src/, tts/server.py) from the package.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PACKAGE_DIR, defaultRoot, installKind, isPackagedCode, rootDir, userDataRoot, voiceDataDir } from '../src/settings.js';
import { SES_KOK, SES_VERI, MCAI_KOK } from '../src/config.js';
import { MODEL_KOK } from '../src/stt.js';
import { KWS_MODEL_KOK } from '../src/kws.js';
import { voiceReadiness } from '../src/model-files.js';

const under = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

test('g30: this checkout is not packaged: voice data stays in the voice package (unchanged)', () => {
  assert.equal(isPackagedCode(), false);
  assert.equal(SES_VERI, SES_KOK);
  assert.equal(voiceDataDir({}), PACKAGE_DIR);
  assert.equal(MODEL_KOK, path.join(SES_KOK, 'modeller'));
  assert.equal(KWS_MODEL_KOK, path.join(SES_KOK, 'modeller'));
  if (!process.env.MCMATE_ROOT && !process.env.MCAI_KOK) assert.equal(MCAI_KOK, rootDir({}));
});

test('g30: root precedence MCMATE_ROOT > MCAI_KOK > default', () => {
  const a = path.resolve('/a');
  const b = path.resolve('/b');
  assert.equal(rootDir({ MCMATE_ROOT: a, MCAI_KOK: b }), a);
  assert.equal(rootDir({ MCAI_KOK: b }), b);
  assert.equal(rootDir({ MCMATE_ROOT: ' ' }), rootDir({}));
});

test('g30: packaged voice data folder is <root>/data/voice; every written voice path is below it, none in the package', () => {
  const root = path.resolve('/home/user/.local/share/mcmate');
  const pkg = path.resolve('/usr/lib/node_modules/mcmate/packages/voice');
  const dir = voiceDataDir({ root, codeDir: pkg, packaged: true });
  assert.equal(dir, path.join(root, 'data', 'voice'));
  const files = new Set([path.join(pkg, 'tts', 'server.py')]);
  const r = voiceReadiness({ voice: { provider: 'local' } }, root, { env: {}, platform: 'linux', voiceDir: pkg, dataDir: dir, exists: (p) => files.has(p) });
  for (const p of [r.stt.path, r.kws.path, r.tts.python]) {
    assert.ok(under(p, dir), `${p} below the data folder`);
    assert.ok(!under(p, pkg), `${p} not in the package`);
  }
  assert.equal(r.tts.script, path.join(pkg, 'tts', 'server.py'), 'the TTS script is a program file');
  assert.equal(r.tts.scriptOk, true);
  assert.match(r.tts.hint, /data[\\/]voice[\\/]tts[\\/]\.venv/);
});

test('g30: voiceReadiness without dataDir follows the package kind (checkout: the package itself)', () => {
  const r = voiceReadiness({ voice: { provider: 'local' } }, path.resolve('/any'), { env: {}, platform: 'linux', voiceDir: PACKAGE_DIR, exists: () => false });
  assert.ok(under(r.stt.path, PACKAGE_DIR));
  assert.ok(under(r.tts.python, PACKAGE_DIR));
});

test('g30: install kind and default root of fake layouts (npm global, npx, npm link)', () => {
  const real = (p) => p;
  const none = () => false;
  assert.equal(installKind({ codeRoot: 'C:\\Users\\Public\\AppData\\Roaming\\npm\\node_modules\\mcmate', exists: none, realpath: real }), 'npm');
  assert.equal(installKind({ codeRoot: '/home/user/.npm/_npx/77/node_modules/mcmate', exists: none, realpath: real }), 'npx');
  const clone = '/home/user/src/mcmate';
  const link = { exists: (p) => p.replace(/\\/g, '/') === `${clone}/.git`, realpath: () => clone };
  assert.equal(installKind({ codeRoot: '/usr/lib/node_modules/mcmate', ...link }), 'git');
  assert.equal(defaultRoot({ codeRoot: '/usr/lib/node_modules/mcmate', ...link, platform: 'linux', env: {}, home: '/home/user' }), '/usr/lib/node_modules/mcmate');
  assert.equal(defaultRoot({ codeRoot: '/opt/x/node_modules/mcmate', exists: none, realpath: real, platform: 'linux', env: {}, home: '/home/user' }), '/home/user/.local/share/mcmate');
  assert.equal(userDataRoot({ platform: 'win32', env: { APPDATA: 'relative\\x' }, home: 'C:\\Users\\Public' }), 'C:\\Users\\Public\\AppData\\Roaming\\mcmate');
});
