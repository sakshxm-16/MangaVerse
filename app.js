import express from "express";
import axios from "axios";
import nodemailer from "nodemailer";
import multer from "multer";
import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { createCoverCache } from "./lib/cover-cache.js";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 6307;
const API_BASE_URL = process.env.MANGADEX_API_BASE_URL || "https://api.mangadex.org";
const COVER_BASE_URL = process.env.COVER_BASE_URL || "https://uploads.mangadex.org/covers";
const CONFIGURED_APP_BASE_URL = (process.env.APP_BASE_URL || "").trim();
const APP_BASE_URL = CONFIGURED_APP_BASE_URL.replace(/\/+$/, "");

function parseHostValue(value, { allowWildcard = false } = {}) {
    if (typeof value !== "string") return null;
    let raw = value.trim().toLowerCase();
    if (raw.endsWith(".")) raw = raw.slice(0, -1);
    if (!raw || raw.length > 260 || /[\s/\\@?#\u0000-\u001f\u007f]/.test(raw)) return null;
    if (allowWildcard && raw.startsWith("*.")) {
        const suffix = parseHostValue(raw.slice(2));
        if (!suffix || suffix.port) return null;
        return { wildcard: true, hostname: `.${suffix.hostname}`, port: "", host: `*.${suffix.hostname}` };
    }
    const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(raw);
    if (!match) return null;
    const hostname = match[1];
    if (hostname.startsWith("[")) {
        try {
            if (!new URL(`http://${hostname}/`).hostname.startsWith("[")) return null;
        } catch {
            return null;
        }
    } else {
        if (hostname.length > 253 || hostname.startsWith(".") || hostname.includes("..")) return null;
        if (hostname.split(".").some((label) =>
            !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
            return null;
        }
    }
    let port = "";
    if (match[2] !== undefined) {
        const number = Number(match[2]);
        if (!Number.isInteger(number) || number < 1 || number > 65535) return null;
        port = String(number);
    }
    return { wildcard: false, hostname, port, host: port ? `${hostname}:${port}` : hostname };
}

function isLoopbackHost(parsedHost) {
    return parsedHost.hostname === "localhost" ||
        parsedHost.hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/.test(parsedHost.hostname);
}

const TRUSTED_HOST_PATTERNS = (process.env.TRUSTED_HOSTS || "")
    .split(",")
    .map((entry) => parseHostValue(entry, { allowWildcard: true }))
    .filter(Boolean);

function hostMatchesPattern(parsedHost, pattern) {
    if (pattern.wildcard) return parsedHost.hostname.endsWith(pattern.hostname);
    if (pattern.port) return parsedHost.host === pattern.host;
    return parsedHost.hostname === pattern.hostname;
}

function trustedRequestHost(req) {
    const parsed = parseHostValue(req.get("host"));
    if (!parsed) return "";
    if (isLoopbackHost(parsed)) return parsed.host;
    if (TRUSTED_HOST_PATTERNS.some((pattern) => hostMatchesPattern(parsed, pattern))) {
        return parsed.host;
    }
    // Production must use APP_BASE_URL or TRUSTED_HOSTS. Other environments may
    // use any well-formed Host unless TRUSTED_HOSTS is explicitly set.
    if (process.env.NODE_ENV === "production" || TRUSTED_HOST_PATTERNS.length > 0) return "";
    return parsed.host;
}

function requestOrigin(req) {
    const host = trustedRequestHost(req);
    if (!host) return "";
    return `${req.protocol === "https" ? "https" : "http"}://${host}`;
}

function publicBaseUrl(req) {
    if (APP_BASE_URL) return APP_BASE_URL;
    return requestOrigin(req);
}

function publicLink(req, pathname) {
    const baseUrl = publicBaseUrl(req);
    return baseUrl ? `${baseUrl}${pathname}` : pathname;
}

const CONTACT_EMAIL = process.env.CONTACT_EMAIL || "ss9838157875@gmail.com";
const CONTACT_RATE_WINDOW_MS = 15 * 60 * 1000;
const CONTACT_RATE_MAX_PER_IP = 3;
const CONTACT_TOTAL_WINDOW_MS = 60 * 60 * 1000;
const CONTACT_TOTAL_MAX = 20;
const CONTACT_FORM_MIN_AGE_MS = 3000;
const CONTACT_FORM_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const PAGE_SIZE = 24;
const TRENDING_SIZE = 6;
const COOKIE_PREFIX = process.env.NODE_ENV === "production" ? "__Host-" : "";
const SESSION_COOKIE = `${COOKIE_PREFIX}mangaverse_session`;
const CSRF_COOKIE = `${COOKIE_PREFIX}mangaverse_csrf`;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX_PER_IP = 10;
const LOGIN_RATE_MAX_PER_IDENTIFIER = 5;
const FORGOT_PASSWORD_RATE_WINDOW_MS = 15 * 60 * 1000;
const FORGOT_PASSWORD_MAX_PER_IP = 5;
const FORGOT_PASSWORD_MAX_PER_EMAIL = 3;
const VERIFY_EMAIL_RESEND_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_EMAIL_RESEND_MAX = 3;
const REGISTER_RATE_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_PER_IP = 10;
const PROFILE_EMAIL_RATE_WINDOW_MS = 60 * 60 * 1000;
const PROFILE_EMAIL_MAX = 5;
const PASSWORD_CHECK_RATE_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_CHECK_MAX = 10;
const PUBLIC_PAGE_RATE_WINDOW_MS = 60 * 1000;
const PUBLIC_PAGE_RATE_MAX = 120;
const PUBLIC_API_RATE_WINDOW_MS = 60 * 1000;
const PUBLIC_API_RATE_MAX = 120;
const COVER_RATE_WINDOW_MS = 60 * 1000;
const COVER_RATE_MAX = 300;
const SYNC_WRITE_RATE_WINDOW_MS = 60 * 60 * 1000;
const SYNC_WRITE_MAX = 60;
const PICTURE_UPLOAD_RATE_WINDOW_MS = 15 * 60 * 1000;
const PICTURE_UPLOAD_MAX = 10;
const FORGOT_PASSWORD_MIN_RESPONSE_MS = 800;
const SESSION_CLEANUP_INTERVAL_MS = Number(process.env.SESSION_CLEANUP_INTERVAL_MS) > 0
    ? Number(process.env.SESSION_CLEANUP_INTERVAL_MS)
    : 60 * 60 * 1000;
const DEFAULT_COVER_CACHE_MB = 200;
const COVER_TYPES = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp"
};
const API_CACHE_TTL_MS = 60 * 1000;
const API_CACHE_MAX_ENTRIES = 300;
const MAX_PROFILE_PICTURE_BYTES = 2 * 1024 * 1024;
const profilePictureUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PROFILE_PICTURE_BYTES, files: 1, fields: 1, parts: 2 }
}).single("profilePicture");
const DEFAULT_BOOKMARK_FOLDERS = [
    { id: "reading", name: "Reading" },
    { id: "completed", name: "Completed" },
    { id: "on-hold", name: "On Hold" },
    { id: "dropped", name: "Dropped" },
    { id: "plan-to-read", name: "Plan to Read" }
];
const DEFAULT_BOOKMARK_FOLDER_IDS = new Set(DEFAULT_BOOKMARK_FOLDERS.map((folder) => folder.id));
const DEFAULT_PREFERENCES = {
    showTrending: true,
    showContinueReading: true,
    showBookmarkedUpdates: true,
    mutedNotificationFolders: [],
    readerWidth: "wide",
    theme: "green-black",
    customThemes: []
};
const THEMES = [
    { id: "green-black", name: "Streaming Red", background: "#141414", surface: "#1b1b1b", accent: "#e50914" },
    { id: "purple-black", name: "Purple Black", background: "#100e16", surface: "#191722", accent: "#bd93f9" },
    { id: "red-black", name: "Red Black", background: "#120e10", surface: "#1d1518", accent: "#ff6b7c" },
    { id: "blue-black", name: "Blue Black", background: "#0e1118", surface: "#161b25", accent: "#69aaff" },
    { id: "pink-black", name: "Pink Black", background: "#130d13", surface: "#1f1520", accent: "#ff77bc" },
    { id: "orange-black", name: "Orange Black", background: "#14100c", surface: "#20180f", accent: "#ff9a3c" },
    { id: "violet-black", name: "Violet Black", background: "#100d17", surface: "#1b1427", accent: "#a78bfa" },
    { id: "pink-white", name: "Pink White", background: "#fff4fa", surface: "#ffffff", accent: "#df4c91" },
    { id: "violet-white", name: "Violet White", background: "#f7f3ff", surface: "#ffffff", accent: "#7952bd" },
    { id: "red-white", name: "Red White", background: "#fff5f4", surface: "#ffffff", accent: "#d94d5e" },
    { id: "blue-white", name: "Blue White", background: "#f2f7ff", surface: "#ffffff", accent: "#3478d4" },
    { id: "green-white", name: "Green White", background: "#f2faef", surface: "#ffffff", accent: "#438a3b" },
    { id: "gold-black", name: "Gold Black", background: "#13110b", surface: "#201b10", accent: "#e8c34a" },
    { id: "silver-black", name: "Silver Black", background: "#111316", surface: "#1d2025", accent: "#c3c9d2" }
];
const MAX_CUSTOM_THEMES = 12;
const scrypt = promisify(scryptCallback);
const APP_URL = APP_BASE_URL ? new URL(APP_BASE_URL) : null;
const DEFAULT_CONTENT_RATINGS = ["safe", "suggestive"];
const CONTENT_RATINGS = ["safe", "suggestive", "erotica", "pornographic"];
const STATUSES = ["ongoing", "completed", "hiatus", "cancelled"];
const LANGUAGES = [
    { code: "en", name: "English" },
    { code: "ja", name: "Japanese" },
    { code: "ko", name: "Korean" },
    { code: "zh", name: "Chinese" },
    { code: "es", name: "Spanish" },
    { code: "es-la", name: "Latin American Spanish" },
    { code: "fr", name: "French" },
    { code: "pt-br", name: "Brazilian Portuguese" },
    { code: "ru", name: "Russian" },
    { code: "de", name: "German" },
    { code: "it", name: "Italian" },
    { code: "id", name: "Indonesian" },
    { code: "ar", name: "Arabic" },
    { code: "th", name: "Thai" },
    { code: "vi", name: "Vietnamese" },
    { code: "tr", name: "Turkish" },
    { code: "pl", name: "Polish" }
];
const MANGA_TYPES = {
    manga: { label: "Manga (Japan)", languages: ["ja", "ja-ro"] },
    manhwa: { label: "Manhwa (Korea)", languages: ["ko", "ko-ro"] },
    manhua: { label: "Manhua (China)", languages: ["zh", "zh-hk", "zh-ro"] }
};
const SORT_OPTIONS = {
    followedCount: "Most popular",
    relevance: "Best match",
    latestUploadedChapter: "Latest updates",
    createdAt: "Recently added",
    rating: "Highest rated",
    year: "Release year",
    title: "Title A-Z"
};
const api = axios.create({
    baseURL: API_BASE_URL,
    timeout: 12000,
    headers: { "User-Agent": "MangaVerse/1.0 (MangaDex API reader)" }
});
const apiCache = new Map();

function serializeApiParams(params) {
    if (!params) return "";
    if (params instanceof URLSearchParams) return params.toString();
    const search = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
        if (Array.isArray(value)) value.forEach((item) => search.append(key, item));
        else if (value !== undefined && value !== null) search.append(key, value);
    });
    return search.toString();
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiGet(url, { params, cacheTtl = API_CACHE_TTL_MS } = {}) {
    const cacheKey = params ? `${url}?${serializeApiParams(params)}` : url;
    if (cacheTtl > 0) {
        const cached = apiCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) return { data: cached.data };
        if (cached) apiCache.delete(cacheKey);
    }

    let attempt = 0;
    while (true) {
        try {
            const response = await api.get(url, params ? { params } : undefined);
            if (cacheTtl > 0) {
                apiCache.set(cacheKey, { data: response.data, expiresAt: Date.now() + cacheTtl });
                while (apiCache.size > API_CACHE_MAX_ENTRIES) {
                    apiCache.delete(apiCache.keys().next().value);
                }
            }
            return response;
        } catch (error) {
            const status = error.response?.status;
            const retryable = !error.response || status === 429 || status >= 500;
            if (attempt >= 1 || !retryable) throw error;
            attempt += 1;
            const retryAfter = Number(error.response?.headers?.["retry-after"]);
            await sleep(Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 1000)
                : 400);
        }
    }
}

