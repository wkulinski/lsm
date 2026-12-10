import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath, isPathInside } from '../filesystem/PathUtils';
import SkillFrontmatterParser from '../source/SkillFrontmatterParser';
import type {
    LocalSkill,
    LockData,
    LockSourceMeta,
    SkillEntry,
} from '../types';
import PublishPathMapper from './PublishPathMapper';
import PublishSharedCopies from './PublishSharedCopies';

export interface PublishPlanBuilderManifestStore {
    lockManagedSkills(lockSources: { [key: string]: LockSourceMeta } | undefined): string[];
}

export interface DirectoryPublishItem {
    type: 'directory';
    localPath: string;
    targetPath: string;
    isNewSkill?: boolean;
}

export interface FilePublishItem {
    type: 'file';
    localPath: string;
    targetPath: string;
    isSharedFile?: boolean;
}

export interface DeletePublishItem {
    type: 'delete';
    deleteKind: 'directory' | 'file';
    targetPath: string;
    skillName?: string;
    isSharedFile?: boolean;
}

export type PublishPlanItem = DirectoryPublishItem | FilePublishItem | DeletePublishItem;

export interface PublishPlan {
    items: PublishPlanItem[];
    deleteItems: DeletePublishItem[];
    warnings: string[];
    errors: string[];
}

export default class PublishPlanBuilder {
    private readonly projectRoot: string;
    private readonly manifestStore: PublishPlanBuilderManifestStore;
    private readonly pathMapper: PublishPathMapper;

    public constructor({
        projectRoot,
        manifestStore,
        pathMapper = new PublishPathMapper(),
    }: {
        projectRoot: string;
        manifestStore: PublishPlanBuilderManifestStore;
        pathMapper?: PublishPathMapper;
    }) {
        this.projectRoot = projectRoot;
        this.manifestStore = manifestStore;
        this.pathMapper = pathMapper;
    }

