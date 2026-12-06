import type { InstallationCheckResult } from '../types/installation';
import InstallationError from './InstallationError';
import type InstallationInventory from './InstallationInventory';
import InstallationInspector from './InstallationInspector';
import InstallationStateStore from './InstallationStateStore';
import type { ManagedFileObservation } from './ManagedFileTransaction';

export interface InstallationEvidence {
    origin: 'stored' | 'previous-lock' | 'none';
    baseline?: InstallationInventory;
    operationId?: string;
    baselineLock?: unknown;
    inspection: InstallationCheckResult;
    observations: Map<string, ManagedFileObservation>;
}

/** Shared read-only evidence selection for WP3's inspection and restoration paths. */
export default class InstallationBaselineValidator {
    public constructor(private readonly store: InstallationStateStore) {}

    public resolve({ targetLock, previousLock }: { targetLock: unknown; previousLock?: unknown }): InstallationEvidence {
        // Stored state is always checked first, even if a candidate was supplied.
        const stored = this.store.read();
        const hasCandidate = typeof previousLock !== 'undefined';
        if (stored && hasCandidate) {
            throw new InstallationError({ code: 'previous-lock-with-baseline', message: 'previousLock cannot be supplied when an installation baseline exists.' });
        }
        const target = this.store.validateLock(targetLock);
        const baseline = stored?.inventory ?? (hasCandidate ? this.store.validateLock(previousLock) : null);
        const observations = new Map<string, ManagedFileObservation>();
        const inspection = new InstallationInspector().inspect({ root: this.store.root, target, ...(baseline ? { baseline } : {}), observations });
        if (!stored && hasCandidate && (inspection.status === 'conflict' || inspection.status === 'error')) {
            throw new InstallationError({
                code: 'invalid-previous-lock',
                path: inspection.paths.find(file => ['modified', 'unproven', 'conflict'].includes(file.state))?.path,
                message: 'previousLock does not prove a safe migration from the current installation.',
            }, inspection);
        }
        return { origin: stored ? 'stored' : hasCandidate ? 'previous-lock' : 'none', ...(baseline ? { baseline } : {}), baselineLock: stored?.rawLock ?? previousLock, operationId: stored?.operationId, inspection, observations };
    }
}
