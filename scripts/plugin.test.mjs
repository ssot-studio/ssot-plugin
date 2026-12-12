import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceRegistry, dispatch } from '../mcp/dist/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = name => join(root, 'skills/ssot/scripts', name + '.mjs');
const run = (cwd, cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe' });
function fixture(t) {
  const tmp = join(root, '.local/tmp');
  mkdirSync(tmp, { recursive: true });
  const cwd = mkdtempSync(join(tmp, 'fixture-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const docs = join(cwd, 'docs/ssot');
  mkdirSync(docs, { recursive: true });
  function write(body) {
    writeFileSync(join(docs, 'example.md'), '---\nid: concept.sample\nkind: concept\ntitle: Sample\n---\n\n' + body);
    run(cwd, process.execPath, script('build-graph'), docs);
  }
  write('첫 본문');
  return { cwd, docs, write };
}

test('both hosts ship the same MCP entry and skill', () => {
  const json = path => JSON.parse(readFileSync(join(root, path)));
  const codex = json('.codex-plugin/plugin.json');
  const claude = json('.claude-plugin/plugin.json');
  assert.equal(codex.mcpServers.ssot.cwd, '.');
  assert.deepEqual(codex.mcpServers.ssot.args, ['./mcp/dist/index.js']);
  assert.deepEqual(claude.mcpServers.ssot.args, ['${CLAUDE_PLUGIN_ROOT}/mcp/dist/index.js']);
  assert.match(readFileSync(join(root, codex.skills, 'ssot/SKILL.md'), 'utf8'), /name: ssot/);
  run(root, process.execPath, 'scripts/check-versions.mjs');
});

const input = { source: 'demo', id: 'concept.sample' };
test('query uses the project root, rejects writes and unsafe viewer paths', t => {
  const { cwd, docs } = fixture(t);
  const query = (name, args = {}) => JSON.parse(run(cwd, process.execPath, script('query'), name, JSON.stringify(args)));
  writeFileSync(join(cwd, 'ssot-sources.json'), JSON.stringify({ sources: [{ type: 'local-fs', id: 'demo', dir: 'docs/ssot' }] }));
  assert.equal(query('ssot_list_sources').sources[0].id, 'demo');
  assert.match(JSON.stringify(query('ssot_search', {query:'Sample'})), /concept.sample/);
  assert.match(query('ssot_get_node', input).body.markdown, /첫 본문/);
  assert.throws(() => query('ssot_flag'), /지원하지 않는/);
  assert.throws(() => run(cwd, process.execPath, script('view'), docs, '--name', '..'), /이름/);
});

test('Git catalog and lazy body stay on one commit across cache refresh', async t => {
  const { cwd, write } = fixture(t);
  const git = (...args) => run(cwd, 'git', ...args).trim();
  git('init', '-b', 'main');
  function commit() {
    git('add', 'docs');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  const first = commit();
  git('clone', '--no-local', cwd, 'cache');
  const load = async (ref, pull = true) => {
    const registry = await SourceRegistry.create([{ id: 'demo', type: 'git', url: cwd, ref, pull, cacheDir: join(cwd, 'cache') }]);
    assert.deepEqual(registry.loadErrors, []);
    return registry;
  };
  const old = await load('main');
  write('둘째 본문');
  const second = commit();
  const revision = async r => (await dispatch(r, 'ssot_list_sources', {})).sources[0].revision;
  assert.equal(await revision(await load('main', false)), first);
  const fresh = await load('main');
  assert.equal(await revision(fresh), second);
  assert.equal(await revision(await load(first)), first);
  assert.equal(await revision(await load()), second);
  const read = async r => (await dispatch(r, 'ssot_get_node', input)).body.markdown;
  assert.match(await read(old), /첫 본문/);
  assert.match(await read(fresh), /둘째 본문/);
  assert.equal(git('-C', 'cache', 'rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('-C', 'cache', 'rev-parse', 'HEAD'), first);
  assert.equal(git('-C', 'cache', 'for-each-ref', 'refs/ssot/'), '');
});

test('viewer reuses the sibling checkout and respects explicit overrides', t => {
  const { cwd, docs } = fixture(t);
  const viewer = join(cwd, 'ssot-plugin/skills/ssot/scripts/view.mjs');
  mkdirSync(join(viewer, '..'), { recursive: true });
  writeFileSync(viewer, readFileSync(script('view')));
  const sibling = join(cwd, 'ssot-web');
  const home = join(cwd, '.ssot-web');
  const override = join(cwd, 'override');
  function prepare(path) {
    mkdirSync(join(path, 'apps/web'), { recursive: true });
    writeFileSync(join(path, 'apps/web/package.json'), '{}');
  }
  prepare(home);
  prepare(override);
  function selected(env = '', ...args) {
    const output = execFileSync(process.execPath, [viewer, docs, '--no-install', ...args], {
      cwd: docs, encoding: 'utf8', stdio: 'pipe',
      env: { ...process.env, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, '.gitconfig'), GIT_ALLOW_PROTOCOL: 'file', SSOT_WEB_DIR: env },
    });
    return JSON.parse(output).web;
  }
  assert.equal(selected(), home);
  prepare(sibling);
  assert.throws(() => selected(), /원격 저장소/);
  run(sibling, 'git', 'init', '-b', 'main');
  run(sibling, 'git', 'remote', 'add', 'origin', 'git@github.com:ssot-studio/ssot-web.git');
  assert.equal(selected(), sibling);
  assert.equal(selected(override), override);
  assert.equal(selected(override, '--web', home), home);

  // 빈 경로의 최초 설치는 로컬 저장소로 대체해 네트워크 없이 확인한다.
  const empty = join(cwd, 'empty');
  mkdirSync(empty);
  run(sibling, 'git', 'add', 'apps');
  run(sibling, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture');
  run(cwd, 'git', 'config', '--file', join(cwd, '.gitconfig'),
    'url.' + sibling + '.insteadOf', 'https://github.com/ssot-studio/ssot-web.git');
  assert.equal(selected(empty), empty);
  assert.equal(run(empty, 'git', 'rev-parse', 'HEAD'), run(sibling, 'git', 'rev-parse', 'HEAD'));
});
