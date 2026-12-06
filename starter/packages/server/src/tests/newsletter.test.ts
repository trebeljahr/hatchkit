/**
 * Newsletter double opt-in against a stubbed Listmonk.
 *
 * The subscribe form must write nothing to Listmonk. A new address has no
 * record until the confirm click creates it on the list: the project's API
 * user may change only subscribers already on one of its lists
 * (`hasSubPerm`), so a record on no list could never be confirmed. The
 * fake answers that the same way, 403. On a single-opt-in
 * list Listmonk sends campaigns to every member not `unsubscribed`,
 * `unconfirmed` included, so an early membership mails an address that
 * never confirmed. On a double-opt-in list, an `unconfirmed` membership
 * written without `preconfirm_subscriptions` makes Listmonk send its own
 * opt-in email next to ours. Only the confirm route may add the list,
 * and only as `confirmed`.
 *
 * These drive the real Express routes over HTTP. Every request to the
 * Listmonk host is answered by an in-memory fake, and the tests assert on
 * the writes it received.
 *
 * Also covered: the sender on the confirmation email, which env var names
 * the list for each NODE_ENV, which host the confirm link and its
 * redirects point at, and lead-magnet delivery (token → email → download,
 * with nothing about the signup stored on the subscriber).
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, test } from "node:test";
import express from "express";

import { describeListTarget, findSubscriber, resolveListId, sendCampaign } from "../services/newsletter/listmonk.js";
import { _setMagnetsForTests, parseMagnets } from "../services/newsletter/magnets.js";
import { _sendsSettled, registerNewsletterRoutes } from "../services/newsletter/routes.js";
import {
  _resetIpLimitOnly,
  _resetRateLimit,
  checkMailBudget,
  DOWNLOAD_TOKEN_TTL_MS,
  MAIL_BUDGET_PER_WINDOW,
  MAIL_BUDGET_WINDOW_MS,
  mintConfirmToken,
  mintDownloadToken,
  verifyConfirmToken,
} from "../services/newsletter/subscribe.js";

const LISTMONK = "https://listmonk.test";
const LIST_ID = 4;
const FROM = "Starter <noreply@mail.example.com>";

process.env.LISTMONK_URL = LISTMONK;
process.env.LISTMONK_API_USER = "api-user";
process.env.LISTMONK_API_TOKEN = "api-token";
// NODE_ENV decides which one `resolveListId` reads. Point both at the
// same list so the assertions hold either way.
process.env.LISTMONK_LIVE_LIST_ID = String(LIST_ID);
process.env.LISTMONK_TEST_LIST_ID = String(LIST_ID);
process.env.LISTMONK_TX_TEMPLATE_ID = "5";
process.env.LISTMONK_FROM = FROM;
process.env.NEWSLETTER_TOKEN_SECRET = "test-secret";

type Membership = { id: number; subscription_status: "unconfirmed" | "confirmed" | "unsubscribed" };
type FakeSubscriber = {
  id: number;
  uuid: string;
  email: string;
  name: string;
  status: "enabled" | "disabled" | "blocklisted";
  lists: Membership[];
  attribs?: Record<string, unknown>;
  created_at?: string;
};
type Write = { call: string; body: any };

const realFetch = globalThis.fetch;

/** The lists the project's API user holds: the list `resolveListId` reads
 *  and the test list one production test names. */
const PROJECT_LISTS = [LIST_ID, 99];

/** In-memory Listmonk: just the endpoints the newsletter code uses.
 *  `failTx` makes `/api/tx` answer 500 for the sends it matches;
 *  `onGetById` runs before `GET /api/subscribers/:id` answers. */
