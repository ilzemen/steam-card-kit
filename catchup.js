#!/usr/bin/env node
'use strict';

// Догонялка: активирует бесплатные пакеты из package_list.txt.
// Один запуск = проверка партии до 2000 пакетов и до 50 активаций.
// Демки и уже имеющиеся в библиотеке игры не активируются.
//
// dataDirectory у скрипта собственный (data/catchup): уникальный machineID
// исключает LogonSessionReplaced при параллельных запусках freepackages/
// promo_claim на том же аккаунте. При eresult 34 (если сессию всё же
// заменили) скрипт завершается чисто — прогресс сохранён в catchup.json.
//
// Lock: в файл пишется PID; при следующем запуске процесс под ним
// проверяется через process.kill(pid, 0). Lock от мёртвого процесса
// (kill -9, обрыв SSH) удаляется автоматически.
//
// ВАЖНО: enablePicsCache не включаем — он вызывал длительное зависание.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');
const https = require('https');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
// Собственная папка steam-user: уникальный machineID, чтобы сессия
// не конфликтовала с freepackages/promo_claim на том же аккаунте.
const USER_DATA = path.join(DATA, 'catchup');
const TOKEN_FILE = path.join(DATA, 'token_catchup.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}
const SEEN_FILE = path.join(DATA, 'seen.json');
const LIST_FILE = path.join(DIR, 'package_list.txt');
const CATCHUP_FILE = path.join(DATA, 'catchup.json');
const OWNED_FILE = path.join(DIR, 'all_owned_apps.txt');
const LOCK_FILE = path.join(DATA, 'catchup.lock');
const LOCK_FRESH_MS = 2 * 60 * 60 * 1000;

const config = JSON.parse(
    fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
);

if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);
if (!fs.existsSync(USER_DATA)) fs.mkdirSync(USER_DATA, { recursive: true });

// Lock с проверкой живости процесса: блокирует только живой свежий
// прогон; lock от умершего процесса удаляется без ручного вмешательства.
let lockAlive = false;

if (fs.existsSync(LOCK_FILE)) {
    const lockPid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());

    if (Number.isInteger(lockPid) && lockPid > 0) {
        try {
            process.kill(lockPid, 0);
            lockAlive = true;
        } catch (error) {
            // ESRCH — процесса нет, lock мёртв; EPERM — процесс есть,
            // но не наш, на всякий случай считаем живым.
            lockAlive = error.code === 'EPERM';
        }
    }
}

if (lockAlive) {
    const lockAge = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;

    if (lockAge < LOCK_FRESH_MS) {
        console.log('catchup уже запущен: живой lock. Выходим.');
        process.exit(0);
    }

    console.log(
        'Lock указывает на живой процесс, но старше 2 часов — ' +
        'вероятно, PID переиспользован. Продолжаю.'
    );
} else if (fs.existsSync(LOCK_FILE)) {
    console.log('Lock от мёртвого процесса — удаляю и продолжаю.');

    try {
        fs.unlinkSync(LOCK_FILE);
    } catch {
        // Не критично.
    }
}

fs.writeFileSync(LOCK_FILE, String(process.pid));

process.on('exit', () => {
    try {
        fs.unlinkSync(LOCK_FILE);
    } catch {
        // Уже удалён.
    }
});

const readJSON = (f, def) => {
    try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
        return def;
    }
};

const writeJSON = (f, v) =>
    fs.writeFileSync(f, JSON.stringify(v, null, 2));

const seen = readJSON(SEEN_FILE, {
    apps: [],
    packages: []
});

const progress = readJSON(CATCHUP_FILE, {
    done: []
});

const doneSet = new Set(progress.done);

const user = new SteamUser({
    dataDirectory: USER_DATA,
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

        const appList = Object.entries(a || {}).map(([id, o]) => {
            if (!o) {
                return {
                    appid: Number(id),
                    noInfo: true
                };
            }

            if (o.appinfo) {
                return {
                    ...o.appinfo,
                    appid: Number(
                        o.appid ?? o.appinfo.appid ?? id
                    )
                };
            }

            if (
                o.name !== undefined ||
                (o.common && o.common.name !== undefined)
            ) {
                return {
                    ...o,
                    appid: Number(o.appid ?? id)
                };
            }

            return {
                appid: Number(o.appid ?? id),
                noInfo: true
            };
        });

        const pkgList = Object.entries(p || {}).map(([id, o]) => {
            if (!o) {
                return {
                    packageid: Number(id),
                    noInfo: true
                };
            }

            if (o.packageinfo) {
                return {
                    ...o.packageinfo,
                    packageid: Number(
                        o.packageid ?? o.packageinfo.packageid ?? id
                    )
                };
            }

            if (
                o.billingtype !== undefined ||
                o.billingType !== undefined
            ) {
                return {
                    ...o,
                    packageid: Number(o.packageid ?? id)
                };
            }

            return {
                packageid: Number(o.packageid ?? id),
                noInfo: true
            };
        });

        res({
            apps: appList,
            packages: pkgList
        });
    })
);