if (process.env.NODE_ENV !== "production") {
    console.warn("NODE_ENV is not production. Secure cookies, HSTS, and HTTPS checks are off.");
}
if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET must be set in production.");
}
if (process.env.NODE_ENV === "production" && APP_URL && APP_URL.protocol !== "https:") {
    throw new Error("APP_BASE_URL must use https in production.");
}
if (process.env.NODE_ENV === "production" && !APP_URL && TRUSTED_HOST_PATTERNS.length === 0) {
    throw new Error("Set a public HTTPS APP_BASE_URL or TRUSTED_HOSTS in production.");
}
const sessionSecret = process.env.SESSION_SECRET || randomBytes(32).toString("hex");
const dataDirectory = fileURLToPath(new URL("./data/", import.meta.url));
mkdirSync(dataDirectory, { recursive: true });
const databasePath = path.resolve(process.env.DATABASE_PATH || path.join(dataDirectory, "mangaverse.sqlite"));
mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        preferences TEXT NOT NULL,
        created_at TEXT NOT NULL,
        profile_picture BLOB,
        profile_picture_type TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0,
        user_agent TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS password_reset_user_idx
        ON password_reset_tokens(user_id, created_at);
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL COLLATE NOCASE,
        purpose TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS email_verification_user_idx
        ON email_verification_tokens(user_id);
    CREATE TABLE IF NOT EXISTS rate_limit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rate_limit_lookup_idx
        ON rate_limit_events(bucket, key, created_at);
    CREATE TABLE IF NOT EXISTS sync_state (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );
`);
const userColumns = new Set(db.prepare("PRAGMA table_info(users)").all().map((column) => column.name));
if (!userColumns.has("profile_picture")) db.exec("ALTER TABLE users ADD COLUMN profile_picture BLOB");
if (!userColumns.has("profile_picture_type")) db.exec("ALTER TABLE users ADD COLUMN profile_picture_type TEXT");
if (!userColumns.has("email_verified_at")) {
    db.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT");
    db.exec("UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL");
}
const sessionColumns = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((column) => column.name));
if (!sessionColumns.has("created_at")) db.exec("ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
if (!sessionColumns.has("user_agent")) db.exec("ALTER TABLE sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT ''");

const coverCacheMaxMb = Number(process.env.COVER_CACHE_MAX_MB ?? DEFAULT_COVER_CACHE_MB);
const coverCache = createCoverCache({
    directory: path.resolve(process.env.COVER_CACHE_DIR || path.join(path.dirname(databasePath), "cover-cache")),
    maxBytes: Number.isFinite(coverCacheMaxMb) && coverCacheMaxMb > 0 ? coverCacheMaxMb * 1024 * 1024 : 0
});

function cleanupExpiredData(now = Date.now()) {
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    db.prepare("DELETE FROM password_reset_tokens WHERE expires_at <= ?").run(now);
    db.prepare("DELETE FROM email_verification_tokens WHERE expires_at <= ?").run(now);
    db.prepare("DELETE FROM rate_limit_events WHERE created_at <= ?").run(now - 24 * 60 * 60 * 1000);
}

cleanupExpiredData();
const cleanupTimer = setInterval(() => {
    try {
        cleanupExpiredData();
    } catch (error) {
        console.error("Scheduled cleanup failed:", error.message);
    }
}, SESSION_CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

function parseTrustProxy(value) {
    const raw = value?.trim();
    if (!raw || raw === "0" || raw.toLowerCase() === "false") return false;
    if (/^\d+$/.test(raw)) return Number(raw);
    if (raw.toLowerCase() === "true") {
        throw new Error("TRUST_PROXY must be a hop count or a proxy address list, not 'true'.");
    }
    return raw;
}

app.set("view engine", "ejs");
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
app.set("views", fileURLToPath(new URL("./views", import.meta.url)));
app.disable("x-powered-by");
app.use((req, res, next) => {
    if (!APP_BASE_URL && !trustedRequestHost(req)) {
        return res.status(400).type("text/plain").send("Invalid host header.");
    }
    next();
});
app.use((req, res, next) => {
    res.set("X-Content-Type-Options", "nosniff");
    res.set("X-Frame-Options", "DENY");
    res.set("Referrer-Policy", "strict-origin-when-cross-origin");
    res.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    const cspDirectives = [
        "default-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "media-src 'none'",
        "worker-src 'none'",
        "manifest-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: https:",
        "connect-src 'self'"
    ];
    if (process.env.NODE_ENV === "production") {
        cspDirectives.push("upgrade-insecure-requests");
        res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    res.set("Content-Security-Policy", cspDirectives.join("; "));
    next();
});
app.use("/api", express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use(express.static(fileURLToPath(new URL("./public", import.meta.url))));
app.get("/favicon/:color.svg", (req, res) => {
    const color = req.params.color;
    if (!/^[0-9a-f]{6}$/i.test(color)) return res.sendStatus(404);
    res.type("image/svg+xml")
        .set("Cache-Control", "public, max-age=31536000, immutable")
        .send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="#${color.toLowerCase()}" d="M32 4 38.5 23.1 58.6 23.5 42.3 35.9 48.2 55.1 32 43.5 15.8 55.1 21.7 35.9 5.4 23.5 25.5 23.1Z"/></svg>`);
});

app.get("/healthz", (req, res) => {
    try {
        db.prepare("SELECT 1").get();
        res.set("Cache-Control", "no-store").json({ status: "ok", uptime: Math.floor(process.uptime()) });
    } catch (error) {
        console.error("Health check failed:", error.message);
        res.status(503).set("Cache-Control", "no-store").json({ status: "error" });
    }
});

function localizedText(text, language = "en") {
    if (!text) return "";
    return text[language] || text.en || text["ja-ro"] || Object.values(text)[0] || "";
}

function getCover(manga) {
    const cover = manga.relationships?.find((relationship) => relationship.type === "cover_art");
    const fileName = cover?.attributes?.fileName;
    return fileName
        ? `/image/covers/${manga.id}/${encodeURIComponent(fileName)}`
        : "";
}

function getProfilePictureType(buffer) {
    if (buffer.length >= 8 &&
        buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return "image/png";
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return "image/jpeg";
    }
    if (buffer.length >= 12 &&
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP") {
        return "image/webp";
    }
    return "";
}

function toManga(manga) {
    const tags = manga.attributes?.tags || [];
    return {
        id: manga.id,
        title: localizedText(manga.attributes?.title) || "Untitled",
        description: localizedText(manga.attributes?.description) || "No description available.",
        cover: getCover(manga),
        status: manga.attributes?.status || "unknown",
        lastChapter: manga.attributes?.lastChapter || "",
        latestChapterId: manga.attributes?.latestUploadedChapter || "",
        year: manga.attributes?.year || "",
        rating: manga.attributes?.contentRating || "safe",
        originalLanguage: manga.attributes?.originalLanguage || "",
        availableTranslatedLanguages: manga.attributes?.availableTranslatedLanguages || [],
        updatedAt: manga.attributes?.updatedAt || "",
        genres: tags
            .filter((tag) => tag.attributes?.group === "genre")
            .map((tag) => localizedText(tag.attributes?.name))
            .filter(Boolean),
        creators: (manga.relationships || [])
            .filter((relationship) => ["author", "artist"].includes(relationship.type))
            .map((relationship) => relationship.attributes?.name)
            .filter(Boolean),
        tags: tags
            .map((tag) => localizedText(tag.attributes?.name))
            .filter(Boolean)
            .slice(0, 3)
    };
}

function getChapterGroup(chapter) {
    return chapter.relationships?.find((relationship) => relationship.type === "scanlation_group")
        ?.attributes?.name || "Community translation";
}

function sortChapters(chapters) {
    return chapters.sort((a, b) => {
        const chapterA = Number.parseFloat(a.attributes?.chapter);
        const chapterB = Number.parseFloat(b.attributes?.chapter);
        if (Number.isFinite(chapterA) && Number.isFinite(chapterB) && chapterA !== chapterB) {
            return chapterA - chapterB;
        }
        return new Date(a.attributes?.publishAt || 0) - new Date(b.attributes?.publishAt || 0);
    });
}

function chapterLabel(chapter) {
    const number = chapter.attributes?.chapter;
    const title = chapter.attributes?.title;
    return [number ? `Chapter ${number}` : "Oneshot", title].filter(Boolean).join(" · ");
}

function apiErrorMessage(error) {
    if (error.response?.status === 404) return "That title or chapter could not be found.";
    if (error.response?.status === 429) return "MangaDex is receiving too many requests. Please try again in a moment.";
    if (error.code === "ECONNABORTED") return "MangaDex took too long to respond. Please try again.";
    return "MangaDex could not be reached. Please try again in a moment.";
}

function renderError(res, error, status = 502) {
    console.error("MangaDex request failed:", error.message);
    return res.status(status).render("error", {
        pageTitle: "Something went wrong",
        message: apiErrorMessage(error)
    });
}

function getCookie(req, name) {
    const cookieHeader = req.headers.cookie || "";
    for (const part of cookieHeader.split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
        try {
            return decodeURIComponent(part.slice(separator + 1).trim());
        } catch {
            return "";
        }
    }
    return "";
}

