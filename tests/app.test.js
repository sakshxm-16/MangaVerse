import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
    TestClient,
    decodeMailBody,
    extractCsrf,
    startApp,
    startFakeSmtp
} from "./helpers.js";

let app;
let smtp;

async function register(client, { username, email, ip = "198.51.100.1" }) {
    const { csrf } = await client.getPage("/register");
    return client.request("/register", {
        method: "POST",
        headers: { "X-Forwarded-For": ip },
        form: {
            _csrf: csrf,
            username,
            email,
            password: "password123",
            passwordConfirmation: "password123"
        }
    });
}

function clearResetTokens(email) {
    const db = new DatabaseSync(path.join(app.directory, "test.sqlite"));
    try {
        db.prepare(`
            DELETE FROM password_reset_tokens
            WHERE user_id = (SELECT id FROM users WHERE email = ? COLLATE NOCASE)
        `).run(email);
    } finally {
        db.close();
    }
}

function verificationLink(messages, email) {
    const mail = [...messages].reverse().find((message) =>
        message.to.join(" ").includes(email));
    if (!mail) return "";
    const match = decodeMailBody(mail.body).match(/\/verify-email\/[A-Za-z0-9_-]{43}/);
    return match ? match[0] : "";
}

before(async () => {
    smtp = await startFakeSmtp();
    app = await startApp({
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
        SMTP_FROM: "MangaVerse <noreply@example.com>"
    });
});

after(async () => {
    await app?.stop();
    await smtp?.close();
});

test("health check and security headers", async () => {
    const client = new TestClient(app.baseUrl);
    const health = await client.request("/healthz");
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).status, "ok");

    const page = await client.request("/login");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(page.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    assert.equal(page.headers.get("x-powered-by"), null);
});

test("signup, CSRF, login, and login rate limits", async () => {
    const client = new TestClient(app.baseUrl);
    const { csrf } = await client.getPage("/register");
    assert.ok(csrf);

    const noCsrf = await client.request("/register", {
        method: "POST",
        form: { username: "alice", email: "alice@example.com", password: "password123", passwordConfirmation: "password123" }
    });
    assert.equal(noCsrf.status, 403);

    const signup = await register(client, { username: "alice", email: "alice@example.com" });
    assert.equal(signup.status, 302);

    const profile = await client.request("/profile");
    assert.equal(profile.status, 200);
    assert.match(profile.text, /alice/);
    assert.match(profile.text, /not verified yet/i);
    assert.ok(verificationLink(smtp.messages, "alice@example.com"), "verification email was sent");

    const logoutCsrf = extractCsrf(profile.text);
    const logout = await client.request("/logout", { method: "POST", form: { _csrf: logoutCsrf } });
    assert.equal(logout.status, 302);
    const afterLogout = await client.request("/profile");
    assert.equal(afterLogout.status, 302);
    assert.match(afterLogout.location, /^\/login/);

    const attacker = new TestClient(app.baseUrl);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const { csrf: loginCsrf } = await attacker.getPage("/login");
        const failed = await attacker.request("/login", {
            method: "POST",
            headers: { "X-Forwarded-For": "203.0.113.10" },
            form: { _csrf: loginCsrf, identifier: "alice@example.com", password: "wrong-password" }
        });
        assert.equal(failed.status, 401);
    }
    const { csrf: blockedCsrf } = await attacker.getPage("/login");
    const blocked = await attacker.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.11" },
        form: { _csrf: blockedCsrf, identifier: "alice@example.com", password: "password123" }
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);

    const bob = new TestClient(app.baseUrl);
    assert.equal((await register(bob, { username: "bob", email: "bob@example.com" })).status, 302);
    const bobProfile = await bob.request("/profile");
    const bobLogoutCsrf = extractCsrf(bobProfile.text);
    await bob.request("/logout", { method: "POST", form: { _csrf: bobLogoutCsrf } });
    const { csrf: bobLoginCsrf } = await bob.getPage("/login");
    const login = await bob.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.20" },
        form: { _csrf: bobLoginCsrf, identifier: "bob", password: "password123" }
    });
    assert.equal(login.status, 302);
    assert.equal((await bob.request("/profile")).status, 200);
});

test("spoofed X-Forwarded-For is ignored unless a proxy is trusted", async () => {
    const directApp = await startApp({
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
        SMTP_FROM: "MangaVerse <noreply@example.com>",
        TRUST_PROXY: ""
    });
    try {
        const attacker = new TestClient(directApp.baseUrl);
        for (let attempt = 0; attempt < 10; attempt += 1) {
            const { csrf } = await attacker.getPage("/login");
            const failed = await attacker.request("/login", {
                method: "POST",
                headers: { "X-Forwarded-For": `203.0.113.${100 + attempt}` },
                form: { _csrf: csrf, identifier: `ghost${attempt}`, password: "wrong-password" }
            });
            assert.equal(failed.status, 401);
        }
        const { csrf } = await attacker.getPage("/login");
        const blocked = await attacker.request("/login", {
            method: "POST",
            headers: { "X-Forwarded-For": "203.0.113.250" },
            form: { _csrf: csrf, identifier: "ghost-winner", password: "wrong-password" }
        });
        assert.equal(blocked.status, 429);
        assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    } finally {
        await directApp.stop();
    }
});

