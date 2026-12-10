import fs from 'node:fs';
import path from 'node:path';

import { hasExecutableBit } from '../filesystem/FilePermissions';
import { hasSymlinkInPath, isPathInside } from '../filesystem/PathUtils';
import { lockManagedSharedFileHashes } from '../manifest/lockMappers';
import Hashing from '../shared/Hashing';
import type { LockSourceMeta, ManagedFileHash } from '../types';
import type { DirectoryPublishItem } from './PublishPlanBuilder';

interface Baseline {
    sha256: string;
    executable?: boolean;
}

export default class PublishSharedCopies {
    private readonly directories: DirectoryPublishItem[];
    private readonly baselines = new Map<string, Baseline>();

    public constructor({ directories, lockSource, schemaVersion }: {
        directories: DirectoryPublishItem[];
        lockSource: LockSourceMeta;
        schemaVersion: number;
    }) {
        this.directories = directories;
        lockSource.skillEntries.forEach((entry) => {
            entry.hash?.files.forEach(file => this.baselines.set(`${entry.sourcePath}/${file.path}`, { sha256: file.sha256 }));
        });
        lockManagedSharedFileHashes(lockSource).forEach(({ path: target, hash }) => {
            this.baselines.set(target, schemaVersion >= 6 ? hash : { sha256: hash.sha256 });
        });
    }

    public hasSkillCopy(target: string): boolean {
        const skillCopy = this.findSkillCopy(target);
        return Boolean(skillCopy && !hasSymlinkInPath(skillCopy.path, skillCopy.root)
            && fs.existsSync(skillCopy.path) && fs.statSync(skillCopy.path).isFile());
    }

    public resolve(sharedPath: string, target: string): { useShared: boolean; error?: string } {
        const skillCopy = this.findSkillCopy(target);
        if (!skillCopy) {
            return { useShared: true };
        }
        if (hasSymlinkInPath(skillCopy.path, skillCopy.root)) {
            return { useShared: false, error: `Unsafe skill copy of shared file "${target}": ${skillCopy.path}` };
        }
        if (!fs.existsSync(skillCopy.path)) {
            return { useShared: true };
        }
        if (!fs.statSync(skillCopy.path).isFile()) {
            return { useShared: false, error: `Skill copy of shared file "${target}" is not a regular file: ${skillCopy.path}` };
        }
        if (skillCopy.path === sharedPath) {
            return { useShared: false };
        }

        const inSkill = this.hashFile(skillCopy.path);
        const shared = this.hashFile(sharedPath);
        if (this.matches(inSkill, shared)) {
            return { useShared: false };
        }
        const baseline = this.baselines.get(target);
        if (baseline) {
            const skillUnchanged = this.matches(inSkill, baseline);
            const sharedUnchanged = this.matches(shared, baseline);
            if (skillUnchanged !== sharedUnchanged) {
                return { useShared: skillUnchanged };
            }
        }

        return {
            useShared: false,
            error: `Conflicting local copies for upstream file "${target}": "${skillCopy.path}" and "${sharedPath}". Make the copies agree before publishing.`,
        };
    }

    private findSkillCopy(target: string): { path: string; root: string } | null {
        const directory = this.directories.find(item => target.startsWith(`${item.targetPath}/`));
        if (!directory) {
            return null;
        }
        const copyPath = path.resolve(directory.localPath, target.slice(directory.targetPath.length + 1));
        return isPathInside(copyPath, directory.localPath) ? { path: copyPath, root: directory.localPath } : null;
    }

    private hashFile(filePath: string): ManagedFileHash {
        return { sha256: Hashing.sha256File(filePath), executable: hasExecutableBit(fs.statSync(filePath).mode) };
    }

    private matches(observed: ManagedFileHash, expected: Baseline): boolean {
        return observed.sha256 === expected.sha256
            && (typeof expected.executable !== 'boolean' || observed.executable === expected.executable);
    }
}