function constantTimeEqual(left, right) {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

async function hashPassword(password) {
    const salt = randomBytes(16);
    const passwordHash = await scrypt(password, salt, 64);
    return { salt: salt.toString("hex"), hash: passwordHash.toString("hex") };
}

async function passwordMatches(password, user) {
    const salt = user ? Buffer.from(user.password_salt, "hex") : Buffer.alloc(16);
    const submittedHash = await scrypt(password, salt, 64);
    const storedHash = user ? Buffer.from(user.password_hash, "hex") : Buffer.alloc(64);
    return timingSafeEqual(submittedHash, storedHash) && Boolean(user);
}

function getSmtpMailer() {
    const host = process.env.SMTP_HOST?.trim();
    const from = process.env.SMTP_FROM?.trim();
    const user = process.env.SMTP_USER?.trim();
    const password = process.env.SMTP_PASS;
    const configured = [host, from, user, password].some(Boolean);
    if (!configured) return null;
    if (!host || !from || !Number.isInteger(Number(process.env.SMTP_PORT || 587)) ||
        Number(process.env.SMTP_PORT || 587) < 1 || Number(process.env.SMTP_PORT || 587) > 65535 ||
        Boolean(user) !== Boolean(password)) {
        throw new Error("SMTP settings are incomplete or invalid.");
    }

    return {
        from,
        transporter: nodemailer.createTransport({
            host,
            port: Number(process.env.SMTP_PORT || 587),
            secure: process.env.SMTP_SECURE === "true",
            ...(user ? { auth: { user, pass: password } } : {})
        })
    };
}

function appendCookie(res, name, value, { httpOnly = false, maxAge } = {}) {
    const attributes = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
    if (httpOnly) attributes.push("HttpOnly");
    if (Number.isFinite(maxAge)) attributes.push(`Max-Age=${maxAge}`);
    if (process.env.NODE_ENV === "production") attributes.push("Secure");
    res.append("Set-Cookie", attributes.join("; "));
}

function createCsrfToken() {
    const nonce = randomBytes(24).toString("base64url");
    const signature = createHmac("sha256", sessionSecret).update(nonce).digest("base64url");
    return `${nonce}.${signature}`;
}

function validCsrfValue(value) {
    if (typeof value !== "string") return false;
    const [nonce, signature, extra] = value.split(".");
    if (!nonce || !signature || extra) return false;
    const expected = createHmac("sha256", sessionSecret).update(nonce).digest("base64url");
    return constantTimeEqual(signature, expected);
}

function validCsrfToken(req) {
    const submitted = req.body?._csrf || req.get("x-csrf-token");
    const cookie = getCookie(req, CSRF_COOKIE);
    if (typeof submitted !== "string" || !constantTimeEqual(submitted, cookie)) return false;
    return validCsrfValue(submitted);
}

function requestIp(req) {
    return req.ip || req.socket.remoteAddress || "unknown";
}

let lastRateLimitCleanup = 0;

function cleanupRateLimits(now = Date.now()) {
    if (now - lastRateLimitCleanup < 10 * 60 * 1000) return;
    lastRateLimitCleanup = now;
    db.prepare("DELETE FROM rate_limit_events WHERE created_at <= ?").run(now - 24 * 60 * 60 * 1000);
}

function rateLimitStatus(bucket, key, windowMs, max) {
    const now = Date.now();
    const recent = db.prepare(`
        SELECT created_at FROM rate_limit_events
        WHERE bucket = ? AND key = ? AND created_at > ?
        ORDER BY created_at ASC
    `).all(bucket, key, now - windowMs);
    if (recent.length < max) return { limited: false, retryAfter: 0 };
    return {
        limited: true,
        retryAfter: Math.max(1, Math.ceil((recent[0].created_at + windowMs - now) / 1000))
    };
}

function recordRateLimit(bucket, key) {
    const now = Date.now();
    cleanupRateLimits(now);
    db.prepare("INSERT INTO rate_limit_events (bucket, key, created_at) VALUES (?, ?, ?)")
        .run(bucket, key, now);
}

function clearRateLimit(bucket, key) {
    db.prepare("DELETE FROM rate_limit_events WHERE bucket = ? AND key = ?").run(bucket, key);
}

const publicRateLimits = new Map();

function memoryRateLimitStatus(bucket, key, windowMs, max) {
    const now = Date.now();
    const mapKey = `${bucket}:${key}`;
    let entry = publicRateLimits.get(mapKey);
    if (!entry || entry.resetAt <= now) {
        if (publicRateLimits.size > 10000) {
            for (const [storedKey, stored] of publicRateLimits) {
                if (stored.resetAt <= now) publicRateLimits.delete(storedKey);
            }
        }
        entry = { count: 0, resetAt: now + windowMs };
        publicRateLimits.set(mapKey, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
        return { limited: true, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { limited: false, retryAfter: 0 };
}

function limitPublicRoute(bucket, windowMs, max) {
    return (req, res, next) => {
        const limit = memoryRateLimitStatus(bucket, requestIp(req), windowMs, max);
        if (!limit.limited) return next();
        res.set("Retry-After", String(limit.retryAfter));
        if (req.path.startsWith("/api/") || req.path.startsWith("/image/")) {
            return res.status(429).type("text/plain").send("Too many requests. Please wait and try again.");
        }
        applyBaseLocals(res);
        return res.status(429).render("error", {
            pageTitle: "Too many requests",
            message: "Too many requests from this connection. Please wait a minute and try again."
        });
    };
}

function waitForMinimumTime(startedAt, minimumMs) {
    const remaining = minimumMs - (Date.now() - startedAt);
    return remaining > 0 ? sleep(remaining) : Promise.resolve();
}

function passwordCheckLimit(req) {
    return rateLimitStatus(
        "password-check", String(req.currentUser.id), PASSWORD_CHECK_RATE_WINDOW_MS, PASSWORD_CHECK_MAX
    );
}

function recordPasswordFailure(req) {
    recordRateLimit("password-check", String(req.currentUser.id));
}

function clearPasswordFailures(req) {
    clearRateLimit("password-check", String(req.currentUser.id));
}

function createEmailVerificationToken(userId, email, purpose) {
    db.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(userId);
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    db.prepare(`
        INSERT INTO email_verification_tokens (token_hash, user_id, email, purpose, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(tokenHash, userId, email, purpose, now + EMAIL_VERIFICATION_TTL_MS, now);
    return token;
}

async function sendVerificationEmail(mailer, { email, username, token, purpose, baseUrl }) {
    const verifyUrl = `${baseUrl}/verify-email/${token}`;
    const isChange = purpose === "change";
    await mailer.transporter.sendMail({
        from: mailer.from,
        to: email,
        subject: isChange ? "Confirm your new MangaVerse email" : "Verify your MangaVerse email",
        text: `Hello ${username},\n\n` +
            `${isChange ? "Confirm this email address for your MangaVerse account:" : "Confirm your email address for MangaVerse:"}\n` +
            `${verifyUrl}\n\nThis link expires in 24 hours. If you did not request this, you can ignore this email.`
    });
}

function getPendingEmail(userId) {
    const row = db.prepare(`
        SELECT email FROM email_verification_tokens
        WHERE user_id = ? AND purpose = 'change' AND expires_at > ?
        ORDER BY created_at DESC LIMIT 1
    `).get(userId, Date.now());
    return row?.email?.toLowerCase() || "";
}

async function sendSecurityNotice({ to, username, subject, lines, baseUrl }) {
    let mailer;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Security notice email configuration is invalid:", error.message);
        return;
    }
    if (!mailer) return;
    try {
        await mailer.transporter.sendMail({
            from: mailer.from,
            to,
            subject,
            text: `Hello ${username},\n\n${lines.join("\n")}\n\n` +
                (baseUrl ? `Review your account security: ${baseUrl}/settings/sessions\n\n` : "") +
                "If you did not do this, reset your password and contact the site owner right away."
        });
    } catch (error) {
        console.error("Security notice email delivery failed:", error.message);
    }
}

function createContactToken() {
    const issuedAt = Date.now().toString(36);
    const signature = createHmac("sha256", sessionSecret)
        .update(`contact-form:${issuedAt}`).digest("base64url");
    return `${issuedAt}.${signature}`;
}

function contactFormIssuedAt(value) {
    if (typeof value !== "string") return null;
    const [issuedAt, signature, extra] = value.split(".");
    if (!issuedAt || !signature || extra) return null;
    const expected = createHmac("sha256", sessionSecret)
        .update(`contact-form:${issuedAt}`).digest("base64url");
    if (!constantTimeEqual(signature, expected)) return null;
    const timestamp = Number.parseInt(issuedAt, 36);
    return Number.isSafeInteger(timestamp) ? timestamp : null;
}

function checkContactRateLimit(req) {
    const ipKey = requestIp(req);
    const ipCheck = rateLimitStatus("contact-ip", ipKey, CONTACT_RATE_WINDOW_MS, CONTACT_RATE_MAX_PER_IP);
    if (ipCheck.limited) return { allowed: false, retryAfter: ipCheck.retryAfter };
    const totalCheck = rateLimitStatus("contact-total", "all", CONTACT_TOTAL_WINDOW_MS, CONTACT_TOTAL_MAX);
    if (totalCheck.limited) return { allowed: false, retryAfter: totalCheck.retryAfter };
    recordRateLimit("contact-ip", ipKey);
    recordRateLimit("contact-total", "all");
    return { allowed: true, retryAfter: 0 };
}

function requireApiAuth(req, res, next) {
    if (!req.currentUser) {
        return res.status(401).json({ error: "Sign in to use this feature." });
    }
    next();
}

function syncText(value, maxLength) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function syncDate(value) {
    return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : "";
}

function sanitizeSyncState(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("The sync data is invalid.");
    }
    const state = {
        customFolders: [],
        library: [],
        history: [],
        progress: {},
        notifications: [],
        snapshots: {}
    };
    const folderNames = new Set(DEFAULT_BOOKMARK_FOLDERS.map((folder) => folder.name.toLocaleLowerCase()));
    const folderIds = new Set(DEFAULT_BOOKMARK_FOLDER_IDS);
    for (const folder of Array.isArray(body.customFolders) ? body.customFolders : []) {
        if (state.customFolders.length >= 20) break;
        const id = syncText(folder?.id, 80);
        const name = syncText(folder?.name, 32);
        if (!/^custom-[a-z0-9-]{1,64}$/.test(id) || !name) continue;
        const normalizedName = name.toLocaleLowerCase();
        if (folderIds.has(id) || folderNames.has(normalizedName)) continue;
        folderIds.add(id);
        folderNames.add(normalizedName);
        state.customFolders.push({ id, name });
    }
    for (const item of Array.isArray(body.library) ? body.library : []) {
        if (state.library.length >= 500) break;
        const id = syncText(item?.id, 64);
        if (!validId(id)) continue;
        const folderId = folderIds.has(item?.folderId) && item.folderId !== "all" ? item.folderId : "plan-to-read";
        state.library.push({
            id,
            title: syncText(item?.title, 300) || "Untitled",
            cover: syncText(item?.cover, 500),
            folderId,
            addedAt: syncDate(item?.addedAt) || new Date().toISOString()
        });
    }
    for (const item of Array.isArray(body.history) ? body.history : []) {
        if (state.history.length >= 20) break;
        const entry = {
            chapterId: syncText(item?.chapterId, 64),
            mangaId: syncText(item?.mangaId, 64),
            mangaTitle: syncText(item?.mangaTitle, 300),
            chapterTitle: syncText(item?.chapterTitle, 300),
            readAt: syncDate(item?.readAt)
        };
        if (!validId(entry.chapterId) || !validId(entry.mangaId) || !entry.mangaTitle ||
            !entry.chapterTitle || !entry.readAt) continue;
        if (state.history.some((existing) => existing.chapterId === entry.chapterId)) continue;
        state.history.push(entry);
    }
    state.history.sort((left, right) => Date.parse(right.readAt) - Date.parse(left.readAt));
    for (const [mangaId, chapterId] of Object.entries(
        body.progress && typeof body.progress === "object" && !Array.isArray(body.progress) ? body.progress : {}
    )) {
        if (Object.keys(state.progress).length >= 500) break;
        if (validId(mangaId) && typeof chapterId === "string" && validId(chapterId)) {
            state.progress[mangaId] = chapterId;
        }
    }
    for (const item of Array.isArray(body.notifications) ? body.notifications : []) {
        if (state.notifications.length >= 100) break;
        const entry = {
            id: syncText(item?.id, 200),
            mangaId: syncText(item?.mangaId, 64),
            title: syncText(item?.title, 300),
            chapter: syncText(item?.chapter, 40),
            createdAt: syncDate(item?.createdAt),
            readAt: syncDate(item?.readAt)
        };
        if (!entry.id || !validId(entry.mangaId) || !entry.title || !entry.createdAt) continue;
        if (state.notifications.some((existing) => existing.id === entry.id)) continue;
        state.notifications.push(entry);
    }
    state.notifications.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    for (const [mangaId, chapterKey] of Object.entries(
        body.snapshots && typeof body.snapshots === "object" && !Array.isArray(body.snapshots) ? body.snapshots : {}
    )) {
        if (Object.keys(state.snapshots).length >= 500) break;
        if (validId(mangaId) && typeof chapterKey === "string" && chapterKey.length > 0 && chapterKey.length <= 200) {
            state.snapshots[mangaId] = chapterKey;
        }
    }
    return state;
}

function isHexColor(value) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

function colorChannels(color) {
    return [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16));
}

function mixColors(first, second, amount) {
    const firstChannels = colorChannels(first);
    const secondChannels = colorChannels(second);
    const channels = firstChannels.map((channel, index) =>
        Math.round(channel + (secondChannels[index] - channel) * amount)
    );
    return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function colorLuminance(color) {
    const channels = colorChannels(color).map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function themeStyle(theme) {
    const light = colorLuminance(theme.background) > 0.42;
    const text = light ? "#201a20" : "#f5f5f7";
    const muted = mixColors(text, theme.background, 0.56);
    const raised = mixColors(theme.surface, light ? "#000000" : "#ffffff", light ? 0.035 : 0.09);
    const line = mixColors(theme.surface, text, light ? 0.16 : 0.18);
    const hover = mixColors(theme.surface, text, light ? 0.075 : 0.12);
    const accentInk = colorLuminance(theme.accent) > 0.48 ? "#171717" : "#ffffff";
    const accentChannels = colorChannels(theme.accent);
    const css = {
        "color-scheme": light ? "light" : "dark",
        "--bg": theme.background,
        "--surface": theme.surface,
        "--surface-raised": raised,
        "--line": line,
        "--line-strong": mixColors(theme.surface, text, light ? 0.25 : 0.3),
        "--muted": muted,
        "--text": text,
        "--text-secondary": mixColors(text, theme.background, 0.18),
        "--text-subtle": mixColors(text, theme.background, 0.32),
        "--accent": theme.accent,
        "--accent-ink": accentInk,
        "--surface-hover": hover,
        "--field-bg": raised,
        "--field-border": line,
        "--tag-bg": mixColors(theme.surface, text, light ? 0.06 : 0.12),
        "--hero-glow": mixColors(theme.background, theme.accent, 0.22),
        "--hero-mid": mixColors(theme.background, theme.surface, 0.72),
        "--hero-end": theme.background,
        "--hero-book-start": theme.accent,
        "--hero-book-end": mixColors(theme.accent, theme.background, 0.32),
        "--hero-book-edge": mixColors(theme.accent, "#ffffff", 0.42),
        "--hero-book-shadow": mixColors(theme.accent, "#000000", 0.34),
        "--hero-book-ink": accentInk,
        "--hero-book-line": `rgb(${accentChannels.join(" ")} / 42%)`,
        "--hero-orbit": `rgb(${accentChannels.join(" ")} / 18%)`
    };
    return Object.entries(css).map(([name, value]) => `${name}: ${value}`).join("; ");
}

function readCustomThemes(value) {
    const customThemes = value ?? [];
    if (!Array.isArray(customThemes) || customThemes.length > MAX_CUSTOM_THEMES) {
        throw new Error("The saved custom themes are invalid.");
    }

    const ids = new Set();
    const names = new Set(THEMES.map((theme) => theme.name.toLocaleLowerCase()));
    return customThemes.map((theme) => {
        if (!theme || typeof theme !== "object" ||
            typeof theme.id !== "string" || !/^custom-[a-f0-9]{24}$/.test(theme.id) ||
            typeof theme.name !== "string" || theme.name.trim().length < 1 ||
            theme.name.trim().length > 32 ||
            !isHexColor(theme.background) || !isHexColor(theme.surface) || !isHexColor(theme.accent)) {
            throw new Error("The saved custom themes are invalid.");
        }
        const name = theme.name.trim();
        const normalizedName = name.toLocaleLowerCase();
        if (ids.has(theme.id) || names.has(normalizedName)) {
            throw new Error("The saved custom themes contain duplicates.");
        }
        ids.add(theme.id);
        names.add(normalizedName);
        return {
            id: theme.id,
            name,
            background: theme.background.toLowerCase(),
            surface: theme.surface.toLowerCase(),
            accent: theme.accent.toLowerCase()
        };
    });
}

function validNotificationFolderIds(value) {
    return Array.isArray(value) &&
        value.length <= DEFAULT_BOOKMARK_FOLDERS.length + 20 &&
        new Set(value).size === value.length &&
        value.every((id) => typeof id === "string" &&
            (DEFAULT_BOOKMARK_FOLDER_IDS.has(id) || /^custom-[a-z0-9-]{1,64}$/.test(id)));
}

function readPreferences(serialized) {
    const preferences = JSON.parse(serialized);
    if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
        throw new Error("The saved account preferences are invalid.");
    }
    const customThemes = readCustomThemes(preferences.customThemes);
    const theme = preferences.theme ?? DEFAULT_PREFERENCES.theme;
    const showContinueReading = preferences.showContinueReading ?? DEFAULT_PREFERENCES.showContinueReading;
    const showBookmarkedUpdates = preferences.showBookmarkedUpdates ?? DEFAULT_PREFERENCES.showBookmarkedUpdates;
    const mutedNotificationFolders = preferences.mutedNotificationFolders ??
        DEFAULT_PREFERENCES.mutedNotificationFolders;
    if (typeof preferences.showTrending !== "boolean" ||
        typeof showContinueReading !== "boolean" ||
        typeof showBookmarkedUpdates !== "boolean" ||
        !validNotificationFolderIds(mutedNotificationFolders) ||
        !["wide", "medium", "fit"].includes(preferences.readerWidth) ||
        !(THEMES.some((option) => option.id === theme) ||
            customThemes.some((option) => option.id === theme))) {
        throw new Error("The saved account preferences are invalid.");
    }
    return {
        ...preferences,
        customThemes,
        showContinueReading,
        showBookmarkedUpdates,
        mutedNotificationFolders,
        theme
    };
}

function resolveTheme(preferences) {
    return THEMES.find((theme) => theme.id === preferences.theme) ||
        preferences.customThemes.find((theme) => theme.id === preferences.theme) ||
        THEMES[0];
}

function applyBaseLocals(res) {
    res.locals.currentUser = res.locals.currentUser ?? null;
    res.locals.userPreferences = res.locals.userPreferences ?? { ...DEFAULT_PREFERENCES };
    res.locals.activeTheme = res.locals.activeTheme ?? resolveTheme(res.locals.userPreferences);
    res.locals.themeMode = res.locals.themeMode ??
        (colorLuminance(res.locals.activeTheme.background) > 0.42 ? "light" : "dark");
    res.locals.themeStyle = res.locals.themeStyle ?? themeStyle(res.locals.activeTheme);
    res.locals.csrfToken = res.locals.csrfToken ?? createCsrfToken();
}

function sameOriginRequest(req) {
    const fetchSite = req.get("sec-fetch-site");
    if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) return false;
    const origin = req.get("origin");
    if (!origin) return true;
    try {
        return new URL(origin).origin === `${req.protocol}://${req.get("host")}`;
    } catch {
        return false;
    }
}

function rejectCsrf(res) {
    return res.status(403).render("error", {
        pageTitle: "Request could not be verified",
        message: "Refresh the page and try again."
    });
}

function loadUserContext(req, res, next) {
    try {
        res.locals.currentPath = req.path;
        const token = getCookie(req, SESSION_COOKIE);
        if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
            const tokenHash = createHash("sha256").update(token).digest("hex");
            const row = db.prepare(`
                SELECT users.id, users.username, users.email, users.preferences,
                    users.profile_picture IS NOT NULL AS has_profile_picture,
                    users.email_verified_at IS NOT NULL AS email_verified
                FROM sessions
                JOIN users ON users.id = sessions.user_id
                WHERE sessions.token_hash = ? AND sessions.expires_at > ?
            `).get(tokenHash, Date.now());
            if (row) {
                req.currentUser = {
                    id: row.id,
                    username: row.username,
                    email: row.email,
                    hasProfilePicture: Boolean(row.has_profile_picture),
                    emailVerified: Boolean(row.email_verified),
                    preferences: readPreferences(row.preferences)
                };
                req.sessionTokenHash = tokenHash;
            } else {
                db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
            }
        }

        res.locals.currentUser = req.currentUser || null;
        res.locals.userPreferences = req.currentUser?.preferences || { ...DEFAULT_PREFERENCES };
        res.locals.activeTheme = resolveTheme(res.locals.userPreferences);
        res.locals.themeMode = colorLuminance(res.locals.activeTheme.background) > 0.42 ? "light" : "dark";
        res.locals.themeStyle = themeStyle(res.locals.activeTheme);
        const csrfCookie = getCookie(req, CSRF_COOKIE);
        res.locals.csrfToken = validCsrfValue(csrfCookie) ? csrfCookie : createCsrfToken();
        appendCookie(res, CSRF_COOKIE, res.locals.csrfToken, { httpOnly: true, maxAge: 6 * 60 * 60 });

        if (req.method === "POST") {
            if (req.path === "/profile/picture" && !req.get("x-csrf-token")) {
                // The multipart body is parsed later, so block clear cross-site posts now.
                if (!sameOriginRequest(req)) return rejectCsrf(res);
            } else if (!validCsrfToken(req)) {
                return rejectCsrf(res);
            }
        }
        next();
    } catch (error) {
        next(error);
    }
}

function requireAuth(req, res, next) {
    if (!req.currentUser) {
        return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    next();
}

function startSession(req, res, userId) {
    if (req.sessionTokenHash) {
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.sessionTokenHash);
    }
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const userAgent = typeof req.get("user-agent") === "string" ? req.get("user-agent") : "";
    db.prepare(`
        INSERT INTO sessions (token_hash, user_id, expires_at, created_at, user_agent)
        VALUES (?, ?, ?, ?, ?)
    `).run(tokenHash, userId, expiresAt, now, userAgent.slice(0, 255));
    appendCookie(res, SESSION_COOKIE, token, {
        httpOnly: true,
        maxAge: Math.floor(SESSION_TTL_MS / 1000)
    });
}

function safeReturnPath(value) {
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") ||
        value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) {
        return "/";
    }
    return value;
}

function safeExternalUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "";
    } catch {
        return "";
    }
}