test("forgot password rate limit", async () => {
    const client = new TestClient(app.baseUrl);
    const headers = { "X-Forwarded-For": "203.0.113.30" };
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const { csrf } = await client.getPage("/forgot-password");
        const response = await client.request("/forgot-password", {
            method: "POST",
            headers,
            form: { _csrf: csrf, email: `nobody${attempt}@example.com` }
        });
        assert.equal(response.status, 200);
    }
    const { csrf } = await client.getPage("/forgot-password");
    const blocked = await client.request("/forgot-password", {
        method: "POST",
        headers,
        form: { _csrf: csrf, email: "nobody@example.com" }
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("contact form protection and delivery", async () => {
    const client = new TestClient(app.baseUrl);
    const headers = { "X-Forwarded-For": "203.0.113.40" };
    const page = await client.request("/contact", { headers });
    const csrf = extractCsrf(page.text);
    const contactToken = page.text.match(/name="contactToken" value="([^"]+)"/)?.[1];
    assert.ok(csrf && contactToken);

    const before = smtp.messages.length;

    const noCsrf = await client.request("/contact", {
        method: "POST",
        headers,
        form: { email: "user@example.com", subject: "Test", message: "Hello", contactToken }
    });
    assert.equal(noCsrf.status, 403);

    const honeypot = await client.request("/contact", {
        method: "POST",
        headers,
        form: {
            _csrf: csrf,
            email: "user@example.com",
            subject: "Spam",
            message: "Buy things",
            contactToken,
            website: "http://spam.example"
        }
    });
    assert.equal(honeypot.status, 200);
    assert.match(honeypot.text, /Your message was sent/);
    assert.equal(smtp.messages.length, before);

    const tooFast = await client.request("/contact", {
        method: "POST",
        headers,
        form: { _csrf: csrf, email: "user@example.com", subject: "Test", message: "Hello there", contactToken }
    });
    assert.equal(tooFast.status, 400);
    assert.match(tooFast.text, /Please wait a few seconds/);

    await new Promise((resolve) => setTimeout(resolve, 3200));

    const valid = await client.request("/contact", {
        method: "POST",
        headers,
        form: {
            _csrf: csrf,
            email: "user@example.com",
            subject: "Test subject",
            message: "Hello from the test.",
            contactToken
        }
    });
    assert.equal(valid.status, 200);
    assert.match(valid.text, /Your message was sent/);
    assert.doesNotMatch(valid.text, /Hello from the test\./);
    assert.equal(smtp.messages.length, before + 1);
    assert.match(smtp.messages.at(-1).body, /MangaVerse contact: Test subject/);

    for (let send = 0; send < 2; send += 1) {
        const another = await client.request("/contact", {
            method: "POST",
            headers,
            form: {
                _csrf: csrf,
                email: "user@example.com",
                subject: `Another subject ${send}`,
                message: "Another test message.",
                contactToken
            }
        });
        assert.equal(another.status, 200);
    }

    const limited = await client.request("/contact", {
        method: "POST",
        headers,
        form: {
            _csrf: csrf,
            email: "user@example.com",
            subject: "One too many",
            message: "Another test message.",
            contactToken
        }
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal(smtp.messages.length, before + 3);
});

test("email verification on signup and email change", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "carol", email: "carol@example.com" })).status, 302);

    const verifyPath = verificationLink(smtp.messages, "carol@example.com");
    assert.ok(verifyPath, "signup verification link was sent");
    const verified = await client.request(verifyPath);
    assert.equal(verified.status, 302);
    assert.equal(verified.location, "/profile?verified=1");
    const profileAfterVerify = await client.request("/profile?verified=1");
    assert.match(profileAfterVerify.text, /Your email address is verified/);
    assert.doesNotMatch(profileAfterVerify.text, /not verified yet/i);

    const csrf = extractCsrf(profileAfterVerify.text);
    const pending = await client.request("/profile", {
        method: "POST",
        form: {
            _csrf: csrf,
            username: "carol",
            email: "carol.new@example.com",
            currentPassword: "password123"
        }
    });
    assert.equal(pending.status, 302);
    assert.equal(pending.location, "/profile?emailPending=1");
    const pendingProfile = await client.request("/profile?emailPending=1");
    assert.match(pendingProfile.text, /Waiting for you to confirm/);
    assert.match(pendingProfile.text, /carol\.new@example\.com/);

    const changePath = verificationLink(smtp.messages, "carol.new@example.com");
    assert.ok(changePath, "email change confirmation link was sent");
    assert.equal((await client.request(changePath)).status, 302);
    const changeNotice = [...smtp.messages].reverse().find((message) =>
        message.to.join(" ").includes("carol@example.com") && /email address was changed/i.test(message.body));
    assert.ok(changeNotice, "the old email address is told about the change");
    const finalProfile = await client.request("/profile");
    assert.match(finalProfile.text, /carol\.new@example\.com/);

    const invalid = await client.request("/verify-email/not-a-real-token");
    assert.equal(invalid.status, 400);
});

test("resend verification email button and its rate limit", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "erin", email: "erin@example.com", ip: "198.51.100.60" })).status, 302);
    const profile = await client.request("/profile");
    assert.match(profile.text, /Resend verification email/);
    const csrf = extractCsrf(profile.text);
    const before = smtp.messages.length;

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const resend = await client.request("/verify-email/resend", {
            method: "POST",
            form: { _csrf: csrf }
        });
        assert.equal(resend.status, 302);
        assert.equal(resend.location, "/profile?verificationSent=1");
    }
    assert.equal(smtp.messages.length, before + 3);
    assert.ok(verificationLink(smtp.messages, "erin@example.com"), "resend email has a verify link");

    const limited = await client.request("/verify-email/resend", {
        method: "POST",
        form: { _csrf: csrf }
    });
    assert.equal(limited.status, 302);
    assert.equal(limited.location, "/profile?verificationError=limit");
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal(smtp.messages.length, before + 3);
    const limitPage = await client.request("/profile?verificationError=limit");
    assert.match(limitPage.text, /Too many verification emails/);

    const verifyPath = verificationLink(smtp.messages, "erin@example.com");
    const verified = await client.request(verifyPath);
    assert.equal(verified.location, "/profile?verified=1");

    const verifiedResend = await client.request("/verify-email/resend", {
        method: "POST",
        form: { _csrf: csrf }
    });
    assert.equal(verifiedResend.status, 302);
    assert.equal(verifiedResend.location, "/profile");
    assert.equal(smtp.messages.length, before + 3);
});

