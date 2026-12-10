import path from 'node:path';

import InstallationError, { installationPath } from './InstallationError';

interface Origin {
    source: string;
    sourcePath: string;
}

interface FileDestination extends Origin {
    sha256?: string;
    executable?: boolean | null;
}

function sameOrigin(left: Origin, right: Origin): boolean {
    return left.source === right.source && left.sourcePath === right.sourcePath;
}

export function destinationConflict(targetPath: string, left: Origin, right: Origin): InstallationError {
    return new InstallationError({
        code: 'ownership-conflict',
        path: targetPath,
        message: `Managed destination collision at "${targetPath}": "${left.source}" (${left.sourcePath}) and "${right.source}" (${right.sourcePath}).`,
    });
}

export default class DestinationOwnership {
    public readonly directories = new Map<string, Origin>();
    public readonly files = new Map<string, FileDestination>();
    private readonly skillMembers = new Set<string>();

    public addSkill(directory: string, origin: Origin, members: { path: string; sha256: string }[]): void {
        installationPath(directory);
        const previous = this.directories.get(directory);
        if (previous && !sameOrigin(previous, origin)) {
            throw destinationConflict(directory, previous, origin);
        }

        this.directories.set(directory, origin);
        members.forEach((member) => {
            installationPath(member.path);
            const target = `${directory}/${member.path}`;
            this.skillMembers.add(target);
            this.addFile(target, { ...origin, sourcePath: `${origin.sourcePath}/${member.path}`, sha256: member.sha256 });
        });
    }

    public addFile(target: string, origin: FileDestination): void {
        installationPath(target);
        const previous = this.files.get(target);
        if (previous && (!sameOrigin(previous, origin)
            || (typeof previous.sha256 === 'string' && typeof origin.sha256 === 'string' && previous.sha256 !== origin.sha256)
            || (typeof previous.executable === 'boolean' && typeof origin.executable === 'boolean' && previous.executable !== origin.executable))) {
            throw destinationConflict(target, previous, origin);
        }

        this.files.set(target, {
            ...origin,
            sha256: origin.sha256 ?? previous?.sha256,
            executable: origin.executable ?? previous?.executable,
        });
    }

    public validate(): void {
        this.directories.forEach((origin, target) => {
            this.assertNoAncestorFile(target, origin);
            const file = this.files.get(target);
            if (file) {
                throw destinationConflict(target, origin, file);
            }
        });
        this.files.forEach((origin, target) => {
            this.assertNoAncestorFile(target, origin);
            for (let parent = path.posix.dirname(target); parent !== '.'; parent = path.posix.dirname(parent)) {
                const skill = this.directories.get(parent);
                if (skill && (!this.skillMembers.has(target)
                    || !sameOrigin(origin, { ...skill, sourcePath: `${skill.sourcePath}/${target.slice(parent.length + 1)}` }))) {
                    throw destinationConflict(target, skill, origin);
                }
            }
        });
    }

    public retainedPaths(): Set<string> {
        const retained = new Set([...this.files.keys(), ...this.directories.keys()]);
        retained.forEach((target) => {
            const parent = path.posix.dirname(target);
            if (parent !== '.') {
                retained.add(parent);
            }
        });
        return retained;
    }

    public isSkillMember(target: string): boolean {
        return this.skillMembers.has(target);
    }

    private assertNoAncestorFile(target: string, origin: Origin): void {
        for (let parent = path.posix.dirname(target); parent !== '.'; parent = path.posix.dirname(parent)) {
            const file = this.files.get(parent);
            if (file) {
                throw destinationConflict(parent, file, origin);
            }
        }
    }
}
