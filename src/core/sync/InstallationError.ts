import type { InstallationCheckResult, InstallationDiagnostic } from '../types/installation';

export default class InstallationError extends Error {
    public constructor(public readonly diagnostic: InstallationDiagnostic, public readonly inspection?: InstallationCheckResult) {
        super(diagnostic.message);
    }
}

export function installationDiagnostic(error: unknown): InstallationDiagnostic {
    return error instanceof InstallationError
        ? error.diagnostic
        : { code: 'invalid-input', message: error instanceof Error ? error.message : String(error) };
}

/** Strict paths are checked before any normalizer can collapse traversal or aliases. */
export function installationPath(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0 || value !== value.trim() || value.includes('\\')
        || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)
        || value.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new InstallationError({ code: 'unsafe-path', message: 'Expected a safe relative POSIX file path.', path: String(value) });
    }
    return value;
}
