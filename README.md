# BINGO TG — вопросы для LQUIZ

Пакет из **213 вопросов** ЧГК, собранных из разборов Telegram-канала BINGO (`https://telegra.ph/…`,
ссылка на каждый разбор лежит в поле `sourceUrl`). Формат — банк LQUIZ, импортируется без правок.

```
questions/questions_BINGO_TG.json    213 вопросов, 264 КБ
```

Поля вопроса: `id`, `text`, `answer`, `commentary` (разбор + источники), `author`, `tournament`, `sourceUrl`.
Медиа в пакете нет — только текст и разборы.

## Как запустить игру с этими вопросами

Нужен Node.js 18+ (проверено на 24) и движок LQUIZ.

```bash
git clone https://github.com/DIMA508DVIII/LQUIZ.git ~/LQUIZ
cd ~/LQUIZ/improved

npm ci --include=dev
START_DECK_DIR="$HOME/LQUIZ/publish/questions" npm start
```

`START_DECK_DIR` указывает на эту папку: при первом старте `scripts/start.mjs` импортирует
`questions_BINGO_TG.json` в базу и запускает сервер. Имя файла обязано начинаться с `questions`
(импортёр берёт только `questions*.json`) — переименование в `BINGO_TG.json` оставит банк пустым.

Повторные запуски импорт не дублируют: ключ вопроса — sha1 нормализованного текста.
Если зависимости ставили без dev-пакетов (`npm ci` в `NODE_ENV=production`), импорт всё равно
пройдёт: `scripts/start.mjs` возьмёт `tsx` через `npx`.

Вручную, если нужен контроль:

```bash
cd ~/LQUIZ/improved
npm run build
npx tsx src/import_bank.ts "$HOME/LQUIZ/publish/questions"
npm start
```

## Адреса

| Что | Адрес |
|---|---|
| клиент команды | `http://localhost:3000/?gameId=GM1&team=ИмяКоманды` |
| админ-панель | `http://localhost:3000/dashboard?admin_token=<ADMIN_TOKEN>` |
| статус | `http://localhost:3000/status` |

Токен админки печатается при старте. Партия по умолчанию — 36 вопросов по 30 секунд;
порт, число вопросов и таймеры задаются аргументами (`node dist/index.js 9080 0.0.0.0 12 20000 …`)
или переменными окружения — см. `improved/README.md` в движке.

## Права

Вопросы — из открытых разборов турниров и канала BINGO; права принадлежат авторам и
редакторам пакетов. Автор каждого вопроса указан в поле `author`, ссылка на разбор — в `sourceUrl`.

## Выгрузка в отдельный репозиторий

Папка подготовлена как самостоятельный репозиторий: в неё не попадают служебные JSON движка
(`bingo_raw/`, статьи, реалии, разметка медиа).

```bash
cd ~/LQUIZ
git subtree split -P publish -b publish-out
git remote add questions https://github.com/<аккаунт>/<репозиторий>.git
git push questions publish-out:main
```
