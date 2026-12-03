**LiteEditorAI v1.1.292** — срочный хотфикс запуска пакета `.deb` на **Linux Mint 22 / Ubuntu 24.04** (и всех системах с профилем AppArmor + `userns`), включающий весь функционал крупного релиза **Quorum v3** из `v1.1.291`.

## 🐛 Что исправлено в v1.1.292

- **Исправлено падение рендерера при запуске `.deb` (`exitCode: 132`, `/dev/shm` IPC):** убран поздний программный вызов `app.commandLine.appendSwitch('no-sandbox')` из `main.js`, который срабатывал уже после инициализации песочницы C++ Zygote Chromium при установленном профиле `/etc/apparmor.d/liteeditor-ai` (`chrome-sandbox` `0755`) и вызывал ошибку `Creating shared memory in /dev/shm/... failed: No such process (3)`.
- **Защита рассылки событий в `main.js`:** усилена проверка состояния фрейма в `sendTo` (`isCrashed()` и `mainFrame.isDestroyed()`), чтобы исключить ошибки `Render frame was disposed` при закрытии или перезагрузке окна.
- **Регрессионный контроль:** добавлен тест `test/sandbox-regression.test.js` на отсутствие постфактум-переключения `no-sandbox` и сохранение `--no-sandbox`-обёртки в портативной `.tar.gz`.

## 🏛️ Также в релизе — Quorum v3 (AI R&D-лаборатория, `Ctrl+Shift+Q`)

![Quorum v3 — дерево гипотез R&D-лаборатории и инспектор](https://raw.githubusercontent.com/DanielLetto2020/LiteEditorAI/v1.1.292/assets/screenshots/quorum-lab.png)

- Встроенная автономная AI R&D-студия (`quorum/`, 0 внешних npm-зависимостей): **Проекты**, **Инкубатор идей**, **Саморазвитие**, дерево гипотез (`branch` / `deepen` / `hybrid`) в изолированных worktree, планировщик CPU/GPU/VRAM, Проектная Доска v2, 4-полочная Память + синхронизация `AGENTS.md`, каталог отделов и штат команды.
- **33 MCP-инструмента пака `quorum`** в Zero-Trust MCP Store (всего 10 паков) с автоопределением проекта по `cwd`.

Полный список изменений — в [CHANGELOG](https://github.com/DanielLetto2020/LiteEditorAI/blob/main/CHANGELOG.md).

## ⬇️ Что скачать

- 🐧 **`.deb`** — Ubuntu / Debian / Linux Mint (x64): `sudo apt install ./liteeditor-ai_*.deb`, затем иконка **LiteEditorAI** в меню. Обновления попросят пароль администратора.
- 🐧 **`.tar.gz`** — Linux (x64), портативная сборка: распакуйте в любую папку внутри домашнего каталога и запустите `liteeditor-ai`. Установка не нужна, права root не нужны, **обновления ставятся без пароля** — рекомендуем этот вариант, если вы не привязаны к системному пакету.

> Alpha: при перезагрузке окна живые терминалы подхватывают последние 128 КБ экрана; при полном закрытии приложения сохраняются только имена вкладок. Баги и идеи — в [Issues](https://github.com/DanielLetto2020/LiteEditorAI/issues).