app.use(loadUserContext);

function validId(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

function queryValues(value, allowedValues) {
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values.filter((item) => typeof item === "string" && allowedValues.includes(item)))];
}

function normalizeYear(value) {
    if (typeof value !== "string" || !/^\d{4}$/.test(value)) return "";
    const year = Number(value);
    return year >= 1900 && year <= new Date().getFullYear() ? value : "";
}

function normalizeBrowseFilters(query) {
    const title = typeof query.q === "string" ? query.q.trim().slice(0, 120) : "";
    const requestedRatings = queryValues(query.rating, CONTENT_RATINGS);
    const language = typeof query.language === "string" &&
        LANGUAGES.some((item) => item.code === query.language)
        ? query.language
        : query.language === "" ? "" : "en";
    const requestedTypes = queryValues(query.type, [...Object.keys(MANGA_TYPES), "webtoons"]);
    const types = requestedTypes.includes("webtoons") ||
        (requestedTypes.includes("manhwa") && requestedTypes.includes("manhua"))
        ? ["manhwa", "manhua"]
        : requestedTypes.slice(0, 1);
    const type = types.length > 1 ? "webtoons" : types[0] || "";
    const sort = typeof query.sort === "string" && Object.hasOwn(SORT_OPTIONS, query.sort)
        ? query.sort
        : title ? "relevance" : "followedCount";
    const minChapters = typeof query.minChapters === "string" &&
        /^\d{1,4}$/.test(query.minChapters) &&
        Number(query.minChapters) > 0
        ? query.minChapters
        : "";

    return {
        title,
        ratings: requestedRatings.length ? requestedRatings : DEFAULT_CONTENT_RATINGS,
        type,
        types,
        tags: (Array.isArray(query.tag) ? query.tag : [query.tag])
            .filter((tag) => typeof tag === "string" && validId(tag))
            .slice(0, 10),
        language,
        statuses: queryValues(query.status, STATUSES),
        author: typeof query.author === "string" ? query.author.trim().slice(0, 100) : "",
        yearFrom: normalizeYear(query.yearFrom),
        yearTo: normalizeYear(query.yearTo),
        minChapters,
        sort
    };
}

function selectedTypeFilters(filters) {
    if (Array.isArray(filters?.types) && filters.types.length) return filters.types;
    if (filters?.type === "webtoons") return ["manhwa", "manhua"];
    return filters?.type && Object.hasOwn(MANGA_TYPES, filters.type) ? [filters.type] : [];
}

async function getGenreTags() {
    const { data } = await apiGet("/manga/tag", { cacheTtl: 10 * 60 * 1000 });
    return (data.data || [])
        .filter((tag) => tag.attributes?.group === "genre")
        .map((tag) => ({ id: tag.id, name: localizedText(tag.attributes?.name) }))
        .filter((tag) => tag.name)
        .sort((a, b) => a.name.localeCompare(b.name));
}

async function findAuthorId(name) {
    if (!name) return null;
    const { data } = await apiGet("/author", { params: { name, limit: 10 } });
    const authors = data.data || [];
    const exactMatch = authors.find((author) =>
        author.attributes?.name?.toLocaleLowerCase() === name.toLocaleLowerCase());
    return (exactMatch || authors[0])?.id || null;
}

function mangaQuery({ filters, offset = 0, authorId, limit = PAGE_SIZE } = {}) {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    params.set("includes[]", "cover_art");
    (filters?.ratings || DEFAULT_CONTENT_RATINGS).forEach((rating) =>
        params.append("contentRating[]", rating));
    if (filters?.language) params.set("availableTranslatedLanguage[]", filters.language);
    if (filters?.title) params.set("title", filters.title);
    [...new Set(selectedTypeFilters(filters).flatMap((type) => MANGA_TYPES[type].languages))]
        .forEach((language) => params.append("originalLanguage[]", language));
    (filters?.tags || []).forEach((tag) => params.append("includedTags[]", tag));
    if (filters?.tags?.length) params.set("includedTagsMode", "OR");
    (filters?.statuses || []).forEach((status) => params.append("status[]", status));
    if (filters?.yearFrom && filters.yearFrom === filters.yearTo) {
        params.set("year", filters.yearFrom);
    }
    if (authorId) params.set("authorOrArtist", authorId);
    const sort = filters?.sort || "followedCount";
    params.set(`order[${sort}]`, sort === "title" ? "asc" : "desc");
    return params;
}

function matchesLocalFilters(manga, filters) {
    const year = manga.attributes?.year;
    if (filters.yearFrom && (!year || year < Number(filters.yearFrom))) return false;
    if (filters.yearTo && (!year || year > Number(filters.yearTo))) return false;
    if (filters.minChapters) {
        const latestChapter = Number.parseFloat(manga.attributes?.lastChapter);
        if (!Number.isFinite(latestChapter) || latestChapter < Number(filters.minChapters)) return false;
    }
    return true;
}

