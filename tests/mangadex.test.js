import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { TestClient, startApp } from "./helpers.js";

const MANGA_IDS = {
    cache: "11111111-1111-4111-8111-111111111111",
    retry: "22222222-2222-4222-8222-222222222222",
    fail: "33333333-3333-4333-8333-333333333333",
    missing: "44444444-4444-4444-8444-444444444444"
};

function sendJson(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
}

function mangaResponse(id, title) {
    return JSON.stringify({
        result: "ok",
        data: [{
            id,
            attributes: {
                title: { en: title },
                description: { en: "Test description" },
                status: "ongoing",
                contentRating: "safe",
                tags: []
            },
            relationships: []
        }],
        total: 1
    });
}

let app;
let server;
const fake = {
    requests: [],
    handler: (req, res) => sendJson(res, 200, JSON.stringify({ result: "ok", data: [], total: 0 })),
    respond(handler) {
        this.handler = handler;
    }
};

before(async () => {
    server = http.createServer((req, res) => {
        fake.requests.push(req.url);
        fake.handler(req, res);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    app = await startApp({
        MANGADEX_API_BASE_URL: `http://127.0.0.1:${server.address().port}`
    });
});

after(async () => {
    await app?.stop();
    await new Promise((resolve) => server.close(resolve));
});

test("cached MangaDex responses avoid extra upstream requests", async () => {
    fake.requests.length = 0;
    fake.respond((req, res) => sendJson(res, 200, mangaResponse(MANGA_IDS.cache, "Cached Title")));
    const client = new TestClient(app.baseUrl);

    const first = await client.request(`/api/manga?ids=${MANGA_IDS.cache}`);
    assert.equal(first.status, 200);
    assert.equal(JSON.parse(first.text).manga[0].title, "Cached Title");

    const second = await client.request(`/api/manga?ids=${MANGA_IDS.cache}`);
    assert.equal(second.status, 200);
    assert.equal(JSON.parse(second.text).manga[0].title, "Cached Title");
    assert.equal(fake.requests.length, 1);
});

test("MangaDex requests retry once on server errors", async () => {
    fake.requests.length = 0;
    let calls = 0;
    fake.respond((req, res) => {
        calls += 1;
        if (calls === 1) sendJson(res, 500, "{}");
        else sendJson(res, 200, mangaResponse(MANGA_IDS.retry, "Retried Title"));
    });
    const client = new TestClient(app.baseUrl);

    const recovered = await client.request(`/api/manga?ids=${MANGA_IDS.retry}`);
    assert.equal(recovered.status, 200);
    assert.equal(JSON.parse(recovered.text).manga[0].title, "Retried Title");
    assert.equal(fake.requests.length, 2);

    fake.respond((req, res) => sendJson(res, 503, "{}"));
    const failed = await client.request(`/api/manga?ids=${MANGA_IDS.fail}`);
    assert.equal(failed.status, 502);
    assert.equal(fake.requests.length, 4);

    fake.respond((req, res) => sendJson(res, 404, "{}"));
    const missing = await client.request(`/api/manga?ids=${MANGA_IDS.missing}`);
    assert.equal(missing.status, 502);
    assert.equal(fake.requests.length, 5);
});

test("random endpoint bypasses the cache", async () => {
    fake.requests.length = 0;
    const ids = [MANGA_IDS.cache, MANGA_IDS.retry];
    let index = 0;
    fake.respond((req, res) => sendJson(res, 200, JSON.stringify({
        result: "ok",
        data: { id: ids[index++] }
    })));
    const client = new TestClient(app.baseUrl);

    const first = await client.request("/random");
    assert.equal(first.status, 302);
    assert.equal(first.location, `/title/${ids[0]}`);
    const second = await client.request("/random");
    assert.equal(second.status, 302);
    assert.equal(second.location, `/title/${ids[1]}`);
    assert.equal(fake.requests.length, 2);
});
