#!/usr/bin/env node
'use strict';

// card_farm.js — фарм карточек Steam на headless-сервере. Версия 6.13.
//
// Отличия от 6.12.2:
//   1. Ночь делится на циклы по ~2,5 часа: игры запускаются, по окончании
//      цикла останавливаются, страницы карточек опрашиваются (пока игры
//      запущены, счётчики не обновляются), затем те же игры идут дальше.
//      Эффект остановок на скорость выпадения не гарантирован.
//   2. Промежуточные опросы страниц внутри цикла убраны: они ничего не
//      показывали и только отнимали время у игры.
//
// Отличия от 6.12.1:
//   1. После останова игр страницы карточек опрашиваются ещё раз: во время
//      игры число «card drops remaining» обновляется с задержкой (ночь с
//      +6 карточками в инвентаре показывала «0»), а после остановки оно
//      верное. Выпавшие карточки считаются по этому финальному опросу.
//
// Отличия от 6.12:
//   1. После каждого опроса страниц карточек в лог пишется сводка:
//      сколько игр ответило и сколько дропов осталось в сумме.
//   2. Если страница 3 раза подряд не распознана (например, истекла
//      веб-сессия), веб-сессия запрашивается заново.
//
// Отличия от 6.11:
//   1. Выпавшие карточки считаются по странице карточек игры («N card
//      drops remaining»): Web API GetBadges не отдаёт число оставшихся
//      дропов, поэтому раньше скрипт не видел ни одного дропа. Страница
//      опрашивается каждые ~15 минут, выпадения идут в «карточек дропнуло».
//   2. Игра, у которой дропов не осталось, сразу выходит из пачки и
//      помечается «сухой» (карточки по ней получены).
//   3. Длительность пачки считается по часам (опрос страниц не удлиняет её).
//   4. Попытка «без дропов» засчитывается, только если вся пачка за ночь не
//      дала ни одной карточки (SEED_MAX_TRIES ночей — и игра «сухая»).
//
// Отличия от 6.10:
//   1. Пачка играет не фиксированные 200 минут, а до первого дропа или до
//      останова сессии: на ограниченных аккаунтах карточка выпадает не
//      раньше ~3 часов игры, и часто уже после них.
//   2. «Тёплые» игры (≥3 часов playtime или уже сидевшие в пачке, когда
//      страница карточек ещё показывала дропы) идут первыми и могут
//      стартовать, даже если до останова меньше 3 часов.
//   3. После SEED_MAX_TRIES ночей без дропа при дропах на странице игра
//      считается «сухой» на 90 дней.
//
// Отличия от 6.9.1:
//   1. Посев идёт пачкой: до 30 игр одновременно (Steam держит до 32).
//      Многие аккаунты получают первую карточку только после ~3 часов
//      игры, поэтому посев 200 минут; новая пачка стартует, только если до
//      останова осталось не меньше 3 часов.
//   2. В пачку попадают игры, у которых страница карточек показывает
//      «N card drops remaining» (игры без дропов сразу помечаются «сухими»).
//   3. «Сухой» игра становится только если playtime вырос, а страница
//      карточек после посева уже не показывает дропов.
//   4. Фарм тоже пачкой: до 30 игр с дропами одновременно, игры из посева
//      без значка остаются в списке запущенных.
//   5. Playtime запрашивается одним запросом для всех игр.
//
// Отличия от 6.8:
//   1. Перед посевом игра проверяется через магазин (appdetails, категория 29
//      «Steam Trading Cards»). Игры без карточек не сеются.
//      Результат кэшируется в state.cards; запросы идут не чаще раза в 4 с,
//      при 429/403 или серии пустых ответов — пауза 6 минут.
//
// Отличия от 6.7:
//   1. Перед пометкой игры «сухой» проверяется реальный прирост playtime.
//      Если игра не запустилась и playtime вырос меньше чем на 30 минут,
//      «сухой» она не становится — повтор через 3 дня.
//
// Отличия от 6.6:
//   1. Добавлен state.dry — игры, которые уже отдали все карточки.
//      После полного посева без дропа игра помечается «сухой» на 90 дней,
//      чтобы не тратить на неё 2 часа каждые 3 дня.
//   2. Кандидаты и счётчик «без значка» исключают сухие игры.
//   3. state.dry перечитывается при переподключении.
//
// Отличия от 6.5:
//   1. Посев не зацикливается на первых appid: сортировка по времени
//      последнего посева.
//   2. Двойные лицензии исключены из посева.
//   3. state.stuck временный: 7 дней.
//   4. Посев 2 часа с проверкой значков каждые 15 минут.
//   5. Карта лицензий строится только по текущим лицензиям.
//   6. Проверка ограниченного аккаунта.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const https = require('https');
const SteamUser = require('steam-user');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'token_card_farm.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}

const OWNED_FILE = path.join(DIR, 'all_owned_apps.txt');
const CARDS_FILE = path.join(DATA, 'marketable_apps.json');
const STATE_FILE = path.join(DATA, 'cards_state.json');
const LICENSE_MAP_FILE = path.join(DATA, 'licenses_map.json');

const CARDS_URL =
    'https://raw.githubusercontent.com/Citrinate/Steam-MarketableApps/' +
    'main/data/marketable_apps.min.json';

const CARDS_CACHE_MS = 7 * 24 * 60 * 60 * 1000;

// Фарм: первый опрос чуть позже среднего времени первого дропа.
const FIRST_POLL_MS = 22 * 60 * 1000;
const POLL_INTERVAL_MS = 21 * 60 * 1000;

// Останов: ближайшее 6:30 после старта сессии, но не позже 7 часов.
const STOP_HOUR = 6;
const STOP_MIN = 30;
const MAX_RUNTIME_MS = 7 * 60 * 60 * 1000;

// Посев пачкой: до SEED_BATCH_SIZE игр одновременно. Многие аккаунты
// получают первую карточку только после ~3 часов игры по каждой игре, а
// иногда и позже, поэтому пачка играет до первого дропа или до останова.
// «Тёплые» игры идут первыми и могут стартовать при остатке от WARM_MIN_MS;
// «холодным» нужно не меньше SEED_MIN_MS (+5 минут запаса).
const SEED_MIN_MS = 180 * 60 * 1000;
const WARM_MIN_MS = 30 * 60 * 1000;
const SEED_CHECK_MS = 15 * 60 * 1000;
const SEED_BATCH_SIZE = 30;

// Сколько ночей подряд вся пачка может отыграть без единой карточки
// (при дропах на страницах), прежде чем её игры станут «сухими».
const SEED_MAX_TRIES = 6;

// Циклы посева: играем CYCLE_PLAY_MS, останавливаемся, опрашиваем страницы,
// запускаем снова. Новый цикл — если до останова осталось ≥ CYCLE_MIN_MS.
const CYCLE_PLAY_MS = 150 * 60 * 1000;
const CYCLE_MIN_MS = 30 * 60 * 1000;

// Фарм пачкой и общий предел списка «играю сейчас».
const FARM_MAX_GAMES = 30;
const PLAY_LIST_MAX = 32;

