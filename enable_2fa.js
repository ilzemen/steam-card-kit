#!/usr/bin/env node
// enable_2fa.js — включение мобильного аутентификатора (с возобновлением).
// Запуск: STEAM_LOGIN='...' STEAM_PASSWORD='...' node enable_2fa.js
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const LOGIN = process.env.STEAM_LOGIN;
const PASSWORD = process.env.STEAM_PASSWORD;
if (!LOGIN || !PASSWORD) {
  console.error('Задайте STEAM_LOGIN и STEAM_PASSWORD');
  process.exit(1);
}

const MA_DIR = path.join(__dirname, 'maFiles');
if (!fs.existsSync(MA_DIR)) fs.mkdirSync(MA_DIR, { recursive: true });
const MA_PATH = path.join(MA_DIR, `${LOGIN}.maFile`);

const log = (level, msg, extra) => {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${t}] [${level}] ${msg}`);
  if (extra !== undefined) console.log('           ' + JSON.stringify(extra, null, 2));
};

const ask = (q) => new Promise(res => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(q, a => { rl.close(); res(a.trim()); });
});

const client = new SteamUser({
  dataDirectory: path.join(__dirname, 'data_2fa'),
  autoRelogin: false
});

client.on('steamGuard', (domain, callback, lastCodeWrong) => {
  log('INFO', `Нужен код Steam Guard (${domain ? 'email ' + domain : 'приложение'})` +
    (lastCodeWrong ? ' — прошлый код был неверным' : ''));
  ask('Код Steam Guard: ').then(callback);
});
client.on('refreshToken', t => {
  fs.writeFileSync(path.join(MA_DIR, 'refresh_token_2fa.txt'), t.trim() + '\n', { mode: 0o600 });
  log('OK', 'Refresh-токен сохранён в maFiles/refresh_token_2fa.txt');
});
client.on('disconnected', (eresult, msg) => log('WARN', 'Соединение закрыто', { eresult, msg }));
client.on('error', e => {
  log('FATAL', 'Ошибка сессии: ' + e.message, { eresult: e.eresult });
  process.exit(1);
});

const saveMa = (obj) => fs.writeFileSync(MA_PATH, JSON.stringify(obj, null, 2), { mode: 0o600 });

const enableTwoFactor = () => new Promise((resolve, reject) => {
  client.enableTwoFactor((err, resp) => err ? reject(err) : resolve(resp));
});

const finalizeTwoFactor = (secretBuf, code) => new Promise((resolve, reject) => {
  client.finalizeTwoFactor(secretBuf, code, (err) => err ? reject(err) : resolve());
});

(async () => {
  log('INFO', 'Вход...', { login: LOGIN });
  await new Promise((resolve, reject) => {
    client.once('loggedOn', resolve);
    client.once('error', reject);
    client.logOn({ accountName: LOGIN, password: PASSWORD });
  });
  log('OK', 'Вошли. SteamID: ' + client.steamID.getSteamID64());

  let ma = null;
  if (fs.existsSync(MA_PATH)) {
    try { ma = JSON.parse(fs.readFileSync(MA_PATH, 'utf8')); } catch (_) {}
  }

  if (ma && ma.shared_secret && ma.status_pending) {
    log('INFO', 'Найден незавершённый аутентификатор из прошлого запуска — enableTwoFactor пропускаю.');
  } else {
    log('INFO', 'Отправляю enableTwoFactor (одна попытка)...');
    let resp;
    try {
      resp = await enableTwoFactor();
    } catch (err) {
      log('FAIL', 'enableTwoFactor вернул ошибку: ' + err.message, { eresult: err.eresult });
      client.logOff();
      process.exit(2);
    }

    log('INFO', 'Ответ Steam (без секретов):', { status: resp.status, server_time: resp.server_time });

    if (resp.status !== 1) {
      log('FAIL', 'Steam не создал аутентификатор. status=' + resp.status);
      client.logOff();
      process.exit(2);
    }

    // сохраняем ВЕСЬ ответ, включая revocation_code
    ma = Object.assign({}, resp, {
      account_name: LOGIN,
      steamid: client.steamID.getSteamID64(),
      status_pending: true,
      created_at: new Date().toISOString()
    });
    saveMa(ma);
    log('OK', 'Pending-аутентификатор создан, всё сохранено в ' + MA_PATH);
    log('WARN', 'Запишите revocation_code отдельно: ' + resp.revocation_code);
  }

  log('INFO', 'Код активации придёт по SMS на привязанный телефон, а если телефона нет — на email.');
  const code = await ask('Код активации (SMS/email), Enter — отложить: ');
  if (!code) {
    log('WARN', 'Отложено. Запустите скрипт снова — он продолжит с этого места.');
    client.logOff();
    process.exit(0);
  }

  try {
    await finalizeTwoFactor(Buffer.from(ma.shared_secret, 'base64'), code);
  } catch (err) {
    log('FAIL', 'Финализация не удалась: ' + err.message, { eresult: err.eresult });
    log('INFO', 'Если код неверный — запустите скрипт снова с новым кодом. Файл сохранён.');
    client.logOff();
    process.exit(3);
  }

  ma.status_pending = false;
  ma.activated_at = new Date().toISOString();
  saveMa(ma);

  log('OK', 'АУТЕНТИФИКАТОР АКТИВЕН.');
  log('OK', 'Текущий TOTP-код: ' + SteamTotp.generateAuthCode(ma.shared_secret));
  client.logOff();
  process.exit(0);
})().catch(e => {
  log('FATAL', 'Необработанная ошибка: ' + e.message);
  process.exit(1);
});
