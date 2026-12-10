import PublishWorkflow from './PublishWorkflow';
import RuntimeFactory from './RuntimeFactory';
import SyncService from '../sync/SyncService';
import InstallationRestoreService from '../sync/InstallationRestoreService';
import { installationDiagnostic } from '../sync/InstallationError';
import type { InstallationCheckResult, InstallationOptions, InstallationRestoreResult } from '../types/installation';
import type {
    PublishCommandOptions,
    PublishCommandResult,
    SyncCommandOptions,
    SyncCommandResult,
} from '../types';
import type { ManagerOptions } from './types';

export type { ManagerOptions } from './types';

export class SkillsManager {
    private readonly options: ManagerOptions;
    private readonly runtimeFactory: RuntimeFactory;

    public constructor(options: ManagerOptions = {}) {
        this.options = options;
        this.runtimeFactory = new RuntimeFactory({ options });
    }

    public async runSync(options: SyncCommandOptions = {}): Promise<SyncCommandResult> {
        const report = options.report ?? this.options.report;
        const runtimeResult = this.runtimeFactory.createRuntime({ deferLock: options.update === true });
        if ('status' in runtimeResult) {
            return runtimeResult;
        }

        return new SyncService().run({ runtime: runtimeResult, options, report });
    }

    public runCheckInstallation(options: InstallationOptions = {}): Promise<InstallationCheckResult> {
        return Promise.resolve().then(() => {
            try {
                const runtime = this.runtimeFactory.readExistingInstallation();
                if ('status' in runtime) {
                    return runtime;
                }
                return new InstallationRestoreService(runtime).check(options);
            }
            catch (error) {
                return { status: 'error', exitCode: 1, paths: [], errors: [installationDiagnostic(error)] };
            }
        });
    }

    public runRestoreInstallation(options: InstallationOptions = {}): Promise<InstallationRestoreResult> {
        return Promise.resolve().then(() => {
            try {
                const runtime = this.runtimeFactory.readExistingInstallation();
                if ('status' in runtime) {
                    return { ...runtime, status: 'error' as const, exitCode: 1 as const, changes: [], baselineWritten: false, recoveryPending: runtime.recoveryPending ?? null };
                }
                return new InstallationRestoreService(runtime).restore(options);
            }
            catch (error) {
                return { status: 'error', exitCode: 1, paths: [], errors: [installationDiagnostic(error)], changes: [], baselineWritten: false, recoveryPending: null };
            }
        });
    }

    public runPublish(options: PublishCommandOptions = {}): Promise<PublishCommandResult> {
        return Promise.resolve().then(() => this.runPublishSync(options));
    }

    private runPublishSync(options: PublishCommandOptions = {}): PublishCommandResult {
        const report = options.report ?? this.options.report;
        const manifestRuntimeResult = this.runtimeFactory.createManifestRuntime();
        if ('status' in manifestRuntimeResult) {
            return manifestRuntimeResult;
        }

        return new PublishWorkflow().run({
            manifestRuntime: manifestRuntimeResult,
            options,
            report,
            createExecutionRuntime: manifestRuntime => this.runtimeFactory.createExecutionRuntime(manifestRuntime),
        });
    }
}