test("resend follows a pending email change", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "frank", email: "frank@example.com", ip: "198.51.100.70" })).status, 302);
    const profile = await client.request("/profile");
    const csrf = extractCsrf(profile.text);
    const pending = await client.request("/profile", {
        method: "POST",
        form: {
            _csrf: csrf,
            username: "frank",
            email: "frank.new@example.com",
            currentPassword: "password123"
        }
    });
    assert.equal(pending.location, "/profile?emailPending=1");
    const oldChangeLink = verificationLink(smtp.messages, "frank.new@example.com");
    assert.ok(oldChangeLink, "email change link was sent");

    const before = smtp.messages.length;
    const resend = await client.request("/verify-email/resend", {
        method: "POST",
        form: { _csrf: csrf }
    });
    assert.equal(resend.status, 302);
    assert.equal(resend.location, "/profile?verificationSent=1");
    assert.equal(smtp.messages.length, before + 1);
    const latest = smtp.messages.at(-1);
    assert.match(latest.to.join(" "), /frank\.new@example\.com/);
    assert.match(decodeMailBody(latest.body), /Confirm this email address/);
    assert.equal((await client.request(oldChangeLink)).status, 400);

    const newChangeLink = verificationLink(smtp.messages, "frank.new@example.com");
    const verified = await client.request(newChangeLink);
    assert.equal(verified.location, "/profile?verified=1");
    const finalProfile = await client.request("/profile");
    assert.match(finalProfile.text, /frank\.new@example\.com/);
    assert.doesNotMatch(finalProfile.text, /Resend verification email/);
});

test("account sync API stores and returns library data", async () => {
    const owner = new TestClient(app.baseUrl);
    assert.equal((await register(owner, { username: "dave", email: "dave@example.com", ip: "198.51.100.50" })).status, 302);
    const profile = await owner.request("/profile");
    const csrf = extractCsrf(profile.text);
    const mangaId = "11111111-1111-4111-8111-111111111111";
    const chapterId = "22222222-2222-4222-8222-222222222222";
    const state = {
        customFolders: [{ id: "custom-favourites", name: "Favourites" }],
        library: [{
            id: mangaId,
            title: "Test Manga",
            cover: "",
            folderId: "custom-favourites",
            addedAt: "2026-01-01T00:00:00.000Z"
        }],
        history: [{
            chapterId,
            mangaId,
            mangaTitle: "Test Manga",
            chapterTitle: "Chapter 1",
            readAt: "2026-01-02T00:00:00.000Z"
        }],
        progress: { [mangaId]: chapterId },
        notifications: [],
        snapshots: { [mangaId]: "chapter-1-key" }
    };

    const anonymous = new TestClient(app.baseUrl);
    assert.equal((await anonymous.request("/api/sync")).status, 401);

    const noCsrf = await owner.request("/api/sync", { method: "POST", json: state });
    assert.equal(noCsrf.status, 403);

    const invalid = await owner.request("/api/sync", { method: "POST", json: [], csrf });
    assert.equal(invalid.status, 400);

    const saved = await owner.request("/api/sync", { method: "POST", json: { version: 0, state }, csrf });
    assert.equal(saved.status, 200);
    assert.ok(Number.isInteger(JSON.parse(saved.text).version));

    const secondClient = new TestClient(app.baseUrl);
    const { csrf: loginCsrf } = await secondClient.getPage("/login");
    const login = await secondClient.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "198.51.100.51" },
        form: { _csrf: loginCsrf, identifier: "dave", password: "password123" }
    });
    assert.equal(login.status, 302);

    const fetched = await secondClient.request("/api/sync");
    assert.equal(fetched.status, 200);
    const loaded = JSON.parse(fetched.text).state;
    assert.equal(loaded.customFolders[0].name, "Favourites");
    assert.equal(loaded.library.length, 1);
    assert.equal(loaded.library[0].title, "Test Manga");
    assert.equal(loaded.library[0].folderId, "custom-favourites");
    assert.equal(loaded.history[0].chapterId, chapterId);
    assert.equal(loaded.progress[mangaId], chapterId);
    assert.equal(loaded.snapshots[mangaId], "chapter-1-key");
});

