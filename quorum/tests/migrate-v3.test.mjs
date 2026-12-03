import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { migrateQuorumDataV2ToV3 } from '../src/migrate-v3.mjs';

test('migrateQuorumDataV2ToV3 migrates projects, labs, stickers, lab.memory idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-mig-v3-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'office.json'),
      JSON.stringify({
        version: 2,
        activeProjectId: 'proj-a',
        workspaceRoots: ['/tmp/ws'],
        projects: {
          'proj-a': {
            id: 'proj-a',
            slug: 'proj-a',
            name: 'Project A',
            repoPath: '/tmp/proj-a',
            branchName: 'quorum/proj-a',
            sessions: [{ id: 'sess-1', messages: [{ text: 'hello' }] }],
            stickers: [
              { id: 'stk-1', projectId: 'proj-a', column: 'idea', title: 'Add feature', body: 'Details', pinned: false },
              { id: 'stk-2', projectId: 'proj-a', column: 'risk', title: 'Race risk', body: 'Keep lock', pinned: false },
              { id: 'stk-3', projectId: 'proj-a', column: 'memory', title: 'Rule', body: 'Read-only DB', pinned: true },
            ],
          },
        },
      }, null, 2)
    );

    fs.writeFileSync(
      path.join(dir, 'labs.json'),
      JSON.stringify({
        version: 1,
        labs: {
          'lab-1111': {
            id: 'lab-1111',
            projectId: 'proj-a',
            title: 'Research Lab',
            status: 'running',
            nodes: [
              { id: 'n-root', status: 'root', title: 'Root' },
              { id: 'n-1', status: 'running', title: 'Branch 1', verdict: 'ok' },
              { id: 'n-2', status: 'winner', title: 'Winner', verdict: 'best' },
            ],
            memory: {
              provenBarriers: ['Do not disable auth lock'],
              workingBuildingBlocks: ['Compact diff helper works'],
              envQuirks: ['Use CPU only'],
            },
          },
        },
      }, null, 2)
    );

    const dryRes = migrateQuorumDataV2ToV3(dir, { dryRun: true });
    assert.equal(dryRes.projectsCount, 1);
    assert.equal(dryRes.sessionsCount, 1);
    assert.equal(dryRes.nodesCount, 3);
    assert.equal(dryRes.boardCardsCount, 1);
    assert.equal(dryRes.memoryEntriesAdded, 5);
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false);

    const res1 = migrateQuorumDataV2ToV3(dir, { dryRun: false, archiveLegacy: true });
    assert.equal(res1.sessionsCount, 1);
    assert.ok(fs.existsSync(path.join(dir, 'projects.json')));
    assert.ok(fs.existsSync(path.join(dir, 'sessions.json')));
    assert.ok(fs.existsSync(path.join(dir, 'archive', 'legacy-v2', 'labs.json')));

    const sessDoc = JSON.parse(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'));
    const sess = sessDoc.sessions['lab-1111'];
    assert.equal(sess.runType, 'research');
    assert.equal(sess.status, 'paused');
    assert.equal(sess.nodes[1].status, 'queued');
    assert.equal(sess.nodes[2].status, 'winner');

    const kDoc = JSON.parse(fs.readFileSync(path.join(dir, 'knowledge', 'proj-a.json'), 'utf8'));
    assert.equal(kDoc.version, 2);
    assert.equal(kDoc.shelves.rules.length, 1);
    assert.equal(kDoc.shelves.rules[0].pinned, true);
    assert.equal(kDoc.shelves.barriers.length, 2);
    assert.equal(kDoc.shelves.buildingBlocks.length, 1);
    assert.equal(kDoc.shelves.environment.length, 1);

    // Идемпотентность: повторный запуск не плодит дубликаты и не сбрасывает v2-карточки in_progress
    const boardJsonFile = path.join(dir, 'projects', 'proj-a', 'board.json');
    const boardBefore = JSON.parse(fs.readFileSync(boardJsonFile, 'utf8'));
    boardBefore.cards.push({
      id: 'card-v2-inprog',
      projectId: 'proj-a',
      column: 'in_progress',
      title: 'Existing v2 WIP card',
      criteria: 'keep v2 fields',
      departmentIds: ['dept-core'],
      execution: { sessionId: 'sess-1', status: 'running', branchName: 'b', commitHash: '', winnerNodeId: null, resultSummary: '' },
    });
    fs.writeFileSync(boardJsonFile, JSON.stringify(boardBefore, null, 2));

    const res2 = migrateQuorumDataV2ToV3(dir, { dryRun: false, archiveLegacy: true });
    assert.equal(res2.memoryEntriesAdded, 0);
    assert.equal(res2.boardCardsCount, 2);
    const boardAfter = JSON.parse(fs.readFileSync(boardJsonFile, 'utf8'));
    const kept = boardAfter.cards.find((c) => c.id === 'card-v2-inprog');
    assert.equal(kept?.column, 'in_progress');
    assert.equal(kept?.criteria, 'keep v2 fields');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