// Минимальный реальный прирост playtime за посев, чтобы считать игру
// действительно запущенной и помечать её «сухой».
const MIN_SEED_PLAYTIME_MIN = 30;

// Если за столько опросов подряд дропов нет — временный чёрный список.
const STUCK_POLLS = 4;
const STUCK_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

// Через сколько дней можно пересеять игру, если значок так и не появился.
const SEED_RETRY_MS = 3 * 24 * 60 * 60 * 1000;

// «Сухая» игра: полный посев без дропов. Не трогаем 90 дней.
const DRY_RETRY_MS = 90 * 24 * 60 * 60 * 1000;

const API_TIMEOUT_MS = 30000;
const API_RETRIES = 3;

const MAX_RECONNECTS = 5;
const RECONNECT_WAIT_MS = 60 * 1000;

let config = {};

try {
    config = JSON.parse(
        fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')
    );
} catch (e) {
    console.error(`Не удалось прочитать config.json: ${e.message}`);
    process.exit(1);
}

const API_KEY = config.apiKey || config.API_KEY || '';

if (!API_KEY) {
    console.error(
        'В config.json нет ключа Web API.\n' +
        'Получите его на steamcommunity.com/dev/apikey (бесплатно, под своим\n' +
        'аккаунтом) и добавьте в config.json строку:\n' +
        '    "apiKey": "ВАШ_КЛЮЧ"'
    );

    process.exit(1);
}

if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);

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

const state = readJSON(STATE_FILE, {});

state.seeded = state.seeded || {};
state.stuck = state.stuck || {};
state.dry = state.dry || {};
state.f2p = state.f2p || {};
state.f2pChecked = state.f2pChecked || {};
state.cards = state.cards || {};
state.drops = state.drops || {};
state.warm = state.warm || {};
state.tries = state.tries || {};

const saveState = () => writeJSON(STATE_FILE, state);

const isStuck = id => {
    const t = state.stuck[id];

    return !!t && Date.now() - t < STUCK_RETRY_MS;
};

const isDry = id => {
    const t = state.dry[id];

    return !!t && Date.now() - t < DRY_RETRY_MS;
};

// --- Лицензии: платные против бесплатных ------------------------------------

const FREE_PAYMENT_METHODS = new Set([
    0,    // None
    16,   // HardwarePromo
    30,   // AuthorizedDevice
    64,   // AutoGrant
    129,  // Valve
    130,  // SteamPressMaster
    131,  // StorePromotion
    256,  // OEMTicket
    1024, // Complimentary
    1025  // FamilyGroup
]);

const licNum = value => {
    if (value === null || value === undefined) return NaN;
    if (typeof value === 'number') return value;
    if (typeof value.toNumber === 'function') return value.toNumber();
    return Number(value);
};

const licPackageId = item => {
    if (!item || typeof item !== 'object') return NaN;

    const direct = licNum(
        item.package_id ?? item.packageID ?? item.package
    );

    if (Number.isInteger(direct) && direct > 0) return direct;

    if (item.license && typeof item.license === 'object') {
        const nested = licNum(
            item.license.package_id ??
            item.license.packageID ??
            item.license.package
        );

        if (Number.isInteger(nested) && nested > 0) return nested;
    }

    return NaN;
};

const GRANT_FILES = [
    ['freepackages_state.json', 'processed', 'subs'],
    ['catchup_state.json', 'processed', 'subs'],
    ['promo_state.json', 'claimed', 'apps']
];

const DOUBLE_LICENSES_FILE = path.join(DATA, 'double_licenses.json');

const loadFreeGrants = () => {
    const subs = new Set();
    const apps = new Set();

    for (const [file, key, kind] of GRANT_FILES) {
        const st = readJSON(path.join(DATA, file), {});

        for (const id of Object.keys(st[key] || {})) {
            const n = Number(id);

            if (Number.isInteger(n) && n > 0) {
                (kind === 'apps' ? apps : subs).add(n);
            }
        }
    }

    return { subs, apps };
};

let licenseMap = readJSON(LICENSE_MAP_FILE, {});

const pinfoPkgs = packages => new Promise((res, rej) =>
    user.getProductInfo([], packages, (err, apps, pkgs) => {
        if (err) return rej(err);
        res(pkgs || {});
    })
);

const ensureLicenseMap = async () => {
    if (!user.steamID) {
        throw new Error('Сессия потеряна (steamID недоступен)');
    }

    const licenses = user.licenses || [];

    if (!licenses.length) throw new Error('Steam не прислал список лицензий');

    const currentSubs = new Set();
    let unknownPm = 0;

    for (const item of licenses) {
        const subid = licPackageId(item);

        if (!Number.isInteger(subid) || subid <= 0) continue;

        const pm = licNum(item.payment_method);

        if (!Number.isInteger(pm)) unknownPm++;

        if (!licenseMap[subid]) {
            licenseMap[subid] = { pm, apps: null };
        } else {
            licenseMap[subid].pm = pm;
        }

        currentSubs.add(subid);
    }

    if (unknownPm) {
        console.warn(
            `Лицензий с нераспознанным payment_method: ${unknownPm}. ` +
            'Они считаются платными — проверьте licenses_map.json.'
        );
    }

    const toFetch = [...currentSubs]
        .filter(subid => !Array.isArray(licenseMap[subid].apps))
        .map(Number);
    const pkgToApps = {};

    for (let i = 0; i < toFetch.length; i += 500) {
        const batch = toFetch.slice(i, i + 500);

        try {
            const pkgs = await pinfoPkgs(batch);

            for (const subid of batch) {
                const obj = pkgs[subid] || pkgs[String(subid)];
                const info = (obj && (obj.packageinfo || obj)) || null;
                const ids = (info && (info.appids ?? info.appIds)) || null;

                if (Array.isArray(ids)) {
                    pkgToApps[subid] = ids
                        .map(Number)
                        .filter(n => Number.isInteger(n) && n > 0);
                }
            }
        } catch (e) {
            console.error(
                `Ошибка productinfo (${e.message}) — часть пакетов без appid.`
            );
        }

        console.log(
            `Лицензии: изучено пакетов ` +
            `${Math.min(i + 500, toFetch.length)}/${toFetch.length}.`
        );

        await sleep(2000);
    }

    for (const subid of toFetch) {
        if (pkgToApps[subid]) licenseMap[subid].apps = pkgToApps[subid];
    }

    if (toFetch.length) writeJSON(LICENSE_MAP_FILE, licenseMap);

    const status = new Map();
    const grants = loadFreeGrants();

    for (const [subid, rec] of Object.entries(licenseMap)) {
        if (!currentSubs.has(Number(subid))) continue;
        if (!Array.isArray(rec.apps)) continue;

        const granted =
            FREE_PAYMENT_METHODS.has(rec.pm) ||
            grants.subs.has(Number(subid));

        for (const appid of rec.apps) {
            const entry = status.get(appid) || { paid: false, free: false };

            if (granted) entry.free = true; else entry.paid = true;

            status.set(appid, entry);
        }
    }

    for (const appid of grants.apps) {
        const entry = status.get(appid);

        if (entry) entry.free = true;
    }

    const paidApps = new Set();
    const doubles = [];

    for (const [id, entry] of status) {
        if (!entry.paid) continue;

        if (entry.free) {
            doubles.push(id);
            continue;
        }

        paidApps.add(id);
    }

    writeJSON(
        DOUBLE_LICENSES_FILE,
        {
            updated: new Date().toISOString(),
            appids: doubles.sort((a, b) => a - b)
        }
    );

    if (doubles.length) {
        console.log(
            `Двойных лицензий (платная + бесплатная): ${doubles.length}. ` +
            'Исключены из посева до удаления бесплатной лицензии. ' +
            'Список: data/double_licenses.json.'
        );
    }

    return paidApps;
};