function fakeListmonk(
  seed: FakeSubscriber[] = [],
  opts: { failTx?: (body: any) => boolean; onGetById?: (sub: FakeSubscriber) => void } = {},
) {
  const subscribers = [...seed];
  const writes: Write[] = [];
  const searches: URLSearchParams[] = [];

  const json = (data: unknown): Response =>
    new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });

  const handle = (url: URL, init: RequestInit = {}): Response => {
    const call = `${init.method ?? "GET"} ${url.pathname}`;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if ((init.method ?? "GET") !== "GET") writes.push({ call, body });

    const byId = /^GET \/api\/subscribers\/(\d+)$/.exec(call);
    if (byId) {
      const sub = subscribers.find((s) => s.id === Number(byId[1]));
      if (!sub) return new Response("not found", { status: 404 });
      opts.onGetById?.(sub);
      return json(sub);
    }

    switch (call) {
      case "GET /api/subscribers": {
        searches.push(url.searchParams);
        // Listmonk v6: `name ~* $search OR email ~* $search`. A JS
        // RegExp with the `i` flag behaves the same for these patterns.
        const re = new RegExp(url.searchParams.get("search") ?? "", "i");
        const results = subscribers.filter((s) => re.test(s.name) || re.test(s.email));
        return json({ results, total: results.length });
      }
      case "POST /api/subscribers": {
        const sub: FakeSubscriber = {
          id: 100 + subscribers.length,
          uuid: `uuid-${subscribers.length}`,
          email: body.email,
          name: body.name,
          status: "enabled",
          lists: (body.lists as number[]).map((id) => ({
            id,
            subscription_status: body.preconfirm_subscriptions ? "confirmed" : "unconfirmed",
          })),
          attribs: body.attribs ?? {},
          created_at: new Date().toISOString(),
        };
        subscribers.push(sub);
        return json(sub);
      }
      case "DELETE /api/subscribers": {
        const ids = url.searchParams.getAll("id").map(Number);
        for (let i = subscribers.length - 1; i >= 0; i--) {
          if (ids.includes(subscribers[i]!.id)) subscribers.splice(i, 1);
        }
        return json(true);
      }
      case "PUT /api/subscribers/lists": {
        // Listmonk's `hasSubPerm`: without a blanket list permission, the
        // API user may change only subscribers on one of its own lists.
        const targets = subscribers.filter((s) => body.ids.includes(s.id));
        const denied = targets.find((s) => !s.lists.some((l) => PROJECT_LISTS.includes(l.id)));
        if (denied) {
          return new Response(JSON.stringify({ message: `Permission denied: subscriber: ${denied.id}` }), {
            status: 403,
          });
        }
        for (const sub of targets) {
          for (const listId of body.target_list_ids as number[]) {
            sub.lists = sub.lists.filter((l) => l.id !== listId);
            sub.lists.push({ id: listId, subscription_status: body.status });
          }
        }
        return json(true);
      }
      case "POST /api/tx":
        if (opts.failTx?.(body)) return new Response("smtp messenger down", { status: 500 });
        // Default mode looks the recipient up; only `external` sends to
        // an address with no record.
        if (body.subscriber_mode !== "external" && !subscribers.some((s) => s.email === body.subscriber_email)) {
          return new Response(JSON.stringify({ message: "subscriber not found" }), { status: 400 });
        }
        return json(true);
      default:
        return new Response("not found", { status: 404 });
    }
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== LISTMONK) return realFetch(input, init);
    return handle(url, init);
  }) as typeof fetch;

  return {
    subscribers,
    searches,
    /** Every Listmonk request except the subscriber lookups. */
    writes,
    calls: () => writes.map((w) => w.call),
    /** The `/api/tx` sends, in order. */
    txs: () => writes.filter((w) => w.call === "POST /api/tx").map((w) => w.body),
    membership: (email: string) =>
      subscribers.find((s) => s.email === email)?.lists.find((l) => l.id === LIST_ID)?.subscription_status,
  };
}

let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";

