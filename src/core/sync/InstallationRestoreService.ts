import { randomUUID } from 'node:crypto';

import Hashing from '../shared/Hashing';
import type { InstallationCheckResult, InstallationDiagnostic, InstallationOptions, InstallationRestoreResult } from '../types/installation';
import InstallationBaselineValidator, { type InstallationEvidence } from './InstallationBaselineValidator';
import InstallationError, { installationDiagnostic } from './InstallationError';
import InstallationInspector from './InstallationInspector';
import InstallationSourceStager from './InstallationSourceStager';
import InstallationInventory from './InstallationInventory';
import type InstallationStateStore from './InstallationStateStore';
import type { InstallationPending } from './InstallationStateStore';
import ManagedFileSynchronizer from './ManagedFileSynchronizer';
import type ManagedFileTransaction from './ManagedFileTransaction';

export interface InstallationRuntime {
    root: string;
    rawLock: unknown;
    store: InstallationStateStore;
    configurationHashes: string[];
}

interface RestoreState {
    report: InstallationCheckResult;
    pending: InstallationPending | null;
    transaction: ManagedFileTransaction | null;
    committed: boolean;
    recoveryPending: boolean;
    existingPending: boolean;
    target?: InstallationInventory;
    baseline?: InstallationInventory;
}

/** Strict orchestration uses the shared inventory, evidence validator and managed-file writer. */
export default class InstallationRestoreService {
    public constructor(private readonly runtime: InstallationRuntime) {}

    public check(options: InstallationOptions = {}): InstallationCheckResult {
        try {
            const { target, evidence, pending } = this.resolve(options);
            return { ...evidence.inspection, targetIdentity: this.identity(target), baselineOrigin: evidence.origin, recoveryPending: pending !== null };
        }
        catch (error) {
            const inspection = error instanceof InstallationError ? error.inspection : null;
            return { ...inspection, status: 'error', exitCode: 1, paths: inspection?.paths ?? [], errors: [installationDiagnostic(error), ...(inspection?.errors ?? [])], recoveryPending: this.pendingOnDisk() };
        }
    }

    public restore(options: InstallationOptions = {}): InstallationRestoreResult {
        const state: RestoreState = {
            report: { status: 'error', exitCode: 1, paths: [], errors: [] },
            pending: null,
            transaction: null,
            committed: false,
            recoveryPending: false,
            existingPending: false,
        };
        try {
            state.recoveryPending = this.runtime.store.hasPending();
            state.existingPending = state.recoveryPending;
            return this.restoreValidated(options, state);
        }
        catch (error) {
            return this.failed(state, error);
        }
    }

    private restoreValidated(options: InstallationOptions, state: RestoreState): InstallationRestoreResult {
        const { target, evidence, pending } = this.resolve(options);
        state.target = target;
        state.baseline = evidence.baseline;
        state.pending = pending;
        state.report = { ...evidence.inspection, targetIdentity: this.identity(target), baselineOrigin: evidence.origin };
        const alreadyCommitted = pending !== null && this.runtime.store.read()?.operationId === pending.operationId;
        if (state.report.status === 'conflict' || state.report.status === 'error') {
            return { ...state.report, changes: [], baselineWritten: alreadyCommitted, recoveryPending: pending !== null };
        }
        // Missing files need a new guarded operation after matching committed cleanup.
        if (alreadyCommitted && state.report.status !== 'compliant') {
            return this.repairAfterCommittedCleanup(options, state);
        }
        state.committed = alreadyCommitted;
        if (!alreadyCommitted) {
            this.apply(target, evidence, state);
        }
        this.clearPending(state);
        return { ...state.report, status: 'completed', exitCode: 0, changes: state.transaction?.changes ?? [], baselineWritten: true, recoveryPending: false };
    }

    private repairAfterCommittedCleanup(options: InstallationOptions, state: RestoreState): InstallationRestoreResult {
        if (state.report.paths.some(file => file.state !== 'current' && file.state !== 'missing')) {
            return { ...state.report, status: 'conflict', exitCode: 1, errors: [{ code: 'recovery-required', message: 'Committed installation changed before cleanup; preserve new edits and reconcile it explicitly.' }], changes: [], baselineWritten: true, recoveryPending: true };
        }
        try {
            this.clearPending(state);
        }
        catch (error) {
            return { ...state.report, status: 'error', exitCode: 1, errors: [this.failureDiagnostic(error)], changes: [], baselineWritten: true, recoveryPending: this.pendingOnDisk() };
        }
        // Resolve fresh observations and publish a new intent instead of reusing the
        // committed operation identity. Cleanup errors must not imply repaired files.
        return this.restore(options);
    }

