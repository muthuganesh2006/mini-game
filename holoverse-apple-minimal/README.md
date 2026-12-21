# HOLOVERSE — Apple Minimal

A responsive browser arcade containing 10 mini-games controlled with MediaPipe hand tracking.

## Requirements
- Windows 10/11
- Node.js 20 LTS or newer
- Chrome or Edge
- Webcam
- Internet connection for the first MediaPipe hand-model download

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
6. Select a game, press **Enable camera**, allow camera access, then press **Start game**.

## Backend API
- `POST /api/profiles` creates or gets a player profile.
- `GET /api/profiles/:username` returns a player and its game sessions.
- `POST /api/sessions` saves a completed game result.
- `GET /api/leaderboard/:gameId` returns ranked scores.
- `POST /api/github-sync` exports leaderboard data to GitHub.

The website uses the profile API for display names and player colors, saves finished runs through the sessions API, and displays the top five scores for the selected game. The backend stores profiles and scores in `data/game-data.json`.

GitHub sync requires `GITHUB_TOKEN`, `GITHUB_REPOSITORY=muthuganesh2006/mini-game`, and optionally `GITHUB_BRANCH` and `GITHUB_DATA_FILE`.

## Notes
- Camera access works on `localhost` or HTTPS.
- Hand tracking tries GPU acceleration first and falls back to CPU when GPU support is unavailable.
- MediaPipe WASM runtime files are bundled locally with the app.
- Touch input is supported for gameplay; swipe/drag on the play area when camera access is unavailable.
- On a phone, use a secure HTTPS deployment for camera access; localhost on the computer is not localhost on the phone.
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
