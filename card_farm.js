#!/usr/bin/env node
'use strict';

// card_farm.js — фарм карточек Steam на headless-сервере. Версия 6.5.
//
// Отличия от версии 6.5:
//   Платность по БЕЛОМУ списку бесплатных payment_method: бесплатные —
//   закрытый набор (None 0, HardwarePromo 16, AuthorizedDevice 30,
//   AutoGrant 64, Valve 129, SteamPressMaster 130, StorePromotion 131,
//   OEMTicket 256, Complimentary 1024); всё неизвестное считается
//   платным. Журналы выдач конвейера (freepackages, promo_claim,
//   catchup) отсекают бесплатные раздачи независимо от pm. Пересечения
//   «платная лицензия + бесплатная выдача» пишутся в
//   data/double_licenses.json (кандидаты на удаление через Steam
//   Support), но из посева не убираются — платная лицензия главнее.
//
// Отличия от версии 6.3:
//   Посев только по платным лицензиям (карта лицензий, licenses_map.json):
//   бесплатные лицензии карточек не дропают никогда (ASF FAQ, Steamworks
//   Free to Keep) — ночные часы больше не тратятся на промо/F2P/freepackage
//   игры. «Бывшие платные» с платной лицензией дропают независимо от
//   is_free в магазине. Плюс кап посева по останову (сессия закрывается
//   сама к 6:30) и лог playtime после каждого посева.
//
// Отличия от версии 6.1:
//   F2P-фильтр до посева: кандидат проверяется анонимным appdetails
//   (is_free); бесплатные игры (Pox Nora, EverQuest II и т. п.) карточек
//   без внутриигровых покупок на $9 не дропают — посев 2 часа впустую.
//   Результат кэшируется в state.f2p (навсегда) и state.f2pChecked
//   (платные, чтобы не переспрашивать); при сбое сети решение
//   не кэшируется — страховкой остаётся механизм «застрявших».
//
// Отличия от версии 6:
//   1. Счётчик поколений сессий: после сбоев соединения старая сессия
//      больше не «доживает» параллельно с новой (раньше два цикла
//      одновременно сеяли одни и те же игры — повторные «Посев: ...»
//      в логе после eresult 34).
//   2. При переподключении состояние (seeded/stuck) перечитывается
//      с диска — посеянные до сбоя игры не переигрываются заново.
//   3. Таймер пересчёта значков — в составе той же очистки; зомби-сессии
//      не продолжают опрашивать API после выхода.
//
// Отличия от версии 5:
//   1. Посев ПО ОДНОЙ игре за раз, по 30 минут (config не нужен —
//      константа SEED_PLAY_MS). Причина: Steam начисляет игровое время
//      и карточки только игре, которая стоит ПЕРВОЙ в списке gamesPlayed.
//      Пачки по 25 игр давали 3 минуты времени лишь первой игре пачки —
//      до порога первого дропа не доживала ни одна. Отсюда «карточек
//      дропнуло 0» при посеянных 3250.
//   2. Пересчёт значков после каждой посеянной игры (раз в 30 минут),
//      при появлении дропов — немедленный переход к фазе фарма.
//   3. Реальный темп: 13–14 игр за ночную сессию. Честная арифметика,
//      а не иллюзия «500 игр в час».
//
// Отличия от версии 4: сетевые сбои не убивают сессию (сохранение
// состояния, переподключение до 5 попыток); фатальны только протухший
// токен и неверный API-ключ. Отличия от версии 3: запросы к Web API
// с таймаутом 30 с и до 3 повторов.
//
// Как устроен Steam:
//   API GetBadges видит только игры, у которых УЖЕ есть значок-статистика
//   (то есть хотя бы раз запущенные с зарегистрированным временем).
//   Две фазы:
//   Фаза 1 (фарм): игры с недокопанными дропами; сортировка по возрастанию
//   остатка — первыми идут игры, у которых осталась одна карточка.
//   Фаза 2 (посев): карточные игры из библиотеки без значка получают
//   по 30 минут «игры» ПО ОДНОЙ; после каждой — пересчёт значков, при
//   появлении дропов возврат к фазе 1.
//   Застрявшие (f2p и «двойные лицензии»): 3 опроса без дропов — чёрный
//   список в data/cards_state.json.
//
// Список карточных игр: репозиторий Citrinate/Steam-MarketableApps,
// кэш 7 дней. Останов: ближайшее 6:30 после старта (не позже 7 часов).
//
// Нужен Steam Web API key в config.json:
//   { "username": "...", "apiKey": "ВАШ_КЛЮЧ" }
//
// Запуск: node card_farm.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const https = require('https');
const SteamUser = require('steam-user');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'token_card_farm.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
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