// Playtime всех игр одним запросом: Map(appid -> { total, recent }) или null.
const getPlaytimes = () => new Promise(resolve => {
    const sid = user.steamID && user.steamID.getSteamID64();

    if (!sid) return resolve(null);

    const url =
        `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/` +
        `?key=${API_KEY}&steamid=${sid}&include_played_free_games=1`;

    const req = https.get(url, r => {
        if (r.statusCode !== 200) {
            r.resume();
            return resolve(null);
        }

        let body = '';

        r.on('data', d => body += d);
        r.on('end', () => {
            try {
                const games =
                    ((JSON.parse(body).response || {}).games) || [];
                const map = new Map();

                for (const g of games) {
                    map.set(g.appid, {
                        total: g.playtime_forever || 0,
                        recent: g.playtime_2weeks || 0
                    });
                }

                resolve(map);
            } catch {
                resolve(null);
            }
        });
    });

    req.setTimeout(30000, () => {
        req.destroy();
        resolve(null);
    });

    req.on('error', () => resolve(null));
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

const hhmm = d => {
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
};

const nextStopAt = startMs => {
    const d = new Date(startMs);
    const stop = new Date(
        d.getFullYear(),
        d.getMonth(),
        d.getDate(),
        STOP_HOUR,
        STOP_MIN,
        0,
        0
    );

    if (stop.getTime() <= startMs) stop.setDate(stop.getDate() + 1);

    return stop.getTime();
};

const loadNames = () => {
    const names = new Map();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\t(.*)$/);

            if (m) names.set(Number(m[1]), m[2]);
        }
    } catch { /* снимка нет */ }

    return names;
};

const loadOwnedIds = () => {
    const ids = new Set();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\t/);

            if (m) ids.add(Number(m[1]));
        }
    } catch { /* снимка нет */ }

    return ids;
};

const nameOf = (names, appid) =>
    names.get(appid) || `(appid ${appid})`;

const apiGet = async pathname => {
    const url =
        `https://api.steampowered.com${pathname}` +
        (pathname.includes('?') ? '&' : '?') +
        `key=${API_KEY}`;

    let lastErr = null;

    for (let i = 1; i <= API_RETRIES; i++) {
        try {
            return await new Promise((res, rej) => {
                const req = https.get(url, r => {
                    if (r.statusCode !== 200) {
                        r.resume();

                        return rej(new Error('HTTP ' + r.statusCode));
                    }

                    let body = '';

                    r.on('data', d => body += d);
                    r.on('end', () => {
                        try {
                            res(JSON.parse(body));
                        } catch (e) {
                            rej(e);
                        }
                    });
                });

                req.setTimeout(
                    API_TIMEOUT_MS,
                    () => req.destroy(new Error(`таймаут ${API_TIMEOUT_MS} мс`))
                );

                req.on('error', rej);
            });
        } catch (e) {
            lastErr = e;

            if (/HTTP 40[13]/.test(e.message)) throw e;

            if (i < API_RETRIES) await sleep(3000 * i);
        }
    }

    throw lastErr;
};

const checkIsFree = appid => new Promise(resolve => {
    const url =
        `https://store.steampowered.com/api/appdetails?appids=${appid}` +
        `&cc=ru&l=russian`;

    const req = https.get(url, r => {
        if (r.statusCode !== 200) {
            r.resume();
            return resolve(null);
        }

        let body = '';

        r.on('data', d => body += d);
        r.on('end', () => {
            try {
                const data = JSON.parse(body);
                const info = data && data[String(appid)];

                if (!info || !info.success || !info.data) {
                    return resolve(null);
                }

                resolve(info.data.is_free === true);
            } catch {
                resolve(null);
            }
        });
    });

    req.setTimeout(20000, () => {
        req.destroy();
        resolve(null);
    });

    req.on('error', () => resolve(null));
});

// --- Проверка «есть ли у игры карточки» через магазин (кэш в state.cards) ---
// Проверка — только фильтр-подсказка. Любая неопределённость (сеть, лимит,
// смена формата ответа) даёт «неизвестно», и игра сеется как в v6.8.
// Отрицательный вердикт выносится лишь при валидном ответе и после успешной
// канарейки: эталонные игры с карточками должны давать категорию 29.

const CARDS_TRUE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const CARDS_FALSE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const CARDS_UNKNOWN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const APPDETAILS_GAP_MS = 4000;
const CARD_OFF_MS = 60 * 60 * 1000;
const CARD_CANARY_APPS = [620, 570, 550];
const CARD_FALSE_STREAK_RECHECK = 10;
const CARD_BAD_LIMIT = 3;
const CARD_TRANSIENT_LIMIT = 5;

let lastCardCheckAt = 0;
let cardCheckerOk = false;
let cardCheckerOffUntil = 0;
let cardTransientStreak = 0;
let cardBadStreak = 0;
let cardFalseStreak = 0;
let cardChecksDone = 0;
const sessionFalseIds = [];

const fetchHasCards = appid => new Promise(resolve => {
    let done = false;

    const end = v => {
        if (!done) {
            done = true;
            resolve(v);
        }
    };

    const url =
        'https://store.steampowered.com/api/appdetails?appids=' + appid +
        '&cc=us&l=english';

    const req = https.get(url, r => {
        if (r.statusCode === 429 || r.statusCode === 403) {
            r.resume();
            return end({ limited: true });
        }

        if (r.statusCode !== 200) {
            r.resume();
            return end({ transient: true });
        }

        let body = '';

        r.setEncoding('utf8');
        r.on('data', d => {
            body += d;

            if (body.length > 5000000) {
                req.destroy();
                end({ transient: true });
            }
        });
        r.on('error', () => end({ transient: true }));
        r.on('end', () => {
            let parsed;

            try {
                parsed = JSON.parse(body);
            } catch {
                return end({ badShape: true });
            }

            const info = parsed && typeof parsed === 'object'
                ? parsed[String(appid)]
                : null;

            if (!info || typeof info !== 'object') {
                return end({ badShape: true });
            }

            if (info.success === false) return end({ noData: true });

            const data = info.data;

            if (info.success !== true || !data || typeof data !== 'object') {
                return end({ badShape: true });
            }

            const cats = data.categories;

            if (
                !Array.isArray(cats) || !cats.length ||
                !cats.every(c => c && Number.isFinite(Number(c.id)))
            ) {
                return end({ badShape: true });
            }

            end({ has: ["dlc","demo","music","video","advertising","mod","hardware"].includes(String(data.type || "").toLowerCase()) ? false : cats.some(c => Number(c.id) === 29) });
        });
    });

    req.setTimeout(20000, () => {
        req.destroy();
        end({ transient: true });
    });

    req.on('error', () => end({ transient: true }));
});