test("account sync rejects bad and oversize data", async () => {
    const nina = new TestClient(app.baseUrl);
    assert.equal((await register(nina, { username: "nina", email: "nina@example.com", ip: "198.51.100.93" })).status, 302);
    const csrf = extractCsrf((await nina.request("/profile")).text);
    const mangaId = "11111111-1111-4111-8111-111111111111";
    const mangaId2 = "33333333-3333-4333-8333-333333333333";
    const chapterId = "22222222-2222-4222-8222-222222222222";
    const markerState = {
        customFolders: [],
        library: [{
            id: mangaId,
            title: "Marker",
            cover: "",
            folderId: "plan-to-read",
            addedAt: "2026-01-01T00:00:00.000Z"
        }],
        history: [],
        progress: {},
        notifications: [],
        snapshots: {}
    };
    const markerSaved = await nina.request("/api/sync", {
        method: "POST", json: { version: 0, state: markerState }, csrf
    });
    assert.equal(markerSaved.status, 200);
    const markerVersion = JSON.parse(markerSaved.text).version;

    const invalidJson = await nina.request("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        raw: "{not valid json",
        csrf
    });
    assert.equal(invalidJson.status, 400);
    assert.deepEqual(JSON.parse(invalidJson.text), { error: "The request could not be processed." });

    const notJsonObject = await nina.request("/api/sync", { method: "POST", json: "not an object", csrf });
    assert.equal(notJsonObject.status, 400);
    assert.deepEqual(JSON.parse(notJsonObject.text), { error: "The request could not be processed." });

    const arrayPayload = await nina.request("/api/sync", { method: "POST", json: [1, 2], csrf });
    assert.equal(arrayPayload.status, 400);
    assert.deepEqual(JSON.parse(arrayPayload.text), { error: "The sync data is invalid." });

    const oversize = await nina.request("/api/sync", {
        method: "POST",
        json: { library: [], blob: "x".repeat(270 * 1024) },
        csrf
    });
    assert.equal(oversize.status, 400);
    assert.deepEqual(JSON.parse(oversize.text), { error: "The request could not be processed." });

    const unchanged = await nina.request("/api/sync");
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.headers.get("cache-control"), "private, no-store");
    assert.equal(JSON.parse(unchanged.text).state.library.length, 1);
    assert.equal(JSON.parse(unchanged.text).state.library[0].title, "Marker");

    const malformed = {
        customFolders: [
            { id: "custom-good", name: "Good" },
            { id: "bad id", name: "Bad" },
            { id: "custom-dup", name: "good" }
        ],
        library: [
            { id: "not-a-uuid", title: "Drop me" },
            { id: mangaId2, title: "Kept", folderId: "missing-folder", addedAt: "not-a-date" }
        ],
        history: [
            { chapterId: "bad", mangaId, mangaTitle: "Bad", chapterTitle: "Bad", readAt: "2026-01-01T00:00:00.000Z" },
            { chapterId, mangaId, mangaTitle: "Kept", chapterTitle: "Chapter 1", readAt: "not-a-date" }
        ],
        progress: { "bad-id": chapterId, [mangaId]: "bad-chapter", [mangaId2]: chapterId },
        notifications: [{ id: "note", mangaId: "bad-id", title: "Bad", createdAt: "2026-01-01T00:00:00.000Z" }],
        snapshots: { [mangaId]: "saved-key", "bad-id": "key", [mangaId2]: "x".repeat(201) }
    };
    const cleaned = await nina.request("/api/sync", {
        method: "POST", json: { version: markerVersion, state: malformed }, csrf
    });
    assert.equal(cleaned.status, 200);
    assert.equal(JSON.parse(cleaned.text).ok, true);

    const state = JSON.parse((await nina.request("/api/sync")).text).state;
    assert.deepEqual(state.customFolders, [{ id: "custom-good", name: "Good" }]);
    assert.equal(state.library.length, 1);
    assert.equal(state.library[0].id, mangaId2);
    assert.equal(state.library[0].title, "Kept");
    assert.equal(state.library[0].folderId, "plan-to-read");
    assert.notEqual(state.library[0].addedAt, "not-a-date");
    assert.ok(Number.isFinite(Date.parse(state.library[0].addedAt)));
    assert.deepEqual(state.history, []);
    assert.deepEqual(state.progress, { [mangaId2]: chapterId });
    assert.deepEqual(state.notifications, []);
    assert.deepEqual(state.snapshots, { [mangaId]: "saved-key" });
});

test("account sync keeps each user's data separate", async () => {
    const gina = new TestClient(app.baseUrl);
    assert.equal((await register(gina, { username: "gina", email: "gina@example.com", ip: "198.51.100.94" })).status, 302);
    const hugo = new TestClient(app.baseUrl);
    assert.equal((await register(hugo, { username: "hugo", email: "hugo@example.com", ip: "198.51.100.95" })).status, 302);
    const ivy = new TestClient(app.baseUrl);
    assert.equal((await register(ivy, { username: "ivy", email: "ivy@example.com", ip: "198.51.100.96" })).status, 302);

    const ginaCsrf = extractCsrf((await gina.request("/profile")).text);
    const hugoCsrf = extractCsrf((await hugo.request("/profile")).text);
    const mangaId = "11111111-1111-4111-8111-111111111111";
    const mangaId2 = "33333333-3333-4333-8333-333333333333";
    const makeState = (folderId, folderName, id, title) => ({
        customFolders: [{ id: folderId, name: folderName }],
        library: [{ id, title, cover: "", folderId, addedAt: "2026-01-01T00:00:00.000Z" }],
        history: [],
        progress: {},
        notifications: [],
        snapshots: {}
    });
    const ginaState = makeState("custom-gina", "Gina", mangaId, "Gina Manga");
    const hugoState = makeState("custom-hugo", "Hugo", mangaId2, "Hugo Manga");
    const ginaSaved = await gina.request("/api/sync", {
        method: "POST", json: { version: 0, state: ginaState }, csrf: ginaCsrf
    });
    assert.equal(ginaSaved.status, 200);
    const ginaVersion = JSON.parse(ginaSaved.text).version;
    const hugoSaved = await hugo.request("/api/sync", {
        method: "POST", json: { version: 0, state: hugoState }, csrf: hugoCsrf
    });
    assert.equal(hugoSaved.status, 200);

    assert.equal(JSON.parse((await ivy.request("/api/sync")).text).state, null);

    const ginaLoaded = JSON.parse((await gina.request("/api/sync")).text).state;
    assert.equal(ginaLoaded.library.length, 1);
    assert.equal(ginaLoaded.library[0].title, "Gina Manga");
    assert.equal(ginaLoaded.customFolders[0].id, "custom-gina");

    const hugoLoaded = JSON.parse((await hugo.request("/api/sync")).text).state;
    assert.equal(hugoLoaded.library.length, 1);
    assert.equal(hugoLoaded.library[0].title, "Hugo Manga");
    assert.equal(hugoLoaded.customFolders[0].id, "custom-hugo");

    const updatedGina = { ...ginaState, library: [] };
    assert.equal((await gina.request("/api/sync", {
        method: "POST", json: { version: ginaVersion, state: updatedGina }, csrf: ginaCsrf
    })).status, 200);
    assert.equal(JSON.parse((await gina.request("/api/sync")).text).state.library.length, 0);
    const hugoAgain = JSON.parse((await hugo.request("/api/sync")).text).state;
    assert.equal(hugoAgain.library.length, 1);
    assert.equal(hugoAgain.library[0].title, "Hugo Manga");
});

