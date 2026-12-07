#!/usr/bin/env node
'use strict';

// promo_claim.js — автоматическое добавление бесплатных раздач Steam
// ("Free to Keep" — «бесплатно навсегда, пока идёт акция»). Версия 6.
//
// Что исправлено в этой версии (по документации steam-user/steamstore):
//   1. Убран несуществующий метод getPICSChanges — используется
//      getProductChanges. Его коллбек исторически имеет разные порядки
//      аргументов в разных версиях steam-user, поэтому парсинг защищён.
//   2. Убран getOwnedApps: он синхронный, требует enablePicsCache и
//      события ownershipCached; без кэша он выбрасывал «PICS cache is
//      not enabled» (именно её мы и видели). Владение играми теперь
//      проверяется по снимку all_owned_apps.txt — как в claim.js.
//   3. Текущий номер изменения берётся из ответа getProductChanges,
//      а не из changenumber приложения 730 (это номер его последнего
//      обновления, а не текущий глобальный — отсюда гигантская
//      «дельта с 41721488»).
//   4. requestFreeLicense НЕ работает с промо-раздачами (Free to Keep).
//      Промо-пакеты добавляются через steamstore addFreeLicense(subID),
//      f2p/free-on-demand — через requestFreeLicense(appID) как фолбэк.
//
// Как работает скрипт:
//   1. Вход по сохранённому refresh token.
//   2. Дельта изменений PICS с прошлого прогона (счётчик в
//      data/promo_state.json — с claim.js не конфликтует).
//   3. Данные изменённых пакетов: billingtype = 0 (NoCost) — игры пакета
//      кандидаты, если их нет в снимке библиотеки.
//   4. Претенденты добавляются: сначала addFreeLicense(subid) (промо),
//      при отказе — requestFreeLicense([appid]) (f2p/free-on-demand).
//      Не добавившиеся после 3 попыток паркуются на неделю.
//
// ВАЖНО: Steam отдаёт изменения только в пределах последних ~5000
// номеров изменения. При перерыве дольше этого окна дельта пустая —
// скрипт предупредит в логе и перезапустит точку отсчёта. Раздачи,
// случившиеся целиком внутри пропущенного окна, этим прогоном не
// видны; поэтому прогоны лучше держать не реже чем раз в 3-4 часа.
//
// Требуется модуль steamstore: npm install steamstore
// Ключ Web API не нужен. Запуск: node promo_claim.js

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

// Максимум пакетов дельты, разбираемых за один прогон.
const MAX_SUBIDS = 12000;
// Пакетов за один запрос getProductInfo.
const PRODUCT_INFO_CHUNK = 300;
// Пауза между чанками getProductInfo, мс.
const CHUNK_PAUSE_MS = 400;
// Максимум промо-пакетов, добавляемых за один прогон.
const MAX_CLAIM_PER_RUN = 30;
// Пауза между запросами addFreeLicense, мс.
const CLAIM_PAUSE_MS = 2500;
// Пауза между пачками requestFreeLicense, мс.
const BATCH_PAUSE_MS = 3000;
// Сколько неудачных попыток подряд до парковки.
const MAX_ATTEMPTS = 3;
// На сколько парковать застрявших, мс (неделя).
const PARK_MS = 7 * 24 * 60 * 60 * 1000;
// Окно просмотра изменений Steam (примерно).
const LOOKBACK_LIMIT = 5000;
// Свежесть замка, мс (старше — считаем прошлый запуск упавшим).
const LOCK_FRESH_MS = 60 * 60 * 1000;
// Задержка запуска работы после loggedOn, мс.
const LOGON_SETTLE_MS = 5000;
// Ожидание веб-сессии для steamstore, мс.
const WEB_SESSION_TIMEOUT_MS = 30000;

let config = {};

try {
    config = JSON.parse(
        fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
    );
} catch (e) {
    console.error(`Не удалось прочитать config.json: ${e.message}`);
    process.exit(1);
}

if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);

// Замок от параллельного запуска: если свежий lock есть — выходим.
const LOCK = path.join(DATA, 'promo_claim.lock');

if (fs.existsSync(LOCK)) {
    const age = Date.now() - fs.statSync(LOCK).mtimeMs;

    if (age < LOCK_FRESH_MS) {
        console.log('promo_claim уже запущен (замок свежий). Выходим.');
        process.exit(0);
    }

    console.log('Замок устарел (старше часа) — считаю прошлый запуск упавшим.');
}

