#!/usr/bin/env node
'use strict';

// card_trade.js — обмен дублирующихся карточек Steam с ботами-партнёрами
// (1:1 same-set: отдаю дубль, получаю карту того же набора; количество
// карт с обеих сторон всегда одинаково). Версия 9.5.
//
// Отличия от 9.4:
//   1. Уведомления в Telegram И в MAX (config.maxToken + maxUserId/maxChatId).
//      Сертификаты Минцифры для MAX берутся из config.maxCaFile (по умолчанию
//      /usr/local/etc/ssl/certs/russian_trusted_bundle_max2.pem, если есть).
//   2. Сбой одного канала уведомлений не мешает другому и работе скрипта.
//
// Партнёры в config.tradePartners: steamid64, Trade URL с токеном или
// объект {id, token}; плюс необязательная карта config.tradeTokens.
// Недрузья без токена пропускаются до загрузки инвентаря. Фольга —
// отдельный набор. Ошибка (15) — отступление партнёра на 2 часа.
//
// Запуск: node card_trade.js
// Замок от параллельного запуска: data/card_trade.lock.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const https = require('https');
const tls = require('tls');
const SteamUser = require('steam-user');
const TradeOfferManager = require('steam-tradeoffer-manager');

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const TOKEN_FILE = path.join(DATA, 'token_card_trade.txt');
const SHARED_TOKEN_FILE = path.join(DATA, 'refresh_token');

// Свой токен на скрипт: общий refresh token вызывал замену
// сессий (eresult 34) при одновременных входах. При первом
// запуске копируем общий токен, дальше у каждого свой.
if (!fs.existsSync(TOKEN_FILE) && fs.existsSync(SHARED_TOKEN_FILE)) {
    fs.copyFileSync(SHARED_TOKEN_FILE, TOKEN_FILE);
}
const STATE_FILE = path.join(DATA, 'card_trade_state.json');
const POLL_FILE = path.join(DATA, 'trade_polldata.json');
const CACHE_DIR = path.join(DATA, 'partner_cache');
const COOLDOWN_FILE = path.join(DATA, 'partner_cooldown.json');
const GLOBAL_429_FILE = path.join(DATA, 'http_429_until.json');

const DEFAULT_MAX_CA_FILE = '/usr/local/etc/ssl/certs/russian_trusted_bundle_max2.pem';

const APPID = 753;
const CONTEXT = 6;

const MAX_ITEMS_PER_OFFER = 200;
const PARTNER_PAUSE_MS = 10000;
const OFFER_SETTLE_MS = 8000;
const START_PAUSE_MS = 90000;
const FOUR29_RETRY_MS = 10 * 60 * 1000;
const GLOBAL_429_PAUSE_MS = 60 * 60 * 1000;
const ACCESS_DENIED_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const WEB_SESSION_TIMEOUT_MS = 30000;
const REFRESH_SESSION_TIMEOUT_MS = 20000;
const LOCK_FRESH_MS = 6 * 60 * 60 * 1000;
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const STEAM64_BASE = 76561197960265728n;

const ACTIVE_FILTER =
    (TradeOfferManager.EOfferFilter &&
        (TradeOfferManager.EOfferFilter.ActiveOnly ||
            TradeOfferManager.EOfferFilter.Active ||
            TradeOfferManager.EOfferFilter.ACTIVE)) || 1;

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
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

const PARTNER_CACHE_TTL_MS =
    Math.max(1, Number(config.partnerCacheHours) || 24) * 3600 * 1000;

const PARTNER_COOLDOWN_MS =
    Math.max(1, Number(config.partnerCooldownHours) || 6) * 3600 * 1000;

// Замок от параллельного запуска.
const LOCK = path.join(DATA, 'card_trade.lock');

if (fs.existsSync(LOCK)) {
    const age = Date.now() - fs.statSync(LOCK).mtimeMs;

    if (age < LOCK_FRESH_MS) {
        console.log('card_trade уже запущен (замок свежий). Выходим.');
        process.exit(0);
    }

    console.log('Замок устарел — считаю прошлый запуск упавшим.');
}

fs.writeFileSync(LOCK, String(process.pid));
process.on('exit', () => {
    try { fs.unlinkSync(LOCK); } catch { /* уже нет */ }
});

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
    pending: {},
    accepted: 0
});

state.pending = state.pending || {};

const saveState = () => writeJSON(STATE_FILE, state);

const sleep = ms => new Promise(r => setTimeout(r, ms));

const hhmm = () => {
    const d = new Date();
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
};

