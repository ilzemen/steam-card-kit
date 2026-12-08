#!/usr/bin/env node
'use strict';

// promo_claim.js — автоматическое добавление временных бесплатных раздач Steam
// ("Free to Keep" / Limited Free Promotional Package).
//
// Кандидат:
//   - PICS-изменённый package;
//   - billingtype === 0;
//   - extended.freepromotion === 1;
//   - appid отсутствует в all_owned_apps.txt.
//
// Активация:
//   - steamstore.addFreeLicense(subid);
//   - requestFreeLicense(appid) используется только как fallback.
//
// Состояние:
//   data/promo_state.json
//
// Запуск:
//   node promo_claim.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');
const SteamStore = require('steamstore');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'refresh_token');
const OWNED_FILE = path.join(DIR, 'all_owned_apps.txt');
const STATE_FILE = path.join(DATA, 'promo_state.json');
const LOCK_FILE = path.join(DATA, 'promo_claim.lock');

const MAX_PENDING_PER_RUN = 12000;
const PRODUCT_INFO_CHUNK = 300;
const CHUNK_PAUSE_MS = 500;

const MAX_CLAIM_PER_RUN = 15;
const CLAIM_PAUSE_MS = 5000;

const MAX_RETRY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 30 * 60 * 1000;

const LOOKBACK_LIMIT = 5000;
const LOCK_FRESH_MS = 60 * 60 * 1000;
const LOGON_SETTLE_MS = 5000;
const WEB_SESSION_TIMEOUT_MS = 45000;

let config = {};

try {
    config = JSON.parse(
        fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
    );
} catch (error) {
    console.error(
        `Не удалось прочитать config.json: ${error.message}`
    );

    process.exit(1);
}

if (!fs.existsSync(DATA)) {
    fs.mkdirSync(DATA, { recursive: true });
}

if (fs.existsSync(LOCK_FILE)) {
    const lockAge = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;

    if (lockAge < LOCK_FRESH_MS) {
        console.log(
            'promo_claim уже запущен: свежий lock-файл. Выходим.'
        );

        process.exit(0);
    }

    console.log(
        'Lock устарел; предыдущий запуск считается аварийно завершённым.'
    );
}

fs.writeFileSync(LOCK_FILE, String(process.pid));

process.on('exit', () => {
    try {
        fs.unlinkSync(LOCK_FILE);
    } catch {
        // Файл уже удалён.
    }
});

const readJSON = (file, fallback) => {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
};

const writeJSON = (file, value) => {
    const temporaryFile = `${file}.tmp`;

    try {
        fs.writeFileSync(
            temporaryFile,
            JSON.stringify(value, null, 2)
        );

        fs.renameSync(temporaryFile, file);
    } catch (error) {
        console.warn(
            `Не удалось сохранить ${file}: ${error.message}`
        );
    }
};

const state = readJSON(STATE_FILE, {
    since: 0,
    lastRun: 0,
    pending: [],
    retry: {},
    denied: {},
    claimed: {}
});

state.pending = Array.isArray(state.pending)
    ? state.pending
    : [];

state.retry = state.retry || {};
state.denied = state.denied || {};
state.claimed = state.claimed || {};

const saveState = () => writeJSON(STATE_FILE, state);

const sleep = milliseconds =>
    new Promise(resolve =>
        setTimeout(resolve, milliseconds)
    );

const formatTime = () => {
    const date = new Date();
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');

    return `${hours}:${minutes}`;
};

const log = message =>
    console.log(`[${formatTime()}] ${message}`);

const loadOwnedSnapshot = () => {
    const names = new Map();
    const owned = new Set();

    try {
        const lines = fs
            .readFileSync(OWNED_FILE, 'utf8')
            .split(/\r?\n/);

        for (const line of lines) {
            const match = line.match(/^\s*(\d+)\s*\t\s*(.*)$/);

            if (!match) {
                continue;
            }

            const appid = Number(match[1]);

            if (!appid) {
                continue;
            }

            owned.add(appid);
            names.set(appid, (match[2] || '').trim());
        }
    } catch {
        log(
            'ВНИМАНИЕ: не найден all_owned_apps.txt. ' +
            'Возможны попытки добавить уже имеющиеся игры.'
        );
    }

    return {
        names,
        owned
    };
};

const user = new SteamUser({
    dataDirectory: DATA,
    renewRefreshTokens: true
});

const store = new SteamStore({
    timeout: 30000
});

let webSessionCookies = null;

