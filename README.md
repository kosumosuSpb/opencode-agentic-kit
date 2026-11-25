# OpenCode Agentic Kit v0.8.2 (Beta)

OpenCode Agentic Kit добавляет в OpenCode управляемый процесс разработки Python-проектов:
Architect формирует спецификацию и план, Developer реализует их через TDD, Reviewer
проводит независимую проверку, а человек утверждает требования и принимает результат.

Kit связывает каждую задачу с утверждёнными документами, реальными запусками тестов и
Quality Gates. Он не делает commit, push или deploy и не принимает работу вместо человека.

## Как создавался проект

**OpenCode Agentic Kit разработан преимущественно с помощью искусственного интеллекта.**

- **ChatGPT — GPT-6 (High):** архитектура, требования, анализ решений, ревью,
  диагностика и координация разработки.
- **OpenAI Codex — GPT-5.6 Sol (High/Medium):** реализация, рефакторинг, тесты,
  исправление дефектов и технические проверки.

Через OpenCode при разработке и тестировании Kit отдельно использовались
**GPT-5.6 Sol** для ролей Architect и Reviewer и **DeepSeek V4.1 Flash Free** для
роли Developer.

Роль человека — постановка целей и ограничений, выбор технических решений,
организация экспериментов, практическая проверка и окончательная приёмка.

## Требования

