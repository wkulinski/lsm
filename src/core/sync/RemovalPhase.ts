import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import SourcePathMapper from '../source/SourcePathMapper';
import { installationPath } from './InstallationError';
import ManagedFileSynchronizer from './ManagedFileSynchronizer';
import SyncDestinations from './SyncDestinations';
import type { BackendLike, DiscoveredSources, LockData, ManifestData, SyncPlan, SyncRemovalSummary } from '../types';

interface RemovalInput {
    lock: LockData;
    manifest: ManifestData;
    discovered: DiscoveredSources;
}

export default class RemovalPhase {
    private readonly backend: BackendLike;

    public constructor({ backend }: { backend: BackendLike }) {
        this.backend = backend;
    }

    public assertRemovable({ lock, manifest, discovered }: RemovalInput): void {
        const destinations = new SyncDestinations({ backend: this.backend });
        const target = destinations.collect(manifest, discovered);
        const roots = destinations.skillRoots(lock.agents);
        const sourcePaths = new SourcePathMapper();
        Object.entries(lock.sources).forEach(([source, { skillEntries }]) => {
            skillEntries.forEach((entry) => {
                const relative = sourcePaths.relativeToSkillsRoot(entry.sourcePath, sourcePaths.extractSkillsRootPrefix(entry.sourcePath));
                roots.forEach((root) => {
                    const directory = destinations.skillDirectory(root, entry);
                    const flat = path.resolve(this.backend.root, directory);
                    const owner = target.directories.get(directory);
                    const exists = (candidate: string): boolean =>
                        hasSymlinkInPath(candidate, this.backend.root) || fs.existsSync(candidate);

                    if (lock.skillLayout !== 'flat' && relative?.includes('/')) {
                        const legacy = path.resolve(root, installationPath(relative));
                        const sameOwner = owner?.source === source && owner.sourcePath === entry.sourcePath;
                        if (!sameOwner && (exists(flat) || exists(legacy))) {
                            throw new Error(`Cannot remove skill "${entry.name}": the lock does not establish its installation directory. Inspect "${flat}" and "${legacy}" before retrying.`);
                        }
                    }

                    if (!owner && !entry.hash && exists(flat)) {
                        throw new Error(`Cannot remove skill "${entry.name}" at "${flat}": the lock has no managed file hashes.`);
                    }
                });
            });
        });
    }

    public removePhase(plan: SyncPlan, input: RemovalInput): SyncRemovalSummary {
        this.assertRemovable(input);
        const { lock, manifest, discovered } = input;
        const destinations = new SyncDestinations({ backend: this.backend });
        const target = destinations.collect(manifest, discovered);
        const retained = target.retainedPaths();
        const oldRoots = destinations.skillRoots(lock.agents);
        const currentRoots = new Set(destinations.skillRoots(manifest.agents));
        const obsoleteFiles = new Set<string>();
        const prunedSkills = new Set<string>();
        const removedFromRemovedAgents = new Set<string>();
        Object.values(lock.sources).forEach(({ skillEntries }) => {
            skillEntries.forEach((entry) => {
                oldRoots.forEach((root) => {
                    const directory = destinations.skillDirectory(root, entry);
                    if (target.directories.has(directory)) {
                        return;
                    }

                    const pruned = currentRoots.has(root) ? prunedSkills : removedFromRemovedAgents;
                    pruned.add(entry.name);
                    (entry.hash?.files ?? []).forEach((file) => {
                        const localPath = `${directory}/${installationPath(file.path)}`;
                        if (retained.has(localPath)) {
                            return;
                        }

                        const absolute = path.resolve(this.backend.root, localPath);
                        if (!hasSymlinkInPath(absolute, this.backend.root) && fs.existsSync(absolute) && fs.lstatSync(absolute).isFile()) {
                            obsoleteFiles.add(localPath);
                        }
                    });
                });
            });
        });

        if (obsoleteFiles.size > 0) {
            const synchronizer = new ManagedFileSynchronizer({ root: this.backend.root });
            synchronizer.synchronize({ files: [], removals: [...obsoleteFiles] }, oldRoots);
        }

        return {
            removedFromRemovedAgents: removedFromRemovedAgents.size,
            prunedSkills: prunedSkills.size,
            removedAgents: plan.agentsRemoved,
            agentsUnion: plan.agentsUnion,
            hadNothingToPrune: prunedSkills.size === 0,
        };
    }
}
