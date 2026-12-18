import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const dataDirectory = path.join(projectRoot, "data");
const databasePath = path.resolve(process.env.DATABASE_PATH || path.join(dataDirectory, "mangaverse.sqlite"));
const backupDirectory = path.join(dataDirectory, "backups");
const MAX_BACKUPS = 7;

mkdirSync(backupDirectory, { recursive: true });
try {
    chmodSync(backupDirectory, 0o700);
} catch (error) {
    console.warn("Could not restrict backup folder permissions:", error.message);
}
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = path.join(backupDirectory, `mangaverse-${stamp}.sqlite`);

const db = new DatabaseSync(databasePath);
try {
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
} finally {
    db.close();
}
try {
    chmodSync(backupPath, 0o600);
} catch (error) {
    console.warn("Could not restrict backup file permissions:", error.message);
}

const backups = readdirSync(backupDirectory)
    .filter((name) => /^mangaverse-.*\.sqlite$/.test(name))
    .sort();
for (const oldBackup of backups.slice(0, Math.max(0, backups.length - MAX_BACKUPS))) {
    rmSync(path.join(backupDirectory, oldBackup), { force: true });
}

console.log(`Database backup written to ${path.relative(projectRoot, backupPath)}`);