const cardRequest = async appid => {
    const wait = lastCardCheckAt + APPDETAILS_GAP_MS - Date.now();

    if (wait > 0) await sleep(wait);

    lastCardCheckAt = Date.now();

    return fetchHasCards(appid);
};

const disableCardChecker = reason => {
    cardCheckerOk = false;
    cardCheckerOffUntil = Date.now() + CARD_OFF_MS;
    cardTransientStreak = 0;
    cardBadStreak = 0;
    cardFalseStreak = 0;

    let rolled = 0;

    for (const id of sessionFalseIds) {
        if (state.cards[id] && state.cards[id].v === false) {
            delete state.cards[id];
            rolled++;
        }
    }

    sessionFalseIds.length = 0;
    saveState();

    console.warn(
        `Проверка карточек через магазин отключена на час: ${reason}. ` +
        'Посев идёт без неё (как в v6.8)' +
        (rolled ? `; отменено отрицательных вердиктов: ${rolled}` : '') + '.'
    );
};

const runCardCanary = async () => {
    let sawValid = false;

    for (const id of CARD_CANARY_APPS) {
        const r = await cardRequest(id);

        if (r.limited) {
            return { ok: false, reason: 'магазин ограничивает запросы (429/403)' };
        }

        if (r.has === true) return { ok: true };
        if (r.has === false) sawValid = true;
    }

    return {
        ok: false,
        reason: sawValid
            ? 'у эталонных игр нет категории 29 — вероятно, магазин сменил формат'
            : 'магазин недоступен или ответ нераспознан'
    };
};

const cardFlagInner = async id => {
    const rec = state.cards[id];

    if (rec) {
        const ttl = rec.v === true
            ? CARDS_TRUE_TTL_MS
            : rec.v === false ? CARDS_FALSE_TTL_MS : CARDS_UNKNOWN_TTL_MS;

        if (Date.now() - rec.t < ttl) return rec.v;
    }

    if (Date.now() < cardCheckerOffUntil) return null;

    if (!cardCheckerOk) {
        const c = await runCardCanary();

        if (!c.ok) {
            disableCardChecker(c.reason);

            return null;
        }

        cardCheckerOk = true;
        console.log('Проверка карточек через магазин: канарейка пройдена.');
    }

    const r = await cardRequest(id);

    if (r.limited) {
        disableCardChecker('магазин ограничивает запросы (429/403)');

        return null;
    }

    if (r.transient) {
        if (++cardTransientStreak >= CARD_TRANSIENT_LIMIT) {
            disableCardChecker('серия сбоев сети/магазина');
        }

        return null;
    }

    if (r.badShape) {
        if (++cardBadStreak >= CARD_BAD_LIMIT) {
            disableCardChecker('ответ магазина в неожиданном формате');
        }

        return null;
    }

    cardTransientStreak = 0;
    cardBadStreak = 0;

    if (r.noData) {
        state.cards[id] = { v: null, t: Date.now() };

        return null;
    }

    state.cards[id] = { v: r.has, t: Date.now() };
    cardChecksDone++;

    if (cardChecksDone % 20 === 0) saveState();

    if (r.has) {
        cardFalseStreak = 0;
        sessionFalseIds.length = 0;

        return true;
    }

    sessionFalseIds.push(id);

    if (++cardFalseStreak >= CARD_FALSE_STREAK_RECHECK) {
        const c = await runCardCanary();

        if (!c.ok) {
            disableCardChecker(c.reason);

            return null;
        }

        cardFalseStreak = 0;
        sessionFalseIds.length = 0;
    }

    console.log(`Магазин: у appid ${id} нет карточек — пропускаю.`);

    return false;
};

// true / false / null. Любая ошибка внутри — null (сеем как раньше).
const cardFlag = async id => {
    try {
        return await cardFlagInner(id);
    } catch (e) {
        console.warn(`Проверка карточек дала сбой (${e.message}) — сею без неё.`);

        return null;
    }
};

// --- Страница карточек: остались ли дропы (кэш в state.drops) ---
// Пропуск только при явной надписи «No card drops remaining».
// Всё остальное (нет cookies, 429, чужая вёрстка) = «неизвестно» = сеем.

const DROPS_NONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DROPS_HAS_TTL_MS = 12 * 60 * 60 * 1000;
const DROPS_GAP_MS = 4000;

let webCookies = null;
let dropsOffUntil = 0;
let dropsUnknownStreak = 0;
let lastDropsAt = 0;
let dropsUnknownNowStreak = 0;

const ensureWebCookies = async () => {
    if (webCookies) return true;

    try {
        user.webLogOn();
    } catch {
        return false;
    }

    for (let i = 0; i < 60 && !webCookies; i++) await sleep(500);

    return !!webCookies;
};

const fetchDropsPage = appid => new Promise(resolve => {
    const sid = user.steamID && user.steamID.getSteamID64();

    if (!sid || !webCookies) return resolve({ unknown: true });

    const cookie = webCookies
        .map(c => String(c).split(';')[0])
        .filter(c => !/^Steam_Language=/i.test(c))
        .concat('Steam_Language=english')
        .join('; ');

    let done = false;

    const end = v => {
        if (!done) {
            done = true;
            resolve(v);
        }
    };

    const get = (pathname, hops) => {
        const req = https.get({
            hostname: 'steamcommunity.com',
            path: pathname,
            headers: {
                Cookie: cookie,
                'Accept-Language': 'en',
                'User-Agent': 'Mozilla/5.0 (X11; FreeBSD amd64) card_farm/6.9'
            }
        }, r => {
            if (r.statusCode === 429) {
                r.resume();
                return end({ limited: true });
            }

            if ([301, 302, 303, 307, 308].includes(r.statusCode)) {
                r.resume();

                let next = null;

                try {
                    const u = new URL(r.headers.location || '', 'https://steamcommunity.com');

                    if (u.hostname === 'steamcommunity.com') {
                        next = u.pathname + u.search;
                    }
                } catch {
                    next = null;
                }

                if (!next || hops >= 3 || /\/login/i.test(next)) {
                    return end({ unknown: true });
                }

                return get(next, hops + 1);
            }

            if (r.statusCode !== 200) {
                r.resume();
                return end({ unknown: true });
            }

            let body = '';

            r.setEncoding('utf8');
            r.on('data', d => {
                body += d;

                if (body.length > 3000000) {
                    req.destroy();
                    end({ unknown: true });
                }
            });
            r.on('error', () => end({ unknown: true }));
            r.on('end', () => {
                if (/No card drops remaining/i.test(body)) {
                    return end({ none: true });
                }

                const m = body.match(/(\d+)\s+card drops?\s+remaining/i);

                end(m ? { left: Number(m[1]) } : { unknown: true });
            });
        });

        req.setTimeout(20000, () => {
            req.destroy();
            end({ unknown: true });
        });

        req.on('error', () => end({ unknown: true }));
    };

    get(`/profiles/${sid}/gamecards/${appid}/?l=english`, 0);
});