user.on('refreshToken', token => {
    try {
        fs.writeFileSync(TOKEN_FILE, token);
        log('Refresh token сохранён.');
    } catch (error) {
        console.warn(
            `Не удалось сохранить refresh token: ${error.message}`
        );
    }
});

user.on('webSession', (sessionid, cookies) => {
    webSessionCookies = cookies;

    log(
        `Web session получена: cookies=${Array.isArray(cookies) ? cookies.length : 0}.`
    );

    try {
        if (typeof store.setCookies === 'function') {
            store.setCookies(cookies);
        } else if (typeof store.setCookie === 'function') {
            (cookies || []).forEach(cookie =>
                store.setCookie(cookie)
            );
        }
    } catch (error) {
        console.warn(
            `Не удалось передать cookies в steamstore: ${error.message}`
        );
    }
});

const askCode = question => new Promise(resolve => {
    const readlineInterface = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    readlineInterface.question(question, answer => {
        readlineInterface.close();
        resolve(answer.trim());
    });
});

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error(
            'Нужен код Steam Guard, но запуск выполнен без терминала. ' +
            'Запустите node promo_claim.js вручную.'
        );

        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

let exiting = false;

const finish = message => {
    if (exiting) {
        return;
    }

    exiting = true;

    if (message) {
        log(message);
    }

    try {
        user.logOff();
    } catch {
        // Сессия уже закрыта.
    }

    process.exit(0);
};

user.on('error', error => {
    console.error(
        `Ошибка steam-user: ${error.message} | eresult: ${error.eresult}`
    );

    if (
        fs.existsSync(TOKEN_FILE) &&
        error.eresult === 5
    ) {
        try {
            fs.unlinkSync(TOKEN_FILE);

            log(
                'Refresh token удалён. Запустите node promo_claim.js вручную.'
            );
        } catch {
            // Не критично.
        }
    }

    process.exit(1);
});

const waitForWebSession = () => new Promise((resolve, reject) => {
    if (webSessionCookies) {
        return resolve(webSessionCookies);
    }

    log('Запрашиваю web session через webLogOn()...');

    try {
        user.webLogOn();
    } catch (error) {
        return reject(error);
    }

    const startedAt = Date.now();

    const timer = setInterval(() => {
        if (exiting) {
            clearInterval(timer);
            return reject(new Error('Скрипт завершается'));
        }

        if (webSessionCookies) {
            clearInterval(timer);
            return resolve(webSessionCookies);
        }

        if (Date.now() - startedAt > WEB_SESSION_TIMEOUT_MS) {
            clearInterval(timer);
            return reject(
                new Error('Web session не получена за отведённое время')
            );
        }
    }, 500);
});

const getProductChanges = sinceChangeNumber =>
    new Promise((resolve, reject) => {
        user.getProductChanges(
            sinceChangeNumber,
            (error, first, second, third) => {
                if (error) {
                    return reject(error);
                }

                let currentChangeNumber;
                let appChanges;
                let packageChanges;

                if (typeof first === 'number') {
                    currentChangeNumber = first;
                    appChanges = second || [];
                    packageChanges = third || [];
                } else {
                    appChanges = first || [];
                    packageChanges = second || [];
                    currentChangeNumber = third;
                }

                if (!Number.isFinite(currentChangeNumber)) {
                    return reject(
                        new Error(
                            'Steam не вернул корректный current changenumber'
                        )
                    );
                }

                resolve({
                    currentChangeNumber,
                    appChanges,
                    packageChanges
                });
            }
        );
    });

const getProductInfo = packageIds =>
    new Promise((resolve, reject) => {
        user.getProductInfo(
            [],
            packageIds,
            true,
            (error, apps, packages) => {
                if (error) {
                    return reject(error);
                }

                resolve(packages || {});
            }
        );
    });

const getPackageAccessTokens = packageIds =>
    new Promise(resolve => {
        log(
            `Запрашиваю access tokens для ${packageIds.length} пакетов...`
        );

        user.getProductAccessToken(
            [],
            packageIds,
            (
                error,
                appTokens,
                packageTokens,
                appDeniedTokens,
                packageDeniedTokens
            ) => {
                if (error) {
                    log(
                        `Ошибка запроса access tokens: ${error.message}`
                    );

                    return resolve({
                        tokens: {},
                        denied: [...packageIds]
                    });
                }

                const denied = Array.isArray(packageDeniedTokens)
                    ? packageDeniedTokens.map(Number)
                    : [];

                const tokenCount = Object.keys(
                    packageTokens || {}
                ).length;

                log(
                    `Получено токенов: ${tokenCount}, отказано: ${denied.length}.`
                );

                if (denied.length) {
                    log(
                        `Steam отказал в токенах для пакетов: ` +
                        denied.join(', ')
                    );
                }

                resolve({
                    tokens: packageTokens || {},
                    denied
                });
            }
        );
    });

