import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ProjectKnowledgeStore,
  applyKnowledgePatch,
  createEmptyKnowledge,
  formatProjectMemoryForPrompt,
  normalizeKnowledgeShelves,
  scanProjectContextFiles,
} from '../src/project-knowledge.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-know-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('ProjectKnowledgeStore & Context Scanning', () => {
  it('scans repository context files, docs/ and stack manifests', async () => {
    const repoDir = makeTempDir();
    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Правила\nИспользуем чистый ESM и 0 внешних зависимостей.', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Project\nЛокальный веб-сервис.', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'docs'));
    fs.writeFileSync(path.join(repoDir, 'docs', 'architecture.md'), 'Модульная архитектура.', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', scripts: { test: 'node --test' } }),
      'utf8'
    );

    const scanned = await scanProjectContextFiles(repoDir);
    assert.ok(scanned.contextFiles.some((f) => f.path === 'AGENTS.md'));
    assert.ok(scanned.contextFiles.some((f) => f.path === 'README.md'));
    assert.ok(scanned.docsFiles.some((d) => d.path === 'docs/architecture.md'));
    assert.ok(scanned.stack.some((s) => s.file === 'package.json' && s.details.includes('demo-app')));
  });

  it('adds deduplicated knowledge items and prunes outdated notes on remove', () => {
    const base = createEmptyKnowledge('proj-1', '/tmp/proj', 'Proj');
    const step1 = applyKnowledgePatch(base, {
      add: [
        { section: 'architecture', text: 'Используем event bus через SSE' },
        { section: 'architecture', text: 'Используем event bus через SSE' },
        { section: 'pitfalls', text: 'Не трогать старый кэш v1' },
      ],
      keyFiles: ['src/server.mjs'],
    });
    assert.equal(step1.changed, true);
    assert.equal(step1.knowledge.sections.architecture.length, 1);
    assert.equal(step1.knowledge.sections.pitfalls.length, 1);
    assert.deepEqual(step1.knowledge.keyFiles, ['src/server.mjs']);

    const step2 = applyKnowledgePatch(step1.knowledge, {
      remove: [{ section: 'pitfalls', text: 'старый кэш v1' }],
      add: [{ section: 'decisions', text: 'Перешли на единый KnowledgeStore' }],
    });
    assert.equal(step2.changed, true);
    assert.equal(step2.knowledge.sections.pitfalls.length, 0);
    assert.equal(step2.knowledge.sections.decisions.length, 1);

    const formatted = formatProjectMemoryForPrompt(step2.knowledge, { maxChars: 2000, runType: 'dev' });
    assert.match(formatted, /event bus/);
    assert.match(formatted, /src\/server\.mjs/);
  });

  it('persists JSON/Markdown knowledge and exports .quorum/knowledge.md', async () => {
    const root = makeTempDir();
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = root;
    try {
      const repoDir = path.join(root, 'repo');
      const knowledgeDir = path.join(root, 'knowledge');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), 'Keep UI light and responsive.', 'utf8');

      const store = new ProjectKnowledgeStore({ knowledgeDir });
      const proj = { id: 'demo-1', name: 'Demo', path: repoDir };
      const ensured = await store.ensureProjectKnowledge(proj);
      assert.ok(ensured.contextFiles.some((f) => f.path === 'CLAUDE.md'));

      await store.patch(proj, {
        add: [{ section: 'conventions', text: 'Без сторонних сборщиков на фронте' }],
      });
      const exported = await store.exportToProjectRepo(proj);
      assert.ok(fs.existsSync(exported.path));
      const md = fs.readFileSync(exported.path, 'utf8');
      assert.match(md, /Без сторонних сборщиков на фронте/);

      // Wave B #23: deleting the last shelf item by mem-id must NOT resurrect entries from legacy sections
      const added = await store.patch(proj, { addRules: ['Unique Rule To Delete'] });
      const addedId = added.knowledge.shelves.rules.find((r) => r.text.includes('Unique Rule To Delete'))?.id;
      assert.ok(addedId);
      const afterDel = await store.patch(proj, { remove: [{ id: addedId, shelf: 'rules' }] });
      const reloadedNorm = normalizeKnowledgeShelves(afterDel.knowledge);
      assert.equal(
        reloadedNorm.shelves.rules.some((r) => r.text.includes('Unique Rule To Delete')),
        false,
        'deleted rule must not resurrect from legacy sections'
      );

      // Wave C #39: string IDs in remove/pin/unpin must match item.id cleanly
      const added2 = await store.patch(proj, { addBarriers: ['String ID Target Barrier'] });
      const bItem = added2.knowledge.shelves.barriers.find((b) => b.text.includes('String ID Target Barrier'));
      assert.ok(bItem?.id);
      const pinnedRes = await store.patch(proj, { pin: [bItem.id] });
      assert.equal(pinnedRes.knowledge.shelves.barriers.find((b) => b.id === bItem.id)?.pinned, true);
      const unpinnedRes = await store.patch(proj, { unpin: [bItem.id] });
      assert.equal(unpinnedRes.knowledge.shelves.barriers.find((b) => b.id === bItem.id)?.pinned, false);
      const removedRes = await store.patch(proj, { remove: [bItem.id] });
      assert.equal(removedRes.knowledge.shelves.barriers.some((b) => b.id === bItem.id), false);
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });

  it('Wave F (#3): blocks symlink escape when scanning context files and syncing AGENTS.md', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-kn-sym-'));
    const repoDir = path.join(root, 'repo');
    const knowledgeDir = path.join(root, 'knowledge');
    const outsideSecret = path.join(root, 'secret-outside.txt');
    const outsideDocsDir = path.join(root, 'outside-docs');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDocsDir, { recursive: true });
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_SSH_KEY', 'utf8');
    fs.writeFileSync(path.join(outsideDocsDir, 'leak.md'), 'OUTSIDE_DOC_SECRET', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(repoDir, 'AGENTS.md'));
    fs.symlinkSync(outsideDocsDir, path.join(repoDir, 'docs'));

    const scanned = await scanProjectContextFiles(repoDir);
    assert.equal(scanned.contextFiles.some((f) => String(f.excerpt || '').includes('TOP_SECRET_SSH_KEY')), false);
    assert.equal(scanned.docsFiles.some((f) => String(f.excerpt || '').includes('OUTSIDE_DOC_SECRET')), false);

    const store = new ProjectKnowledgeStore({ knowledgeDir });
    const proj = { id: 'sym-1', name: 'Sym', path: repoDir };
    await assert.rejects(() => store.syncToAgentsMd(proj), (err) => err?.statusCode === 403);
    assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_SSH_KEY');
  });
});