test("login IP rate limit blocks after ten failed attempts", async () => {
    const registered = new TestClient(app.baseUrl);
    assert.equal((await register(registered, { username: "ivan", email: "ivan@example.com", ip: "198.51.100.97" })).status, 302);

    const attacker = new TestClient(app.baseUrl);
    const headers = { "X-Forwarded-For": "203.0.113.60" };
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const { csrf } = await attacker.getPage("/login");
        const failed = await attacker.request("/login", {
            method: "POST",
            headers,
            form: { _csrf: csrf, identifier: `ghost-${attempt}`, password: "wrong-password" }
        });
        assert.equal(failed.status, 401);
    }
    const { csrf } = await attacker.getPage("/login");
    const blocked = await attacker.request("/login", {
        method: "POST",
        headers,
        form: { _csrf: csrf, identifier: "ivan", password: "password123" }
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    assert.match(blocked.text, /Too many sign-in attempts/);
    assert.equal((await attacker.request("/profile")).status, 302);
});

test("successful login clears the identifier failure count", async () => {
    const registered = new TestClient(app.baseUrl);
    assert.equal((await register(registered, { username: "judy", email: "judy@example.com", ip: "198.51.100.98" })).status, 302);

    const failedLogin = async (ip) => {
        const client = new TestClient(app.baseUrl);
        const { csrf } = await client.getPage("/login");
        return client.request("/login", {
            method: "POST",
            headers: { "X-Forwarded-For": ip },
            form: { _csrf: csrf, identifier: "judy", password: "wrong-password" }
        });
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
        assert.equal((await failedLogin("203.0.113.70")).status, 401);
    }

    const client = new TestClient(app.baseUrl);
    const { csrf } = await client.getPage("/login");
    const success = await client.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.71" },
        form: { _csrf: csrf, identifier: "judy", password: "password123" }
    });
    assert.equal(success.status, 302);

    const afterReset = await failedLogin("203.0.113.72");
    assert.equal(afterReset.status, 401, "identifier limit was cleared by the successful login");

    for (let attempt = 0; attempt < 4; attempt += 1) {
        assert.equal((await failedLogin("203.0.113.73")).status, 401);
    }
    const blocked = await failedLogin("203.0.113.74");
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("forgot password email rate limit", async () => {
    const registered = new TestClient(app.baseUrl);
    assert.equal((await register(registered, { username: "karen", email: "karen@example.com", ip: "198.51.100.99" })).status, 302);

    const emails = ["karen@example.com", "Karen@Example.com", "KAREN@EXAMPLE.COM"];
    const before = smtp.messages.length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const client = new TestClient(app.baseUrl);
        const { csrf } = await client.getPage("/forgot-password");
        const response = await client.request("/forgot-password", {
            method: "POST",
            headers: { "X-Forwarded-For": `203.0.113.${80 + attempt}` },
            form: { _csrf: csrf, email: emails[attempt] }
        });
        assert.equal(response.status, 200);
        assert.match(response.text, /a password reset link will arrive shortly/);
        assert.equal(smtp.messages.length, before + attempt + 1, "each request before the limit sends one email");
        clearResetTokens("karen@example.com");
    }

    const client = new TestClient(app.baseUrl);
    const { csrf } = await client.getPage("/forgot-password");
    const limited = await client.request("/forgot-password", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.83" },
        form: { _csrf: csrf, email: "karen@example.com" }
    });
    assert.equal(limited.status, 200);
    assert.match(limited.text, /a password reset link will arrive shortly/);
    assert.equal(smtp.messages.length, before + 3, "no email is sent after the email limit is reached");
});

