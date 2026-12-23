#!/usr/bin/env node
'use strict';

// promo_claim.js — автоматическое добавление бесплатных раздач Steam.
//
// Роли скриптов конвейера:
//   promo_claim.js — живые раздачи: скан поиска магазина (то, что раздаётся
//     прямо сейчас) + PICS-дельта (момент запуска нового промо);
//   freepackages.js — зачистка исторического списка бесплатных пакетов.
//
// Источник 1 — скан поиска магазина (maxprice=free, specials):
//   приложения из выдачи проверяются через appdetails; если is_free === true
//   и приложения нет в библиотеке — кандидат. Активация: перебор пакетов
//   приложения через store.addFreeLicense(subid) (Steam отклоняет платные
//   sub, это безопасно), затем fallback user.requestFreeLicense(appid).
//   Особенность Free to Keep: промо-subid часто не имеет странички в
//   магазине, поэтому packagedetails для таких раздач бесполезен —
//   отсюда перебор пакетов.
//
// Источник 2 — PICS-дельта изменённых пакетов:
//   каждый пакет проверяется анонимно через packagedetails; промо —
//   price.final === 0 при price.initial > 0 (промо со страничкой).
//
// Фильтр карточек (category 29) опционален: config.promoClaimCardsOnly,
// по умолчанию выключен — лицензии Free to Keep карточки не дропают
// никогда (документация Steamworks), скрипт строит библиотеку.
//
// Состояние: data/promo_state.json
//
// dataDirectory у скрипта собственный (data/promo): уникальный machineID
// исключает LogonSessionReplaced при параллельных запусках catchup/
// freepackages на том же аккаунте. При eresult 34 (если сессию всё же
// заменили) прогон продолжается по web-cookies.
//
// Lock: в файл пишется PID; при следующем запуске процесс под ним
// проверяется через process.kill(pid, 0). Lock от мёртвого процесса
// (kill -9, обрыв SSH) удаляется автоматически.
//
// Запуск: node promo_claim.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');
const SteamStore = require('steamstore');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
// Собственная папка steam-user: уникальный machineID, чтобы сессия
// не конфликтовала с catchup/freepackages на том же аккаунте.
const USER_DATA = path.join(DATA, 'promo');
const TOKEN_FILE = path.join(DATA, 'token_promo_claim.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}
const OWNED_FILE = path.join(DIR, 'all_owned_apps.txt');
const STATE_FILE = path.join(DATA, 'promo_state.json');
const LOCK_FILE = path.join(DATA, 'promo_claim.lock');

const MAX_PENDING_PER_RUN = 12000;
const STORE_CHECK_LIMIT_PER_RUN = 1000;
const STORE_CHECK_PAUSE_MS = 1800;
const STORE_REQUEST_TIMEOUT_MS = 20000;
const STORE_MAX_CONSECUTIVE_FAILURES = 10;
const STORE_REGION = 'ru';
const STORE_LANGUAGE = 'russian';

const SEARCH_PATH = '/search/?maxprice=free&specials=1&ndl=1';
const SEARCH_APPS_LIMIT = 12;
const SEARCH_PAUSE_MS = 1500;

const CARDS_CATEGORY_ID = 29;
const CARDS_CHECK_LIMIT_PER_RUN = 40;

const MAX_CLAIM_PER_RUN = 15;
const CLAIM_PAUSE_MS = 5000;
const CLAIM_SUB_ATTEMPTS_LIMIT = 6;

const MAX_RETRY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 30 * 60 * 1000;

const LOOKBACK_LIMIT = 5000;
const LOCK_FRESH_MS = 60 * 60 * 1000;
const LOGON_SETTLE_MS = 5000;
const WEB_SESSION_TIMEOUT_MS = 45000;
const CHECKED_TTL_MS = 24 * 60 * 60 * 1000;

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

const claimCardsOnly = config.promoClaimCardsOnly === true;
const searchEnabled = config.promoScanSearch !== false;

if (!fs.existsSync(DATA)) {
    fs.mkdirSync(DATA, { recursive: true });
}

if (!fs.existsSync(USER_DATA)) {
    fs.mkdirSync(USER_DATA, { recursive: true });
}

// Lock с проверкой живости процесса: блокирует только живой свежий
// прогон; lock от умершего процесса удаляется без ручного вмешательства.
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
            // ESRCH — процесса нет, lock мёртв; EPERM — процесс есть,
            // но не наш, на всякий случай считаем живым.
            lockAlive = error.code === 'EPERM';
        }
    }
}

