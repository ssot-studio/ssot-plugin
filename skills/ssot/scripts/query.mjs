// 프로젝트 루트에서 MCP와 같은 조회 경로를 사용한다. 외부 쓰기 도구는 제공하지 않는다.
import { loadConfig, SourceRegistry, dispatch } from '../../../mcp/dist/index.js';

try {
  const [name = 'ssot_list_sources', input = '{}'] = process.argv.slice(2);
  const allowed = ['ssot_list_sources', 'ssot_search', 'ssot_get_node', 'ssot_list_tags',
    'ssot_impact', 'ssot_neighbors', 'ssot_gaps'];
  if (!allowed.includes(name)) throw new Error('지원하지 않는 조회입니다.');
  const args = JSON.parse(input);
  // 설치 폴더나 다른 프로젝트의 전역 설정을 섞지 않는다.
  delete process.env.SSOT_SOURCES;
  delete process.env.SSOT_SOURCES_FILE;
  delete process.env.CLAUDE_PROJECT_DIR;
  const config = loadConfig();
  const registry = await SourceRegistry.create(config.sources, config.origin);
  if (name !== 'ssot_list_sources' && (!registry.list().length || registry.loadErrors.length)) {
    throw new Error('프로젝트 소스를 확인하세요. ssot_list_sources에서 등록과 로드 실패를 확인할 수 있습니다.');
  }
  console.log(JSON.stringify(await dispatch(registry, name, args)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