    public build({
        localSkillDir, localSkills, lock, lockSource, targetSource, newSkills, removeSkills,
    }: {
        localSkillDir: string;
        localSkills: Map<string, LocalSkill>;
        lock: LockData;
        lockSource: LockSourceMeta;
        targetSource: string;
        newSkills: string[];
        removeSkills: string[];
    }): PublishPlan {
        const items: PublishPlanItem[] = [];
        const warnings: string[] = [];
        const errors: string[] = [];
        const managedEntries = this.pathMapper.resolveManagedEntries(lockSource);
        const managedByName = new Map(managedEntries.map(entry => [entry.name.toLowerCase(), entry]));
        const removeRequestedSet = new Set(removeSkills.map((name: string) => name.toLowerCase()));
        const managedSourcePaths = new Set<string>();
        const selectedSkills = new Map<string, LocalSkill>();
        const directories: DirectoryPublishItem[] = [];
        const skippedMissingManagedEntries: SkillEntry[] = [];

        const targetSourceSkillsRoot = this.pathMapper.resolveSourceSkillsRootPrefix(managedEntries);
        if (!targetSourceSkillsRoot.ok) {
            return {
                items: [],
                deleteItems: [],
                warnings,
                errors: [`Cannot resolve target skills root for source "${targetSource}": ${targetSourceSkillsRoot.error}`],
            };
        }

        if (!isPathInside(localSkillDir, this.projectRoot) || hasSymlinkInPath(localSkillDir, this.projectRoot)) {
            return {
                items: [],
                deleteItems: [],
                warnings,
                errors: [`Unsafe local skills directory: ${localSkillDir}`],
            };
        }
        const localRootPrefix = this.pathMapper.normalizePosix(path.relative(this.projectRoot, localSkillDir));
        const skillReader = new SkillFrontmatterParser({ includeInternal: true });

        const managedDirectories = new Map<string, { source: string; sourcePath: string }>();
        Object.entries(lock.sources).forEach(([source, meta]) => {
            this.pathMapper.resolveManagedEntries(meta).forEach((entry) => {
                const directory = this.pathMapper.managedLocalDirectory(localSkillDir, entry);
                if (!directory) {
                    return;
                }
                const previous = managedDirectories.get(directory);
                if (previous && (previous.source !== source || previous.sourcePath !== entry.sourcePath)) {
                    errors.push(
                        `Managed destination collision at "${directory}": "${previous.source}" (${previous.sourcePath}) and "${source}" (${entry.sourcePath}).`,
                    );
                }
                managedDirectories.set(directory, { source, sourcePath: entry.sourcePath });
            });
        });
        if (errors.length > 0) {
            return { items: [], deleteItems: [], warnings, errors };
        }

        removeSkills.forEach((requestedSkill: string) => {
            if (!managedByName.has(requestedSkill.toLowerCase())) {
                errors.push(`Skill "${requestedSkill}" was requested via --remove-skill but is not managed by source "${targetSource}".`);
            }
        });

        managedEntries.forEach((entry) => {
            const directory = this.pathMapper.managedLocalDirectory(localSkillDir, entry, targetSourceSkillsRoot.prefix);
            if (!directory) {
                errors.push(`Managed skill "${entry.name}" resolves to the source skills root or an unsafe path and cannot be published or removed.`);
                return;
            }
            managedSourcePaths.add(entry.sourcePath);
            const declaration = path.join(directory, 'SKILL.md');
            if (hasSymlinkInPath(declaration, this.projectRoot)) {
                errors.push(`Unsafe managed skill path for "${entry.name}": ${declaration}`);
                return;
            }
            const present = fs.existsSync(declaration);
            const shouldRemove = removeRequestedSet.has(entry.name.toLowerCase());
            if (shouldRemove) {
                if (present) {
                    errors.push(`Skill "${entry.name}" is still present locally; remove it before using --remove-skill.`);
                    return;
                }

                items.push({
                    type: 'delete',
                    deleteKind: 'directory',
                    targetPath: entry.sourcePath,
                    skillName: entry.name,
                });
                return;
            }

            if (!present) {
                warnings.push(
                    `Skill "${entry.name}" is managed but missing locally; skipping upstream deletion. `
                    + `Use --remove-skill "${entry.name}" and --confirm-deletes to remove it upstream.`,
                );
                skippedMissingManagedEntries.push(entry);
                return;
            }

            const skill = fs.statSync(declaration).isFile()
                ? skillReader.parseSkillMd(directory, { basePath: this.projectRoot, searchPath: localSkillDir })
                : null;
            if (!skill) {
                errors.push(`Invalid local skill definition for "${entry.name}": ${declaration}`);
                return;
            }
            const localSkill = this.pathMapper.mapLocalSkill(this.projectRoot, skill);
            selectedSkills.set(localSkill.path, localSkill);
            const item: DirectoryPublishItem = {
                type: 'directory',
                localPath: localSkill.path,
                targetPath: entry.sourcePath,
            };
            items.push(item);
            directories.push(item);
            items.push(...this.collectDeletedSkillFiles(entry, localSkill));
        });

        if (newSkills.length > 0) {
            const globallyManaged = new Set(
                this.manifestStore.lockManagedSkills(lock.sources).map((name: string) => name.toLowerCase()),
            );
            const managedOwners = this.pathMapper.resolveManagedSkillOwners(lock.sources);
            const selected = new Set<string>();

            newSkills.forEach((requestedSkill: string) => {
                const localSkill = localSkills.get(requestedSkill.toLowerCase());
                if (!localSkill) {
                    errors.push(`Skill "${requestedSkill}" was requested via --new-skill but not found locally.`);
                    return;
                }

                const localSkillKey = localSkill.name.toLowerCase();
                if (selected.has(localSkillKey)) {
                    return;
                }
                const owner = managedDirectories.get(localSkill.path)?.source ?? managedOwners.get(localSkillKey);
                if (owner || globallyManaged.has(localSkillKey)) {
                    const ownerMsg = owner ? ` (already managed by source: ${owner})` : '';
                    errors.push(`Skill "${localSkill.name}" is not new${ownerMsg}.`);
                    return;
                }

                const relativeSkillPath = this.pathMapper.relativeToSkillsRoot(localSkill.sourcePath, localRootPrefix);
                if (!relativeSkillPath) {
                    errors.push(`Cannot map local skill "${localSkill.name}" under local skills root "${localRootPrefix}".`);
                    return;
                }

                const targetPath = this.pathMapper.normalizePosix(path.posix.join(targetSourceSkillsRoot.prefix, relativeSkillPath));
                if (managedSourcePaths.has(targetPath)) {
                    errors.push(`Skill "${localSkill.name}" conflicts with existing target path "${targetPath}".`);
                    return;
                }

                selected.add(localSkillKey);
                managedSourcePaths.add(targetPath);
                selectedSkills.set(localSkill.path, localSkill);
                items.push({
                    type: 'directory',
                    localPath: localSkill.path,
                    targetPath,
                    isNewSkill: true,
                });
            });
        }

        const upstreamDirectories = [...managedSourcePaths];
        upstreamDirectories.forEach((directory) => {
            const parent = upstreamDirectories.find(other => directory.startsWith(`${other}/`));
            if (parent) {
                errors.push(`Cannot publish overlapping skill directories "${parent}" and "${directory}".`);
            }
        });

        const selectedSharedFiles = new Set<string>();
        selectedSkills.forEach((localSkill) => {
            localSkill.sharedFiles.forEach((sharedFilePath: string) => selectedSharedFiles.add(sharedFilePath));
        });

        const copyResolver = new PublishSharedCopies({ directories, lockSource, schemaVersion: lock.schemaVersion });
        const sharedFileOwners = this.pathMapper.resolveSharedFileOwners(lock.sources, localRootPrefix);
        const selectedSharedTargetPaths = new Set<string>();
        [...selectedSharedFiles].sort((a, b) => a.localeCompare(b)).forEach((localSharedFilePath) => {
            const relativeSharedPath = this.pathMapper.relativeToSkillsRoot(localSharedFilePath, localRootPrefix);
            if (!relativeSharedPath) {
                errors.push(`Cannot map shared file "${localSharedFilePath}" under local skills root "${localRootPrefix}".`);
                return;
            }

            const targetSharedPath = this.pathMapper.normalizePosix(path.posix.join(targetSourceSkillsRoot.prefix, relativeSharedPath));
            const owner = sharedFileOwners.get(localSharedFilePath);
            if (owner && owner !== targetSource) {
                errors.push(`Shared file "${localSharedFilePath}" is already owned by source "${owner}".`);
                return;
            }

            const localPath = path.resolve(this.projectRoot, localSharedFilePath);
            if (!isPathInside(localPath, this.projectRoot)) {
                errors.push(`Shared file path escapes project root: ${localSharedFilePath}`);
                return;
            }
            if (hasSymlinkInPath(localPath, this.projectRoot)) {
                errors.push(`Shared file "${localSharedFilePath}" contains a symbolic link or invalid parent.`);
                return;
            }
            if (!fs.existsSync(localPath)) {
                errors.push(`Shared file "${localSharedFilePath}" does not exist locally.`);
                return;
            }
            if (!fs.statSync(localPath).isFile()) {
                errors.push(`Shared file "${localSharedFilePath}" is not a regular file.`);
                return;
            }

            selectedSharedTargetPaths.add(targetSharedPath);
            const sharedCopy = copyResolver.resolve(localPath, targetSharedPath);
            if (sharedCopy.error) {
                errors.push(sharedCopy.error);
            }
            else if (sharedCopy.useShared) {
                items.push({ type: 'file', localPath, targetPath: targetSharedPath, isSharedFile: true });
            }
        });

        const sharedDependents = new Map<string, Set<string>>();
        const recordDependency = (target: string, name: string): void => {
            const dependents = sharedDependents.get(target) ?? new Set<string>();
            dependents.add(name);
            sharedDependents.set(target, dependents);
        };
        selectedSkills.forEach((skill) => {
            skill.sharedFiles.forEach((file) => {
                const relative = this.pathMapper.relativeToSkillsRoot(file, localRootPrefix);
                if (relative) {
                    recordDependency(path.posix.join(targetSourceSkillsRoot.prefix, relative), skill.name);
                }
            });
        });
        skippedMissingManagedEntries.forEach((entry) => {
            entry.sharedFiles.forEach((file) => {
                recordDependency(file, entry.name);
            });
        });
        const protectedSharedPaths = new Set(skippedMissingManagedEntries.flatMap(entry => entry.sharedFiles));
        const warnedProtectedSharedPaths = new Set<string>();
        const previouslyManagedSharedFiles = this.pathMapper.collectSharedFilesFromSkillEntries(lockSource.skillEntries);
        previouslyManagedSharedFiles.forEach((targetSharedPath) => {
            if (selectedSharedTargetPaths.has(targetSharedPath) || copyResolver.hasSkillCopy(targetSharedPath)) {
                return;
            }
            if (protectedSharedPaths.has(targetSharedPath)) {
                if (!warnedProtectedSharedPaths.has(targetSharedPath)) {
                    warnings.push(
                        `Shared file "${targetSharedPath}" remains unmanaged for now because at least one missing managed skill `
                        + 'was not explicitly removed.',
                    );
                    warnedProtectedSharedPaths.add(targetSharedPath);
                }
                return;
            }

            items.push({
                type: 'delete',
                deleteKind: 'file',
                targetPath: targetSharedPath,
                isSharedFile: true,
            });
        });

        const deduplicated = items.filter(item => item.type !== 'delete' || item.deleteKind !== 'file' || !selectedSharedTargetPaths.has(item.targetPath));
        const deleteItems = deduplicated.filter((item): item is DeletePublishItem => item.type === 'delete');
        deleteItems.forEach((item) => {
            sharedDependents.forEach((dependents, sharedPath) => {
                const deletesDependency = item.deleteKind === 'directory'
                    ? sharedPath === item.targetPath || sharedPath.startsWith(`${item.targetPath}/`)
                    : sharedPath === item.targetPath;
                if (deletesDependency) {
                    const names = [...dependents].sort().map(name => `"${name}"`).join(', ');
                    const removal = item.deleteKind === 'directory' ? `skill "${item.skillName ?? item.targetPath}"` : `file "${item.targetPath}"`;
                    errors.push(`Cannot remove ${removal} while the shared file "${sharedPath}" is declared by ${names}.`);
                }
            });
        });
        return { items: deduplicated, deleteItems, warnings, errors };
    }