function buildBrowseUrl(filters, offset, path) {
    const params = new URLSearchParams();
    if (filters.title) params.set("q", filters.title);
    filters.ratings.forEach((rating) => params.append("rating", rating));
    selectedTypeFilters(filters).forEach((type) => params.append("type", type));
    filters.tags.forEach((tag) => params.append("tag", tag));
    params.set("language", filters.language);
    filters.statuses.forEach((status) => params.append("status", status));
    if (filters.author) params.set("author", filters.author);
    if (filters.yearFrom) params.set("yearFrom", filters.yearFrom);
    if (filters.yearTo) params.set("yearTo", filters.yearTo);
    if (filters.minChapters) params.set("minChapters", filters.minChapters);
    params.set("sort", filters.sort);
    params.set("offset", String(offset));
    return `${path}?${params.toString()}`;
}

async function findManga({ filters, offset = 0, authorId, limit = PAGE_SIZE } = {}) {
    const { data } = await apiGet("/manga", {
        params: mangaQuery({ filters, offset, authorId, limit })
    });
    const results = data.data || [];
    return {
        manga: results.filter((manga) => matchesLocalFilters(manga, filters)).map(toManga),
        candidateCount: results.length,
        total: data.total || 0
    };
}

async function findChapters(mangaId) {
    const params = new URLSearchParams();
    params.set("limit", "100");
    params.set("translatedLanguage[]", "en");
    params.set("order[chapter]", "desc");
    params.set("includes[]", "scanlation_group");
    const { data } = await apiGet(`/manga/${mangaId}/feed`, { params });
    return sortChapters(data.data || []);
}

app.get("/image/covers/:mangaId/:fileName", limitPublicRoute("cover", COVER_RATE_WINDOW_MS, COVER_RATE_MAX), async (req, res) => {
    const { mangaId, fileName } = req.params;
    if (!validId(mangaId) || !/^[a-f0-9-]+\.(?:jpe?g|png|webp)$/i.test(fileName)) {
        return res.sendStatus(404);
    }

    const extension = fileName.split(".").pop().toLowerCase();
    const cacheName = `${mangaId.toLowerCase()}-${fileName.toLowerCase()}`;
    const cached = coverCache.get(cacheName);
    if (cached) {
        return res.set("Content-Type", COVER_TYPES[extension])
            .set("Cache-Control", "public, max-age=86400")
            .send(cached);
    }

    try {
        const upstream = await axios.get(
            `${COVER_BASE_URL}/${mangaId}/${encodeURIComponent(fileName)}`,
            {
                responseType: "arraybuffer",
                timeout: 12000,
                maxContentLength: 8 * 1024 * 1024,
                headers: { "User-Agent": "MangaVerse/1.0 (MangaDex API reader)" }
            }
        );
        const image = Buffer.from(upstream.data);
        const expectedType = COVER_TYPES[extension];
        if (!expectedType || getProfilePictureType(image) !== expectedType) {
            return res.status(502).type("text/plain").send("MangaDex did not return an image.");
        }

        coverCache.set(cacheName, image);
        res.set("Content-Type", expectedType);
        res.set("Cache-Control", "public, max-age=86400");
        res.send(image);
    } catch (error) {
        console.error("MangaDex cover image request failed:", error.message);
        res.status(error.response?.status || 502).type("text/plain").send("Cover image unavailable.");
    }
});

async function renderBrowsePage(req, res, browsePage, path) {
    const filters = normalizeBrowseFilters(req.query);
    const requestedOffset = Number.parseInt(req.query.offset, 10);
    const offset = Number.isFinite(requestedOffset)
        ? Math.min(10000, Math.max(0, Math.floor(requestedOffset / PAGE_SIZE) * PAGE_SIZE))
        : 0;

    try {
        const genreTags = browsePage || filters.tags.length ? await getGenreTags() : [];
        const knownTags = new Set(genreTags.map((tag) => tag.id));
        if (browsePage || filters.tags.length) {
            filters.tags = filters.tags.filter((tag) => knownTags.has(tag));
        }
        const authorId = filters.author ? await findAuthorId(filters.author) : null;
        const results = filters.author && !authorId
            ? { manga: [], candidateCount: 0, total: 0 }
            : await findManga({ filters, offset, authorId });
        let trending = [];
        if (!browsePage && !filters.title) {
            const trendingResults = filters.sort === "followedCount"
                ? results
                : await findManga({
                    filters: { ...filters, sort: "followedCount" },
                    limit: TRENDING_SIZE
                });
            trending = trendingResults.manga.slice(0, TRENDING_SIZE);
        }
        const hasYearRange = Boolean(
            (filters.yearFrom || filters.yearTo) && filters.yearFrom !== filters.yearTo
        );
        const localFilterActive = Boolean(hasYearRange || filters.minChapters);
        const hasCustomRatings = filters.ratings.length !== DEFAULT_CONTENT_RATINGS.length ||
            filters.ratings.some((rating) => !DEFAULT_CONTENT_RATINGS.includes(rating));
        const activeFilterCount = [
            filters.type,
            hasCustomRatings,
            filters.tags.length,
            filters.language,
            filters.statuses.length,
            filters.author,
            filters.yearFrom,
            filters.yearTo,
            filters.minChapters
        ].filter(Boolean).length;
        const filtersOpen = activeFilterCount > 0;
        res.render(browsePage ? "browse" : "home", {
            pageTitle: filters.title ? `Search: ${filters.title}` : "Browse manga",
            manga: results.manga,
            query: filters.title,
            browsePage,
            filtersOpen,
            activeFilterCount,
            trending,
            offset,
            total: results.total,
            candidateCount: results.candidateCount,
            sort: filters.sort,
            filters,
            genreTags,
            languages: LANGUAGES,
            mangaTypes: MANGA_TYPES,
            sortOptions: SORT_OPTIONS,
            localFilterActive,
            previousUrl: offset > 0
                ? buildBrowseUrl(filters, Math.max(0, offset - PAGE_SIZE), path)
                : "",
            nextUrl: offset + results.candidateCount < results.total
                ? buildBrowseUrl(filters, offset + PAGE_SIZE, path)
                : ""
        });
    } catch (error) {
        renderError(res, error);
    }
}

const publicPageLimit = limitPublicRoute("public-page", PUBLIC_PAGE_RATE_WINDOW_MS, PUBLIC_PAGE_RATE_MAX);
const publicApiLimit = limitPublicRoute("public-api", PUBLIC_API_RATE_WINDOW_MS, PUBLIC_API_RATE_MAX);
app.get("/", publicPageLimit, async (req, res) => renderBrowsePage(req, res, false, "/"));
app.get("/browse", publicPageLimit, async (req, res) => renderBrowsePage(req, res, true, "/browse"));
app.get("/search", (req, res) => {
    res.redirect(301, `/browse${req.originalUrl.slice("/search".length)}`);
});

app.get("/random", publicPageLimit, async (req, res) => {
    try {
        const params = new URLSearchParams();
        DEFAULT_CONTENT_RATINGS.forEach((rating) => params.append("contentRating[]", rating));
        const { data } = await apiGet("/manga/random", { params, cacheTtl: 0 });
        const mangaId = data.data?.id;
        if (!validId(mangaId)) throw new Error("MangaDex returned an invalid random title.");
        res.redirect(`/title/${mangaId}`);
    } catch (error) {
        renderError(res, error);
    }
});

app.get("/register", (req, res) => {
    if (req.currentUser) return res.redirect("/");
    res.render("register", {
        pageTitle: "Create account",
        error: "",
        username: "",
        email: "",
        next: safeReturnPath(req.query.next)
    });
});

app.post("/register", async (req, res) => {
    if (req.currentUser) return res.redirect("/");
    const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const passwordConfirmation = typeof req.body.passwordConfirmation === "string"
        ? req.body.passwordConfirmation
        : "";
    const next = safeReturnPath(req.body.next);
    const renderRegistrationError = (message, status = 400) => res.status(status).render("register", {
        pageTitle: "Create account",
        error: message,
        username,
        email,
        next
    });

    const registerIp = requestIp(req);
    const registerLimit = rateLimitStatus("register-ip", registerIp, REGISTER_RATE_WINDOW_MS, REGISTER_MAX_PER_IP);
    if (registerLimit.limited) {
        res.set("Retry-After", String(registerLimit.retryAfter));
        return renderRegistrationError("Too many accounts have been created from this connection. Please wait and try again.", 429);
    }

    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
        return renderRegistrationError("Use 3–24 letters, numbers, or underscores for your username.");
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return renderRegistrationError("Enter a valid email address.");
    }
    if (password.length < 8 || password.length > 128) {
        return renderRegistrationError("Your password must be between 8 and 128 characters.");
    }
    if (password !== passwordConfirmation) {
        return renderRegistrationError("The passwords do not match.");
    }

    const { salt, hash } = await hashPassword(password);
    const existing = db.prepare(
        "SELECT id FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE"
    ).get(username, email);
    if (existing) return renderRegistrationError("That username or email is already registered.", 409);

    const result = db.prepare(`
        INSERT INTO users (username, email, password_salt, password_hash, preferences, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(
        username,
        email,
        salt,
        hash,
        JSON.stringify(DEFAULT_PREFERENCES),
        new Date().toISOString()
    );
    const userId = Number(result.lastInsertRowid);
    recordRateLimit("register-ip", registerIp);
    startSession(req, res, userId);
    let mailer = null;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Verification email configuration is invalid:", error.message);
    }
    if (mailer) {
        const verifyToken = createEmailVerificationToken(userId, email, "signup");
        try {
            await sendVerificationEmail(mailer, {
                email, username, token: verifyToken, purpose: "signup", baseUrl: publicBaseUrl(req)
            });
        } catch (error) {
            console.error("Verification email delivery failed:", error.message);
        }
    }
    res.redirect(next);
});

app.get("/login", (req, res) => {
    if (req.currentUser) return res.redirect("/");
    res.render("login", {
        pageTitle: "Sign in",
        error: "",
        identifier: "",
        reset: req.query.reset === "1",
        verified: req.query.verified === "1",
        deleted: req.query.deleted === "1",
        next: safeReturnPath(req.query.next)
    });
});

app.post("/login", async (req, res) => {
    if (req.currentUser) return res.redirect("/");
    const identifier = typeof req.body.identifier === "string" ? req.body.identifier.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const next = safeReturnPath(req.body.next);
    const ip = requestIp(req);
    const identifierKey = identifier.toLocaleLowerCase().slice(0, 254);
    const ipLimit = rateLimitStatus("login-ip", ip, LOGIN_RATE_WINDOW_MS, LOGIN_RATE_MAX_PER_IP);
    const identifierLimit = identifierKey
        ? rateLimitStatus("login-identifier", identifierKey, LOGIN_RATE_WINDOW_MS, LOGIN_RATE_MAX_PER_IDENTIFIER)
        : { limited: false, retryAfter: 0 };
    if (ipLimit.limited || identifierLimit.limited) {
        res.set("Retry-After", String(Math.max(ipLimit.retryAfter, identifierLimit.retryAfter)));
        return res.status(429).render("login", {
            pageTitle: "Sign in",
            error: "Too many sign-in attempts. Please wait a few minutes and try again.",
            identifier,
            reset: false,
            verified: false,
            deleted: false,
            next
        });
    }

    const user = db.prepare(`
        SELECT id, password_salt, password_hash
        FROM users
        WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE
    `).get(identifier, identifier);
    if (!await passwordMatches(password, user)) {
        recordRateLimit("login-ip", ip);
        if (identifierKey) recordRateLimit("login-identifier", identifierKey);
        return res.status(401).render("login", {
            pageTitle: "Sign in",
            error: "The username/email or password is incorrect.",
            identifier,
            reset: false,
            verified: false,
            deleted: false,
            next
        });
    }

    if (identifierKey) clearRateLimit("login-identifier", identifierKey);
    startSession(req, res, user.id);
    res.redirect(next);
});

app.post("/logout", (req, res) => {
    if (req.sessionTokenHash) {
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.sessionTokenHash);
    }
    appendCookie(res, SESSION_COOKIE, "", { httpOnly: true, maxAge: 0 });
    res.redirect("/");
});

app.get("/contact", (req, res) => {
    res.render("contact", {
        pageTitle: "Contact us",
        email: req.currentUser?.email || "",
        subject: "",
        message: "",
        error: "",
        sent: false,
        contactToken: createContactToken()
    });
});

app.post("/contact", async (req, res) => {
    const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
    const subject = typeof req.body.subject === "string" ? req.body.subject.trim() : "";
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    const submittedIssuedAt = contactFormIssuedAt(req.body.contactToken);
    const contactToken = submittedIssuedAt !== null ? req.body.contactToken : createContactToken();
    const pageData = {
        pageTitle: "Contact us", email, subject, message, error: "", sent: false, contactToken
    };

    if (typeof req.body.website === "string" && req.body.website.trim()) {
        console.warn("Contact form honeypot was filled. Message was not sent.");
        return res.render("contact", {
            ...pageData, email: "", subject: "", message: "", sent: true, contactToken: createContactToken()
        });
    }

    const now = Date.now();
    if (submittedIssuedAt === null || now - submittedIssuedAt > CONTACT_FORM_MAX_AGE_MS) {
        return res.status(400).render("contact", {
            ...pageData,
            contactToken: createContactToken(),
            error: "This form has expired. Please wait a few seconds and click Send again."
        });
    }
    if (now - submittedIssuedAt < CONTACT_FORM_MIN_AGE_MS) {
        return res.status(400).render("contact", {
            ...pageData,
            error: "Please wait a few seconds before sending your message."
        });
    }

    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        subject.length < 1 || subject.length > 120 || /[\r\n]/.test(subject) ||
        message.length < 1 || message.length > 1000) {
        return res.status(400).render("contact", {
            ...pageData,
            error: "Enter a valid email, a subject, and a message of up to 1,000 characters."
        });
    }

    let mailer;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Contact email configuration is invalid:", error.message);
        return res.status(503).render("contact", {
            ...pageData,
            error: "Contact messages are unavailable because the email settings are incomplete."
        });
    }
    if (!mailer) {
        return res.status(503).render("contact", {
            ...pageData,
            error: "Contact messages are not configured yet. Please try again later."
        });
    }

    const rateLimit = checkContactRateLimit(req);
    if (!rateLimit.allowed) {
        res.set("Retry-After", String(rateLimit.retryAfter));
        return res.status(429).render("contact", {
            ...pageData,
            error: "Too many messages have been sent recently. Please wait a few minutes and try again."
        });
    }

    try {
        await mailer.transporter.sendMail({
            from: mailer.from,
            to: CONTACT_EMAIL,
            replyTo: email,
            subject: `MangaVerse contact: ${subject}`,
            text: `From: ${email}\n\n${message}`
        });
    } catch (error) {
        console.error("Contact message delivery failed:", error.message);
        return res.status(502).render("contact", {
            ...pageData,
            error: "Your message could not be sent right now. Please try again later."
        });
    }

    res.render("contact", {
        ...pageData, email: "", subject: "", message: "", sent: true, contactToken: createContactToken()
    });
});

app.get("/verify-email/:token", async (req, res) => {
    const token = req.params.token;
    const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(token)
        ? createHash("sha256").update(token).digest("hex")
        : "";
    const record = tokenHash ? db.prepare(`
        SELECT user_id, email, purpose FROM email_verification_tokens
        WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash, Date.now()) : null;
    const renderVerifyError = (status, message) => res.status(status).render("error", {
        pageTitle: "Email could not be verified",
        message
    });
    if (!record || !["signup", "change"].includes(record.purpose)) {
        return renderVerifyError(400, "This verification link is invalid or has expired.");
    }
    const user = db.prepare("SELECT id, username, email FROM users WHERE id = ?").get(record.user_id);
    if (!user) return renderVerifyError(400, "This verification link is invalid or has expired.");

    if (record.purpose === "signup") {
        if (user.email.toLocaleLowerCase() !== record.email.toLocaleLowerCase()) {
            return renderVerifyError(409, "This email address no longer matches your account.");
        }
        db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?")
            .run(new Date().toISOString(), user.id);
    } else {
        const taken = db.prepare(
            "SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?"
        ).get(record.email, user.id);
        if (taken) return renderVerifyError(409, "That email address is already in use by another account.");
        db.prepare("UPDATE users SET email = ?, email_verified_at = ? WHERE id = ?")
            .run(record.email.toLowerCase(), new Date().toISOString(), user.id);
    }
    db.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(user.id);
    if (record.purpose === "change") {
        await sendSecurityNotice({
            to: user.email,
            username: user.username,
            subject: "Your MangaVerse email address was changed",
            lines: [
                `Your MangaVerse email address was changed from ${user.email} to ${record.email.toLowerCase()}.`,
                "Sign in with the new address from now on."
            ],
            baseUrl: publicBaseUrl(req)
        });
    }
    if (req.currentUser?.id === user.id) return res.redirect("/profile?verified=1");
    res.redirect("/login?verified=1");
});

