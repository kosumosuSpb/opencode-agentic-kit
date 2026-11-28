# Задачи, approvals, evidence, reviews и state

For native OpenCode v0.9 task listing and session restoration, see
[Native roles and task management](native-roles.md#task-management-and-resuming-a-session).

README показывает [первую задачу](../README.md#первая-задача). Здесь описаны границы
данных и переходы workflow.

## Задачи и layout

Реестр задач хранится во внешнем project-specific state. Новая задача получает ID из
1–64 ASCII-букв, цифр, `.`, `_` и `-`; первый символ — буква или цифра.

```text
.agentic/tasks/<id>/drafts/spec.md
.agentic/tasks/<id>/drafts/plan.md
specs/tasks/<id>/approved.md
plans/tasks/<id>/approved.md
$AGENTIC_STATE_DIR/projects/<project-id>/tasks/<id>/
```

По умолчанию внешний state находится в
`$HOME/.local/state/opencode-agentic/projects/<project-id>/`. Переменная
`AGENTIC_STATE_DIR` заменяет корень `$HOME/.local/state/opencode-agentic`; в отличие от
installer state, workflow state не читает `XDG_STATE_HOME`. Project ID вычисляется из
абсолютного Git top-level, поэтому разные checkout/worktree не разделяют state случайно.

Если `tasks.json` отсутствует, legacy layout создаётся только при обнаружении прежних
workflow-артефактов: внешнего `baseline` либо `.agentic/drafts/{spec,plan}.md`,
`specs/approved.md` или `plans/approved.md`. Такой проект получает задачу `legacy` без
перемещения файлов. Номер версии проекта сам по себе не определяет legacy.

Если прежних артефактов нет, `/design` создаёт `task-1`; `/task new <id>` создаёт
задачу с выбранным ID. Одновременно активна одна задача. `/task new`, `/task use`,
`/task status` и `/task reopen` показывают результат через TUI toast с `resume: false`,
не будят модель и сами по себе не расходуют токены модели.

## Design и approval

Architect может изменять только draft spec и plan активной задачи. `/approve`:

1. проверяет, что документы пригодны для утверждения;
2. создаёт approved-копии;
3. сохраняет task-specific baseline и hashes;
4. не запускает Developer автоматически.

Draft должен иметь единственную строку статуса. При публикации Runner заменяет её на
`APPROVED — утверждено человеком` и блокирует противоречивые остаточные `DRAFT`,
«требует утверждения» и «не является утверждённым» в основном тексте.

Approved spec/plan неизменяемы до явного `/approve replace`. Замена сначала проверяет
старые hashes, архивирует прежний baseline, approved documents, TDD и receipts в
`approval-history/`, затем публикует новый baseline. Старые evidence не становятся
доказательством новых требований.

Approval и baseline принадлежат конкретной задаче: утверждение одной задачи не даёт
Developer доступ к другой.

Approval — soft lock: другой процесс того же OS-пользователя технически может вызвать
Runner напрямую. Для недоверенного кода нужна отдельная OS-учётная запись или CI runner.

## TDD evidence и acceptance checks

`/implement` получает от Runner active task, approved paths, проверенный approval,
компактное состояние TDD/receipts/acceptance checks и выбранный Python toolchain.
Для первичной реализации Developer фиксирует реальные RED/GREEN/REFACTOR для
`feature` и `regression`. RED принимается только при ожидаемой причине и exit code 1;
ошибка collection/usage не считается RED. GREEN и REFACTOR требуют exit code 0.
Команды feature/regression определяет approved plan; `python.test_command` из
implement-context предназначен для Quality Gates и не заменяет TDD-команды плана.

Исторический TDD-журнал доказывает порядок разработки, но не заменяет актуальные тесты
после изменения fingerprint. Если TDD для текущего approval уже завершён, исправление
замечаний линтера или Reviewer не требует искусственного RED: Developer сохраняет журнал,
повторяет нужные regression/acceptance checks и Gate. Для acceptance criterion, который
требует конкретной команды, Runner поддерживает отдельный
`check --criterion <id> -- <command>`. Остальные функциональные критерии могут быть
подтверждены актуальным Gate и независимым review.

Компактный `workflow_state` различает наличие хотя бы одного завершённого цикла и
завершённость всех записанных циклов. Developer сверяет каждый цикл с approved plan:
новое поведение без собственного цикла требует TDD, а незавершённый цикл нельзя
пропустить из-за завершённости другого. TDD относится к текущей реализации только при
совпадении baseline с approval; legacy-журнал без baseline считается текущим лишь пока
не существует история замен approval.

## Quality receipts

Receipt связывает результат Gate с:

- task ID;
- hashes approved spec/plan;
- fingerprint tracked и untracked project files;
- фактически выполненными командами;
- результатом wheel-проверки, когда она применима.

Изменение кода, approval или active task делает receipt stale. Receipt хранится во
внешнем state и не обязан находиться в рабочем дереве. Успех unit-тестов сам по себе не
заменяет свежий требуемый Gate.

## Review, finalize и acceptance

`/review` выполняет VERIFY, создаёт Review ID, сохраняет binding и запускает независимый
read-only Reviewer. Reviewer обязан записать один verdict: `pass`, `reject` или
`exception`, вместе с конкретными findings. Отправка prompt или Gate PASS сами по себе
не являются review PASS. `major` и `process` findings несовместимы с PASS; process
exception хранится отдельно и блокирует acceptance.

`/finalize` выполняет FULL. Если task/approval/fingerprint прежнего `/review` точно
совпадают, Reviewer переиспользует независимое чтение и проверяет новые FULL/mutation
evidence и carried findings. Иначе выполняется полноценный fallback review. Pending или
уже passed текущий finalize-review не запускается повторно.

`/finalize` не завершает задачу. После чтения PASS-заключения человек использует:

```text
/accept
```

Команда без аргумента берёт только current final review активной задачи. Явная форма
`/accept <review-id>` поддерживается для того же текущего Review ID. Rejected,
exception, pending, stale или superseded review не принимаются. Повторный `/accept`
идемпотентен. Прямая Runner-команда `complete` отключена.

## Reopen и история

`/task reopen <id>` — явное человеческое действие. Оно сохраняет прежние completion и
acceptance в `status_history`, архивирует текущие TDD/receipts/reviews, очищает только
текущий completion status и требует новый `/review` или `/finalize` с последующим
`/accept`. Reopen provenance и архивы отображаются в `task_audit`, но исторические
evidence не выдаются за текущие. Не редактируй `tasks.json`, pointers или state-файлы
вручную.

## Ручная диагностика

Из Git root проекта можно прочитать task state и собранные evidence без запуска модели:

```bash
AGENTIC_RUNNER="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-agentic/runner/agentic_gate.py"
python3 "$AGENTIC_RUNNER" --project "$PWD" task-status
python3 "$AGENTIC_RUNNER" --project "$PWD" evidence
```

Путь Runner относится к installer data и поэтому учитывает `XDG_DATA_HOME`. Остальные
Runner-команды обычно вызывает plugin: он передаёт точный Git root и допустимые argv.

## Project File Inventory

Kit uses the Git worktree inventory for the fingerprint, Python Quality targets,
Reviewer, and the project files copied into mutation and wheel workspaces.
Tracked paths remain in scope even when they match Git ignore rules. New
untracked files enter scope when Git does not ignore them. This applies equally
to code, manifests, locks, config files and non-Python test fixtures.

The inventory excludes Kit state, root build and dependency artifacts, Python
cache directories, and generated egg metadata. Python Quality and isolated Mutation/wheel workspaces also
omit nested Kit state and directories reserved for environments or outputs,
including `venv`, `.tox`, `dist`, `build`, `target`, and `node_modules`. Fingerprint keeps paths such as tracked
sources under `dist` and `venv`, distinguishes deleted paths, and records
symlinks by their link text. Quality selects existing regular files for its
source, test, and lint lists. Reviewer applies its sensitive path policy.
Temporary workspaces preserve the selected project-relative paths and reject
unsafe copies. Wheel smoke includes the selected test files, `conftest.py`,
and inventory members in test directories, including helpers and fixtures.
Quality and Review receipts from before the inventory change require a fresh
gate because the fingerprint format has changed.

Native TDD and Quality share a preflight for known in-project Python tool
inputs, including configuration, runner modules, and `conftest.py`. TDD checks
for known configuration names across the worktree, including ignored-only
directories within the project scope, because a command can start collection
without a file selector. An explicitly selected pytest config (`-c` or
`--config-file`) must be a regular inventory file.

TDD also checks direct `.py` selectors, including pytest node IDs. Directory
and package selectors, pytest `--pyargs`, unittest discovery patterns, and
automatic collection still resolve in the live checkout. The preflight checks
known inputs and command-line forms. Plugins and options injected at runtime
or through the process environment can introduce additional inputs.

### Open Evidence Integrity limitations

An inventoried test can import an ignored project module. For example, native
Quality can pass when `test_app.py` imports ignored `local_impl.py`, then fail
after a change to `local_impl.py` while the fingerprint stays the same.
Checking the origin of collected tests alone leaves this case open. Static
analyzers can also resolve implicit imports outside the project inventory.

TDD and Quality already share structured test evidence and validate collected
test origins. Binding every ordinary project import and static analyzer input
to the inventory is [deferred as AUD-04B](technical-debt.md#aud-04b--ignored-imports-outside-the-fingerprint),
not a mandatory WF-03C.2 milestone. Test code can also read arbitrary files.
Interpreter and dependency environments are separate from the inventory.
Preflight and the existing isolated Mutation/wheel workspaces do not provide
OS sandbox isolation or prove the set of files read by Python tools. Ordinary
TDD and Quality checks do not use staging.

## Approved TDD completeness and current checks (v0.9)

Every cycle in the current Approval Revision's `agentic-plan` must have confirmed RED, GREEN and REFACTOR operations for both feature and regression. Either scope may run first within a stage; both must complete before the next stage. Pending, failed and aborted runs never fulfill a required operation. Diagnostics name missing cycle/stage/scope runs and direct Developer to the approved Plan commands.

Completed TDD is immutable development history for that Approval Revision. Later source fixes do not require repeating RED. Review and Finalization first validate complete history, then automatically refresh missing successful approved commands for the current workflow fingerprint (including Environment Revision), before starting VERIFY/FULL. Identical commands run once when their structured report proves every required test passed. Current TDD successes can supply this proof; a generic Quality PASS cannot.

Review creation, result publication, readiness and Acceptance revalidate history and current checks. A failed refresh blocks readiness and preserves TDD history. Replacing Approval invalidates applicability to the new Plan. Independent `/gate fast`, `/gate verify` and `/gate full` remain available during unfinished development. Reviewer remains read-only and receives historical TDD plus current structured checks.

Fingerprint limitations are documented in [AUD-04B](technical-debt.md#aud-04b--ignored-imports-outside-the-fingerprint); ordinary execution is not sandbox isolation.


## Native Developer implementation (v0.9)

The native `/implement` command supersedes the legacy Runner-based launch
context described above. It uses the approved task's TypeScript Approval,
TDD, Quality and CurrentCheck services, with no Python Runner CLI, `--expect`
or shell execution. Human Approval leads to `/implement`; an environment
blocker leads to explicit `/env prepare` and then `/implement` again.

Developer loads the installed original native skill ID `ub-mode` before source
or test edits. Binding-scoped native tool success controls write access.
Continuation uses current-revision historical TDD and current-check evidence;
fixes preserve completed history. Only verified required TDD, FAST and current
checks produce the `/review` readiness hint. Developer never invokes Review,
Finalization or Acceptance on behalf of the human.

See [the native Developer contracts](native-roles.md#starting-and-continuing-implementation)
for exact tools, permissions, environment preparation, restart behavior and the
boundary between deterministic Core guarantees and Developer methodology.