test("account sync rejects stale writes from another browser", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "olga", email: "olga@example.com", ip: "198.51.100.101" })).status, 302);
    const csrf = extractCsrf((await client.request("/profile")).text);
    const mangaA = "11111111-1111-4111-8111-111111111111";
    const mangaB = "33333333-3333-4333-8333-333333333333";
    const makeState = (id, title) => ({
        customFolders: [],
        library: [{ id, title, cover: "", folderId: "plan-to-read", addedAt: "2026-01-01T00:00:00.000Z" }],
        history: [],
        progress: {},
        notifications: [],
        snapshots: {}
    });
    const first = await client.request("/api/sync", {
        method: "POST", json: { version: 0, state: makeState(mangaA, "First") }, csrf
    });
    assert.equal(first.status, 200);
    const firstVersion = JSON.parse(first.text).version;
    assert.ok(Number.isInteger(firstVersion) && firstVersion > 0);

    const stale = await client.request("/api/sync", {
        method: "POST", json: { version: 0, state: makeState(mangaB, "Stale") }, csrf
    });
    assert.equal(stale.status, 409);
    const conflict = JSON.parse(stale.text);
    assert.equal(conflict.version, firstVersion);
    assert.equal(conflict.state.library[0].title, "First");

    const fetched = JSON.parse((await client.request("/api/sync")).text);
    assert.equal(fetched.version, firstVersion);
    assert.equal(fetched.state.library[0].title, "First");

    const retry = await client.request("/api/sync", {
        method: "POST", json: { version: firstVersion, state: makeState(mangaB, "Fresh") }, csrf
    });
    assert.equal(retry.status, 200);
    const retryVersion = JSON.parse(retry.text).version;
    assert.ok(retryVersion > firstVersion);
    assert.equal(JSON.parse((await client.request("/api/sync")).text).state.library[0].title, "Fresh");

    const missingVersion = await client.request("/api/sync", {
        method: "POST", json: { state: makeState(mangaA, "No version") }, csrf
    });
    assert.equal(missingVersion.status, 400);
});

test("error page still renders when loading the signed-in user fails", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "peter", email: "peter@example.com", ip: "198.51.100.102" })).status, 302);
    const db = new DatabaseSync(path.join(app.directory, "test.sqlite"));
    try {
        db.prepare("UPDATE users SET preferences = ? WHERE username = ?").run("not valid json", "peter");
    } finally {
        db.close();
    }
    const response = await client.request("/profile");
    assert.equal(response.status, 500);
    assert.match(response.text, /Something went wrong on our side/);
    assert.match(response.text, /Back to discovery/);
});

test("active sessions can be listed and other devices signed out", async () => {
    const first = new TestClient(app.baseUrl);
    assert.equal((await register(first, { username: "quinn", email: "quinn@example.com", ip: "198.51.100.103" })).status, 302);
    const second = new TestClient(app.baseUrl);
    const { csrf: loginCsrf } = await second.getPage("/login");
    const login = await second.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "198.51.100.104", "User-Agent": "SecondBrowser/1.0" },
        form: { _csrf: loginCsrf, identifier: "quinn", password: "password123" }
    });
    assert.equal(login.status, 302);

    const sessionsPage = await first.request("/settings/sessions");
    assert.equal(sessionsPage.status, 200);
    assert.match(sessionsPage.text, /This device/);
    assert.match(sessionsPage.text, /SecondBrowser\/1\.0/);
    assert.equal((sessionsPage.text.match(/class="sessions-item"/g) || []).length, 2);

    const csrf = extractCsrf(sessionsPage.text);
    const signedOut = await first.request("/settings/sessions/sign-out-others", {
        method: "POST", form: { _csrf: csrf }
    });
    assert.equal(signedOut.status, 302);
    assert.equal(signedOut.location, "/settings/sessions?signedOut=1");
    assert.equal((await first.request("/profile")).status, 200);
    assert.equal((await second.request("/profile")).status, 302);
    const afterwards = await first.request("/settings/sessions");
    assert.equal((afterwards.text.match(/class="sessions-item"/g) || []).length, 1);
    assert.doesNotMatch(afterwards.text, /Sign out other devices/);
});

test("users can delete their account and data", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "rita", email: "rita@example.com", ip: "198.51.100.105" })).status, 302);
    const csrf = extractCsrf((await client.request("/profile")).text);
    const mangaId = "11111111-1111-4111-8111-111111111111";
    const saved = await client.request("/api/sync", {
        method: "POST",
        csrf,
        json: {
            version: 0,
            state: {
                customFolders: [],
                library: [{ id: mangaId, title: "Rita Manga", cover: "", folderId: "reading", addedAt: "2026-01-01T00:00:00.000Z" }],
                history: [],
                progress: {},
                notifications: [],
                snapshots: {}
            }
        }
    });
    assert.equal(saved.status, 200);

    const noConfirm = await client.request("/profile/delete", {
        method: "POST", form: { _csrf: csrf, currentPassword: "password123" }
    });
    assert.equal(noConfirm.status, 400);
    assert.match(noConfirm.text, /Tick the box/);

    const wrongPassword = await client.request("/profile/delete", {
        method: "POST", form: { _csrf: csrf, currentPassword: "wrong-password", confirmDelete: "on" }
    });
    assert.equal(wrongPassword.status, 401);
    assert.match(wrongPassword.text, /current password is incorrect/);

    const deleted = await client.request("/profile/delete", {
        method: "POST", form: { _csrf: csrf, currentPassword: "password123", confirmDelete: "on" }
    });
    assert.equal(deleted.status, 302);
    assert.equal(deleted.location, "/login?deleted=1");
    assert.equal((await client.request("/profile")).status, 302);
    assert.equal((await client.request("/api/sync")).status, 401);
    assert.match((await client.request("/login?deleted=1")).text, /Your account has been deleted/);

    const loginPage = await client.getPage("/login");
    const failed = await client.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.150" },
        form: { _csrf: loginPage.csrf, identifier: "rita", password: "password123" }
    });
    assert.equal(failed.status, 401);

    const db = new DatabaseSync(path.join(app.directory, "test.sqlite"));
    try {
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE username = ?").get("rita").count, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sync_state WHERE user_id NOT IN (SELECT id FROM users)").get().count, 0);
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id NOT IN (SELECT id FROM users)").get().count, 0);
    } finally {
        db.close();
    }
});