app.post("/verify-email/resend", requireAuth, async (req, res) => {
    const pendingEmail = getPendingEmail(req.currentUser.id);
    if (req.currentUser.emailVerified && !pendingEmail) return res.redirect("/profile");
    const limit = rateLimitStatus("verify-resend", String(req.currentUser.id), VERIFY_EMAIL_RESEND_WINDOW_MS, VERIFY_EMAIL_RESEND_MAX);
    if (limit.limited) {
        res.set("Retry-After", String(limit.retryAfter));
        return res.redirect("/profile?verificationError=limit");
    }
    let mailer;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Verification email configuration is invalid:", error.message);
        return res.redirect("/profile?verificationError=config");
    }
    if (!mailer) return res.redirect("/profile?verificationError=config");

    recordRateLimit("verify-resend", String(req.currentUser.id));
    const email = pendingEmail || req.currentUser.email;
    const purpose = pendingEmail ? "change" : "signup";
    const token = createEmailVerificationToken(req.currentUser.id, email, purpose);
    try {
        await sendVerificationEmail(mailer, {
            email,
            username: req.currentUser.username,
            token,
            purpose,
            baseUrl: publicBaseUrl(req)
        });
    } catch (error) {
        db.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(req.currentUser.id);
        console.error("Verification email delivery failed:", error.message);
        return res.redirect("/profile?verificationError=send");
    }
    res.redirect("/profile?verificationSent=1");
});

app.get("/api/sync", requireApiAuth, (req, res) => {
    const row = db.prepare("SELECT state, updated_at FROM sync_state WHERE user_id = ?").get(req.currentUser.id);
    let state = null;
    let version = 0;
    if (row) {
        version = row.updated_at;
        try {
            state = JSON.parse(row.state);
        } catch (error) {
            console.error("Saved sync state could not be read:", error.message);
        }
    }
    res.set("Cache-Control", "private, no-store").json({ state, version });
});

app.post("/api/sync", requireApiAuth, (req, res) => {
    const syncLimit = rateLimitStatus(
        "sync-write", String(req.currentUser.id), SYNC_WRITE_RATE_WINDOW_MS, SYNC_WRITE_MAX
    );
    if (syncLimit.limited) {
        res.set("Retry-After", String(syncLimit.retryAfter));
        return res.status(429).set("Cache-Control", "private, no-store")
            .json({ error: "Too many sync saves. Please try again later." });
    }
    recordRateLimit("sync-write", String(req.currentUser.id));

    const submittedVersion = req.body?.version;
    if (!Number.isInteger(submittedVersion) || submittedVersion < 0) {
        return res.status(400).json({ error: "The sync data is invalid." });
    }
    let state;
    try {
        state = sanitizeSyncState(req.body?.state);
    } catch (error) {
        return res.status(400).json({ error: "The sync data is invalid." });
    }

    const stored = db.prepare("SELECT state, updated_at FROM sync_state WHERE user_id = ?").get(req.currentUser.id);
    const currentVersion = stored ? stored.updated_at : 0;
    if (submittedVersion !== currentVersion) {
        let currentState = null;
        if (stored) {
            try {
                currentState = JSON.parse(stored.state);
            } catch (error) {
                console.error("Saved sync state could not be read:", error.message);
            }
        }
        return res.status(409).set("Cache-Control", "private, no-store").json({
            error: "Your account data changed in another browser. Reload the page to get the latest data.",
            state: currentState,
            version: currentVersion
        });
    }

    const newVersion = Math.max(Date.now(), currentVersion + 1);
    db.prepare(`
        INSERT INTO sync_state (user_id, state, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
    `).run(req.currentUser.id, JSON.stringify(state), newVersion);
    res.set("Cache-Control", "private, no-store").json({ ok: true, version: newVersion });
});

app.get("/forgot-password", (req, res) => {
    res.render("forgot-password", {
        pageTitle: "Forgot password",
        error: "",
        sent: false
    });
});

app.post("/forgot-password", async (req, res) => {
    const startedAt = Date.now();
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const ip = requestIp(req);
    const ipLimit = rateLimitStatus("forgot-ip", ip, FORGOT_PASSWORD_RATE_WINDOW_MS, FORGOT_PASSWORD_MAX_PER_IP);
    if (ipLimit.limited) {
        res.set("Retry-After", String(ipLimit.retryAfter));
        return res.status(429).render("forgot-password", {
            pageTitle: "Forgot password",
            error: "Too many reset requests. Please wait a few minutes and try again.",
            sent: false
        });
    }
    recordRateLimit("forgot-ip", ip);
    let mailer;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Password reset email configuration is invalid:", error.message);
        return res.status(503).render("forgot-password", {
            pageTitle: "Forgot password",
            error: "Password recovery is not available because the email settings are incomplete.",
            sent: false
        });
    }
    if (!mailer) {
        return res.status(503).render("forgot-password", {
            pageTitle: "Forgot password",
            error: "Password recovery is not configured yet. Please contact the site administrator.",
            sent: false
        });
    }

    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const user = validEmail
        ? db.prepare("SELECT id, username, email FROM users WHERE email = ? COLLATE NOCASE").get(email)
        : null;
    const emailLimit = validEmail
        ? rateLimitStatus("forgot-email", email, FORGOT_PASSWORD_RATE_WINDOW_MS, FORGOT_PASSWORD_MAX_PER_EMAIL)
        : { limited: true };
    if (user && !emailLimit.limited) {
        recordRateLimit("forgot-email", email);
        const now = Date.now();
        const recentRequest = db.prepare(`
            SELECT 1 FROM password_reset_tokens
            WHERE user_id = ? AND created_at > ?
            LIMIT 1
        `).get(user.id, now - 5 * 60 * 1000);
        if (!recentRequest) {
            db.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(user.id);
            const token = randomBytes(32).toString("base64url");
            const tokenHash = createHash("sha256").update(token).digest("hex");
            db.prepare(`
                INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at)
                VALUES (?, ?, ?, ?)
            `).run(tokenHash, user.id, now + PASSWORD_RESET_TTL_MS, now);
            const resetUrl = publicLink(req, `/reset-password/${token}`);
            try {
                await mailer.transporter.sendMail({
                    from: mailer.from,
                    to: user.email,
                    subject: "Reset your MangaVerse password",
                    text: `Hello ${user.username},\n\nUse this link within one hour to reset your password:\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`
                });
            } catch (error) {
                db.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
                console.error("Password reset email delivery failed:", error.message);
            }
        }
    }

    // Keep the reply time close for known and unknown email addresses.
    await waitForMinimumTime(startedAt, FORGOT_PASSWORD_MIN_RESPONSE_MS);
    res.render("forgot-password", {
        pageTitle: "Forgot password",
        error: "",
        sent: true
    });
});

