/**
 * The newsletter Worker template (src/templates/newsletter-worker), the
 * static-site port of the starter's newsletter service. Listmonk and R2
 * are in-memory fakes; nothing reaches the network.
 *
 * Pinned here:
 *
 *   1. Signup with a magnet: the form writes nothing to Listmonk and mails
 *      the confirm link in tx `external` mode; the link carries the magnet
 *      key, the click creates the subscriber on the list with no attribs
 *      and mails a download link, and that link streams the R2 object.
 *      The fake refuses list changes on a record none of the project's
 *      lists hold (Listmonk's `hasSubPerm`), so a record on no list could
 *      never be confirmed. Disabled and blocklisted addresses get no mail
 *      and are refused by the confirm click.
 *   2. Unknown magnets are refused; a confirmed member gets the download
 *      straight from the form; a second confirm click sends nothing.
 *   3. A failed delivery still confirms and logs `delivery_failed`.
 *   4. Download tokens expire and are not interchangeable with confirm
 *      tokens.
 *   5. The form mails one inbox at the limiter's rate, and at most three
 *      times a day with the KV budget; it refuses to run without its
 *      limiters; every valid address gets the same redirect.
 *
 * Run: `pnpm test` (via the script in cli/package.json).
 */
import assert from "node:assert/strict";

const worker = await import("./src/templates/newsletter-worker/src/newsletter.ts");
const {
  _setMagnetsForTests,
  DOWNLOAD_TOKEN_TTL_MS,
  handleRequest,
  mintConfirmToken,
  mintDownloadToken,
  parseMagnets,
  verifyConfirmToken,
} = worker;
type Env = import("./src/templates/newsletter-worker/src/newsletter.ts").Env;

const results: Record<string, boolean> = {};
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    results[name] = true;
  } catch (err) {
    results[name] = false;
    console.log(`\n  x ${name}\n    ${(err as Error).stack}\n`);
  }
}

const LISTMONK = "https://listmonk.test";
const SITE = "https://site.test";
const SECRET = "test-secret";
const LIST_ID = 21;
const FILE = new TextEncoder().encode("PK\u0003\u0004 wallpapers");

type Membership = { id: number; subscription_status: "unconfirmed" | "confirmed" | "unsubscribed" };
type FakeSubscriber = {
  id: number;
  email: string;
  name: string;
  status: "enabled" | "disabled" | "blocklisted";
  lists: Membership[];
  attribs?: Record<string, unknown>;
  created_at?: string;
};
type Write = { call: string; url: URL; body: any };

/** The lists the project's API user holds. */
const PROJECT_LISTS = [LIST_ID];

/** In-memory Listmonk behind globalThis.fetch. */
function fakeListmonk(seed: FakeSubscriber[] = [], opts: { failTx?: boolean } = {}) {
  const subscribers = [...seed];
  const writes: Write[] = [];
  const json = (data: unknown): Response => new Response(JSON.stringify({ data }), { status: 200 });
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== LISTMONK) throw new Error(`Unexpected network access: ${url}`);
    const call = `${init.method ?? "GET"} ${url.pathname}`;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if ((init.method ?? "GET") !== "GET") writes.push({ call, url, body });
    const byId = /^GET \/api\/subscribers\/(\d+)$/.exec(call);
    if (byId) {
      const sub = subscribers.find((s) => s.id === Number(byId[1]));
      return sub ? json(sub) : new Response("not found", { status: 404 });
    }
    switch (call) {
      case "GET /api/subscribers": {
        const re = new RegExp(url.searchParams.get("search") ?? "", "i");
        const results = subscribers.filter((s) => re.test(s.name) || re.test(s.email));
        return json({ results, total: results.length });
      }
      case "POST /api/subscribers": {
        const sub: FakeSubscriber = {
          id: 100 + subscribers.length,
          email: body.email,
          name: body.name,
          status: "enabled",
          lists: (body.lists as number[]).map((id) => ({ id, subscription_status: "confirmed" })),
          attribs: body.attribs,
          created_at: new Date().toISOString(),
        };
        subscribers.push(sub);
        return json(sub);
      }
      case "PUT /api/subscribers/lists": {
        // Listmonk's `hasSubPerm`: the API user may change only subscribers
        // already on one of its own lists.
        const targets = subscribers.filter((s) => body.ids.includes(s.id));
        const denied = targets.find((s) => !s.lists.some((l) => PROJECT_LISTS.includes(l.id)));
        if (denied) {
          return new Response(JSON.stringify({ message: `Permission denied: subscriber: ${denied.id}` }), {
            status: 403,
          });
        }
        for (const sub of targets) {
          sub.lists = sub.lists.filter((l) => !body.target_list_ids.includes(l.id));
          for (const id of body.target_list_ids) sub.lists.push({ id, subscription_status: body.status });
        }
        return json(true);
      }
      case "DELETE /api/subscribers": {
        const ids = url.searchParams.getAll("id").map(Number);
        for (let i = subscribers.length - 1; i >= 0; i--) {
          if (ids.includes(subscribers[i].id)) subscribers.splice(i, 1);
        }
        return json(true);
      }
      case "POST /api/tx":
        if (opts.failTx) return new Response("smtp down", { status: 500 });
        // Default mode looks the recipient up; only `external` sends to an
        // address with no record.
        if (body.subscriber_mode !== "external" && !subscribers.some((s) => s.email === body.subscriber_email)) {
          return new Response(JSON.stringify({ message: "subscriber not found" }), { status: 400 });
        }
        return json(true);
      default:
        return new Response("not found", { status: 404 });
    }
  }) as typeof fetch;
  return {
    subscribers,
    writes,
    calls: () => writes.map((w) => w.call),
    txs: () => writes.filter((w) => w.call === "POST /api/tx").map((w) => w.body),
    membership: (email: string) =>
      subscribers.find((s) => s.email === email)?.lists.find((l) => l.id === LIST_ID)?.subscription_status,
  };
}

