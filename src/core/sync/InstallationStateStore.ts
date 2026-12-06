import fs from 'node:fs';
import path from 'node:path';

import { hasSymlinkInPath, isPathInside } from '../filesystem/PathUtils';
import Hashing from '../shared/Hashing';
import type { InstallationCheckResult } from '../types/installation';
import InstallationError from './InstallationError';
import InstallationInventory from './InstallationInventory';
import InstallationInspector from './InstallationInspector';
import ManagedFileTransaction from './ManagedFileTransaction';

interface ConfigurationIdentity {
    manifestPath: string;
    lockPath: string;
}

export interface InstallationBaseline {
    operationId: string;
    inventory: InstallationInventory;
    rawLock: unknown;
}

export interface InstallationPending {
    schemaVersion: 1;
    operationId: string;
    configurationHashes: string[];
    targetLock: unknown;
    baselineLock: unknown;
}

/** Internal persistence boundary. Reading never creates or adopts state. */
export default class InstallationStateStore {
    public readonly root: string;
    public readonly directory: string;
    public readonly filePath: string;
    public readonly pendingPath: string;
    private readonly identity: ConfigurationIdentity;

    public constructor({ root, manifestPath, lockPath }: { root: string; manifestPath: string; lockPath: string }) {
        this.root = path.resolve(root);
        this.identity = {
            manifestPath: path.relative(this.root, path.resolve(this.root, manifestPath)).split(path.sep).join('/'),
            lockPath: path.relative(this.root, path.resolve(this.root, lockPath)).split(path.sep).join('/'),
        };
        this.directory = path.join(this.root, 'var/lsm/installation-state');
        const key = Hashing.sha256Buffer(Buffer.from(JSON.stringify(this.identity)));
        this.filePath = path.join(this.directory, `${key}.json`);
        this.pendingPath = path.join(this.directory, `${key}.pending.json`);
        this.configurationPaths().forEach((input) => {
            if (this.overlaps(input, this.directory)) {
                this.unsafe(input, 'Installation state overlaps input configuration.');
            }
        });
        this.assertSafeConfigurationPaths();
    }

    public read(): InstallationBaseline | null {
        try {
            this.assertSafeConfigurationPaths();
            this.assertSafeStatePath();
            const stat = this.stat(this.filePath);
            if (!stat) {
                return null;
            }
            const state: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (!state || typeof state !== 'object' || Array.isArray(state)) {
                this.invalid('Expected an installation state object.');
            }
            const record = state as { [key: string]: unknown };
            if (record.schemaVersion !== 1) {
                throw new InstallationError({ code: 'unsupported-installation-state', path: this.filePath, message: 'Unsupported installation state schemaVersion.' });
            }
            if (Object.keys(record).sort().join(',') !== 'files,identity,lock,operationId,schemaVersion'
                || !this.validIdentity(record.identity) || !this.validOperationId(record.operationId)) {
                this.invalid('Invalid installation state identity or metadata.');
            }
            const inventory = this.validateLock(record.lock);
            // Legacy inventories used locale/source traversal order. Compare all evidence
            // independently of array order, retaining explicit null and duplicate checks.
            if (InstallationInventory.serializeFiles(record.files) !== InstallationInventory.serializeFiles(inventory.files)) {
                this.invalid('Installation state inventory does not match its lock evidence.');
            }
            return { operationId: record.operationId, inventory, rawLock: record.lock };
        }
        catch (error) {
            if (error instanceof InstallationError && ['unsafe-path', 'invalid-installation-state', 'unsupported-installation-state'].includes(error.diagnostic.code)) {
                throw error;
            }
            return this.invalid(error instanceof Error ? error.message : String(error));
        }
    }

    public configurationHashes(): string[] {
        this.assertSafeConfigurationPaths();
        return this.configurationPaths().map(input => Hashing.sha256File(input));
    }

    public hasPending(): boolean {
        this.assertSafeStatePath();
        return this.stat(this.pendingPath) !== null;
    }

