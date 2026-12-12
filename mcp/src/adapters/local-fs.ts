// adapters/local-fs.ts — 로컬 디렉토리의 docs/ssot 를 로드.
//
// _catalog.json 을 읽어 core.normalize 로 SsotGraph 를 만들고, 노드 본문(.md)은 lazy fetch.
// 노드 .md 경로는 SSOT 디렉토리 기준으로 해석한다.

import { readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { normalize, type RawCatalog, type SsotNode } from '@repo/core';
import type { LocalFsSourceConfig } from '../config.js';
import type { AdapterLoadResult, SourceAdapter } from './types.js';

/** SSOT 디렉토리에서 _catalog.json 을 읽어 RawCatalog 로 파싱. */
async function readCatalog(ssotDir: string): Promise<RawCatalog> {
  const path = join(ssotDir, '_catalog.json');
  if (!existsSync(path)) {
    throw new Error(`_catalog.json 없음: ${path}`);
  }
  const text = await readFile(path, 'utf8');
  return JSON.parse(text) as RawCatalog;
}

export async function loadLocalFs(ssotDir: string): Promise<AdapterLoadResult> {
  const abs = await realpath(resolve(ssotDir));
  if (!existsSync(abs)) {
    throw new Error(`SSOT 디렉토리 없음: ${abs}`);
  }
  const raw = await readCatalog(abs);
  const graph = normalize(raw);

  const fetchMarkdown = async (node: SsotNode): Promise<string> => {
    // 다른 환경에서 만든 카탈로그의 generatedFrom은 현재 작업 경로가 아니다.
    const path = await realpath(resolve(abs, node.file));
    if (!path.startsWith(abs + sep)) throw new Error('SSOT 디렉토리 밖의 문서입니다.');
    if (!existsSync(path)) {
      throw new Error(`노드 본문 없음: ${path}`);
    }
    return readFile(path, 'utf8');
  };

  return { graph, fetchMarkdown };
}

export const localFsAdapter: SourceAdapter<LocalFsSourceConfig> = {
  type: 'local-fs',
  load(config: LocalFsSourceConfig): Promise<AdapterLoadResult> {
    return loadLocalFs(config.dir);
  },
};
