# steam-card-kit

A set of scripts for automated Steam trading card management on a headless server (tested on FreeBSD): farming cards by playing card-enabled games, claiming free games and promos that drop cards, and trading duplicate cards 1:1 with bot partners to complete sets.

**Disclaimer.** Automating Steam actions may violate the Steam Subscriber Agreement. Use at your own risk and only on your own accounts. The author is not responsible for account restrictions or bans.

## How it works

Steam drops trading cards only for games you actually play, and the Web API badges endpoint only shows games that have been played at least once. The toolkit follows this pipeline: claim free games and promos first, export a library snapshot, farm the games (both collecting remaining drops and seeding new ones), then trade duplicates with bot partners to fill missing cards in each set.

## Scripts

- owned_export.js exports a snapshot of the owned library to all_owned_apps.txt (appid and names). Run weekly.
- claim.js and promo_claim.js claim free games and promotional items that can drop cards.
- catchup.js catches up on missed card drops after downtime.
- card_farm.js runs two phases. Phase one farms games with remaining card drops, sorted by fewest drops left. Phase two seeds card games that have no badge yet: one game at a time, 30 minutes each, because Steam only credits playtime to the first game in the gamesPlayed list. The session stops at 06:30 or after 7 hours, whichever comes first.
- card_trade.js trades duplicates with bot partners 1:1 within the same set: you give a duplicate and receive a card you are missing. Partner inventories are loaded anonymously from the community endpoint, cached for 24 hours, with cooldowns after HTTP 429. Offers are confirmed automatically (identitySecret) or manually via Telegram notifications.
- setup2fa.js sets up Steam two-factor authentication and generates the identity secret used for automatic offer confirmation.

## Requirements

A FreeBSD or Linux server with Node.js 18+. Steam accounts with the mobile authenticator enabled (otherwise offers go into escrow). A free Steam Web API key from steamcommunity.com/dev/apikey. Trade partners must be on your friends list with public inventories.

## Installation

Install Node.js and npm (on FreeBSD: pkg install node npm), copy the project to the server, then run npm install in the project directory to get steam-user and steam-tradeoffer-manager. Copy config.example.json to config.json and fill in your values.

## Configuration

config.json fields:

- username: your Steam account name, needed for the first interactive login.
- apiKey: Steam Web API key, used to check badge progress.
- tradePartners: array of partner steamid64 values (bots on your friends list).
- partnerCacheHours: partner inventory cache lifetime in hours, default 24.
- partnerCooldownHours: per-partner cooldown after HTTP 429, in hours, default 6.
- freshPerRun: how many uncached partner inventories may be fetched per run, default 1.
- tradeAllowNeutral: set true to allow duplicate-for-duplicate swaps with no gain.
- identitySecret: the identity secret from your authenticator file (maFile). Enables automatic offer confirmation. Treat it as a password: whoever holds it can confirm trades. If empty, offers must be confirmed manually in the mobile app.
- telegramToken and telegramChatId: optional Telegram notifications about sent and accepted offers.

## First run and tokens

Run any script manually once, for example node card_farm.js. It will ask for your password and Steam Guard code, then save data/refresh_token. After that all scripts log in automatically using the saved token. If a token expires (eresult 5), the script deletes it and you repeat the manual login. If you run a script without a terminal and it complains about Steam Guard, it means the token file is missing: do the first login in a terminal.

## Cron jobs

Example schedule (root crontab, adjust paths; on FreeBSD cron has an empty PATH, so always use the full path to node):

    30 7 * * *        /usr/local/bin/node /path/to/steam-card-kit/claim.js        >> /path/to/steam-card-kit/claim.log        2>&1
    0 0 * * *         /usr/local/bin/node /path/to/steam-card-kit/card_farm.js    >> /path/to/steam-card-kit/card_farm.log    2>&1
    0 10,19,22 * * *  /usr/local/bin/node /path/to/steam-card-kit/promo_claim.js  >> /path/to/steam-card-kit/promo_claim.log  2>&1
    10 8,12,16,20 * * /usr/local/bin/node /path/to/steam-card-kit/card_trade.js   >> /path/to/steam-card-kit/card_trade.log   2>&1
    5 11 * * *        /usr/local/bin/node /path/to/steam-card-kit/catchup.js      >> /path/to/steam-card-kit/catchup.log      2>&1
    0 12 * * 1        /usr/local/bin/node /path/to/steam-card-kit/owned_export.js >> /path/to/steam-card-kit/owned_export.log 2>&1
    35 0-9,11-18,20-21,23 * * * /usr/local/bin/node /path/to/steam-card-kit/freepackages.js >> /path/to/steam-card-kit/freepackages.log 2>&1


The farm runs nightly at 00:00 and stops itself at 06:30. owned_export is deliberately scheduled outside the farm window (a separate login in the same account kicks the farm session with LogonSessionReplaced). card_trade uses a lock file, so parallel launches are safe.

## State files

All state lives in the data/ directory and stays on your server: refresh_token (login token), cards_state.json (seeding history and a blacklist of stuck games), card_trade_state.json and trade_polldata.json (offer tracking; do not delete polldata, or past offers will show up as unknown), partner_cache/ (partner inventory snapshots), partner_cooldown.json and http_429_until.json (cooldown state). all_owned_apps.txt is the library snapshot and is written next to the scripts. None of these files belong in a public repository.

## Troubleshooting

HTTP 429 on partner inventory loads: the script retries once after a delay and then applies a per-partner cooldown plus a global pause; the 24-hour inventory cache makes the problem disappear after the first successful snapshot per partner. LogonSessionReplaced (eresult 34): another client logged into the account, check cron schedules for overlaps. 403 from the Web API: the API key is missing or invalid. Account busy: another client is in game, the script yields.

## Security

Keep config.json and the data/ directory private; never publish refresh tokens, API keys or identity secrets. Test new setups on a spare account first.