// Посев: ОДНА игра за раз. Steam учитывает время и дропы только у первой
// игры в gamesPlayed — пачками карточки не капают. 30 минут на игру
// покрывает среднее время до первого дропа.
const SEED_PLAY_MS = 45 * 60 * 1000;

// Если за столько опросов подряд дропов нет — чёрный список.
const STUCK_POLLS = 3;
// Через сколько дней можно пересеять игру, если значок так и не появился.
const SEED_RETRY_MS = 3 * 24 * 60 * 60 * 1000;

// Таймаут и повторы для запросов к Web API.
const API_TIMEOUT_MS = 30000;
const API_RETRIES = 3;

// Переподключение при сетевых сбоях.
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
state.f2p = state.f2p || {};        // подтверждённые is_free=true
state.f2pChecked = state.f2pChecked || {}; // подтверждённые платные

const saveState = () => writeJSON(STATE_FILE, state);

// --- Лицензии: платные против бесплатных ------------------------------------

// Бесплатные лицензии (промо, активации бесплатных пакетов, F2P) карточки
// не дропают никогда. Посев играет только игры с платной лицензией и без
// бесплатной. Карта subid -> {pm, apps} кэшируется и пополняется по мере
// новых лицензий; getProductInfo запрашивается только для новых пакетов.
const FREE_PAYMENT_METHODS = new Set([0, 16, 30, 64, 129, 130, 131, 256, 1024]); // None, HardwarePromo, AuthorizedDevice, AutoGrant, Valve, SteamPressMaster, StorePromotion, OEMTicket, Complimentary

const licNum = value => {
    if (value === null || value === undefined) return NaN;
    if (typeof value === 'number') return value;
    if (typeof value.toNumber === 'function') return value.toNumber();
    return Number(value);
};

const licPackageId = item => {
    if (!item || typeof item !== 'object') return NaN;

    const direct = licNum(item.package_id ?? item.packageID ?? item.package);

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

// Журналы выдач конвейера: что было активировано бесплатно скриптами.
// freepackages/catchup помечают обработанные ПАКЕТЫ (subid), promo_claim —
// активированные appid. Игра, у которой кроме платной есть бесплатная
// выдача, сеется как платная (она и есть платная), но попадает в
// double_licenses.json — двойную лицензию Steam Support может удалить,
// после чего дропы нередко восстанавливаются.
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

// Фармируемые: есть платная лицензия. Бесплатные выдачи (журналы
// конвейера и бесплатные pm) карточек не дают; пересечение «платная +
// бесплатная» пишется в double_licenses.json, но из посева не убирается.
const ensureLicenseMap = async () => {
    if (!user.steamID) {
        throw new Error('Сессия потеряна (steamID недоступен)');
    }

    const licenses = user.licenses || [];

    if (!licenses.length) throw new Error('Steam не прислал список лицензий');

    for (const item of licenses) {
        const subid = licPackageId(item);

        if (!Number.isInteger(subid) || subid <= 0) continue;

        if (!licenseMap[subid]) {
            licenseMap[subid] = {
                pm: licNum(item.payment_method),
                apps: null
            };
        }
    }

    const toFetch = Object.entries(licenseMap)
        .filter(([, rec]) => !Array.isArray(rec.apps))
        .map(([subid]) => Number(subid));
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

        paidApps.add(id);

        if (entry.free) doubles.push(id);
    }

    if (doubles.length) {
        writeJSON(
            DOUBLE_LICENSES_FILE,
            {
                updated: new Date().toISOString(),
                appids: doubles.sort((a, b) => a - b)
            }
        );

        console.log(
            `Двойных лицензий (платная + бесплатная выдача): ` +
            `${doubles.length} — список в data/double_licenses.json.`
        );
    }

    return paidApps;
};

