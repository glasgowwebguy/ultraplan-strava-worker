/**
 * UltraPlan Strava Auth Worker
 *
 * A thin, isolated proxy that holds the Strava OAuth client secret so the iOS
 * app never sees it. It exchanges/refreshes tokens and bounces the OAuth
 * redirect back into the app's custom URL scheme.
 *
 * Endpoints:
 *   GET  /                          -> liveness
 *   GET  /health                    -> liveness
 *   GET  /auth/strava/callback      -> 302 to ultraplan://strava-callback?code=&state=
 *   POST /api/strava/oauth/token    -> body { code }          -> Strava token JSON
 *   POST /api/strava/oauth/refresh  -> body { refresh_token }  -> refreshed token JSON
 *   POST /api/strava/deauthorize    -> body { access_token }   -> Strava deauthorize
 *
 * Secrets/vars (never hard-coded here):
 *   STRAVA_CLIENT_ID     - plain var (not secret)
 *   STRAVA_CLIENT_SECRET - `wrangler secret put STRAVA_CLIENT_SECRET`
 *
 * Bindings:
 *   TOKEN_RATE_LIMITER   - per-IP ratelimit on the POST endpoints (fails open)
 *
 * Error codes the app pattern-matches (keep stable):
 *   "connection_limit"   - Strava's per-app athlete cap reached (403)
 *   "rate_limited"       - per-IP limiter tripped (429)
 *
 * Never log tokens or the client secret.
 */

const STRAVA_TOKEN_URL = "https://www.strava.com/oauth/token";
const STRAVA_DEAUTH_URL = "https://www.strava.com/oauth/deauthorize";
const APP_CALLBACK = "ultraplan://strava-callback";

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const { pathname } = url;
		const { method } = request;

		try {
			if (method === "GET" && (pathname === "/" || pathname === "/health")) {
				return json({ ok: true, service: "ultraplan-strava-auth" });
			}

			if (method === "GET" && pathname === "/auth/strava/callback") {
				return handleCallback(url);
			}

			if (method === "POST" && (await isRateLimited(request, env))) {
				return json({ error: "rate_limited" }, 429);
			}

			if (method === "POST" && pathname === "/api/strava/oauth/token") {
				return handleTokenExchange(request, env);
			}

			if (method === "POST" && pathname === "/api/strava/oauth/refresh") {
				return handleRefresh(request, env);
			}

			if (method === "POST" && pathname === "/api/strava/deauthorize") {
				return handleDeauthorize(request);
			}

			return json({ error: "Not found" }, 404);
		} catch {
			// Deliberately generic: never leak internals (or secrets) to callers.
			return json({ error: "Internal error" }, 500);
		}
	},
};

/**
 * OAuth redirect target. Strava sends the browser here with ?code & ?state
 * (or ?error). We 302 into the app's custom scheme so ASWebAuthenticationSession
 * captures it. No secret involved.
 */
function handleCallback(url) {
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	const error = url.searchParams.get("error");

	const params = new URLSearchParams();
	if (code) params.set("code", code);
	if (state) params.set("state", state);
	if (error) params.set("error", error);
	if (!code && !error) params.set("error", "invalid_callback");

	return new Response(null, {
		status: 302,
		headers: { Location: `${APP_CALLBACK}?${params.toString()}` },
	});
}

/** Exchange an authorization code for tokens (adds client_id + secret). */
async function handleTokenExchange(request, env) {
	const body = await safeJson(request);
	const code = body?.code;
	if (!code) return json({ error: "Missing code" }, 400);

	const creds = requireCreds(env);
	if (creds) return creds;

	const resp = await fetch(STRAVA_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: env.STRAVA_CLIENT_ID,
			client_secret: env.STRAVA_CLIENT_SECRET,
			code,
			grant_type: "authorization_code",
		}),
	});

	return passThrough(resp);
}

/** Refresh an access token from a refresh token (adds client_id + secret). */
async function handleRefresh(request, env) {
	const body = await safeJson(request);
	const refreshToken = body?.refresh_token;
	if (!refreshToken) return json({ error: "Missing refresh_token" }, 400);

	const creds = requireCreds(env);
	if (creds) return creds;

	const resp = await fetch(STRAVA_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: env.STRAVA_CLIENT_ID,
			client_secret: env.STRAVA_CLIENT_SECRET,
			refresh_token: refreshToken,
			grant_type: "refresh_token",
		}),
	});

	return passThrough(resp);
}

/**
 * Server-mediated disconnect. Only needs the athlete's access token, not the
 * client secret, so it's a plain proxy.
 */
async function handleDeauthorize(request) {
	const body = await safeJson(request);
	const accessToken = body?.access_token;
	if (!accessToken) return json({ error: "Missing access_token" }, 400);

	const resp = await fetch(STRAVA_DEAUTH_URL, {
		method: "POST",
		headers: { Authorization: `Bearer ${accessToken}` },
	});

	return passThrough(resp);
}

/**
 * Relay Strava's response. On success, forward the token JSON unchanged so the
 * app gets access_token/refresh_token/expires_at/athlete. On failure, normalise
 * to the app's { error } convention. Never logs the body.
 */
async function passThrough(resp) {
	const text = await resp.text();

	if (!resp.ok) {
		let msg = "Strava request failed";
		try {
			const data = JSON.parse(text);
			if (isAthleteLimitError(resp.status, data)) {
				return json({ error: "connection_limit" }, 403);
			}
			msg = data?.message || data?.error || msg;
		} catch {
			// non-JSON error body; keep the generic message
		}
		return json({ error: msg }, resp.status);
	}

	return new Response(text, {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

/**
 * Strava enforces its per-app athlete connection cap at the token exchange:
 * HTTP 403 "Authorization Error" whose `errors` array blames the Application
 * resource (code "limit exceeded" / "too many athletes" depending on era).
 * Collapse that to the stable machine code "connection_limit" so the app can
 * show its own copy — the generic `message` alone ("Authorization Error")
 * doesn't distinguish it from other auth failures.
 */
function isAthleteLimitError(status, data) {
	if (status !== 403 || !Array.isArray(data?.errors)) return false;
	return data.errors.some(
		(e) => e?.resource === "Application" && /athlete|limit/i.test(`${e?.code} ${e?.field}`),
	);
}

/**
 * Per-IP limiter on the POST endpoints. Every POST here triggers an upstream
 * call to Strava, and Strava's API quota is per-APP — one abusive client
 * hammering token exchange/refresh could exhaust it for every athlete. 20/min
 * is far above anything the app does (connect = 1 call, refresh = 1 per ~6 h).
 * Fails open when the binding is absent or errors so the limiter can never
 * take auth down.
 */
async function isRateLimited(request, env) {
	if (!env.TOKEN_RATE_LIMITER) return false;
	try {
		const key = request.headers.get("cf-connecting-ip") || "unknown";
		const { success } = await env.TOKEN_RATE_LIMITER.limit({ key });
		return !success;
	} catch {
		return false;
	}
}

/** 500 if the worker is misconfigured (missing id/secret). */
function requireCreds(env) {
	if (!env.STRAVA_CLIENT_ID || !env.STRAVA_CLIENT_SECRET) {
		return json({ error: "Server not configured" }, 500);
	}
	return null;
}

function json(obj, status = 200) {
	return new Response(JSON.stringify(obj), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function safeJson(request) {
	try {
		return await request.json();
	} catch {
		return null;
	}
}