const allow = { limit: async () => ({ success: true }) };
const env: Env = {
  SUBSCRIBE_LIMITER: allow,
  MAIL_LIMITER: allow,
  LISTMONK_URL: LISTMONK,
  LISTMONK_API_USER: "project",
  LISTMONK_API_TOKEN: "token",
  LISTMONK_TX_TEMPLATE_ID: "22",
  LISTMONK_FROM: "Project <noreply@mail.site.test>",
  LISTMONK_LIST_ID: String(LIST_ID),
  NEWSLETTER_TOKEN_SECRET: SECRET,
  SITE_URL: SITE,
  API_URL: SITE,
  SITE_NAME: "Project",
  MAGNETS: {
    async get(key: string) {
      if (key !== "magnets/wallpapers.zip") return null;
      return {
        body: new Response(FILE).body as ReadableStream,
        size: FILE.byteLength,
        httpMetadata: { contentType: "application/zip" },
      };
    },
  },
};

_setMagnetsForTests({
  wallpapers: { title: "Wallpaper pack", object: "magnets/wallpapers.zip", filename: "Wallpapers.zip" },
  "reading-list": { title: "Reading list", url: "https://files.site.test/list.pdf" },
});

function post(fields: Record<string, string>): Promise<Response> {
  return handleRequest(
    new Request(`${SITE}/api/newsletter/subscribe`, { method: "POST", body: new URLSearchParams(fields) }),
    env,
  );
}
const get = (url: string) => handleRequest(new Request(url), env);
const location = (res: Response) => res.headers.get("location") ?? "";
function linkIn(tx: any): string {
  const href = /href="([^"]+)"/.exec(tx?.data?.body ?? "")?.[1]?.replace(/&amp;/g, "&");
  assert.ok(href, "email has no link");
  return href;
}
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const [error, info] = [console.error, console.info];
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  console.info = () => {};
  try {
    return { result: await fn(), errors };
  } finally {
    console.error = error;
    console.info = info;
  }
}

await test("direct downloads need no email, membership or token", async () => {
  const lm = fakeListmonk();
  {
    const response = await get(`${SITE}/api/newsletter/download?key=reading-list`);
    assert.equal(response.status, 302);
    assert.match(response.headers.get("location") ?? "", /^https:/);
    const object = await get(`${SITE}/api/newsletter/download?key=wallpapers`);
    assert.equal(object.status, 200);
    assert.deepEqual(new Uint8Array(await object.arrayBuffer()), FILE);
    assert.equal((await get(`${SITE}/api/newsletter/download?key=unknown`)).status, 404);
    assert.equal(lm.txs().length, 0);
  }
});

