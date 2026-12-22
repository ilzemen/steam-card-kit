#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'token_claim.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}
const SEEN_FILE = path.join(DATA, 'seen.json');
const CHANGE_FILE = path.join(DATA, 'changenumber.json');
const APPS_FILE = path.join(DIR, 'apps.txt');
const OWNED_FILE = path.join(DIR, 'all_owned_apps.txt');

const config = JSON.parse(
    fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
);

if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);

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

const changeData = readJSON(CHANGE_FILE, {});

let changeNumber = typeof changeData.number === 'number'
    ? changeData.number
    : 0;

let usedToken = fs.existsSync(TOKEN_FILE);

// ВАЖНО: enablePicsCache не включаем — он вызывал длительное зависание.
const user = new SteamUser({
    dataDirectory: path.join(DATA, 'claim'),
    renewRefreshTokens: true
});

user.on('refreshToken', token => {
    fs.writeFileSync(TOKEN_FILE, token);
    usedToken = true;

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

const normalizePackageId = item => {
    if (typeof item === 'number') return item;
    if (typeof item === 'string') return Number(item);

    if (item && typeof item === 'object') {
        return Number(
            item.packageid ??
            item.packageID ??
            item.id ??
            NaN
        );
    }

    return NaN;
};

function manualEntries() {
    const apps = [];
    const packages = [];

    if (!fs.existsSync(APPS_FILE)) {
        return { apps, packages };
    }

    const lines = fs.readFileSync(APPS_FILE, 'utf8')
        .split(/\r?\n/);

    for (const rawLine of lines) {
        const entry = (rawLine.split('#')[0] || '').trim();

        if (!entry) continue;

        if (entry.startsWith('s')) {
            const packageid = Number(entry.slice(1));

            if (packageid) packages.push(packageid);
        } else {
            const appid = Number(entry);

            if (appid) apps.push(appid);
        }
    }

    return {
        apps: apps.filter(
            id => id && !seen.apps.includes(id)
        ),
        packages: packages.filter(
            id => id && !seen.packages.includes(id)
        )
    };
}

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

// Если Steam не отдал содержимое пакета с первого раза,
// запрашиваем package access tokens и повторяем запрос.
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
            'Нужен код Steam Guard, но запущено без терминала. Запустите скрипт вручную.'
        );

        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

user.on('error', err => {
    console.error(
        'Ошибка:',
        err.message,
        '| eresult:',
        err.eresult
    );

    // Токен удаляем только при неверном пароле / невалидном токене.
    if (
        usedToken &&
        err.eresult === 5 &&
        fs.existsSync(TOKEN_FILE)
    ) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node claim.js вручную — скрипт запросит пароль и код.'
        );
    }

    process.exit(1);
});

