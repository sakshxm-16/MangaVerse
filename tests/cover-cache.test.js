import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCoverCache } from "../lib/cover-cache.js";

function tempDirectory() {
    return mkdtempSync(path.join(os.tmpdir(), "mangaverse-covers-"));
}

test("cover cache keeps files under the size limit and removes the oldest", () => {
    const directory = tempDirectory();
    try {
        const cache = createCoverCache({ directory, maxBytes: 25 });
        const nameA = "11111111-1111-4111-8111-111111111111-a.png";
        const nameB = "22222222-2222-4222-8222-222222222222-b.png";
        const nameC = "33333333-3333-4333-8333-333333333333-c.png";
        assert.equal(cache.set(nameA, Buffer.alloc(10, 1)), true);
        assert.equal(cache.get(nameA).length, 10);
        assert.equal(cache.set(nameB, Buffer.alloc(10, 2)), true);
        assert.equal(cache.stats().bytes, 20);
        assert.equal(cache.set(nameC, Buffer.alloc(10, 3)), true);
        assert.equal(cache.stats().bytes, 20);
        assert.equal(cache.get(nameA), null);
        assert.equal(cache.get(nameB).length, 10);
        assert.equal(cache.get(nameC).length, 10);
        assert.deepEqual(readdirSync(directory).sort(), [nameB, nameC].sort());

        assert.equal(cache.set("44444444-4444-4444-8444-444444444444-big.png", Buffer.alloc(30)), false);
        assert.equal(cache.get("44444444-4444-4444-8444-444444444444-big.png"), null);
        assert.equal(cache.set("../escape.png", Buffer.alloc(5)), false);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("cover cache enforces the size limit after a restart", () => {
    const directory = tempDirectory();
    try {
        const first = createCoverCache({ directory, maxBytes: 100 });
        first.set("11111111-1111-4111-8111-111111111111-a.png", Buffer.alloc(10, 1));
        first.set("22222222-2222-4222-8222-222222222222-b.png", Buffer.alloc(10, 2));
        first.set("33333333-3333-4333-8333-333333333333-c.png", Buffer.alloc(10, 3));
        assert.equal(readdirSync(directory).length, 3);

        const restarted = createCoverCache({ directory, maxBytes: 20 });
        assert.equal(restarted.stats().bytes, 20);
        assert.equal(readdirSync(directory).length, 2);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("cover cache can be disabled", () => {
    const directory = tempDirectory();
    try {
        const cache = createCoverCache({ directory, maxBytes: 0 });
        assert.equal(cache.enabled, false);
        assert.equal(cache.set("11111111-1111-4111-8111-111111111111-a.png", Buffer.alloc(10)), false);
        assert.equal(cache.get("11111111-1111-4111-8111-111111111111-a.png"), null);
        assert.equal(readdirSync(directory).length, 0);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