fs.writeFileSync(LOCK, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch { /* уже нет */ } });

const readJSON = (f, def) => {
    try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
        return def;
    }
};

const writeJSON = (f, v) => {
    try {
        fs.writeFileSync(f, JSON.stringify(v, null, 2));
    } catch (e) {
        console.warn(`Не удалось сохранить ${f}: ${e.message}`);
    }
};

const state = readJSON(STATE_FILE, {
    since: 0,
    lastRun: 0,
    attempts: {},
    parked: {}
});

state.attempts = state.attempts || {};
state.parked = state.parked || {};

const saveState = () => writeJSON(STATE_FILE, state);

const sleep = ms => new Promise(r => setTimeout(r, ms));

const hhmm = () => {
    const d = new Date();
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
};

const log = msg => console.log(`[${hhmm()}] ${msg}`);

// Снимок библиотеки: appid -> название, и множество appid.
const loadSnapshot = () => {
    const names = new Map();
    const owned = new Set();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\t(.*)$/);

            if (m) {
                names.set(Number(m[1]), m[2]);
                owned.add(Number(m[1]));
            }
        }
    } catch { /* снимка нет — работаем только с попытками */ }

    return { names, owned };
};

const user = new SteamUser({
    dataDirectory: DATA,
    renewRefreshTokens: true
});

const store = new SteamStore({ timeout: 30000 });
let webSessionCookies = null;

const setStoreCookies = cookies => {
    if (typeof store.setCookies === 'function') {
        store.setCookies(cookies);
    } else {
        (cookies || []).forEach(c => store.setCookie(c));
    }
};

user.on('refreshToken', token => fs.writeFileSync(TOKEN_FILE, token));

user.on('webSession', (sid, cookies) => {
    webSessionCookies = cookies;
    setStoreCookies(cookies);
});

const askCode = q => new Promise(resolve => {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    rl.question(q, a => {
        rl.close();
        resolve(a.trim());
    });
});

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error('Нужен код Steam Guard, а запуск без терминала. Запустите promo_claim.js вручную.');
        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

let exiting = false;

const finish = message => {
    if (exiting) return;
    exiting = true;

    if (message) log(message);

    console.log('Завершаю сессию.');

    try {
        user.logOff();
    } catch { /* уже вышли */ }

    // Выходим сразу: отложенные коллбеки steam-user после logOff
    // больше не смогут бросить исключение.
    process.exit(0);
};

user.on('playingState', blocked => {
    if (blocked) {
        log('Аккаунт занят другим клиентом — уступаю.');
        finish();
    }
});

user.on('error', err => {
    console.error(`Ошибка: ${err.message} | eresult: ${err.eresult}`);

    if (fs.existsSync(TOKEN_FILE) && err.eresult === 5) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node promo_claim.js вручную — скрипт запросит пароль и код.'
        );
    }

    process.exit(1);
});

// Ожидание веб-сессии (нужна steamstore для addFreeLicense).
const waitForWebSession = () => new Promise((resolve, reject) => {
    if (webSessionCookies) return resolve(webSessionCookies);

    const t0 = Date.now();
    const iv = setInterval(() => {
        if (exiting) {
            clearInterval(iv);
            return reject(new Error('выход'));
        }

        if (webSessionCookies) {
            clearInterval(iv);
            return resolve(webSessionCookies);
        }

        if (Date.now() - t0 > WEB_SESSION_TIMEOUT_MS) {
            clearInterval(iv);
            return reject(new Error('веб-сессия не получена'));
        }
    }, 500);
});

// Данные пакетов чанком.
const productInfo = subids => new Promise((resolve, reject) => {
    user.getProductInfo([], subids, true, (err, apps, packages) => {
        if (err) return reject(err);
        resolve(packages || {});
    });
});