const log = msg => console.log(`[${hhmm()}] ${msg}`);

const stateName = s =>
    (TradeOfferManager.ETradeOfferState &&
        TradeOfferManager.ETradeOfferState[s]) || String(s);

// --- Уведомления: Telegram и MAX -------------------------------------------

// Telegram (если заданы telegramToken и telegramChatId).
const notifyTelegram = async text => {
    if (!config.telegramToken || !config.telegramChatId) return;

    const url =
        `https://api.telegram.org/bot${config.telegramToken}/sendMessage` +
        `?chat_id=${encodeURIComponent(config.telegramChatId)}` +
        `&text=${encodeURIComponent(text)}`;

    await new Promise((res, rej) => {
        const req = https.get(url, r => {
            r.resume();
            r.statusCode === 200 ? res() : rej(new Error('HTTP ' + r.statusCode));
        });

        req.setTimeout(15000, () => req.destroy(new Error('таймаут')));
        req.on('error', rej);
    });
};

// Сертификаты для MAX: встроенные корни Node + бандл Минцифры.
const maxCaList = () => {
    const file = config.maxCaFile || DEFAULT_MAX_CA_FILE;

    try {
        if (fs.existsSync(file)) {
            return [...tls.rootCertificates, fs.readFileSync(file, 'utf8')];
        }
    } catch (e) {
        console.warn(`Не удалось прочитать файл сертификатов ${file}: ${e.message}`);
    }

    return undefined;
};

// MAX (если заданы maxToken и maxUserId либо maxChatId).
// POST /messages, токен — в заголовке Authorization без префикса.
const notifyMax = async text => {
    if (!config.maxToken || !(config.maxUserId || config.maxChatId)) return;

    const host = String(config.maxApiHost || 'platform-api2.max.ru');

    const query = config.maxChatId
        ? `chat_id=${encodeURIComponent(config.maxChatId)}`
        : `user_id=${encodeURIComponent(config.maxUserId)}`;

    const body = JSON.stringify({ text: String(text).slice(0, 4000) });
    const ca = maxCaList();

    await new Promise((res, rej) => {
        const req = https.request({
            host,
            path: `/messages?${query}`,
            method: 'POST',
            ca,
            headers: {
                'Authorization': String(config.maxToken),
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }
        }, r => {
            let resp = '';

            r.on('data', d => resp += d);
            r.on('end', () => {
                if (r.statusCode === 200) return res();

                rej(new Error(`HTTP ${r.statusCode} ${resp.slice(0, 200)}`));
            });
        });

        req.setTimeout(15000, () => req.destroy(new Error('таймаут')));
        req.on('error', rej);
        req.write(body);
        req.end();
    });
};

// Оба канала независимо: сбой одного не мешает другому.
const notify = async text => {
    const jobs = [
        ['Telegram', notifyTelegram(text)],
        ['MAX', notifyMax(text)]
    ];

    const results = await Promise.allSettled(jobs.map(j => j[1]));

    results.forEach((r, i) => {
        if (r.status === 'rejected') {
            const err = r.reason || {};

            console.warn(
                `Уведомление (${jobs[i][0]}) не доставлено: ` +
                `${err.code ? err.code + ' ' : ''}${err.message || err}`
            );
        }
    });
};

// --- Разбор списка партнёров ----------------------------------------------

const accountIdToSteam64 = acc => String(BigInt(acc) + STEAM64_BASE);

// Элемент tradePartners -> { id, token } либо null.
const parsePartner = entry => {
    if (entry && typeof entry === 'object') {
        const base = parsePartner(entry.id || entry.url || entry.steamid);

        if (!base) return null;

        return { id: base.id, token: String(entry.token || base.token || '') };
    }

    const s = String(entry || '').trim();

    if (!s) return null;

    if (/tradeoffer\/new/i.test(s)) {
        const partner = (s.match(/[?&]partner=(\d+)/i) || [])[1];
        const token = (s.match(/[?&]token=([\w-]+)/i) || [])[1] || '';

        if (!partner) return null;

        return { id: accountIdToSteam64(partner), token };
    }

    if (/^\d{17}$/.test(s)) return { id: s, token: '' };

    // Короткий код друга (accountid).
    if (/^\d{1,10}$/.test(s)) return { id: accountIdToSteam64(s), token: '' };

    return null;
};

