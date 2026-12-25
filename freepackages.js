#!/usr/bin/env node
'use strict';

// freepackages.js — полная зачистка списка бесплатных пакетов Steam
// (эквивалент инструмента SteamDB freepackages, работающий без браузера).
//
// Версия 1.1:
//   Очередь теперь учитывает nextAttemptAt у статуса retry. Раньше
//   отложенные пакеты попадали в проверку каждый прогон, из-за чего
//   очередь почти не двигалась.
//
// Запуск: node freepackages.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');
const SteamStore = require('steamstore');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const USER_DATA = path.join(DATA, 'freepackages');
const TOKEN_FILE = path.join(DATA, 'token_freepackages.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}

const STATE_FILE = path.join(DATA, 'freepackages_state.json');
const LOCK_FILE = path.join(DATA, 'freepackages.lock');

const STORE_REGION = 'ru';
const STORE_LANGUAGE = 'russian';
const STORE_TIMEOUT_MS = 20000;
const STORE_PAUSE_MS = 3000;
const CHECK_LIMIT_PER_RUN = 600;
const CHECK_PROGRESS_STEP = 25;
const MAX_CONSECUTIVE_FAILURES = 10;

const ACTIVATE_LIMIT_PER_RUN = 30;
const ACTIVATE_PAUSE_MS = 12000;
const LICENSE_CONFIRMATION_WAIT_MS = 3000;

const MAX_ATTEMPTS = 3;
const ATTEMPT_RETRY_DELAY_MS = 2 * 60 * 60 * 1000;

const LOCK_FRESH_MS = 2 * 60 * 60 * 1000;
const LOGON_SETTLE_MS = 8000;
const LICENSES_WAIT_MS = 25000;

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

const LIST_URL = config.freePackagesListUrl || null;
const LIST_FILE = config.freePackagesListFile ||
    path.join(DATA, 'free_packages_list.json');

if (!fs.existsSync(DATA)) {
    fs.mkdirSync(DATA, { recursive: true });
}

if (!fs.existsSync(USER_DATA)) {
    fs.mkdirSync(USER_DATA, { recursive: true });
}

let lockAlive = false;

if (fs.existsSync(LOCK_FILE)) {
    const lockPid = Number(
        fs.readFileSync(LOCK_FILE, 'utf8').trim()
    );

    if (Number.isInteger(lockPid) && lockPid > 0) {
        try {
            process.kill(lockPid, 0);
            lockAlive = true;
        } catch (error) {
            lockAlive = error.code === 'EPERM';
        }
    }
}

if (lockAlive) {
    const lockAge = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;

    if (lockAge < LOCK_FRESH_MS) {
        console.log('freepackages уже запущен: живой lock. Выходим.');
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
        fs.writeFileSync(temporaryFile, JSON.stringify(value, null, 2));
        fs.renameSync(temporaryFile, file);
    } catch (error) {
        console.warn(`Не удалось сохранить ${file}: ${error.message}`);
    }
};

const state = readJSON(STATE_FILE, {
    lastRun: 0,
    processed: {},
    queue: []
});

state.processed = state.processed || {};
state.queue = Array.isArray(state.queue) ? state.queue : [];
state.noPage = state.noPage || {};

const saveState = () => writeJSON(STATE_FILE, state);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const formatTime = () => {
    const date = new Date();
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');

    return `${hours}:${minutes}`;
};

const log = message =>
    console.log(`[${formatTime()}] ${message}`);

// Пакет готов к проверке:
// - никогда не обрабатывался;
// - retry, у которого nextAttemptAt уже наступил.
// ok / paid_now / failed и будущие retry в очередь не попадают.
const queueReady = subid => {
    const record = state.processed[subid];

    if (!record) return true;
    if (record.status !== 'retry') return false;

    return !record.nextAttemptAt || Date.now() >= record.nextAttemptAt;
};

const user = new SteamUser({
    dataDirectory: USER_DATA,
    renewRefreshTokens: true
});

const store = new SteamStore({ timeout: 30000 });

let webSessionCookies = null;
let ownedSubs = new Set();
let licensesReceived = false;
let initialLicensesLoaded = false;
const grantedSubs = new Set();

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

const toNum = value => {
    if (value === null || value === undefined) {
        return NaN;
    }

    if (typeof value === 'number') {
        return value;
    }

    if (typeof value.toNumber === 'function') {
        return value.toNumber();
    }

    return Number(value);
};

const pickPackageId = item => {
    if (!item || typeof item !== 'object') {
        return NaN;
    }

    for (const field of [
        'packageid',
        'packageId',
        'PackageID',
        'package_id',
        'package'
    ]) {
        const value = toNum(item[field]);

        if (Number.isInteger(value) && value > 0) {
            return value;
        }
    }

    return NaN;
};

user.on('licenses', licenses => {
    let items = [];

    if (Array.isArray(licenses)) {
        items = licenses;
    } else if (licenses && typeof licenses === 'object') {
        items = Object.values(licenses);
    }

    const ids = items
        .map(pickPackageId)
        .filter(subid => Number.isInteger(subid) && subid > 0);

    if (!initialLicensesLoaded) {
        initialLicensesLoaded = true;
        ownedSubs = new Set(ids);
    } else {
        ids.forEach(subid => {
            ownedSubs.add(subid);
            grantedSubs.add(subid);
        });
    }

    licensesReceived = true;

    if (!initialLicensesLoaded && items.length && ownedSubs.size === 0) {
        try {
            log(
                'Диагностика лицензии: ' +
                JSON.stringify(items[0]).slice(0, 400)
            );
        } catch {
            log('Диагностика лицензии: объект не сериализуется.');
        }
    }

    log(`Лицензий получено: ${ownedSubs.size}.`);
});

user.on('webSession', (sessionid, cookies) => {
    const sessionCookies = (Array.isArray(cookies) ? cookies : [])
        .filter(cookie => !/^Steam_Language=/i.test(cookie));

    sessionCookies.push(
        'Steam_Language=russian; Path=/; ' +
        'Domain=store.steampowered.com; Secure'
    );

    webSessionCookies = sessionCookies;

    try {
        if (typeof store.setCookies === 'function') {
            store.setCookies(sessionCookies);
        } else if (typeof store.setCookie === 'function') {
            sessionCookies.forEach(cookie => store.setCookie(cookie));
        }
    } catch (error) {
        console.warn(
            `Не удалось передать cookies в steamstore: ${error.message}`
        );
    }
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

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error(
            'Нужен код Steam Guard, но запуск выполнен без терминала. ' +
            'Запустите node freepackages.js вручную.'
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
    if (error.eresult === 34) {
        log('Сессию Steam заменил другой вход; продолжаю по web cookies.');

        return;
    }

    console.error(
        `Ошибка steam-user: ${error.message} | eresult: ${error.eresult}`
    );

    if (fs.existsSync(TOKEN_FILE) && error.eresult === 5) {
        try {
            fs.unlinkSync(TOKEN_FILE);
            log('Refresh token удалён. Запустите скрипт вручную.');
        } catch {
            // Не критично.
        }
    }

    process.exit(1);
});

const waitLicenses = async () => {
    const startedAt = Date.now();

    while (!licensesReceived) {
        if (Date.now() - startedAt > LICENSES_WAIT_MS) {
            throw new Error('Steam не прислал список лицензий');
        }

        await sleep(500);
    }
};

const storeFetch = async relativePath => {
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        STORE_TIMEOUT_MS
    );

    try {
        const response = await fetch(
            `https://store.steampowered.com${relativePath}`,
            {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'Mozilla/5.0 (X11; FreeBSD amd64) freepackages/1.1'
                },
                signal: controller.signal
            }
        );

        if (response.status === 429) {
            return { status: 429 };
        }

        if (!response.ok) {
            return { status: response.status };
        }

        return {
            status: 200,
            body: await response.json()
        };
    } catch (error) {
        return { status: 0, error };
    } finally {
        clearTimeout(timer);
    }
};

