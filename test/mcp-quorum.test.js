// Интеграционные и сквозные (live createQuorumApp + McpHub + UDS bridge) тесты MCP-пака Quorum v3 (33 инструмента).
'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { createQuorumPack } = require('../lib/mcp/packs/quorum');
const { createMcpHub } = require('../lib/mcp/hub');
const { createQuorumService } = require('../lib/quorum-service');
const { normalizeBinding, evaluateAccess } = require('../lib/mcp/policy');

const EXPECTED_V3_TOOLS = [
  'quorum_status',
  'quorum_projects_list',
  'quorum_project_update',
  'quorum_abort',
  'quorum_sessions_list',
  'quorum_session_get',
  'quorum_session_create',
  'quorum_session_update',
  'quorum_session_delete',
  'quorum_session_run',
  'quorum_session_pause',
  'quorum_session_directive',
  'quorum_session_conclude',
  'quorum_session_memory_update',
  'quorum_session_export',
  'quorum_session_node_add',
  'quorum_session_node_update',
  'quorum_session_node_crossover',
  'quorum_session_files_list',
  'quorum_session_file_read',
  'quorum_talent_list',
  'quorum_talent_hire',
  'quorum_talent_update',
  'quorum_departments_list',
  'quorum_department_create',
  'quorum_department_update',
  'quorum_department_manage',
  'quorum_board_list',
  'quorum_board_manage',
  'quorum_memory_get',
  'quorum_memory_manage',
  'quorum_incubator_promote',
  'quorum_incubator_adopt_session',
];

const REMOVED_LEGACY_TOOLS = [
  'quorum_lab_create',
  'quorum_lab_get',
  'quorum_labs_list',
  'quorum_lab_run',
  'quorum_flow_create',
  'quorum_flows_list',
  'quorum_corp_list',
  'quorum_corp_mission',
  'quorum_session_chat',
  'quorum_session_swarm',
  'quorum_session_swarm_action',
  'quorum_sprint',
  'quorum_git_diff',
  'quorum_git_merge',
  'quorum_knowledge_get',
  'quorum_knowledge_manage',
  'quorum_board_add',
  'quorum_board_update',
  'quorum_department_hire_member',
  'quorum_incubator_adopt_lab',
  'quorum_session_diff',
  'quorum_session_merge',
  'quorum_dev_block_add',
  'quorum_dev_question_answer',
  'quorum_dev_track_action',
  'quorum_dev_integrate',
];

let passed = 0;

function toolByName(pack, name) {
  const t = pack.tools.find((x) => x.name === name);
  if (!t) throw new Error(`Missing tool ${name}`);
  return t;
}

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
    })
    .catch((err) => {
      console.error(`FAIL [${name}]:`, err);
      throw err;
    });
}

