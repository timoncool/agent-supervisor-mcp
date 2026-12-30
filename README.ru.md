<div align="center">

<img src="docs/logo.svg" alt="" width="88" height="88" />

# Agent Supervisor MCP

*Один ведущий. Несколько исполнителей. Проверка перед каждым вливанием.*

**Дайте Codex или Claude Code несколько независимых задач. Каждый исполнитель работает в отдельном Git worktree. На доске видно, кто пишет код, где идут тесты и какие изменения ждут вашей проверки.**

[![Быстрый старт](https://img.shields.io/badge/Установка-Codex_·_Claude_Code-7c3aed?style=for-the-badge)](#быстрый-старт)
[![Примеры очередей](https://img.shields.io/badge/Примеры-Очереди-0078D6?style=for-the-badge)](examples/rolling-queue/README.md)
[![Поддержать](https://img.shields.io/badge/Support-Donate-ff69b4?style=for-the-badge)](#поддержать-автора)

[![License](https://img.shields.io/github/license/timoncool/agent-supervisor-mcp?style=flat-square)](LICENSE)
[![Stars](https://img.shields.io/github/stars/timoncool/agent-supervisor-mcp?style=flat-square)](https://github.com/timoncool/agent-supervisor-mcp/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/timoncool/agent-supervisor-mcp?style=flat-square)](https://github.com/timoncool/agent-supervisor-mcp/commits/main/)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square)](package.json)
[![Upstream](https://img.shields.io/badge/fork_of-zriyox-6366f1?style=flat-square)](https://github.com/zriyox/agent-supervisor-mcp)

[English](README.md) · **Русский** · [中文](README.zh-CN.md)

![Сессия на доске Supervisor](docs/screenshots/board-ru-36789703.png)

*На скриншотах — текущий интерфейс с демонстрационными задачами и примерами расхода, а не результаты бенчмарка.*

</div>

[Быстрый старт](#быстрый-старт) · [Отличия от оригинала](#отличия-от-оригинала) · [Первая группа задач](#первая-группа-задач) · [Профили](#профили-и-лимиты) · [Инструменты](#инструменты) · [Помощь](#если-что-то-не-так)

## Быстрый старт

Устанавливайте из этого репозитория. **В реестре npm опубликован оригинал, а не этот форк.** Понадобятся Git, Node.js 22.13+ и настроенный Codex CLI с выполненным входом для запуска исполнителей Codex.

```bash
git clone https://github.com/timoncool/agent-supervisor-mcp.git
cd agent-supervisor-mcp
npm ci
npm --prefix web ci
npm run web:build
node src/interface/bin/setup.js --target codex --dry-run
node src/interface/bin/setup.js --target codex
npm run web
```

Для Claude Code замените `codex` на `claude` в обеих командах настройки. Если нужен только MCP без установки скилла, добавьте `--mcp-only`. Перезапустите клиент. Оставьте сервер доски запущенным и откройте [localhost:7877](http://127.0.0.1:7877/). До первой задачи доска будет пустой.

<details>
<summary>Другие MCP-клиенты, глобальная команда и обновление</summary>

Для клиента с конфигурацией в JSON укажите абсолютный путь к своей копии:

```json
{
  "mcpServers": {
    "agent-supervisor": {
      "command": "node",
      "args": ["C:/tools/agent-supervisor-mcp/src/mcp-server.js"]
    }
  }
}
```

Если нужны команды `agent-supervisor` и `agent-supervisor-web`, выполните `npm install -g .` в папке проекта. Для обновления выполните `git pull --ff-only`, повторите обе команды `npm ci` и сборку панели, затем перезапустите клиент и доску.

</details>

## Отличия от оригинала

Сравнение с [zriyox 2.1.1](https://github.com/zriyox/agent-supervisor-mcp/tree/a2482943cf4301b8087b4cec88d15c77c73ce28c). В обеих версиях есть отдельные рабочие деревья Git, контроль пересечения файлов, приёмочные тесты, CLI, `note_worker` и защита от вливания устаревшего результата.

| Что сравниваем | Оригинал 2.1.1 | Этот форк |
|---|---|---|
| Доска | Сессии и события исполнителей | Интерфейс на русском, английском и китайском. В очереди отдельно видны работа над кодом, тесты, ревью, ожидание ведущего и уже влитые изменения. |
| Приёмка | История исполнителя | Доска напоминает пополнить очередь, когда остался один бриф. После доработки таймер учитывает последнюю успешную проверку, а ручную отметку не засчитывает как вливание. |
| Контекст | Исходники могут попасть и в пробу, и к исполнителю | Проба проверяет хеши и ограничения. Содержимое файлов в пределах бюджета получает исполнитель. |
| Выбор модели | Модель и глубина рассуждения в каждом вызове | Можно задать общий профиль для пробы и исполнителя. Явные параметры важнее профиля. |
| Доработки | Продолжение существующей задачи | Можно ограничить число возвратов каждой задачи в выбранной сессии. Смена базы не обнуляет счётчик. |
| Windows | Команды в синтаксисе shell | Команды для PowerShell и отдельная обработка запуска Codex CLI из настольного клиента. |
| Приёмка | Последовательный запуск команд | Совместимые проверки UI и Rust можно запускать параллельно. Незнакомые команды остаются последовательными. В Windows при параллельной работе с общим каталогом Cargo приёмку запускает только хост после выхода работника. Хосты ждут своей очереди только для общего каталога Cargo, до запуска таймера команды. |
| Рабочие копии | В каталоге Supervisor | Их можно вынести на другой диск, оставив базу на месте. |
| Обновления | Механизм обновлений из npm и синхронизация скилла при старте | Явная установка и обновление через Git. Старт MCP не перезаписывает ваш скилл. |

На экране **«Сводка»** видно, сколько задач приняли с первого раза, сколько вернули на доработку, как распределились токены и расчётные кредиты по моделям и дням. Это не остаток лимита подписки.

![Работа и расход по моделям](docs/screenshots/summary-ru-98f13f4d.png)

## Первая группа задач

Пример запроса для проекта, в котором уже есть тесты:

> Работай через Agent Supervisor. Раздели задачу максимум на три независимые части без пересечения файлов. До запуска подготовь все брифы и точные команды тестов. По мере готовности проверяй выполненные команды, изменения тестов и весь diff. Замечания возвращай тому же исполнителю. Принятые изменения влей локально и проверь общий сценарий. В удалённый репозиторий ничего не отправляй.

1. Ведущий проверяет базовый коммит, задаёт разрешённые файлы (`owned_paths`), контекст, команды и критерий приёмки. Сначала `preflight_worker`, затем `create_worker`.
2. Следите за пачкой через `wait_workers` или `poll_workers`. Исполнитель мог закончить, пока тесты ещё идут. Сверьте номер запуска и результаты в `get_worker`.
3. Проверьте `get_worker_diff`, запишите решение через `note_worker`. Для возврата используйте `resume_worker` с примером воспроизведения. После подтверждённого вливания `land_worker` освобождает чистую копию без опроса. Ветка, diff и журнал остаются доступны. Проверьте общий сценарий.
4. После перезапуска найдите существующие задачи через `find_works` и сверьте их ID. Не создавайте дубликаты. **«Готово» не значит «влито».**

## Профили и лимиты

Задайте один `SUPERVISOR_HOME` для MCP и доски. Оба файла необязательны и лежат в этом каталоге.

- [Пример model-policy.json](examples/rolling-queue/model-policy.example.json): укажите доступные вам модели и уровни рассуждения. Передавайте одинаковый `worker_profile` (`standard`, `complex`, `mechanical` или `economy`) при проверке среды и выдаче задачи.
- `session-limits.json`: `{"version":1,"maxReturns":{"demo":10}}` даёт каждой задаче сессии `demo` десять возвратов сверх первого запуска. Других сессий лимит не касается. При `session_returns_exhausted` ведущий разбирает результат вместо очередного повтора.

В [примерах очереди](examples/rolling-queue/README.md) есть команда чтения состояния, освобождение слота модели на время тестов и проверка отчёта ревью. Это компоненты для своего диспетчера, **не готовая автораздача**. Пустой или противоречивый отчёт не считается одобрением.

## Работники на DeepSeek

Любой работник может работать на API DeepSeek вместо ChatGPT, выбор — для каждого работника одной строкой `model`: в одной пачке часть на ChatGPT, часть на DeepSeek. Worktree, `owned_paths`, приёмка, вливание и доска остаются прежними, меняются только модель и счёт. Codex ходит в DeepSeek через свой механизм `model_providers`.

Провайдер отдельно тарифицирует запросы API. Проверьте [актуальные цены](https://api-docs.deepseek.com/quick_start/pricing/).

1. **Добавьте провайдера** в конфиг Codex, с которым работают работники (`$CODEX_HOME/config.toml`):
   ```toml
   [model_providers.deepseek]
   name = "DeepSeek"
   base_url = "https://api.deepseek.com"
   env_key = "DEEPSEEK_API_KEY"
   wire_api = "responses"
   ```
2. **Передайте ключ** через переменную окружения `DEEPSEEK_API_KEY` процесса MCP. Не записывайте его в историю команд и Git.
3. **Запускайте** с провайдером перед моделью:
   ```json
   { "model": "deepseek/deepseek-flash", "reasoning_effort": "high" }
   ```

Если есть `$CODEX_HOME/catalogs/deepseek.json`, форк передаёт его Codex как `model_catalog_json` только для запусков на DeepSeek: из него Codex знает окно контекста и уровни рассуждения модели. Любой другой провайдер из `model_providers` подключается так же: `<провайдер>/<модель>`.

## Инструменты

Пятнадцать по умолчанию; `facts`, `review` и `get_artifact` добавляются с `AGENT_SUPERVISOR_TOOLS=all`. Все аргументы: [справочник](docs/reference.en.md).

| Инструмент | Что делает |
|---|---|
| `preflight_worker` | Проверяет окружение короткой пробой до запуска настоящего работника |
| `create_worker` | Запускает работника на одну задачу в своей worktree: какие файлы менять, приёмка, модель, усилие |
| `resume_worker` | Возвращает замечания тому же исполнителю. Может обновить базу или передать текстовый конфликт в его рабочей копии |
| `cancel_worker` | Останавливает работника или его приёмку; worktree и правки остаются |
| `poll_workers` | Сжатая таблица всех работников, дальше только изменения с прошлого курсора |
| `wait_workers` | Ждёт, пока работники закончат, по умолчанию до 60 с |
| `get_worker` | Один работник: статус, отчёт, реально выполненные команды с кодами выхода, приёмка |
| `get_worker_diff` | Список файлов и патчи постранично. Без рабочей копии или её .git видны только коммиты. Такого diff недостаточно для вливания. |
| `ask_worker` | Вопрос в сторону — копии сессии работника только на чтение |
| `land_worker` | Вливает принятые изменения, распознаёт точное объединение коммитов и неизменённые файлы CRLF. Режим `manual_integration` учитывает уже перенесённые правки, в том числе в общем коммите, без повторного применения и подмены результатов тестов. |
| `verify_push` | Проверяет, что влитый коммит есть в удалённой ветке |
| `cleanup` | Планирует и удаляет worktree, которые можно удалить без потерь |
| `find_works` | Ищет работников сессии или по тексту |
| `describe_session` | Записывает название пачки, цель и приёмку по умолчанию |
| `note_worker` | Решение ведущего (escalated и прежний fable); review_ok — после завершения текущего запуска и успешной приёмки или явного освобождения от неё |

## Настройки

На Windows параметр `privateLibTarget: true` в политике кэша Cargo сессии запускает совместимые тесты библиотек прямо на выделенной линии. Нужны заранее подготовленные каталоги. [Ограничения и результаты](docs/reference.en.md#windows).

`rejectBlockedDelivery: true` в политике сессии: явный отказ при пустом списке изменений и дереве Git, совпадающем с базой, возвращает `blocked_no_changes` до сборки. Это отказ, не успешная проверка. Проверяющие без выходных файлов, продолжения и обязательное ревью идут обычным путём.

| Переменная | Что делает |
|---|---|
| `SUPERVISOR_HOME` | где лежат состояние, логи и worktree работников (по умолчанию `~/.agent-supervisor`) |
| `SUPERVISOR_WORKTREES_DIR` | каталог новых рабочих копий, сохраняется при создании работника |
| `SUPERVISOR_MANAGED_WORKTREES_DIRS` | доверенные абсолютные пути к прежним корням, разделитель как в PATH |
| `AGENT_SUPERVISOR_NO_AUTO_CLEANUP` | `1` отключает автоочистку, в том числе после вливания |
| `SUPERVISOR_UI_CHECKS` | `parallel` включает параллельную проверку только для совместимых наборов |
| `CODEX_HOME` | отдельный конфиг Codex для работников: свой вход, `AGENTS.md`, провайдеры моделей |
| `CODEX_BIN` | путь к Codex, если его нет в `PATH` |
| `AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS` | сколько дней хранить невлитые worktree |
| `SUPERVISOR_WEB_PORT` | порт доски (по умолчанию `7877`) |
| `AGENT_SUPERVISOR_RUNNER_<NAME>` | путь к раннеру, кроме встроенных `codex` и `claude` |

Из папки проекта выполните `node src/interface/bin/cli.js --help create_worker`, чтобы посмотреть параметры запуска.

## Чем это отличается от встроенных субагентов

Ведущий по-прежнему решает, кому поручить задачу и какие изменения принять. Supervisor запускает отдельные процессы CLI и сохраняет попытки, результаты тестов и коммиты в SQLite. Новый ведущий может найти исполнителей по ID сессии, проверить изменения и продолжить работу без истории исходного чата.

Для второго мнения подойдёт встроенный субагент. Supervisor полезен, когда нескольким исполнителям нужны отдельные наборы файлов, проверяемые результаты тестов и передача работы на ревью. Сам по себе он не будит ведущего и не принимает за него результаты.

## Где лежит состояние и как удалить

Всё хранится в `SUPERVISOR_HOME` (по умолчанию `~/.agent-supervisor`): `data/supervisor.sqlite` — учёт работников, `data/runs/<taskId>.jsonl` — сырой вывод Codex, `worktrees/<taskId>/` — рабочие копии. MCP-сервер и доска должны смотреть в одну папку.

Для отключения выберите команды для своих клиентов. Удаляйте глобальный пакет только если ставили его. Сохраните базу, рабочие деревья и локальные скиллы, пока не проверите невлитые изменения.

```bash
npm uninstall -g agent-supervisor-mcp
claude mcp remove -s user agent-supervisor
codex mcp remove agent-supervisor
```

## Если что-то не так

| Симптом | Причина | Что делать |
|---|---|---|
| Нет в `claude mcp list` | Сервер не зарегистрирован | `node src/interface/bin/setup.js` |
| Работник сразу `failed`, `spawn codex ENOENT` | Codex нет в `PATH` процесса | Задать `CODEX_BIN` |
| `codex only resolved to a shell shim` | Windows нашёл только `.cmd`, файлов пакета нет | Переустановить `@openai/codex` или указать `CODEX_BIN` на `codex.exe` |
| `Cannot find module 'node:sqlite'` | Node старше 22.13.0 | Обновить Node |
| Работник `lost` | Работника или его процесс убили | Прочитать события, затем `resume_worker` |
| Работник `timed_out` | Кончился бюджет времени, его остановили | Посмотреть, что осталось; `resume_worker` или `followup_of` с новыми `limits` |
| `git add` падает с `index.lock: Operation not permitted` | Песочница намеренно делает `.git` только для чтения | Пусть коммитит `land_worker` с `commit_message` |
| `owned_paths overlap with active worker(s)` | Два работника заняли одни пути | Разделить работу иначе или отменить того, кто их держит |
| `acceptance_stale` при вливании | Приёмка прошла на устаревшей основе | `resume_worker` с `rebase_onto: "HEAD"` |
| Доска пустая | У доски и MCP-сервера разные `SUPERVISOR_HOME` | Указать обоим одну папку |
| `port 7877 ... is already in use` | Доска уже запущена | Открыть её или сменить `SUPERVISOR_WEB_PORT` |

## Известные ограничения

- Worktree создаётся из коммита: незакоммиченных правок вашей рабочей копии в ней нет.
- Изолирована только рабочая папка. Временные каталоги, базы и порты общие.
- Страж блокирует прямую запись файлов, но это не песочница файловой системы: разрешённый скрипт может задеть что-то за пределами объявленных путей. Это ловит проверка диффа перед вливанием.
- Приёмка проверяет только то, что вы написали в `acceptance`. Остальное — на ведущем, который читает дифф.
- Тайм-аут MCP-инструмента у клиента — жёсткая стена, поэтому один вызов `wait_workers` не дождётся конца. Вызывайте снова.

## Документация

- [Справочник инструментов](docs/reference.en.md) · [Архитектура](docs/architecture.md) · [Как написать раннер](docs/runner.md)
- Исходный проект и его документация: [zriyox/agent-supervisor-mcp](https://github.com/zriyox/agent-supervisor-mcp), [agent-supervisor.zriyo.com](https://agent-supervisor.zriyo.com)

## Другие проекты [@timoncool](https://github.com/timoncool)

| Проект | Описание |
|---|---|
| [Ultimate Music Studio](https://github.com/timoncool/YuE2-Studio) | Создание песен на нескольких локальных движках с общей библиотекой. |
| [VideoSOS](https://github.com/timoncool/videosos) | Генерация медиа и монтаж видео на таймлайне в настольном приложении. |
| [ACE-Step Studio](https://github.com/timoncool/ACE-Step-Studio) | Отдельная музыкальная студия. Обновления движка выходят в Ultimate Music Studio. |

## Авторы

- **zriyo** — автор исходного [agent-supervisor-mcp](https://github.com/zriyox/agent-supervisor-mcp)
- **Nerual Dreming** — этот форк — [Telegram](https://t.me/nerual_dreming) | [neuro-cartel.com](https://neuro-cartel.com) | [ArtGeneration.me](https://artgeneration.me)

## Поддержать автора

Я создаю опенсорс софт и занимаюсь исследованиями в области ИИ. Большая часть всего, что я делаю, находится в открытом доступе. Ваши пожертвования позволяют мне создавать и исследовать больше, не отвлекаясь на поиск еды для продолжения существования =)

<!-- donate:start -->
<p>
<a href="https://app.lava.top/products/b2b5622d-76aa-4f3f-a551-863974877dc5/46fa7e6f-7a34-4c7c-b171-fab47d03eae0?currency=USD"><img src=".github/donate/ru-lava-button-0bfddc4f.svg" alt="Из любой страны, в том числе из Китая. Разовый донат · Ежемесячная поддержка. Visa · Mastercard · Apple Pay · PayPal · JCB · Diners Club · Discover · PIX · SEPA · iDEAL / Wero · Bancontact · MB WAY · «Мир» · СБП" width="450"></a>&nbsp;&nbsp;<a href="https://boosty.to/neuro_art"><img src=".github/donate/ru-boosty-button-48d10290.svg" alt="Из России, Беларуси и СНГ. Ежемесячная подписка. Visa / Mastercard из любой страны (USD, EUR) · карты РФ («Мир») · СБП · SberPay" width="370"></a>
</p>
<p>
<a href="https://github.com/timoncool/timoncool/blob/main/DONATE.ru.md"><b>Все способы поддержки с инструкциями</b></a> · <a href="https://timoncool.github.io/ACE-Step-Studio/donate.html">на сайте</a>
</p>
<!-- donate:end -->

## Star History

<a href="https://github.com/timoncool/agent-supervisor-mcp/stargazers">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="docs/stars-dark.svg" />
   <source media="(prefers-color-scheme: light)" srcset="docs/stars-light.svg" />
   <img alt="Star History Chart" src="docs/stars-light.svg" />
 </picture>
</a>

## Лицензия

[MIT](LICENSE) — © zriyo; изменения форка © Nerual Dreming, на тех же условиях.