const buildPartners = () => {
    const raw = Array.isArray(config.tradePartners) ? config.tradePartners : [];
    const extra = (config.tradeTokens && typeof config.tradeTokens === 'object')
        ? config.tradeTokens : {};

    const byId = new Map();

    for (const entry of raw) {
        const p = parsePartner(entry);

        if (!p) {
            log(`Не удалось разобрать партнёра в config.json: ${JSON.stringify(entry)}`);
            continue;
        }

        const token = p.token || String(extra[p.id] || '');
        const prev = byId.get(p.id);

        byId.set(p.id, { id: p.id, token: token || (prev ? prev.token : '') });
    }

    return [...byId.values()];
};

const user = new SteamUser({
    dataDirectory: path.join(DATA, 'card_trade'),
    renewRefreshTokens: true
});

const manager = new TradeOfferManager({
    steam: user,
    language: 'english',
    pollInterval: 60000,
    identitySecret: config.identitySecret || undefined
});

try {
    if (fs.existsSync(POLL_FILE)) {
        manager.pollData = JSON.parse(fs.readFileSync(POLL_FILE, 'utf8'));
    }
} catch { /* повреждённый файл — начнём с пустого */ }

manager.on('pollData', p => writeJSON(POLL_FILE, p));

manager.on('sentOfferChanged', (offer, oldState) => {
    log(`Offer #${offer.id}: ${stateName(oldState)} -> ${stateName(offer.state)}.`);

    const s = offer.state;

    if (s === TradeOfferManager.ETradeOfferState.Accepted) {
        state.accepted = (state.accepted || 0) + 1;

        log(`Обмен #${offer.id} ПРИНЯТ. Всего принятых обменов за историю: ${state.accepted}.`);

        notify(`Обмен #${offer.id} ПРИНЯТ. Всего принятых: ${state.accepted}.`);

        delete state.pending[offer.id];
        saveState();
    } else if (
        s !== TradeOfferManager.ETradeOfferState.Active &&
        s !== TradeOfferManager.ETradeOfferState.CreatedNeedsConfirmation
    ) {
        delete state.pending[offer.id];
        saveState();
    }
});

manager.on('receivedOfferChanged', offer => {
    log(`Входящий offer #${offer.id} от ${offer.partner} — ` +
        `${stateName(offer.state)}. ` +
        `(Автопринятие не включено: сначала посмотрите его в Steam.)`);
});

let webSessionCookies = null;
let webSessionCount = 0;

