# Quorum — контекст встроенного модуля для R&D-сессий и режима «Саморазвитие»

## Миссия и место в LiteEditor

**Quorum** — встроенный sidecar-модуль AI R&D-лаборатории внутри **LiteEditor** (`LiteEditor/quorum/`).
Он привязывается к активному проекту редактора (для каждого проекта создаётся изолированное пространство R&D-сессий, Доски, 4-полочной Памяти и артефактов без засорения исходного репозитория), а также имеет отдельное пространство **«🧬 Саморазвитие»** для исследований по улучшению самого Quorum.

### Как Quorum интегрирован в LiteEditor
- **Sidecar-менеджер:** [lib/quorum-service.js](../lib/quorum-service.js) — запускает `quorum/src/server.mjs` через `ELECTRON_RUN_AS_NODE=1` на loopback `127.0.0.1` (динамический порт `QUORUM_PORT=0`) с одноразовым `QUORUM_AUTH_TOKEN`, `QUORUM_EMBEDDED=1`, `QUORUM_DATA_DIR=~/.LiteEditorAI/quorum-data` и `QUORUM_SELF_REPO_DIR`.
- **IPC и мост окна:** [lib/ipc/quorum.js](../lib/ipc/quorum.js), привязки в [main.js](../main.js) и [preload.js](../preload.js) (`window.lite.quorum`).
- **Рендерер и `<webview>`:** [renderer/modules/quorum.js](../renderer/modules/quorum.js) монтирует `<webview partition="persist:lite-quorum">` с изолированным preload [lib/quorum-webview-preload.js](../lib/quorum-webview-preload.js) (`window.quorumHost`).
- **Упаковка в релиз:** в [package.json](../package.json) папка `quorum/` включается в `extraResources` (`resources/quorum`). В упакованной сборке (`app.isPackaged === true`) режим саморазвития работает в защищённом read-only режиме без `.git`.

### Ключевые концепции
- **«1 Тимлид (`Gemini 4 Neon`) + команда специалистов (`Gemini 4 Hydrogen`)»** (плюс роутинг на `codex` / `claude` через `src/ai-provider-router.mjs`).
- **Фокус исключительно на Лаборатории R&D (`research`):**
  - Левый **Projects Rail** синхронизируется с проектами LiteEditor (`💡 Инкубатор идей`, `🧬 Саморазвитие` + проекты редактора); данные Quorum хранятся централизованно в `QUORUM_DATA_DIR/projects/<id>/` (без `.quorum/` в целевом репо).
  - Внутри проекта: 3 вкладки (**Сессии / R&D Лаб**, **Доска**, **Память**) + кнопка каталога **Команды**, единый R&D-канвас (`src/lab-engine.mjs` + `src/lab-profiles.mjs`) с ветвлением гипотез (`branch`, `deepen`, `hybrid`) и планировщиком ресурсов (CPU / GPU / VRAM).

## Стек и архитектура (не менять без запроса пользователя)

- **Среда выполнения:** чистый Node.js ESM (`type: "module"`, **0 внешних npm-зависимостей** в `quorum/package.json`).
- **Фронтенд:** ванильные ES-модули без сборщика (`public/index.html`, `public/styles.css`, `public/css/*.css`, `public/app.js`, `public/js/*.js`).
- **Хранилище данных:** централизованное в `QUORUM_DATA_DIR` (`~/.LiteEditorAI/quorum-data/` в LiteEditor, либо `.data/` в автономном запуске).
- **Изоляция git и worktree:** запись прототипов Лабораторией разрешена строго внутри `experiments/<nodeId>/` в `QUORUM_DATA_DIR/worktrees/` (`assertPathInside`); `researchMode` работает только в `QUORUM_DATA_DIR/ai-cwd/` с `allowTools: false`.

## Карта модуля `quorum/`

- `src/`:
  - `config.mjs` — загрузка конфигурации из env / `.env` (с кэшем по `mtimeMs`).
  - `fs-utils.mjs` — `assertPathInside` (`realpath`), атомарная запись, бэкапы битых JSON, монорепный git-контекст, `buildSelfDevHostContractsDigest`.
  - `agy-client.mjs` и `ai-provider-router.mjs` — запуск `agy` / `codex` / `claude` CLI, *Shared Static First*, `--effort`, `--resume`, `--json-schema`, процесс-группы и `abortAll()`.
  - `project-store.mjs`, `board-store.mjs`, `lab-store.mjs`, `department-store.mjs`, `talent-pool.mjs` — атомарные JSON-хранилища v3 с дебаунсом и последовательной сериализацией записей.
  - `quorum-hub.mjs`, `workspace-git.mjs`, `lab-profiles.mjs`, `migrate-v3.mjs` — координатор состояния v3, git/worktree-операции, R&D-профиль, обратимый мигратор v2→v3.
  - `lab-engine.mjs`, `resource-scheduler.mjs` — движок R&D-лабораторий, дерево гипотез, salvage тестов и очередь с проверкой загрузки CPU/GPU/VRAM.
  - `project-workspace.mjs`, `project-files.mjs`, `project-knowledge.mjs`, `project-profile.mjs`, `project-templates.mjs` — централизованное пространство проекта в `QUORUM_DATA_DIR/projects/<id>/`, проводник файлов, 4-полочная Память (`rules`, `barriers`, `buildingBlocks`, `environment`) и шаблоны.
  - `budget-guard.mjs`, `adr-exporter.mjs`, `backup-manager.mjs`, `web-research.mjs`, `text-similarity.mjs` — бюджеты, ADR-экспорт, бэкапы, веб-поиск и фильтрация дубликатов гипотез.
  - `server.mjs` — HTTP + SSE сервер (Host/CSRF/Token-защита, превью `/preview/*`, REST API `/api/sessions/*`, `/api/projects/*`).
- `scripts/`: `self-verify.mjs` (Внешний Судья), `mutation-test.mjs` (мутационный контроль).
- `tests/`: автотесты на `node:test`.

## Правила разработки и саморазвития

- **Zero external dependencies:** не добавлять внешние npm-зависимости в `quorum/package.json`.
- **Границы саморазвития:** в режиме `Саморазвитие` разрешено изменять только файлы внутри `quorum/` (не трогать `../main.js`, `../renderer/` и другие файлы LiteEditor без явной задачи пользователя в основном редакторе).
- **Protected Core:** `scripts/self-verify.mjs`, `scripts/mutation-test.mjs`, `src/agy-client.mjs`, `src/config.mjs`, `src/backup-manager.mjs` защищены от случайных автоправок агентов.
- **Чистые коммиты:** без упоминания ИИ-агентов (`Co-Authored-By`, `Generated with` и т.п. запрещены).
- **Команды проверки (из корня `LiteEditor/` и из `quorum/`):**
  - Из корня LiteEditor: `npm run test:quorum`, `npm run test:quorum:verify`, `npm run test:quorum:mutation`, а также `node test/quorum-service.test.js` и `node test/mcp-quorum.test.js`.
  - Внутри `quorum/`: `npm test`, `npm run verify`, `npm run mutation`.
