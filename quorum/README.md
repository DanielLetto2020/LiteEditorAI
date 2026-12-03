# Quorum — встроенная студия R&D-лабораторий в LiteEditor

**Quorum** — автономная R&D-лаборатория на базе `agy` CLI (`Gemini 4 Neon` + команда `Gemini 4 Hydrogen`, с поддержкой `codex` и `claude`), встроенная в **LiteEditor** как проектозависимый sidecar-модуль.

## Основные возможности

- **Три пространства работы:**
  - `📁 Проекты` — синхронизируется с каталогом проектов LiteEditor, категориями и избранным. Для каждого проекта поддерживается изолированное хранилище (R&D-сессии, Доска v2, Память v2, бэкапы) в `~/.LiteEditorAI/quorum-data/projects/<id>/` без засорения исходного репозитория.
  - `💡 Инкубатор идей` — генерация и проверка новых прототипов в песочнице с возможностью промоута в полноценный проект LiteEditor.
  - `🧬 Саморазвитие` — исследования по развитию самого модуля в `LiteEditor/quorum/` с защитой **Protected Core** и проверками Внешнего Судьи (`scripts/self-verify.mjs`).
- **Движок R&D-сессий (`LabEngine`):** дерево гипотез слева направо на интерактивном канвасе (`branch`, `deepen`, `hybrid`), прототипирование и замеры строго внутри `experiments/<nodeId>/`, турнирные кроссоверы, salvage тестов, параллельная очередь ресурсов CPU/GPU/VRAM (`src/resource-scheduler.mjs`) и экспорт результатов в ADR, Доску, Память или продолжение в новой R&D-сессии.
- **📌 Доска v2 и 🧠 Память проекта:** 5-колоночная канбан-доска (`backlog`, `in_progress`, `review`, `done`, `rejected`) и 4-полочная память проекта (`rules`, `barriers`, `buildingBlocks`, `environment`).
- **🏢 Отделы и 👥 Штат команды (`TalentPool`):** многоотдельные команды на канвасе с live-анимацией активных агентов, клонированием отделов, настройкой модели/провайдера на каждого специалиста, ДНК-инструкциями и ротацией по страйкам.

## Команды запуска и проверки

Из корня `LiteEditor/`:

```bash
npm run test:quorum           # Все unit/integration тесты Quorum (node --test)
npm run test:quorum:verify    # Внешний Судья (синтаксис, 0 deps, тесты, HTTP smoke, мутации)
npm run test:quorum:mutation  # Мутационное тестирование
node test/quorum-service.test.js
node test/mcp-quorum.test.js
```

Внутри `quorum/` (поддерживается и автономный запуск `node src/server.mjs` на `127.0.0.1:5790`):

```bash
npm test
npm run verify
npm run mutation
```

## Документация

- [AGENTS.md](AGENTS.md) — системный контекст, структура модулей, интеграция с LiteEditor и правила саморазвития