user.on('webSession', (steamID, cookies) => {
    webSessionCookies = cookies || [];
    webSessionCount += 1;

    try {
        manager.setCookies(webSessionCookies);
    } catch (e) {
        log(`Не удалось применить куки веб-сессии: ${e.message}`);
    }

    log(`Веб-сессия получена (куки: ${webSessionCookies.length}, событие №${webSessionCount}).`);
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
        console.error('Нужен код Steam Guard, а запуск без терминала. Запустите card_trade.js вручную.');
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

    process.exit(0);
};

user.on('playingState', blocked => {
    if (blocked) {
        log('Аккаунт занят другим клиентом — уступаю.');
        finish();
    }
});

user.on('error', err => {
    if (err.eresult === 34) {
        // LogonSessionReplaced: выкинул другой вход. После патча
        // machineID это должно исчезнуть; если случилось — выходим
        // чисто, следующий запуск по крону продолжит работу.
        console.log('Сессию Steam заменил другой вход; выходим чисто.');
        process.exit(0);
    }
    console.error(`Ошибка: ${err.message} | eresult: ${err.eresult}`);

    if (fs.existsSync(TOKEN_FILE) && err.eresult === 5) {
        fs.unlinkSync(TOKEN_FILE);

        console.log(
            'Токен удалён. Запустите node card_trade.js вручную — скрипт запросит пароль и код.'
        );
    }

    process.exit(1);
});

const waitForWebSession = () => new Promise((resolve, reject) => {
    if (webSessionCookies) return resolve();

    const t0 = Date.now();
    const iv = setInterval(() => {
        if (exiting) {
            clearInterval(iv);
            return reject(new Error('выход'));
        }

        if (webSessionCookies) {
            clearInterval(iv);
            return resolve();
        }

        if (Date.now() - t0 > WEB_SESSION_TIMEOUT_MS) {
            clearInterval(iv);
            return reject(new Error('веб-сессия не получена'));
        }
    }, 500);
});

const refreshWebSession = () => new Promise((resolve, reject) => {
    const before = webSessionCount;

    const timer = setTimeout(() => {
        user.removeListener('webSession', onNew);
        reject(new Error('новая веб-сессия не получена за 20 с'));
    }, REFRESH_SESSION_TIMEOUT_MS);

    const onNew = () => {
        if (webSessionCount > before) {
            clearTimeout(timer);
            user.removeListener('webSession', onNew);
            resolve();
        }
    };

    user.on('webSession', onNew);

    user.webLogOn();
});

// --- Разбор предметов -----------------------------------------------------

const catIs = (t, cat) =>
    String((t && t.category) || '').toLowerCase() === cat;

const tagName = t =>
    String((t && (t.name || t.localized_tag_name)) || '');

const isCard = item => (item.tags || []).some(t =>
    catIs(t, 'item_class') && /trading card/i.test(tagName(t)));

const isFoil = item =>
    /\(Foil\)/i.test(String(item.market_hash_name || '')) ||
    (item.tags || []).some(t =>
        catIs(t, 'cardborder') && /foil/i.test(tagName(t)));

// «Набор»: игра, а для фольги — отдельный набор "<игра> [FOIL]".
const cardGame = item => {
    const t = (item.tags || []).find(x => catIs(x, 'game'));

    let game;

    if (t && tagName(t)) {
        game = tagName(t);
    } else {
        const m = String(item.market_hash_name || '')
            .match(/^(.*\S)\s+-\s+(?:Foil\s+)?Trading Card$/);

        game = m ? m[1] : String(item.market_hash_name || '');
    }

    return isFoil(item) ? `${game} [FOIL]` : game;
};

const buildIndex = inv => {
    const byGame = new Map();

    for (const it of (inv || [])) {
        if (!it || !it.assetid || !isCard(it)) continue;

        const game = cardGame(it);

        if (!byGame.has(game)) byGame.set(game, new Map());

        const cards = byGame.get(game);
        const name = String(it.market_hash_name || '');

        if (!cards.has(name)) cards.set(name, []);
        cards.get(name).push(it);
    }

    return byGame;
};

const inventoryStats = byGame => {
    let cards = 0;
    let dupes = 0;
    let gamesWithDupes = 0;

    for (const [, gameCards] of byGame) {
        for (const [, arr] of gameCards) {
            cards += arr.length;

            if (arr.length > 1) dupes += arr.length - 1;
        }

        if ([...gameCards.values()].some(a => a.length > 1)) gamesWithDupes += 1;
    }

    return { cards, dupes, gamesWithDupes };
};

// --- Свой инвентарь -------------------------------------------------------

const loadMyInventory = () => new Promise((resolve, reject) => {
    manager.getInventoryContents(APPID, CONTEXT, true, (err, inv) => {
        if (err) return reject(err);
        resolve(inv || []);
    });
});

const loadMyInventoryPublic = () => new Promise((resolve, reject) => {
    if (!user.steamID) return reject(new Error('steamID неизвестен'));

    manager.getUserInventoryContents(
        user.steamID.getSteamID64(), APPID, CONTEXT, false, (err, inv) => {
            if (err) return reject(err);
            resolve(inv || []);
        });
});

const loadMyInventoryWithRetry = async () => {
    let lastErr = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            return await loadMyInventory();
        } catch (e) {
            lastErr = e;

            if (!/not logged in/i.test(String(e.message))) throw e;

            if (attempt < 3) {
                log(`Веб-сессия недействительна (${e.message}) — обновляю, попытка ${attempt}/3.`);

                try {
                    await refreshWebSession();
                    log('Новая веб-сессия получена, повторяю загрузку.');
                } catch (e2) {
                    log(`Обновление веб-сессии не удалось: ${e2.message}.`);
                }
            }
        }
    }

    log(`Загрузка через сессию не удалась (${lastErr ? lastErr.message : '?'}) — ` +
        `пробую публичный эндпоинт.`);

    return await loadMyInventoryPublic();
};

// --- Анонимная загрузка инвентаря партнёра --------------------------------

// Заголовки как у curl: с «браузерными» Steam отвечал 429, с этими — 200.
const fetchJSON = url => new Promise((resolve, reject) => {
    const req = https.get(url, {
        headers: {
            'User-Agent': 'curl/8.9.1',
            'Accept': '*/*'
        }
    }, r => {
        if (r.statusCode !== 200) {
            r.resume();

            return reject(new Error('HTTP ' + r.statusCode));
        }

        let body = '';

        r.on('data', d => body += d);
        r.on('end', () => {
            try {
                resolve(JSON.parse(body));
            } catch (e) {
                reject(e);
            }
        });
    });

    req.setTimeout(30000, () => req.destroy(new Error('таймаут 30 с')));
    req.on('error', reject);
});