    private apply(target: InstallationInventory, evidence: InstallationEvidence, state: RestoreState): void {
        const { store, rawLock, root } = this.runtime;
        const needed = new Set(state.report.paths.filter(file => file.state === 'missing' || file.state === 'outdated').map(file => file.path));
        const removals = state.report.paths.filter(file => file.state === 'obsolete').map(file => file.path);
        const writes = state.report.status === 'compliant' ? [] : this.stage(target, needed, new Set([...needed, ...removals]));
        const synchronizer = new ManagedFileSynchronizer({ root });
        // Reinspect after staging without replacing the evidence that authorized mutation.
        const current = new InstallationInspector().inspect({ root, target, baseline: evidence.baseline });
        if (JSON.stringify(current) !== JSON.stringify(evidence.inspection)) {
            throw new InstallationError({ code: 'concurrent-change', message: 'Installation changed during source staging; retry inspection.' });
        }
        const plan = synchronizer.planGuarded(writes, removals, evidence.observations);
        this.validateConfiguration();
        const pending = this.prepare(state, evidence);
        state.transaction = synchronizer.beginGuarded(store.directory, pending.operationId);
        const validateConfiguration = (): void => {
            this.validateConfiguration();
        };
        state.transaction.apply(plan, validateConfiguration);
        const verification = new InstallationInspector().inspect({ root, target, baseline: evidence.baseline });
        if (verification.status !== 'compliant') {
            throw new InstallationError({ code: 'installation-not-verified', message: 'Restored installation failed final verification.' });
        }
        store.promote({ lock: rawLock, operationId: pending.operationId, verification, baseline: evidence.baseline, validateConfiguration });
        state.committed = true;
        state.report = { ...state.report, ...verification };
    }

    private prepare(state: RestoreState, evidence: InstallationEvidence): InstallationPending {
        if (state.pending) {
            this.runtime.store.clearStaging(state.pending);
            return state.pending;
        }
        state.pending = {
            schemaVersion: 1,
            operationId: randomUUID(),
            configurationHashes: this.runtime.configurationHashes,
            targetLock: this.runtime.rawLock,
            baselineLock: evidence.baselineLock ?? null,
        };
        this.runtime.store.prepare(state.pending);
        state.recoveryPending = true;
        return state.pending;
    }

    private failed(state: RestoreState, error: unknown): InstallationRestoreResult {
        if (error instanceof InstallationError && error.inspection) {
            state.report = error.inspection;
        }
        const diagnostic = this.failureDiagnostic(error);
        // A wrapper can throw after rename succeeded. The committed identity outranks the exception.
        try {
            state.recoveryPending = this.runtime.store.hasPending();
            state.committed = state.committed || (state.pending !== null && this.runtime.store.read()?.operationId === state.pending.operationId);
        }
        catch {
            return this.unreadableStateFailure(state, diagnostic);
        }
        if (state.committed) {
            const verified = new InstallationInspector().inspect({ root: this.runtime.root, target: this.runtime.store.validateLock(this.runtime.rawLock) });
            return { ...state.report, ...verified, status: 'completed', exitCode: 0, errors: [{ code: 'cleanup-failed', message: `Installation is committed; inspect cleanup diagnostics and retry restoration if recoveryPending is true: ${error instanceof Error ? error.message : String(error)}` }], changes: state.transaction?.changes ?? [], baselineWritten: true, recoveryPending: state.recoveryPending };
        }
        const rolledBack = state.transaction?.rollback() ?? true;
        this.refreshReport(state);
        if (rolledBack) {
            this.tryClearPending(state);
        }
        return { ...state.report, status: rolledBack ? 'error' : 'partial', exitCode: 1, errors: [diagnostic], changes: state.transaction?.changes ?? [], baselineWritten: false, recoveryPending: this.pendingOnDisk() };
    }

