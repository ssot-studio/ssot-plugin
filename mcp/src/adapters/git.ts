// Git 소스는 등록 시점의 커밋에서 카탈로그와 본문을 함께 읽는다.
import { createHash } from 'node:crypto';
import { normalize, type RawCatalog } from '@repo/core';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import type { GitSourceConfig } from '../config.js';
import type { AdapterLoadResult, SourceAdapter } from './types.js';


interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}

function runGit(args: string[], cwd?: string): Promise<GitRun> {
  return new Promise<GitRun>((res) => {
    const child = spawn('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d.toString();
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d.toString();
    });
    child.on('close', (code) => res({ code: code ?? 1, stdout, stderr }));
    child.on('error', (err) => res({ code: 127, stdout, stderr: stderr + err.message }));
  });
}

async function git(args: string[], cwd: string | undefined, what: string): Promise<void> {
  const r = await runGit(args, cwd);
  if (r.code !== 0) {
    throw new Error(`git ${what} 실패 (code ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
}

/** 캐시된 클론이 가리키는 origin. 레포가 아니거나 origin 이 없으면 null. */
async function cachedOrigin(cacheRoot: string): Promise<string | null> {
  const r = await runGit(['remote', 'get-url', 'origin'], cacheRoot);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/**
 * 같은 레포를 가리키는 url 인지 비교한다. 표기 차이(후행 슬래시·`.git` 접미사·scheme/host 대소문자)만으로
 * 다른 레포로 오판하면 매번 통째로 재클론하게 된다.
 *
 * **경로는 소문자화하지 않는다** — 경로 대소문자를 구별하는 자체호스팅 서버에서 `org/Repo` 와
 * `org/repo` 는 서로 다른 레포일 수 있다. scheme 과 host 만 소문자로 맞춘다.
 *
 * scp 표기(`git@host:org/repo`)는 콜론이 host 와 경로를 가른다. 슬래시로 자르면 `org` 까지
 * host 로 삼켜 소문자화되므로, 콜론 앞뒤로 먼저 나눈다.
 */
function normalizeUrl(u: string): string {
  const trimmed = u.trim().replace(/\/+$/, '').replace(/\.git$/, '');

  // scheme 이 있는 형태: <scheme>://<host>/<path>
  const withScheme = trimmed.match(/^([A-Za-z+.-]+:\/\/)([^/]*)(.*)$/);
  if (withScheme) {
    const [, scheme, host, path] = withScheme;
    return `${scheme.toLowerCase()}${host.toLowerCase()}${path}`;
  }

  // scp 표기: <user@host>:<path>
  const scp = trimmed.match(/^([^/:]+):(.*)$/);
  if (scp) {
    const [, host, path] = scp;
    return `${host.toLowerCase()}:${path}`;
  }

  return trimmed;   // 로컬 경로 등 — 그대로 둔다.
}

function sameRepo(a: string, b: string): boolean {
  return normalizeUrl(a) === normalizeUrl(b);
}


// 작업 트리를 바꾸지 않는다. 같은 이름을 쓰는 다른 프로젝트의 캐시와 ref도 분리한다.
async function snapshot(config: GitSourceConfig) {
  const ref = config.ref || 'HEAD';
  const key = createHash('sha256').update(JSON.stringify([config.id, config.url, ref])).digest('hex');
  const root = join(config.cacheDir ? resolve(config.cacheDir) : tmpdir(), 'ssot-mcp', key);
  if (!existsSync(join(root, '.git'))) {
    await mkdir(root, { recursive: true });
    await git(['clone', '--depth', '1', '--no-checkout', '--', config.url, root], undefined, 'clone');
  }
  const origin = await cachedOrigin(root);
  if (!origin || !sameRepo(origin, config.url)) {
    throw new Error('SSOT 캐시의 원격 저장소가 설정과 다릅니다. 별도 cacheDir을 지정하세요.');
  }
  const target = 'refs/ssot/' + key;
  const cached = await runGit(['rev-parse', '--verify', target], root);
  if (config.pull !== false || cached.code !== 0) {
    if (ref.startsWith('-') || ref.includes(':') || ref.includes('*')) throw new Error('잘못된 SSOT ref');
    await git(['fetch', '--no-write-fetch-head', '--depth', '1', '--no-tags', 'origin', '+' + ref + ':' + target], root, 'fetch');
  }
  const head = await runGit(['rev-parse', '--verify', target + '^{commit}'], root);
  if (head.code !== 0) throw new Error('SSOT 커밋을 확인할 수 없습니다.');
  return { root, revision: head.stdout.trim() };
}

export const gitAdapter: SourceAdapter<GitSourceConfig> = {
  type: 'git',
  async load(config: GitSourceConfig): Promise<AdapterLoadResult> {
    const { root, revision } = await snapshot(config);
    const dir = config.ssotPath ?? 'docs/ssot';
    async function read(file: string) {
      for (const part of [dir, file]) {
        if (posix.isAbsolute(part) || part.split('/').includes('..')) throw new Error('잘못된 SSOT 문서 경로');
      }
      const path = posix.join(dir, file);
      const data = await runGit(['cat-file', 'blob', revision + ':' + path], root);
      if (data.code !== 0) throw new Error('SSOT 문서를 읽을 수 없습니다: ' + path);
      return data.stdout;
    }
    const graph = normalize(JSON.parse(await read('_catalog.json')) as RawCatalog);
    return { graph, revision, fetchMarkdown: node => read(node.file) };
  },
};