const getProductInfoWithTokens = async packageIds => {
    let packages = await getProductInfo(packageIds);

    const missing = Object.entries(packages)
        .filter(([, pkg]) => {
            if (!pkg || pkg.invalid) {
                return true;
            }

            const billingType = Number(
                pkg.billingtype ?? pkg.billingType
            );

            return !Number.isFinite(billingType);
        })
        .map(([packageId]) => Number(packageId))
        .filter(packageId => packageId > 0);

    if (!missing.length) {
        return {
            packages,
            denied: []
        };
    }

    log(
        `Для ${missing.length} пакетов нет данных, запрашиваю access tokens...`
    );

    const {
        tokens,
        denied
    } = await getPackageAccessTokens(missing);

    const tokenIds = Object.keys(tokens)
        .map(Number)
        .filter(tokenId => tokenId > 0);

    if (tokenIds.length) {
        log(
            `Получено access tokens: ${tokenIds.length}, ` +
            'повторяю getProductInfo...'
        );

        const repeated = await getProductInfo(tokenIds);

        packages = {
            ...packages,
            ...repeated
        };
    }

    return {
        packages,
        denied
    };
};

const addFreeLicense = subid =>
    new Promise(resolve => {
        log(
            `Пробую добавить промо-пакет через Store: subid ${subid}.`
        );

        try {
            store.addFreeLicense(subid, error => {
                if (error) {
                    log(
                        `addFreeLicense(${subid}) ошибка: ` +
                        `${error.message || error}`
                    );

                    return resolve({
                        ok: false,
                        error
                    });
                }

                log(
                    `addFreeLicense(${subid}) выполнен без ошибки.`
                );

                resolve({
                    ok: true
                });
            });
        } catch (error) {
            log(
                `addFreeLicense(${subid}) исключение: ${error.message}`
            );

            resolve({
                ok: false,
                error
            });
        }
    });

const requestFreeLicense = appid =>
    new Promise(resolve => {
        log(
            `Fallback requestFreeLicense для appid ${appid}.`
        );

        try {
            user.requestFreeLicense(
                [appid],
                (error, packages, apps) => {
                    if (error) {
                        return resolve({
                            ok: false,
                            error
                        });
                    }

                    const grantedApps = Array.isArray(apps)
                        ? apps
                        : [];

                    const grantedPackages = Array.isArray(packages)
                        ? packages
                        : [];

                    const ok =
                        grantedApps.length > 0 ||
                        grantedPackages.length > 0;

                    resolve({
                        ok,
                        grantedApps,
                        grantedPackages
                    });
                }
            );
        } catch (error) {
            resolve({
                ok: false,
                error
            });
        }
    });

