#!/usr/bin/env node
// ssot-web의 개발 서버에 읽기 전용 경로를 추가한다. public/ 디렉터리는 변경하지 않는다.
import { existsSync, mkdirSync, readdirSync, realpathSync, readFileSync } from 'node:fs'
import { spawnSync, fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { resolve, basename, dirname, join } from 'node:path'

const WEB_REPO = 'https://github.com/ssot-studio/ssot-web.git'

function die(msg) { console.error(`[ssot:view] ${msg}`); process.exit(1) }

function has(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' })
  return r.status === 0
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (r.status !== 0) die(`명령 실패: ${cmd} ${args.join(' ')}`)
}

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { start: {type:'boolean'}, serve: {type:'boolean'}, 'no-install': {type:'boolean'},
    name: {type:'string'}, port: {type:'string'}, web: {type:'string'} }
})
if (positionals.length > 1 || (args.start && args.serve)) die('실행 옵션을 확인하세요.')
const port = Number(args.port ?? 5180)
if (!Number.isInteger(port) || port < 1 || port > 65535) die('포트 범위는 1–65535입니다.')
let ssotDir = positionals[0] ?? ['docs/ssot', 'ssot'].find(d => existsSync(join(d, '_catalog.json')))
if (!ssotDir || !existsSync(join(ssotDir, '_catalog.json'))) die('build-graph.mjs로 _catalog.json을 먼저 생성하세요.')
ssotDir = realpathSync(ssotDir)
const name = args.name ?? (basename(dirname(ssotDir)).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'ssot')
if (!/^[a-z0-9-]+$/i.test(name)) die('이름은 영문, 숫자, 하이픈만 허용합니다.')

// 3) ssot-web 레포 위치확인 / clone
if (!has('git')) die('git 이 필요합니다.')
if (!has('pnpm')) die('pnpm 이 필요합니다 (ssot-web 은 pnpm workspace).')
const script = fileURLToPath(import.meta.url)
const sibling = resolve(dirname(script), '../../../../ssot-web')
const configured = args.web || process.env.SSOT_WEB_DIR
const web = resolve(configured || (existsSync(sibling) ? sibling : join(homedir(), '.ssot-web')))
if (!configured && web === sibling) {
  // 임의의 동명 디렉터리에서 의존성을 설치하거나 개발 서버를 실행하지 않는다.
  const origin = spawnSync('git', ['-C', web, 'config', '--local', '--get', 'remote.origin.url'], { encoding: 'utf8' })
  if (!existsSync(join(web, '.git')) || ![WEB_REPO, WEB_REPO.slice(0, -4), 'git@github.com:ssot-studio/ssot-web.git'].includes(origin.stdout?.trim())) {
    die('형제 ssot-web의 원격 저장소를 확인할 수 없습니다. 신뢰하는 경로를 --web으로 지정하세요.')
  }
}
if (!existsSync(join(web, 'apps', 'web', 'package.json'))) {
  if (existsSync(web) && readdirSync(web).length > 0) die('뷰어 구성이 불완전합니다. --web으로 ssot-web 경로를 지정하세요.')
  console.error(`[ssot:view] ssot-web 뷰어를 clone 합니다 → ${web}`)
  mkdirSync(dirname(web), { recursive: true })
  run('git', ['clone', '--depth', '1', WEB_REPO, web])
}

// 4) deps 설치(최초 1회)
if (!args['no-install'] && !existsSync(join(web, 'node_modules'))) {
  console.error('[ssot:view] pnpm install …')
  run('pnpm', ['install', '--frozen-lockfile'], { cwd: web })
}

const app = join(web, 'apps', 'web')
const argv = [ssotDir, '--web', web, '--name', name, '--port', String(port), '--serve', '--no-install']
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
const devCmd = ['node', script, ...argv].map(quote).join(' ')
const url = 'http://127.0.0.1:' + port + '/'
const info = { ok: true, url, name, port, web, ssotDir, devCmd }

if (args.serve) {
  process.chdir(app)
  process.env.VITE_SSOT_DATA = '/' + name
  const vite = createRequire(join(app, 'package.json')).resolve('vite/package.json')
  const { createServer } = await import(pathToFileURL(join(dirname(vite), 'dist/node/index.js')))
  const base = '/' + name + '/'
  const server = await createServer({
    root: app, server: { host: '127.0.0.1', strictPort: true, port, cors: false },
    plugins: [{
      name: 'local-ssot',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!req.url.startsWith(base)) return next()
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          try {
            const file = decodeURIComponent(req.url.slice(base.length).split('?')[0])
            const read = path => {
              const full = realpathSync(join(ssotDir, path))
              if (full !== join(ssotDir, path) || path.split(/[\\/]/).includes('..')) throw new Error()
              return readFileSync(full)
            }
            const catalog = read('_catalog.json')
            if (file === '_catalog.json') {
              res.setHeader('Content-Type', 'application/json')
              return res.end(catalog)
            }
            if (/\.md$/i.test(file) && JSON.parse(catalog).nodes.some(n => n.file === file)) {
              res.setHeader('Content-Type', 'text/plain; charset=utf-8')
              return res.end(read(file))
            }
          } catch { /* 잘못된 경로나 사라진 파일은 공개하지 않는다. */ }
          res.statusCode = 404
          res.end()
        })
      }
    }]
  })
  await server.listen()
  console.error('[ssot:view]', url)
  if (process.send) process.send('ready')
} else if (args.start) {
  const child = fork(script, argv, { detached: true, stdio: ['ignore','ignore','ignore','ipc'] })
  const timer = setTimeout(() => { child.kill(); die('뷰어 시작 시간 초과') }, 30000)
  child.once('exit', () => die('뷰어 시작 실패. --serve로 실행해 오류를 확인하세요.'))
  child.once('message', message => {
    if (message !== 'ready') return
    clearTimeout(timer)
    child.disconnect()
    child.unref()
    console.log(JSON.stringify({ ...info, started: true, pid: child.pid }))
  })
} else {
  console.error(devCmd)
  console.log(JSON.stringify({ ...info, started: false }))
}
