import fs from 'node:fs';
import path from 'node:path';
import packageJson from '../../../package.json' with { type: 'json' };

import { normalizeError } from '../shared/errors';
import BackendAdapter from './BackendAdapter';
import { resolveLockPath, resolveManifestPath } from './configPaths';
import ManifestStore from '../manifest/ManifestStore';
import PublishAdapter from '../publish/PublishAdapter';
import SyncAdapter from '../sync/SyncAdapter';
import InstallationInventory from '../sync/InstallationInventory';
import InstallationStateStore from '../sync/InstallationStateStore';
import InstallationError, { installationDiagnostic } from '../sync/InstallationError';
import type { InstallationRuntime } from '../sync/InstallationRestoreService';
import type { InstallationCheckResult } from '../types/installation';
import type {
    ManagerOptions,
    ManagerRuntime,
    ManifestRuntime,
} from './types';
import type {
    ManagerErrorResult,
    ManagerHeader,
    ManagerTemplatesCreatedResult,
} from '../types';

export default class RuntimeFactory {
    private readonly options: ManagerOptions;

    public constructor({ options }: { options: ManagerOptions }) {
        this.options = options;
    }

    public createRuntime(options: { deferLock?: boolean } = {}): ManagerRuntime | ManagerTemplatesCreatedResult | ManagerErrorResult {
        const manifestRuntimeResult = this.createManifestRuntime(options);
        if ('status' in manifestRuntimeResult) {
            return manifestRuntimeResult;
        }

        return this.createExecutionRuntime(manifestRuntimeResult);
    }

    /** Unlike legacy initialization, this path never calls ensureFiles or builds source adapters. */
    public readExistingInstallation(): InstallationRuntime & { inventory: InstallationInventory } | InstallationCheckResult {
        let recoveryPending: boolean | null = null;
        try {
            const root = path.resolve(this.options.cwd ?? process.cwd());
            const manifestStore = new ManifestStore({
                manifestPath: resolveManifestPath(root, this.options.manifestPath),
                lockPath: resolveLockPath(root, this.options.lockPath),
            });
            const store = new InstallationStateStore({ root, manifestPath: manifestStore.manifestPath, lockPath: manifestStore.lockPath });
            recoveryPending = store.hasPending();
            const configurationHashes = store.configurationHashes();
            const { rawLock } = manifestStore.loadInstallation();
            if (JSON.stringify(configurationHashes) !== JSON.stringify(store.configurationHashes())) {
                throw new InstallationError({ code: 'concurrent-change', message: 'Installation configuration changed while loading.' });
            }
            return { root, inventory: store.validateLock(rawLock), rawLock, store, configurationHashes };
        }
        catch (error) {
            return { status: 'error', exitCode: 1, paths: [], errors: [installationDiagnostic(error)], recoveryPending };
        }
    }

    public createManifestRuntime(options: { deferLock?: boolean } = {}): ManifestRuntime | ManagerTemplatesCreatedResult | ManagerErrorResult {
        const root = path.resolve(this.options.cwd ?? process.cwd());
        const manifestPath = resolveManifestPath(root, this.options.manifestPath);
        const lockPath = resolveLockPath(root, this.options.lockPath);

        try {
            const manifestStore = new ManifestStore({ manifestPath, lockPath });
            const manifestExisted = fs.existsSync(manifestPath);
            const createdTemplates = manifestStore.ensureFiles(options);
            const onlyLockWasCreated = manifestExisted
                && createdTemplates.length === 1
                && createdTemplates[0] === lockPath;
            if (createdTemplates.length > 0 && !onlyLockWasCreated) {
                return {
                    status: 'templates-created',
                    exitCode: 1,
                    root,
                    createdTemplates: createdTemplates.map(filePath => path.relative(root, filePath)),
                };
            }

            const manifest = manifestStore.loadManifest();
            const lock = manifestStore.loadLock();

            return {
                root,
                manifestPath,
                lockPath,
                manifestStore,
                manifest,
                lock,
            };
        }
        catch (error) {
            const normalized = normalizeError(error);
            return {
                status: 'error',
                exitCode: 1,
                error: normalized.error,
                details: normalized.details,
            };
        }
    }

    public createExecutionRuntime(
        manifestRuntime: ManifestRuntime,
    ): ManagerRuntime | ManagerErrorResult {
        try {
            const backend = new BackendAdapter({
                root: manifestRuntime.root,
            });

            const header: ManagerHeader = {
                root: manifestRuntime.root,
                cliVersion: typeof packageJson.version === 'string' ? packageJson.version : '0.0.0',
                manifestPath: manifestRuntime.manifestPath,
                manifestRelativePath: path.relative(manifestRuntime.root, manifestRuntime.manifestPath),
                lockPath: manifestRuntime.lockPath,
                lockRelativePath: path.relative(manifestRuntime.root, manifestRuntime.lockPath),
                agents: manifestRuntime.manifest.agents,
            };

            return {
                ...manifestRuntime,
                header,
                backend,
                sync: new SyncAdapter({ backend, manifestStore: manifestRuntime.manifestStore }),
                publisher: new PublishAdapter({ backend, manifestStore: manifestRuntime.manifestStore }),
            };
        }
        catch (error) {
            const normalized = normalizeError(error);
            return {
                status: 'error',
                exitCode: 1,
                error: normalized.error,
                details: normalized.details,
            };
        }
    }
}
