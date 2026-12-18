import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

const CACHE_FILE_PATTERN = /^[a-z0-9-]+\.(?:jpe?g|png|webp)$/i;

export function createCoverCache({ directory, maxBytes = 0 }) {
    const enabled = Number.isFinite(maxBytes) && maxBytes > 0;
    const entries = new Map();
    let totalBytes = 0;

    function prune() {
        if (totalBytes <= maxBytes) return;
        const oldestFirst = [...entries.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
        for (const [name, entry] of oldestFirst) {
            if (totalBytes <= maxBytes) break;
            rmSync(path.join(directory, name), { force: true });
            entries.delete(name);
            totalBytes -= entry.size;
        }
    }

    function scan() {
        entries.clear();
        totalBytes = 0;
        if (!enabled) return;
        mkdirSync(directory, { recursive: true });
        for (const name of readdirSync(directory)) {
            if (!CACHE_FILE_PATTERN.test(name)) continue;
            try {
                const stats = statSync(path.join(directory, name));
                if (!stats.isFile()) continue;
                entries.set(name, { size: stats.size, mtimeMs: stats.mtimeMs });
                totalBytes += stats.size;
            } catch {
                // The file was removed or changed while the cache was scanning.
            }
        }
        prune();
    }

    scan();

    return {
        enabled,
        get(name) {
            if (!enabled || !entries.has(name)) return null;
            try {
                const buffer = readFileSync(path.join(directory, name));
                if (buffer.length > maxBytes) return null;
                entries.set(name, { size: buffer.length, mtimeMs: Date.now() });
                try {
                    const now = new Date();
                    utimesSync(path.join(directory, name), now, now);
                } catch {
                    // Updating the file time is optional for the cache to work.
                }
                return buffer;
            } catch {
                const entry = entries.get(name);
                if (entry) {
                    entries.delete(name);
                    totalBytes -= entry.size;
                }
                return null;
            }
        },
        set(name, buffer) {
            if (!enabled || !CACHE_FILE_PATTERN.test(name) || buffer.length > maxBytes) return false;
            mkdirSync(directory, { recursive: true });
            const filePath = path.join(directory, name);
            const tempPath = `${filePath}.${process.pid}.tmp`;
            try {
                writeFileSync(tempPath, buffer);
                renameSync(tempPath, filePath);
            } catch {
                rmSync(tempPath, { force: true });
                return false;
            }
            const previous = entries.get(name);
            if (previous) totalBytes -= previous.size;
            entries.set(name, { size: buffer.length, mtimeMs: Date.now() });
            totalBytes += buffer.length;
            prune();
            return true;
        },
        stats() {
            return { files: entries.size, bytes: totalBytes, maxBytes: enabled ? maxBytes : 0 };
        }
    };
}