test("registration is rate limited per IP", async () => {
    const headers = { "X-Forwarded-For": "203.0.113.200" };
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const client = new TestClient(app.baseUrl);
        const { csrf } = await client.getPage("/register");
        const created = await client.request("/register", {
            method: "POST",
            headers,
            form: {
                _csrf: csrf,
                username: `spam${attempt}`,
                email: `spam${attempt}@example.com`,
                password: "password123",
                passwordConfirmation: "password123"
            }
        });
        assert.equal(created.status, 302);
    }
    const blockedClient = new TestClient(app.baseUrl);
    const { csrf } = await blockedClient.getPage("/register");
    const blocked = await blockedClient.request("/register", {
        method: "POST",
        headers,
        form: {
            _csrf: csrf,
            username: "spamten",
            email: "spamten@example.com",
            password: "password123",
            passwordConfirmation: "password123"
        }
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    assert.match(blocked.text, /Too many accounts/);
});

test("profile email changes are rate limited", async () => {
    const client = new TestClient(app.baseUrl);
    assert.equal((await register(client, { username: "liam", email: "liam@example.com", ip: "198.51.100.106" })).status, 302);
    const csrf = extractCsrf((await client.request("/profile")).text);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await client.request("/profile", {
            method: "POST",
            form: {
                _csrf: csrf,
                username: "liam",
                email: `liam${attempt}@example.com`,
                currentPassword: "password123"
            }
        });
        assert.equal(response.status, 302);
        assert.equal(response.location, "/profile?emailPending=1");
    }
    const limited = await client.request("/profile", {
        method: "POST",
        form: {
            _csrf: csrf,
            username: "liam",
            email: "liam-final@example.com",
            currentPassword: "password123"
        }
    });
    assert.equal(limited.status, 429);
    assert.match(limited.text, /Too many email change requests/);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("password change sends a security email and signs out other devices", async () => {
    const first = new TestClient(app.baseUrl);
    assert.equal((await register(first, { username: "sara", email: "sara@example.com", ip: "198.51.100.107" })).status, 302);
    const second = new TestClient(app.baseUrl);
    const { csrf: loginCsrf } = await second.getPage("/login");
    await second.request("/login", {
        method: "POST",
        headers: { "X-Forwarded-For": "198.51.100.108" },
        form: { _csrf: loginCsrf, identifier: "sara", password: "password123" }
    });
    assert.equal((await second.request("/profile")).status, 200);

    const csrf = extractCsrf((await first.request("/profile")).text);
    const before = smtp.messages.length;
    const changed = await first.request("/profile/password", {
        method: "POST",
        form: {
            _csrf: csrf,
            currentPassword: "password123",
            password: "newpassword456",
            passwordConfirmation: "newpassword456"
        }
    });
    assert.equal(changed.status, 302);
    assert.equal(changed.location, "/profile?password=1");
    assert.equal(smtp.messages.length, before + 1);
    const notice = smtp.messages.at(-1);
    assert.match(notice.to.join(" "), /sara@example\.com/);
    assert.match(notice.body, /password was changed/i);
    assert.equal((await first.request("/profile")).status, 200);
    assert.equal((await second.request("/profile")).status, 302);
});

test("expired sessions are cleaned up on a schedule", async () => {
    const cleanupApp = await startApp({
        SESSION_CLEANUP_INTERVAL_MS: "120",
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
        SMTP_FROM: "MangaVerse <noreply@example.com>"
    });
    try {
        const client = new TestClient(cleanupApp.baseUrl);
        const { csrf } = await client.getPage("/register");
        const signup = await client.request("/register", {
            method: "POST",
            headers: { "X-Forwarded-For": "198.51.100.90" },
            form: {
                _csrf: csrf,
                username: "tom",
                email: "tom@example.com",
                password: "password123",
                passwordConfirmation: "password123"
            }
        });
        assert.equal(signup.status, 302);
        const db = new DatabaseSync(path.join(cleanupApp.directory, "test.sqlite"));
        try {
            db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1000);
            assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions").get().count, 1);
            const deadline = Date.now() + 3000;
            let remaining = 1;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 100));
                remaining = db.prepare("SELECT COUNT(*) AS count FROM sessions").get().count;
                if (remaining === 0) break;
            }
            assert.equal(remaining, 0, "expired session rows are removed by the cleanup job");
        } finally {
            db.close();
        }
    } finally {
        await cleanupApp.stop();
    }
});

function rawRequest(baseUrl, pathname, { method = "GET", headers = {}, body } = {}) {
    const url = new URL(baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: url.hostname,
            port: url.port,
            path: pathname,
            method,
            headers
        }, (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { text += chunk; });
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
    });
}

async function forgotPasswordWithHost(baseUrl, host, email) {
    const client = new TestClient(baseUrl);
    const { csrf } = await client.getPage("/forgot-password");
    const cookie = [...client.cookies.entries()]
        .map(([name, value]) => `${name}=${value}`).join("; ");
    const body = new URLSearchParams({ _csrf: csrf, email }).toString();
    return rawRequest(baseUrl, "/forgot-password", {
        method: "POST",
        headers: {
            Host: host,
            Cookie: cookie,
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body)
        },
        body
    });
}

function latestMailTo(messages, email) {
    return [...messages].reverse().find((message) =>
        message.to.join(" ").includes(email));
}

