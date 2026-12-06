import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface DirectoryFileHash {
    path: string;
    sha256: string;
}

export interface DirectoryHash {
    treeSha256: string;
    files: DirectoryFileHash[];
}

interface CollectedDirectoryFile {
    relativePath: string;
    absolutePath: string;
}

export default class Hashing {
    public static sha256Buffer(buffer: Buffer): string {
        return crypto.createHash('sha256').update(buffer).digest('hex');
    }

    public static sha256File(filePath: string): string {
        return Hashing.sha256Buffer(fs.readFileSync(filePath));
    }

    public static hashDirectory(dirPath: string): DirectoryHash | null {
        if (!fs.existsSync(dirPath)) {
            return null;
        }

        const stat = fs.statSync(dirPath);
        if (!stat.isDirectory()) {
            return null;
        }

        const files = Hashing._collectDirectoryFiles(dirPath).map(entry => ({
            path: entry.relativePath,
            sha256: Hashing.sha256File(entry.absolutePath),
        }));

        return {
            // v5/v6 readers compute this field using the producer's locale order.
            treeSha256: Hashing.hashOrderedFileEntries(files),
            files,
        };
    }

    public static hashFileEntries(files: DirectoryFileHash[]): string {
        return Hashing.hashOrderedFileEntries([...files].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    }

    /** Historical locks record the exact ordering used by their producer. */
    public static hashOrderedFileEntries(files: DirectoryFileHash[]): string {
        const treePayload = files
            .map(entry => `${entry.path}\0${entry.sha256}`)
            .join('\n');
        return Hashing.sha256Buffer(Buffer.from(treePayload, 'utf8'));
    }

    public static matchesDirectoryHash(actual: DirectoryHash | null, expected: DirectoryHash | null | undefined): boolean {
        if (!actual || !expected) {
            return false;
        }
        if (actual.treeSha256 === expected.treeSha256) {
            return true;
        }
        // A historical digest may use a different producer order, but must still
        // describe the exact same complete inventory, not merely a matching subset.
        return actual.files.length === expected.files.length
            && Hashing.hashOrderedFileEntries(expected.files) === expected.treeSha256
            && Hashing.hashFileEntries(actual.files) === Hashing.hashFileEntries(expected.files);
    }

    public static _collectDirectoryFiles(basePath: string, currentRelativePath = ''): CollectedDirectoryFile[] {
        const readPath = currentRelativePath ? path.join(basePath, currentRelativePath) : basePath;
        const entries = fs.readdirSync(readPath, { withFileTypes: true });
        const files: CollectedDirectoryFile[] = [];

        entries.forEach((entry) => {
            const nestedRelativePath = currentRelativePath
                ? path.join(currentRelativePath, entry.name)
                : entry.name;

            if (entry.isSymbolicLink()) {
                return;
            }

            if (entry.isDirectory()) {
                const nestedFiles = Hashing._collectDirectoryFiles(basePath, nestedRelativePath);
                nestedFiles.forEach(nestedFile => files.push(nestedFile));
                return;
            }

            if (!entry.isFile()) {
                return;
            }

            files.push({
                relativePath: nestedRelativePath.split(path.sep).join('/'),
                absolutePath: path.join(basePath, nestedRelativePath),
            });
        });

        return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    }
}
