import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import Hashing from '../shared/Hashing';
import SyncPathMapper from './SyncPathMapper';
import type SyncPreflightConflictSet from './SyncPreflightConflictSet';
import type {
    BackendLike,
    ManagedFileHashEntry,
    SkillEntry,
} from '../types';

export default class SyncPreflightSharedConflicts {
    private readonly root: string;
    private readonly pathMapper: SyncPathMapper;

    public constructor({ backend, pathMapper }: { backend: BackendLike; pathMapper?: SyncPathMapper }) {
        this.root = backend.root;
        this.pathMapper = pathMapper ?? new SyncPathMapper({ backend });
    }

    public collectSharedFileConflictsForSource({
        source,
        skillEntries,
        baselineSharedFileHashes,
        targetFiles,
        sourceSkillsRootPrefix,
        oldAgentSkillDirs,
        oldManagedPathSet,
        conflictSet,
    }: {
        source: string;
        skillEntries: SkillEntry[];
        baselineSharedFileHashes: ManagedFileHashEntry[];
        targetFiles: ReadonlyMap<string, { sha256?: string; executable?: boolean | null }>;
        sourceSkillsRootPrefix: string | undefined;
        oldAgentSkillDirs: string[];
        oldManagedPathSet: Set<string>;
        conflictSet: SyncPreflightConflictSet;
    }): void {
        const baselineSharedFileHashMap = new Map<string, { sha256: string; executable: boolean }>(
            baselineSharedFileHashes
                .map(entry => [entry.path.trim(), entry.hash] as const)
                .filter(([filePath, hash]) => Boolean(filePath && hash.sha256)),
        );
        const oldSharedFiles = new Set([
            ...baselineSharedFileHashMap.keys(),
            ...this.pathMapper.collectSharedFilesFromSkillEntries(skillEntries),
        ]);

        oldSharedFiles.forEach((sourceSharedFilePath) => {
            const relativePath = this.pathMapper.relativeToSkillsRoot(sourceSharedFilePath, sourceSkillsRootPrefix);
            if (!relativePath) {
                return;
            }

            oldAgentSkillDirs.forEach((agentSkillDir) => {
                const localSharedFilePath = path.resolve(agentSkillDir, relativePath);
                if (!this.pathMapper.isPathInsideRoot(localSharedFilePath)) {
                    return;
                }

                const localSharedFileRelative = this.pathMapper.toProjectRelativePath(localSharedFilePath);
                oldManagedPathSet.add(localSharedFileRelative);
                if (hasSymlinkInPath(localSharedFilePath, this.root)) {
                    throw new Error(`Managed shared file contains a symbolic link or invalid parent: ${localSharedFileRelative}`);
                }

                if (!fs.existsSync(localSharedFilePath)) {
                    return;
                }

                const targetHash = targetFiles.get(localSharedFileRelative);
                const operation = targetHash ? 'overwrite' : 'delete';
                const baselineHash = baselineSharedFileHashMap.get(sourceSharedFilePath);

                const stat = fs.statSync(localSharedFilePath);
                if (!stat.isFile()) {
                    conflictSet.add({
                        path: localSharedFileRelative,
                        reason: baselineHash ? 'modified-managed' : 'missing-baseline-hash',
                        operation,
                        scope: 'shared',
                        source,
                        skill: null,
                    });
                    return;
                }

                const currentHash = {
                    sha256: Hashing.sha256File(localSharedFilePath),
                    executable: (stat.mode & 0o111) !== 0,
                };
                if (targetHash?.sha256 === currentHash.sha256
                    && (targetHash.executable ?? baselineHash?.executable ?? currentHash.executable) === currentHash.executable) {
                    return;
                }
                if (!baselineHash) {
                    conflictSet.add({
                        path: localSharedFileRelative,
                        reason: 'missing-baseline-hash',
                        operation,
                        scope: 'shared',
                        source,
                        skill: null,
                    });
                    return;
                }
                if (!this.sameHash(currentHash, baselineHash)) {
                    conflictSet.add({
                        path: localSharedFileRelative,
                        reason: 'modified-managed',
                        operation,
                        scope: 'shared',
                        source,
                        skill: null,
                    });
                }
            });
        });
    }

    private sameHash(left: { sha256: string; executable: boolean }, right: { sha256: string; executable: boolean }): boolean {
        return left.sha256 === right.sha256 && left.executable === right.executable;
    }
}