const loadTheirInventoryAnon = async pid => {
    const base =
        `https://steamcommunity.com/inventory/${pid}/${APPID}/${CONTEXT}` +
        `?l=english&count=2000`;

    const descs = new Map();
    const all = [];
    let start = '';
    let guard = 0;

    while (guard++ < 20) {
        const data = await fetchJSON(base + (start ? `&start_assetid=${start}` : ''));

        for (const d of (data.descriptions || [])) {
            descs.set(`${d.classid}_${d.instanceid || '0'}`, d);
        }

        for (const a of (data.assets || [])) {
            const d = descs.get(`${a.classid}_${a.instanceid || '0'}`);

            if (!d || !d.tradable) continue;

            all.push({
                assetid: String(a.assetid),
                appid: APPID,
                contextid: CONTEXT,
                amount: Number(a.amount || 1),
                market_hash_name: String(d.market_hash_name || ''),
                tags: (d.tags || []).map(t => ({
                    category: t.category,
                    name: t.localized_tag_name || t.name || ''
                }))
            });
        }

        if (!data.more_items) break;

        const last = (data.assets || []).slice(-1)[0];

        if (!last) break;

        start = String(last.assetid);
    }

    return all;
};

// --- Кэш инвентарей партнёров ---------------------------------------------

const cachePath = pid => path.join(CACHE_DIR, `${pid}.json`);

const slimItem = it => ({
    assetid: String(it.assetid || it.id || ''),
    appid: APPID,
    contextid: CONTEXT,
    amount: Number(it.amount || 1),
    market_hash_name: String(it.market_hash_name || ''),
    tags: (it.tags || []).map(t => ({
        category: t.category,
        name: t.name || t.localized_tag_name || ''
    }))
});

const savePartnerCache = (pid, inv) => {
    writeJSON(cachePath(pid), {
        date: Date.now(),
        inv: (inv || []).map(slimItem)
    });
};

const loadPartnerCache = pid => {
    try {
        const rec = JSON.parse(fs.readFileSync(cachePath(pid), 'utf8'));

        if (!rec || !Array.isArray(rec.inv) || !rec.inv.length) return null;
        if (Date.now() - (rec.date || 0) > PARTNER_CACHE_TTL_MS) return null;

        return rec.inv;
    } catch {
        return null;
    }
};

const dropPartnerCache = pid => {
    try {
        fs.unlinkSync(cachePath(pid));
    } catch { /* нет файла — не беда */ }
};

// --- Отступления -----------------------------------------------------------

const cooldowns = readJSON(COOLDOWN_FILE, {});

const saveCooldowns = () => writeJSON(COOLDOWN_FILE, cooldowns);

const partnerOnCooldown = pid =>
    cooldowns[pid] && cooldowns[pid] > Date.now();

const setCooldown = (pid, ms) => {
    cooldowns[pid] = Date.now() + (ms || PARTNER_COOLDOWN_MS);
    saveCooldowns();
};

const clearCooldown = pid => {
    if (cooldowns[pid]) {
        delete cooldowns[pid];
        saveCooldowns();
    }
};

const fmtLeft = ms => {
    const left = Math.max(0, ms - Date.now());
    const min = Math.max(1, Math.round(left / 60000));

    return `${min} мин`;
};

const is429 = e => /\b429\b|too many requests/i.test(String(e.message || ''));

const getGlobal429Until = () =>
    Number(readJSON(GLOBAL_429_FILE, {}).until) || 0;

const setGlobal429Until = ms => writeJSON(GLOBAL_429_FILE, { until: ms });

const clearGlobal429 = () => {
    try {
        fs.unlinkSync(GLOBAL_429_FILE);
    } catch { /* нет файла — не беда */ }
};

const tryAnonInventory = async pid => {
    const inv = await loadTheirInventoryAnon(pid);

    if (!inv.length) {
        throw new Error('инвентарь пуст (приватный или скрыт)');
    }

    savePartnerCache(pid, inv);
    clearCooldown(pid);

    log(`${pid}: инвентарь партнёра загружен анонимно (${inv.length} предметов), ` +
        `закэширован на ${Math.round(PARTNER_CACHE_TTL_MS / 3600000)} ч.`);

    return inv;
};