const checkPackages = async subids => {
    let { packages } = await pinfo([], subids);

    const noInfoIds = packages
        .filter(p => p.noInfo)
        .map(p => p.packageid);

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

                const fixed = new Map(
                    second.packages.map(p => [
                        p.packageid,
                        p
                    ])
                );

                packages = packages.map(p =>
                    p.noInfo && fixed.has(p.packageid)
                        ? fixed.get(p.packageid)
                        : p
                );
            }
        } catch (e) {
            console.warn(
                `Не удалось получить токены для ${noInfoIds.length} пакетов: ${e.message}`
            );
        }
    }

    return packages;
};

function downloadList(url) {
    return new Promise((res, rej) => {
        https.get(url, r => {
            if (r.statusCode !== 200) {
                return rej(new Error('HTTP ' + r.statusCode));
            }

            let body = '';

            r.on('data', d => body += d);
            r.on('end', () => res(body));
        }).on('error', rej);
    });
}

// Собираем набор appid, которые уже есть у аккаунта:
// из файла-снимка all_owned_apps.txt и из живых данных Steam.
const buildOwnedSet = () => {
    const owned = new Set();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\b/);

            if (m) owned.add(Number(m[1]));
        }
    } catch { /* файла нет — работаем только по данным Steam */ }

    try {
        const live = user.getOwnedApps();

        if (Array.isArray(live) && live.length) {
            live.forEach(a => owned.add(Number(a)));
        }
    } catch { /* метод недоступен — остаётся только файл */ }

    return owned;
};

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error(
            'Нужен код Steam Guard, но запущено без терминала. Запустите catchup.js вручную.'
        );

        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

user.on('error', err => {
    // LogonSessionReplaced: сессию забрал другой вход в тот же аккаунт.
    // Прогон catchup целиком сидит на сокете сессии (getProductInfo,
    // requestFreeLicense), продолжить по cookies нельзя — завершаемся
    // чисто: токен не трогаем, прогресс в catchup.json сохранён,
    // следующий запуск продолжит с того же места.
    if (err.eresult === 34) {
        console.log(
            'Сессию Steam заменил другой вход; завершаюсь — ' +
            'прогресс сохранён, продолжит следующий запуск.'
        );

        process.exit(0);
    }

    console.error(
        'Ошибка:',
        err.message,
        '| eresult:',
        err.eresult
    );

    // Токен удаляем только при неверном пароле / невалидном токене.
    if (
        fs.existsSync(TOKEN_FILE) &&
        err.eresult === 5
    ) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node catchup.js вручную — скрипт запросит пароль и код.'
        );
    }

    process.exit(1);
});