if (lockAlive) {
    const lockAge = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;

    if (lockAge < LOCK_FRESH_MS) {
        console.log(
            'promo_claim уже запущен: живой lock-файл. Выходим.'
        );

        process.exit(0);
    }

    console.log(
        'Lock указывает на живой процесс, но старше часа — ' +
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
    claimed: {},
    checked: {}
});

state.pending = Array.isArray(state.pending)
    ? state.pending
    : [];

state.retry = state.retry || {};
state.claimed = state.claimed || {};
state.checked = state.checked || {};

// Терминальные вердикты (персистентные): Steam не выдаст лицензию ни при
// каких повторах — DLC без базовой игры и т. п. Уважается обоими
// источниками кандидатов; удаляется только вручную.
state.terminal = state.terminal || {};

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

// Сессия без pics-кэша: собственная папка steam-user даёт уникальный
// machineID — Steam не считает запуск «тем же клиентом» и не гасит
// сессии других скриптов конвейера.
const user = new SteamUser({
    dataDirectory: USER_DATA,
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
    // Фиксируем язык магазина: ответы addFreeLicense приходят на языке
    // аккаунта, а терминальная классификация в claimCandidate опирается
    // на формулировки. Убираем родную куку Steam_Language и ставим
    // русскую — шаблоны работают на любом сервере. Страховка, если
    // кука не применилась (прокси, кэш), — английский дублёр в
    // регулярном выражении отказов.
    const sessionCookies = (Array.isArray(cookies) ? cookies : [])
        .filter(cookie => !/^Steam_Language=/i.test(cookie));

    sessionCookies.push(
        'Steam_Language=russian; Path=/; ' +
        'Domain=store.steampowered.com; Secure'
    );

    webSessionCookies = sessionCookies;

    log(
        `Web session получена: cookies=${sessionCookies.length}.`
    );

    try {
        if (typeof store.setCookies === 'function') {
            store.setCookies(sessionCookies);
        } else if (typeof store.setCookie === 'function') {
            sessionCookies.forEach(cookie =>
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
    if (error.eresult === 34) {
        // LogonSessionReplaced: нас выкинул другой вход в тот же
        // аккаунт. HTTP-сессия (cookies) жива — продолжаем прогон.
        log('Сессию Steam заменил другой вход; продолжаю по web cookies.');

        return;
    }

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

// Анонимный магазинный запрос: без токенов, без cookies, без входа.
const storeFetch = async relativePath => {
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        STORE_REQUEST_TIMEOUT_MS
    );

    try {
        const response = await fetch(
            `https://store.steampowered.com${relativePath}`,
            {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'Mozilla/5.0 (X11; FreeBSD amd64) promo_claim/1.0'
                },
                signal: controller.signal
            }
        );

        if (response.status === 404) {
            return { status: 404 };
        }

        if (response.status === 429) {
            return { status: 429 };
        }

        if (!response.ok) {
            return { status: response.status };
        }

        const body = await response.json();

        return {
            status: 200,
            body
        };
    } catch (error) {
        return {
            status: 0,
            error
        };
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
        return {
            ok: false,
            status: result.status
        };
    }

    const entry = result.body && result.body[subid];
    const data = entry && entry.data;

    if (!data) {
        return {
            ok: false,
            status: 200,
            noPage: true
        };
    }

    const price = data.price || null;

    const apps = (Array.isArray(data.apps) ? data.apps : [])
        .map(item => ({
            appid: Number(item.id),
            name: (item.description || '').trim()
        }))
        .filter(item => item.appid > 0);

    return {
        ok: true,
        name: data.name || '',
        price,
        apps,
        // Промо со страничкой: обычная цена есть, сейчас ноль.
        isPromo:
            !!price &&
            Number(price.final) === 0 &&
            Number(price.initial) > 0
    };
};

const fetchAppDetails = async appid => {
    const result = await storeFetch(
        `/api/appdetails?appids=${appid}` +
        `&cc=${STORE_REGION}&l=${STORE_LANGUAGE}`
    );

    if (result.status !== 200) {
        return {
            ok: false,
            status: result.status
        };
    }

    const entry = result.body && result.body[appid];
    const data = entry && entry.data;

    if (!data) {
        return {
            ok: false,
            status: 200,
            noData: true
        };
    }

    const categories = Array.isArray(data.categories)
        ? data.categories
        : [];

    return {
        ok: true,
        name: data.name || '',
        type: data.type || '',
        isFree: data.is_free === true,
        packages: (Array.isArray(data.packages) ? data.packages : [])
            .map(Number)
            .filter(subid => subid > 0),
        hasCards: categories.some(
            category => Number(category.id) === CARDS_CATEGORY_ID
        )
    };
};

// Классификация PICS-очереди через магазинный API.
// Возвращает map subid -> { name, apps } для промо со страничкой.
const classifyQueue = async queue => {
    const promos = new Map();
    let checkedCount = 0;
    let failures = 0;
    let stoppedBy = null;

    for (const subid of queue) {
        if (checkedCount >= STORE_CHECK_LIMIT_PER_RUN) {
            stoppedBy = `лимит ${STORE_CHECK_LIMIT_PER_RUN} проверок за прогон`;
            break;
        }

        if (failures >= STORE_MAX_CONSECUTIVE_FAILURES) {
            stoppedBy = `${STORE_MAX_CONSECUTIVE_FAILURES} ошибок подряд`;
            break;
        }

        const detail = await fetchPackageDetails(subid);

        if (detail.status === 429) {
            log(
                `Магазин вернул 429 на subid ${subid}; ` +
                'останавливаю проверки до следующего прогона.'
            );

            stoppedBy = 'HTTP 429 от магазина';
            state.pending.push(subid);
            break;
        }

        if (
            !detail.ok &&
            (detail.status === 0 || detail.status >= 500)
        ) {
            failures += 1;
            state.pending.push(subid);

            await sleep(STORE_CHECK_PAUSE_MS);
            continue;
        }

        failures = 0;
        checkedCount += 1;

        if (detail.ok && detail.isPromo && detail.apps.length) {
            state.checked[subid] = {
                checkedAt: new Date().toISOString(),
                promo: true
            };

            promos.set(subid, detail);

            log(
                `Промо-пакет (PICS): sub ${subid} — ` +
                `${detail.name || 'без названия'} ` +
                `(${detail.apps.length} приложений).`
            );
        } else {
            state.checked[subid] = {
                checkedAt: new Date().toISOString(),
                promo: false
            };
        }

        await sleep(STORE_CHECK_PAUSE_MS);
    }

    state.pending = [...new Set(state.pending)].filter(
        subid => Number.isInteger(subid) && subid > 0
    );

    if (stoppedBy) {
        log(`PICS-классификация остановлена: ${stoppedBy}.`);
    }

    saveState();

    return promos;
};

const extractSearchAppIds = html => {
    const ids = new Set();
    const pattern = /data-ds-appid="(\d+)"/g;
    let match;

    while ((match = pattern.exec(html)) !== null) {
        const appid = Number(match[1]);

        if (appid > 0) {
            ids.add(appid);
        }
    }

    return [...ids];
};

const scanStoreSpecials = async () => {
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        STORE_REQUEST_TIMEOUT_MS
    );

    try {
        const response = await fetch(
            `https://store.steampowered.com${SEARCH_PATH}`,
            {
                headers: {
                    Accept: 'text/html',
                    'User-Agent': 'Mozilla/5.0 (X11; FreeBSD amd64) promo_claim/1.0'
                },
                signal: controller.signal
            }
        );

        if (!response.ok) {
            log(`Скан раздач: HTTP ${response.status} — пропускаю.`);
            return [];
        }

        return extractSearchAppIds(await response.text());
    } catch (error) {
        log(`Скан раздач не удался: ${error.message}.`);
        return [];
    } finally {
        clearTimeout(timer);
    }
};

const addFreeLicense = subid =>
    new Promise(resolve => {
        try {
            store.addFreeLicense(subid, error => {
                if (error) {
                    resolve({
                        ok: false,
                        error
                    });

                    return;
                }

                resolve({
                    ok: true
                });
            });
        } catch (error) {
            resolve({
                ok: false,
                error
            });
        }
    });

const requestFreeLicense = appid =>
    new Promise(resolve => {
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

                    resolve({
                        ok:
                            grantedApps.length > 0 ||
                            grantedPackages.length > 0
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

// Активация кандидата: перебор пакетов через addFreeLicense
// (платные Steam отклоняет сам, попытка безопасна), затем fallback.
//
// Терминальный вердикт: если ни один пакет не выдан и среди отказов был
// явный «Не удалось добавить этот продукт» — наиболее вероятная причина
// в том, что Steam не может выдать лицензию вовсе (DLC требует базовую
// игру и т. п.). Повторы результат не изменят: помечаем candidate.terminal.
// Язык ответов фиксирован кукой Steam_Language (см. webSession выше),
// а английский дублёр в регулярном выражении — страховка на случай,
// если кука где-то не применилась.
// Одиночный отказ платного саба при живом промо-сабе сюда не попадает —
// промо-саб выдал бы лицензию раньше.
const claimCandidate = async candidate => {
    const attempts = candidate.subs.slice(
        0,
        CLAIM_SUB_ATTEMPTS_LIMIT
    );

    let sawRefusal = false;

    for (const subid of attempts) {
        if (exiting) {
            return null;
        }

        const result = await addFreeLicense(subid);

        if (result.ok) {
            return {
                method: 'store',
                subid
            };
        }

        const message = String(
            (result.error && result.error.message) || ''
        );

        if (
            /не удалось добавить|cannot be added|there was a problem adding this product/i.test(message)
        ) {
            sawRefusal = true;
        }

        log(
            `sub ${subid} не выдан: ` +
            `${message || 'отказ'}.`
        );

        await sleep(CLAIM_PAUSE_MS / 5);
    }

    if (sawRefusal) {
        candidate.terminal = true;
    }

    return null;
};

const run = async () => {
    const {
        names,
        owned
    } = loadOwnedSnapshot();

    log(
        `В снимке библиотеки appid: ${owned.size}.`
    );

    const queued = [...new Set(state.pending)]
        .filter(subid =>
            Number.isInteger(subid) && subid > 0
        );

    if (queued.length) {
        log(
            `В PICS-очереди с прошлого запуска: ${queued.length} пакетов.`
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

    let queue = [...new Set([...queued, ...changedPackageIds])];

    if (queue.length > MAX_PENDING_PER_RUN) {
        log(
            `Очередь слишком большая: ${queue.length}. ` +
            `Обрабатываю первые ${MAX_PENDING_PER_RUN}.`
        );

        queue = queue.slice(0, MAX_PENDING_PER_RUN);
    }

    const now = Date.now();

    const freshChecked = new Set(
        Object.entries(state.checked)
            .filter(([, info]) => {
                const checkedAt = Date.parse(info.checkedAt);

                return (
                    Number.isFinite(checkedAt) &&
                    now - checkedAt < CHECKED_TTL_MS
                );
            })
            .map(([subid]) => Number(subid))
    );

    const toCheck = queue
        .filter(subid => !freshChecked.has(subid))
        .slice(0, STORE_CHECK_LIMIT_PER_RUN);

    const remainder = queue.filter(
        subid => !toCheck.includes(subid) && !freshChecked.has(subid)
    );

    state.pending = remainder;

    const seenAppIds = new Set();
    const claimedAppIds = new Set(
        Object.keys(state.claimed).map(Number)
    );

    let candidates = [];

    // Источник 1: PICS-дельта → промо-пакеты со страничкой.
    if (toCheck.length) {
        log(
            `Классифицирую через магазинный API: ${toCheck.length} пакетов ` +
            `(лимит ${STORE_CHECK_LIMIT_PER_RUN}).`
        );

        const promos = await classifyQueue(toCheck);

        for (const [subid, detail] of promos) {
            for (const app of detail.apps) {
                if (owned.has(app.appid)) {
                    continue;
                }

                if (claimedAppIds.has(app.appid)) {
                    continue;
                }

                if (state.terminal[app.appid]) {
                    continue;
                }

                const retry = state.retry[app.appid];

                if (retry && now < retry.nextAttemptAt) {
                    continue;
                }

                if (seenAppIds.has(app.appid)) {
                    continue;
                }

                seenAppIds.add(app.appid);

                candidates.push({
                    appid: app.appid,
                    name:
                        app.name ||
                        names.get(app.appid) ||
                        'без названия',
                    subs: [subid],
                    source: 'pics'
                });
            }
        }

        log(
            `Кандидатов из PICS-дельты: ${candidates.length}.`
        );
    }

    // Источник 2: скан действующих раздач через поиск магазина.
    if (searchEnabled) {
        log(
            `Скан раздач магазина (maxprice=free, specials): ` +
            `до ${SEARCH_APPS_LIMIT} приложений...`
        );

        const searchAppIds = (await scanStoreSpecials())
            .slice(0, SEARCH_APPS_LIMIT);

        for (const appid of searchAppIds) {
            if (exiting) {
                break;
            }

            if (
                owned.has(appid) ||
                claimedAppIds.has(appid) ||
                seenAppIds.has(appid)
            ) {
                continue;
            }

            const retry = state.retry[appid];

            if (retry && now < retry.nextAttemptAt) {
                continue;
            }

            if (state.terminal[appid]) {
                continue;
            }

            const info = await fetchAppDetails(appid);

            if (
                !info.ok ||
                !info.isFree ||
                !info.packages.length
            ) {
                await sleep(SEARCH_PAUSE_MS);
                continue;
            }

            seenAppIds.add(appid);

            candidates.push({
                appid,
                name: info.name || 'без названия',
                subs: info.packages,
                source: 'search'
            });

            log(
                `Раздача из поиска: appid ${appid} — ` +
                `${info.name}, пакетов: ${info.packages.length}.`
            );

            await sleep(SEARCH_PAUSE_MS);
        }
    }

    log(
        `Кандидатов после фильтра библиотеки и retry: ${candidates.length}.`
    );

    // Опциональный фильтр «только карточные игры».
    if (claimCardsOnly && candidates.length) {
        const cardsCheck = candidates.slice(
            0,
            CARDS_CHECK_LIMIT_PER_RUN
        );

        const withCards = [];

        for (const candidate of cardsCheck) {
            const info = await fetchAppDetails(candidate.appid);

            if (info.ok && info.hasCards) {
                withCards.push({
                    ...candidate,
                    name: info.name || candidate.name
                });
            } else {
                log(
                    `appid ${candidate.appid}: карточек нет ` +
                    `(или не удалось проверить) — пропущен.`
                );
            }

            await sleep(STORE_CHECK_PAUSE_MS);
        }

        candidates = withCards;

        log(
            `После фильтра карточек осталось кандидатов: ${candidates.length}.`
        );
    }

    let addedCount = 0;

    if (candidates.length) {
        await waitForWebSession();

        const toClaim = candidates.slice(0, MAX_CLAIM_PER_RUN);

        if (candidates.length > MAX_CLAIM_PER_RUN) {
            log(
                `Лимит прогона: ${MAX_CLAIM_PER_RUN}. ` +
                'Остальные будут обработаны в следующем запуске.'
            );
        }

        for (const candidate of toClaim) {
            if (exiting) {
                break;
            }

            log(
                `Активирую: appid ${candidate.appid} — ` +
                `${candidate.name} (источник: ${candidate.source}).`
            );

            const claimed = await claimCandidate(candidate);

            if (claimed) {
                addedCount += 1;

                state.claimed[candidate.appid] = {
                    subid: claimed.subid,
                    method: claimed.method,
                    source: candidate.source,
                    claimedAt: new Date().toISOString()
                };

                delete state.retry[candidate.appid];

                log(
                    `Добавлено: appid ${candidate.appid}, ` +
                    `${candidate.name}, subid ${claimed.subid}.`
                );
            } else if (candidate.terminal) {
                delete state.retry[candidate.appid];

                state.terminal[candidate.appid] = {
                    at: new Date().toISOString(),
                    note: 'Steam не выдаёт лицензию (вероятно, DLC без базовой игры)'
                };

                saveState();

                log(
                    `appid ${candidate.appid} (${candidate.name}): ` +
                    'Steam не выдаёт лицензию — частая причина: DLC требует ' +
                    'базовую игру. Повторов не будет.'
                );
            } else {
                const fallbackResult =
                    await requestFreeLicense(candidate.appid);

                if (fallbackResult.ok) {
                    addedCount += 1;

                    state.claimed[candidate.appid] = {
                        method: 'requestFreeLicense',
                        source: candidate.source,
                        claimedAt: new Date().toISOString()
                    };

                    delete state.retry[candidate.appid];

                    log(
                        `Добавлено через requestFreeLicense: ` +
                        `appid ${candidate.appid}, ${candidate.name}.`
                    );
                } else {
                    const retry = state.retry[candidate.appid] || {
                        attempts: 0,
                        lastAttemptAt: 0
                    };

                    retry.attempts += 1;
                    retry.lastAttemptAt = now;
                    retry.nextAttemptAt = now + RETRY_DELAY_MS;

                    state.retry[candidate.appid] = retry;

                    log(
                        `Не удалось добавить appid ${candidate.appid} ` +
                        `(${candidate.name}): попытка ` +
                        `${retry.attempts}/${MAX_RETRY_ATTEMPTS}.`
                    );

                    if (retry.attempts >= MAX_RETRY_ATTEMPTS) {
                        log(
                            `appid ${candidate.appid} больше не будет ` +
                            'повторяться до ручной очистки state.retry.'
                        );

                        delete state.retry[candidate.appid];
                    }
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
    } else {
        log(
            'Подходящих новых бесплатных раздач не найдено.'
        );
    }

	if (gap > LOOKBACK_LIMIT) {
		log(
			`Окно ${gap} больше ${LOOKBACK_LIMIT} — ` +
			'сдвигаю PICS-точку на текущий номер, старые изменения пропускаю.'
		);

		state.since = currentChangeNumber;
	} else {
        log(
            `В очереди осталось ${state.pending.length} пакетов; ` +
            `точка PICS остаётся ${state.since}.`
        );
    }

    state.since = currentChangeNumber; state.lastRun = Date.now();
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