const collectPromoCandidates = async packageIds => {
    const freeApps = new Map();
    const billingCounts = {};
    const deniedPackages = [];
    const debugPackages = [];

    for (
        let index = 0;
        index < packageIds.length;
        index += PRODUCT_INFO_CHUNK
    ) {
        if (exiting) {
            break;
        }

        const chunk = packageIds.slice(
            index,
            index + PRODUCT_INFO_CHUNK
        );

        log(
            `Проверяю пакеты ${chunk[0]}–${chunk[chunk.length - 1]} ` +
            `(${chunk.length} шт.)...`
        );

        let result;

        try {
            result = await getProductInfoWithTokens(chunk);
        } catch (error) {
            log(
                `Ошибка getProductInfo: ${error.message}; ` +
                'пакеты чанка возвращены в очередь.'
            );

            state.pending.push(...chunk);
            saveState();

            continue;
        }

        const packages = result.packages || {};

        deniedPackages.push(...result.denied);

        for (const [rawSubid, pkg] of Object.entries(packages)) {
            const subid = Number(rawSubid);

            if (!subid || !pkg || pkg.invalid) {
                continue;
            }

            const billingType = Number(
                pkg.billingtype ?? pkg.billingType
            );

            billingCounts[billingType] =
                (billingCounts[billingType] || 0) + 1;

            if (billingType !== 0) {
                continue;
            }

            const extended = pkg.extended || {};

            const isPromotion =
                Number(extended.freepromotion) === 1;

            const appIds = (Array.isArray(pkg.appids) ? pkg.appids : [])
                .map(Number)
                .filter(appid => appid > 0);

            if (debugPackages.length < 10) {
                debugPackages.push({
                    subid,
                    isPromotion,
                    appIds,
                    expiryTime: extended.expirytime,
                    dontGrantIfAppIdOwned:
                        extended.dontgrantifappidowned
                });
            }

            if (!isPromotion) {
                continue;
            }

            for (const appid of appIds) {
                if (!freeApps.has(appid)) {
                    freeApps.set(appid, subid);
                }
            }
        }

        if (debugPackages.length) {
            log('Отладка billingtype=0 пакетов:');

            for (const item of debugPackages) {
                log(
                    `  sub=${item.subid}, promo=${item.isPromotion}, ` +
                    `apps=${item.appIds.join(',') || 'нет'}, ` +
                    `expiry=${item.expiryTime || 'нет'}, ` +
                    `dontGrantIfOwned=${item.dontGrantIfAppIdOwned || 'нет'}`
                );
            }
        }

        if (index + PRODUCT_INFO_CHUNK < packageIds.length) {
            await sleep(CHUNK_PAUSE_MS);
        }
    }

    // Пакеты, которым Steam отказал в токене,
    // не являются доступными промо-кандидатами.
    state.pending = state.pending.filter(
        subid => !deniedPackages.includes(subid)
    );

    for (const subid of deniedPackages) {
        state.denied[subid] = {
            deniedAt: new Date().toISOString()
        };
    }

    saveState();

    return {
        freeApps,
        billingCounts,
        deniedPackages
    };
};