const loadTheirInventoryWithCache = async pid => {
    const cached = loadPartnerCache(pid);

    if (cached) {
        log(`${pid}: инвентарь партнёра взят из кэша (${cached.length} предметов).`);

        return cached;
    }

    try {
        return await tryAnonInventory(pid);
    } catch (e) {
        if (!is429(e)) throw e;

        log(`${pid}: HTTP 429 — повтор через ${Math.round(FOUR29_RETRY_MS / 60000)} мин.`);

        await sleep(FOUR29_RETRY_MS);

        try {
            return await tryAnonInventory(pid);
        } catch (e2) {
            if (is429(e2)) {
                setCooldown(pid);
                setGlobal429Until(Date.now() + GLOBAL_429_PAUSE_MS);

                log(`${pid}: HTTP 429 повторно — глобальная пауза на ` +
                    `${Math.round(GLOBAL_429_PAUSE_MS / 60000)} мин.`);
            }

            throw e2;
        }
    }
};

// --- Партиция обмена -------------------------------------------------------

const dupesCount = cards => [...cards.values()]
    .reduce((s, arr) => s + Math.max(0, arr.length - 1), 0);

const buildSwap = (myByGame, theirByGame, allowNeutral) => {
    const give = [];
    const receive = [];
    const detail = [];
    let strict = 0;
    let neutral = 0;

    const games = [...myByGame.entries()]
        .filter(([g]) => theirByGame.has(g))
        .sort((a, b) => {
            const d = b[1].size - a[1].size;

            if (d !== 0) return d;

            return dupesCount(b[1]) - dupesCount(a[1]);
        });

    let myDupeTotal = 0;
    let theirDupeTotal = 0;

    for (const [game, myCards] of games) {
        const theirCards = theirByGame.get(game);

        const myCounts = new Map();

        for (const [name, items] of myCards) myCounts.set(name, items.length);

        const myDupes = [];

        for (const [name, items] of myCards) {
            if (items.length > 1) {
                myDupes.push({ name, items: items.slice(1) });
                myDupeTotal += items.length - 1;
            }
        }

        const theirDupes = [];

        for (const [name, items] of theirCards) {
            if (items.length > 1) {
                theirDupes.push({ name, items: items.slice(1), pos: 0 });
                theirDupeTotal += items.length - 1;
            }
        }

        if (!myDupes.length || !theirDupes.length) continue;

        for (const mine of myDupes) {
            for (const mineItem of mine.items) {
                if (give.length >= MAX_ITEMS_PER_OFFER) break;

                let theirs = theirDupes.find(d =>
                    d.pos < d.items.length &&
                    d.name !== mine.name &&
                    !(myCounts.get(d.name) > 0));

                if (theirs) {
                    strict += 1;
                } else if (allowNeutral) {
                    theirs = theirDupes.find(d =>
                        d.pos < d.items.length &&
                        d.name !== mine.name &&
                        !((myCounts.get(d.name) || 0) > 1));

                    if (!theirs) continue;

                    neutral += 1;
                } else {
                    continue;
                }

                give.push(mineItem);
                receive.push(theirs.items[theirs.pos]);

                myCounts.set(theirs.name, (myCounts.get(theirs.name) || 0) + 1);

                detail.push(`${game}: «${mine.name}» -> «${theirs.name}»`);

                theirs.pos += 1;
            }
        }
    }

    log(`Диагностика партиции: общих наборов ${games.length}, ` +
        `моих дублей ${myDupeTotal}, дублей партнёра ${theirDupeTotal}, ` +
        `пар: строгих ${strict}, нейтральных ${neutral}.`);

    return { give, receive, detail, strict, neutral };
};

// --- Отправка offer --------------------------------------------------------