await test("token → delivery: confirm mails a link that streams the R2 object", async () => {
  const lm = fakeListmonk();
  await quietly(async () => {
    const res = await post({ email: "Fan@Example.com", magnet: "wallpapers", source: "home-hero" });
    assert.equal(location(res), `${SITE}/sub/check-email`);

    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.equal(lm.txs()[0].subscriber_mode, "external");

    const confirmUrl = linkIn(lm.txs()[0]);
    const token = new URL(confirmUrl).searchParams.get("token") ?? "";
    assert.deepEqual(await verifyConfirmToken(SECRET, token), {
      ok: true,
      email: "fan@example.com",
      magnet: "wallpapers",
    });

    const confirmed = await get(confirmUrl);
    assert.equal(location(confirmed), `${SITE}/sub/confirmed?delivery=sent`);
    assert.equal(lm.membership("fan@example.com"), "confirmed");
    const created = lm.writes.find((w) => w.call === "POST /api/subscribers")?.body;
    assert.deepEqual(created.lists, [LIST_ID]);
    assert.equal(created.preconfirm_subscriptions, true);
    assert.equal("attribs" in created, false);
    assert.equal(lm.calls().includes("PUT /api/subscribers/lists"), false);

    const delivery = lm.txs()[1];
    assert.equal(delivery.subscriber_mode, undefined);
    assert.equal(delivery.from_email, env.LISTMONK_FROM);
    assert.match(delivery.data.subject, /Wallpaper pack/);
    const download = await get(linkIn(delivery));
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "application/zip");
    assert.match(download.headers.get("content-disposition") ?? "", /attachment; filename="Wallpapers\.zip"/);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), FILE);
  });
});

await test("a url magnet redirects; an unknown one is refused before Listmonk", async () => {
  const lm = fakeListmonk();
  await quietly(async () => {
    const res = await get(
      `${SITE}/api/newsletter/download?token=${encodeURIComponent(await mintDownloadToken(SECRET, "reading-list"))}`,
    );
    assert.equal(res.status, 302);
    assert.equal(location(res), "https://files.site.test/list.pdf");

    const refused = await post({ email: "fan@example.com", magnet: "https://evil.test/x.exe" });
    assert.equal(location(refused), `${SITE}/sub/error?reason=unknown_magnet`);
    assert.deepEqual(lm.calls(), []);
  });
});

await test("a confirmed member gets the download from the form; a second click sends nothing", async () => {
  const member: FakeSubscriber = {
    id: 42,
    email: "done@example.com",
    name: "done@example.com",
    status: "enabled",
    lists: [{ id: LIST_ID, subscription_status: "confirmed" }],
  };
  const lm = fakeListmonk([member]);
  await quietly(async () => {
    const res = await post({ email: "done@example.com", magnet: "reading-list" });
    assert.equal(location(res), `${SITE}/sub/check-email`);
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.match(linkIn(lm.txs()[0]), /\/api\/newsletter\/download\?token=/);

    const again = await get(
      `${SITE}/api/newsletter/confirm?token=${encodeURIComponent(await mintConfirmToken(SECRET, "done@example.com", { magnet: "wallpapers" }))}`,
    );
    assert.equal(location(again), `${SITE}/sub/confirmed`);
    assert.equal(lm.txs().length, 1);
  });
});

await test("a failed delivery still confirms and logs delivery_failed", async () => {
  const lm = fakeListmonk([], { failTx: true });
  const token = await mintConfirmToken(SECRET, "r@example.com", { magnet: "wallpapers" });
  const { result: res, errors } = await quietly(() =>
    get(`${SITE}/api/newsletter/confirm?token=${encodeURIComponent(token)}`),
  );
  assert.equal(location(res), `${SITE}/sub/confirmed?delivery=failed`);
  assert.equal(lm.membership("r@example.com"), "confirmed");
  const line = errors.map((e) => JSON.parse(e)).find((e) => e.event === "delivery_failed");
  assert.equal(line?.scope, "newsletter.delivery");
  assert.equal(line?.magnet, "wallpapers");
});

await test("a known record is mailed in default mode; an unsubscribed member can confirm again", async () => {
  const lm = fakeListmonk([
    {
      id: 42,
      email: "old@example.com",
      name: "old@example.com",
      status: "enabled",
      lists: [{ id: LIST_ID, subscription_status: "unsubscribed" }],
    },
  ]);
  await quietly(async () => {
    const res = await post({ email: "old@example.com" });
    assert.equal(location(res), `${SITE}/sub/check-email`);
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.equal(lm.txs()[0].subscriber_mode, undefined);
    assert.equal(lm.membership("old@example.com"), "unsubscribed");

    assert.equal(location(await get(linkIn(lm.txs()[0]))), `${SITE}/sub/confirmed`);
    assert.equal(lm.membership("old@example.com"), "confirmed");
  });
});

