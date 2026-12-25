# HOLOVERSE — Apple Minimal

A responsive browser arcade containing 10 mini-games controlled with MediaPipe hand tracking.

## Requirements
- Node.js 20 LTS or newer
- A modern browser and camera
- HTTPS for deployed phone access (localhost is also considered secure)
- Internet access for the first MediaPipe hand-model download

## Run in VS Code
1. Extract the ZIP.
2. Open the extracted `holoverse-apple-minimal` folder in VS Code.
3. Open Terminal → New Terminal.
4. Run:

   ```powershell
   npm install
   npm run server
   ```

   In a second terminal, run `npm run dev`.
5. Open the Local URL printed by Vite (normally http://localhost:5173).
6. Select a game, choose **Enable camera**, allow browser access, show one hand, calibrate, then start. The app requests the user facing camera and has touch/mouse controls if camera access is unavailable.

## Backend API
- `POST /api/auth/register` registers a player (`username`, `password`, optional `displayName`, optional `accentColor`). Usernames are 3–32 lowercase letters, numbers, `_` or `-`; passwords must be 10–128 characters.
- `POST /api/auth/login`, `POST /api/auth/logout`, and `GET /api/auth/me` manage the signed-in player. The server uses a random, HttpOnly session cookie and salted scrypt password hashes. Production cookies are Secure and use `SameSite=None` for the separate HTTPS frontend and API origins.
- `GET /api/me/profile` and `PATCH /api/me/profile` read/update the signed-in player's profile.
- `POST /api/me/scores` submits a score for the signed-in player. `GET /api/me/history?page=1&limit=20` returns their game history, and `GET /api/me/stats` returns player statistics.
- `POST /api/profiles` and `POST /api/sessions` retain guest-play compatibility. If a request has an authenticated session, the username is bound to that account and cannot be spoofed.
- `GET /api/profiles/:username` returns a public profile and guest history; authenticated account history is only available to its owner.
- `GET /api/leaderboard/:gameId` returns ranked best scores per signed-in player. `GET /api/players/search?q=...` searches registered players and includes rank and best score; both require login.
- The admin dashboard is available at `/admin.html`. Configure `ADMIN_USERNAME` and `ADMIN_PASSWORD` on the server; admin sign-in creates a server-stored session with the `admin` role. Admin APIs require that role, not a client-supplied key. Dashboard routes include overview, game stats, searchable player management, account disable/enable, and recent sessions.
- `POST /api/github-sync` exports leaderboard data to GitHub.

The website uses the profile API for display names and player colors, saves finished runs through the sessions API, and displays the top five scores for the selected game.

### MongoDB Atlas storage
Configure `MONGODB_URI` in the server's environment or deployment secret manager; do not commit the Atlas URI or database password. `MONGODB_DB` is optional and defaults to `holoverse`. When `MONGODB_URI` is not set, local development uses `data/game-data.json`.

MongoDB mode uses these collections:
- `users` for profiles, password hashes, and active login sessions.
- `gameSessions` for player game history.
- `gameScores` for submitted scores and leaderboard queries.
- `playerStats` for totals and personal best scores.
- `schemaMeta` for migration state.

Startup creates unique player/session indexes, player history indexes, and global/per-game leaderboard indexes. Existing `appState` data is copied once into the new collections. Score, session, and player-stat updates run in one MongoDB transaction; use an Atlas cluster that supports transactions. `/api/health` pings MongoDB and returns an error status when the database is unavailable.

Run `npm run test:mongodb` to verify database outage handling. When `MONGODB_URI` is configured, the same test command also creates and drops an isolated temporary database while checking account, score, history, statistics, leaderboard, and index operations.

Run `npm run test:browser` for the Chrome based account, game navigation, admin dashboard, and mobile viewport smoke test. It uses an isolated JSON data file and local test credentials; set `HOLOVERSE_CHROME_PATH` if Chrome or Chromium is not in a standard install location. The Atlas test is skipped unless `MONGODB_URI` is explicitly set, and it uses a randomly named test database.

The current frontend requests a short lived, one use server run record and the backend checks its player, game, expiry, and elapsed duration when saving a score. `verifiedRun` reports whether a saved score included that record. Legacy score requests without a run record remain accepted for existing clients and are not server verified; browser scoring is still client calculated and cannot be treated as cheat proof.

GitHub sync requires `GITHUB_TOKEN`, `GITHUB_REPOSITORY=muthuganesh2006/mini-game`, and optionally `GITHUB_BRANCH` and `GITHUB_DATA_FILE`.

## Deploy to Render

The repository-root `render.yaml` defines two services: `holoverse-web` (Vite static frontend) and `holoverse-api` (Express API). From the Render Dashboard choose **New → Blueprint**, connect the GitHub repository and deploy the Blueprint from the `main` branch. Render will ask for the unsynced secret values; enter them in the Render form only. Do not add a local `.env` file or Atlas URI to Git.

The Blueprint uses these URLs; if Render changes either service slug, update the `VITE_API_BASE_URL` value on the static site and the `CORS_ORIGINS` value on the API to the actual HTTPS service URLs, then redeploy both:

- Frontend: `https://holoverse-web.onrender.com`
- API: `https://holoverse-api.onrender.com`

API service settings: root directory `holoverse-apple-minimal`, runtime Node, build command `npm ci`, start command `npm run server`, health check path `/api/health`. Static site settings: same root directory, build command `npm ci && npm run build`, publish directory `dist`. Both services deploy automatically when a commit reaches `main`.

Set these API environment variables in Render:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `MONGODB_URI` | Atlas connection string with database user credentials (secret) |
| `MONGODB_DB` | `holoverse` |
| `ADMIN_USERNAME` | A unique admin username (secret configuration) |
| `ADMIN_PASSWORD` | A long, unique admin password (secret) |
| `CORS_ORIGINS` | `https://holoverse-web.onrender.com` |

Set this static-site build variable:

| Variable | Value |
| --- | --- |
| `VITE_API_BASE_URL` | `https://holoverse-api.onrender.com` |

In Atlas, create a database user with a strong password and access limited to the app database. Add the API service's outbound IP ranges (Render Dashboard → API service → **Connect → Outbound**) to Atlas **Network Access**; if the service region changes, recheck those ranges. Then enter the Atlas URI in Render's `MONGODB_URI` secret field. Keep the URI out of `render.yaml`, GitHub Actions, issue comments, and browser variables.

Render provisions and renews HTTPS certificates and redirects HTTP to HTTPS for its hosted services. The frontend's secure origin enables `getUserMedia()` camera access on Android Chrome and iPhone Safari, subject to the user's camera permission. After deploy, visit the frontend over HTTPS, grant camera access, and verify the live preview and hand tracking. Check `https://holoverse-api.onrender.com/api/health`; a healthy response includes `ok: true` and `storage: "mongodb"`. The Render health check also pings Atlas, so database access must be configured before the API becomes healthy.

For exact manual settings and release checks, see the deployment notes in the project README and Render's [Static Sites](https://render.com/docs/static-sites), [Web Services](https://render.com/docs/web-services), [Blueprint specification](https://render.com/docs/blueprint-spec), [environment variables](https://render.com/docs/configure-environment-variables), and [health checks](https://render.com/docs/health-checks) documentation.

Authentication sessions and account records are stored with the existing app data in JSON-file or MongoDB mode. Keep `ADMIN_USERNAME`, `ADMIN_PASSWORD`, and database credentials on the backend. Set `NODE_ENV=production` behind HTTPS so login cookies are marked Secure.

## Notes
- Camera access works on `localhost` or HTTPS.
- Hand tracking tries GPU acceleration first and falls back to CPU when GPU support is unavailable. Inference is capped at 15 FPS on touch first devices to reduce battery and CPU use.
- MediaPipe WASM runtime files are bundled locally with the app.
- Touch input is supported for gameplay; swipe/drag on the play area when camera access is unavailable.
- On a phone, use a secure HTTPS deployment for camera access; localhost on the computer is not localhost on the phone. Android Chrome and iPhone Safari camera permissions are controlled by the browser and operating system.
- Hand tracking uses one hand and MediaPipe's 21 hand landmarks.
- Scores are saved locally in the browser.
- Game actions, scoring, and feedback animations are implemented independently for each mini-game.

## Mini-games
1. Fruit Slash
2. Hand Racer
3. Space Shooter
4. Basket Shot
5. Gesture Archer
6. Bubble Pop
7. Brick Breaker
8. Sky Flyer
9. Neon Blade
10. Hand Bowling
