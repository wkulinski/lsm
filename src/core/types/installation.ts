export type InstallationPathState = 'current' | 'missing' | 'outdated' | 'obsolete' | 'modified' | 'unproven' | 'conflict';

export interface InstallationPathResult {
    path: string;
    state: InstallationPathState;
    reason: string;
    owners: string[];
}

export interface InstallationDiagnostic {
    code: 'invalid-input' | 'invalid-lock' | 'selection-mismatch' | 'selection-unverifiable'
        | 'unsafe-path' | 'ownership-conflict' | 'filesystem-error'
        | 'invalid-installation-state' | 'unsupported-installation-state' | 'previous-lock-with-baseline'
        | 'invalid-previous-lock' | 'installation-not-verified'
        | 'source-error' | 'concurrent-change' | 'restore-failed' | 'recovery-required' | 'cleanup-failed';
    message: string;
    path?: string;
}

/** Inspection never creates configuration, resolves sources, or establishes history. */
interface InstallationReport {
    paths: InstallationPathResult[];
    /** Sorted, unowned leaf paths inside managed skill trees; never mutation targets. */
    unmanagedExtras?: string[];
    errors: InstallationDiagnostic[];
    targetIdentity?: string;
    baselineOrigin?: 'stored' | 'previous-lock' | 'none';
    /** null means the intent path could not be inspected safely. */
    recoveryPending?: boolean | null;
}

export interface InstallationOptions {
    /** First-use migration evidence. Rejected when stored installation evidence exists. */
    previousLock?: unknown;
}

export interface InstallationChange {
    path: string;
    action: 'write' | 'remove';
}

export type InstallationRestoreResult = InstallationReport & {
    changes: InstallationChange[];
    baselineWritten: boolean;
    recoveryPending: boolean | null;
} & (
    { status: 'completed'; exitCode: 0 }
    | { status: 'repairable' | 'conflict' | 'error' | 'partial'; exitCode: 1 }
);

export type InstallationCheckResult = InstallationReport & (
    { status: 'compliant'; exitCode: 0 }
    | { status: 'repairable' | 'conflict' | 'error'; exitCode: 1 }
);