    /** Intent supplies validated historical evidence after an interrupted first-use migration. */
    public readPending(): InstallationPending | null {
        this.assertSafeStatePath();
        if (!this.safePendingStat()) {
            return null;
        }
        try {
            const value: unknown = JSON.parse(fs.readFileSync(this.pendingPath, 'utf8'));
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                this.invalid('Invalid pending installation intent.');
            }
            const record = value as { [key: string]: unknown };
            if (Object.keys(record).sort().join(',') !== 'baselineLock,configurationHashes,identity,operationId,schemaVersion,targetLock'
                || record.schemaVersion !== 1 || !this.validIdentity(record.identity) || !this.validOperationId(record.operationId)
                || !Array.isArray(record.configurationHashes) || record.configurationHashes.length !== 2
                || !record.configurationHashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
                this.invalid('Invalid pending installation metadata.');
            }
            this.validateLock(record.targetLock);
            if (record.baselineLock !== null) {
                this.validateLock(record.baselineLock);
            }
            return {
                schemaVersion: 1,
                operationId: record.operationId,
                configurationHashes: record.configurationHashes as string[],
                targetLock: record.targetLock,
                baselineLock: record.baselineLock,
            };
        }
        catch (error) {
            if (error instanceof InstallationError) {
                throw error;
            }
            return this.invalid('Pending installation intent cannot be read safely.');
        }
    }

    public prepare(pending: InstallationPending): void {
        this.validateLock(pending.targetLock);
        if (pending.baselineLock !== null) {
            this.validateLock(pending.baselineLock);
        }
        if (!this.validOperationId(pending.operationId)) {
            this.invalid('Invalid pending operationId.');
        }
        this.createDirectory();
        this.assertSafeStatePath();
        this.safePendingStat();
        const temporary = this.intentPath(pending.operationId);
        const payload = this.intentPayload(pending);
        const descriptor = fs.openSync(temporary, 'wx', 0o600);
        const identity = fs.fstatSync(descriptor);
        try {
            fs.writeFileSync(descriptor, payload);
            fs.fsyncSync(descriptor);
            this.assertSafeStatePath();
            const staged = this.stat(temporary);
            if (!staged?.isFile() || !this.sameFile(staged, identity) || fs.readFileSync(temporary, 'utf8') !== payload) {
                this.invalid('Pending intent changed before publication.');
            }
            // An exclusive hard link publishes a complete intent without replacing an
            // operation that appeared after planning. No managed writes precede it.
            this.safePendingStat();
            fs.linkSync(temporary, this.pendingPath);
        }
        finally {
            fs.closeSync(descriptor);
            this.assertSafeStatePath();
            this.removeOwnedTemporary(temporary, identity);
        }
    }

    /** Remove only matching operation material; new edits to staged files remain protected. */
    public clearPending(pending: InstallationPending): void {
        const current = this.readPending();
        if (!current || JSON.stringify(current) !== JSON.stringify(pending)) {
            throw new InstallationError({ code: 'recovery-required', message: 'Pending operation changed; preserve recovery material and inspect it explicitly.' });
        }
        this.clearStaging(pending);
        // Check the intent again immediately before unlinking it.
        if (JSON.stringify(this.readPending()) !== JSON.stringify(pending)) {
            throw new InstallationError({ code: 'recovery-required', message: 'Pending operation changed during cleanup.' });
        }
        fs.unlinkSync(this.pendingPath);
    }

    public clearStaging(pending: InstallationPending): void {
        if (JSON.stringify(this.readPending()) !== JSON.stringify(pending)) {
            throw new InstallationError({ code: 'recovery-required', message: 'Pending operation changed before staged cleanup.' });
        }
        const target = this.validateLock(pending.targetLock);
        const intent = this.intentPath(pending.operationId);
        this.assertSafeStatePath();
        const intentStat = this.stat(intent);
        if (intentStat) {
            if (!intentStat.isFile() || fs.readFileSync(intent, 'utf8') !== this.intentPayload(pending)) {
                throw new InstallationError({ code: 'recovery-required', path: intent, message: 'Interrupted intent material changed before cleanup.' });
            }
            fs.unlinkSync(intent);
        }
        const baseline = pending.baselineLock === null ? null : this.validateLock(pending.baselineLock);
        const stages = [
            ...target.files.map(file => ({ path: file.path, sha256: file.sha256 })),
            ...(baseline?.files ?? []).map(file => ({ path: `rollback/${file.path}`, sha256: file.sha256 })),
        ];
        stages.forEach((file) => {
            const temporary = ManagedFileTransaction.stagePath(this.directory, pending.operationId, file.path);
            this.assertSafeStatePath();
            const stat = this.stat(temporary);
            if (!stat) {
                return;
            }
            // Exclusive staging may fail before its first byte is written. Empty staging
            // contains no recovery content or user edits; nonempty unexpected bytes survive.
            const hash = stat.isFile() ? Hashing.sha256File(temporary) : null;
            if (!stat.isFile() || (hash !== file.sha256 && hash !== Hashing.sha256Buffer(Buffer.alloc(0)))) {
                throw new InstallationError({ code: 'recovery-required', path: temporary, message: 'Staged recovery material changed; preserve it for explicit recovery.' });
            }
            fs.unlinkSync(temporary);
        });
        const promotion = this.promotionPath(pending.operationId);
        this.assertSafeStatePath();
        const stat = this.stat(promotion);
        if (stat) {
            if (!stat.isFile() || fs.readFileSync(promotion, 'utf8') !== this.payload(pending.targetLock, pending.operationId, target)) {
                throw new InstallationError({ code: 'recovery-required', path: promotion, message: 'Pending baseline material changed before cleanup.' });
            }
            fs.unlinkSync(promotion);
        }
    }

    private safePendingStat(): fs.Stats | null {
        const stat = this.stat(this.pendingPath);
        if (stat && !stat.isFile()) {
            this.unsafe(this.pendingPath, 'Pending installation intent must be a regular file.');
        }
        return stat;
    }

    private intentPath(operationId: string): string {
        return path.join(this.directory, `.intent-${operationId}.tmp`);
    }

    private intentPayload(pending: InstallationPending): string {
        return `${JSON.stringify({ ...pending, identity: this.identity }, null, 4)}\n`;
    }

    public validateLock(lock: unknown): InstallationInventory {
        this.assertSafeConfigurationPaths();
        const inventory = InstallationInventory.fromLock(this.root, lock);
        inventory.files.forEach((file) => {
            const target = path.join(this.root, file.path);
            if (this.overlaps(target, this.directory)
                || this.configurationPaths().some(input => this.overlaps(target, input))) {
                this.unsafe(file.path, 'Managed destination overlaps installation state or input configuration.');
            }
        });
        return inventory;
    }

    /** WP3 supplies final verification; this boundary rechecks real files before commit. */
    public promote({ lock, operationId, verification, baseline, validateConfiguration }: {
        lock: unknown;
        operationId: string;
        verification: InstallationCheckResult;
        /** Validated first-use migration evidence supplied by the internal caller. */
        baseline?: InstallationInventory;
        validateConfiguration?: () => void;
    }): InstallationBaseline {
        // Snapshot caller-owned data before validation or any filesystem operation.
        const lockSnapshot: unknown = JSON.parse(JSON.stringify(lock));
        const inventory = this.validateLock(lockSnapshot);
        if (!this.validOperationId(operationId)) {
            this.invalid('Installation operationId must be a UUID.');
        }
        const verify = (): void => {
            validateConfiguration?.();
            // Stored evidence also catches obsolete members omitted from a target-only report.
            const previous = this.read()?.inventory ?? baseline;
            this.requireCompleteVerification(inventory, verification);
            this.requireCompleteVerification(inventory, new InstallationInspector().inspect({ root: this.root, target: inventory, baseline: previous }));
        };
        verify();
        const payload = this.payload(lockSnapshot, operationId, inventory);
        const temporary = this.promotionPath(operationId);
        let created = false;
        let descriptor: number | null = null;
        let temporaryIdentity: fs.Stats | null = null;
        try {
            this.createDirectory();
            this.assertSafeStatePath();
            descriptor = fs.openSync(temporary, 'wx', 0o600);
            created = true;
            temporaryIdentity = fs.fstatSync(descriptor);
            fs.writeFileSync(descriptor, payload, 'utf8');
            fs.fsyncSync(descriptor);
            fs.closeSync(descriptor);
            descriptor = null;
            verify();
            this.assertSafeStatePath();
            const pending = this.stat(temporary);
            if (!pending?.isFile() || !this.sameFile(pending, temporaryIdentity)) {
                this.unsafe(temporary, 'Pending installation state was replaced before commit.');
            }
            if (Hashing.sha256File(temporary) !== Hashing.sha256Buffer(Buffer.from(payload))) {
                this.invalid('Pending installation state changed before commit.');
            }
            validateConfiguration?.();
            fs.renameSync(temporary, this.filePath);
            created = false;
            return { operationId, inventory, rawLock: lockSnapshot };
        }
        finally {
            if (descriptor !== null) {
                fs.closeSync(descriptor);
            }
            if (created) {
                // Never follow a replaced state-directory parent during cleanup.
                this.assertSafeStatePath();
                this.removeOwnedTemporary(temporary, temporaryIdentity);
            }
        }
    }

    private removeOwnedTemporary(temporary: string, identity: fs.Stats | null): void {
        const pending = this.stat(temporary);
        if (pending?.isFile() && identity && this.sameFile(pending, identity)) {
            fs.unlinkSync(temporary);
        }
    }

    private payload(lock: unknown, operationId: string, inventory: InstallationInventory): string {
        return `${JSON.stringify({ schemaVersion: 1, identity: this.identity, operationId, lock, files: inventory.files }, null, 4)}\n`;
    }

    private promotionPath(operationId: string): string {
        return path.join(this.directory, `.pending-${operationId}.tmp`);
    }

    private requireCompleteVerification(inventory: InstallationInventory, result: InstallationCheckResult): void {
        const expected = new Set(inventory.files.map(file => file.path));
        if (result.status !== 'compliant' || result.errors.length > 0
            || result.paths.length !== expected.size
            || result.paths.some(file => file.state !== 'current' || !expected.delete(file.path)) || expected.size > 0) {
            throw new InstallationError({ code: 'installation-not-verified', message: 'Complete final installation verification is required before baseline promotion.' });
        }
    }

    private assertSafeStatePath(): void {
        const filesystemRoot = path.parse(this.root).root;
        if (hasSymlinkInPath(this.filePath, filesystemRoot)) {
            this.unsafe(this.filePath, 'Installation state path contains an unsafe parent or symbolic link.');
        }
        const relative = path.relative(filesystemRoot, this.filePath).split(path.sep);
        let current = filesystemRoot;
        relative.forEach((segment, index) => {
            current = path.join(current, segment);
            const stat = this.stat(current);
            if (stat && (index === relative.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
                this.unsafe(current, 'Installation state requires real directories and a regular state file.');
            }
        });
        if (!fs.lstatSync(this.root).isDirectory()) {
            this.unsafe(this.root, 'Project root must be a real directory.');
        }
    }

    private assertSafeConfigurationPaths(): void {
        this.configurationPaths().forEach((input) => {
            if (hasSymlinkInPath(input, path.parse(input).root)) {
                this.unsafe(input, 'Input configuration path contains an unsafe parent or symbolic link.');
            }
            const stat = this.stat(input);
            if (stat && !stat.isFile()) {
                throw new InstallationError({ code: 'invalid-input', path: input, message: 'Input configuration must be a regular file.' });
            }
        });
    }

    private configurationPaths(): string[] {
        return [this.identity.manifestPath, this.identity.lockPath].map(input => path.resolve(this.root, input));
    }

    private sameFile(left: fs.Stats, right: fs.Stats): boolean {
        return left.ino === right.ino && left.dev === right.dev;
    }

    private createDirectory(): void {
        this.assertSafeStatePath();
        let current = this.root;
        ['var', 'lsm', 'installation-state'].forEach((part) => {
            current = path.join(current, part);
            if (!this.stat(current)) {
                fs.mkdirSync(current, { mode: 0o700 });
            }
            this.assertSafeStatePath();
        });
    }

    private validIdentity(value: unknown): boolean {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return false;
        }
        const identity = value as { [key: string]: unknown };
        return Object.keys(identity).sort().join(',') === 'lockPath,manifestPath'
            && identity.manifestPath === this.identity.manifestPath && identity.lockPath === this.identity.lockPath;
    }

    private validOperationId(value: unknown): value is string {
        return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
    }

    private stat(file: string): fs.Stats | null {
        try {
            return fs.lstatSync(file);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    }

    private overlaps(left: string, right: string): boolean {
        return isPathInside(left, right) || isPathInside(right, left);
    }

    private invalid(message: string): never {
        throw new InstallationError({ code: 'invalid-installation-state', path: this.filePath, message });
    }

    private unsafe(file: string, message: string): never {
        throw new InstallationError({ code: 'unsafe-path', path: file, message });
    }
}