beforeEach(async () => {
  _resetRateLimit();
  const app = express();
  app.use(express.json());
  registerNewsletterRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.NEWSLETTER_SITE_URL = base;
  process.env.BETTER_AUTH_URL = base;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// The route answers before it sends mail, so wait for the send too: the
// tests below read what reached Listmonk.
async function subscribe(email: string): Promise<Response> {
  const res = await realFetch(`${base}/api/newsletter/subscribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  await _sendsSettled();
  return res;
}

function confirm(email: string): Promise<Response> {
  const token = encodeURIComponent(mintConfirmToken(email));
  return realFetch(`${base}/api/newsletter/confirm?token=${token}`, { redirect: "manual" });
}

function existing(email: string, lists: Membership[]): FakeSubscriber {
  return { id: 42, uuid: "uuid-42", email, name: email, status: "enabled", lists };
}

describe("POST /api/newsletter/subscribe", () => {
  test("writes nothing for a new address and sends the confirmation in external mode", async () => {
    const lm = fakeListmonk();

    const res = await subscribe("new@example.com");

    assert.equal(res.status, 200);
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.equal(lm.txs()[0].subscriber_mode, "external");
    assert.equal(lm.subscribers.length, 0);
  });

  test("leaves a known address off the list, even one that unsubscribed", async () => {
    const lm = fakeListmonk([
      existing("old@example.com", [{ id: LIST_ID, subscription_status: "unsubscribed" }]),
    ]);

    const res = await subscribe("old@example.com");

    assert.equal(res.status, 200);
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    // A known record: default mode.
    assert.equal(lm.txs()[0].subscriber_mode, undefined);
    assert.equal(lm.membership("old@example.com"), "unsubscribed");
  });

  test("sends nothing to a disabled or blocklisted address, and answers like a send", async () => {
    const lm = fakeListmonk([
      { ...existing("off@example.com", []), status: "disabled" },
      { ...existing("block@example.com", []), id: 43, status: "blocklisted" },
    ]);

    for (const email of ["off@example.com", "block@example.com"]) {
      const res = await subscribe(email);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    }
    assert.deepEqual(lm.calls(), []);
  });

  test("sends nothing to an address that is already confirmed", async () => {
    const lm = fakeListmonk([
      existing("done@example.com", [{ id: LIST_ID, subscription_status: "confirmed" }]),
    ]);

    const res = await subscribe("done@example.com");

    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(lm.calls(), []);
  });

  test("the answer is the same whether or not the address is on the list", async () => {
    fakeListmonk([
      existing("done@example.com", [{ id: LIST_ID, subscription_status: "confirmed" }]),
      existing("waiting@example.com", [{ id: LIST_ID, subscription_status: "unconfirmed" }]),
      { ...existing("off@example.com", []), status: "disabled" },
    ]);

    const answers: string[] = [];
    for (const email of ["new@example.com", "waiting@example.com", "done@example.com", "off@example.com"]) {
      const res = await subscribe(email);
      answers.push(`${res.status} ${await res.text()}`);
    }

    assert.deepEqual([...new Set(answers)], ['200 {"ok":true}']);
  });

  test("the form sends one address at most three mails a day, and still answers ok", async () => {
    const lm = fakeListmonk();

    // Each post comes from its own client, so only the address limit applies.
    for (let i = 0; i < MAIL_BUDGET_PER_WINDOW + 2; i++) {
      _resetIpLimitOnly();
      const res = await subscribe("victim@example.com");
      assert.deepEqual(await res.json(), { ok: true });
    }
    assert.equal(lm.txs().length, MAIL_BUDGET_PER_WINDOW);

    // Another address is not affected.
    _resetIpLimitOnly();
    await subscribe("other@example.com");
    assert.equal(lm.txs().length, MAIL_BUDGET_PER_WINDOW + 1);
  });

  test("the mail budget counts per address and comes back after 24 hours", () => {
    const start = 1_000_000;
    for (let i = 0; i < MAIL_BUDGET_PER_WINDOW; i++) {
      assert.equal(checkMailBudget("a@example.com", start + i), true);
    }
    assert.equal(checkMailBudget("a@example.com", start + 10), false);
    assert.equal(checkMailBudget("b@example.com", start + 10), true);
    assert.equal(checkMailBudget("a@example.com", start + MAIL_BUDGET_WINDOW_MS - 1), false);
    assert.equal(checkMailBudget("a@example.com", start + MAIL_BUDGET_WINDOW_MS), true);
  });

  test("sends the confirmation from LISTMONK_FROM", async () => {
    const lm = fakeListmonk();

    await subscribe("new@example.com");

    const tx = lm.writes.find((w) => w.call === "POST /api/tx");
    // Without `from_email` Listmonk falls back to its global
    // `app.from_email`, another project's sender on a shared instance.
    assert.equal(tx?.body.from_email, FROM);
    assert.equal(tx?.body.subscriber_email, "new@example.com");
    // A new address has no record yet: external mode.
    assert.equal(tx?.body.subscriber_mode, "external");
  });

  test("falls back to LISTMONK_FROM_EMAIL when LISTMONK_FROM is unset", async () => {
    const lm = fakeListmonk();

    await withEnv({ LISTMONK_FROM: undefined, LISTMONK_FROM_EMAIL: "noreply@mail.example.org" }, async () => {
      await subscribe("new@example.com");
    });

    const tx = lm.writes.find((w) => w.call === "POST /api/tx");
    assert.equal(tx?.body.from_email, "noreply@mail.example.org");
  });
});

describe("GET /api/newsletter/confirm", () => {
  test("adds an existing subscriber to the list as confirmed", async () => {
    const lm = fakeListmonk([
      existing("reader@example.com", [{ id: LIST_ID, subscription_status: "unsubscribed" }]),
    ]);

    const res = await confirm("reader@example.com");

    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `${base}/sub/confirmed`);
    assert.deepEqual(lm.calls(), ["PUT /api/subscribers/lists"]);
    assert.deepEqual(lm.writes[0]!.body, {
      ids: [42],
      action: "add",
      target_list_ids: [LIST_ID],
      status: "confirmed",
    });
    assert.equal(lm.membership("reader@example.com"), "confirmed");
  });

  test("creates a new address on the list, preconfirmed", async () => {
    const lm = fakeListmonk();

    const res = await confirm("gone@example.com");

    assert.equal(res.status, 303);
    assert.deepEqual(lm.calls(), ["POST /api/subscribers"]);
    assert.deepEqual(lm.writes[0]!.body.lists, [LIST_ID]);
    assert.equal(lm.writes[0]!.body.preconfirm_subscriptions, true);
    assert.equal(lm.membership("gone@example.com"), "confirmed");
  });

  test("refuses a disabled or blocklisted subscriber", async () => {
    const lm = fakeListmonk([
      { ...existing("block@example.com", [{ id: LIST_ID, subscription_status: "unsubscribed" }]), status: "blocklisted" },
    ]);

    const { result: res } = await captureErrors(() => confirm("block@example.com"));

    assert.equal(res.headers.get("location"), `${base}/sub/error?reason=list_add_failed`);
    assert.deepEqual(lm.calls(), []);
    assert.equal(lm.membership("block@example.com"), "unsubscribed");
  });

  test("a record on none of the project's lists fails visibly (Listmonk 403)", async () => {
    // Left on no list by the signup flow before November 2026.
    const lm = fakeListmonk([existing("stray@example.com", [])]);

    const { result: res, errors } = await captureErrors(() => confirm("stray@example.com"));

    assert.equal(res.headers.get("location"), `${base}/sub/error?reason=list_add_failed`);
    assert.equal(lm.membership("stray@example.com"), undefined);
    assert.match(errors.join("\n"), /Permission denied: subscriber: 42/);
  });

  test("someone on another project's list confirms through the broker when one is set", async () => {
    const lm = fakeListmonk([existing("both@example.com", [{ id: 3, subscription_status: "confirmed" }])]);
    const BROKER = "https://broker.test";
    const listmonkFetch = globalThis.fetch;
    const brokerCalls: { auth: string; body: any }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== BROKER) return listmonkFetch(input, init);
      const body = JSON.parse(String(init.body));
      brokerCalls.push({ auth: String((init.headers as Record<string, string>).Authorization), body });
      lm.subscribers
        .find((x) => x.email === body.email)
        ?.lists.push({ id: body.list_id, subscription_status: "confirmed" });
      return new Response(JSON.stringify({ ok: true, alreadyConfirmed: false }), { status: 200 });
    }) as typeof fetch;

    // Without a broker the confirm fails, as Listmonk refuses it.
    const { result: refused } = await captureErrors(() => confirm("both@example.com"));
    assert.equal(refused.headers.get("location"), `${base}/sub/error?reason=list_add_failed`);
    assert.deepEqual(brokerCalls, []);

    const res = await withEnv({ LISTMONK_CONFIRM_BROKER_URL: `${BROKER}/` }, () => confirm("both@example.com"));
    assert.equal(res.headers.get("location"), `${base}/sub/confirmed`);
    assert.deepEqual(brokerCalls, [
      { auth: "token api-user:api-token", body: { email: "both@example.com", list_id: LIST_ID } },
    ]);
    assert.equal(lm.membership("both@example.com"), "confirmed");
  });

  test("a broker refusal still fails the confirm", async () => {
    fakeListmonk([existing("both@example.com", [{ id: 3, subscription_status: "confirmed" }])]);
    const listmonkFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://broker.test") return listmonkFetch(input, init);
      return new Response(JSON.stringify({ error: "list_not_permitted" }), { status: 403 });
    }) as typeof fetch;

    const { result: res, errors } = await captureErrors(() =>
      withEnv({ LISTMONK_CONFIRM_BROKER_URL: "https://broker.test" }, () => confirm("both@example.com")),
    );
    assert.equal(res.headers.get("location"), `${base}/sub/error?reason=list_add_failed`);
    assert.match(errors.join("\n"), /confirm broker: 403/);
  });
});

describe("confirm link and redirects with the client and the API on different hosts", () => {
  const SITE = "https://example.test";
  const API = "https://api.example.test";

  test("the emailed link points at the API origin", async () => {
    const lm = fakeListmonk();

    await withEnv({ NEWSLETTER_SITE_URL: SITE, BETTER_AUTH_URL: `${API}/` }, () =>
      subscribe("new@example.com"),
    );

    // The client host serves no /api routes. A link built on it gets a
    // Next.js 404 (or a trailing-slash 308 first) instead of the API.
    const html: string = lm.writes.find((w) => w.call === "POST /api/tx")?.body?.data?.body ?? "";
    const href = /href="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
    assert.ok(href, "confirmation email has no link");
    assert.equal(new URL(href).origin, API);
    assert.equal(new URL(href).pathname, "/api/newsletter/confirm");
  });

  test("the confirm route redirects to the client origin", async () => {
    fakeListmonk();

    const res = await withEnv({ NEWSLETTER_SITE_URL: SITE, BETTER_AUTH_URL: API }, () =>
      confirm("reader@example.com"),
    );

    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `${SITE}/sub/confirmed`);
  });

  test("subscribe refuses to send a link when BETTER_AUTH_URL is unset", async () => {
    const lm = fakeListmonk();

    const res = await withEnv({ NEWSLETTER_SITE_URL: SITE, BETTER_AUTH_URL: undefined }, () =>
      subscribe("new@example.com"),
    );

    assert.equal(res.status, 500);
    assert.equal(lm.calls().includes("POST /api/tx"), false);
  });
});

test("subscribe then confirm: the record and its membership appear only on the click", async () => {
  const lm = fakeListmonk();

  await subscribe("a+b@example.com");
  assert.equal(lm.subscribers.length, 0);

  assert.equal((await confirm("a+b@example.com")).headers.get("location"), `${base}/sub/confirmed`);
  assert.equal(lm.membership("a+b@example.com"), "confirmed");
  // A second click finds the plus-address the first one created instead
  // of trying to create it again (a 409 on real Listmonk): one row.
  assert.equal((await confirm("a+b@example.com")).headers.get("location"), `${base}/sub/confirmed`);
  assert.equal(lm.subscribers.length, 1);
  assert.deepEqual(lm.calls(), ["POST /api/tx", "POST /api/subscribers", "PUT /api/subscribers/lists"]);
  // No write ever asks Listmonk for an `unconfirmed` membership or skips
  // `preconfirm_subscriptions`, the two ways to trigger its own opt-in email.
  for (const { body } of lm.writes) {
    assert.notEqual(body?.status, "unconfirmed");
    assert.notEqual(body?.preconfirm_subscriptions, false);
  }
});

describe("findSubscriber", () => {
  test("anchors and quotes the search so a plus-address matches only itself", async () => {
    const lm = fakeListmonk([
      existing("readerrtest@example.com", []),
      { ...existing("reader+test@example.com", []), id: 43 },
    ]);

    const found = await findSubscriber("Reader+Test@Example.com");

    assert.equal(found?.id, 43);
    assert.equal(lm.searches[0]!.get("search"), "^reader\\+test@example\\.com$");
    // `query` needs Listmonk's `subscribers:sql_query` permission.
    assert.equal(lm.searches[0]!.get("query"), null);
  });

  test("keeps only the exact email when the name column also matches", async () => {
    fakeListmonk([{ ...existing("other@example.com", []), name: "reader@example.com" }]);

    assert.equal(await findSubscriber("reader@example.com"), null);
  });
});

/** Run `fn` with these env vars set (or deleted, for `undefined`), then
 *  put every one of them back. Resolves to what `fn` returned. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}

describe("the list NODE_ENV selects", () => {
  // config/env.ts, docker-compose.yml, .env.example and Hatchkit's
  // provisioner all name the live list LISTMONK_LIVE_LIST_ID, and the
  // container receives nothing else.
  test("production subscribes and confirms on LISTMONK_LIVE_LIST_ID alone", async () => {
    await withEnv(
      { NODE_ENV: "production", LISTMONK_LIVE_LIST_ID: String(LIST_ID), LISTMONK_LIST_ID: undefined, LISTMONK_TEST_LIST_ID: "99" },
      async () => {
        const lm = fakeListmonk();

        assert.equal((await subscribe("live@example.com")).status, 200);
        assert.equal((await confirm("live@example.com")).status, 303);

        assert.equal(lm.membership("live@example.com"), "confirmed");
        assert.equal(describeListTarget(), `LISTMONK_LIVE_LIST_ID=${LIST_ID} (production)`);
      },
    );
  });

  test("production prefers LISTMONK_LIVE_LIST_ID over LISTMONK_LIST_ID", async () => {
    await withEnv({ NODE_ENV: "production", LISTMONK_LIVE_LIST_ID: "7", LISTMONK_LIST_ID: "8" }, () => {
      assert.equal(resolveListId(), 7);
    });
  });

  // An env file written by an older Hatchkit holds the live id under
  // LISTMONK_LIST_ID.
  test("production reads LISTMONK_LIST_ID only when LISTMONK_LIVE_LIST_ID is unset", async () => {
    await withEnv({ NODE_ENV: "production", LISTMONK_LIVE_LIST_ID: undefined, LISTMONK_LIST_ID: "8" }, () => {
      assert.equal(resolveListId(), 8);
      assert.equal(describeListTarget(), "LISTMONK_LIST_ID=8 (production)");
    });
  });

  test("production with no live id names the documented variable", async () => {
    await withEnv({ NODE_ENV: "production", LISTMONK_LIVE_LIST_ID: undefined, LISTMONK_LIST_ID: undefined }, () => {
      assert.throws(() => resolveListId(), /Missing required env var: LISTMONK_LIVE_LIST_ID/);
    });
  });

  test("outside production only LISTMONK_TEST_LIST_ID is read", async () => {
    await withEnv(
      { NODE_ENV: "development", LISTMONK_LIVE_LIST_ID: "7", LISTMONK_LIST_ID: "8", LISTMONK_TEST_LIST_ID: undefined },
      () => {
        assert.throws(() => resolveListId(), /Missing required env var: LISTMONK_TEST_LIST_ID/);
      },
    );
  });
});


test("dedicated messenger is selected for confirmation and campaigns", async () => {
  const previous = process.env.LISTMONK_MESSENGER;
  const previousTemplate = process.env.LISTMONK_CAMPAIGN_TEMPLATE_ID;
  process.env.LISTMONK_MESSENGER = "project-ses";
  process.env.LISTMONK_CAMPAIGN_TEMPLATE_ID = "7";
  try {
    const lm = fakeListmonk();
    assert.equal((await subscribe("messenger@example.com")).status, 200);
    assert.equal(lm.writes.find(w => w.call === "POST /api/tx")?.body.messenger, "project-ses");
    let campaign: Record<string, unknown> | undefined;
    globalThis.fetch = async (_url, init) => {
      campaign = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: { id: 11 } }), { status: 200 });
    };
    await sendCampaign({ name: "draft", subject: "test", html: "<p>test</p>", text: "test", draft: true });
    assert.equal(campaign?.messenger, "project-ses");
  } finally {
    if (previous === undefined) delete process.env.LISTMONK_MESSENGER;
    else process.env.LISTMONK_MESSENGER = previous;
    if (previousTemplate === undefined) delete process.env.LISTMONK_CAMPAIGN_TEMPLATE_ID;
    else process.env.LISTMONK_CAMPAIGN_TEMPLATE_ID = previousTemplate;
  }
});

// ─────────────────────────────────────────────────────────────────────
// Lead magnets
// ─────────────────────────────────────────────────────────────────────

const MAGNETS = {
  wallpapers: { title: "Wallpaper pack", object: "magnets/wallpapers.zip", filename: "Wallpapers.zip" },
  "reading-list": { title: "Reading list", url: "https://files.example.test/reading-list.pdf" },
};

async function post(body: object): Promise<Response> {
  const res = await realFetch(`${base}/api/newsletter/subscribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await _sendsSettled();
  return res;
}

/** The first link in an email Listmonk was asked to send. */
function linkIn(tx: any): string {
  const href = /href="([^"]+)"/.exec(tx?.data?.body ?? "")?.[1]?.replace(/&amp;/g, "&");
  assert.ok(href, "email has no link");
  return href;
}

/** Collect console.error lines while `fn` runs. */
async function captureErrors<T>(fn: () => Promise<T>): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), errors };
  } finally {
    console.error = original;
  }
}