// true — дропы есть, false — дропов нет, null — неизвестно (сеем как раньше).
const dropsLeft = async id => {
    try {
        const rec = state.drops[id];

        if (rec) {
            const ttl = rec.v === false ? DROPS_NONE_TTL_MS : DROPS_HAS_TTL_MS;

            if (Date.now() - rec.t < ttl) return rec.v;
        }

        if (Date.now() < dropsOffUntil) return null;

        if (!(await ensureWebCookies())) {
            dropsOffUntil = Date.now() + 60 * 60 * 1000;
            console.log('Web-сессия недоступна — проверка страницы карточек отключена на час.');

            return null;
        }

        const wait = lastDropsAt + DROPS_GAP_MS - Date.now();

        if (wait > 0) await sleep(wait);

        lastDropsAt = Date.now();

        const r = await fetchDropsPage(id);

        if (r.limited) {
            dropsOffUntil = Date.now() + 30 * 60 * 1000;
            console.log('Страница карточек: 429 — проверка отключена на 30 минут.');

            return null;
        }

        if (r.none) {
            dropsUnknownStreak = 0;
            state.drops[id] = { v: false, t: Date.now() };

            return false;
        }

        if (r.left !== undefined) {
            dropsUnknownStreak = 0;
            state.drops[id] = { v: true, t: Date.now(), n: r.left };
            console.log('Страница карточек: appid ' + id + ' — дропы есть (' + r.left + ').');

            return true;
        }

        console.log('Страница карточек: appid ' + id + ' — не распознана.');

        if (++dropsUnknownStreak >= 5) {
            dropsUnknownStreak = 0;
            dropsOffUntil = Date.now() + 60 * 60 * 1000;
            console.log('Страница карточек не распознаётся — проверка отключена на час.');
        }

        return null;
    } catch (e) {
        console.warn(`Проверка страницы карточек дала сбой (${e.message}).`);

        return null;
    }
};

// Свежее число оставшихся дропов по странице (без кэша):
// число, 0 (дропов нет) или null (неизвестно).
const dropsNow = async id => {
    try {
        if (Date.now() < dropsOffUntil) return null;
        if (!(await ensureWebCookies())) return null;

        const wait = lastDropsAt + DROPS_GAP_MS - Date.now();

        if (wait > 0) await sleep(wait);

        lastDropsAt = Date.now();

        const r = await fetchDropsPage(id);

        if (r.limited) {
            dropsOffUntil = Date.now() + 30 * 60 * 1000;
            console.log('Страница карточек: 429 — опрос отключён на 30 минут.');

            return null;
        }

        if (r.none) {
            dropsUnknownNowStreak = 0;
            state.drops[id] = { v: false, t: Date.now(), n: 0 };

            return 0;
        }

        if (r.left !== undefined) {
            dropsUnknownNowStreak = 0;
            state.drops[id] = { v: true, t: Date.now(), n: r.left };

            return r.left;
        }

        if (++dropsUnknownNowStreak >= 3) {
            dropsUnknownNowStreak = 0;
            webCookies = null;

            console.log(
                'Страница карточек не распознана 3 раза подряд — ' +
                'обновляю веб-сессию.'
            );
        }

        return null;
    } catch (e) {
        console.warn(`Опрос страницы карточек дал сбой (${e.message}).`);

        return null;
    }
};

const getBadges = async () => {
    if (!user.steamID) {
        throw new Error('Сессия потеряна (steamID недоступен)');
    }

    let data;

    try {
        data = await apiGet(
            `/IPlayerService/GetBadges/v1/?steamid=${user.steamID.toString()}`
        );
    } catch (e) {
        if (/HTTP 403/.test(e.message)) {
            throw new Error(
                'Web API вернул 403 — ключ недействителен или не активирован. ' +
                'Проверьте apiKey в config.json (steamcommunity.com/dev/apikey).'
            );
        }

        throw new Error(`Не удалось получить значки: ${e.message}`);
    }

    const resp = data.response || {};
    const badges = Array.isArray(resp.badges) ? resp.badges : [];

    const farms = [];
    const badged = new Set();

    for (const b of badges) {
        const appid = Number(b.appid || 0);

        if (appid > 0) badged.add(appid);

        const remaining = Number(b.drops_remaining || 0);

        if (remaining > 0 && appid > 0) farms.push({ appid, remaining });
    }

    farms.sort((a, b) => a.remaining - b.remaining);

    const totalRemaining = farms.reduce((s, f) => s + f.remaining, 0);

    return {
        farms,
        badged,
        count: badges.length,
        totalRemaining
    };
};

const downloadFile = (url, dest, maxAgeMs) => new Promise((res, rej) => {
    try {
        const stat = fs.statSync(dest);

        if (Date.now() - stat.mtimeMs < maxAgeMs) {
            return res(fs.readFileSync(dest, 'utf8'));
        }
    } catch { /* кэша нет */ }

    const useCache = () => {
        try {
            return res(fs.readFileSync(dest, 'utf8'));
        } catch {
            rej(new Error('нет кэша'));
        }
    };

    https.get(url, r => {
        if (r.statusCode !== 200) {
            r.resume();

            return useCache();
        }

        let body = '';

        r.on('data', d => body += d);
        r.on('end', () => {
            try {
                fs.writeFileSync(dest, body);
                res(body);
            } catch (e) {
                rej(e);
            }
        });
    }).on('error', useCache);
});

const parseCardList = text => {
    let data;

    try {
        data = JSON.parse(text);
    } catch {
        return null;
    }

    const out = new Set();

    const add = v => {
        const n = Number(v);

        if (Number.isInteger(n) && n > 0) out.add(n);
    };

    if (Array.isArray(data)) {
        data.forEach(add);
    } else if (data && typeof data === 'object') {
        Object.keys(data).forEach(add);
    }

    return out.size ? out : null;
};

const loadCardSet = async () => {
    console.log('Получаю список карточных игр (кэш 7 дней)...');

    try {
        const text = await downloadFile(CARDS_URL, CARDS_FILE, CARDS_CACHE_MS);
        const set = parseCardList(text);

        if (set) {
            console.log(`Карточных игр в списке: ${set.size}.`);

            return set;
        }

        console.warn('Список карточных игр не разобрался — посев недоступен.');
    } catch (e) {
        console.warn(
            `Список карточных игр недоступен (${e.message}) — посев недоступен.`
        );
    }

    return null;
};

const user = new SteamUser({
    dataDirectory: path.join(DATA, 'card_farm'),
    renewRefreshTokens: true
});

user.on('refreshToken', token => {
    fs.writeFileSync(TOKEN_FILE, token);

    console.log('Refresh token сохранён.');
});