const run = async () => {
    const {
        names,
        owned
    } = loadOwnedSnapshot();

    log(
        `В снимке библиотеки appid: ${owned.size}.`
    );

    let pending = [...new Set(state.pending)]
        .filter(subid =>
            Number.isInteger(subid) && subid > 0
        );

    if (pending.length) {
        log(
            `В очереди с прошлого запуска: ${pending.length} пакетов.`
        );
    }

    const startSince = state.since || 1;

    log(
        `Запрашиваю PICS changes с ${startSince}...`
    );

    const {
        currentChangeNumber,
        packageChanges
    } = await getProductChanges(startSince);

    const changedPackageIds = packageChanges
        .map(item => Number(
            item.packageid ??
            item.packageID ??
            item.id ??
            NaN
        ))
        .filter(subid =>
            Number.isInteger(subid) && subid > 0
        );

    const gap = currentChangeNumber - startSince;

    log(
        `PICS: изменений пакетов ${changedPackageIds.length}, ` +
        `текущий номер ${currentChangeNumber}, окно ${gap}.`
    );

    if (gap > LOOKBACK_LIMIT) {
        log(
            `ВНИМАНИЕ: окно ${gap} превышает примерно ${LOOKBACK_LIMIT}. ` +
            'Часть изменений могла быть пропущена Steam.'
        );
    }

    pending = [
        ...pending,
        ...changedPackageIds
    ];

    pending = [...new Set(pending)];

    if (pending.length > MAX_PENDING_PER_RUN) {
        log(
            `Очередь слишком большая: ${pending.length}. ` +
            `Обрабатываю первые ${MAX_PENDING_PER_RUN}.`
        );

        state.pending = pending.slice(MAX_PENDING_PER_RUN);
        pending = pending.slice(0, MAX_PENDING_PER_RUN);
    } else {
        state.pending = [];
    }

    saveState();

    if (!pending.length) {
        state.since = currentChangeNumber;
        state.lastRun = Date.now();
        saveState();

        finish('Новых пакетов для проверки нет.');
        return;
    }

    const {
        freeApps,
        billingCounts,
        deniedPackages
    } = await collectPromoCandidates(pending);

    const billingSummary = Object.entries(billingCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([billingType, count]) => `${billingType}: ${count}`)
        .join(', ');

    log(
        `Найдено appid в promo-пакетах: ${freeApps.size}. ` +
        `Распределение billingtype: ${billingSummary || 'нет данных'}.`
    );

    const now = Date.now();

    const candidates = [...freeApps.keys()]
        .filter(appid => !owned.has(appid))
        .filter(appid => {
            const retry = state.retry[appid];

            return !retry || now >= retry.nextAttemptAt;
        });

    log(
        `Кандидатов после фильтра библиотеки и retry: ${candidates.length}.`
    );

    candidates.slice(0, 15).forEach(appid => {
        const subid = freeApps.get(appid);

        log(
            `  appid ${appid} — ` +
            `${names.get(appid) || '(нет названия в снимке)'} — ` +
            `subid ${subid}`
        );
    });

    let addedCount = 0;
    const claimedAppIds = new Set();

    if (candidates.length) {
        await waitForWebSession();

        const toClaim = candidates.slice(0, MAX_CLAIM_PER_RUN);

        if (candidates.length > MAX_CLAIM_PER_RUN) {
            log(
                `Лимит прогона: ${MAX_CLAIM_PER_RUN}. ` +
                'Остальные будут обработаны в следующем запуске.'
            );
        }

        for (const appid of toClaim) {
            if (exiting) {
                break;
            }

            const subid = freeApps.get(appid);

            const promoResult = await addFreeLicense(subid);

            if (promoResult.ok) {
                addedCount += 1;
                claimedAppIds.add(appid);

                state.claimed[appid] = {
                    subid,
                    method: 'store',
                    claimedAt: new Date().toISOString()
                };

                delete state.retry[appid];

                log(
                    `Добавлено через Store: appid ${appid}, ` +
                    `subid ${subid}, ` +
                    `${names.get(appid) || 'без названия'}.`
                );

                saveState();
                await sleep(CLAIM_PAUSE_MS);
                continue;
            }

            const fallbackResult = await requestFreeLicense(appid);

            if (fallbackResult.ok) {
                addedCount += 1;
                claimedAppIds.add(appid);

                state.claimed[appid] = {
                    subid,
                    method: 'requestFreeLicense',
                    claimedAt: new Date().toISOString()
                };

                delete state.retry[appid];

                log(
                    `Добавлено через requestFreeLicense: appid ${appid}, ` +
                    `${names.get(appid) || 'без названия'}.`
                );

                saveState();
            } else {
                const retry = state.retry[appid] || {
                    attempts: 0,
                    lastAttemptAt: 0
                };

                retry.attempts += 1;
                retry.lastAttemptAt = now;
                retry.nextAttemptAt =
                    now + RETRY_DELAY_MS;

                state.retry[appid] = retry;

                log(
                    `Не удалось добавить appid ${appid}: ` +
                    `попытка ${retry.attempts}/${MAX_RETRY_ATTEMPTS}.`
                );

                if (retry.attempts >= MAX_RETRY_ATTEMPTS) {
                    log(
                        `appid ${appid} больше не будет повторяться ` +
                        'до ручной очистки state.retry.'
                    );

                    delete state.retry[appid];
                }
            }

            saveState();
            await sleep(CLAIM_PAUSE_MS);
        }
    }

    if (addedCount) {
        log(
            `За этот прогон добавлено appid: ${addedCount}.`
        );
    } else if (candidates.length) {
        log('За этот прогон ничего не добавлено.');
    } else if (deniedPackages.length) {
        log(
            `Steam отказал в доступе к ${deniedPackages.length} пакетам; ` +
            'они исключены из очереди.'
        );
    } else {
        log(
            'Подходящих новых промо-пакетов не найдено.'
        );
    }

    if (!state.pending.length) {
        state.since = currentChangeNumber;
    } else {
        log(
            `В очереди осталось ${state.pending.length} пакетов; ` +
            `точка PICS остаётся ${state.since}.`
        );
    }

    state.lastRun = Date.now();
    saveState();

    finish('Готово.');
};

user.on('loggedOn', () => {
    log('Вход выполнен.');

    setTimeout(() => {
        run().catch(error => {
            console.error(
                `Ошибка прогона: ${error.message}`
            );

            finish('Прогон прерван ошибкой.');
        });
    }, LOGON_SETTLE_MS);
});

if (fs.existsSync(TOKEN_FILE)) {
    log('Вхожу по сохранённому refresh token...');

    user.logOn({
        refreshToken: fs
            .readFileSync(TOKEN_FILE, 'utf8')
            .trim()
    });
} else if (process.stdin.isTTY) {
    log(`Вход в аккаунт ${config.username}`);

    askCode('Пароль Steam: ').then(password =>
        user.logOn({
            accountName: config.username,
            password
        })
    );
} else {
    console.error(
        'Refresh token отсутствует, а запуск выполнен без терминала. ' +
        'Запустите node promo_claim.js вручную.'
    );

    process.exit(1);
}