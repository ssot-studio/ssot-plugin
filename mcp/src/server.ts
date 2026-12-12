// server.ts — stdio MCP 서버. 등록된 SSOT 소스 레지스트리를 6개 도구로 노출한다.
//
// 저수준 Server + setRequestHandler 를 사용한다(McpServer/zod 헬퍼 대신) — 입력 스키마를 raw
// JSON Schema 로 선언해 zod 를 직접 의존하지 않기 위함. 도구 로직은 tools.ts(순수)에 위임.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { SourceRegistry } from './registry.js';
import {
  ToolError,
  getNode,
  gaps,
  impact,
  listSources,
  listTags,
  neighbors,
  search,
  flag,
} from './tools.js';

const SERVER_NAME = 'ssot';
import { version as SERVER_VERSION } from '../package.json';

// 호스트 LLM 에게 주입되는 서버 사용 지침. 제품·도메인 질문을 일반 지식으로 처리하지 않고
// 이 도구들로 SSOT 를 먼저 조회하도록 유도한다(자동 호출 트리거의 1차 신호).
const SERVER_INSTRUCTIONS =
  '이 서버는 등록된 제품의 SSOT(단일 진실원천) 조회용이다. 제품·도메인·시스템에 관한 질문 — ' +
  "개념이 무엇인지('X 가 뭐야'), 어디에 있는지('X 기능 어디'), 무엇이 필요한지('X 만들 때 Y 필수인가'), " +
  '무엇과 연결되는지, 무엇을 바꾸면 어디까지 영향이 가는지 — 에는 일반 지식이나 추측으로 답하지 말고, ' +
  '먼저 ssot_search 로 노드를 찾아 ssot_get_node / ssot_neighbors / ssot_impact 로 사실 근거를 확정한 뒤 답하라. ' +
  '질문 속 명사(에이전트·프로젝트·모델·권한·RAG 등)는 일반 IT 용어가 아니라 이 제품의 도메인 개념일 수 있으므로 그렇게 해석한다. ' +
  '검색 결과가 없으면 ssot_gaps 로 SSOT 에 실제로 없는지(미정/미검증인지) 확인한다. ' +
  'ssot_search/ssot_gaps 로 SSOT 에 해당 정보가 없음이 확인되면, 코드 레포를 grep·추적해 즉석으로 답을 만들지 말라 — ' +
  '코드 우회는 SSOT 를 채울 동기를 없애고(빈칸 영구화), 정리된 진실이라는 SSOT 존재 이유를 무너뜨리며, ' +
  '코드에는 as-is 만 있고 why·제약이 없어 답하는 LLM 마다 해석이 갈린다. ' +
  "이 경우 'SSOT 에 아직 없음(미정/미검증)' 이라고 답하고 ssot_flag 로 등록(채우기)을 제안하라. " +
  '사용자가 명시적으로 코드·구현 설명을 요청한 경우에만 코드를 본다. ' +
  '답변 독자는 개발자가 아니라 기획·의사결정권자다 — 노드 id·엣지 타입·테이블명 같은 내부 메커니즘 용어를 전면에 내세우지 말고, ' +
  '결론을 일상어로 먼저 제시한 뒤 근거는 간결히 덧붙여라. confidence 는 그대로 노출하지 말고 확인됨/추정/미정 으로 번역해 전달한다.';

const SOURCE_PROP = {
  type: 'string',
  description: '대상 SSOT 소스 id (ssot_list_sources 로 확인).',
} as const;

