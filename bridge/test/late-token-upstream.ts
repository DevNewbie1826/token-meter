/**
 * Preloaded into a real helper process: every token exchange succeeds, every
 * other request never answers. Announces the first unanswered request on
 * stderr so a test can stop the helper exactly there. With SLOW_EXCHANGE it
 * announces the exchange instead, and its answer takes a moment.
 */
const claims = Buffer.from(JSON.stringify({ sub: "user", exp: 4_000_000_000 })).toString("base64url");
const access = `e30.${claims}.new`;
const tokens = {
  access_token: access,
  refresh_token: "new-refresh",
  expires_in: 3600,
  accessToken: access,
  refreshToken: "new-refresh",
};
const xaiDiscovery = {
  issuer: "https://auth.x.ai",
  token_endpoint: "https://auth.x.ai/oauth2/token",
  device_authorization_endpoint: "https://auth.x.ai/oauth2/device/code",
};

let announced = false;

globalThis.fetch = Object.assign(
  async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = String(url instanceof Request ? url.url : url);
    if (target.endsWith("/openid-configuration")) return Response.json(xaiDiscovery);
    if (/\/token$|exchange_user_api_key$/.test(target)) {
      if (process.env["SLOW_EXCHANGE"] !== undefined) {
        process.stderr.write("exchanging\n");
        await Bun.sleep(700);
      }
      return Response.json(tokens);
    }
    // A reader may ask several addresses at once.
    if (!announced) process.stderr.write("unanswered\n");
    announced = true;
    const keepAlive = setInterval(() => undefined, 1_000);
    return await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        clearInterval(keepAlive);
        reject(init.signal?.reason);
      }, { once: true });
    });
  },
  { preconnect: () => undefined },
);
