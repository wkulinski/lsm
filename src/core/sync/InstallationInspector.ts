import fs from 'node:fs';
import path from 'node:path';

import Hashing from '../shared/Hashing';
import { hasSymlinkInPath } from '../filesystem/PathUtils';
import type { InstallationCheckResult, InstallationDiagnostic, InstallationPathResult } from '../types/installation';
import InstallationInventory, { type InstallationFile } from './InstallationInventory';
import InstallationError from './InstallationError';
import type { ManagedFileObservation } from './ManagedFileTransaction';

interface Observation {
    path: string;
    stat?: fs.Stats;
    blocked?: boolean;
}

interface InspectionContext {
    root: string;
    targets: Map<string, InstallationFile>;
    previous: Map<string, InstallationFile>;
    results: Map<string, InstallationPathResult>;
    errors: InstallationDiagnostic[];
    observations: Map<string, ManagedFileObservation>;
}

/** Pure filesystem observation: no source access, persistence or mutation adapters. */
export default class InstallationInspector {
    public inspect({ root, target, baseline, observations = new Map() }: {
        root: string;
        target: InstallationInventory;
        baseline?: InstallationInventory;
        observations?: Map<string, ManagedFileObservation>;
    }): InstallationCheckResult {
        const context: InspectionContext = {
            root,
            targets: new Map(target.files.map(file => [file.path, file])),
            previous: new Map((baseline?.files ?? []).map(file => [file.path, file])),
            results: new Map(),
            errors: [],
            observations,
        };
        if (hasSymlinkInPath(root, path.parse(path.resolve(root)).root) || !fs.lstatSync(root).isDirectory()) {
            return { status: 'error', exitCode: 1, paths: [], errors: [{ code: 'unsafe-path', path: root, message: 'Project root must be a real directory without symlink parents.' }] };
        }
        const paths = [...new Set([...context.targets.keys(), ...context.previous.keys()])].sort();
        paths.forEach((filePath) => {
            try {
                this.inspectPath(context, filePath);
            }
            catch (error) {
                context.errors.push({ code: 'filesystem-error', path: filePath, message: error instanceof Error ? error.message : String(error) });
                this.record(context, filePath, 'conflict', 'File could not be inspected safely.');
            }
        });
        const unmanagedExtras = this.unmanagedExtras(context);
        const pathResults = [...context.results.values()].sort((left, right) => left.path.localeCompare(right.path));
        const compliant = context.errors.length === 0 && pathResults.every(entry => entry.state === 'current');
        if (compliant) {
            return { status: 'compliant', exitCode: 0, paths: pathResults, unmanagedExtras, errors: [] };
        }
        const blocked = pathResults.some(entry => ['modified', 'unproven', 'conflict'].includes(entry.state));
        return { status: context.errors.length > 0 ? 'error' : blocked ? 'conflict' : 'repairable', exitCode: 1, paths: pathResults, unmanagedExtras, errors: context.errors };
    }

    private inspectPath(context: InspectionContext, filePath: string): void {
        const desired = context.targets.get(filePath);
        const old = context.previous.get(filePath);
        const observed = this.observe(context, filePath);
        if (observed.stat?.isSymbolicLink()) {
            context.errors.push({ code: 'unsafe-path', path: observed.path, message: 'Installation path contains a symbolic link.' });
            this.record(context, observed.path, 'conflict', 'Symbolic links are never installation evidence.');
            this.record(context, filePath, 'conflict', 'Blocked by a symbolic link.');
            return;
        }
        if (observed.blocked) {
            this.inspectBlocked(context, filePath, observed);
            return;
        }
        if (!observed.stat) {
            if (desired) {
                this.record(context, filePath, 'missing', 'Managed file is absent.');
            }
            return;
        }
        if (observed.stat.isDirectory()) {
            this.inspectDirectory(context, filePath);
            return;
        }
        if (!observed.stat.isFile()) {
            this.record(context, filePath, 'conflict', 'Installation object is not a regular file.');
            return;
        }
        if (desired && this.matches(context, desired)) {
            this.record(context, filePath, 'current', 'File matches the lock.');
            return;
        }
        if (old && this.matches(context, old)) {
            this.record(context, filePath, desired ? 'outdated' : 'obsolete', desired ? 'File matches the verified baseline, not the target.' : 'Unchanged baseline file is obsolete.');
            return;
        }
        this.record(context, filePath, old ? 'modified' : 'unproven', old ? 'File differs from both baseline and target.' : 'Non-target content has no verified history.');
    }

    private inspectBlocked(context: InspectionContext, filePath: string, observed: Observation): void {
        const targetParent = context.targets.get(observed.path);
        if (!context.targets.has(filePath) && targetParent && observed.stat?.isFile() && this.matches(context, targetParent)) {
            // A verified target file makes an obsolete baseline descendant absent.
            return;
        }
        const blocker = context.previous.get(observed.path);
        if (context.targets.has(filePath) && blocker && observed.stat?.isFile() && this.matches(context, blocker)) {
            this.record(context, filePath, 'outdated', 'Verified baseline file must become a directory.');
            return;
        }
        this.record(context, observed.path, 'conflict', 'Non-directory parent is not a verified baseline file.');
        this.record(context, filePath, 'conflict', 'Blocked by a non-directory parent.');
    }