app.get("/reset-password/:token", (req, res) => {
    const token = req.params.token;
    const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(token)
        ? createHash("sha256").update(token).digest("hex")
        : "";
    const valid = tokenHash && db.prepare(`
        SELECT 1 FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash, Date.now());
    if (!valid) {
        return res.status(400).render("reset-password", {
            pageTitle: "Reset password",
            token: "",
            error: "This password reset link is invalid or has expired.",
            expired: true
        });
    }
    res.render("reset-password", {
        pageTitle: "Reset password",
        token,
        error: "",
        expired: false
    });
});

app.post("/reset-password/:token", async (req, res) => {
    const token = req.params.token;
    const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(token)
        ? createHash("sha256").update(token).digest("hex")
        : "";
    const reset = tokenHash ? db.prepare(`
        SELECT user_id FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash, Date.now()) : null;
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const confirmation = typeof req.body.passwordConfirmation === "string"
        ? req.body.passwordConfirmation
        : "";
    const renderResetError = (message) => res.status(400).render("reset-password", {
        pageTitle: "Reset password",
        token: reset ? token : "",
        error: message,
        expired: !reset
    });
    if (!reset) return renderResetError("This password reset link is invalid or has expired.");
    if (password.length < 8 || password.length > 128) {
        return renderResetError("Your password must be between 8 and 128 characters.");
    }
    if (password !== confirmation) return renderResetError("The passwords do not match.");

    const { salt, hash } = await hashPassword(password);
    db.exec("BEGIN IMMEDIATE");
    try {
        const stillValid = db.prepare(`
            SELECT user_id FROM password_reset_tokens WHERE token_hash = ? AND expires_at > ?
        `).get(tokenHash, Date.now());
        if (!stillValid) {
            db.exec("ROLLBACK");
            return renderResetError("This password reset link has already been used or has expired.");
        }
        db.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
            .run(salt, hash, reset.user_id);
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(reset.user_id);
        db.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").run(reset.user_id);
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }

    const resetUser = db.prepare("SELECT username, email FROM users WHERE id = ?").get(reset.user_id);
    if (resetUser) {
        await sendSecurityNotice({
            to: resetUser.email,
            username: resetUser.username,
            subject: "Your MangaVerse password was reset",
            lines: ["Your MangaVerse password was reset and all signed-in devices were signed out."],
            baseUrl: publicBaseUrl(req)
        });
    }

    appendCookie(res, SESSION_COOKIE, "", { httpOnly: true, maxAge: 0 });
    res.redirect("/login?reset=1");
});

app.get("/settings", requireAuth, (req, res) => {
    res.render("settings", {
        pageTitle: "Settings",
        preferences: req.currentUser.preferences,
        bookmarkFolders: DEFAULT_BOOKMARK_FOLDERS,
        saved: req.query.saved === "1"
    });
});

app.post("/settings", requireAuth, (req, res) => {
    const settingsPage = {
        pageTitle: "Settings",
        preferences: req.currentUser.preferences,
        bookmarkFolders: DEFAULT_BOOKMARK_FOLDERS,
        saved: false
    };
    const readerWidth = typeof req.body.readerWidth === "string" ? req.body.readerWidth : "";
    if (!["wide", "medium", "fit"].includes(readerWidth)) {
        return res.status(400).render("settings", {
            ...settingsPage,
            error: "Choose a valid reader page width."
        });
    }

    const submittedFolderIds = req.body.notificationFolderIds;
    const folderIds = submittedFolderIds === undefined
        ? []
        : Array.isArray(submittedFolderIds) ? submittedFolderIds : [submittedFolderIds];
    const submittedEnabledFolders = req.body.notificationFolders;
    const enabledFolders = submittedEnabledFolders === undefined
        ? []
        : Array.isArray(submittedEnabledFolders) ? submittedEnabledFolders : [submittedEnabledFolders];
    if (!validNotificationFolderIds(folderIds) ||
        !validNotificationFolderIds(enabledFolders) ||
        !DEFAULT_BOOKMARK_FOLDERS.every((folder) => folderIds.includes(folder.id)) ||
        enabledFolders.some((id) => !folderIds.includes(id))) {
        return res.status(400).render("settings", {
            ...settingsPage,
            error: "Choose valid bookmark folders for chapter notifications."
        });
    }
    const enabledFolderIds = new Set(enabledFolders);
    const mutedNotificationFolders = folderIds.filter((id) => !enabledFolderIds.has(id));

    const preferences = {
        ...req.currentUser.preferences,
        showTrending: req.body.showTrending === "on",
        showContinueReading: req.body.showContinueReading === "on",
        showBookmarkedUpdates: req.body.showBookmarkedUpdates === "on",
        mutedNotificationFolders,
        readerWidth
    };
    db.prepare("UPDATE users SET preferences = ? WHERE id = ?")
        .run(JSON.stringify(preferences), req.currentUser.id);
    res.redirect("/settings?saved=1");
});

function themePageLocals(req, overrides = {}) {
    return {
        pageTitle: "Themes",
        preferences: req.currentUser.preferences,
        themes: THEMES,
        customThemes: req.currentUser.preferences.customThemes,
        customThemeDraft: {
            id: "",
            name: "",
            background: "#101115",
            surface: "#181a20",
            accent: "#c5f467"
        },
        saved: req.query.saved === "1",
        customSaved: req.query.custom === "1",
        customDeleted: req.query.deleted === "1",
        ...overrides
    };
}

app.get("/settings/themes", requireAuth, (req, res) => {
    res.render("themes", themePageLocals(req));
});

app.post("/settings/themes", requireAuth, (req, res) => {
    const theme = typeof req.body.theme === "string" ? req.body.theme : "";
    const preferences = req.currentUser.preferences;
    if (!THEMES.some((option) => option.id === theme) &&
        !preferences.customThemes.some((option) => option.id === theme)) {
        return res.status(400).render("themes", themePageLocals(req, {
            saved: false,
            error: "Choose one of the available themes."
        }));
    }

    db.prepare("UPDATE users SET preferences = ? WHERE id = ?")
        .run(JSON.stringify({ ...preferences, theme }), req.currentUser.id);
    res.redirect("/settings/themes?saved=1");
});

app.post("/settings/themes/custom", requireAuth, (req, res) => {
    const id = typeof req.body.id === "string" ? req.body.id.trim() : "";
    const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
    const background = typeof req.body.background === "string" ? req.body.background : "";
    const surface = typeof req.body.surface === "string" ? req.body.surface : "";
    const accent = typeof req.body.accent === "string" ? req.body.accent : "";
    const customThemeDraft = {
        id,
        name,
        background: isHexColor(background) ? background.toLowerCase() : "#101115",
        surface: isHexColor(surface) ? surface.toLowerCase() : "#181a20",
        accent: isHexColor(accent) ? accent.toLowerCase() : "#c5f467"
    };
    const renderError = (message) => res.status(400).render("themes", themePageLocals(req, {
        saved: false,
        customSaved: false,
        error: message,
        customThemeDraft
    }));
    const preferences = req.currentUser.preferences;
    const existing = id ? preferences.customThemes.find((theme) => theme.id === id) : null;

    if (id && (!/^custom-[a-f0-9]{24}$/.test(id) || !existing)) {
        return renderError("That custom theme could not be found.");
    }
    if (name.length < 1 || name.length > 32) {
        return renderError("Theme names must be between 1 and 32 characters.");
    }
    if (!isHexColor(background) || !isHexColor(surface) || !isHexColor(accent)) {
        return renderError("Choose valid colors for the background, surface, and accent.");
    }
    if ([...THEMES, ...preferences.customThemes.filter((theme) => theme.id !== id)]
        .some((theme) => theme.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        return renderError("A theme with that name already exists.");
    }
    if (!id && preferences.customThemes.length >= MAX_CUSTOM_THEMES) {
        return renderError(`You can save up to ${MAX_CUSTOM_THEMES} custom themes.`);
    }

    const theme = {
        id: existing?.id || `custom-${randomBytes(12).toString("hex")}`,
        name,
        background: background.toLowerCase(),
        surface: surface.toLowerCase(),
        accent: accent.toLowerCase()
    };
    const customThemes = existing
        ? preferences.customThemes.map((savedTheme) => savedTheme.id === id ? theme : savedTheme)
        : [...preferences.customThemes, theme];
    db.prepare("UPDATE users SET preferences = ? WHERE id = ?")
        .run(JSON.stringify({
            ...preferences,
            customThemes,
            theme: existing ? preferences.theme : theme.id
        }), req.currentUser.id);
    res.redirect("/settings/themes?custom=1");
});

app.post("/settings/themes/custom/:id/delete", requireAuth, (req, res) => {
    const preferences = req.currentUser.preferences;
    if (!/^custom-[a-f0-9]{24}$/.test(req.params.id) ||
        !preferences.customThemes.some((theme) => theme.id === req.params.id)) {
        return res.status(404).render("error", {
            pageTitle: "Theme not found",
            message: "That custom theme could not be found."
        });
    }

    const nextPreferences = {
        ...preferences,
        customThemes: preferences.customThemes.filter((theme) => theme.id !== req.params.id),
        theme: preferences.theme === req.params.id ? DEFAULT_PREFERENCES.theme : preferences.theme
    };
    db.prepare("UPDATE users SET preferences = ? WHERE id = ?")
        .run(JSON.stringify(nextPreferences), req.currentUser.id);
    res.redirect("/settings/themes?deleted=1");
});

app.get("/settings/sessions", requireAuth, (req, res) => {
    const sessions = db.prepare(`
        SELECT token_hash, created_at, expires_at, user_agent
        FROM sessions
        WHERE user_id = ? AND expires_at > ?
        ORDER BY created_at DESC
    `).all(req.currentUser.id, Date.now());
    res.render("sessions", {
        pageTitle: "Active sessions",
        signedOut: req.query.signedOut === "1",
        sessions: sessions.map((session) => ({
            current: session.token_hash === req.sessionTokenHash,
            createdAt: session.created_at,
            expiresAt: session.expires_at,
            userAgent: session.user_agent || "Unknown browser"
        }))
    });
});

app.post("/settings/sessions/sign-out-others", requireAuth, (req, res) => {
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(req.currentUser.id, req.sessionTokenHash);
    res.redirect("/settings/sessions?signedOut=1");
});

const VERIFICATION_ERROR_MESSAGES = {
    limit: "Too many verification emails have been requested. Please wait a few minutes and try again.",
    config: "Email delivery is not configured yet. Please try again later.",
    send: "The verification email could not be sent. Please try again later."
};

function profilePageLocals(req, overrides = {}) {
    return {
        pageTitle: "Profile",
        saved: req.query.saved === "1",
        passwordSaved: req.query.password === "1",
        pictureSaved: req.query.picture === "1",
        pictureRemoved: req.query.pictureRemoved === "1",
        verified: req.query.verified === "1",
        verificationSent: req.query.verificationSent === "1",
        verificationError: VERIFICATION_ERROR_MESSAGES[req.query.verificationError] || "",
        emailPending: req.query.emailPending === "1",
        emailVerified: req.currentUser.emailVerified,
        pendingEmail: getPendingEmail(req.currentUser.id),
        profileError: "",
        passwordError: "",
        pictureError: "",
        deleteError: "",
        username: req.currentUser.username,
        email: req.currentUser.email,
        ...overrides
    };
}

app.get("/profile", requireAuth, (req, res) => {
    res.render("profile", profilePageLocals(req));
});

app.post("/profile", requireAuth, async (req, res) => {
    const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
    const renderProfileError = (message, status = 400) => res.status(status).render("profile", profilePageLocals(req, {
        saved: false,
        passwordSaved: false,
        profileError: message,
        username,
        email
    }));

    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
        return renderProfileError("Use 3–24 letters, numbers, or underscores for your username.");
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return renderProfileError("Enter a valid email address.");
    }

    const attemptLimit = passwordCheckLimit(req);
    if (attemptLimit.limited) {
        res.set("Retry-After", String(attemptLimit.retryAfter));
        return renderProfileError("Too many incorrect password attempts. Please wait a few minutes and try again.", 429);
    }
    const user = db.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?")
        .get(req.currentUser.id);
    if (!await passwordMatches(currentPassword, user)) {
        recordPasswordFailure(req);
        return renderProfileError("Your current password is incorrect.", 401);
    }
    clearPasswordFailures(req);

    const existing = db.prepare(`
        SELECT id FROM users
        WHERE (username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE) AND id != ?
    `).get(username, email, req.currentUser.id);
    if (existing) return renderProfileError("That username or email is already in use.", 409);

    if (email === req.currentUser.email.toLocaleLowerCase()) {
        db.prepare("UPDATE users SET username = ? WHERE id = ?")
            .run(username, req.currentUser.id);
        return res.redirect("/profile?saved=1");
    }

    let mailer;
    try {
        mailer = getSmtpMailer();
    } catch (error) {
        console.error("Email change verification configuration is invalid:", error.message);
        return renderProfileError("Email delivery is not configured correctly, so your email address cannot be changed.", 503);
    }
    if (!mailer) {
        return renderProfileError("Email delivery is not configured yet, so your email address cannot be changed.", 503);
    }

    const emailLimit = rateLimitStatus(
        "profile-email", String(req.currentUser.id), PROFILE_EMAIL_RATE_WINDOW_MS, PROFILE_EMAIL_MAX
    );
    if (emailLimit.limited) {
        res.set("Retry-After", String(emailLimit.retryAfter));
        return renderProfileError("Too many email change requests. Please wait and try again.", 429);
    }
    recordRateLimit("profile-email", String(req.currentUser.id));
    const verifyToken = createEmailVerificationToken(req.currentUser.id, email, "change");
    try {
        await sendVerificationEmail(mailer, {
            email, username, token: verifyToken, purpose: "change", baseUrl: publicBaseUrl(req)
        });
    } catch (error) {
        db.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(req.currentUser.id);
        console.error("Email change verification delivery failed:", error.message);
        return renderProfileError("The confirmation email could not be sent. Please try again later.", 502);
    }
    db.prepare("UPDATE users SET username = ? WHERE id = ?")
        .run(username, req.currentUser.id);
    res.redirect("/profile?emailPending=1");
});

