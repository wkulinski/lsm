import path from 'node:path';

import AgentProjectResolver from '../agents/AgentProjectResolver';
import SubagentRegistry from '../agents/SubagentRegistry';
import { extractSkillsRootPrefix, relativeToSkillsRoot, toPosixPath } from '../filesystem/PathUtils';
import InstallationLockReader from '../manifest/InstallationLockReader';
import InstallationError, { installationPath } from './InstallationError';

export interface InstallationFile {
    readonly path: string;
    readonly sha256: string;
    /** null means the raw lock did not record a mode. */
    readonly executable: boolean | null;
    readonly kind: 'skill' | 'shared' | 'subagent' | 'plugin';
    readonly owners: readonly string[];
    readonly sources: readonly {
        readonly source: string;
        readonly sourcePath: string;
        readonly resolvedCommit: string;
    }[];
}

/** Internal validated evidence; not a public previousLock or consumer-supplied policy. */
export default class InstallationInventory {
    public readonly files: readonly InstallationFile[];

    private constructor(files: InstallationFile[]) {
        this.files = Object.freeze(files.map(file => Object.freeze({
            ...file,
            owners: Object.freeze([...file.owners].sort()),
            sources: Object.freeze(file.sources.map(source => Object.freeze({ ...source }))
                .sort((left, right) => InstallationInventory.compare(JSON.stringify(left), JSON.stringify(right)))),
        })));
        Object.freeze(this);
    }

    /** Array order is not ownership evidence; preserve every field and duplicate. */
    public static serializeFiles(files: unknown): string {
        return JSON.stringify(files, (_key, value: unknown): unknown => {
            if (!Array.isArray(value)) {
                return value;
            }
            const entries: unknown[] = value;
            return entries.slice().sort((left, right) => InstallationInventory.compare(JSON.stringify(left), JSON.stringify(right)));
        });
    }

    private static compare(left: string, right: string): number {
        return left < right ? -1 : left > right ? 1 : 0;
    }