    private unreadableStateFailure(state: RestoreState, diagnostic: InstallationDiagnostic): InstallationRestoreResult {
        // Unsafe state never authorizes rollback writes. Before mutation it is an input error.
        const beforeMutation = !state.transaction && !state.committed;
        return { ...state.report, status: beforeMutation ? 'error' : 'partial', exitCode: 1, errors: [diagnostic], changes: state.transaction?.changes ?? [], baselineWritten: state.committed, recoveryPending: this.pendingOnDisk() };
    }

    private pendingOnDisk(): boolean | null {
        try {
            return this.runtime.store.hasPending();
        }
        catch {
            // Unreadable state is not evidence that recovery material is absent.
            return null;
        }
    }

    private failureDiagnostic(error: unknown): InstallationDiagnostic {
        return error instanceof InstallationError
            ? error.diagnostic
            : { code: 'restore-failed', message: error instanceof Error ? error.message : String(error) };
    }

    private refreshReport(state: RestoreState): void {
        if (!state.target) {
            return;
        }
        try {
            state.report = { ...state.report, ...new InstallationInspector().inspect({ root: this.runtime.root, target: state.target, baseline: state.baseline }) };
        }
        catch {
            // The original diagnostic remains authoritative if the project root became unreadable.
        }
    }

    private clearPending(state: RestoreState): void {
        if (state.pending) {
            this.runtime.store.clearPending(state.pending);
            state.pending = null;
            state.recoveryPending = false;
        }
    }

    private tryClearPending(state: RestoreState): void {
        if (state.existingPending || !state.recoveryPending) {
            return;
        }
        try {
            this.clearPending(state);
        }
        catch {
            // Preserve pending evidence for the next invocation.
        }
    }

    private resolve(options: InstallationOptions): { target: InstallationInventory; evidence: InstallationEvidence; pending: InstallationPending | null } {
        this.validateConfiguration();
        const { store, rawLock } = this.runtime;
        // The validator checks stored evidence first, including previousLock rejection.
        const evidence = new InstallationBaselineValidator(store).resolve({ targetLock: rawLock, previousLock: options.previousLock });
        const target = store.validateLock(rawLock);
        const pending = store.readPending();
        if (!pending) {
            return { target, evidence, pending };
        }
        if (JSON.stringify(pending.configurationHashes) !== JSON.stringify(this.runtime.configurationHashes)
            || JSON.stringify(pending.targetLock) !== JSON.stringify(rawLock)) {
            throw new InstallationError({ code: 'recovery-required', message: 'Pending operation belongs to different configuration; restore its configuration before retrying.' });
        }
        const stored = store.read();
        if (stored?.operationId === pending.operationId && this.identity(stored.inventory) !== this.identity(target)) {
            throw new InstallationError({ code: 'invalid-installation-state', message: 'Committed pending identity does not match the stored installation target.' });
        }
        return { target, evidence: this.pendingEvidence(pending, evidence, options), pending };
    }

    private pendingEvidence(pending: InstallationPending, evidence: InstallationEvidence, options: InstallationOptions): InstallationEvidence {
        const { store, rawLock } = this.runtime;
        if (store.read() || pending.baselineLock === null) {
            return evidence;
        }
        if (typeof options.previousLock !== 'undefined'
            && this.identity(store.validateLock(options.previousLock)) !== this.identity(store.validateLock(pending.baselineLock))) {
            throw new InstallationError({ code: 'recovery-required', message: 'previousLock differs from pending migration evidence.' });
        }
        return new InstallationBaselineValidator(store).resolve({ targetLock: rawLock, previousLock: pending.baselineLock });
    }

    private stage(target: InstallationInventory, needed: Set<string>, affected: Set<string>): ReturnType<InstallationSourceStager['stage']> {
        try {
            return new InstallationSourceStager().stage(this.runtime.rawLock, target, needed, affected);
        }
        catch (error) {
            throw new InstallationError({ code: 'source-error', message: error instanceof Error ? error.message : String(error) });
        }
    }

    private identity(inventory: InstallationInventory): string {
        return Hashing.sha256Buffer(Buffer.from(InstallationInventory.serializeFiles(inventory.files)));
    }

    private validateConfiguration(): void {
        if (JSON.stringify(this.runtime.store.configurationHashes()) !== JSON.stringify(this.runtime.configurationHashes)) {
            throw new InstallationError({ code: 'concurrent-change', message: 'Manifest or target lock changed during restoration; baseline was not promoted.' });
        }
    }
}