app.post("/profile/delete", requireAuth, async (req, res) => {
    const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
    const confirmed = req.body.confirmDelete === "on" || req.body.confirmDelete === "1";
    const renderDeleteError = (message, status = 400) => res.status(status).render("profile", profilePageLocals(req, {
        saved: false,
        passwordSaved: false,
        deleteError: message
    }));

    if (!confirmed) {
        return renderDeleteError("Tick the box to confirm that you want to delete your account.");
    }
    const attemptLimit = passwordCheckLimit(req);
    if (attemptLimit.limited) {
        res.set("Retry-After", String(attemptLimit.retryAfter));
        return renderDeleteError("Too many incorrect password attempts. Please wait a few minutes and try again.", 429);
    }
    const user = db.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?")
        .get(req.currentUser.id);
    if (!await passwordMatches(currentPassword, user)) {
        recordPasswordFailure(req);
        return renderDeleteError("Your current password is incorrect.", 401);
    }
    clearPasswordFailures(req);

    db.prepare("DELETE FROM users WHERE id = ?").run(req.currentUser.id);
    appendCookie(res, SESSION_COOKIE, "", { httpOnly: true, maxAge: 0 });
    res.redirect("/login?deleted=1");
});

app.get("/profile/picture", requireAuth, (req, res) => {
    const picture = db.prepare(`
        SELECT profile_picture, profile_picture_type FROM users WHERE id = ?
    `).get(req.currentUser.id);
    if (!picture?.profile_picture || !picture.profile_picture_type) return res.sendStatus(404);
    res.set("Content-Type", picture.profile_picture_type)
        .set("Cache-Control", "private, no-store")
        .set("X-Content-Type-Options", "nosniff")
        .send(Buffer.from(picture.profile_picture));
});

app.post("/profile/picture", requireAuth, (req, res, next) => {
    const uploadLimit = rateLimitStatus(
        "picture-upload", String(req.currentUser.id), PICTURE_UPLOAD_RATE_WINDOW_MS, PICTURE_UPLOAD_MAX
    );
    if (uploadLimit.limited) {
        res.set("Retry-After", String(uploadLimit.retryAfter));
        return res.status(429).render("profile", profilePageLocals(req, {
            pictureError: "Too many picture uploads. Please wait a few minutes and try again."
        }));
    }
    profilePictureUpload(req, res, (error) => {
        if (!validCsrfToken(req)) {
            return rejectCsrf(res);
        }
        recordRateLimit("picture-upload", String(req.currentUser.id));
        if (error) {
            const message = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
                ? "Profile pictures must be 2 MB or smaller."
                : "Choose one PNG, JPEG, or WebP image to upload.";
            return res.status(400).render("profile", profilePageLocals(req, {
                pictureError: message
            }));
        }
        next();
    });
}, (req, res) => {
    if (!req.file) {
        return res.status(400).render("profile", profilePageLocals(req, {
            pictureError: "Choose an image to upload."
        }));
    }

    const pictureType = getProfilePictureType(req.file.buffer);
    if (!pictureType) {
        return res.status(400).render("profile", profilePageLocals(req, {
            pictureError: "Only PNG, JPEG, and WebP images are supported."
        }));
    }

    db.prepare("UPDATE users SET profile_picture = ?, profile_picture_type = ? WHERE id = ?")
        .run(req.file.buffer, pictureType, req.currentUser.id);
    res.redirect("/profile?picture=1");
});

app.post("/profile/picture/delete", requireAuth, (req, res) => {
    if (!req.currentUser.hasProfilePicture) {
        return res.status(404).render("error", {
            pageTitle: "Profile picture not found",
            message: "There is no profile picture to remove."
        });
    }
    db.prepare("UPDATE users SET profile_picture = NULL, profile_picture_type = NULL WHERE id = ?")
        .run(req.currentUser.id);
    res.redirect("/profile?pictureRemoved=1");
});

app.post("/profile/password", requireAuth, async (req, res) => {
    const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const confirmation = typeof req.body.passwordConfirmation === "string"
        ? req.body.passwordConfirmation
        : "";
    const renderPasswordError = (message, status = 400) => res.status(status).render("profile", profilePageLocals(req, {
        saved: false,
        passwordSaved: false,
        passwordError: message,
        username: req.currentUser.username,
        email: req.currentUser.email
    }));

    const attemptLimit = passwordCheckLimit(req);
    if (attemptLimit.limited) {
        res.set("Retry-After", String(attemptLimit.retryAfter));
        return renderPasswordError("Too many incorrect password attempts. Please wait a few minutes and try again.", 429);
    }
    const user = db.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?")
        .get(req.currentUser.id);
    if (!await passwordMatches(currentPassword, user)) {
        recordPasswordFailure(req);
        return renderPasswordError("Your current password is incorrect.", 401);
    }
    clearPasswordFailures(req);
    if (password.length < 8 || password.length > 128) {
        return renderPasswordError("Your new password must be between 8 and 128 characters.");
    }
    if (password !== confirmation) return renderPasswordError("The new passwords do not match.");

    const { salt, hash } = await hashPassword(password);
    db.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
        .run(salt, hash, req.currentUser.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(req.currentUser.id, req.sessionTokenHash);
    await sendSecurityNotice({
        to: req.currentUser.email,
        username: req.currentUser.username,
        subject: "Your MangaVerse password was changed",
        lines: ["Your MangaVerse password was changed. All other signed-in devices were signed out."],
        baseUrl: publicBaseUrl(req)
    });
    res.redirect("/profile?password=1");
});

app.get("/title/:id", publicPageLimit, async (req, res) => {
    if (!validId(req.params.id)) {
        return res.status(404).render("error", {
            pageTitle: "Title not found",
            message: "That title could not be found."
        });
    }

    try {
        const params = new URLSearchParams();
        params.set("includes[]", "cover_art");
        const [titleResponse, chapters] = await Promise.all([
            apiGet(`/manga/${req.params.id}`, { params }),
            findChapters(req.params.id)
        ]);
        const manga = toManga(titleResponse.data.data);

        res.render("title", {
            pageTitle: manga.title,
            manga,
            chapters: chapters.map((chapter) => ({
                id: chapter.id,
                label: chapterLabel(chapter),
                group: getChapterGroup(chapter),
                volume: chapter.attributes?.volume || "",
                published: chapter.attributes?.publishAt,
                externalUrl: safeExternalUrl(chapter.attributes?.externalUrl)
            }))
        });
    } catch (error) {
        renderError(res, error, error.response?.status === 404 ? 404 : 502);
    }
});

app.get("/read/:id", publicPageLimit, async (req, res) => {
    if (!validId(req.params.id)) {
        return res.status(404).render("error", {
            pageTitle: "Chapter not found",
            message: "That chapter could not be found."
        });
    }

    try {
        const chapterParams = new URLSearchParams();
        chapterParams.append("includes[]", "manga");
        chapterParams.append("includes[]", "scanlation_group");
        const [chapterResponse, atHomeResponse] = await Promise.all([
            apiGet(`/chapter/${req.params.id}`, { params: chapterParams, cacheTtl: 2 * 60 * 1000 }),
            apiGet(`/at-home/server/${req.params.id}`, { cacheTtl: 2 * 60 * 1000 })
        ]);
        const chapter = chapterResponse.data.data;
        const atHome = atHomeResponse.data;
        const mangaRelationship = chapter.relationships?.find((relationship) => relationship.type === "manga");
        const mangaId = mangaRelationship?.id;

        if (!mangaId) {
            return res.status(404).render("error", {
                pageTitle: "Chapter unavailable",
                message: "This chapter is not linked to a manga title."
            });
        }

        const chapters = await findChapters(mangaId);
        if (!atHome.chapter?.hash || !atHome.chapter?.data?.length) {
            return res.status(404).render("chapter-unavailable", {
                pageTitle: "Chapter unavailable",
                mangaTitle: localizedText(mangaRelationship.attributes?.title) || "Manga",
                mangaId,
                chapterTitle: chapterLabel(chapter),
                externalUrl: safeExternalUrl(chapter.attributes?.externalUrl),
                alternatives: chapters
                    .filter((item) => item.id !== chapter.id)
                    .slice(-10)
                    .reverse()
                    .map((item) => ({ id: item.id, label: chapterLabel(item) }))
            });
        }

        const chapterIndex = chapters.findIndex((item) => item.id === chapter.id);
        const pages = atHome.chapter.data.map((fileName) =>
            `${atHome.baseUrl}/data/${atHome.chapter.hash}/${encodeURIComponent(fileName)}`);

        res.render("reader", {
            pageTitle: chapterLabel(chapter),
            mangaTitle: localizedText(mangaRelationship.attributes?.title) || "Manga",
            mangaId,
            chapterId: chapter.id,
            chapterTitle: chapterLabel(chapter),
            group: getChapterGroup(chapter),
            pages,
            previous: chapterIndex > 0 ? chapters[chapterIndex - 1].id : null,
            next: chapterIndex >= 0 && chapterIndex < chapters.length - 1 ? chapters[chapterIndex + 1].id : null
        });
    } catch (error) {
        renderError(res, error, error.response?.status === 404 ? 404 : 502);
    }
});

app.get("/bookmarks", requireAuth, (req, res) => {
    res.render("library", { pageTitle: "Bookmarks" });
});

app.get("/library", (req, res) => {
    res.redirect("/bookmarks");
});

app.get("/continue-reading", requireAuth, (req, res) => {
    res.render("continue-reading", { pageTitle: "Continue Reading" });
});

app.get("/notifications", requireAuth, (req, res) => {
    res.render("notifications", { pageTitle: "Notifications" });
});

app.get("/api/manga", publicApiLimit, async (req, res) => {
    const ids = (Array.isArray(req.query.ids) ? req.query.ids : [req.query.ids])
        .filter((id) => typeof id === "string" && validId(id))
        .slice(0, 100);
    if (ids.length === 0) return res.json({ manga: [] });

    try {
        const params = mangaQuery();
        params.delete("contentRating[]");
        params.delete("availableTranslatedLanguage[]");
        params.delete("order[followedCount]");
        params.delete("offset");
        params.set("limit", String(ids.length));
        params.append("includes[]", "author");
        params.append("includes[]", "artist");
        ids.forEach((id) => params.append("ids[]", id));
        const { data } = await apiGet("/manga", { params });
        return res.json({ manga: (data.data || []).map(toManga) });
    } catch (error) {
        console.error("MangaDex library lookup failed:", error.message);
        return res.status(502).json({ error: apiErrorMessage(error) });
    }
});

app.use((req, res) => {
    res.status(404).render("error", {
        pageTitle: "Page not found",
        message: "We couldn't find that page."
    });
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const tooLarge = error.type === "entity.too.large" || error.status === 413;
    const badRequest = tooLarge || error.type === "entity.parse.failed";
    if (badRequest) {
        console.warn("Rejected request body:", error.type || error.message);
    } else {
        console.error("Unhandled request error:", error.message);
    }
    if (req.path.startsWith("/api/")) {
        return res.status(badRequest ? 400 : 500).json({ error: "The request could not be processed." });
    }
    applyBaseLocals(res);
    if (tooLarge) {
        return res.status(413).render("error", {
            pageTitle: "Request too large",
            message: "That request is too large. Go back and try again with smaller input."
        });
    }
    if (badRequest) {
        return res.status(400).render("error", {
            pageTitle: "Request could not be read",
            message: "That request could not be read. Go back and try again."
        });
    }
    res.status(500).render("error", {
        pageTitle: "Something went wrong",
        message: "Something went wrong on our side. Please try again."
    });
});

app.listen(PORT, () => {
    console.log(`MangaVerse is live at Port: ${PORT}`);
});