const sendOffer = async (partner, swap) => {
    const pid = partner.id;
    const offer = manager.createOffer(pid);

    offer.setMessage('1:1 same-set trading card swap');

    // Trade-токен нужен, если партнёр не в друзьях.
    if (partner.token) offer.setToken(partner.token);

    offer.addMyItems(swap.give);
    offer.addTheirItems(swap.receive);

    const esc = await new Promise(resolve => {
        try {
            offer.getUserDetails((err, me, them) => {
                if (err) return resolve(null);

                resolve({
                    my: (me && me.escrowDays) || 0,
                    their: (them && them.escrowDays) || 0
                });
            });
        } catch {
            resolve(null);
        }
    });

    if (esc && (esc.my > 0 || esc.their > 0)) {
        log(`${pid}: escrow (${esc.my}/${esc.their} дн.) — пропускаю.`);
        return { sent: false, invalid: false };
    }

    const outcome = await new Promise(resolve => {
        offer.send((err, status) => {
            if (err) {
                if (/pending confirmation/i.test(String(err.message))) {
                    return resolve({ pending: true, id: offer.id, err: null });
                }

                return resolve({ pending: false, id: offer.id, err });
            }

            const needsConfirm =
                status === TradeOfferManager.ETradeOfferState.CreatedNeedsConfirmation ||
                status === 'pending';

            resolve({ pending: needsConfirm, id: offer.id, err: null });
        });
    });

    if (outcome.err) {
        const msg = String(outcome.err.message || '');

        const invalid =
            /invalid|not available|no longer|unavailable/i.test(msg);

        log(`Offer для ${pid}: ошибка — ${msg}.`);

        // (15) AccessDenied: не друзья без верного токена и т. п.
        if (/\(15\)/.test(msg) || outcome.err.eresult === 15) {
            setCooldown(pid, ACCESS_DENIED_COOLDOWN_MS);

            log(`${pid}: доступ запрещён (15) — проверьте дружбу или Trade URL с токеном; ` +
                `отступление ${Math.round(ACCESS_DENIED_COOLDOWN_MS / 3600000)} ч.`);
        }

        return { sent: false, invalid };
    }

    state.pending[String(outcome.id)] = {
        partner: String(pid),
        items: swap.give.length,
        strict: swap.strict,
        neutral: swap.neutral,
        date: Date.now()
    };
    saveState();

    const kinds =
        `строгих ${swap.strict}${swap.neutral ? `, нейтральных ${swap.neutral}` : ''}`;

    const confirmNote = config.identitySecret
        ? 'Подтверждение выполнится автоматически.'
        : 'Проверьте мобильное приложение Steam: может потребоваться подтверждение.';

    log(`Offer #${outcome.id} для ${pid} отправлен: ${swap.give.length} карт ` +
        `(${kinds}). ${confirmNote}`);

    await notify(
        `Offer #${outcome.id} для ${pid}: ${swap.give.length} карт (${kinds}). ` +
        (config.identitySecret
            ? 'Подтверждение автоматически.'
            : 'Проверьте мобильное приложение Steam.')
    );

    for (const d of swap.detail.slice(0, 5)) log(`  ${d}`);

    if (swap.detail.length > 5) {
        log(`  ...и ещё ${swap.detail.length - 5} обменов.`);
    }

    return { sent: true, invalid: false };
};

// Друг ли партнёр. null — список друзей не загружен (решить нельзя).
const isFriend = pid => {
    const friends = user.myFriends || {};

    if (!Object.keys(friends).length) return null;

    return friends[pid] === SteamUser.EFriendRelationship.Friend;
};

// --- Основной прогон -------------------------------------------------------

