import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath } from '../filesystem/PathUtils';
import Hashing from '../shared/Hashing';
import InstallationError, { installationPath } from './InstallationError';
import type { InstallationChange } from '../types/installation';

export interface GuardedFileWrite {
    targetPath: string;
    content: Buffer;
    executable: boolean | null;
    sourceExecutable: boolean;
}

export type ManagedFileObservation = { kind: 'absent' } | { kind: 'directory'; entries: string[]; mode: number }
    | { kind: 'file'; sha256: string; mode: number } | { kind: 'blocked'; ancestor: string; sha256: string; mode: number };

type Observation = ManagedFileObservation;

interface Undo {
    path: string;
    before: Observation;
    after: Observation;
    content?: Buffer;
}

export interface GuardedFilePlan {
    writes: GuardedFileWrite[];
    removals: string[];
    directories: string[];
    observations: Map<string, Observation>;
}

/** Guarded journal session. The caller retains it until final verification and promotion. */
export default class ManagedFileTransaction {
    private readonly undo: Undo[] = [];
    public readonly changes: InstallationChange[] = [];

    public constructor(private readonly root: string, private readonly stagingDirectory: string, private readonly operationId: string) {}

    public static stagePath(directory: string, operationId: string, target: string): string {
        return path.join(directory, `.${operationId}-${Hashing.sha256Buffer(Buffer.from(target))}.stage`);
    }

    public static plan(root: string, writes: GuardedFileWrite[], removals: string[], evidence?: ReadonlyMap<string, Observation>): GuardedFilePlan {
        const transaction = new ManagedFileTransaction(root, root, 'planning');
        const observations = new Map<string, Observation>();
        const directories: string[] = [];
        const collectDirectories = (relative: string): void => {
            const state = transaction.observe(relative);
            if (state.kind !== 'directory') {
                return;
            }
            directories.push(relative);
            state.entries.forEach((name) => {
                collectDirectories(`${relative}/${name}`);
            });
        };
        writes.forEach((file) => {
            collectDirectories(file.targetPath);
        });
        [...writes.map(file => file.targetPath), ...removals, ...directories].forEach((relative) => {
            const observed = transaction.observe(relative);
            const expected = evidence?.get(relative);
            if (evidence && (!expected || JSON.stringify(expected) !== JSON.stringify(observed))) {
                throw new InstallationError({ code: 'concurrent-change', path: relative, message: 'Managed path changed since the inspection that authorized restoration.' });
            }
            observations.set(relative, expected ?? observed);
        });
        return { writes, removals: [...removals].sort(), directories: directories.sort((a, b) => b.split('/').length - a.split('/').length), observations };
    }

    public apply(plan: GuardedFilePlan, validateConfiguration: () => void): void {
        // Recheck the complete plan before the first managed mutation, then each operation again.
        validateConfiguration();
        plan.observations.forEach((state, relative) => {
            this.expect(relative, state);
        });
        this.assertSameFilesystem(plan);
        plan.removals.forEach((relative) => {
            const state = plan.observations.get(relative);
            if (state?.kind !== 'file') {
                return;
            }
            const content = fs.readFileSync(this.absolute(relative));
            validateConfiguration();
            this.expect(relative, state);
            fs.unlinkSync(this.absolute(relative));
            this.undo.push({ path: relative, before: state, after: { kind: 'absent' }, content });
            this.changes.push({ path: relative, action: 'remove' });
        });
        plan.directories.forEach((relative) => {
            const original = plan.observations.get(relative);
            if (original?.kind !== 'directory') {
                throw new Error('Missing managed directory observation.');
            }
            const expected: Observation = { ...original, entries: [] };
            validateConfiguration();
            this.expect(relative, expected);
            fs.rmdirSync(this.absolute(relative));
            this.undo.push({ path: relative, before: expected, after: { kind: 'absent' } });
        });
        plan.writes.forEach((file) => {
            const observed = plan.observations.get(file.targetPath);
            if (!observed) {
                throw new Error('Missing managed write observation.');
            }
            const expected = observed.kind === 'directory' || observed.kind === 'blocked' ? { kind: 'absent' as const } : observed;
            this.ensureParents(file.targetPath, validateConfiguration);
            const temporary = ManagedFileTransaction.stagePath(this.stagingDirectory, this.operationId, file.targetPath);
            this.assertStagingDirectory();
            const creationMode = (file.executable ?? file.sourceExecutable) ? 0o777 : 0o666;
            const descriptor = fs.openSync(temporary, 'wx', observed.kind === 'file' ? 0o600 : creationMode);
            try {
                fs.writeFileSync(descriptor, file.content);
                if (observed.kind === 'file') {
                    fs.fchmodSync(descriptor, this.writeMode(file, observed));
                }
                fs.fsyncSync(descriptor);
            }
            finally {
                fs.closeSync(descriptor);
            }
            const content = expected.kind === 'file' ? fs.readFileSync(this.absolute(file.targetPath)) : null;
            validateConfiguration();
            this.expect(file.targetPath, expected);
            this.assertStagingDirectory();
            const staged = fs.lstatSync(temporary);
            if (!staged.isFile() || Hashing.sha256File(temporary) !== Hashing.sha256Buffer(file.content)) {
                throw new InstallationError({ code: 'concurrent-change', path: file.targetPath, message: 'Staged managed content changed before replacement.' });
            }
            const after: Observation = { kind: 'file', sha256: Hashing.sha256Buffer(file.content), mode: staged.mode & 0o7777 };
            fs.renameSync(temporary, this.absolute(file.targetPath));
            this.undo.push({ path: file.targetPath, before: expected, after, ...(content ? { content } : {}) });
            this.changes.push({ path: file.targetPath, action: 'write' });
        });
    }