user.on('loggedOn', async () => {
    try {
        const owned = buildOwnedSet();

        console.log(
            `Известно принадлежащих аккаунту приложений: ${owned.size}`
        );

        console.log('Этап 1: получение списка пакетов...');

        let listText;

        try {
            listText = await withTimeout(
                downloadList(
                    'https://raw.githubusercontent.com/louisa-uno/claim-free-steam-packages/main/package_list.txt'
                ),
                30000,
                'скачивание package_list.txt'
            );

            fs.writeFileSync(LIST_FILE, listText);
            console.log('Список обновлён с GitHub.');
        } catch (e) {
            if (fs.existsSync(LIST_FILE)) {
                listText = fs.readFileSync(LIST_FILE, 'utf8');

                console.log(
                    `GitHub недоступен (${e.message}), беру локальный package_list.txt.`
                );
            } else {
                throw new Error(
                    'Нет ни списка с GitHub, ни локального package_list.txt'
                );
            }
        }

        const allSubids = (listText.match(/\d+/g) || [])
            .map(Number);

        const queue = allSubids.filter(
            id => !doneSet.has(id) && !seen.packages.includes(id)
        );

        console.log(
            `В списке ${allSubids.length} пакетов, осталось обработать ${queue.length}.`
        );

        if (!queue.length) {
            console.log('Всё из списка уже обработано. Готово.');

            user.logOff();
            process.exit(0);
        }

        console.log('Этап 2: проверка партии пакетов...');

        const batch = queue.slice(0, 2000);
        const freeMap = new Map();
        let noInfoCount = 0;

        for (const part of chunk(batch, 500)) {
            console.log(
                `Проверяю пакеты ${part[0]}-${part[part.length - 1]}...`
            );

            const packages = await withTimeout(
                checkPackages(part),
                120000,
                'проверка пакетов'
            );

            for (const pkg of packages) {
                if (pkg.noInfo) {
                    noInfoCount++;
                    continue;
                }

                const bt =
                    pkg.billingtype ?? pkg.billingType;

                if (bt === 10 || bt === 12) {
                    freeMap.set(
                        pkg.packageid,
                        pkg.appids ?? []
                    );
                }
            }
        }

        console.log(
            `Из проверенных бесплатных: ${freeMap.size}, без токена: ${noInfoCount}`
        );

        console.log('Этап 3: отбор демо...');

        const demoApps = new Set();
        const allAppids = new Set();

        for (const apps of freeMap.values()) {
            apps.forEach(a => allAppids.add(a));
        }

        let candidates = [...allAppids].filter(
            id => !seen.apps.includes(id)
        );

        if (candidates.length) {
            console.log(
                `Проверяю типы ${candidates.length} appid...`
            );

            const { apps: appInfos } = await withTimeout(
                pinfo(candidates, []),
                120000,
                'pinfo для appid'
            );

            for (const info of appInfos) {
                if (info.noInfo) continue;

                const type = (
                    (info.common && info.common.type) ||
                    info.type ||
                    ''
                ).toLowerCase();

                if (type === 'demo') {
                    demoApps.add(Number(info.appid));
                }
            }

            candidates = candidates.filter(
                id => !demoApps.has(id)
            );
        }

        // Уже имеющиеся в библиотеке не запрашиваем — квоту на них не тратим.
        const beforeOwned = candidates.length;

        candidates = candidates.filter(id => !owned.has(id));

        console.log(`Демок пропущено: ${demoApps.size}`);
        console.log(
            `Уже в библиотеке, пропущено: ${beforeOwned - candidates.length}`
        );
        console.log(
            `Кандидатов на активацию: ${candidates.length}`
        );

        console.log('Этап 4: активация appid...');

        const toActivate = candidates.slice(0, 50);

        if (toActivate.length) {
            console.log(
                `Запрашиваю free license для ${toActivate.length} appid...`
            );

            const granted = await withTimeout(
                new Promise((res, rej) =>
                    user.requestFreeLicense(
                        toActivate,
                        (err, packages, apps) =>
                            err
                                ? rej(err)
                                : res({
                                    packages: packages || [],
                                    apps: apps || []
                                })
                    )
                ),
                120000,
                'requestFreeLicense'
            );

            const grantedApps = new Set(granted.apps);
            const notGranted = toActivate.filter(
                id => !grantedApps.has(id)
            );

            console.log(
                `Запрошено appid: ${toActivate.length}`
            );
            console.log(
                `Реально выдано appid: ${granted.apps.length}`
            );
            console.log(
                `Выдано пакетов: ${granted.packages.length}`
            );
            console.log(
                `Не выдано в этом запуске: ${notGranted.length}`
            );

            if (notGranted.length) {
                console.log(
                    'Не выданы (недоступны или не требуют выдачи):',
                    notGranted.join(', ')
                );
            }

            if (granted.apps.length) {
                console.log(
                    'Получаю названия выданных appid...'
                );

                const { apps: namedApps } = await withTimeout(
                    pinfo(granted.apps, []),
                    60000,
                    'pinfo для выданных appid'
                );

                for (const app of namedApps) {
                    const name =
                        (app.common && app.common.name) ||
                        app.name;

                    const type = (
                        (app.common && app.common.type) ||
                        app.type ||
                        'unknown'
                    ).toLowerCase();

                    if (name) {
                        console.log(
                            `  + ${name} [${type}]`
                        );
                    } else {
                        console.log(
                            `  + (appid ${app.appid}) [${type}]`,
                            JSON.stringify(app).slice(0, 300)
                        );
                    }
                }
            }

            // Все запрошенные appid считаем обработанными:
            // выданные Steam — успешно, невыданные — недоступные
            // или не подлежащие повторной выдаче.
            seen.apps.push(...granted.apps);
        } else {
            console.log(
                'Новых приложений для активации нет.'
            );
        }

        console.log('Этап 5: обновление прогресса...');

        // Приложения из библиотеки тоже считаем обработанными,
        // чтобы пакеты с ними закрывались и не возвращались в очередь.
        const processedApps = new Set([...owned, ...seen.apps]);

        const doneNow = [];

        for (const id of batch) {
            if (!freeMap.has(id)) {
                doneNow.push(id);
            }
        }

        for (const [subid, apps] of freeMap) {
            const allHandled = apps.every(appid =>
                processedApps.has(appid) ||
                demoApps.has(appid)
            );

            if (allHandled) {
                doneNow.push(subid);
            }
        }

        progress.done.push(...doneNow);

        writeJSON(CATCHUP_FILE, progress);
        writeJSON(SEEN_FILE, seen);

        const remaining =
            allSubids.length - progress.done.length;

        console.log(
            `Помечено обработанными: ${doneNow.length}.`
        );
        console.log(
            `Ориентировочно осталось: ${remaining}.`
        );
        console.log('Готово, выходим.');

        user.logOff();
        process.exit(0);
    } catch (err) {
        console.error('Не удалось:', err.message);
        process.exit(1);
    }
});

// Вход: токен — молча, иначе пароль в терминале
if (fs.existsSync(TOKEN_FILE)) {
    console.log('Вхожу по сохранённому refresh token...');

    user.logOn({
        refreshToken: fs.readFileSync(
            TOKEN_FILE,
            'utf8'
        ).trim()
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
        'Токена нет, а запуск без терминала — ввести пароль некому. Запустите catchup.js вручную.'
    );

    process.exit(1);
}