// Игровое время посеянной игры (v1 игнорирует appids_filter — фильтр на месте).
const getPlaytime = appid => new Promise(resolve => {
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
                const g = games.find(x => x.appid === appid);

                resolve(g
                    ? {
                        total: g.playtime_forever,
                        recent: g.playtime_2weeks || 0
                    }
                    : { total: 0, recent: 0 });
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

// Останов = ближайшее 6:30 ПОСЛЕ старта сессии. Дневной запуск получает
// свой предел от момента запуска, ночной кронный — до 6:30 утра.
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

// Названия игр — из снимка библиотеки, чтобы лог был читабельным.
const loadNames = () => {
    const names = new Map();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\t(.*)$/);

            if (m) names.set(Number(m[1]), m[2]);
        }
    } catch { /* снимка нет — в логе будут только appid */ }

    return names;
};

const loadOwnedIds = () => {
    const ids = new Set();

    try {
        for (const line of fs.readFileSync(OWNED_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*(\d+)\t/);

            if (m) ids.add(Number(m[1]));
        }
    } catch { /* снимка нет — посев будет недоступен */ }

    return ids;
};

const nameOf = (names, appid) =>
    names.get(appid) || `(appid ${appid})`;

// Запрос к Web API: таймаут 30 с, до 3 повторов на сетевые сбои.
// 403/401 не повторяем — это проблема ключа, а не сети.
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

// Бесплатность приложения: анонимный appdetails (поле is_free,
// язык и регион на него не влияют). true/false — надёжный ответ,
// null — ответ не получен (сеть, 429, кривой JSON): решение НЕ
// кэшируется, при следующем посеве проверка повторится.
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