    /** Inverse operations require the exact result we wrote, including absence after deletion. */
    public rollback(): boolean {
        let complete = true;
        for (const entry of [...this.undo].reverse()) {
            try {
                this.undoEntry(entry);
                const change = this.changes.findIndex(candidate => candidate.path === entry.path);
                this.removeChange(change);
            }
            catch {
                complete = false;
            }
        }
        return complete;
    }

    private removeChange(index: number): void {
        if (index >= 0) {
            this.changes.splice(index, 1);
        }
    }

    private undoEntry(entry: Undo): void {
        this.expect(entry.path, entry.after);
        if (entry.before.kind === 'directory') {
            fs.mkdirSync(this.absolute(entry.path), { mode: entry.before.mode });
            fs.chmodSync(this.absolute(entry.path), entry.before.mode);
            return;
        }
        if (entry.before.kind === 'file' && entry.content) {
            this.restoreFile(entry, entry.content, entry.before.mode);
            return;
        }
        if (entry.after.kind === 'directory') {
            fs.rmdirSync(this.absolute(entry.path));
            return;
        }
        fs.unlinkSync(this.absolute(entry.path));
    }

    private restoreFile(entry: Undo, content: Buffer, mode: number): void {
        this.assertStagingDirectory();
        const temporary = ManagedFileTransaction.stagePath(this.stagingDirectory, this.operationId, `rollback/${entry.path}`);
        const descriptor = fs.openSync(temporary, 'wx', mode);
        try {
            fs.writeFileSync(descriptor, content);
            fs.fchmodSync(descriptor, mode);
            fs.fsyncSync(descriptor);
        }
        finally {
            fs.closeSync(descriptor);
        }
        this.expect(entry.path, entry.after);
        fs.renameSync(temporary, this.absolute(entry.path));
    }

    private ensureParents(relative: string, validateConfiguration: () => void): void {
        const parts = relative.split('/');
        for (let index = 1; index < parts.length; index += 1) {
            const parent = parts.slice(0, index).join('/');
            const current = this.observe(parent);
            if (current.kind === 'absent') {
                validateConfiguration();
                this.expect(parent, current);
                fs.mkdirSync(this.absolute(parent));
                this.undo.push({ path: parent, before: current, after: { kind: 'directory', entries: [], mode: fs.lstatSync(this.absolute(parent)).mode & 0o7777 } });
            }
            else if (current.kind !== 'directory') {
                throw new InstallationError({ code: 'concurrent-change', path: parent, message: 'Managed parent is no longer a directory.' });
            }
        }
    }

    private expect(relative: string, expected: Observation): void {
        if (JSON.stringify(this.observe(relative)) !== JSON.stringify(expected)) {
            throw new InstallationError({ code: 'concurrent-change', path: relative, message: 'Managed path changed after planning; retry inspection before restoration.' });
        }
    }

    private observe(relative: string): Observation {
        this.absolute(relative);
        if (hasSymlinkInPath(this.root, path.parse(this.root).root) || !fs.lstatSync(this.root).isDirectory()) {
            throw new InstallationError({ code: 'unsafe-path', path: this.root, message: 'Managed root contains an unsafe path.' });
        }
        const parts = relative.split('/');
        for (let index = 1; index <= parts.length; index += 1) {
            const current = parts.slice(0, index).join('/');
            const stat = this.stat(current);
            if (!stat) {
                return { kind: 'absent' };
            }
            if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
                throw new InstallationError({ code: 'unsafe-path', path: current, message: 'Managed path must contain only regular files and real directories.' });
            }
            if (stat.isFile()) {
                const file = { sha256: Hashing.sha256File(this.absolute(current)), mode: stat.mode & 0o7777 };
                return index === parts.length ? { kind: 'file', ...file } : { kind: 'blocked', ancestor: current, ...file };
            }
            if (index === parts.length) {
                return { kind: 'directory', entries: fs.readdirSync(this.absolute(current)).sort(), mode: stat.mode & 0o7777 };
            }
        }
        throw new Error('Invalid managed observation.');
    }

    private stat(relative: string): fs.Stats | null {
        try {
            return fs.lstatSync(this.absolute(relative));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    }

    private absolute(relative: string): string {
        return path.join(this.root, installationPath(relative));
    }

    private assertStagingDirectory(): void {
        if (hasSymlinkInPath(this.stagingDirectory, path.parse(this.stagingDirectory).root)
            || !fs.lstatSync(this.stagingDirectory).isDirectory()) {
            throw new InstallationError({ code: 'unsafe-path', path: this.stagingDirectory, message: 'Managed staging directory is unsafe.' });
        }
    }

    private writeMode(file: GuardedFileWrite, observed: Extract<Observation, { kind: 'file' }>): number {
        if (file.executable === null) {
            return observed.mode;
        }
        return file.executable ? observed.mode | 0o111 : observed.mode & ~0o111;
    }

    /** State-local staging cannot atomically rename across devices, including during rollback. */
    private assertSameFilesystem(plan: GuardedFilePlan): void {
        this.assertStagingDirectory();
        const device = fs.lstatSync(this.stagingDirectory).dev;
        plan.observations.forEach((_state, relative) => {
            let current = path.dirname(this.absolute(relative));
            while (!fs.existsSync(current)) {
                current = path.dirname(current);
            }
            if (fs.lstatSync(current).dev !== device) {
                throw new InstallationError({ code: 'restore-failed', path: relative, message: 'Managed installation and recovery staging must be on the same filesystem; no managed files were changed.' });
            }
        });
    }
}
