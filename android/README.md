# LQUIZ — Android-приложения (ветка `mobile`)

В `android/` два приложения:

- **`app/`** — клиент команды (WebView вокруг `client.html`).
- **`host/`** — игровой сервер на телефоне (встроенный Node.js, Fastify и
  `node:sqlite` вместо `better-sqlite3`), раздаёт тот же API и клиент по
  Wi-Fi/hotspot. Боты не запускаются (`BOT=0`).

> В публичной копии (`publish/`) движок лежит в корне (`src/`, `questions/questions_BINGO_TG.json`),
> а не в `improved/`; `host/build_server.mjs` и `host/build_runtime.sh` поддерживают оба варианта.
> В публичной сборке в APK-хост попадает только пакет BINGO TG (213 вопросов с ответами, без медиа).

---

# Клиент команды (`android/app`)

Нативная обёртка вокруг `client.html` движка LQUIZ: приложение только показывает
веб-клиент с сервера в локальной сети. Ботов не содержит и не запускает — бот
LQUIZ (`BOT=1`) остаётся опцией сервера.

## Что внутри

- Один экран настроек: **адрес сервера** (`http://192.168.x.x:3000`), **комната**
  (`GAME_ID`, по умолчанию `GM1`), **название команды** — значения запоминаются.
- Кнопка «Подключиться» открывает `http://<сервер>/?gameId=<комната>&team=<команда>` —
  тот же клиент, что и в браузере (длинный опрос `/poll`, без WebSocket).
- Кнопка «🌐 Открыть в браузере» открывает тот же URL (с `gameId` и `team`) в
  системном браузере телефона.
- Кнопка «📋 Вставить ссылку из буфера» разбирает скопированную ссылку
  `http://<сервер>/?gameId=<комната>&team=<команда>` и заполняет поля адреса,
  комнаты и команды (ходит по QR/ссылке из админки или чата).
- `WebView`: JavaScript, DOM storage, без зума; экран не гаснет во время раунда;
  портретная ориентация; «Назад» возвращает к настройкам (повторный «Назад» — выход).
- Разрешён HTTP в локальной сети (`usesCleartextTraffic="true"`), запрос только
  `android.permission.INTERNET`.
- Никаких внешних зависимостей (только Android SDK), APK ~2 МБ.

## Сборка (WSL / Linux)

Нужны полный JDK 17+ (с `jlink` — подойдёт `openjdk-21-jdk-headless`; JRE без `jlink` даёт
ошибку `JdkImageTransform: jlink executable ... does not exist`) и Android SDK (в этой среде
стоят в `/opt/android-sdk` и `/opt/gradle`):

```bash
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME=/opt/android-sdk
cd android
gradle assembleDebug          # или ./gradlew assembleDebug
# → app/build/outputs/apk/debug/app-debug.apk
```

`local.properties` с `sdk.dir=...` не нужен, если задан `ANDROID_HOME`.

## Установка на телефон

```bash
# из WSL через adb.exe с Windows (пример пути):
ADB="/mnt/c/Users/emedm.DESKTOP-3UKIGUT/Desktop/platform-tools/adb.exe"
"$ADB" install -r android/app/build/outputs/apk/debug/app-debug.apk
# либо скопировать APK на телефон и открыть (разрешить установку из неизвестных источников)
```

Телефон и ПК должны быть в одной Wi-Fi-сети; на ПК сервер LQUIZ слушает порт 3000
и порт должен быть разрешён в брандмауэре Windows. В приложении укажите адрес вида
`http://192.168.1.50:3000` (схему `http://` можно не писать — добавится сама).

## Release-подпись

`release`-сборка сейчас подписана debug-ключом (чтобы `assembleRelease` давал
устанавливаемый APK). Для постоянного ключа:

```bash
keytool -genkeypair -keystore lquiz-release.jks -alias lquiz -keyalg RSA -keysize 2048 -validity 10000
```

и прописать `signingConfigs.release` в `app/build.gradle` (файл `*.jks` в git не класть).


---

# Сервер на телефоне (`android/host`)

APK-хост запускает движок LQUIZ (`improved/`; в публичной копии — корень
репозитория) целиком на Android-телефоне: клиенты и браузеры подключаются к
нему по Wi-Fi или к hotspot телефона.

## Как это устроено

- `improved/src` собирается esbuild в один файл `server.mjs` (`host/build_server.mjs`);
  `better-sqlite3` подменяется шимом `host/runtime/better_sqlite3_shim.cjs` поверх
  встроенного `node:sqlite` (тот же API: `prepare/run/get/all`, `pragma`,
  `transaction`; совместимость проверена полным `npm run check` в improved).
- Встроенный Node.js — Termux-сборка `nodejs-lts 24.24.0` под `arm64-v8a` вместе
  с её `.so` (libicu, openssl, libsqlite3, libcares, zlib, libc++_shared).
  Библиотеки переименованы в `lib*.so` и пропатчены `patchelf` (SONAME/NEEDED);
  Node лежит как `liblquiznode.so` и запускается процессом из `nativeLibraryDir`.
