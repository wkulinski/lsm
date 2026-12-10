import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import Helpers from '../shared/Helpers';
import Hashing, { type DirectoryFileHash, type DirectoryHash } from '../shared/Hashing';
import SyncPathMapper from './SyncPathMapper';
import type SyncPreflightConflictSet from './SyncPreflightConflictSet';
import type {
    BackendLike,
    SkillEntry,
} from '../types';

export default class SyncPreflightSkillConflicts {
    private readonly root: string;
    private readonly pathMapper: SyncPathMapper;

    public constructor({ backend, pathMapper }: { backend: BackendLike; pathMapper?: SyncPathMapper }) {
        this.root = backend.root;
        this.pathMapper = pathMapper ?? new SyncPathMapper({ backend });
    }

    public collectSkillDirectoryConflictsForAgent({
        source,
        entry,
        targetEntry,
        agentSkillDir,
        relativePath,
        oldManagedPathSet,
        conflictSet,
    }: {
        source: string;
        entry: SkillEntry;
        targetEntry?: SkillEntry;
        agentSkillDir: string;
        relativePath: string;
        oldManagedPathSet: Set<string>;
        conflictSet: SyncPreflightConflictSet;
    }): void {
        const localSkillDir = path.resolve(agentSkillDir, relativePath);
        if (!this.pathMapper.isPathInsideRoot(localSkillDir)) {
            return;
        }

        const localSkillDirRelative = this.pathMapper.toProjectRelativePath(localSkillDir);
        oldManagedPathSet.add(localSkillDirRelative);
        const baselineHash = this.normalizeSkillBaselineHash(entry.hash);
        baselineHash?.files.forEach(file => oldManagedPathSet.add(`${localSkillDirRelative}/${file.path}`));

        if (hasSymlinkInPath(localSkillDir, this.root)) {
            throw new Error(`Managed skill destination contains a symbolic link or invalid parent: ${localSkillDirRelative}`);
        }

        if (!fs.existsSync(localSkillDir)) {
            return;
        }

        const operation = targetEntry ? 'overwrite' : 'delete';
        if (!fs.statSync(localSkillDir).isDirectory()) {
            conflictSet.add({ path: localSkillDirRelative, reason: 'modified-managed', operation, scope: 'skill', source, skill: entry.name });
            return;
        }

        // Directory hashes omit symlinks and special files. Guard them before replacing a tree.
        this.collectNonRegularFiles(localSkillDir).forEach((file) => {
            conflictSet.add({
                path: this.pathMapper.toProjectRelativePath(file),
                reason: 'modified-managed',
                operation,
                scope: 'skill-file',
                source,
                skill: entry.name,
            });
        });
        const currentHash = Hashing.hashDirectory(localSkillDir);
        const targetHash = this.normalizeSkillBaselineHash(targetEntry?.hash);
        if (!currentHash) {
            return;
        }
        if (Hashing.matchesDirectoryHash(currentHash, targetHash)) {
            return;
        }
        if (!baselineHash) {
            conflictSet.add({
                path: localSkillDirRelative,
                reason: 'missing-baseline-hash',
                operation,
                scope: 'skill',
                source,
                skill: entry.name,
            });
            return;
        }
        if (Hashing.matchesDirectoryHash(currentHash, baselineHash)) {
            return;
        }

        const changedFiles = this.diffHashedFiles(baselineHash.files, currentHash.files);
        if (changedFiles.length === 0) {
            conflictSet.add({
                path: localSkillDirRelative,
                reason: 'modified-managed',
                operation,
                scope: 'skill',
                source,
                skill: entry.name,
            });
            return;
        }

        changedFiles.forEach((changedFile) => {
            const absoluteChangedPath = path.resolve(localSkillDir, changedFile);
            if (!this.pathMapper.isPathInsideRoot(absoluteChangedPath)) {
                return;
            }

            conflictSet.add({
                path: this.pathMapper.toProjectRelativePath(absoluteChangedPath),
                reason: 'modified-managed',
                operation,
                scope: 'skill-file',
                source,
                skill: entry.name,
            });
        });
    }

    private collectNonRegularFiles(directory: string): string[] {
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
            const filePath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                return this.collectNonRegularFiles(filePath);
            }
            return entry.isFile() ? [] : [filePath];
        });
    }

    private normalizeSkillBaselineHash(hash: unknown): DirectoryHash | null {
        if (!hash || typeof hash !== 'object') {
            return null;
        }
        const normalizedHash = hash as DirectoryHash;
        if (!normalizedHash.treeSha256 || !Array.isArray(normalizedHash.files)) {
            return null;
        }

        return normalizedHash;
    }

    private diffHashedFiles(previousFiles: DirectoryFileHash[] | undefined, currentFiles: DirectoryFileHash[] | undefined): string[] {
        const previousByPath = new Map<string, string>(
            (Array.isArray(previousFiles) ? previousFiles : [])
                .map(entry => [entry.path.trim(), entry.sha256.trim()] as const)
                .filter(([filePath]) => Boolean(filePath)),
        );
        const currentByPath = new Map<string, string>(
            (Array.isArray(currentFiles) ? currentFiles : [])
                .map(entry => [entry.path.trim(), entry.sha256.trim()] as const)
                .filter(([filePath]) => Boolean(filePath)),
        );

        const changed = new Set<string>();
        [...previousByPath.keys(), ...currentByPath.keys()].forEach((filePath) => {
            if (previousByPath.get(filePath) !== currentByPath.get(filePath)) {
                changed.add(filePath);
            }
        });

        return Helpers.sortUniq([...changed]);
    }
}