    private collectDeletedSkillFiles(entry: SkillEntry, localSkill: LocalSkill): DeletePublishItem[] {
        if (!entry.hash) {
            return [];
        }

        return entry.hash.files
            .filter((file) => {
                const localFilePath = path.resolve(localSkill.path, file.path);
                return isPathInside(localFilePath, localSkill.path) && !fs.existsSync(localFilePath);
            })
            .map(file => ({
                type: 'delete' as const,
                deleteKind: 'file' as const,
                targetPath: this.pathMapper.normalizePosix(path.posix.join(entry.sourcePath, file.path)),
                skillName: entry.name,
            }));
    }

    public formatDeleteItems(deleteItems: DeletePublishItem[]): string {
        const normalized = (Array.isArray(deleteItems) ? deleteItems : [])
            .map((item: DeletePublishItem) => {
                const kind = item.deleteKind === 'directory' ? 'directory' : 'file';
                const targetPath = this.pathMapper.normalizePosix(item.targetPath.trim());
                if (!targetPath) {
                    return null;
                }

                return `  - [${kind}] ${targetPath}`;
            })
            .filter(Boolean);

        if (normalized.length === 0) {
            return 'No delete paths resolved.';
        }

        return [
            'Planned delete paths:',
            ...normalized,
            '',
            'Re-run with --confirm-deletes to allow these deletions.',
        ].join('\n');
    }
}