    private inspectDirectory(context: InspectionContext, filePath: string): void {
        if (!context.targets.has(filePath)) {
            if (![...context.targets.keys()].some(entry => entry.startsWith(`${filePath}/`))) {
                this.record(context, filePath, 'conflict', 'A baseline file has been replaced by an unproven directory.');
            }
            return;
        }
        const owned = [...context.previous.keys()].some(entry => entry.startsWith(`${filePath}/`));
        const blockers = this.directoryBlockers(context, filePath);
        if (owned && blockers.length === 0) {
            this.record(context, filePath, 'outdated', 'Verified baseline directory must become a file.');
            return;
        }
        this.record(context, filePath, 'conflict', 'Directory replacement lacks complete baseline evidence.');
        blockers.forEach((blocker) => {
            this.record(context, blocker, 'conflict', 'Unmanaged or changed directory member blocks replacement.');
        });
    }

    private record(context: InspectionContext, filePath: string, state: InstallationPathResult['state'], reason: string): void {
        const rank = { current: 0, missing: 1, outdated: 2, obsolete: 2, unproven: 3, modified: 4, conflict: 5 };
        const existing = context.results.get(filePath);
        if (!existing || rank[state] > rank[existing.state]) {
            context.results.set(filePath, { path: filePath, state, reason, owners: [...(context.targets.get(filePath)?.owners ?? context.previous.get(filePath)?.owners ?? [])] });
        }
    }

    private observe(context: InspectionContext, relative: string): Observation {
        const observed = this.observePath(context.root, relative);
        if (!observed.stat) {
            this.capture(context, relative, { kind: 'absent' });
        }
        else if (observed.blocked) {
            this.captureObject(context, observed.path, observed.stat, relative);
        }
        else {
            this.captureObject(context, observed.path, observed.stat);
        }
        return observed;
    }

    /** Structural traversal for unowned paths never opens their content. */
    private observePath(root: string, relative: string): Observation {
        const segments = relative.split('/');
        for (let index = 1; index <= segments.length; index += 1) {
            const current = segments.slice(0, index).join('/');
            const stat = this.stat(path.join(root, current));
            if (!stat) {
                return { path: relative };
            }
            if (stat.isSymbolicLink() || (index < segments.length && !stat.isDirectory())) {
                return { path: current, stat, blocked: true };
            }
            if (index === segments.length) {
                return { path: current, stat };
            }
        }
        return { path: relative };
    }

    private captureObject(context: InspectionContext, relative: string, stat: fs.Stats, descendant?: string): void {
        if (stat.isFile()) {
            const file = { sha256: Hashing.sha256File(path.join(context.root, relative)), mode: stat.mode & 0o7777 };
            this.capture(context, relative, { kind: 'file', ...file });
            if (descendant) {
                this.capture(context, descendant, { kind: 'blocked', ancestor: relative, ...file });
            }
        }
        else if (stat.isDirectory()) {
            this.capture(context, relative, { kind: 'directory', entries: fs.readdirSync(path.join(context.root, relative)).sort(), mode: stat.mode & 0o7777 });
        }
    }

    private stat(filePath: string): fs.Stats | null {
        try {
            return fs.lstatSync(filePath);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    }

    private matches(context: InspectionContext, file: InstallationFile): boolean {
        const observed = context.observations.get(file.path);
        return observed?.kind === 'file'
            && (file.executable === null || file.executable === ((observed.mode & 0o111) !== 0))
            && observed.sha256 === file.sha256;
    }

    private capture(context: InspectionContext, relative: string, observed: ManagedFileObservation): void {
        const previous = context.observations.get(relative);
        if (previous && JSON.stringify(previous) !== JSON.stringify(observed)) {
            throw new InstallationError({ code: 'concurrent-change', path: relative, message: 'Managed path changed during inspection.' });
        }
        context.observations.set(relative, observed);
    }

    private directoryBlockers(context: InspectionContext, relative: string): string[] {
        const observed = this.observe(context, relative);
        if (!observed.stat?.isDirectory() || observed.blocked) {
            const previous = context.previous.get(relative);
            return observed.stat?.isFile() && previous && this.matches(context, previous) ? [] : [relative];
        }
        if (![...context.previous.keys()].some(file => file.startsWith(`${relative}/`))) {
            return [relative];
        }
        return fs.readdirSync(path.join(context.root, relative)).flatMap(name => this.directoryBlockers(context, `${relative}/${name}`));
    }

    private unmanagedExtras(context: InspectionContext): string[] {
        const managed = new Map([...context.previous, ...context.targets]);
        const roots = new Set([...managed.values()]
            .filter(file => file.kind === 'skill' && file.path.endsWith('/SKILL.md'))
            .map(file => path.posix.dirname(file.path)));
        const extras = new Set<string>();
        const visit = (relative: string): void => {
            const observed = this.observePath(context.root, relative);
            if (!observed.stat || (observed.blocked && observed.path !== relative)) {
                return;
            }
            if (observed.stat.isDirectory()) {
                fs.readdirSync(path.join(context.root, relative)).sort().forEach((name) => {
                    visit(`${relative}/${name}`);
                });
            }
            else if (!managed.has(relative)) {
                extras.add(relative);
            }
        };
        roots.forEach((directory) => {
            try {
                const observed = this.observePath(context.root, directory);
                if (!observed.blocked && observed.stat?.isDirectory()) {
                    visit(directory);
                }
            }
            catch (error) {
                context.errors.push({ code: 'filesystem-error', path: directory, message: error instanceof Error ? error.message : String(error) });
            }
        });
        return [...extras].sort();
    }
}