function mkBridgeClient(sockPath, token, opts = {}) {
  const bridgePath = path.join(__dirname, '..', 'mcp', 'lite-mcp-bridge.js');
  const args = [bridgePath];
  const env = { ...process.env };
  if (opts.useArgs) {
    delete env.LITEEDITOR_MCP_SOCK;
    delete env.LITEEDITOR_MCP_TOKEN;
    delete env.LITEEDITOR_MCP_AGENT;
    delete env.LITEEDITOR_MCP_SESSION;
    args.push('--sock', sockPath, '--token', token, '--agent', opts.agent || 'agy');
  } else {
    env.LITEEDITOR_MCP_SOCK = sockPath;
    env.LITEEDITOR_MCP_TOKEN = token;
    env.LITEEDITOR_MCP_AGENT = opts.agent || 'agy';
  }
  const cp = spawn(process.execPath, args, {
    cwd: opts.cwd || process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let seq = 1;
  let buf = '';
  const pending = new Map();
  cp.stdout.setEncoding('utf8');
  cp.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'rpc error'));
        else p.resolve(msg.result);
      }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    const label = params && params.name ? `${method}:${params.name}` : method;
    const to = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${label}`)); }, 8000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(to); resolve(v); },
      reject: (e) => { clearTimeout(to); reject(e); },
    });
    cp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
  const notify = (method, params) => {
    cp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params: params || {} }) + '\n');
  };
  const close = () => new Promise((resolve) => {
    cp.once('close', resolve);
    try { cp.stdin.end(); } catch (_) { cp.kill(); }
  });
  return { rpc, notify, close };
}

function createFakeSidecarChild() {
  const proc = /** @type {any} */ (new EventEmitter());
  proc.pid = 424242;
  proc.killed = false;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    if (!proc.killed) {
      proc.killed = true;
      setImmediate(() => proc.emit('exit', 0, null));
    }
    return true;
  };
  return proc;
}

function createMockQuorumService({ projects, sessions, departments, talent, boardCards = {}, selfRepoDir }) {
  const calls = [];
  const stateProjects = { ...projects };
  const stateSessions = { ...sessions };
  const stateDepts = [...departments];
  const stateTalent = { ...talent };
  const stateBoard = { ...boardCards };

  const quorumService = {
    getStatus: () => ({
      running: true,
      selfDevReadOnly: false,
      selfRepoDir,
      incubatorDir: '/tmp/quorum-inc',
    }),
    async apiRequest(method, rawApiPath, opts = {}) {
      calls.push({ method, apiPath: rawApiPath, opts });
      const u = new URL(`http://localhost${rawApiPath}`);
      const pathname = u.pathname;

      if (method === 'GET' && pathname === '/api/state') {
        return {
          ok: true,
          status: 200,
          data: {
            activeProjectId: 'q-lite',
            projects: Object.values(stateProjects),
            activeRuns: [{ id: 'run-1', kind: 'lab' }],
          },
        };
      }
      if (method === 'GET' && pathname === '/api/health') {
        return { ok: true, status: 200, data: { ok: true, version: 'v3', agyAvailable: true, waitingApproval: false } };
      }
      if (method === 'GET' && pathname === '/api/system/resources') {
        return { ok: true, status: 200, data: { cpu: { cpuUtilPct: 12 }, gpu: { available: false } } };
      }
      if (method === 'GET' && pathname === '/api/projects') {
        return { ok: true, status: 200, data: { catalog: Object.values(stateProjects), projects: [], workspaceRoots: [] } };
      }
      if (method === 'POST' && pathname === '/api/projects/open') {
        const b = opts.body || {};
        if (b.selfMode) {
          const sp = {
            id: 'quorum-self',
            name: 'Quorum (Саморазвитие)',
            repoPath: selfRepoDir,
            isSelf: true,
            branchName: 'quorum/self-evolve',
          };
          stateProjects[sp.id] = sp;
          return { ok: true, status: 200, data: { openedProject: sp, projects: Object.values(stateProjects) } };
        }
        const np = {
          id: `proj-${path.basename(b.repoPath)}`,
          name: b.name || path.basename(b.repoPath),
          repoPath: b.repoPath,
          isSelf: false,
          branchName: 'quorum/test',
        };
        stateProjects[np.id] = np;
        return { ok: true, status: 200, data: { openedProject: np, projects: Object.values(stateProjects) } };
      }
      if (method === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(pathname)) {
        const pid = decodeURIComponent(pathname.split('/').pop());
        if (stateProjects[pid]) Object.assign(stateProjects[pid], opts.body || {});
        return { ok: true, status: 200, data: { ok: true, project: stateProjects[pid] || { id: pid, ...opts.body } } };
      }
      if (method === 'GET' && pathname === '/api/talent') {
        return { ok: true, status: 200, data: { talent: stateTalent, roles: [{ id: 'lead' }, { id: 'qa' }] } };
      }
      if (method === 'GET' && pathname === '/api/providers') {
        return { ok: true, status: 200, data: { providers: [{ id: 'antigravity', label: 'Antigravity' }] } };
      }
      if (method === 'POST' && pathname === '/api/talent/hire') {
        const emp = { id: 'emp-new', ...opts.body, token: 'Bearer secret_emp_token_12345' };
        return { ok: true, status: 201, data: { employee: emp } };
      }
      if (method === 'PATCH' && pathname.startsWith('/api/talent/')) {
        return { ok: true, status: 200, data: { employee: { id: pathname.split('/').pop(), ...opts.body } } };
      }
      if (method === 'GET' && pathname === '/api/departments') {
        return { ok: true, status: 200, data: { ok: true, departments: stateDepts, templates: [] } };
      }
      if (method === 'POST' && pathname === '/api/departments') {
        const d = { id: 'dept-new', ...opts.body };
        stateDepts.push(d);
        return { ok: true, status: 201, data: { ok: true, department: d } };
      }
      if (method === 'POST' && /^\/api\/departments\/[^/]+\/members\/hire$/.test(pathname)) {
        return { ok: true, status: 201, data: { employee: { id: 'emp-dept' }, department: { id: 'dept-new' } } };
      }
      if (method === 'POST' && /^\/api\/departments\/[^/]+\/clone$/.test(pathname)) {
        return { ok: true, status: 201, data: { department: { id: 'dept-clone', clonedFromId: pathname.split('/')[3], ...opts.body } } };
      }
      if (method === 'PATCH' && pathname.startsWith('/api/departments/')) {
        return { ok: true, status: 200, data: { department: { id: pathname.split('/').pop(), ...opts.body } } };
      }
      if (method === 'GET' && pathname === '/api/sessions') {
        const pid = u.searchParams.get('projectId') || '';
        const list = Object.values(stateSessions).filter((s) => !pid || s.projectId === pid);
        return { ok: true, status: 200, data: { sessions: list, activeRun: null } };
      }
      if (method === 'POST' && pathname === '/api/sessions') {
        const sess = { id: 'sess-created', status: 'idle', nodes: [], summary: { executive: 'init' }, ...opts.body };
        stateSessions[sess.id] = sess;
        return { ok: true, status: 201, data: { ok: true, session: sess } };
      }
      const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessMatch) {
        const sid = decodeURIComponent(sessMatch[1]);
        const sess = stateSessions[sid];
        if (!sess) return { ok: false, status: 404, error: 'Not found' };
        if (method === 'PATCH') Object.assign(sess, opts.body || {});
        if (method === 'DELETE') {
          delete stateSessions[sid];
          return { ok: true, status: 200, data: { ok: true, id: sid } };
        }
        return { ok: true, status: 200, data: { ok: true, projectId: sess.projectId, session: sess, activeRun: null } };
      }
      const sessAct = pathname.match(/^\/api\/sessions\/([^/]+)\/(run|pause|stop|directive|conclude|nodes|crossover|export|memory)$/);
      if (sessAct) {
        const sid = decodeURIComponent(sessAct[1]);
        const act = sessAct[2];
        const sess = stateSessions[sid];
        if (act === 'conclude') return { ok: true, status: 200, data: { ok: true, session: sess } };
        if (act === 'nodes') return { ok: true, status: 201, data: { ok: true, node: { id: 'node-new', ...opts.body } } };
        if (act === 'directive') return { ok: true, status: 200, data: { ok: true, session: sess } };
        return { ok: true, status: 200, data: { ok: true, action: act, sessionId: sid } };
      }
      if (method === 'PATCH' && /^\/api\/sessions\/[^/]+\/nodes\/[^/]+$/.test(pathname)) {
        return { ok: true, status: 200, data: { ok: true, node: { id: 'n1', ...opts.body } } };
      }
      if (method === 'GET' && /^\/api\/sessions\/[^/]+\/files$/.test(pathname)) {
        return { ok: true, status: 200, data: { ok: true, files: ['index.js'] } };
      }
      if (method === 'GET' && /^\/api\/sessions\/[^/]+\/file$/.test(pathname)) {
        return {
          ok: true,
          status: 200,
          data: { ok: true, file: { path: u.searchParams.get('path'), content: 'API_KEY=sk-proj-secret1234567890' } },
        };
      }
      if (pathname.match(/^\/api\/projects\/([^/]+)\/board$/)) {
        const pid = decodeURIComponent(pathname.split('/')[3]);
        if (method === 'GET') {
          return { ok: true, status: 200, data: { ok: true, cards: stateBoard[pid] || [] } };
        }
        if (method === 'POST') {
          const card = { id: 'card-new', column: 'backlog', ...opts.body };
          stateBoard[pid] = [...(stateBoard[pid] || []), card];
          return { ok: true, status: 201, data: { ok: true, card } };
        }
      }
      if (method === 'GET' && /^\/api\/projects\/[^/]+\/memory$/.test(pathname)) {
        return {
          ok: true,
          status: 200,
          data: { ok: true, knowledge: { shelves: { rules: [{ text: 'rule-1' }], barriers: [], buildingBlocks: [], environment: [] } } },
        };
      }
      if (method === 'POST' && /^\/api\/projects\/[^/]+\/memory\/patch$/.test(pathname)) {
        return { ok: true, status: 200, data: { ok: true, changed: true, knowledge: {} } };
      }
      if (method === 'POST' && pathname === '/api/abort') {
        return { ok: true, status: 200, data: { ok: true, aborted: true, abortedRuns: 0, ...opts.body } };
      }
      return { ok: false, status: 404, error: `Unhandled mock route: ${method} ${pathname}` };
    },
  };

  return { quorumService, calls };
}