describe("lead magnets", () => {
  test("public file download does not require signup or a token", async () => {
    _setMagnetsForTests(MAGNETS);
    const lm = fakeListmonk();
    const response = await realFetch(`${base}/api/newsletter/download?key=reading-list`, { redirect: "manual" });
    assert.equal(response.status, 302);
    assert.match(response.headers.get("location") ?? "", /^https:/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await realFetch(`${base}/api/newsletter/download?key=missing`, { redirect: "manual" })).status, 404);
    assert.equal(lm.txs().length, 0);
  });

  beforeEach(() => _setMagnetsForTests(MAGNETS));
  afterEach(() => _setMagnetsForTests(null));

  test("token → delivery: the confirm click emails a link that downloads the file", async () => {
    const lm = fakeListmonk();

    const res = await post({ email: "fan@example.com", magnet: "wallpapers", source: "home-hero" });
    assert.equal(res.status, 200);

    // The form writes nothing: the confirmation goes out in external mode.
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.equal(lm.txs()[0].subscriber_mode, "external");

    // The confirm link carries the magnet key, never a URL. A `source`
    // field in the post is ignored.
    const confirmUrl = new URL(linkIn(lm.txs()[0]));
    const token = verifyConfirmToken(confirmUrl.searchParams.get("token")!);
    assert.deepEqual(token, { ok: true, email: "fan@example.com", magnet: "wallpapers" });

    const confirmed = await realFetch(confirmUrl, { redirect: "manual" });
    assert.equal(confirmed.status, 303);
    assert.equal(confirmed.headers.get("location"), `${base}/sub/confirmed?delivery=sent`);
    assert.equal(lm.membership("fan@example.com"), "confirmed");
    // The click creates the subscriber on the list, with no record of the
    // signup: no attribs, so no page, site or magnet.
    const created = lm.writes.find((w) => w.call === "POST /api/subscribers")!.body;
    assert.deepEqual(created.lists, [LIST_ID]);
    for (const { body } of lm.writes) assert.equal(body && "attribs" in body, false);

    // Second email: the download, from the project's sender.
    const delivery = lm.txs()[1];
    assert.equal(lm.txs().length, 2);
    assert.equal(delivery.subscriber_email, "fan@example.com");
    assert.equal(delivery.subscriber_mode, undefined);
    assert.equal(delivery.from_email, FROM);
    assert.match(delivery.data.subject, /Wallpaper pack/);
    const downloadUrl = new URL(linkIn(delivery));
    assert.equal(downloadUrl.origin, base);
    assert.equal(downloadUrl.pathname, "/api/newsletter/download");

    const download = await realFetch(downloadUrl, { redirect: "manual" });
    assert.equal(download.status, 302);
    assert.equal(download.headers.get("cache-control"), "no-store");
    const target = new URL(download.headers.get("location")!);
    assert.match(target.pathname, /\/magnets\/wallpapers\.zip$/);
    assert.ok(target.searchParams.get("X-Amz-Signature"), "object download is not presigned");
    assert.match(target.searchParams.get("response-content-disposition") ?? "", /Wallpapers\.zip/);
  });

  test("a url magnet redirects to its url", async () => {
    fakeListmonk();
    const res = await realFetch(
      `${base}/api/newsletter/download?token=${encodeURIComponent(mintDownloadToken("reading-list"))}`,
      { redirect: "manual" },
    );
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), MAGNETS["reading-list"].url);
  });

  test("an unknown magnet is refused before anything reaches Listmonk", async () => {
    const lm = fakeListmonk();

    const { result: res } = await captureErrors(() =>
      post({ email: "fan@example.com", magnet: "https://evil.example/file.exe" }),
    );

    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, "unknown_magnet");
    assert.deepEqual(lm.calls(), []);
  });

  test("a confirmed subscriber who asks again gets the download straight away", async () => {
    const lm = fakeListmonk([existing("done@example.com", [{ id: LIST_ID, subscription_status: "confirmed" }])]);

    const res = await post({ email: "done@example.com", magnet: "reading-list" });

    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(lm.calls(), ["POST /api/tx"]);
    assert.equal(new URL(linkIn(lm.txs()[0])).pathname, "/api/newsletter/download");
  });

  test("downloads for a confirmed subscriber count against the same mail budget", async () => {
    const lm = fakeListmonk([existing("done@example.com", [{ id: LIST_ID, subscription_status: "confirmed" }])]);

    for (let i = 0; i < MAIL_BUDGET_PER_WINDOW + 1; i++) {
      _resetIpLimitOnly();
      const res = await post({ email: "done@example.com", magnet: "reading-list" });
      assert.deepEqual(await res.json(), { ok: true });
    }

    assert.equal(lm.txs().length, MAIL_BUDGET_PER_WINDOW);
  });

  test("a second click on the confirm link sends no second download", async () => {
    const lm = fakeListmonk([existing("done@example.com", [{ id: LIST_ID, subscription_status: "confirmed" }])]);
    const token = encodeURIComponent(mintConfirmToken("done@example.com", { magnet: "wallpapers" }));

    const res = await realFetch(`${base}/api/newsletter/confirm?token=${token}`, { redirect: "manual" });

    assert.equal(res.headers.get("location"), `${base}/sub/confirmed`);
    assert.deepEqual(lm.txs(), []);
  });

  test("a failed delivery still confirms, and is logged as an error", async () => {
    const lm = fakeListmonk([], { failTx: () => true });
    const token = encodeURIComponent(mintConfirmToken("reader@example.com", { magnet: "wallpapers" }));

    const { result: res, errors } = await captureErrors(() =>
      realFetch(`${base}/api/newsletter/confirm?token=${token}`, { redirect: "manual" }),
    );

    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `${base}/sub/confirmed?delivery=failed`);
    assert.equal(lm.membership("reader@example.com"), "confirmed");
    const line = errors.map((e) => JSON.parse(e)).find((e) => e.event === "delivery_failed");
    assert.equal(line?.scope, "newsletter.delivery");
    assert.equal(line?.level, "error");
    assert.equal(line?.magnet, "wallpapers");
  });

  test("download links expire, cannot be forged from a confirm link, and stop when the magnet goes", async () => {
    fakeListmonk();
    const download = (token: string) =>
      realFetch(`${base}/api/newsletter/download?token=${encodeURIComponent(token)}`, { redirect: "manual" });
    const reason = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("reason");

    const old = mintDownloadToken("wallpapers", Date.now() - DOWNLOAD_TOKEN_TTL_MS - 1000);
    assert.equal(reason(await download(old)), "download_expired");
    assert.equal(reason(await download(mintConfirmToken("fan@example.com", { magnet: "wallpapers" }))), "download_invalid");
    // ...and a download token does not confirm anybody.
    assert.deepEqual(verifyConfirmToken(mintDownloadToken("wallpapers")), { ok: false, reason: "malformed" });

    _setMagnetsForTests({});
    const { result: gone } = await captureErrors(() => download(mintDownloadToken("wallpapers")));
    assert.equal(reason(gone), "download_unavailable");
  });

  test("magnets.json entries are checked one by one", () => {
    const { magnets, problems } = parseMagnets({
      ok: { title: "Fine", url: "https://example.test/a.pdf" },
      Bad_Key: { title: "x", url: "https://example.test/a.pdf" },
      both: { title: "x", url: "https://example.test/a.pdf", object: "a.zip" },
      plain: { title: "x", url: "http://example.test/a.pdf" },
      escape: { title: "x", object: "magnets/../secrets.env" },
      untitled: { object: "a.zip" },
    });
    assert.deepEqual([...magnets.keys()], ["ok"]);
    assert.equal(problems.length, 5);
  });
});
