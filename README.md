# Bullseye bank

Aim sharp. Bet bold. A neon shooting range and play-coin casino you can play with friends.
**Play coins only:** they have no cash value and can't be bought or withdrawn.

## Download (Windows)

Get the latest installer from the [Releases page](../../releases/latest): download `Bullseye-Bank-Setup-x.y.z.exe` and run it.

Windows may say **"Windows protected your PC"** the first time, because the program isn't code-signed.
Click **More info**, then **Run anyway**.

The game always loads the newest version from the server, so you only install once.

## How it fits together

| Folder | What it is |
| --- | --- |
| `game/` | The game itself (one HTML file). Edit this to change the game. |
| `server/` | The game server: accounts, cloud saves, leaderboards, daily challenge and live duels. It also serves the game at `/`. |
| `app/` | The Windows program (Electron). It opens the game from the server and updates itself from GitHub Releases. |

Every player write goes through the server, which checks it: players can only write their own save and their own
leaderboard rows, names go through the profanity and slur filter, impossible scores and rank jumps are refused,
and messages are size- and rate-limited.

## Run it on your own computer

Needs [Node.js](https://nodejs.org) 22.13 or newer.

```powershell
cd server
npm install
npm start          # http://localhost:8080
```

Then open http://localhost:8080 in a browser, or run the program against it:

```powershell
cd app
npm install
$env:BULLSEYE_SERVER = "http://localhost:8080"; npm start
```

## Hosting the server

`render.yaml` sets up a free [Render](https://render.com) web service. Render's free disk is wiped on every
deploy, so saves go in a free [Neon](https://neon.tech) PostgreSQL database: put its connection string in
`DATABASE_URL`. Without `DATABASE_URL` the server keeps everything in a SQLite file in `server/data/`.

| Setting | Meaning |
| --- | --- |
| `PORT` | Port to listen on (Render sets this). |
| `DATABASE_URL` | PostgreSQL connection string. |
| `DATA_DIR` | Folder for the SQLite file when there's no database. |
| `ADMIN_IDS` | Player ids (comma-separated) who can remove leaderboard rows. Player ids show in the server log on join. |
| `BANNED_IDS` | Player ids who can't connect. |

Pushing to `main` redeploys the server, and every player gets the new game the next time it loads
(open windows show an "Update now" bar).

## Making a new installer

Set the server address in `app/config.json`, bump `version` in `app/package.json`, then:

```powershell
cd app
npm run dist       # builds app/dist/Bullseye-Bank-Setup-<version>.exe
```

Upload the `.exe` (and `latest.yml`) to a new GitHub release. Installed programs pick it up automatically.
