import { SELF, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeAll, afterEach } from "vitest";

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

/** Queue one mocked Strava /oauth/token response. */
function mockStravaToken(status, body) {
	fetchMock
		.get("https://www.strava.com")
		.intercept({ method: "POST", path: "/oauth/token" })
		.reply(status, JSON.stringify(body));
}

function postToken(code = "abc123") {
	return SELF.fetch("https://strava.example.com/api/strava/oauth/token", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code }),
	});
}

describe("ultraplan-strava-auth worker", () => {
	it("reports liveness on /health", async () => {
		const res = await SELF.fetch("https://strava.example.com/health");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true });
	});

	it("302s the OAuth callback into the app scheme, forwarding code & state", async () => {
		const res = await SELF.fetch(
			"https://strava.example.com/auth/strava/callback?code=abc123&state=xyz",
			{ redirect: "manual" },
		);
		expect(res.status).toBe(302);
		const location = res.headers.get("Location");
		expect(location).toBe("ultraplan://strava-callback?code=abc123&state=xyz");
	});

	it("marks a callback with neither code nor error as invalid", async () => {
		const res = await SELF.fetch(
			"https://strava.example.com/auth/strava/callback",
			{ redirect: "manual" },
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toBe(
			"ultraplan://strava-callback?error=invalid_callback",
		);
	});

	it("rejects token exchange with no code (400)", async () => {
		const res = await SELF.fetch(
			"https://strava.example.com/api/strava/oauth/token",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			},
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "Missing code" });
	});

	it("rejects refresh with no refresh_token (400)", async () => {
		const res = await SELF.fetch(
			"https://strava.example.com/api/strava/oauth/refresh",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			},
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "Missing refresh_token" });
	});

	it("404s an unknown route", async () => {
		const res = await SELF.fetch("https://strava.example.com/nope");
		expect(res.status).toBe(404);
	});

	it("maps Strava's athlete-cap 403 to the stable connection_limit code", async () => {
		mockStravaToken(403, {
			message: "Authorization Error",
			errors: [{ resource: "Application", field: "athletes", code: "limit exceeded" }],
		});
		const res = await postToken();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "connection_limit" });
	});

	it('maps the "too many athletes" variant of the cap error too', async () => {
		mockStravaToken(403, {
			message: "Authorization Error",
			errors: [{ resource: "Application", field: "", code: "too many athletes" }],
		});
		const res = await postToken();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "connection_limit" });
	});

	it("does NOT map an ordinary auth failure to connection_limit", async () => {
		mockStravaToken(400, {
			message: "Bad Request",
			errors: [{ resource: "AuthorizationCode", field: "code", code: "invalid" }],
		});
		const res = await postToken("bogus");
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "Bad Request" });
	});

	it("forwards a successful token exchange unchanged", async () => {
		const tokens = {
			access_token: "at",
			refresh_token: "rt",
			expires_at: 1753700000,
			athlete: { id: 1 },
		};
		mockStravaToken(200, tokens);
		const res = await postToken();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(tokens);
	});
});