// Дельта изменений PICS через getProductChanges. Коллбек в разных
// версиях steam-user имеет разный порядок аргументов — распознаём.
const picsChanges = since => new Promise((resolve, reject) => {
    const seen = new Set();
    const appsOut = [];
    const pkgsOut = [];
    let cursor = since;

    const step = attempt => {
        user.getProductChanges(cursor, (err, a1, a2, a3) => {
            if (err) return reject(err);

            let cur;
            let appsRaw;
            let pkgsRaw;

            if (typeof a1 === 'number') {
                // (err, currentChangeNumber, appChanges, packageChanges)
                cur = a1;
                appsRaw = a2 || [];
                pkgsRaw = a3 || [];
            } else {
                // (err, appChanges, packageChanges, currentChangeNumber)
                appsRaw = a1 || [];
                pkgsRaw = a2 || [];
                cur = a3;
            }

            if (!Number.isFinite(cur)) {
                return reject(new Error('Не удалось определить номер изменения'));
            }

            for (const a of appsRaw) {
                if (!a || !a.appid) continue;

                const key = `a${a.appid}`;

                if (seen.has(key)) continue;
                seen.add(key);
                appsOut.push({
                    appid: Number(a.appid),
                    changenumber: Number(a.change_number || a.changenumber || 0),
                    needs_token: !!a.needs_token
                });
            }

            for (const p of pkgsRaw) {
                if (!p || !p.packageid) continue;

                const key = `p${p.packageid}`;

                if (seen.has(key)) continue;
                seen.add(key);
                pkgsOut.push({
                    packageid: Number(p.packageid),
                    changenumber: Number(p.change_number || p.changenumber || 0),
                    needs_token: !!p.needs_token
                });
            }

            const total = appsOut.length + pkgsOut.length;

            // Страница заполнена целиком — возможно, есть ещё изменения.
            if (attempt < 4 && total > 0 && total % 5000 === 0) {
                const nums = [...appsOut, ...pkgsOut]
                    .map(x => x.changenumber)
                    .filter(n => n > cursor);
                const next = nums.length ? Math.max(...nums) : 0;

                if (next > cursor) {
                    cursor = next;
                    return step(attempt + 1);
                }
            }

            resolve({ current: cur, apps: appsOut, packages: pkgsOut });
        });
    };

    step(0);
});

// Промо-раздача: добавить через магазин.
const addFreeLicense = subid => new Promise(resolve => {
    try {
        store.addFreeLicense(subid, err => resolve(err || null));
    } catch (e) {
        resolve(e);
    }
});

// free-on-demand: добавить через CM.
const requestFreeLicense = appids => new Promise(resolve => {
    try {
        user.requestFreeLicense(appids, (err, ...rest) => {
            if (err) return resolve({ err });

            const granted = rest
                .filter(x => Array.isArray(x))
                .reduce((s, x) => s + x.length, 0);

            resolve({ grantedApps: granted > 0 });
        });
    } catch (e) {
        resolve({ err: e });
    }
});

