import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import Hashing from '../shared/Hashing';
import SourceWorkspace from '../source/SourceWorkspace';
import InstallationLockReader from '../manifest/InstallationLockReader';
import InstallationError from './InstallationError';
import type InstallationInventory from './InstallationInventory';
import type { SkillEntry } from '../types';
import type { GuardedFileWrite } from './ManagedFileTransaction';

/** Stages exact-commit bytes and verifies complete skill trees before any managed write. */
export default class InstallationSourceStager {
    public stage(lock: unknown, inventory: InstallationInventory, needed: Set<string>, affected = needed): GuardedFileWrite[] {
        const files = new Map<string, GuardedFileWrite>();
        const parsed = new InstallationLockReader().readLock(lock);
        Object.entries(parsed.sources).forEach(([source, metadata]) => {
            const required = inventory.files.filter(file => needed.has(file.path) && file.sources.some(origin => origin.source === source));
            const skills = metadata.skillEntries.filter(skill => this.affectedSkill(inventory, source, skill, affected));
            if (required.length === 0 && skills.length === 0) {
                return;
            }
            const result = new SourceWorkspace().withWorkspace(source, {
                resolvedCommit: metadata.resolved.resolvedCommit,
                detectDefaultBranch: false,
            }, (workspace) => {
                if (workspace.resolvedCommit !== metadata.resolved.resolvedCommit) {
                    throw new Error('Source workspace does not match the locked commit.');
                }
                skills.forEach((skill) => {
                    const directory = path.join(workspace.root, skill.sourcePath);
                    if (hasSymlinkInPath(directory, workspace.root) || !fs.lstatSync(directory).isDirectory() || !this.matchesTree(directory, skill)) {
                        throw new Error(`Source skill tree does not match the lock: ${skill.sourcePath}`);
                    }
                });
                required.forEach((file) => {
                    const origins = file.sources.filter(origin => origin.source === source);
                    origins.forEach((origin) => {
                        const sourcePath = path.join(workspace.root, origin.sourcePath);
                        if (hasSymlinkInPath(sourcePath, workspace.root) || !fs.lstatSync(sourcePath).isFile()) {
                            throw new Error(`Source is not a regular file: ${origin.sourcePath}`);
                        }
                        const content = fs.readFileSync(sourcePath);
                        const executable = (fs.statSync(sourcePath).mode & 0o111) !== 0;
                        if (Hashing.sha256Buffer(content) !== file.sha256
                            || (file.executable !== null && file.executable !== executable)) {
                            throw new Error(`Source file does not match the lock: ${origin.sourcePath}`);
                        }
                        if (needed.has(file.path)) {
                            files.set(file.path, { targetPath: file.path, content, executable: file.executable, sourceExecutable: executable });
                        }
                    });
                });
                return { ok: true as const };
            });
            if (!result.ok) {
                throw new InstallationError({ code: 'source-error', message: result.error });
            }
        });
        if ([...needed].some(file => !files.has(file))) {
            throw new InstallationError({ code: 'source-error', message: 'Required locked source bytes are unavailable.' });
        }
        return [...files.values()].sort((left, right) => left.targetPath.localeCompare(right.targetPath));
    }

    private affectedSkill(inventory: InstallationInventory, source: string, skill: SkillEntry, affected: Set<string>): boolean {
        const owner = `${source}#skill:${skill.name}`;
        return inventory.files.some(file => file.kind === 'skill' && file.owners.includes(owner) && file.path.endsWith('/SKILL.md')
            && [...affected].some(relative => relative.startsWith(`${path.posix.dirname(file.path)}/`)));
    }

    private matchesTree(directory: string, skill: SkillEntry): boolean {
        return Hashing.matchesDirectoryHash(Hashing.hashDirectory(directory), skill.hash);
    }
}
