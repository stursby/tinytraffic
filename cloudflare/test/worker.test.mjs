import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import { Miniflare } from "miniflare";

test("built Worker: collect, report and restrict dashboard data", async t => {
  const dir = ".cloudflare/output/v1/workers/default";
  const config = JSON.parse(readFileSync(`${dir}/worker.config.json`));
  const state = mkdtempSync(".cloudflare/test-");
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const id = config.env.DB.id;
  execFileSync("node_modules/.bin/cf", ["d1", "migrations", "apply", id, "--local", "--persist-to", state]);
  const mf = new Miniflare({
    workers: [{ config: {
      name: config.name, compatibilityDate: config.compatibilityDate, env: config.env,
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: readFileSync(`${dir}/bundle/index.js`, "utf8") } } },
      assets: { ...config.assets, directory: `${dir}/assets`, hasUserWorker: true },
    }}],
    resourcePersistencePath: `${state}/v3`,
    cf: { country: "US", city: "Chicago", latitude: "41.88", longitude: "-87.63" },
  });
  t.after(() => mf.dispose());
  const origin = "https://example.org";
  const password = crypto.randomUUID();
  let cookie = "";
  async function api(path, { data, method = data ? "POST" : "GET", status = 200, headers } = {}) {
    const res = await mf.dispatchFetch(`${origin}/api/${path}`, {
      method, headers: { cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(data),
    });
    const text = await res.text();
    assert.equal(res.status, status, `${path}: ${text}`);
    if (res.headers.has("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
    return text && JSON.parse(text);
  }
  assert.equal((await mf.dispatchFetch(`${origin}/`, { redirect: "manual" })).status, 302);
  assert.match(await (await mf.dispatchFetch(`${origin}/login`)).text(), /<html/i);
  const tracker = await mf.dispatchFetch(`${origin}/js/script.js`);
  assert.equal(tracker.headers.get("access-control-allow-origin"), "*");
  assert.equal(await tracker.text(), readFileSync("../web/static/script.js", "utf8"));
  await api("auth/setup", { data: { password }, status: 403 });
  const local = await mf.dispatchFetch("http://localhost/api/auth/setup", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(local.status, 200, await local.text());
  await api("auth/login", { data: { password } });
  const site = await api("sites", { data: { domain: "www.old.test", timezone: "America/Chicago" }, status: 201 });
  const path = `sites/${site.id}`;
  const update = await api(path, { method: "PATCH", data: { domain: "new.test" } });
  assert.deepEqual(update.aliases, ["old.test"]);
  await api("sites", { data: { domain: "old.test" }, status: 409 });
  const headers = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", "content-type": "text/plain" };
  await api("event", { data: { d: "old.test,new.test", n: "pageview", u: "https://old.test/start?utm_source=hn" }, headers, status: 202 });
  await api("event", { data: { name: "Signup", url: "https://new.test/end" }, headers, status: 202 });
  const { current } = await api(`${path}/aggregate`);
  assert.deepEqual([current.visitors, current.visits, current.pageviews, current.bounce_rate], [1, 1, 1, 0]);
  assert.equal((await api(`${path}/timeseries?period=7d`)).points.at(-1).pageviews, 1);
  assert.equal((await api(`${path}/breakdown/source?f=event:Signup`)).rows[0].value, "Hacker News");
  assert.equal((await api(`${path}/breakdown/entry_page`)).rows[0].value, "/start");
  assert.equal((await api(`${path}/live`)).sessions[0].events, 1);
  assert.equal((await api(`${path}/locations`)).points[0].city, "Chicago");
  assert.equal((await api("sites"))[0].visitors_24h, 1);
  const { token } = await api("keys", { data: { name: "read" }, status: 201 });
  const auth = { authorization: `Bearer ${token}` };
  await api(`v1/${path}`, { method: "DELETE", headers: auth, status: 403 });
  await api(`${path}/live`, { headers: { cookie: "" }, status: 401 });
  await api(`${path}/aggregate`, { headers: { cookie: "" }, status: 401 });
  await api(path, { method: "PATCH", data: { public: true } });
  await api("auth/logout", { method: "POST" });
  assert.deepEqual((await api(path)).aliases, []);
  await api(`${path}/live`, { status: 401 });
  assert.equal((await api(`v1/${path}/realtime`, { headers: auth })).visitors, 1);
  await api(`${path}/aggregate`);
});