const run = async () => {
    const { names, owned } = loadSnapshot();

    log(`Известно принадлежащих аккаунту приложений (снимок): ${owned.size}.`);

    // Первый аргумент: с какой точки запрашивать изменения.
    const startSince = state.since || 1;

    const { current: cur, packages: pkgChanges } = await picsChanges(startSince);

    // Первый запуск: только фиксируем точку отсчёта.
    if (!state.since) {
        state.since = cur;
        state.lastRun = Date.now();
        saveState();

        log(`Первый запуск — точка отсчёта: ${cur}. ` +
            `С следующего прогона начну следить за изменениями пакетов.`);
        finish();
        return;
    }

    let subids = pkgChanges
        .filter(p => !p.needs_token)
        .map(p => p.packageid)
        .filter(n => n > 0);

    const gap = cur - state.since;

    log(`Изменений пакетов в дельте: ${subids.length} ` +
        `(с ${state.since} по ${cur}, окно ${gap}).`);

    // Дельта вышла за окно просмотра Steam — часть изменений пропущена.
    if (gap > LOOKBACK_LIMIT) {
        log(`ВНИМАНИЕ: окно ${gap} больше лимита Steam (~${LOOKBACK_LIMIT}). ` +
            `Изменения вне окна этим прогоном не видны — раздачи, случившиеся ` +
            `целиком внутри перерыва, могут быть пропущены.`);
    }

    if (subids.length > MAX_SUBIDS) {
        log(`Слишком много — беру первые ${MAX_SUBIDS}, остальное в следующем прогоне.`);
        subids = subids.slice(0, MAX_SUBIDS);
    }

    // Разбираем изменённые пакеты: ищем billingtype = 0 (NoCost).
    const freeApps = new Map(); // appid -> subid
    const billingCounts = {};

    for (let i = 0; i < subids.length; i += PRODUCT_INFO_CHUNK) {
        if (exiting) break;

        const chunk = subids.slice(i, i + PRODUCT_INFO_CHUNK);
        let pkgs;

        try {
            pkgs = await productInfo(chunk);
        } catch (e) {
            log(`getProductInfo: ошибка (${e.message}), чанк пропущен.`);
            continue;
        }

        for (const [subid, pkg] of Object.entries(pkgs)) {
            if (!pkg || pkg.invalid) continue;

            const bt = Number(pkg.billingtype);

            billingCounts[bt] = (billingCounts[bt] || 0) + 1;

            if (bt !== 0) continue;

            const ids = (Array.isArray(pkg.appids) ? pkg.appids : [])
                .map(Number)
                .filter(n => n > 0);

            for (const a of ids) {
                if (!freeApps.has(a)) freeApps.set(a, Number(subid));
            }
        }

        await sleep(CHUNK_PAUSE_MS);
    }

    const btSummary = Object.entries(billingCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([bt, n]) => `${bt}: ${n}`)
        .join(', ');

    log(`Бесплатных пакетов среди изменённых: ${freeApps.size} ` +
        `(billingtype: ${btSummary || 'нет данных'}).`);

    const now = Date.now();

    const candidates = [...freeApps.keys()].filter(a =>
        !owned.has(a) &&
        !(state.parked[a] && now < state.parked[a])
    );

    log(`Кандидатов на добавление: ${candidates.length}.`);

    candidates.slice(0, 8).forEach(a =>
        log(`  ${a} — ${names.get(a) || '(название не в снимке)'} ` +
            `(пакет ${freeApps.get(a)})`)
    );

    let added = 0;
    const claimed = new Set();

    if (candidates.length) {
        // Для запросов в магазин нужна веб-сессия.
        await waitForWebSession();

        const toClaim = candidates.slice(0, MAX_CLAIM_PER_RUN);

        if (candidates.length > MAX_CLAIM_PER_RUN) {
            log(`Лимит прогона: добавляю первые ${MAX_CLAIM_PER_RUN}, ` +
                `остальные — в следующем.`);
        }

        // Промо-раздачи: по одному пакету через магазин.
        for (const appid of toClaim) {
            if (exiting) break;

            const subid = freeApps.get(appid);

            const err = await addFreeLicense(subid);

            if (!err) {
                added += 1;
                claimed.add(appid);

                log(`Добавлено (промо): ${appid} — ` +
                    `${names.get(appid) || '(название не в снимке)'}.`);

                delete state.attempts[appid];
            } else {
                log(`addFreeLicense(${subid}): ${err.message || err} ` +
                    `— попробую через requestFreeLicense.`);

                const res = await requestFreeLicense([appid]);

                if (res.grantedApps) {
                    added += 1;
                    claimed.add(appid);

                    log(`Добавлено (f2p): ${appid} — ` +
                        `${names.get(appid) || '(название не в снимке)'}.`);

                    delete state.attempts[appid];
                }
            }

            await sleep(CLAIM_PAUSE_MS);
        }
    }

    if (added) {
        log(`За прогон добавлено игр: ${added}.`);
    } else if (candidates.length) {
        log('За прогон ничего не добавилось.');
    } else {
        log('Добавлять нечего (бесплатных пакетов в дельте не найдено).');
    }

    // Кандидаты, которых Steam не дал: считаем попытки, паркуем.
    const missing = candidates.filter(a => !claimed.has(a));

    for (const a of missing) {
        const att = state.attempts[a] || { n: 0, last: 0 };

        att.n += 1;
        att.last = now;

        if (att.n >= MAX_ATTEMPTS) {
            state.parked[a] = now + PARK_MS;

            log(`${a} — ${names.get(a) || 'appid'} не добавляется ` +
                `${att.n} прогона подряд, паркую до ` +
                `${new Date(now + PARK_MS).toISOString().slice(0, 10)}.`);

            delete state.attempts[a];
        } else {
            state.attempts[a] = att;
        }
    }

    state.since = cur;
    state.lastRun = Date.now();
    saveState();

    finish('Готово.');
};

// Главная работа запускается после успешного входа, с небольшой
// задержкой: даём steam-user завершить внутреннюю обработку входа
// (включая веб-сессию), иначе возможна гонка с logOff.
user.on('loggedOn', () => {
    setTimeout(() => {
        run().catch(e => {
            console.error(`Ошибка прогона: ${e.message}`);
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
    console.error('Токена нет, а запуск без терминала. Запустите promo_claim.js вручную.');
    process.exit(1);
}