const run = async () => {
    await waitForWebSession();
    await sleep(OFFER_SETTLE_MS);

    if (user.steamID) {
        log(`Аккаунт: ${user.steamID.getSteamID64()}.`);
    }

    if (!config.identitySecret) {
        log('identitySecret в config.json не задан — подтверждения вручную ' +
            '(либо уведомление в Telegram/MAX, если заданы ключи).');
    }

    const globalUntil = getGlobal429Until();

    if (globalUntil > Date.now()) {
        log(`Глобальная пауза после HTTP 429 активна ещё ${fmtLeft(globalUntil)}: ` +
            `свежие загрузки не выполняются, кэшированные партнёры обрабатываются.`);
    } else if (globalUntil) {
        clearGlobal429();
        log('Глобальная пауза после HTTP 429 закончилась.');
    }

    log(`Пауза ${Math.round(START_PAUSE_MS / 1000)} с после старта сессии.`);
    await sleep(START_PAUSE_MS);

    const partners = buildPartners();

    if (!partners.length) {
        log('В config.json нет tradePartners. Добавьте steamid64 ботов или Trade URL, ' +
            'например: "tradePartners": ["7656119XXXXXXXXXX"], и запустите снова.');
        finish();
        return;
    }

    const myInv = await loadMyInventoryWithRetry();
    const myByGame = buildIndex(myInv);
    const myStats = inventoryStats(myByGame);

    log(`Карточек в инвентаре: ${myStats.cards}, дублей: ${myStats.dupes} ` +
        `(игр с дублями: ${myStats.gamesWithDupes}).`);

    if (!myStats.dupes) {
        log('Дублей нет — обменивать нечего.');
        finish();
        return;
    }

    const activeSent = await new Promise(resolve => {
        manager.getOffers(ACTIVE_FILTER, (err, sent) => {
            resolve(err ? [] : (sent || []));
        });
    });

    const busy = new Set(activeSent
        .filter(o => o.state === TradeOfferManager.ETradeOfferState.Active ||
            o.state === TradeOfferManager.ETradeOfferState.CreatedNeedsConfirmation)
        .map(o => String(o.partner)));

    for (const [id, rec] of Object.entries(state.pending)) {
        if (Date.now() - (rec.date || 0) > PENDING_MAX_AGE_MS) {
            log(`Offer #${id} не получил исхода за 30 дней — снимаю с учёта.`);
            delete state.pending[id];
        }
    }
    saveState();

    const allowNeutral = !!config.tradeAllowNeutral;
    let sentCount = 0;
    let candidates = 0;
    let freshLeft = Math.max(1, Number(config.freshPerRun) || 1);
    let freshBlocked = getGlobal429Until() > Date.now();

    const ordered = [...partners].sort(
        (a, b) => (loadPartnerCache(a.id) ? 0 : 1) - (loadPartnerCache(b.id) ? 0 : 1));

    for (const partner of ordered) {
        const pid = partner.id;

        if (exiting) break;

        if (partnerOnCooldown(pid)) {
            log(`${pid}: партнёр на отступлении (ещё ${fmtLeft(cooldowns[pid])}) — пропускаю без запросов.`);
            continue;
        }

        if (busy.has(pid)) {
            log(`${pid}: уже есть активный offer — пропускаю в этом прогоне.`);
            continue;
        }

        // Недруг без токена: offer всё равно закончится ошибкой (15).
        if (!partner.token && isFriend(pid) === false) {
            log(`${pid}: не в друзьях и нет Trade URL с токеном — пропускаю ` +
                `(добавьте в друзья или укажите ссылку в tradePartners/tradeTokens).`);
            continue;
        }

        if (!loadPartnerCache(pid)) {
            if (freshBlocked) {
                log(`${pid}: кэша нет, но активна пауза после HTTP 429 — откладываю до следующего прогона.`);
                continue;
            }

            if (freshLeft <= 0) {
                log(`${pid}: кэша нет, а лимит свежих снимков за прогон исчерпан — ` +
                    `откладываю на следующий прогон.`);
                continue;
            }

            freshLeft -= 1;
        }

        let theirInv;

        try {
            theirInv = await loadTheirInventoryWithCache(pid);
        } catch (e) {
            if (is429(e)) {
                freshLeft = 0;
                freshBlocked = true;

                log(`${pid}: инвентарь не загружен (HTTP 429). ` +
                    `Свежие загрузки в этом прогоне прекращены.`);
            } else {
                log(`${pid}: инвентарь не загружен (${String(e.message || '')}) — пропускаю.`);
            }

            continue;
        }

        const theirByGame = buildIndex(theirInv);
        const theirStats = inventoryStats(theirByGame);
        const swap = buildSwap(myByGame, theirByGame, allowNeutral);

        log(`${pid}: карточек у партнёра: ${theirStats.cards}, дублей: ${theirStats.dupes}; ` +
            `найдено строгих пар: ${swap.strict}, нейтральных: ${swap.neutral}.`);

        if (!swap.give.length) {
            log(`${pid}: взаимовыгодных обменов не найдено. ` +
                (theirStats.cards
                    ? (theirStats.dupes
                        ? 'У партнёра есть дубли, но не совпадают с вашими недостающими картами same-set.'
                        : 'У партнёра есть карточки, но нет дублей.')
                    : 'У партнёра нет торговых карточек.'));
        } else {
            candidates += 1;

            const res = await sendOffer(partner, swap);

            if (res.sent) sentCount += 1;

            if (res.invalid) {
                dropPartnerCache(pid);
                log(`${pid}: кэш инвентаря сброшен (партнёр не располагает частью карт) — ` +
                    `в следующем прогоне снимок будет перечитан.`);
            }
        }

        await sleep(PARTNER_PAUSE_MS);
    }

    if (sentCount) {
        log(`Отправлено offer: ${sentCount}. ` +
            (config.identitySecret
                ? 'Автоподтверждение активно.'
                : 'Подтверждение — в мобильном приложении (или по уведомлению в Telegram/MAX).'));
    } else if (candidates) {
        log('Offer отправить не удалось.');
    } else {
        log('Отправлять нечего (партиций не найдено либо партнёры на отступлении).');
    }

    finish('Готово.');
};

user.on('loggedOn', () => {
    setTimeout(() => {
        run().catch(e => {
            console.error(`Ошибка прогона: ${e.message}`);
            finish('Прогон прерван ошибкой.');
        });
    }, 5000);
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
    console.error('Токена нет, а запуск без терминала. Запустите card_trade.js вручную.');
    process.exit(1);
}