- Linux, Git и Python 3.11 или новее.
- OpenCode 2.2.7 — версия, на которой проверялся этот Beta-релиз.
- Python-проект в Git-репозитории: OpenCode нужно запускать из его рабочего дерева.
- Оригинальный [`ub-mode`](https://github.com/unclebob/ub-mode). Скопируй его
  `SKILL.md` в `~/.config/opencode/skills/ub-mode/SKILL.md` или другой каталог,
  поддерживаемый [OpenCode Skills](https://opencode.ai/docs/skills/). Kit не
  устанавливает и не изменяет этот skill.
- Доступные в OpenCode модели для трёх ролей.

Для FAST Gate в окружении проекта нужны `ruff`, `mypy` и `pytest`. VERIFY и FULL
дополнительно используют `pytest-cov`/`coverage`, Crapper и Dryer, а FULL — Mutator.
Kit не устанавливает эти зависимости. Подробная схема размещения инструментов описана
в [документации по разработке и проверкам](docs/development.md#quality-gates).

## Быстрый старт

Сначала получи исходники Kit. Команды установки выполняются из каталога
`opencode-agentic-kit`, созданного `git clone`:

```bash
git clone https://github.com/kosumosuSpb/opencode-agentic-kit.git
cd opencode-agentic-kit
python3 install.py --dry-run
python3 install.py
```

Сам `install.py` работает локально, без `sudo` и дополнительных сетевых запросов. Он
добавляет plugin, роли и Runner в пользовательские каталоги OpenCode. После установки
перезапусти OpenCode.

Затем перейди из каталога исходников Kit в отдельный пользовательский Python-проект и
запусти OpenCode уже там:

```bash
cd /path/to/python-project
git status
opencode
```

Проект должен иметь Git root. Для нового каталога сначала выполни `git init`.

## Подготовка моделей

> **Для разрабатываемой v0.9:** назначь модели всем трём ролям через нативный
> `agents.<role>.model` в `opencode.json`. Инструкция: [Настройка моделей v0.9](docs/native-roles.md#required-model-setup-before-the-first-workflow-task).
> Описанные ниже defaults и переменные окружения относятся к legacy v0.8.2.

По умолчанию Kit выбирает:

- Architect: `openai/gpt-5.6-sol`;
- Developer: `opencode/deepseek-v4.1-flash-free`;
- Reviewer: `openai/gpt-5.6-sol`.

Каталог OpenCode и доступность моделей меняются, а credentials зависят от проекта.
Перед первой задачей подключи провайдеры и проверь точные ID:

```text
/connect
/models
```

Если default недоступен, задай любой доступный `provider/model` в окружении процесса,
который запускает OpenCode:

```bash
export AGENTIC_ARCHITECT_MODEL='provider/model'
export AGENTIC_DEVELOPER_MODEL='provider/model'
export AGENTIC_REVIEWER_MODEL='provider/model'
opencode
```

Plugin проверяет только формат `provider/model`; реальную доступность определяет
OpenCode. См. [Providers](https://opencode.ai/docs/providers) и
[Models](https://opencode.ai/docs/models/).

## Первая задача

В открытой сессии OpenCode выполни:

```text
/task new add-health-endpoint
/design Добавить health endpoint с тестами и обработкой ошибок
```

Прочитай созданные draft spec и plan. Если требования верны:

```text
/approve
/implement Реализовать утверждённый план
/review Проверить реализацию
```

Дождись независимого VERIFY-заключения Reviewer. Затем запусти финальную проверку:

```text
/finalize Подготовить итоговое заключение
```

`/finalize` не завершает задачу. Дождись результата, прочитай его и только при
согласии прими текущий финальный review:

```text
/accept
/accept <review-id>
```

Первая форма использует current final review. Вторая — совместимая явная форма для
того же текущего Review ID, показанного `/finalize`.

## Команды

| Команда | Назначение |
| --- | --- |
| `/task new <id>` | Создать и выбрать новую задачу. |
| `/task use <id>` | Переключиться на существующую задачу. |
| `/task status` | Показать реестр и активную задачу. |
| `/task reopen <id>` | Аудируемо открыть ранее завершённую задачу. |
| `/design <описание>` | Запустить Architect и создать draft spec/plan. |
| `/approve` | Утвердить draft и зафиксировать baseline. |
| `/approve replace` | Заменить прежнее утверждение с сохранением истории. |
| `/implement <контекст>` | Запустить Developer с approved plan, TDD и FAST Gate. |
| `/review <контекст>` | Выполнить VERIFY и независимое read-only ревью. |
| `/finalize <контекст>` | Выполнить FULL и получить финальное заключение. |
| `/accept` | Принять текущий финальный review после его чтения. |
| `/accept <review-id>` | Явно принять тот же текущий Review ID. |

ID задачи: 1–64 ASCII-буквы, цифры, `.`, `_` или `-`; первый символ — буква или
цифра. Если начать новый проект сразу с `/design`, Kit создаст `task-1`.

## TDD и Quality Gates

`/implement` передаёт Developer утверждённый план и компактное состояние evidence.
Для нового поведения требуются реальные циклы RED → GREEN → REFACTOR для feature- и
regression-проверок. Если TDD текущего approval уже завершён, последующие исправления
сохраняют исторический цикл и требуют актуальных тестов, нужных acceptance checks и
Gate без искусственного RED. Команды тестов задаются планом; Kit поддерживает pytest и
unittest через разрешённый Python toolchain.

Завершённость оценивается по каждому циклу из approved plan, а не по наличию любого
одного завершённого цикла. TDD другого approval остаётся только историческим evidence.

- **FAST** — Ruff check/format, Mypy и pytest; запускается во время реализации.
- **VERIFY** — FAST плюс coverage, Crapper, Dryer и при необходимости изолированная
  проверка wheel; запускается `/review`.
- **FULL** — VERIFY плюс Mutator; запускается `/finalize`.

Gate не считается успешным, если обязательный инструмент отсутствует или проверка
пропущена. Обычно запускать Gate вручную не требуется: slash-команды передают Runner
точные аргументы и связывают результат с текущей задачей. Команды ручной диагностики
приведены в [описании workflow](docs/workflow.md#ручная-диагностика).

## Обновление, rollback и удаление

Не обновляй Kit при работающих сессиях OpenCode. Из корня новой версии репозитория:

```bash
python3 install.py --dry-run
python3 install.py --upgrade
```

Upgrade разрешён только для неизменённой управляемой установки и сохраняет исходные
backup первой установки. После install/upgrade установщик рекомендует штатное полное
удаление:

```bash
python3 install.py --uninstall
```

Uninstall восстанавливает исходные пользовательские файлы и удаляет проверенные
компоненты и служебное состояние Kit. Для аварийного recovery незавершённого
install/upgrade либо восстановления файлов с сохранением backup используется отдельная
операция:

```bash
python3 install.py --rollback
```

Rollback не предназначен для переключения между релизами: он восстанавливает состояние
до первой установки, но сохраняет backup и не заменяет uninstall. При прерванной
операции сначала запускай `--rollback`. Локальные изменения управляемых файлов не
перезаписываются. Подробности: [Installer и recovery](docs/installer.md).

Uninstall удаляет только проверенные managed-файлы и служебные backup активной
установки. Проектные `.agentic`, сохранённые задачи, чужие plugins и недоказуемо
безопасные backup-архивы сохраняются; пути сохранённых архивов печатаются явно.

Обычный `--uninstall` предпочтителен: он отказывается продолжать с
`UNVERIFIED_BACKUP`, если старый manifest не содержит trusted hash исходного файла.
Только после ручной проверки сохранённых backup и осознанного решения **не
восстанавливать** такие исходные файлы можно выполнить:

```bash
python3 install.py --uninstall --discard-backups
```

Этот режим удаляет managed-файлы с непроверяемыми оригиналами вместо восстановления и
безвозвратно удаляет их активные backup. Проверяемые исходные файлы по-прежнему
восстанавливаются; в `cli.json` сохраняются посторонние настройки, а удаляются только
регистрации Kit. Проектные данные и не относящиеся к активному manifest backup-архивы не
удаляются. Используй флаг только если потеря прежнего содержимого допустима; подробнее —
в [документации установщика](docs/installer.md#принудительный-отказ-от-backup).

## Ограничения Beta

- Поддерживаются последовательные задачи; параллельного scheduler и автоматического
  merge конфликтов нет.
- Основной профиль Quality Gates рассчитан на Python-проекты.
- Approval — soft lock одного OS-пользователя, а не sandbox. Для недоверенного кода
  используй отдельного Linux-пользователя или CI runner.
- Пользователь отвечает за доступность моделей, `ub-mode` и инструментов Gates.
- Kit не выполняет commit, push, deploy или публикацию пакетов.
- Человек обязан прочитать спецификацию и review; Gate PASS не равен приёмке.

## Планы развития

### v0.9.0 — автоматизация и удобство использования

- Environment Setup: диагностика окружения (`inspect`) и подготовка по согласованию (`prepare`).
- Более понятная организация файлов workflow в `.agentic/`.
- Расширенная проверка содержания acceptance criteria (помимо уже действующей проверки AC ID).
- Улучшение Task UX: статусы задач, переходы и история.

Оптимизация контекста Reviewer и ускорение простых задач остаются возможными
направлениями, но отдельный lightweight workflow не входит в обязательный план.

### v1.0.0 — первый стабильный релиз

Стабилизация пользовательских интерфейсов и совместимости после практической
эксплуатации Kit в нескольких реальных проектах.

Планы предварительные и могут изменяться. Подробнее: [Roadmap проекта](docs/ROADMAP.md).

## Подробная документация

- [Installer, upgrade, rollback и recovery](docs/installer.md)
- [Задачи, approvals, evidence, reviews и state](docs/workflow.md)
- [Permissions, shell policy и безопасность](docs/security.md)
- [Разработка и тестирование самого Kit](docs/development.md)

## Лицензия

OpenCode Agentic Kit распространяется по лицензии [Apache License 2.0](LICENSE).
