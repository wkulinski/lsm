import path from 'node:path';

import SyncPreflightConflictSet from './SyncPreflightConflictSet';
import SyncPreflightManagedPaths from './SyncPreflightManagedPaths';
import SyncPreflightSharedConflicts from './SyncPreflightSharedConflicts';
import SyncPreflightSkillConflicts from './SyncPreflightSkillConflicts';
import SyncPreflightUnmanagedConflicts from './SyncPreflightUnmanagedConflicts';
import SyncPathMapper from './SyncPathMapper';
import SyncDestinations from './SyncDestinations';
import { lockManagedSharedFileHashes } from '../manifest/lockMappers';
import type {
    BackendLike,
    DiscoveredSources,
    LockData,
    ManifestData,
    SyncPlan,
    SyncPreflightConflict,
} from '../types';

interface SyncPreflightConflictsDependencies {
    pathMapper?: SyncPathMapper;
    managedPaths?: SyncPreflightManagedPaths;
    sharedConflicts?: SyncPreflightSharedConflicts;
    skillConflicts?: SyncPreflightSkillConflicts;
    unmanagedConflicts?: SyncPreflightUnmanagedConflicts;
}

export default class SyncPreflightConflicts {
    private readonly backend: BackendLike;
    private readonly pathMapper: SyncPathMapper;
    private readonly managedPaths: SyncPreflightManagedPaths;
    private readonly sharedConflicts: SyncPreflightSharedConflicts;
    private readonly skillConflicts: SyncPreflightSkillConflicts;
    private readonly unmanagedConflicts: SyncPreflightUnmanagedConflicts;

    public constructor({
        backend,
        pathMapper,
        managedPaths,
        sharedConflicts,
        skillConflicts,
        unmanagedConflicts,
    }: { backend: BackendLike } & SyncPreflightConflictsDependencies) {
        this.backend = backend;
        this.pathMapper = pathMapper ?? new SyncPathMapper({ backend });
        this.managedPaths = managedPaths ?? new SyncPreflightManagedPaths({ backend, pathMapper: this.pathMapper });
        this.sharedConflicts = sharedConflicts ?? new SyncPreflightSharedConflicts({ backend, pathMapper: this.pathMapper });
        this.skillConflicts = skillConflicts ?? new SyncPreflightSkillConflicts({ backend, pathMapper: this.pathMapper });
        this.unmanagedConflicts = unmanagedConflicts ?? new SyncPreflightUnmanagedConflicts({ backend, pathMapper: this.pathMapper });
    }

    public collectLocalChangeConflicts(
        { manifest, lock, discovered }: { manifest: ManifestData; lock: LockData; discovered: DiscoveredSources; plan?: Partial<SyncPlan> },
    ): { ok: boolean; error?: string; conflicts: SyncPreflightConflict[] } {
        const destinations = new SyncDestinations({ backend: this.backend });
        const currentAgentSkillDirs = destinations.skillRoots(manifest.agents);
        const oldAgentSkillDirs = destinations.skillRoots(lock.agents);
        const target = destinations.collect(manifest, discovered);
        const targetSkills = new Map(
            Object.values(discovered).flatMap(meta => meta.skillEntries.flatMap(entry =>
                currentAgentSkillDirs.map(dir => [destinations.skillDirectory(dir, entry), entry] as const),
            )),
        );

        const newManagedLocalPaths = this.managedPaths.collectNewManagedLocalPaths({
            discovered,
            currentAgentSkillDirs,
        });
        const newManagedPathSet = new Set([...newManagedLocalPaths.skillDirs, ...newManagedLocalPaths.sharedFiles]);

        const oldManagedPathSet = new Set<string>();
        const conflictSet = new SyncPreflightConflictSet();

        Object.entries(lock.sources).forEach(([source, sourceMeta]) => {
            const skillEntries = Array.isArray(sourceMeta.skillEntries) ? sourceMeta.skillEntries : [];
            const sourceSkillsRoot = this.pathMapper.resolveSourceSkillsRootPrefix(skillEntries);
            if (!sourceSkillsRoot.ok) {
                return;
            }

            skillEntries.forEach((entry) => {
                const relativePath = this.pathMapper.skillDirectoryName(entry.sourcePath, sourceSkillsRoot.prefix);
                if (!relativePath) {
                    return;
                }

                oldAgentSkillDirs.forEach((agentSkillDir) => {
                    const targetPath = this.pathMapper.toProjectRelativePath(path.resolve(agentSkillDir, relativePath));
                    this.skillConflicts.collectSkillDirectoryConflictsForAgent({
                        source,
                        entry,
                        targetEntry: targetSkills.get(targetPath),
                        agentSkillDir,
                        relativePath,
                        oldManagedPathSet,
                        conflictSet,
                    });
                });
            });

            this.sharedConflicts.collectSharedFileConflictsForSource({
                source,
                skillEntries,
                baselineSharedFileHashes: lockManagedSharedFileHashes(sourceMeta),
                targetFiles: target.files,
                sourceSkillsRootPrefix: sourceSkillsRoot.prefix,
                oldAgentSkillDirs,
                oldManagedPathSet,
                conflictSet,
            });
        });

        this.unmanagedConflicts.collectUnmanagedExistingPathConflicts({
            newManagedPathSet,
            oldManagedPathSet,
            conflictSet,
        });

        return {
            ok: true,
            conflicts: conflictSet.toSortedArray(),
        };
    }
}
