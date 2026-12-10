#!/usr/bin/env node
'use strict';

// Экспорт библиотеки аккаунта в all_owned_apps.txt (appid + название).
// Собирает appid из лицензий аккаунта напрямую, БЕЗ PICS cache.
// После входа ждёт список лицензий (приходит асинхронно после loggedOn).
// Если список не пришёл — завершается с ошибкой и НЕ трогает файл.
// При eresult 34 (сессию заменил другой скрипт конвейера) и сетевых
// сбоях посреди прогона — переподключение до 3 попыток вместо выхода.
// Запуск: node owned_export.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'token_owned_export.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}
const OUT_FILE = path.join(DIR, 'all_owned_apps.txt');

const config = JSON.parse(
    fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
);

if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);

const sleep = ms => new Promise(r => setTimeout(r, ms));

// PICS cache не включаем — он вызывал длительное зависание.
const user = new SteamUser({
    dataDirectory: path.join(DATA, 'owned_export'),
    renewRefreshTokens: true
});

user.on('refreshToken', token => {
    fs.writeFileSync(TOKEN_FILE, token);

    console.log('Refresh token сохранён.');
});

const askCode = question => new Promise(resolve => {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    rl.question(question, answer => {
        rl.close();
        resolve(answer.trim());
    });
});

const withTimeout = (promise, ms, label) => {
    let timer;

    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${label}: таймаут ${ms} мс`)),
            ms
        );
    });

    return Promise.race([promise, timeout]).finally(() => {
        clearTimeout(timer);
    });
};

const chunk = (arr, n) => {
    const out = [];

    for (let i = 0; i < arr.length; i += n) {
        out.push(arr.slice(i, i + n));
    }

    return out;
};

const pinfo = (apps, packages) => new Promise((res, rej) =>
    user.getProductInfo(apps, packages, (err, a, p) => {
        if (err) return rej(err);

        res({
            apps: a || {},
            packages: p || {}
        });
    })
);

// Вытаскиваем appids из объекта пакета, каким его отдаёт getProductInfo.
const appidsOfPackage = obj => {
    if (!obj) return [];

    const src = obj.packageinfo || obj;

    return src.appids ?? src.appIds ?? [];
};

const hasContent = obj => !!(obj && (obj.packageinfo || obj.appids));

// У лицензии в разных версиях steam-user поле пакета называется по-разному.
const packageOfLicense = lic => {
    if (!lic || typeof lic !== 'object') return NaN;

    const direct = lic.package_id ?? lic.packageID ?? lic.package;

    let value = Number(direct);

    if (Number.isInteger(value) && value > 0) {
        return value;
    }

    if (lic.license && typeof lic.license === 'object') {
        value = Number(
            lic.license.package_id ??
            lic.license.packageID ??
            lic.license.package
        );

        if (Number.isInteger(value) && value > 0) {
            return value;
        }
    }

    return NaN;
};

// Ждём, пока Steam пришлёт список лицензий.
const waitForLicenses = async (maxMs = 90000) => {
    const started = Date.now();

    while (Date.now() - started < maxMs) {
        if ((user.licenses || []).length > 0) {
            return true;
        }

        await sleep(500);
    }

    return false;
};

// Собираем все appid, принадлежащие аккаунту, из его лицензий.
const collectOwnedApps = async () => {
    const licenses = user.licenses || [];

    const subids = [...new Set(licenses.map(packageOfLicense))]
        .filter(id => Number.isInteger(id) && id > 0);

    console.log(
        `Лицензий у аккаунта: ${licenses.length} (уникальных пакетов: ${subids.length}).`
    );

    if (!subids.length) {
        // Показываем структуру первой лицензии — так увидим, где прячется пакет.
        console.log(
            'Не удалось извлечь пакеты из лицензий. Образец первой лицензии:',
            JSON.stringify(licenses[0]).slice(0, 500)
        );

        return new Set();
    }

    const owned = new Set();

    for (const part of chunk(subids, 500)) {
        let { packages } = await withTimeout(
            pinfo([], part),
            120000,
            'pinfo пакетов'
        );

        const noInfoIds = part.filter(
            id => !hasContent(packages[id])
        );

        if (noInfoIds.length) {
            try {
                const pkgTokens = await withTimeout(
                    new Promise((res, rej) =>
                        user.getProductAccessToken(
                            [],
                            noInfoIds,
                            (err, appT, pkgT) =>
                                err ? rej(err) : res(pkgT || {})
                        )
                    ),
                    60000,
                    'getProductAccessToken'
                );

                if (Object.keys(pkgTokens).length) {
                    const second = await withTimeout(
                        pinfo([], noInfoIds),
                        60000,
                        'повторный pinfo'
                    );

                    packages = { ...packages, ...second.packages };
                }
            } catch (e) {
                console.warn(
                    `Не удалось получить токены для ${noInfoIds.length} пакетов: ${e.message}`
                );
            }
        }

        for (const id of part) {
            appidsOfPackage(packages[id]).forEach(
                a => owned.add(Number(a))
            );
        }

        const processed = Math.min(
            subids.indexOf(part[part.length - 1]) + 1,
            subids.length
        );

        console.log(
            `Собрано appid из пакетов: ${owned.size} (обработано пакетов ${processed}/${subids.length}).`
        );
    }

    return owned;
};

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error(
            'Нужен код Steam Guard, но запущено без терминала. Запустите owned_export.js вручную.'
        );

        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

// Переподключение: при eresult 34 (сессию заменил другой скрипт
// конвейера) и сетевых сбоях посреди прогона — не умирать, а переждать
// и зайти повторно по своему токену. all_owned_apps.txt пишется одной
// записью в самом конце, прерванный прогон его не трогает, поэтому
// переподключение безопасно в любой точке прогона.
const MAX_RECONNECTS = 3;
const RECONNECT_WAIT_MS = 60 * 1000;

let reconnectAttempts = 0;
let reconnecting = false;
let runId = 0;

// Вход: токен — молча, иначе пароль в терминале (используется и при
// первом запуске, и при переподключении).
const logOn = () => {
    if (fs.existsSync(TOKEN_FILE)) {
        console.log('Вхожу по сохранённому refresh token...');

        user.logOn({
            refreshToken: fs.readFileSync(TOKEN_FILE, 'utf8').trim()
        });
    } else if (process.stdin.isTTY) {
        console.log(`Вход в аккаунт ${config.username}`);

        askCode('Пароль Steam: ').then(password =>
            user.logOn({
                accountName: config.username,
                password
            })
        );
    } else {
        console.error(
            'Токена нет, а запуск без терминала — ввести пароль некому. Запустите node owned_export.js вручную.'
        );

        process.exit(1);
    }
};

const scheduleReconnect = async reason => {
    if (reconnecting) return;

    reconnecting = true;
    reconnectAttempts += 1;

    if (reconnectAttempts > MAX_RECONNECTS) {
        console.error(
            `Переподключений исчерпано (${MAX_RECONNECTS}). ` +
            'Существующий all_owned_apps.txt не тронут.'
        );

        user.logOff();
        process.exit(1);
    }

    console.log(
        `${reason} Пауза ${RECONNECT_WAIT_MS / 1000} с, ` +
        `повторный вход (попытка ${reconnectAttempts}/${MAX_RECONNECTS}).`
    );

    await sleep(RECONNECT_WAIT_MS);

    try {
        user.logOff();
    } catch {
        // Уже отключён.
    }

    reconnecting = false;
    logOn();
};

user.on('error', err => {
    console.error(
        'Ошибка:',
        err.message,
        '| eresult:',
        err.eresult
    );

    if (
        fs.existsSync(TOKEN_FILE) &&
        err.eresult === 5
    ) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node owned_export.js вручную — скрипт запросит пароль и код.'
        );
    }

    if (err.eresult === 34) {
        scheduleReconnect('Сессию заменил другой вход (eresult 34).');

        return;
    }

    process.exit(1);
});

user.on('loggedOn', async () => {
    // Поколение прогона: у каждого входа свой номер. Затухающий промис
    // старого прогона (таймаут pinfo после замены сессии) не должен
    // запускать ещё одно переподключение поверх нового входа.
    const myRun = ++runId;

    try {
        console.log('Вход выполнен.');
        console.log('Жду список лицензий от Steam...');

        const got = await waitForLicenses();

        if (!got) {
            console.error(
                'Steam не прислал список лицензий за 90 секунд. Существующий all_owned_apps.txt не тронут.'
            );

            user.logOff();
            process.exit(1);
        }

        const owned = await collectOwnedApps();

        console.log(`Приложений в библиотеке: ${owned.size}`);

        if (!owned.size) {
            console.error(
                'Получен пустой список приложений. Существующий all_owned_apps.txt не тронут.'
            );

            user.logOff();
            process.exit(1);
        }

        const appids = [...owned].sort((a, b) => a - b);

        console.log('Получаю названия приложений...');

        const names = new Map();

        for (const part of chunk(appids, 500)) {
            const { apps } = await withTimeout(
                pinfo(part, []),
                120000,
                'pinfo названий'
            );

            for (const [id, o] of Object.entries(apps)) {
                if (!o) continue;

                names.set(
                    Number(id),
                    (o.appinfo && o.appinfo.common && o.appinfo.common.name) ||
                    o.name ||
                    ''
                );
            }

            console.log(
                `Получены названия ${names.size}/${appids.length}...`
            );
        }

        const lines = appids.map(
            id => `${id}\t${names.get(id) || 'Unknown'}`
        );

        fs.writeFileSync(OUT_FILE, lines.join('\n') + '\n');

        console.log(
            `Сохранено: ${OUT_FILE} (${lines.length} строк).`
        );
        console.log('Готово, выходим.');

        user.logOff();
        process.exit(0);
    } catch (err) {
        if (reconnecting || myRun !== runId) {
            // Прогон уже остановлен переподключением (или это затухающий
            // промис старого прогона) — перезапуск сделает новый loggedOn.
            return;
        }

        console.error('Не удалось:', err.message);

        const text = String((err && err.message) || '');

        if (
            err.eresult === 34 ||
            /timeout|таймаут|ETIMEDOUT|ECONNRESET|EPIPE|ECONNREFUSED|NotLoggedOn|NoConnection|сессия/i.test(text)
        ) {
            scheduleReconnect('Сбой соединения во время прогона.');
        } else {
            process.exit(1);
        }
    }
});

// Первый вход: токен — молча, иначе пароль в терминале.
logOn();
