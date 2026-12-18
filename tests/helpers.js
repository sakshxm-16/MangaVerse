import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

export function startFakeSmtp() {
    const messages = [];
    const server = net.createServer((socket) => {
        let buffer = "";
        let inData = false;
        let data = "";
        let current = { from: "", to: [], body: "" };
        socket.setEncoding("utf8");
        socket.write("220 localhost ESMTP ready\r\n");
        socket.on("data", (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf("\r\n")) !== -1) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 2);
                if (inData) {
                    if (line === ".") {
                        inData = false;
                        messages.push({ ...current, body: data });
                        data = "";
                        current = { from: "", to: [], body: "" };
                        socket.write("250 OK\r\n");
                    } else {
                        data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
                    }
                    continue;
                }
                const upper = line.toUpperCase();
                if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
                    socket.write("250 localhost\r\n");
                } else if (upper.startsWith("MAIL FROM:")) {
                    current.from = line.slice(10).trim();
                    socket.write("250 OK\r\n");
                } else if (upper.startsWith("RCPT TO:")) {
                    current.to.push(line.slice(8).trim());
                    socket.write("250 OK\r\n");
                } else if (upper === "DATA") {
                    inData = true;
                    socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
                } else if (upper === "QUIT") {
                    socket.write("221 Bye\r\n");
                    socket.end();
                } else {
                    socket.write("250 OK\r\n");
                }
            }
        });
        socket.on("error", () => {});
    });
    return new Promise((resolve, reject) => {
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            resolve({
                port: server.address().port,
                messages,
                close: () => new Promise((done) => server.close(() => done()))
            });
        });
    });
}

export function decodeMailBody(raw) {
    const separator = raw.indexOf("\n\n");
    const headers = separator >= 0 ? raw.slice(0, separator) : "";
    let body = separator >= 0 ? raw.slice(separator + 2) : raw;
    if (/Content-Transfer-Encoding:\s*base64/i.test(headers)) {
        body = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } else if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(headers)) {
        body = body
            .replace(/=\r?\n/g, "")
            .replace(/=([0-9A-Fa-f]{2})/g, (match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
    return body;
}

export class TestClient {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.cookies = new Map();
    }

    cookieHeader() {
        return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
    }

    async request(pathname, { method = "GET", form, json, raw, headers = {}, csrf } = {}) {
        const finalHeaders = { ...headers };
        if (this.cookies.size) finalHeaders.Cookie = this.cookieHeader();
        if (csrf) finalHeaders["X-CSRF-Token"] = csrf;
        let body;
        if (form) {
            finalHeaders["Content-Type"] = "application/x-www-form-urlencoded";
            body = new URLSearchParams(form).toString();
        }
        if (json !== undefined) {
            finalHeaders["Content-Type"] = "application/json";
            body = JSON.stringify(json);
        }
        if (raw !== undefined) body = raw;
        const response = await fetch(this.baseUrl + pathname, {
            method,
            headers: finalHeaders,
            body,
            redirect: "manual"
        });
        for (const cookie of response.headers.getSetCookie()) {
            const pair = cookie.split(";")[0];
            const separator = pair.indexOf("=");
            const name = pair.slice(0, separator).trim();
            const value = pair.slice(separator + 1).trim();
            if (value === "") this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        const text = await response.text();
        return {
            status: response.status,
            headers: response.headers,
            text,
            location: response.headers.get("location")
        };
    }

    async getPage(pathname) {
        const res = await this.request(pathname);
        return { res, csrf: extractCsrf(res.text) };
    }
}

export function extractCsrf(text) {
    return text.match(/name="_csrf" value="([^"]+)"/)?.[1] || "";
}

export async function startApp(envOverrides = {}) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "mangaverse-test-"));
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["app.js"], {
        cwd: projectRoot,
        env: {
            ...process.env,
            NODE_ENV: "test",
            PORT: String(port),
            DATABASE_PATH: path.join(directory, "test.sqlite"),
            APP_BASE_URL: baseUrl,
            SESSION_SECRET: "test-session-secret",
            TRUST_PROXY: "1",
            SMTP_HOST: "",
            SMTP_PORT: "",
            SMTP_SECURE: "",
            SMTP_USER: "",
            SMTP_PASS: "",
            SMTP_FROM: "",
            CONTACT_EMAIL: "owner@example.com",
            ...envOverrides
        },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });

    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`App exited early:\n${output}`);
        try {
            const response = await fetch(`${baseUrl}/healthz`);
            if (response.ok) {
                ready = true;
                break;
            }
        } catch (error) {
            // The server is still starting.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!ready) {
        child.kill();
        throw new Error(`App did not start in time:\n${output}`);
    }

    return {
        baseUrl,
        directory,
        child,
        output: () => output,
        stop: async () => {
            if (child.exitCode === null) {
                child.kill();
                await new Promise((resolve) => child.once("exit", resolve));
            }
            rmSync(directory, { recursive: true, force: true });
        }
    };
}