await test("disabled and blocklisted addresses get no mail and cannot be confirmed", async () => {
  const lm = fakeListmonk([
    { id: 5, email: "off@example.com", name: "off@example.com", status: "disabled", lists: [] },
    {
      id: 6,
      email: "block@example.com",
      name: "block@example.com",
      status: "blocklisted",
      lists: [{ id: LIST_ID, subscription_status: "unsubscribed" }],
    },
  ]);
  await quietly(async () => {
    for (const email of ["off@example.com", "block@example.com"]) {
      assert.equal(location(await post({ email })), `${SITE}/sub/check-email`);
    }
    assert.deepEqual(lm.calls(), []);
    const token = await mintConfirmToken(SECRET, "block@example.com");
    const res = await get(`${SITE}/api/newsletter/confirm?token=${encodeURIComponent(token)}`);
    assert.equal(location(res), `${SITE}/sub/error?reason=list_add_failed`);
    assert.deepEqual(lm.calls(), []);
  });
});

await test("a record on none of the project's lists fails visibly (Listmonk 403)", async () => {
  // Left on no list by the signup flow before November 2026.
  const lm = fakeListmonk([{ id: 7, email: "stray@example.com", name: "stray@example.com", status: "enabled", lists: [] }]);
  const token = await mintConfirmToken(SECRET, "stray@example.com");
  const { result: res, errors } = await quietly(() =>
    get(`${SITE}/api/newsletter/confirm?token=${encodeURIComponent(token)}`),
  );
  assert.equal(location(res), `${SITE}/sub/error?reason=list_add_failed`);
  assert.equal(lm.membership("stray@example.com"), undefined);
  assert.match(errors.join("\n"), /Permission denied: subscriber: 7/);
});

await test("someone on another project's list confirms through the broker when one is set", async () => {
  const lm = fakeListmonk([
    {
      id: 9,
      email: "both@example.com",
      name: "both@example.com",
      status: "enabled",
      lists: [{ id: 3, subscription_status: "confirmed" }],
    },
  ]);
  const BROKER = "https://broker.test";
  const listmonkFetch = globalThis.fetch;
  const brokerCalls: { auth: string; body: any }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== BROKER) return listmonkFetch(input, init);
    const body = JSON.parse(String(init.body));
    brokerCalls.push({ auth: String((init.headers as Record<string, string>).Authorization), body });
    lm.subscribers.find((s) => s.email === body.email)?.lists.push({ id: body.list_id, subscription_status: "confirmed" });
    return new Response(JSON.stringify({ ok: true, alreadyConfirmed: false }), { status: 200 });
  }) as typeof fetch;
  const token = await mintConfirmToken(SECRET, "both@example.com");
  const confirmUrl = `${SITE}/api/newsletter/confirm?token=${encodeURIComponent(token)}`;

  // Without a broker the confirm fails, as Listmonk refuses it.
  const { result: refused } = await quietly(() => get(confirmUrl));
  assert.equal(location(refused), `${SITE}/sub/error?reason=list_add_failed`);
  assert.deepEqual(brokerCalls, []);

  const withBroker: Env = { ...env, LISTMONK_CONFIRM_BROKER_URL: `${BROKER}/` };
  const { result: res } = await quietly(() => handleRequest(new Request(confirmUrl), withBroker));
  assert.equal(location(res), `${SITE}/sub/confirmed`);
  assert.deepEqual(brokerCalls, [{ auth: "token project:token", body: { email: "both@example.com", list_id: LIST_ID } }]);
  assert.equal(lm.membership("both@example.com"), "confirmed");
});

await test("download tokens expire and do not swap with confirm tokens", async () => {
  fakeListmonk();
  await quietly(async () => {
    const reason = (res: Response) => new URL(location(res)).searchParams.get("reason");
    const dl = (t: string) => get(`${SITE}/api/newsletter/download?token=${encodeURIComponent(t)}`);
    const old = await mintDownloadToken(SECRET, "wallpapers", Date.now() - DOWNLOAD_TOKEN_TTL_MS - 1000);
    assert.equal(reason(await dl(old)), "download_expired");
    assert.equal(reason(await dl(await mintConfirmToken(SECRET, "a@example.com", { magnet: "wallpapers" }))), "download_invalid");
    assert.deepEqual(await verifyConfirmToken(SECRET, await mintDownloadToken(SECRET, "wallpapers")), {
      ok: false,
      reason: "malformed",
    });
    assert.equal(reason(await dl(await mintDownloadToken(SECRET, "gone"))), "download_unavailable");
  });
});

await test("magnets.json entries are checked one by one", () => {
  const { magnets, problems } = parseMagnets({
    ok: { title: "Fine", object: "magnets/a.zip" },
    both: { title: "x", object: "a.zip", url: "https://x.test/a" },
    plain: { title: "x", url: "http://x.test/a" },
    escape: { title: "x", object: "../a" },
  });
  assert.deepEqual([...magnets.keys()], ["ok"]);
  assert.equal(problems.length, 3);
});