const TOOLS: Tool[] = [
  {
    name: 'ssot_list_sources',
    description:
      '[트리거] 어떤 SSOT 소스가 등록돼 있는지, 무엇을 조회할 수 있는지 확인이 필요할 때 호출. 검색·조회의 대상 source id 를 모를 때 가장 먼저 부른다. — 등록된 모든 SSOT 소스를 나열한다. 각 소스의 type / 노드 수 / 엣지 수 / 본문 지원 여부 / 로드 에러를 반환.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ssot_get_node',
    description:
      '[트리거] 특정 노드(개념/화면/엔드포인트/규칙/결정 등)의 정의·관계·구현 위치·불변식·신뢰도를 정확히 알아야 할 때 호출. ssot_search 로 노드 id 를 찾은 뒤 그 한 건의 사실 근거를 확정할 때 쓴다. 일반 지식으로 답하지 말고 이 도구가 반환한 정의·관계를 근거로 답하라. — 소스에서 단일 노드를 4축 facet(정체성·의미·관계·메타) + 본문 마크다운까지 반환한다. 본문은 lazy 로드 후 frontmatter 권위로 머지된다.',
    inputSchema: {
      type: 'object',
      properties: { source: SOURCE_PROP, id: { type: 'string', description: '노드 id (예: domain.chat).' } },
      required: ['source', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_search',
    description:
      "[트리거] 제품·도메인·시스템의 개념/화면/엔드포인트/규칙/제약을 묻는 질문이면 일반 지식으로 답하기 전에 가장 먼저 호출. 예: 'X 가 뭐야', 'X 관련 기능 어디 있어', 'X 만들 때 Y 가 필요해/필수야?', 'X 와 Y 관계'. 또한 특정 분류(도메인/상태/유형)의 노드를 모아 보려는 질문이면 tags 인자로 호출한다 — 예: 'auth 도메인 노드 다 보여줘'(tags=['domain:auth']), 'active 상태 뭐 있어'(tags=['status:active']), 'endpoint 유형 전부'(tags=['type:endpoint']). 어떤 태그가 있는지 모르면 먼저 ssot_list_tags 로 확인한다. 질문의 명사(에이전트·프로젝트·모델·권한·RAG 등)는 일반 IT 용어가 아니라 등록된 제품의 도메인 개념일 수 있으므로, 자체 추측 대신 키워드로 SSOT 노드를 먼저 찾는다. 결과가 있으면 ssot_get_node 로 근거를 확정하고, 없으면 ssot_gaps 로 SSOT 에 있는지 확인한다. — 제목·id·정의·목적·소유자 부분일치로 노드를 검색하고, tags 가 주어지면 그 태그를 가진 노드로 좁힌다(같은 namespace 내 OR, 다른 namespace 간 AND). query 와 tags 둘 다 주면 둘 다 만족하는 노드. source 생략 시 등록된 모든 소스를 전역 검색. 결과 노드마다 tags 를 함께 반환.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '공백 구분 검색어(부분일치, 대소문자 무시). tags 만으로 거를 때는 빈 문자열 허용.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            "태그 필터. \"namespace:value\" 형식(예: 'domain:auth','status:active','type:endpoint'). 같은 namespace 내 여러 개는 OR, 다른 namespace 간은 AND. 사용 가능한 태그는 ssot_list_tags 로 확인.",
        },
        source: { type: 'string', description: '특정 소스로 한정(생략 시 전역).' },
        limit: { type: 'number', description: '최대 결과 수(기본 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_list_tags',
    description:
      "[트리거] 특정 분류(도메인/상태/유형 등)의 노드를 모아 보려는데 어떤 태그가 있는지 모를 때 가장 먼저 호출. ssot_search 의 tags 필터에 넣을 태그 키를 확인하는 용도. 예: 'auth 도메인 노드 다 보여줘', 'planned 상태 뭐 있어' 같은 질문에서 정확한 태그명을 모르면 이 도구로 카탈로그를 본 뒤 ssot_search(tags=[...]) 로 좁힌다. — 등록된 노드의 tags 를 네임스페이스(domain/status/type 등)별로 집계해 각 태그의 노드 수와 함께 반환한다. source 생략 시 전역 집계.",
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '특정 소스로 한정(생략 시 전역 집계).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_impact',
    description:
      "[트리거] 'X 를 바꾸면/추가하면/지우면 어디까지 영향이 가나', '이 변경의 파급 범위는', '무엇이 같이 깨지나' 류의 질문이면 호출. 변경 영향도·blast radius 를 사실 그래프로 답한다(추측 금지). — 한 노드에서 impacts / relatesTo / governs 관계를 따라 파급되는 영향 범위를 트래버설한다. 무엇을 건드리면 어디까지 흔들리는지.",
    inputSchema: {
      type: 'object',
      properties: {
        source: SOURCE_PROP,
        id: { type: 'string', description: '시작 노드 id.' },
        depth: { type: 'number', description: '최대 파급 깊이(1~10, 기본 5).' },
      },
      required: ['source', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_neighbors',
    description:
      "[트리거] 'X 와 직접 연결된 게 뭐야', 'X 는 무엇에 의존하나/무엇이 X 에 의존하나', 'X 주변 개념' 류로 한 노드의 직접 이웃·의존 관계를 묻는 질문이면 호출. (전체 파급은 ssot_impact, 단건 정의는 ssot_get_node) — depth-N 인접 노드를 반환한다(out/in/both). 1-hop 이웃의 유도 서브그래프 구조 종류(graph/tree/table/stateMachine)도 함께 분류한다.",
    inputSchema: {
      type: 'object',
      properties: {
        source: SOURCE_PROP,
        id: { type: 'string', description: '중심 노드 id.' },
        depth: { type: 'number', description: '탐색 깊이(1~10, 기본 1).' },
        dir: {
          type: 'string',
          enum: ['out', 'in', 'both'],
          description: '방향(기본 both).',
        },
      },
      required: ['source', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_gaps',
    description:
      "[트리거] SSOT 의 빈칸·미검증·끊긴 부분을 묻거나, ssot_search 결과가 없어 'SSOT 에 정말 없는 건지(아직 미정/미검증인지)' 확인이 필요할 때 호출. 검색 미스를 '존재하지 않음' 으로 단정하기 전에 이 도구로 확인한다. — 소스의 완전성 갭을 보고한다: 끊긴 엣지(치명) · high-confidence 측면 누락(결함) · 진행중 노드(정보) · 고아 owner(정보) · 파싱 에러.",
    inputSchema: {
      type: 'object',
      properties: { source: SOURCE_PROP },
      required: ['source'],
      additionalProperties: false,
    },
  },
  {
    name: 'ssot_flag',
    description:
      '[트리거] 조회 중 SSOT 의 모순·누락·오류를 발견했거나, 질문에 SSOT 로 답하지 못했거나(competency-gap), 사용자가 자발적으로 근거·의견을 제시했을 때(rationale-fragment) 이슈 등록을 제안하려고 호출. — 조회 중 발견한 문제 + JIT 캡처(미답 질문/근거 조각)를 GitHub 이슈로 등록할 본문 + gh 커맨드로 구성한다. 문제(flag): dangling/contradiction/missing/other. 캡처(capture, schema-on-read): competency-gap(미답 질문)·rationale-fragment(근거 조각) — 조회/대화 중 생긴 변경거리를 그 시점에 이슈로만 적재(PR/브랜치/커밋 금지, owner 검증 전엔 inferred/unverified). MCP는 읽기전용이므로 이슈를 직접 생성하지 않고 본문·커맨드 텍스트만 반환한다 — 실제 생성은 사람/스킬이 수행.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '이슈 제목(짧은 요약).' },
        type: {
          type: 'string',
          enum: [
            'dangling',
            'contradiction',
            'missing',
            'other',
            'competency-gap',
            'rationale-fragment',
          ],
          description:
            '종류(기본 other). 문제: dangling/contradiction/missing/other. 캡처: competency-gap(미답 질문)·rationale-fragment(근거 조각).',
        },
        detail: { type: 'string', description: '상세 설명(마크다운).' },
        nodes: { type: 'array', items: { type: 'string' }, description: '관련/대상 노드 id 목록.' },
        question: { type: 'string', description: '캡처 시 원본 조회 질문(competency-gap/rationale-fragment).' },
        asker: { type: 'string', description: '캡처 시 질문자(추정 owner 후보).' },
        confidence: {
          type: 'string',
          description: '캡처 신뢰도(unverified|inferred). 생략 시 종류별 기본값.',
        },
        repo: { type: 'string', description: '대상 레포(owner/name). 생략 시 현재 레포.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
];

function asString(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new ToolError(`인자 "${name}" 은 비어있지 않은 문자열이어야 합니다.`);
  }
  return v;
}

function asOptString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function asOptNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asStringArrayArg(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export async function dispatch(
  registry: SourceRegistry,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'ssot_list_sources':
      return listSources(registry);
    case 'ssot_get_node':
      return getNode(registry, asString(args.source, 'source'), asString(args.id, 'id'));
    case 'ssot_search': {
      const tags = asStringArrayArg(args.tags);
      const query = asOptString(args.query) ?? '';
      if (query.trim() === '' && tags.length === 0) {
        throw new ToolError('ssot_search 는 query 또는 tags 중 하나 이상이 필요합니다.');
      }
      return search(registry, query, asOptString(args.source), asOptNumber(args.limit) ?? 50, tags);
    }
    case 'ssot_list_tags':
      return listTags(registry, asOptString(args.source));
    case 'ssot_impact':
      return impact(
        registry,
        asString(args.source, 'source'),
        asString(args.id, 'id'),
        asOptNumber(args.depth) ?? 5,
      );
    case 'ssot_neighbors': {
      const dir = asOptString(args.dir);
      return neighbors(
        registry,
        asString(args.source, 'source'),
        asString(args.id, 'id'),
        asOptNumber(args.depth) ?? 1,
        dir === 'out' || dir === 'in' || dir === 'both' ? dir : 'both',
      );
    }
    case 'ssot_gaps':
      return gaps(registry, asString(args.source, 'source'));
    case 'ssot_flag':
      return flag({
        title: asString(args.title, 'title'),
        type: asOptString(args.type),
        detail: asOptString(args.detail),
        nodes: Array.isArray(args.nodes) ? args.nodes.filter((n): n is string => typeof n === 'string') : [],
        question: asOptString(args.question),
        asker: asOptString(args.asker),
        confidence: asOptString(args.confidence),
        repo: asOptString(args.repo),
      });
    default:
      throw new ToolError(`알 수 없는 도구: ${name}`);
  }
}

/** 레지스트리를 stdio MCP 서버로 노출한다. 호출 측이 프로세스를 살아있게 유지한다. */
export async function startMcpServer(registry: SourceRegistry): Promise<Server> {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request: CallToolRequest) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    try {
      const result = await dispatch(registry, name, args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: message }],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