user.on('webSession', (sid, cookies) => {
    webCookies = Array.isArray(cookies) ? cookies : null;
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
            'Нужен код Steam Guard, но запуск без терминала. ' +
            'Запустите card_farm.js вручную.'
        );

        process.exit(1);
    }

    callback(await askCode(
        `Код Steam Guard${lastCodeWrong ? ' (неверный, ещё раз)' : ''}: `
    ));
});

let exiting = false;
let blocked = false;
let sessionResolve = null;
let sessionReject = null;
let sessionGen = 0;

user.on('playingState', (blockedFlag, playingAppIds) => {
    blocked = !!blockedFlag;

    if (blocked) console.log('Обнаружен другой клиент в игре — уступаю.');
});

user.on('error', err => {
    if (err.eresult === 34) {
        console.log('Сессию Steam заменил другой вход; выходим чисто.');
        process.exit(0);
    }

    console.error(
        'Ошибка:',
        err.message,
        '| eresult:',
        err.eresult
    );

    if (fs.existsSync(TOKEN_FILE) && err.eresult === 5) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node card_farm.js вручную — ' +
            'скрипт запросит пароль и код.'
        );

        process.exit(1);
    }

    if (sessionReject) sessionReject(err);
});

user.on('disconnected', (eresult, msg) => {
    if (!exiting && sessionReject) {
        sessionReject(
            new Error(`Соединение разорвано (${msg || 'eresult ' + eresult})`)
        );
    }
});

process.on('SIGINT', () => {
    console.log('\nПрерывание — сохраняю состояние и выхожу.');
    saveState();
    process.exit(0);
});

const runSession = () => new Promise((resolve, reject) => {
    sessionResolve = resolve;

    const myGen = ++sessionGen;

    sessionReject = err => reject(err);
    exiting = false;

    let logged = false;

    const loginTimer = setTimeout(() => {
        if (!logged) reject(new Error('Вход не завершился за 90 с'));
    }, 90000);

    user.once('loggedOn', async () => {
        logged = true;
        clearTimeout(loginTimer);

        try {
            await sessionMain(resolve, myGen);
        } catch (e) {
            reject(e);
        }
    });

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
            'Токена нет, а запуск без терминала — ввести пароль некому. ' +
            'Запустите card_farm.js вручную.'
        );

        process.exit(1);
    }
});