const fetchPackageDetails = async subid => {
    const result = await storeFetch(
        `/api/packagedetails?packageids=${subid}` +
        `&cc=${STORE_REGION}&l=${STORE_LANGUAGE}`
    );

    if (result.status !== 200) {
        return { ok: false, status: result.status };
    }

    const entry = result.body && result.body[subid];
    const data = entry && entry.data;

    if (!data) {
        return { ok: false, status: 200, noPage: true };
    }

    const price = data.price || null;

    return {
        ok: true,
        name: data.name || '',
        isFree:
            !!price &&
            Number(price.final) === 0
    };
};

const extractSubIds = raw => {
    const out = new Set();

    const push = value => {
        let subid;

        if (typeof value === 'number') {
            subid = value;
        } else if (typeof value === 'string') {
            const match = value.trim().match(/^(\d+)$/);

            subid = match ? Number(match[1]) : NaN;
        }

        if (Number.isInteger(subid) && subid > 0) {
            out.add(subid);
        }
    };

    const walk = item => {
        if (
            typeof item === 'number' ||
            typeof item === 'string'
        ) {
            return push(item);
        }

        if (Array.isArray(item)) {
            return item.forEach(walk);
        }

        if (item && typeof item === 'object') {
            for (const key of Object.keys(item)) {
                push(key);
            }

            for (const field of [
                'subid',
                'id',
                'packageid',
                'package_id',
                'packageID'
            ]) {
                if (item[field] !== undefined) {
                    push(item[field]);
                }
            }

            Object.values(item).forEach(walk);
        }
    };

    if (/^\s*[[{]/.test(raw)) {
        let parsed;

        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }

        if (parsed !== null) {
            walk(parsed);

            return out;
        }
    }

    raw.split(/\r?\n/).forEach(line => {
        (line.match(/\d+/g) || []).forEach(push);
    });

    return out;
};

const loadList = async () => {
    if (LIST_URL) {
        try {
            const response = await fetch(LIST_URL);

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const subids = extractSubIds(await response.text());

            if (subids.size) {
                log(`Список загружен с URL: ${subids.size} пакетов.`);
                return subids;
            }
        } catch (error) {
            log(`Не удалось загрузить список с URL: ${error.message}.`);
        }
    }

    if (fs.existsSync(LIST_FILE)) {
        const subids = extractSubIds(fs.readFileSync(LIST_FILE, 'utf8'));

        if (subids.size) {
            log(`Список загружен из файла: ${subids.size} пакетов.`);
            return subids;
        }
    }

    return null;
};

const addFreeLicense = subid =>
    new Promise(resolve => {
        try {
            store.addFreeLicense(subid, error => {
                if (error) {
                    return resolve({ ok: false, error });
                }

                resolve({ ok: true });
            });
        } catch (error) {
            resolve({ ok: false, error });
        }
    });

const isTerminalError = message =>
    /cannot be added|не удалось добавить|there was a problem adding this product|must first|requires ownership|not available in your region/i
        .test(message || '');

const isOwnedLike = message =>
    /already|уже|owned/i.test(message || '');

const markProcessed = (subid, status, extra) => {
    state.processed[subid] = {
        status,
        at: new Date().toISOString(),
        ...extra
    };
};

const run = async () => {
    await waitLicenses();

    log(`Владею пакетами: ${ownedSubs.size}.`);

    const list = await loadList();

    if (!list || !list.size) {
        finish(
            'Список пакетов не задан. Укажите freePackagesListUrl в config.json ' +
            'или файл data/free_packages_list.json.'
        );

        return;
    }

    const now = Date.now();

    const queue = state.queue
        .filter(subid => !ownedSubs.has(subid))
        .filter(queueReady);

    const toProcess = [...list].filter(subid => {
        if (ownedSubs.has(subid)) {
            return false;
        }

        const record = state.processed[subid];

        if (!record) {
            return !queue.includes(subid);
        }

        if (
            record.status === 'ok' ||
            record.status === 'paid_now' ||
            record.status === 'failed'
        ) {
            return false;
        }

        if (record.status === 'retry') {
            return now >= record.nextAttemptAt && !queue.includes(subid);
        }

        return false;
    });

    const pending = [...new Set([...queue, ...toProcess])];

    log(
        `В списке ${list.size}; не имею: ` +
        `${[...list].filter(subid => !ownedSubs.has(subid)).length}.`
    );

    log(`К обработке: ${pending.length}.`);

    const activationQueue = [];
    let checked = 0;
    let failures = 0;
    let stoppedBy = null;
    let index = 0;

    for (; index < pending.length; index += 1) {
        const subid = pending[index];

        if (checked >= CHECK_LIMIT_PER_RUN) {
            stoppedBy = `лимит проверок ${CHECK_LIMIT_PER_RUN}`;
            state.queue.push(...pending.slice(index));
            break;
        }

        if (failures >= MAX_CONSECUTIVE_FAILURES) {
            stoppedBy = `${MAX_CONSECUTIVE_FAILURES} ошибок подряд`;
            state.queue.push(...pending.slice(index));
            break;
        }

        if (state.noPage[subid]) {
            activationQueue.push(subid);
            continue;
        }

        const detail = await fetchPackageDetails(subid);

        if (detail.status === 429) {
            stoppedBy = 'HTTP 429 от магазина';
            state.queue.push(...pending.slice(index));
            break;
        }

        if (!detail.ok && (detail.status === 0 || detail.status >= 500)) {
            failures += 1;
            state.queue.push(subid);

            await sleep(STORE_PAUSE_MS);
            continue;
        }

        failures = 0;
        checked += 1;

        if (detail.ok && detail.isFree) {
            activationQueue.push(subid);
            log(`Бесплатен сейчас: sub ${subid} — ${detail.name}.`);
        } else if (detail.ok) {
            markProcessed(subid, 'paid_now', { name: detail.name });
        } else {
            if (detail.noPage) state.noPage[subid] = Date.now();
            activationQueue.push(subid);
        }

        if (checked % CHECK_PROGRESS_STEP === 0) {
            log(
                `Классификация: проверено ${checked} из ` +
                `${Math.min(pending.length, CHECK_LIMIT_PER_RUN)}...`
            );
        }

        await sleep(STORE_PAUSE_MS);
    }

    state.queue = [...new Set(state.queue)]
        .filter(subid => !ownedSubs.has(subid))
        .filter(queueReady);

    saveState();

    let activated = 0;
    let attempts = 0;

    for (
        let position = 0;
        position < activationQueue.length;
        position += 1
    ) {
        const subid = activationQueue[position];

        if (attempts >= ACTIVATE_LIMIT_PER_RUN) {
            state.queue.push(...activationQueue.slice(position));
            break;
        }

        attempts += 1;

        const result = await addFreeLicense(subid);

        if (result.ok) {
            activated += 1;
            markProcessed(subid, 'ok');

            log(`Активирован: sub ${subid}.`);
        } else {
            const message = String(
                (result.error && result.error.message) || ''
            );

            await sleep(LICENSE_CONFIRMATION_WAIT_MS);

            if (grantedSubs.has(subid)) {
                activated += 1;
                markProcessed(subid, 'ok', {
                    note: 'лицензия подтверждена после ошибки'
                });

                log(`Активирован (подтверждено по лицензии): sub ${subid}.`);
            } else if (isOwnedLike(message)) {
                markProcessed(subid, 'ok', { note: 'уже был' });

                log(`Активирован (уже был): sub ${subid}.`);
            } else if (isTerminalError(message)) {
                markProcessed(subid, 'failed', { note: message });

                log(`Постоянный отказ: sub ${subid} — ${message}.`);
            } else {
                const record = state.processed[subid] || {};
                const tries = (record.tries || 0) + 1;

                if (tries >= MAX_ATTEMPTS) {
                    const longDelay = 30 * 24 * 60 * 60 * 1000;

                    markProcessed(subid, 'retry', {
                        tries,
                        nextAttemptAt: now + longDelay,
                        note: `много временных ошибок: ${message}`
                    });

                    log(
                        `Временные ошибки ${tries} раз — ` +
                        `sub ${subid} отложен на 30 дней.`
                    );
                } else {
                    markProcessed(subid, 'retry', {
                        tries,
                        nextAttemptAt: now + ATTEMPT_RETRY_DELAY_MS
                    });

                    log(`Временная ошибка: sub ${subid} — ${message}.`);
                }
            }
        }

        state.queue = state.queue.filter(item => item !== subid);
        saveState();

        await sleep(ACTIVATE_PAUSE_MS);
    }

    const remaining = [...list].filter(subid => {
        if (ownedSubs.has(subid)) {
            return false;
        }

        const record = state.processed[subid];

        return !record || record.status === 'retry';
    }).length;

    log(
        `Активировано за прогон: ${activated} (попыток: ${attempts}). ` +
        `Проверено: ${checked}. ` +
        `Осталось необработанных: ${remaining}` +
        (stoppedBy ? ` (остановлено: ${stoppedBy})` : '') +
        '.'
    );

    state.lastRun = Date.now();
    saveState();

    finish('Готово.');
};

user.on('loggedOn', () => {
    log('Вход выполнен.');

    setTimeout(() => {
        run().catch(error => {
            console.error(`Ошибка прогона: ${error.message}`);
            finish('Прогон прерван ошибкой.');
        });
    }, LOGON_SETTLE_MS);
});

if (fs.existsSync(TOKEN_FILE)) {
    log('Вхожу по сохранённому refresh token...');

    user.logOn({
        refreshToken: fs.readFileSync(TOKEN_FILE, 'utf8').trim()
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
        'Запустите node freepackages.js вручную.'
    );

    process.exit(1);
}