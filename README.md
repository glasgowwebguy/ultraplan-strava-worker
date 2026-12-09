# UltraPlan Strava Worker

A small Cloudflare Worker that holds the **Strava OAuth client secret** for the
UltraPlan [Android](https://github.com/glasgowwebguy/UltraPlanAndroid) and
[iOS](https://github.com/glasgowwebguy/UltraplanIOS) apps, so the secret never
ships inside an app. Athlete data calls go straight from the app to Strava;
only the calls that need the secret go through here.

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `GET /auth/strava/callback` | Strava's OAuth redirect. Forwards `code` and `state` to the app via `ultraplan://strava-callback` |
| `POST /api/strava/oauth/token` | `{ code }` → Strava token JSON (adds client ID and secret) |
| `POST /api/strava/oauth/refresh` | `{ refresh_token }` → refreshed token JSON |
| `POST /api/strava/deauthorize` | `{ access_token }` → revokes the app's access |
| `GET /health` | Liveness check |

Errors are `{ "error": "..." }`. The apps rely on the machine codes
`connection_limit` (Strava's athlete cap reached) and `rate_limited`. The POST
endpoints are rate-limited per IP (20 a minute) through the
`TOKEN_RATE_LIMITER` binding.

## Setup

1. Create a Strava API application at https://www.strava.com/settings/api.
   Set its **Authorization Callback Domain** to the host this Worker will be
   served on.
2. Configure and deploy:

   ```bash
   npm install
   npx wrangler login
   cp wrangler.example.jsonc wrangler.jsonc   # set STRAVA_CLIENT_ID (and routes, if using a custom domain)
   npx wrangler secret put STRAVA_CLIENT_SECRET
   npx wrangler deploy
   ```

3. Point the apps at it: `ULTRAPLAN_STRAVA_AUTH_URL` and
   `ULTRAPLAN_STRAVA_CLIENT_ID` (Android `local.properties`), or
   `ULTRAPLAN_STRAVA_AUTH_HOST` and `ULTRAPLAN_STRAVA_CLIENT_ID` (iOS
   `Config/Backend.local.xcconfig`).

`wrangler.jsonc` and `.dev.vars` are gitignored. Never put the client secret
in either config file or in source. For local development, copy
`.dev.vars.example` to `.dev.vars`.

## Development

```bash
npm run dev
npm test     # vitest in the Workers runtime, with Strava mocked
```

## Licence

Licensed under the [Apache License 2.0](LICENSE). The UltraPlan name and logo
are not covered by the licence.