const CONFIRMED = {
  id: 42,
  email: "done@example.com",
  name: "done@example.com",
  status: "enabled",
  lists: [{ id: LIST_ID, subscription_status: "confirmed" }],
};

await test("the form mails an inbox only while the per-address limiter allows", async () => {
  const lm = fakeListmonk([CONFIRMED]);
  const keys: string[] = [];
  const limited: Env = {
    ...env,
    SUBSCRIBE_LIMITER: {
      async limit({ key }) {
        keys.push(`ip ${key}`);
        return { success: true };
      },
    },
    MAIL_LIMITER: {
      async limit({ key }) {
        keys.push(`mail ${key}`);
        return { success: false };
      },
    },
  };
  await quietly(async () => {
    for (const fields of [
      { email: "done@example.com", magnet: "reading-list" },
      // A confirmation mail is limited the same way as a download mail.
      { email: "new@example.com" },
    ]) {
      const res = await handleRequest(
        new Request(`${SITE}/api/newsletter/subscribe`, { method: "POST", body: new URLSearchParams(fields) }),
        limited,
      );
      assert.equal(location(res), `${SITE}/sub/check-email`);
    }
  });
  assert.deepEqual(keys, ["ip unknown", "mail done@example.com", "ip unknown", "mail new@example.com"]);
  assert.deepEqual(lm.txs(), []);
});

await test("with the KV budget one address gets three mails a day, under a key that is not the address", async () => {
  const lm = fakeListmonk();
  const store = new Map<string, { value: string; expiration: number }>();
  const budgeted: Env = {
    ...env,
    MAIL_BUDGET: {
      get: async (key) => store.get(key)?.value ?? null,
      put: async (key, value, { expiration }) => void store.set(key, { value, expiration }),
    },
  };
  const send = (email: string) =>
    handleRequest(
      new Request(`${SITE}/api/newsletter/subscribe`, { method: "POST", body: new URLSearchParams({ email }) }),
      budgeted,
    );
  await quietly(async () => {
    for (let i = 0; i < 5; i++) assert.equal(location(await send("victim@example.com")), `${SITE}/sub/check-email`);
    assert.equal(lm.txs().length, 3);
    await send("other@example.com");
    assert.equal(lm.txs().length, 4);
  });
  assert.equal(store.size, 2);
  for (const [key, entry] of store) {
    assert.equal(/victim|other|example/.test(key), false);
    assert.ok(entry.expiration > Date.now() / 1000 + 60);
    assert.ok(entry.expiration <= Date.now() / 1000 + 24 * 60 * 60 + 1);
  }
});

await test("without both limiters the form refuses and sends nothing", async () => {
  const lm = fakeListmonk();
  for (const missing of ["SUBSCRIBE_LIMITER", "MAIL_LIMITER"] as const) {
    const { result: res, errors } = await quietly(() =>
      handleRequest(
        new Request(`${SITE}/api/newsletter/subscribe`, {
          method: "POST",
          body: new URLSearchParams({ email: "new@example.com" }),
        }),
        { ...env, [missing]: undefined },
      ),
    );
    assert.equal(location(res), `${SITE}/sub/error?reason=config`);
    assert.ok(errors.some((line) => line.includes("no_rate_limiter") && line.includes(missing)));
  }
  assert.deepEqual(lm.calls(), []);
});

await test("the answer comes before the mail, and is the same for every kind of address", async () => {
  const lm = fakeListmonk([CONFIRMED, { ...CONFIRMED, id: 43, email: "off@example.com", status: "blocklisted", lists: [] }]);
  await quietly(async () => {
    const answers = new Set<string>();
    for (const email of ["new@example.com", "done@example.com", "off@example.com"]) {
      const deferred: Promise<unknown>[] = [];
      const res = await handleRequest(
        new Request(`${SITE}/api/newsletter/subscribe`, { method: "POST", body: new URLSearchParams({ email }) }),
        env,
        { waitUntil: (promise) => void deferred.push(promise) },
      );
      answers.add(`${res.status} ${location(res)}`);
      // The send was handed to the runtime, not awaited by the response.
      assert.equal(deferred.length, 1, email);
      await Promise.all(deferred);
    }
    assert.deepEqual([...answers], [`303 ${SITE}/sub/check-email`]);
  });
  assert.equal(lm.txs().length, 1);
});

const failed = Object.entries(results).filter(([, ok]) => !ok);
console.log(
  `\nnewsletter-worker: ${Object.keys(results).length - failed.length}/${Object.keys(results).length} passed`,
);
if (failed.length) process.exit(1);