user.on('loggedOn', async () => {
    try {
        console.log('Вход выполнен.');

        const owned = buildOwnedSet();

        console.log(
            `Известно принадлежащих аккаунту приложений: ${owned.size}`
        );

        console.log('Этап 1: запрос изменений PICS...');

        const raw = await withTimeout(
            new Promise((res, rej) =>
                user.getProductChanges(
                    changeNumber,
                    (err, ...rest) =>
                        err ? rej(err) : res(rest)
                )
            ),
            60000,
            'getProductChanges'
        );

        let changedApps;
        let changedPackages;
        let currentChange;

        if (typeof raw[0] === 'number') {
            [
                currentChange,
                changedApps,
                changedPackages
            ] = raw;
        } else if (
            Array.isArray(raw[0]) &&
            Array.isArray(raw[1])
        ) {
            [
                changedApps,
                changedPackages,
                currentChange
            ] = raw;
        } else if (
            raw.length === 1 &&
            raw[0] &&
            typeof raw[0] === 'object'
        ) {
            const o = raw[0];

            changedApps =
                o.apps || o.appChanges || [];

            changedPackages =
                o.packages || o.packageChanges || [];

            currentChange =
                o.currentChangeNumber ||
                o.current_changenumber;
        } else {
            changedApps = raw[0] || [];
            changedPackages = raw[1] || [];
            currentChange = raw[2];
        }

        if (
            typeof currentChange !== 'number' ||
            !(currentChange > 0)
        ) {
            console.log(
                'Steam не вернул корректный номер изменения. Сырой ответ:',
                JSON.stringify(raw).slice(0, 600)
            );

            user.logOff();
            process.exit(1);
        }

        changedPackages = changedPackages
            .map(normalizePackageId)
            .filter(id => Number.isInteger(id) && id > 0);

        console.log(
            `Новых пакетов в PICS: ${changedPackages.length} (номер изменения ${currentChange})`
        );

        if (!changeNumber) {
            writeJSON(CHANGE_FILE, {
                number: currentChange
            });

            console.log(
                `Первый запуск: зафиксировал текущий номер ${currentChange}.`
            );

            user.logOff();
            process.exit(0);
        }

        console.log('Этап 2: проверка бесплатных пакетов...');

        const candidates = [...new Set(changedPackages)]
            .filter(id => !seen.packages.includes(id));

        const freePackages = [];
        const packageApps = new Map();
        const billingCounts = {};
        let noInfoCount = 0;

        for (const part of chunk(candidates, 500)) {
            console.log(
                `Проверяю пакеты ${part[0]}-${part[part.length - 1]}...`
            );

            const packages = await withTimeout(
                checkPackages(part),
                180000,
                'проверка пакетов'
            );

            for (const pkg of packages) {
                if (pkg.noInfo) {
                    noInfoCount++;
                    continue;
                }

                const bt =
                    pkg.billingtype ?? pkg.billingType;

                const appids =
                    pkg.appids ?? pkg.appIds ?? [];

                billingCounts[bt] =
                    (billingCounts[bt] || 0) + 1;

                if (bt === 10 || bt === 12) {
                    freePackages.push(pkg.packageid);

                    packageApps.set(
                        pkg.packageid,
                        appids
                    );
                }
            }
        }

        console.log(
            `Из них бесплатных: ${freePackages.length}`
        );

        console.log(
            'Распределение billingtype:',
            JSON.stringify(billingCounts)
        );

        console.log(
            `Пакетов без токена: ${noInfoCount}`
        );

        console.log('Этап 3: сбор appid...');

        const manual = manualEntries();

        console.log(
            `Ручных appid: ${manual.apps.length}, ручных пакетов: ${manual.packages.length}`
        );

        const wantPackages = [
            ...manual.packages,
            ...freePackages
        ];

        const appids = new Set([...manual.apps, ...(seen.pending || [])]);

        for (const part of chunk(wantPackages, 500)) {
            console.log(
                `Получаю appid для ${part.length} пакетов...`
            );

            const { packages } = await withTimeout(
                pinfo([], part),
                120000,
                'pinfo для appid пакетов'
            );

            for (const pkg of packages) {
                if (pkg.noInfo) continue;

                (
                    pkg.appids ?? pkg.appIds ?? []
                ).forEach(a => appids.add(a));
            }
        }

        console.log(
            `Собрано уникальных appid: ${appids.size}`
        );

        console.log('Этап 4: отбор демо...');

        let activateList = [...appids].filter(
            id => !seen.apps.includes(id)
        );

        if (activateList.length) {
            console.log(
                `Проверяю типы ${activateList.length} appid...`
            );

            const { apps: appInfos } = await withTimeout(
                pinfo(activateList, []),
                120000,
                'pinfo для appid'
            );

            const isDemo = new Map();

            for (const info of appInfos) {
                if (info.noInfo) continue;

                const type = (
                    (info.common && info.common.type) ||
                    info.type ||
                    ''
                ).toLowerCase();

                isDemo.set(
                    Number(info.appid),
                    type === 'demo'
                );
            }

            const skipped = activateList.filter(
                id => isDemo.get(id) === true
            ).length;

            if (skipped) {
                console.log(
                    `Демок пропущено: ${skipped}`
                );
            }

            activateList = activateList.filter(
                id => isDemo.get(id) !== true
            );
        }

        // Уже имеющиеся в библиотеке не запрашиваем — квоту на них не тратим.
        const beforeOwned = activateList.length;

        activateList = activateList.filter(id => !owned.has(id));

        console.log(
            `Уже в библиотеке, пропущено: ${beforeOwned - activateList.length}`
        );
        console.log(
            `Кандидатов на активацию: ${activateList.length}`
        );

        console.log('Этап 5: активация appid...');

        const toActivate = activateList.slice(0, 50);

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
                'Новых бесплатных игр не найдено.'
            );
        }

        seen.pending = activateList.slice(50); console.log('Этап 6: обновление прогресса...');

        // Приложения из библиотеки тоже считаем обработанными,
        // чтобы бесплатные пакеты с ними закрывались и не проверялись снова.
        const processedApps = new Set([...owned, ...seen.apps]);

        const processedPackages = [];

        for (const packageid of wantPackages) {
            const appsForPackage =
                packageApps.get(packageid) || [];

            const allHandled = appsForPackage.every(
                appid => processedApps.has(appid)
            );

            if (allHandled) {
                processedPackages.push(packageid);
            }
        }

        seen.packages.push(...processedPackages);

        writeJSON(SEEN_FILE, seen);

        if (
            typeof currentChange === 'number' &&
            currentChange > 0
        ) {
            writeJSON(CHANGE_FILE, {
                number: currentChange
            });
        }

        console.log(
            `Пакетов помечено обработанными: ${processedPackages.length}.`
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
if (usedToken) {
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
        'Токена нет, а запуск без терминала — ввести пароль некому. Запустите node claim.js вручную.'
    );

    process.exit(1);
}