const sessionMain = async (resolve, myGen) => {
    const stale = () => myGen !== sessionGen;
    const startedAt = Date.now();
    const stopAt = nextStopAt(startedAt);
    const names = loadNames();
    const owned = loadOwnedIds();

    console.log(
        `Сессия до ${hhmm(new Date(stopAt))} ` +
        `(или не дольше 7 ч с запуска).`
    );

    user.setPersona(SteamUser.EPersonaState.Online);
    await sleep(5000);

    if (stale()) return;

    const outOfTime = () =>
        Date.now() >= stopAt || Date.now() - startedAt >= MAX_RUNTIME_MS;

    if (blocked) {
        console.error(
            'Аккаунт занят другим клиентом. Не мешаю, завершаюсь.'
        );

        return finish('Аккаунт занят другим клиентом.');
    }

    if (user.isLimitedAccount === true) {
        return finish(
            'Аккаунт ограничен (limited): карточки не выдаются, ' +
            'пока не выполнены условия Steam.'
        );
    }

    const cardSet = await loadCardSet();

    if (stale()) return;

    if (cardSet) {
        const ownedCards = [...cardSet].filter(id => owned.has(id)).length;

        console.log(`Из них в вашей библиотеке: ${ownedCards}.`);
    }

    let paidApps = null;
    let seedCapped = false;

    try {
        for (let i = 0; i < 50 && !(user.licenses || []).length; i++) {
            await sleep(500);
        }

        paidApps = await ensureLicenseMap();

        console.log(`Посев: игр с платной лицензией ${paidApps.size}.`);
    } catch (e) {
        console.warn(
            `Карта лицензий недоступна (${e.message}) — ` +
            'фаза посева пропущена в этой сессии.'
        );
    }

    let sessionCards = 0;
    let sessionSeeded = 0;

    function finish(message) {
        if (exiting || stale()) return;
        exiting = true;

        if (message) console.log(message);

        console.log(
            `Итого за сессию: карточек дропнуло ${sessionCards}, ` +
            `посеяно игр ${sessionSeeded}.`
        );

        saveState();

        try {
            user.gamesPlayed([]);
        } catch { /* уже вышли */ }

        console.log('Завершаю сессию.');

        try {
            user.logOff();
        } catch { /* уже вышли */ }

        setTimeout(() => resolve(), 2000);
    }

    // Игры из посева без значка, которые остаются в списке «играю сейчас»
    // при переходе к фазе фарма.
    let seedCarry = [];

    const sumValues = map => [...map.values()].reduce((x, n) => x + n, 0);

    const farmBatch = async (list, carryIds) => {
        if (stale()) return;

        const left = new Map(
            list.slice(0, FARM_MAX_GAMES).map(f => [f.appid, f.remaining])
        );
        const noDrop = new Map([...left.keys()].map(id => [id, 0]));
        const carry = new Set(
            (carryIds || []).filter(id => !left.has(id))
        );

        const playList = () =>
            [...left.keys(), ...carry].slice(0, PLAY_LIST_MAX);

        user.gamesPlayed(playList());

        console.log(
            `Играю одновременно: ${left.size} игр с дропами` +
            (carry.size ? ` + ${carry.size} из посева` : '') +
            ` (карточек осталось: ${sumValues(left)}).`
        );

        for (const [id, rem] of left) {
            console.log(`  ${id} — ${nameOf(names, id)} (карточек: ${rem}).`);
        }

        await sleep(FIRST_POLL_MS);

        while (
            !outOfTime() && !blocked && !exiting && !stale() && left.size
        ) {
            let badges;

            try {
                badges = await getBadges();
            } catch (e) {
                console.error(
                    `Ошибка опроса (${e.message}), повтор через 5 минут.`
                );

                await sleep(5 * 60 * 1000);
                continue;
            }

            const current = new Map(
                badges.farms.map(f => [f.appid, f.remaining])
            );

            let changed = false;

            for (const [id, prev] of [...left]) {
                const now = current.get(id) || 0;
                const got = Math.max(0, prev - now);

                if (got > 0) {
                    sessionCards += got;
                    noDrop.set(id, 0);

                    console.log(
                        `[${hhmm(new Date())}] ${nameOf(names, id)}: ` +
                        `дропнуло карточек ${got}. ` +
                        `Всего за сессию: ${sessionCards}.`
                    );
                } else {
                    noDrop.set(id, (noDrop.get(id) || 0) + 1);
                }

                if (now <= 0) {
                    console.log(`Игра докопана: ${nameOf(names, id)}.`);

                    left.delete(id);
                    noDrop.delete(id);
                    changed = true;
                } else if (noDrop.get(id) >= STUCK_POLLS) {
                    state.stuck[id] = Date.now();

                    console.log(
                        `Дропов нет ${STUCK_POLLS} опросов подряд — ` +
                        `${nameOf(names, id)} временно исключена ` +
                        `на ${Math.round(STUCK_RETRY_MS / 86400000)} дней.`
                    );

                    left.delete(id);
                    noDrop.delete(id);
                    changed = true;
                } else {
                    left.set(id, now);
                }
            }

            // Игры из посева, у которых появились дропы, и новые игры.
            for (const f of badges.farms) {
                if (left.size >= FARM_MAX_GAMES) break;
                if (left.has(f.appid) || isStuck(f.appid)) continue;

                left.set(f.appid, f.remaining);
                noDrop.set(f.appid, 0);
                carry.delete(f.appid);
                changed = true;

                console.log(
                    `К фарму добавлена: ${f.appid} — ` +
                    `${nameOf(names, f.appid)} (карточек: ${f.remaining}).`
                );
            }

            saveState();

            if (!left.size) return;

            if (changed) user.gamesPlayed(playList());

            console.log(
                `[${hhmm(new Date())}] Осталось карточек: ${sumValues(left)} ` +
                `(игр: ${left.size}).`
            );

            await sleep(POLL_INTERVAL_MS);
        }
    };

    const seedPhase = async badged => {
        const now = Date.now();

        if (paidApps === null) {
            console.log('Карта лицензий недоступна — посев пропускаю.');

            return 0;
        }

        const ptMap = await getPlaytimes();

        // «Тёплая» игра: уже ≥3 часов playtime или уже сидела в пачке,
        // когда страница карточек показывала дропы.
        const isWarm = id =>
            !!state.warm[id] ||
            (!!ptMap &&
                (ptMap.get(id) || { total: 0 }).total >= SEED_MIN_MS / 60000);

        const candidates = [...cardSet]
            .filter(id =>
                owned.has(id) &&
                paidApps.has(id) &&
                !badged.has(id) &&
                !isStuck(id) &&
                !isDry(id) &&
                !(state.cards[id] && state.cards[id].v === false &&
                  Date.now() - state.cards[id].t < CARDS_FALSE_TTL_MS) &&
                (!state.seeded[id] || now - state.seeded[id] > SEED_RETRY_MS ||
                 isWarm(id)))
            .sort((a, b) => {
                const wa = isWarm(a) ? 1 : 0;
                const wb = isWarm(b) ? 1 : 0;

                if (wa !== wb) return wb - wa;

                const sa = state.seeded[a] || 0;
                const sb = state.seeded[b] || 0;

                return sa - sb || a - b;
            });

        const noBadge = [...cardSet]
            .filter(id =>
                owned.has(id) &&
                paidApps.has(id) &&
                !badged.has(id) &&
                !isStuck(id) &&
                !isDry(id) &&
                !(state.cards[id] && state.cards[id].v === false &&
                  Date.now() - state.cards[id].t < CARDS_FALSE_TTL_MS))
            .length;

        console.log(
            `Карточных игр без значка (платные, не сухие, не отсеянные): ` +
            `${noBadge}, кандидатов на посев сейчас: ${candidates.length} ` +
            `(тёплых: ${candidates.filter(isWarm).length}).`
        );

        if (!candidates.length) return 0;

        // Сколько времени осталось до останова (с запасом 2 минуты).
        const budget = () =>
            Math.min(stopAt, startedAt + MAX_RUNTIME_MS) -
            Date.now() - 2 * 60 * 1000;

        const coldTooLate = () => budget() < SEED_MIN_MS + 5 * 60 * 1000;

        const batch = [];

        for (const id of candidates) {
            if (outOfTime() || blocked || exiting || stale()) break;
            if (batch.length >= SEED_BATCH_SIZE) break;

            // Тёплым хватает 30 минут, холодным нужно ≥3 часов до останова.
            if (isWarm(id) ? budget() < WARM_MIN_MS : coldTooLate()) break;

            let cardsFlag = null;

            try {
                cardsFlag = await cardFlag(id);
            } catch (e) {
                console.warn(
                    `Проверка карточек не сработала (${e.message}) — ` +
                    'сею без неё.'
                );
            }

            // Пропуск только при явном false; true и null — берём.
            if (cardsFlag === false) continue;

            const dropsFlag = await dropsLeft(id);

            if (dropsFlag === false) {
                state.dry[id] = Date.now();
                saveState();

                console.log(
                    `Страница карточек: у appid ${id} дропов не осталось — ` +
                    'пропускаю, «сухая» на 90 дней.'
                );

                continue;
            }

            batch.push(id);
        }

        saveState();

        if (!batch.length) {
            if (!outOfTime() && !blocked && !exiting && !stale() &&
                coldTooLate()) {
                console.log(
                    'До останова меньше 3 часов, а «тёплых» игр с дропами ' +
                    'не набралось — посев завершён.'
                );

                seedCapped = true;
            }

            return 0;
        }

        const warmCount = batch.filter(isWarm).length;
        const needMs = warmCount ? WARM_MIN_MS : SEED_MIN_MS;
        const playMs = budget();

        if (playMs < needMs) {
            console.log('До останова слишком мало времени — посев завершён.');

            seedCapped = true;

            return 0;
        }

        const beforeMap = await getPlaytimes();
        const playStartMs = Date.now();

        console.log(
            `Посев пачкой: ${batch.length} игр одновременно ` +
            `(тёплых: ${warmCount}), играем до останова ` +
            `(до ${Math.round(playMs / 60000)} мин):`
        );

        for (const id of batch) {
            console.log(
                `  ${id} — ${nameOf(names, id)}` +
                (isWarm(id) ? ' (тёплая)' : '')
            );
        }

        const active = new Set(batch);
        const lastCount = new Map(batch.map(id => [
            id,
            state.drops[id] && Number.isFinite(state.drops[id].n)
                ? state.drops[id].n
                : null
        ]));
        const nightDrops = new Map(batch.map(id => [id, 0]));

        let nightTotal = 0;
        let dropSeen = false;
        let checkedOk = false;

        const pollPages = async isFinal => {
            let changed = false;
            let polled = 0;
            let answered = 0;
            let remainingSum = 0;

            for (const id of [...active]) {
                if (blocked || stale()) break;

                polled++;

                const n = await dropsNow(id);

                if (n === null) continue;

                checkedOk = true;
                answered++;
                remainingSum += n;

                const prev = lastCount.get(id);

                if (prev !== null && prev !== undefined && n < prev) {
                    const got = prev - n;

                    nightDrops.set(id, nightDrops.get(id) + got);
                    nightTotal += got;
                    sessionCards += got;

                    console.log(
                        `[${hhmm(new Date())}] ${nameOf(names, id)}: ` +
                        `дропнуло карточек ${got} (дропов осталось: ${n}). ` +
                        `Всего за сессию: ${sessionCards}.`
                    );
                }

                lastCount.set(id, n);

                if (n === 0) {
                    state.dry[id] = Date.now();
                    active.delete(id);
                    changed = true;

                    console.log(`Игра докопана: ${nameOf(names, id)}.`);
                }
            }

            if (!isFinal && changed && active.size && !stale()) {
                user.gamesPlayed([...active].slice(0, PLAY_LIST_MAX));
            }

            console.log(
                `[${hhmm(new Date())}] Опрос страниц: ответили ${answered} ` +
                `из ${polled}, дропов осталось ${remainingSum}.`
            );

            saveState();
        };

        const stopGames = async () => {
            try {
                user.gamesPlayed([]);
            } catch { /* не критично */ }

            // Даём Steam время обновить счётчики после остановки.
            await sleep(30 * 1000);
        };

        let cycle = 0;

        while (
            !outOfTime() && !blocked && !stale() && active.size &&
            budget() >= CYCLE_MIN_MS
        ) {
            cycle += 1;

            const available = budget();
            const cycleMs = available < CYCLE_PLAY_MS + CYCLE_MIN_MS
                ? available : CYCLE_PLAY_MS;
            const endAt = Date.now() + cycleMs;

            user.gamesPlayed([...active].slice(0, PLAY_LIST_MAX));

            console.log(
                `Цикл ${cycle}: играю ${active.size} игр ` +
                `(${Math.round(cycleMs / 60000)} мин).`
            );

            while (
                Date.now() < endAt && !outOfTime() && !blocked && !stale()
            ) {
                await sleep(Math.min(5 * 60 * 1000,
                    Math.max(1000, endAt - Date.now())));

                if (blocked || stale()) break;

                // Фаза фарма, если Web API вдруг отдаёт дропы.
                try {
                    const badges = await getBadges();

                    if (badges.farms.length) {
                        dropSeen = true;

                        console.log(
                            `Пересчёт значков: игр с дропами ` +
                            `${badges.farms.length}, осталось карточек ` +
                            `${badges.totalRemaining} — к фазе фарма.`
                        );

                        break;
                    }
                } catch (e) {
                    if (/Сессия потеряна/.test(e.message)) throw e;
                }
            }

            if (dropSeen || stale()) break;

            await stopGames();

            if (stale()) break;

            await pollPages(true);

            console.log(
                `Цикл ${cycle} завершён: карточек за ночь ${nightTotal}, ` +
                `игр осталось ${active.size}.`
            );
        }

        if (budget() < CYCLE_MIN_MS) seedCapped = true;

        for (const id of batch) state.seeded[id] = Date.now();

        if (dropSeen) {
            // Остальные игры пачки продолжают играть в фазе фарма.
            seedCarry = [...active];
            saveState();

            return batch.length;
        }

        const playedMs = Date.now() - playStartMs;

        if (checkedOk && playedMs >= 60 * 60 * 1000) {
            const afterMap = await getPlaytimes();

            const gotIds = [];
            const waitIds = [];
            const triedOut = [];
            const notLaunched = [];

            for (const id of batch) {
                if (!active.has(id)) continue;

                if (beforeMap && afterMap) {
                    const b = beforeMap.get(id) || { total: 0 };
                    const a = afterMap.get(id) || { total: 0 };

                    if (a.total - b.total < MIN_SEED_PLAYTIME_MIN) {
                        notLaunched.push(id);
                        continue;
                    }
                }

                state.warm[id] = Date.now();

                if (nightDrops.get(id) > 0) {
                    state.tries[id] = 0;
                    gotIds.push(id);
                } else if (nightTotal === 0 && playedMs >= 4 * 60 * 60 * 1000) {
                    state.tries[id] = (state.tries[id] || 0) + 1;

                    if (state.tries[id] >= SEED_MAX_TRIES) {
                        state.dry[id] = Date.now();
                        triedOut.push(id);
                    } else {
                        waitIds.push(id);
                    }
                } else {
                    waitIds.push(id);
                }
            }

            console.log(
                `Итог пачки: карточек за ночь ${nightTotal}, ` +
                `игр с дропами ${gotIds.length}, без дропов ${waitIds.length}, ` +
                `докопано ${batch.length - active.size}, ` +
                `исчерпали ${SEED_MAX_TRIES} попыток ${triedOut.length}, ` +
                `не запустились ${notLaunched.length}.`
            );

            if (notLaunched.length) {
                console.log(`  не запустились: ${notLaunched.join(', ')}.`);
            }
        }

        saveState();

        return batch.length;
    };

    while (
        !outOfTime() && !blocked && !exiting && !stale() && !seedCapped
    ) {
        const badges = await getBadges();
        const farms = badges.farms.filter(f => !isStuck(f.appid));

        console.log(
            `Значков: ${badges.count}, игр с недокопанными карточками: ` +
            `${farms.length} (осталось карточек: ${badges.totalRemaining}).`
        );

        if (farms.length) {
            const carry = seedCarry;

            seedCarry = [];

            await farmBatch(farms, carry);
            continue;
        }

        if (!cardSet) {
            finish(
                'Игр с дропами нет, а список карточных игр недоступен — ' +
                'посеять нечего.'
            );

            return;
        }

        const before = sessionSeeded;

        sessionSeeded += await seedPhase(badges.badged);

        if (sessionSeeded === before && !seedCapped) {
            finish('Подходящих для посева игр не осталось.');

            return;
        }
    }

    finish(
        blocked
            ? 'Аккаунт занят другим клиентом — завершаюсь.'
            : 'Время сессии вышло. Завершаюсь.'
    );
};

