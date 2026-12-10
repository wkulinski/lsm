import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import Hashing from '../shared/Hashing';
import SourcePathMapper from '../source/SourcePathMapper';
import SubagentManagedFileAdapter from '../subagents/SubagentManagedFileAdapter';
import type { BackendLike, DiscoveredSources, ManifestData, SkillEntry } from '../types';
import DestinationOwnership from './DestinationOwnership';
import { installationPath } from './InstallationError';
import SyncPathMapper from './SyncPathMapper';

export default class SyncDestinations {
    private readonly backend: BackendLike;
    private readonly pathMapper: SyncPathMapper;
    private readonly sourcePaths = new SourcePathMapper();

    public constructor({ backend }: { backend: BackendLike }) {
        this.backend = backend;
        this.pathMapper = new SyncPathMapper({ backend });
    }

    public skillRoots(agents: string[]): string[] {
        if (agents.length === 0) {
            return [];
        }

        const result = this.backend.resolveAgentProjectSkillDirs(agents);
        if (!result.ok) {
            throw new Error(result.error);
        }

        return [...new Set(result.dirs)];
    }

    public skillDirectory(agentRoot: string, entry: SkillEntry): string {
        const name = this.sourcePaths.skillDirectoryName(installationPath(entry.sourcePath));
        if (!name) {
            throw new Error(`Cannot infer source skills root from skill path: ${entry.sourcePath}`);
        }

        return this.pathMapper.toProjectRelativePath(path.resolve(agentRoot, name));
    }

    public collect(manifest: ManifestData, discovered: DiscoveredSources, includeCandidates = false): DestinationOwnership {
        const ownership = new DestinationOwnership();
        const roots = this.skillRoots(manifest.agents);
        const subagentAdapter = new SubagentManagedFileAdapter();
        Object.entries(discovered).forEach(([source, meta]) => {
            const entries = includeCandidates ? [...meta.skillEntries, ...this.installableCandidates(meta)] : meta.skillEntries;
            if (!includeCandidates && roots.length > 0 && entries.length > 0) {
                const sourceRoot = this.sourcePaths.resolveSkillsRootPrefix(entries);
                if (!sourceRoot.ok) {
                    throw new Error(`Cannot resolve a unique skills root for "${source}": ${sourceRoot.prefixes.join(', ')}`);
                }
            }
            const sharedHashes = new Map<string, { sha256: string; executable?: boolean }>(
                meta.managedSharedFileHashes?.map(file => [file.path, file.hash])
                ?? meta.sharedFileHashes.map(file => [file.path, { sha256: file.sha256 }]),
            );
            entries.forEach((entry) => {
                const prefix = this.sourcePaths.extractSkillsRootPrefix(entry.sourcePath);
                roots.forEach((root) => {
                    ownership.addSkill(this.skillDirectory(root, entry), { source, sourcePath: entry.sourcePath }, entry.hash?.files ?? []);
                    entry.sharedFiles.forEach((sourcePath) => {
                        const relative = this.sourcePaths.relativeToSkillsRoot(installationPath(sourcePath), prefix);
                        if (!relative) {
                            throw new Error(`Shared file path does not match source skills root: ${sourcePath}`);
                        }

                        const target = this.pathMapper.toProjectRelativePath(path.resolve(root, relative));
                        ownership.addFile(target, { source, sourcePath, ...sharedHashes.get(sourcePath) });
                    });
                });
            });
            if ((manifest.subagents ?? []).includes('opencode')) {
                subagentAdapter.declarations({
                    source,
                    subagents: [],
                    sharedFiles: meta.subagentSharedFiles ?? [],
                }).forEach((file) => {
                    const sourcePath = meta.resolved.subpath ? `${meta.resolved.subpath}/${file.sourcePath}` : file.sourcePath;
                    ownership.addFile(file.targetPath, {
                        source,
                        sourcePath,
                        sha256: Hashing.sha256Buffer(file.content),
                        executable: file.executable,
                    });
                });
            }
        });

        return ownership;
    }

    // A source installs from one skills root, so a candidate in another root (for example a
    // `.claude/skills` mirror of `skills/`) can never be installed next to the selected entries.
    private installableCandidates(meta: DiscoveredSources[string]): SkillEntry[] {
        const roots = new Set(meta.skillEntries.map(entry => this.sourcePaths.extractSkillsRootPrefix(entry.sourcePath)));
        return (meta.skillCandidates ?? []).filter(candidate => roots.has(this.sourcePaths.extractSkillsRootPrefix(candidate.sourcePath)));
    }

    public assertSafe(ownership: DestinationOwnership): void {
        const standaloneFiles = [...ownership.files.keys()].filter(target => !ownership.isSkillMember(target));
        for (const target of [...ownership.directories.keys(), ...standaloneFiles]) {
            if (hasSymlinkInPath(path.resolve(this.backend.root, target), this.backend.root)) {
                throw new Error(`Managed destination contains a symbolic link or invalid parent: ${target}`);
            }
        }
    }
}