test("email links use the trusted request origin when APP_BASE_URL is unset", async () => {
    const dynamicApp = await startApp({
        APP_BASE_URL: "",
        TRUSTED_HOSTS: "preview.example.test,*.tunnel.test",
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
        SMTP_FROM: "MangaVerse <noreply@example.com>"
    });
    try {
        const client = new TestClient(dynamicApp.baseUrl);
        assert.equal((await register(client, {
            username: "origin", email: "origin@example.com", ip: "198.51.100.120"
        })).status, 302);
        const signupMail = latestMailTo(smtp.messages, "origin@example.com");
        assert.match(decodeMailBody(signupMail.body),
            new RegExp(`${dynamicApp.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/verify-email/`));

        const before = smtp.messages.length;
        const preview = await forgotPasswordWithHost(dynamicApp.baseUrl, "preview.example.test", "origin@example.com");
        assert.equal(preview.status, 200);
        assert.equal(smtp.messages.length, before + 1);
        const previewMail = latestMailTo(smtp.messages, "origin@example.com");
        assert.match(decodeMailBody(previewMail.body), /http:\/\/preview\.example\.test\/reset-password\//);

        const wildClient = new TestClient(dynamicApp.baseUrl);
        assert.equal((await register(wildClient, {
            username: "wild", email: "wild@example.com", ip: "198.51.100.122"
        })).status, 302);
        const beforeSubdomain = smtp.messages.length;
        const subdomain = await forgotPasswordWithHost(dynamicApp.baseUrl, "sub.tunnel.test", "wild@example.com");
        assert.equal(subdomain.status, 200);
        assert.equal(smtp.messages.length, beforeSubdomain + 1);
        assert.match(decodeMailBody(latestMailTo(smtp.messages, "wild@example.com").body),
            /http:\/\/sub\.tunnel\.test\/reset-password\//);

        const beforeSpoof = smtp.messages.length;
        const spoofed = await forgotPasswordWithHost(dynamicApp.baseUrl, "evil.example", "origin@example.com");
        assert.equal(spoofed.status, 400);
        assert.equal(smtp.messages.length, beforeSpoof, "a spoofed Host header does not send a link");
    } finally {
        await dynamicApp.stop();
    }
});

test("APP_BASE_URL overrides the request origin and ignores spoofed Host headers", async () => {
    const fixedApp = await startApp({
        APP_BASE_URL: "https://app.example.test",
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
        SMTP_FROM: "MangaVerse <noreply@example.com>"
    });
    try {
        const client = new TestClient(fixedApp.baseUrl);
        assert.equal((await register(client, {
            username: "override", email: "override@example.com", ip: "198.51.100.121"
        })).status, 302);
        assert.match(decodeMailBody(latestMailTo(smtp.messages, "override@example.com").body),
            /https:\/\/app\.example\.test\/verify-email\//);

        const before = smtp.messages.length;
        const sent = await forgotPasswordWithHost(fixedApp.baseUrl, "evil.example", "override@example.com");
        assert.equal(sent.status, 200);
        assert.equal(smtp.messages.length, before + 1);
        const resetBody = decodeMailBody(latestMailTo(smtp.messages, "override@example.com").body);
        assert.match(resetBody, /https:\/\/app\.example\.test\/reset-password\//);
        assert.doesNotMatch(resetBody, /evil\.example/);

        const resetPath = resetBody.match(/https:\/\/app\.example\.test(\/reset-password\/[A-Za-z0-9_-]{43})/)[1];
        const page = await client.getPage(resetPath);
        assert.equal(page.res.status, 200);
        const reset = await client.request(resetPath, {
            method: "POST",
            form: {
                _csrf: page.csrf,
                password: "newpassword123",
                passwordConfirmation: "newpassword123"
            }
        });
        assert.equal(reset.status, 302);
        const noticeBody = decodeMailBody(latestMailTo(smtp.messages, "override@example.com").body);
        assert.match(noticeBody, /https:\/\/app\.example\.test\/settings\/sessions/);
    } finally {
        await fixedApp.stop();
    }
});

test("cover images are served from the bounded cache", async () => {
    const image = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(100, 7)
    ]);
    let upstreamRequests = 0;
    let lastUrl = "";
    const upstream = http.createServer((req, res) => {
        upstreamRequests += 1;
        lastUrl = req.url;
        res.setHeader("Content-Type", "image/png");
        res.end(image);
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = upstream.address().port;
    const cacheApp = await startApp({
        COVER_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
        COVER_CACHE_MAX_MB: "0.5"
    });
    try {
        const client = new TestClient(cacheApp.baseUrl);
        const coverPath = "/image/covers/11111111-1111-4111-8111-111111111111/abc123.png";
        const first = await client.request(coverPath);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get("content-type"), "image/png");
        assert.equal(first.headers.get("content-length"), String(image.length));
        assert.equal(upstreamRequests, 1);
        assert.match(lastUrl, /\/11111111-1111-4111-8111-111111111111\/abc123\.png$/);
        assert.equal(readdirSync(path.join(cacheApp.directory, "cover-cache")).length, 1);

        const second = await client.request(coverPath);
        assert.equal(second.status, 200);
        assert.equal(second.headers.get("content-type"), "image/png");
        assert.equal(second.headers.get("content-length"), String(image.length));
        assert.equal(upstreamRequests, 1, "the second request is served from the cache");

        assert.equal((await client.request("/image/covers/not-a-manga-id/abc123.png")).status, 404);
    } finally {
        await cacheApp.stop();
        await new Promise((resolve) => upstream.close(resolve));
    }
});