// Значки аккаунта. 403 — громкая подсказка про ключ.
const getBadges = async () => {
    // Потеря сессии: steamID сбрасывается в null, и .toString()
    // падал с "Cannot read properties of null". Теперь это чистая
    // ошибка сессии — её обработает переподключение в main().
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

// Список карточных игр: скачивается раз в 7 дней, при сбое берётся кэш.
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

// PICS cache не включаем — он вызывал длительное зависание.
const user = new SteamUser({
    dataDirectory: path.join(DATA, 'card_farm'),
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

user.on('steamGuard', async (domain, callback, lastCodeWrong) => {
    if (!process.stdin.isTTY) {
        console.error(
            'Нужен код Steam Guard, но запуск без терминала. Запустите card_farm.js вручную.'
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
let sessionGen = 0; // номер активной сессии; старые поколения прерываются

// blocked=true означает, что в игру играет ДРУГОЙ клиент. Своя
// gamesPlayed этот флаг не поднимает.
user.on('playingState', (blockedFlag, playingAppIds) => {
    blocked = !!blockedFlag;

    if (blocked) console.log('Обнаружен другой клиент в игре — уступаю.');
});

user.on('error', err => {
    if (err.eresult === 34) {
        // LogonSessionReplaced: выкинул другой вход. После патча
        // machineID это должно исчезнуть; если случилось — выходим
        // чисто, следующий запуск по крону продолжит работу.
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
            'Токен удалён. Запустите node card_farm.js вручную — скрипт запросит пароль и код.'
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

// Сессия: вход, затем основная работа. Resolve — нормальное завершение,
// reject — сбой, который обработает переподключение в main().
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
            'Токена нет, а запуск без терминала — ввести пароль некому. Запустите card_farm.js вручную.'
        );

        process.exit(1);
    }
});

const sessionMain = async (resolve, myGen) => {
    // Признак устаревшего поколения: если случился сбой и началась новая
    // сессия, все циклы этого поколения обязаны немедленно выйти.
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

    if (stale()) return; // пока мы ждали, началась новая сессия

    const outOfTime = () =>
        Date.now() >= stopAt || Date.now() - startedAt >= MAX_RUNTIME_MS;

    if (blocked) {
        console.error(
            'Аккаунт занят другим клиентом. Не мешаю, завершаюсь.'
        );

        return finish('Аккаунт занят другим клиентом.');
    }

    const cardSet = await loadCardSet();

    if (stale()) return;

    if (cardSet) {
        const ownedCards = [...cardSet].filter(id => owned.has(id)).length;

        console.log(`Из них в вашей библиотеке: ${ownedCards}.`);
    }

    // Посев только по платным лицензиям: бесплатные лицензии карточек
    // не дропают никогда. Карта строится один раз и кэшируется; платная =
    // есть лицензия с платным payment_method и нет бесплатной на этот appid.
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

        try {
            user.gamesPlayed([]);
        } catch { /* уже вышли */ }

        console.log('Завершаю сессию.');

        try {
            user.logOff();
        } catch { /* уже вышли */ }

        setTimeout(() => resolve(), 2000);
    }

    // Фарм одной игры до её завершения, чёрного списка или останова.
    const farmOne = async farm => {
        if (stale()) return;

        user.gamesPlayed([farm.appid]);

        console.log(
            `Играю: ${farm.appid} — ${nameOf(names, farm.appid)} ` +
            `(карточек осталось: ${farm.remaining}).`
        );

        await sleep(FIRST_POLL_MS);

        let polls = 0;

        while (!outOfTime() && !blocked && !exiting && !stale()) {
            let mine = null;

            try {
                const badges = await getBadges();

                mine = badges.farms.find(f => f.appid === farm.appid) || null;
            } catch (e) {
                console.error(
                    `Ошибка опроса (${e.message}), повтор через 5 минут.`
                );

                await sleep(5 * 60 * 1000);
                continue;
            }

            const now = mine ? mine.remaining : 0;
            const got = Math.max(0, farm.remaining - now);

            if (got > 0) {
                sessionCards += got;
                polls = 0;

                console.log(
                    `[${hhmm(new Date())}] Дропнуло карточек: ${got}. ` +
                    `Всего за сессию: ${sessionCards}.`
                );
            } else {
                polls++;
            }

            if (!mine || now <= 0) {
                console.log(
                    `Игра докопана: ${nameOf(names, farm.appid)}.`
                );

                return;
            }

            if (polls >= STUCK_POLLS) {
                state.stuck[farm.appid] = Date.now();
                saveState();

                console.log(
                    `Дропов нет ${STUCK_POLLS} опроса подряд — ` +
                    `${nameOf(names, farm.appid)} отправлена в чёрный список.`
                );

                return;
            }

            console.log(
                `[${hhmm(new Date())}] Осталось карточек: ${now} ` +
                `(${nameOf(names, farm.appid)}).`
            );

            await sleep(POLL_INTERVAL_MS);
        }
    };

    // Посев ПО ОДНОЙ игре за раз. Steam учитывает игровое время и дропы
    // только у первой игры в списке gamesPlayed — пачками карточки не
    // капают ни у кого, кроме первой. Поэтому кандидат играется
    // последовательно: SEED_PLAY_MS на игру, после каждой — пересчёт
    // значков; при появлении дропов возврат к фазе фарма.
    const seedPhase = async badged => {
        const now = Date.now();

        if (paidApps === null) {
            console.log('Карта лицензий недоступна — посев пропускаю.');

            return 0;
        }

        const candidates = [...cardSet]
            .filter(id =>
                owned.has(id) &&
                paidApps.has(id) &&
                !badged.has(id) &&
                !state.stuck[id] &&
                (!state.seeded[id] || now - state.seeded[id] > SEED_RETRY_MS))
            .sort((a, b) => a - b);

        const noBadge = [...cardSet]
            .filter(id =>
                owned.has(id) &&
                paidApps.has(id) &&
                !badged.has(id) &&
                !state.stuck[id])
            .length;

        console.log(
            `Карточных игр без значка (платные): ${noBadge}, ` +
            `кандидатов на посев сейчас: ${candidates.length}.`
        );

        if (!candidates.length) return 0;

        let seeded = 0;

        for (const id of candidates) {
            if (outOfTime() || blocked || exiting || stale()) break;

            // Платность решает карта лицензий (ensureLicenseMap):
            // бесплатные лицензии карточек не дропают никогда, а
            // «бывшие платные» с платной лицензией дропают независимо
            // от is_free в магазине. Старый F2P-фильтр по магазину удалён.

            const remainingMs = Math.min(
                stopAt,
                startedAt + MAX_RUNTIME_MS
            ) - Date.now();

            const playMs = Math.min(SEED_PLAY_MS, remainingMs - 2 * 60 * 1000);

            if (playMs < 30 * 60 * 1000) {
                console.log('До останова меньше часа — посев завершён.');

                seedCapped = true;

                break;
            }

            user.gamesPlayed([id]);

            console.log(
                `Посев: ${id} — ${nameOf(names, id)} ` +
                `(${Math.round(playMs / 60000)} мин).`
            );

            await sleep(playMs);

            try {
                const pt = await getPlaytime(id);

                if (pt !== null) {
                    console.log(
                        `playtime ${id}: ${pt.total} мин ` +
                        `(за 2 недели: ${pt.recent}).`
                    );
                }
            } catch { /* не критично */ }

            if (stale()) break; // сбой во время сна — не помечаем посев вслепую

            state.seeded[id] = Date.now();
            seeded += 1;
            saveState();

            let badges = null;

            try {
                badges = await getBadges();
            } catch (e) {
                if (/Сессия потеряна/.test(e.message)) throw e;

                console.error(
                    `Ошибка пересчёта значков (${e.message}) — продолжаю посев.`
                );

                continue;
            }

            if (badges.farms.length) {
                console.log(
                    `Пересчёт значков: игр с дропами ${badges.farms.length}, ` +
                    `осталось карточек ${badges.totalRemaining} — к фазе фарма.`
                );

                return seeded;
            }
        }

        return seeded;
    };

    while (
        !outOfTime() && !blocked && !exiting && !stale() && !seedCapped
    ) {
        const badges = await getBadges();
        const farms = badges.farms.filter(f => !state.stuck[f.appid]);

        console.log(
            `Значков: ${badges.count}, игр с недокопанными карточками: ` +
            `${farms.length} (осталось карточек: ${badges.totalRemaining}).`
        );

        if (farms.length) {
            await farmOne(farms[0]);
            continue;
        }

        if (!cardSet) {
            finish(
                'Игр с дропами нет, а список карточных игр недоступен — посеять нечего.'
            );

            return;
        }

        sessionSeeded += await seedPhase(badges.badged);
    }

    finish(
        blocked
            ? 'Аккаунт занят другим клиентом — завершаюсь.'
            : 'Время сессии вышло. Завершаюсь.'
    );
};

// Фатальные ошибки: не та сеть, а аккаунт/ключ.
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

            return; // нормальное завершение сессии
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

        // Перечитываем состояние с диска: игры, посеянные до сбоя,
        // не переигрываем заново.
        const fresh = readJSON(STATE_FILE, {});

        state.seeded = fresh.seeded || {};
        state.stuck = fresh.stuck || {};
        state.f2p = fresh.f2p || {};
        state.f2pChecked = fresh.f2pChecked || {};

        try {
            user.logOff();
        } catch { /* не был подключён */ }

        await sleep(RECONNECT_WAIT_MS);
    }

    console.error(
        `Не удалось восстановить сессию за ${MAX_RECONNECTS} попыток. Завершаюсь.`
    );

    process.exit(1);
};

main();
