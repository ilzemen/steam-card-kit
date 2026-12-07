#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');

const DIR = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const DATA_DIR = path.join(DIR, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

const user = new SteamUser({ dataDirectory: DATA_DIR });

const askCode = question => new Promise(res => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(question, code => { rl.close(); res(code.trim()); });
});

// на этапе первого входа может понадобиться код с e-mail (Steam Guard без телефона)
user.on('steamGuard', async (type, callback, lastCodeWrong) => {
  callback(await askCode(`Код Steam Guard${lastCodeWrong ? ' (неверный, введите ещё раз)' : ''}: `));
});

user.on('error', err => {
  console.error('Ошибка:', err.message);
  if (err.eresult === 89) console.log('На аккаунте уже есть аутентификатор — сначала снимите его с телефона (шаг 1).');
  process.exit(1);
});

user.on('loggedOn', async () => {
  try {
    console.log('Вход выполнен. Регистрирую новый аутентификатор...');
    const res = await new Promise((resolve, reject) =>
      user.enableTwoFactor((err, r) => err ? reject(err) : resolve(r)));

    if (res.status !== 1) throw new Error('enableTwoFactor вернул статус ' + res.status);

    const ma = {
      account_name: config.username,
      shared_secret: res.shared_secret.toString('base64'),
      identity_secret: res.identity_secret.toString('base64'),
      revocation_code: res.revocation_code,
      status: 1
    };

    console.log('Подтверждаю активацию (код из SMS придёт на ваш телефон)...');
    const code = SteamTotp.generateAuthCode(ma.shared_secret);
    await new Promise((resolve, reject) =>
      user.finalizeTwoFactor(Buffer.from(ma.shared_secret, 'base64'), code, err => err ? reject(err) : resolve()));

    fs.writeFileSync(path.join(DATA_DIR, 'authenticator.json'), JSON.stringify(ma, null, 2));
    fs.chmodSync(path.join(DATA_DIR, 'authenticator.json'), 0o600);

    config.sharedSecret = ma.shared_secret;
    fs.writeFileSync(path.join(DIR, 'config.json'), JSON.stringify(config, null, 2));
    fs.chmodSync(path.join(DIR, 'config.json'), 0o600);

    console.log('\nГотово! Всё сохранено автоматически:');
    console.log('  shared_secret    → вписан в config.json');
    console.log('  бэкап секретов   → data/authenticator.json');
    console.log('  revocation_code  → ' + ma.revocation_code + '  ← ПЕРЕПИШИТЕ СЕБЕ, это ключ снятия 2FA');
    console.log('\nТеперь claim.js полностью автономен. Телефон к этому аккаунту больше не привязан.');
    user.logOff();
  } catch (err) {
    console.error('Не удалось:', err.message);
    process.exit(1);
  }
});

user.logOn({ accountName: config.username, password: config.password });