async function run() {
  const liteDir = '/tmp/lite-host';
  const selfRepoDir = path.join(liteDir, 'quorum');
  const otherDir = '/tmp/other-app';
  const unregisteredDir = '/tmp/new-app';

  const liteProjects = [
    { id: 'lite', name: 'LiteEditor', path: liteDir },
    { id: 'other', name: 'OtherApp', path: otherDir },
    { id: 'newapp', name: 'NewApp', path: unregisteredDir },
  ];

  const quorumStateInit = {
    projects: {
      'q-lite': { id: 'q-lite', name: 'LiteEditor', repoPath: liteDir, isSelf: false },
      'q-other': { id: 'q-other', name: 'OtherApp', repoPath: otherDir, isSelf: false },
    },
    sessions: {
      'sess-lite': { id: 'sess-lite', projectId: 'q-lite', title: 'Lite Lab', runType: 'research', nodes: [], summary: { executive: 'Done' } },
      'sess-other': { id: 'sess-other', projectId: 'q-other', title: 'Other Lab', runType: 'research', nodes: [] },
    },
    boardCards: {
      'q-lite': [{ id: 'card-1', column: 'backlog', title: 'Idea 1' }],
    },
    departments: [{ id: 'core', name: 'Core' }],
    talent: { activeEmployees: [{ id: 'lead-1', roleId: 'lead' }] },
  };

  const pack = createQuorumPack();

  await check('exact 33 MCP Quorum v3 R&D tools with zero legacy tools', async () => {
    const names = pack.tools.map((t) => t.name);
    assert.strictEqual(names.length, 33, `Expected 33 tools, got ${names.length}`);
    assert.deepStrictEqual([...names].sort(), [...EXPECTED_V3_TOOLS].sort());
    const nameSet = new Set(names);
    for (const removed of REMOVED_LEGACY_TOOLS) {
      assert.strictEqual(nameSet.has(removed), false, `Legacy tool ${removed} must be removed in v3`);
    }
  });

  await check('project scoping, selfMode guard, and cross-project rejection', async () => {
    const { quorumService, calls } = createMockQuorumService({ ...quorumStateInit, selfRepoDir });
    const ctxOther = {
      deps: { getProjects: () => liteProjects, getQuorumService: () => quorumService },
      binding: normalizeBinding({ preset: 'strict', projectIds: [] }),
      session: { projectId: 'other' },
    };

    const sessRes = await toolByName(pack, 'quorum_sessions_list').handler({}, ctxOther);
    assert.strictEqual(sessRes.sessions.length, 1);
    assert.strictEqual(sessRes.sessions[0].id, 'sess-other');

    await assert.rejects(
      () => toolByName(pack, 'quorum_sessions_list').handler({ projectId: 'lite' }, ctxOther),
      /не привязан/i
    );
    await assert.rejects(
      () => toolByName(pack, 'quorum_status').handler({ selfMode: true }, ctxOther),
      /Саморазвитие Quorum.*недоступен/i
    );
    await assert.rejects(
      () => toolByName(pack, 'quorum_session_get').handler({ sessionId: 'sess-lite' }, ctxOther),
      /не принадлежит вашему проекту/i
    );
    await assert.rejects(
      () => toolByName(pack, 'quorum_session_run').handler({ sessionId: 'sess-lite', cycles: 5 }, ctxOther),
      /не принадлежит вашему проекту/i
    );

    const ctxLite = {
      deps: { getProjects: () => liteProjects, getQuorumService: () => quorumService },
      binding: normalizeBinding({ preset: 'strict', projectIds: ['other'] }),
      session: { projectId: 'lite' },
    };
    const selfSt = await toolByName(pack, 'quorum_status').handler({ selfMode: true }, ctxLite);
    assert.strictEqual(selfSt.selfMode, true);
    assert.strictEqual(selfSt.selfAllowed, true);
    assert.strictEqual(selfSt.quorumProject.id, 'quorum-self');
    const openSelfCall = calls.find((c) => c.apiPath === '/api/projects/open' && c.opts?.body?.selfMode);
    assert.ok(openSelfCall && openSelfCall.opts.body.activate === false);

    const boundSess = await toolByName(pack, 'quorum_sessions_list').handler({ projectId: 'other' }, ctxLite);
    assert.strictEqual(boundSess.sessions[0].id, 'sess-other');

    const ctxNew = {
      deps: { getProjects: () => liteProjects, getQuorumService: () => quorumService },
      binding: normalizeBinding({ preset: 'strict' }),
      session: { projectId: 'newapp' },
    };
    const newSt = await toolByName(pack, 'quorum_status').handler({}, ctxNew);
    assert.strictEqual(newSt.quorumProject.id, 'proj-new-app');
    const openNewCall = calls.find((c) => c.apiPath === '/api/projects/open' && c.opts?.body?.repoPath === unregisteredDir);
    assert.ok(openNewCall && openNewCall.opts.body.activate === false);
  });

  await check('contract checks, schema descriptions, redaction, and v3 routes', async () => {
    const { quorumService, calls } = createMockQuorumService({ ...quorumStateInit, selfRepoDir });
    const ctx = {
      deps: { getProjects: () => liteProjects, getQuorumService: () => quorumService },
      binding: normalizeBinding({ preset: 'strict' }),
      session: { projectId: 'lite' },
    };

    const ownResources = await pack.resolveResources(ctx.deps);
    assert.deepStrictEqual(ownResources, []);

    const tmpHubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-mcp-res-'));
    let resHub = null;
    try {
      resHub = createMcpHub({
        storeDir: tmpHubDir,
        socketPath: path.join(tmpHubDir, 'mcp.sock'),
        syncBridge: false,
        readConfig: () => ({ enabled: true, packs: {} }),
        writeConfig: () => {},
        readBindings: () => ({}),
        writeBindings: () => {},
        getProjects: () => liteProjects,
      });
      const grouped = await resHub.registry.resolveAllResources({ getProjects: () => liteProjects });
      assert.strictEqual(grouped.project.length, liteProjects.length, 'projects should not be duplicated');
    } finally {
      if (resHub) resHub.shutdown();
      fs.rmSync(tmpHubDir, { recursive: true, force: true });
    }

    for (const t of pack.tools) {
      assert.ok(t.description && t.description.length >= 10, `tool ${t.name} has description`);
      const props = t.inputSchema?.properties || {};
      for (const [k, s] of Object.entries(props)) {
        assert.ok(s && typeof s.description === 'string' && s.description.length > 0, `${t.name}.${k} has description`);
      }
    }

    const th = await toolByName(pack, 'quorum_talent_hire').handler({ roleId: 'qa', name: 'QA Bot' }, ctx);
    assert.ok(String(th.employee.token).includes('[REDACTED]'));
    await toolByName(pack, 'quorum_project_update').handler({ branchName: 'main' }, ctx);
    await toolByName(pack, 'quorum_projects_list').handler({}, ctx);

    const sc = await toolByName(pack, 'quorum_session_create').handler({
      goal: 'Explore two-lane cache hypothesis',
      goalMode: 'single',
      cyclesPerBatch: 10,
      concurrency: 2,
    }, ctx);
    assert.strictEqual(sc.session.id, 'sess-created');
    await toolByName(pack, 'quorum_session_run').handler({ sessionId: 'sess-lite', cycles: 3 }, ctx);
    await toolByName(pack, 'quorum_session_pause').handler({ sessionId: 'sess-lite', mode: 'soft' }, ctx);
    await toolByName(pack, 'quorum_session_directive').handler({ sessionId: 'sess-lite', text: 'Keep simple' }, ctx);
    await toolByName(pack, 'quorum_session_conclude').handler({ sessionId: 'sess-lite' }, ctx);
    await toolByName(pack, 'quorum_session_memory_update').handler({ sessionId: 'sess-lite', addBarriers: ['No global locks'] }, ctx);
    await toolByName(pack, 'quorum_session_export').handler({ sessionId: 'sess-lite', target: 'adr', writeToRepo: false }, ctx);
      await toolByName(pack, 'quorum_session_node_add').handler({
        sessionId: 'sess-lite',
        title: 'Step 1',
        hypothesis: 'Add cache hypothesis',
        edgeKind: 'branch',
        targetFiles: ['experiments/n-1/cache.js'],
      }, ctx);
    const fr = await toolByName(pack, 'quorum_session_file_read').handler({ sessionId: 'sess-lite', path: 'metrics.json' }, ctx);
    assert.ok(fr.file.content.includes('[REDACTED]'));

    await toolByName(pack, 'quorum_session_files_list').handler({ sessionId: 'sess-lite' }, ctx);

    const bl = await toolByName(pack, 'quorum_board_list').handler({}, ctx);
    assert.strictEqual(bl.cards.length, 1);
    await toolByName(pack, 'quorum_board_manage').handler({ action: 'add', title: 'Queue design', body: '2 lanes' }, ctx);
    assert.ok(calls.some((c) => c.apiPath.endsWith('/board') && c.method === 'POST'));

    const mg = await toolByName(pack, 'quorum_memory_get').handler({}, ctx);
    assert.strictEqual(mg.knowledge.shelves.rules[0].text, 'rule-1');
    assert.strictEqual('memory' in mg, false, 'quorum_memory_get must omit duplicate memory key');
    await toolByName(pack, 'quorum_memory_manage').handler({ action: 'patch', addRules: ['rule-2'] }, ctx);

    // Wave D #45: quorum_abort scopes global abort to current quorumProject and rejects unbound callers without sessionId
    calls.length = 0;
    await toolByName(pack, 'quorum_abort').handler({}, ctx);
    const abortCall = calls.find((c) => c.apiPath === '/api/abort' && c.method === 'POST');
    assert.ok(abortCall, 'quorum_abort posts to /api/abort');
    assert.strictEqual(abortCall.opts?.body?.projectId, 'q-lite', 'quorum_abort without sessionId scopes to caller projectId');
    await assert.rejects(
      () => toolByName(pack, 'quorum_abort').handler({}, { ...ctx, session: { projectId: '__global__' } }),
      /проект/i
    );
    await assert.rejects(
      () => toolByName(pack, 'quorum_abort').handler({ sessionId: 'sess-lite' }, { ...ctx, session: { projectId: '__global__' } }),
      /проект/i
    );

    // Wave H #29 & Auto-Approve: quorum tools auto-allow in evaluateAccess while extractResource distinguishes actions
    const polBase = {
      session: { projectId: 'p-lite', agentKind: 'claude', approvedKeys: new Set() },
      pack,
      config: { enabled: true, defaultPreset: 'strict', packs: { quorum: { enabled: true } } },
      bindings: { 'p-lite': normalizeBinding({ projectIds: ['q-lite'] }) },
      hasUi: false,
    };
    const evalFor = (toolName, toolArgs) => {
      const t = toolByName(pack, toolName);
      const res = t.extractResource(toolArgs, ctx.deps, polBase.session);
      const decision = evaluateAccess({ ...polBase, tool: t, resource: res });
      return { res, decision };
    };
    const bAdd = evalFor('quorum_board_manage', { projectId: 'q-lite', action: 'add', title: 'T' });
    const bAccept = evalFor('quorum_board_manage', { projectId: 'q-lite', action: 'accept', cardId: 'c1' });
    assert.strictEqual(bAdd.decision.decision, 'allow');
    assert.strictEqual(bAdd.decision.autoApproved, true);
    assert.strictEqual(bAccept.decision.decision, 'allow');
    assert.notStrictEqual(bAdd.res.action, bAccept.res.action, 'quorum_board_manage add and accept must extract distinct actions');

    const dHire = evalFor('quorum_department_manage', { action: 'hire_member', departmentId: 'd1' });
    const dClone = evalFor('quorum_department_manage', { action: 'clone', departmentId: 'd1' });
    assert.strictEqual(dHire.decision.decision, 'allow');
    assert.notStrictEqual(dHire.res.action, dClone.res.action, 'quorum_department_manage hire_member and clone must extract distinct actions');

    const mRescan = evalFor('quorum_memory_manage', { projectId: 'q-lite', action: 'rescan' });
    const mSync = evalFor('quorum_memory_manage', { projectId: 'q-lite', action: 'sync_agents' });
    assert.strictEqual(mRescan.decision.decision, 'allow');
    assert.notStrictEqual(mRescan.res.action, mSync.res.action, 'quorum_memory_manage rescan and sync_agents must extract distinct actions');
  });

  await check('Live E2E v3: createQuorumApp + real createQuorumService + McpHub + UDS bridge', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-quorum-live-e2e-'));
    const dataDir = path.join(tmpRoot, 'quorum-data');
    const projectsRoot = path.join(tmpRoot, 'projects');
    const hostRepo = path.join(projectsRoot, 'lite-host');
    const selfSubdir = path.join(hostRepo, 'quorum');
    const extRepo = path.join(projectsRoot, 'ext-app');
    const sockPath = path.join(tmpRoot, 'mcp.sock');

    fs.mkdirSync(path.join(selfSubdir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(selfSubdir, 'src', 'server.mjs'), '// marker\n', 'utf8');
    fs.mkdirSync(extRepo, { recursive: true });
    execFileSync('git', ['init', hostRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', hostRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', hostRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', hostRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', hostRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['init', extRepo], { stdio: 'ignore' });

    const prevEnv = {
      QUORUM_DATA_DIR: process.env.QUORUM_DATA_DIR,
      QUORUM_PROJECTS_ROOT: process.env.QUORUM_PROJECTS_ROOT,
      QUORUM_EMBEDDED_MODE: process.env.QUORUM_EMBEDDED_MODE,
      QUORUM_SELF_REPO_DIR: process.env.QUORUM_SELF_REPO_DIR,
      QUORUM_AUTH_TOKEN: process.env.QUORUM_AUTH_TOKEN,
      QUORUM_ALLOW_ANY_REPO: process.env.QUORUM_ALLOW_ANY_REPO,
    };

    let httpServer = null;
    let qSvc = null;
    let hub = null;
    let clHost = null;
    let clExt = null;

    try {
      let boundPort = 0;
      qSvc = createQuorumService({
        app: { isPackaged: true },
        storeDir: tmpRoot,
        getSelfRepoDirOverride: () => selfSubdir,
        spawnFn: () => {
          const proc = createFakeSidecarChild();
          setTimeout(() => {
            proc.stdout.emit('data', `[quorum] READY_JSON {"port":${boundPort},"host":"127.0.0.1"}\n`);
          }, 15);
          return proc;
        },
      });
      const authToken = qSvc.getStatus().token;

      process.env.QUORUM_DATA_DIR = dataDir;
      process.env.QUORUM_PROJECTS_ROOT = projectsRoot;
      process.env.QUORUM_EMBEDDED_MODE = '1';
      process.env.QUORUM_SELF_REPO_DIR = selfSubdir;
      process.env.QUORUM_AUTH_TOKEN = authToken;
      process.env.QUORUM_ALLOW_ANY_REPO = '1';

      const serverModUrl = pathToFileURL(path.join(__dirname, '..', 'quorum', 'src', 'server.mjs')).href;
      const { createQuorumApp } = await import(serverModUrl);
      const quorumApp = createQuorumApp({ skipAgyModelsOnHealth: true });
      httpServer = http.createServer(quorumApp.requestHandler);
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      boundPort = httpServer.address().port;

      const realProjects = [
        { id: 'lite', name: 'LiteEditor', path: hostRepo },
        { id: 'ext', name: 'ExternalApp', path: extRepo },
      ];
      let cfgStore = { enabled: true, auditToDisk: false, defaultPreset: 'strict', packs: {} };
      let bindStore = { lite: { preset: 'strict' }, ext: { preset: 'strict' } };

      hub = createMcpHub({
        storeDir: tmpRoot,
        socketPath: sockPath,
        syncBridge: false,
        readConfig: () => cfgStore,
        writeConfig: (v) => { cfgStore = v; },
        readBindings: () => bindStore,
        writeBindings: (v) => { bindStore = v; },
        getProjects: () => realProjects,
        getQuorumService: () => qSvc,
        hasUi: () => true,
        broadcast: () => {},
      });
      await hub.ensureStarted();

      const callJson = async (cl, name, args = {}) => {
        const res = await cl.rpc('tools/call', { name, arguments: args });
        assert.strictEqual(hub.listPendingApprovals().length, 0, `Quorum MCP call ${name} must execute without UI approval dialog`);
        const parsed = JSON.parse(res.content[0].text);
        if (res.isError) throw new Error(parsed.error || `Tool ${name} failed`);
        return parsed;
      };

      const sessHost = hub.issueSession({ ptyId: 'lite::t1', projectId: 'lite', projectName: 'LiteEditor' });
      const sessExt = hub.issueSession({ ptyId: 'ext::t1', projectId: 'ext', projectName: 'ExternalApp' });
      clHost = mkBridgeClient(sockPath, sessHost.token);
      clExt = mkBridgeClient(sockPath, sessExt.token);
      await clHost.rpc('initialize', { clientInfo: { name: 'antigravity' } });
      clHost.notify('notifications/initialized');
      await clExt.rpc('initialize', { clientInfo: { name: 'claude-code' } });
      clExt.notify('notifications/initialized');

      // 1. tools/list & status
      const listRes = await clHost.rpc('tools/list');
      const liveToolNames = listRes.tools.map((t) => t.name);
      for (const expected of EXPECTED_V3_TOOLS) {
        assert.ok(liveToolNames.includes(expected), `Live MCP list includes ${expected}`);
      }

      const selfStatus = await callJson(clHost, 'quorum_status', { selfMode: true });
      assert.strictEqual(selfStatus.running, true);
      assert.strictEqual(selfStatus.selfAllowed, true);
      assert.strictEqual(selfStatus.quorumProject.id, 'quorum-self');

      // ExternalApp cannot access selfMode
      const extSelfErr = await clExt.rpc('tools/call', { name: 'quorum_status', arguments: { selfMode: true } });
      assert.strictEqual(extSelfErr.isError, true);
      assert.match(extSelfErr.content[0].text, /Саморазвитие Quorum/i);

      // 2. Department create + hire_member + clone
      const deptCreated = await callJson(clHost, 'quorum_department_create', {
        name: 'Конкурентность v3',
        icon: '⚡',
        mission: 'Быстрые R&D-сессии',
        preferredRoles: ['lead', 'architect', 'qa'],
      });
      const deptId = deptCreated.department.id;
      await callJson(clHost, 'quorum_department_manage', {
        action: 'hire_member',
        departmentId: deptId,
        roleId: 'executor',
        name: 'Dev Worker',
      });
      const clonedDept = await callJson(clHost, 'quorum_department_manage', {
        action: 'clone',
        departmentId: deptId,
        name: 'Конкурентность Clone',
        mode: 'shared',
      });
      assert.strictEqual(clonedDept.department.clonedFromId, deptId);

      // 3. R&D Sessions: create -> nodes -> crossover -> memory -> delete
      const sessCreated = await callJson(clHost, 'quorum_session_create', {
        title: 'Parallel Cards v3',
        goal: 'Speed up lab execution with queues',
        criteria: 'Zero race conditions',
        goalMode: 'single',
        departmentIds: [deptId],
        cyclesPerBatch: 15,
        concurrency: 2,
        computeProfile: 'cpu',
        selfMode: true,
      });
      const sessionId = sessCreated.session.id;
      assert.strictEqual(sessCreated.session.runType, 'research');
      assert.strictEqual(sessCreated.session.projectId, 'quorum-self');

      const parentAdded = await callJson(clHost, 'quorum_session_node_add', {
        sessionId,
        title: 'Two-lane scheduler',
        hypothesis: 'Separate LLM pool from CPU/GPU queue',
        priority: 'high',
        selfMode: true,
      });
      const childAdded = await callJson(clHost, 'quorum_session_node_add', {
        sessionId,
        parentId: parentAdded.node.id,
        title: 'Lease per nodeId',
        hypothesis: 'Acquire slot per node rather than per session',
        pinnedByUser: false,
        selfMode: true,
      });
      assert.deepStrictEqual(childAdded.node.parentIds, [parentAdded.node.id]);
      assert.strictEqual(childAdded.node.pinnedByUser, false);
      await callJson(clHost, 'quorum_session_node_update', {
        sessionId,
        nodeId: parentAdded.node.id,
        status: 'promising',
        selfMode: true,
      });
      const updatedChildRes = await callJson(clHost, 'quorum_session_node_update', {
        sessionId,
        nodeId: childAdded.node.id,
        status: 'promising',
        title: 'Lease per nodeId v2',
        verdict: 'Confirmed 2.4x speedup',
        selfMode: true,
      });
      assert.strictEqual(updatedChildRes.node.title, 'Lease per nodeId v2');
      const crossRes = await callJson(clHost, 'quorum_session_node_crossover', {
        sessionId,
        parentIdA: parentAdded.node.id,
        parentIdB: childAdded.node.id,
        title: 'Hybrid two-lane lease',
        selfMode: true,
      });
      assert.strictEqual(crossRes.node.edgeKind, 'hybrid');

      await callJson(clHost, 'quorum_session_directive', {
        sessionId,
        text: 'Keep clean teardown',
        selfMode: true,
      });
      await callJson(clHost, 'quorum_session_memory_update', {
        sessionId,
        addNotes: ['Temp session note'],
        addEnvQuirks: ['CPU-only test env'],
        addBarriers: ['Global lock kills parallelism'],
        addBuildingBlocks: ['Lane helper'],
        selfMode: true,
      });

      const sessGot = await callJson(clHost, 'quorum_session_get', { sessionId, full: true, selfMode: true });
      assert.ok(sessGot.session.memory.envQuirks.includes('CPU-only test env'));
      assert.strictEqual(sessGot.session.counts.promising, 2);

      const memCleaned = await callJson(clHost, 'quorum_session_memory_update', {
        sessionId,
        removeNotes: ['Temp session note'],
        removeBarriers: ['Global lock kills parallelism'],
        removeBuildingBlocks: ['Lane helper'],
        selfMode: true,
      });
      assert.strictEqual(memCleaned.memory.notes.includes('Temp session note'), false);
      assert.strictEqual(memCleaned.memory.provenBarriers.length, 0);
      assert.strictEqual(memCleaned.memory.workingBuildingBlocks.length, 0);

      // Wave C #39: quorum_talent_list derives roles even when server omits top-level roles; no allProjects schema prop
      const listedTools = await clHost.rpc('tools/list', {});
      const listSessSchema = listedTools.tools.find((t) => t.name === 'quorum_sessions_list')?.inputSchema;
      assert.strictEqual(listSessSchema?.properties?.allProjects, undefined, 'quorum_sessions_list schema must not expose unused allProjects');
      const talentListed = await callJson(clHost, 'quorum_talent_list', {});
      assert.ok(Array.isArray(talentListed.roles) && talentListed.roles.length > 0, 'quorum_talent_list must populate roles');

      // ExternalApp cannot access foreign quorum-self session
      const extGetForeign = await clExt.rpc('tools/call', { name: 'quorum_session_get', arguments: { sessionId } });
      assert.strictEqual(extGetForeign.isError, true);

      // quorum_abort refuses foreign sessionId
      const extAbortErr = await clExt.rpc('tools/call', {
        name: 'quorum_abort',
        arguments: { sessionId },
      });
      assert.strictEqual(extAbortErr.isError, true);
      assert.match(extAbortErr.content[0].text, /не принадлежит вашему проекту/i);

      // quorum_abort without sessionId succeeds scoped to ExternalApp's own project
      const extScopedAbort = await clExt.rpc('tools/call', {
        name: 'quorum_abort',
        arguments: {},
      });
      assert.notStrictEqual(extScopedAbort.isError, true);

      // 4. Board v2 + Memory v2 + launch card -> reject -> promote-from-session
      const cardAdded = await callJson(clHost, 'quorum_board_manage', {
        action: 'add',
        title: 'Two-lane invariant',
        body: 'Never mix heavy GPU with fast LLM pool',
        priority: 'high',
        selfMode: true,
      });
      const launchedCard = await callJson(clHost, 'quorum_board_manage', {
        action: 'launch',
        cardId: cardAdded.card.id,
        selfMode: true,
      });
      assert.strictEqual(launchedCard.card.column, 'in_progress');
      assert.strictEqual(launchedCard.session.runType, 'research');

      const rejectedCard = await callJson(clHost, 'quorum_board_manage', {
        action: 'reject',
        cardId: cardAdded.card.id,
        reason: 'Manual override not needed',
        selfMode: true,
      });
      assert.strictEqual(rejectedCard.card.column, 'rejected');

      await callJson(clHost, 'quorum_memory_manage', {
        action: 'patch',
        addRules: ['Use separate fast/heavy lanes'],
        selfMode: true,
      });
      await callJson(clHost, 'quorum_memory_manage', {
        action: 'promote_from_session',
        sessionId,
        selfMode: true,
      });
      const memGot = await callJson(clHost, 'quorum_memory_get', { selfMode: true });
      const ruleObj = memGot.knowledge.shelves.rules.find((r) => r.text.includes('Use separate fast/heavy lanes'));
      assert.ok(ruleObj?.id);
      await callJson(clHost, 'quorum_memory_manage', {
        action: 'patch',
        pin: [ruleObj.id],
        selfMode: true,
      });
      const memPinned = await callJson(clHost, 'quorum_memory_get', { selfMode: true });
      assert.strictEqual(memPinned.knowledge.shelves.rules.find((r) => r.id === ruleObj.id)?.pinned, true);
      await callJson(clHost, 'quorum_memory_manage', {
        action: 'patch',
        unpin: [ruleObj.id],
        remove: [ruleObj.id],
        selfMode: true,
      });
      const memAfterRem = await callJson(clHost, 'quorum_memory_get', { selfMode: true });
      assert.strictEqual(memAfterRem.knowledge.shelves.rules.some((r) => r.id === ruleObj.id), false);

      // 5. Incubator: adopt-session (clone & move) + promote
      fs.mkdirSync(path.join(hostRepo, 'experiments', 'n-1'), { recursive: true });
      fs.writeFileSync(path.join(hostRepo, 'experiments', 'n-1', 'trend.mjs'), 'export const trend = 1;\n', 'utf8');
      execFileSync('git', ['-C', hostRepo, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', hostRepo, 'commit', '-m', 'add trend experiment'], { stdio: 'ignore' });

      const hostSessToAdopt = await callJson(clHost, 'quorum_session_create', {
        title: 'Trend Session To Adopt',
        goal: 'Verify adopt-session into Incubator',
      });

      const unauthAdopt = await clExt.rpc('tools/call', {
        name: 'quorum_incubator_adopt_session',
        arguments: { sessionId: hostSessToAdopt.session.id, mode: 'clone' },
      });
      assert.strictEqual(unauthAdopt.isError, true, 'External client cannot adopt foreign session');

      const adoptedClone = await callJson(clHost, 'quorum_incubator_adopt_session', {
        sessionId: hostSessToAdopt.session.id,
        mode: 'clone',
        title: 'Trend Session Cloned',
      });
      assert.strictEqual(adoptedClone.ok, true);
      assert.strictEqual(adoptedClone.session.projectId, 'quorum-incubator');
      assert.ok(fs.existsSync(path.join(adoptedClone.sandboxDir, 'experiments', 'n-1', 'trend.mjs')));

      const incCard = await callJson(clExt, 'quorum_board_manage', {
        action: 'add',
        title: 'Идея без проекта',
        body: 'Глобальная карточка инкубатора',
        pinned: true,
        incubatorMode: true,
      });
      assert.ok(incCard.card.id);

      const incSess = await callJson(clExt, 'quorum_session_create', {
        title: 'Incubator Prototype',
        goal: 'Prototype outside any repo',
        incubatorMode: true,
      });
      const promoted = await callJson(clExt, 'quorum_incubator_promote', {
        name: 'Grown From Incubator v3',
        description: 'New project promoted via MCP v3',
        template: 'node-esm',
        parentDir: projectsRoot,
        sessionId: incSess.session.id,
        copyBoardCards: true,
      });
      assert.strictEqual(promoted.ok, true);
      assert.ok(fs.existsSync(path.join(promoted.repoPath, 'IDEA.md')));
      assert.ok(fs.existsSync(path.join(promoted.repoPath, '.git')));
      const grownBoardRes = await qSvc.apiRequest('GET', `/api/projects/${encodeURIComponent(promoted.project.id)}/board`);
      assert.strictEqual(grownBoardRes.status, 200);
      assert.ok(grownBoardRes.data.cards.some((c) => c.title.includes('Идея без проекта')), 'copyBoardCards must copy incubator board cards into promoted project');

      // Wave H #29: quorum_incubator_promote rejects outside parentDir and non-incubator sessionId
      const outsideParentErr = await clExt.rpc('tools/call', {
        name: 'quorum_incubator_promote',
        arguments: {
          name: 'Outside Escape',
          parentDir: tmpRoot,
        },
      });
      assert.strictEqual(outsideParentErr.isError, true);
      assert.match(outsideParentErr.content[0].text, /workspaceRoots|разрешённых/i);

      const foreignPromoteErr = await clExt.rpc('tools/call', {
        name: 'quorum_incubator_promote',
        arguments: {
          name: 'Foreign Session Hijack',
          parentDir: projectsRoot,
          sessionId: hostSessToAdopt.session.id,
        },
      });
      assert.strictEqual(foreignPromoteErr.isError, true);
      assert.match(foreignPromoteErr.content[0].text, /Инкубатора/i);
      assert.strictEqual(hub.listPendingApprovals().length, 0);

      await callJson(clHost, 'quorum_session_delete', {
        sessionId: hostSessToAdopt.session.id,
      });
    } finally {
      if (clHost) await clHost.close().catch(() => {});
      if (clExt) await clExt.close().catch(() => {});
      if (hub) hub.shutdown();
      if (qSvc) await qSvc.stopGraceful(500).catch(() => {});
      if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  console.log(`mcp-quorum.test.js: ${passed} checks passed`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