- В assets APK лежат: `server.mjs`, `client.html`, рабочая БД банка
  `hermes_chgk.db` (копируется один раз при первом запуске; результаты игр не
  затираются) и медиа играбельных вопросов (`qstns/images`, `qstns/qsns_pics`;
  в рабочем банке 12 файлов, в публичной копии BINGO TG медиа нет). Если
  рабочей БД нет (публичная копия), `build_runtime.sh` собирает её из
  `questions/` (`questions_BINGO_TG.json`) через `import_bank.ts`.
- Сервис `ServerService` — foreground (тип `dataSync`) с wake-lock и Wi-Fi lock,
  чтобы сервер не уснул при выключенном экране.
- **Важно для OnePlus/OxygenOS:** система `OplusHansManager` замораживает
  приложение при выключенном экране (`scene: LcdOff`) и даже под другим
  приложением (`scene: LcdOn`) — несмотря на foreground-сервис и wake-lock;
  whitelist «не оптимизировать батарею» (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`,
  кнопка «🔋 Разрешить работу в фоне») заморозку **не отменяет** (проверено:
  экран off → cgroup `/frozen`, node в состоянии `D`, `/status` не отвечает;
  после разблокировки снова 200). Надёжно работает только режим, когда
  приложение-хост остаётся foreground: MainActivity или встроенная AdminActivity
  держат экран включённым и сервер отвечает (проверено: 75 с без касаний →
  `/thaw`, `/status` 200). Поэтому админка открывается **внутри приложения**
  (`AdminActivity` с WebView, кнопка «Открыть админку (в приложении)»), а не в
  Chrome; для длинной партии держите хост-приложение на экране (зарядка) или
  откройте админку с ПК. Не блокируйте телефон кнопкой питания.
- Экран приложения: порт, число вопросов, **время раунда («Раунд, с», 5–600,
  по умолчанию 30; уходит в `ROUND_TIME_MS` = секунды×1000)**, комната
  (`GAME_ID`), токен админки
  (генерируется случайно при первом запуске), **поле «JSON (memojson)»** —
  многострочное поле для вставки JSON вопросов (`[{text, answer, commentary}]`
  или `{"questions":[...]}`); при старте сервера JSON записывается в
  `filesDir/host/server/questions_memojson.json` и импортируется в банк как
  пакет **`memojson`** (старое содержимое пакета заменяется; ошибки JSON не
  валят сервер, а пишутся в лог). После старта выберите `memojson` в списке
  пакетов админки; кнопка Старт/Стоп, адреса для
  игроков и ссылка `/?gameId=…`, QR-код для подключения, раздел «Комнаты
  (старт и остановка)» — список комнат в памяти с кнопками «Старт»/«Стоп»
  для каждой и кнопка «▶ Начать игру в комнате из поля выше», кнопка
  «Открыть админку (в приложении)» (AdminActivity с WebView, `/dashboard?admin_token=…`;
  не уводит хост в фон) и лог сервера.

## Сборка

```bash
# из корня LQUIZ; нужны node, sqlite3, patchelf, dpkg-deb, curl, JDK 17+, Android SDK
bash android/host/build_runtime.sh      # скачает Termux Node и соберёт assets/jniLibs (~95 МБ)
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME=/opt/android-sdk
cd android && ./gradlew :host:assembleRelease   # → host/build/outputs/apk/release/host-release.apk (~38 МБ)
```

`build_runtime.sh` идемпотентен: кэш deb-пакетов в `android/host/.cache/`,
сгенерированные `src/main/assets` и `src/main/jniLibs` в git не попадают.

## Использование

1. Установи `lquiz-server-1.0.apk` (и клиентский `lquiz-1.0.apk` на телефоны игроков).
2. На телефоне-хосте включи Wi-Fi (или точку доступа) и нажми «Запустить сервер».
   В приложении появятся адреса вида `http://192.168.x.x:3000/` и комната.
3. Игроки подключаются по QR-коду с экрана хоста/дашборда (откроется браузер и
   спросит название команды) или в клиентском приложении вводят адрес и комнату
   / вставляют скопированную ссылку кнопкой «📋 Вставить ссылку из буфера».
4. Админка: кнопка в приложении или `http://IP:3000/dashboard?admin_token=TOKEN`
   с любого устройства сети. В ней — таблица комнат (кто опрашивает, готовые
   команды, кнопка «Остановить») и QR/ссылка для подключения.
5. Игра запускается из админки, из приложения-хоста («▶ Начать игру в комнате из
   поля выше», кнопки «Старт» у комнаты) или `POST /start {gameId, token}`.
   Остановить/сбросить комнату можно из админки, на экране хоста или
   `POST /admin/stop-room` — клиенты получат `ROOM_STOPPED` и вернутся в лобби;
   брошенные комнаты без игроков сервер останавливает сам через 5 минут.
6. Свой JSON-пакет: вставь JSON в поле «JSON (memojson)» на экране хоста и
   запусти сервер (при необходимости перезапусти после замены JSON). В админке
   в списке пакетов появится `memojson — N играбельных`; выбери его и нажми
   «Начать игру». Пакет пересобирается при каждом старте сервера из поля
   (старые вопросы `memojson` заменяются); поле сохраняется в настройках
   приложения.

На телефоне-хосте те же адреса доступны как `http://127.0.0.1:3000`.
Токен админки сервер приводит к верхнему регистру — приложение сохраняет его в
верхнем регистре.