const isFatal = e =>
    !!e && (
        e.eresult === 5 ||
        /HTTP 40[13]/.test(e.message || '') ||
        /ключ недействителен/.test(e.message || '')
    );

const main = async () => {
    for (let attempt = 1; attempt <= MAX_RECONNECTS; attempt++) {
        let err = null;

        try {
            await runSession();

            return;
        } catch (e) {
            err = e;
        }

        if (isFatal(err)) {
            console.error('Фатальная ошибка:', err.message);

            process.exit(1);
        }

        console.error(
            `Сбой сессии (${err.message}). Переподключение через ` +
            `${RECONNECT_WAIT_MS / 1000} с ` +
            `(попытка ${attempt} из ${MAX_RECONNECTS}).`
        );

        exiting = false;

        const fresh = readJSON(STATE_FILE, {});

        state.seeded = fresh.seeded || {};
        state.stuck = fresh.stuck || {};
        state.dry = fresh.dry || {};
        state.f2p = fresh.f2p || {};
        state.f2pChecked = fresh.f2pChecked || {};
        state.cards = fresh.cards || {};
        state.drops = fresh.drops || {};
        state.warm = fresh.warm || {};
        state.tries = fresh.tries || {};

        try {
            user.logOff();
        } catch { /* не был подключён */ }

        await sleep(RECONNECT_WAIT_MS);
    }

    console.error(
        `Не удалось восстановить сессию за ${MAX_RECONNECTS} попыток. ` +
        'Завершаюсь.'
    );

    process.exit(1);
};

main().then(() => process.exit(0)).catch(e => {
    console.error('Необработанная ошибка:', e && e.message);
    process.exit(1);
});