    public static fromLock(root: string, rawLock: unknown): InstallationInventory {
        const lock = new InstallationLockReader().readLock(rawLock);
        const destinations = lock.agents.length > 0
            ? new AgentProjectResolver({ root }).resolveSkillDirs(lock.agents)
            : { ok: true as const, dirs: [] as string[] };
        if (!destinations.ok) {
            throw new InstallationError({ code: 'invalid-lock', message: destinations.error });
        }
        const files = new Map<string, InstallationFile>();
        const add = (file: InstallationFile): void => {
            installationPath(file.path);
            const existing = files.get(file.path);
            if (existing) {
                const sharedPair = existing.kind === 'shared' && file.kind === 'shared';
                const skillSharedPair = (existing.kind === 'skill' && file.kind === 'shared')
                    || (existing.kind === 'shared' && file.kind === 'skill');
                const sameOrigin = InstallationInventory.serializeFiles(existing.sources) === InstallationInventory.serializeFiles(file.sources);
                if ((!sharedPair && !skillSharedPair) || existing.sha256 !== file.sha256
                    || (existing.executable !== null && file.executable !== null && existing.executable !== file.executable)
                    || (skillSharedPair && !sameOrigin)
                    || existing.sources.some(previous => file.sources.some(current => previous.source !== current.source))) {
                    throw new InstallationError({ code: 'ownership-conflict', path: file.path, message: 'Incompatible installation owners.' });
                }
                const sources = new Map([...existing.sources, ...file.sources].map(entry => [JSON.stringify(entry), entry]));
                files.set(file.path, {
                    ...existing,
                    // A shared SKILL.md must still anchor tree validation and unmanaged-file discovery.
                    kind: skillSharedPair ? 'skill' : existing.kind,
                    executable: existing.executable ?? file.executable,
                    owners: [...new Set([...existing.owners, ...file.owners])].sort(),
                    sources: [...sources.values()],
                });
                return;
            }
            files.set(file.path, file);
        };
        Object.entries(lock.sources).forEach(([source, meta]) => {
            const owner = (label: string): string => `${source}#${label}`;
            const addOwned = (file: Omit<InstallationFile, 'sources'>, sourcePath: string, fromSubpath = false): void => {
                const resolvedCommit = meta.resolved.resolvedCommit;
                if (!resolvedCommit) {
                    throw new InstallationError({ code: 'invalid-lock', message: `Missing inventory source commit: ${source}` });
                }
                const originPath = fromSubpath && meta.resolved.subpath ? `${meta.resolved.subpath}/${sourcePath}` : sourcePath;
                installationPath(originPath);
                add({ ...file, sources: [{ source, sourcePath: originPath, resolvedCommit }] });
            };
            const roots = new Set(meta.skillEntries.map(entry => extractSkillsRootPrefix(entry.sourcePath)));
            const skillRoot = roots.size === 1 ? [...roots][0] : null;
            const mapSkillPath = (sourcePath: string): string[] => {
                const relative = relativeToSkillsRoot(sourcePath, skillRoot);
                if (!relative) {
                    throw new InstallationError({ code: 'unsafe-path', path: sourcePath, message: 'Cannot map path to a unique source skills root.' });
                }
                installationPath(relative);
                return destinations.dirs.map(dir => toPosixPath(path.relative(root, path.join(dir, relative))));
            };
            meta.skillEntries.forEach((skill) => {
                if (destinations.dirs.length === 0) {
                    return;
                }
                const hash = skill.hash;
                if (!hash) {
                    throw new InstallationError({ code: 'invalid-lock', message: `Missing inventory skill hash: ${skill.name}` });
                }
                mapSkillPath(skill.sourcePath).forEach((directory) => {
                    // Raw validation above guarantees a complete, internally consistent hash inventory.
                    hash.files.forEach((file) => {
                        addOwned({
                            path: `${directory}/${file.path}`,
                            sha256: file.sha256,
                            executable: null,
                            kind: 'skill',
                            owners: [owner(`skill:${skill.name}`)],
                        }, `${skill.sourcePath}/${file.path}`);
                    });
                });
            });
            const subagents = meta.subagentEntries ?? [];
            subagents.forEach((entry) => {
                const registry = new SubagentRegistry();
                try {
                    const sourcePath = registry.normalizeSourcePath(entry.sourcePath);
                    const targetPath = registry.normalizeTargetPath(entry.targetPath);
                    if (sourcePath.split('/').slice(2).join('/') !== targetPath.split('/').slice(2).join('/')) {
                        throw new Error('Subagent target must preserve the complete source-relative path.');
                    }
                    if (!SubagentRegistry.isMarkdownPath(entry.sourcePath) || !SubagentRegistry.isMarkdownPath(entry.targetPath)) {
                        throw new Error('Subagent entries must be Markdown files.');
                    }
                }
                catch (error) {
                    throw new InstallationError({ code: 'unsafe-path', path: entry.targetPath, message: String(error) });
                }
                if (!(lock.subagents ?? []).includes('opencode')) {
                    throw new InstallationError({ code: 'invalid-lock', message: 'Subagent entry has no enabled target.' });
                }
                addOwned({ path: entry.targetPath, ...entry.hash, kind: 'subagent', owners: [owner(`subagent:${entry.name}`)] }, entry.sourcePath, true);
            });
            (meta.pluginEntries ?? []).forEach((entry) => {
                if (!(lock.subagents ?? []).includes('opencode') || !entry.targetPath.startsWith('.opencode/plugins/')
                    || entry.sourcePath !== entry.targetPath) {
                    throw new InstallationError({ code: 'unsafe-path', path: entry.targetPath, message: 'Plugin paths must match below .opencode/plugins/.' });
                }
                addOwned({ path: entry.targetPath, ...entry.hash, kind: 'plugin', owners: [owner(`plugin:${entry.sourcePath}`)] }, entry.sourcePath, true);
            });
            (meta.sharedEntries ?? []).forEach((entry) => {
                const skillOwners = destinations.dirs.length > 0
                    ? meta.skillEntries.filter(skill => skill.sharedFiles.includes(entry.sourcePath)).map(skill => `skill:${skill.name}`)
                    : [];
                const subagentOwners = subagents.filter(agent => agent.sharedFiles.includes(entry.sourcePath)).map(agent => `subagent:${agent.name}`);
                const actualOwners = [...skillOwners, ...subagentOwners].sort();
                if (actualOwners.length === 0 || JSON.stringify([...entry.owners].sort()) !== JSON.stringify(actualOwners)
                    || entry.sourcePath !== entry.targetPath) {
                    throw new InstallationError({ code: 'ownership-conflict', path: entry.targetPath, message: 'Shared ownership does not match declarations.' });
                }
                const shared = {
                    sha256: entry.hash.sha256,
                    executable: lock.schemaVersion === 5 ? null : entry.hash.executable,
                    kind: 'shared' as const,
                };
                if (skillOwners.length > 0 && destinations.dirs.length > 0) {
                    mapSkillPath(entry.sourcePath).forEach((target) => {
                        addOwned({ ...shared, path: target, owners: skillOwners.map(owner) }, entry.sourcePath);
                    });
                }
                if (subagentOwners.length > 0) {
                    if (!entry.targetPath.startsWith('.agents/skills/_shared/')) {
                        throw new InstallationError({ code: 'unsafe-path', path: entry.targetPath, message: 'Subagent shared files must remain below .agents/skills/_shared/.' });
                    }
                    addOwned({ ...shared, path: entry.targetPath, owners: subagentOwners.map(owner) }, entry.sourcePath, true);
                }
            });
        });
        // A target cannot simultaneously be a file and an ancestor directory of another file.
        files.forEach((file) => {
            const parts = file.path.split('/');
            for (let index = 1; index < parts.length; index += 1) {
                const ancestor = parts.slice(0, index).join('/');
                if (files.has(ancestor)) {
                    throw new InstallationError({ code: 'ownership-conflict', path: file.path, message: `Installation file overlaps ancestor file: ${ancestor}` });
                }
            }
        });
        return new InstallationInventory([...files.values()].sort((left, right) => InstallationInventory.compare(left.path, right.path)));
    }
}
