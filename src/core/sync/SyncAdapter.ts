import SyncDiscoveryConflicts from './SyncDiscoveryConflicts';
import SyncDiscovery from './SyncDiscovery';
import SyncInstallPhase from './SyncInstallPhase';
import SyncPlanner from './SyncPlanner';
import SyncPreflightConflicts from './SyncPreflightConflicts';
import RemovalPhase from './RemovalPhase';
import SyncSharedFiles from './SyncSharedFiles';
import SubagentSyncPhase from './SubagentSyncPhase';
import SyncDestinations from './SyncDestinations';
import type {
    BackendLike,
    DiscoveredSources,
    LockData,
    LockSourceMeta,
    ManifestData,
    SharedSyncResult,
    SyncInstallResult,
    SyncPlan,
    SyncPreflightConflict,
    SyncRemovalSummary,
    SyncPreflight,
    SubagentSyncResult,
} from '../types';

interface ManifestStoreLike {
    lockManagedSkills(lockSources: { [key: string]: LockSourceMeta } | undefined): string[];
    lockManagedSharedFilesBySource(lockSources: { [key: string]: LockSourceMeta } | undefined): { [key: string]: string[] };
}

export default class SyncAdapter {
    public backend: BackendLike;
    public manifestStore: ManifestStoreLike;

    public constructor({ backend, manifestStore }: { backend: BackendLike; manifestStore: ManifestStoreLike }) {
        this.backend = backend;
        this.manifestStore = manifestStore;
    }

    public discover(manifest: ManifestData, options: { update?: boolean; lock?: LockData } = {}): { discovered: DiscoveredSources; missingRequested: { source: string; skill: string }[] } {
        return new SyncDiscovery({ backend: this.backend }).discover(manifest, options);
    }

    public assertNoConflicts(discovered: DiscoveredSources, manifest: ManifestData): void {
        const destinations = new SyncDestinations({ backend: this.backend });
        const ownership = destinations.collect(manifest, discovered, true);
        ownership.validate();
        destinations.assertSafe(ownership);
        new SyncDiscoveryConflicts().assertNoConflicts(discovered);
    }

    public planRemovals({ lock, manifest, discovered }: { lock: LockData; manifest: ManifestData; discovered: DiscoveredSources }): SyncPlan {
        return new SyncPlanner({ manifestStore: this.manifestStore }).planRemovals({ lock, manifest, discovered });
    }

    public collectLocalChangeConflicts(
        { manifest, lock, discovered, plan }: { manifest: ManifestData; lock: LockData; discovered: DiscoveredSources; plan?: Partial<SyncPlan> },
    ): { ok: boolean; error?: string; conflicts: SyncPreflightConflict[] } {
        new RemovalPhase({ backend: this.backend }).assertRemovable({ manifest, lock, discovered });
        const skillPreflight: SyncPreflight = manifest.agents.length > 0 || lock.agents.length > 0
            ? new SyncPreflightConflicts({ backend: this.backend }).collectLocalChangeConflicts({ manifest, lock, discovered, plan })
            : { ok: true, conflicts: [] };
        if (!skillPreflight.ok) {
            return skillPreflight;
        }

        const conflicts = [...skillPreflight.conflicts];
        if ((manifest.subagents ?? []).length > 0 || (lock.subagents ?? []).length > 0) {
            const retainedPaths = new SyncDestinations({ backend: this.backend }).collect(manifest, discovered).retainedPaths();
            const subagentPlan = new SubagentSyncPhase({ root: this.backend.root }).plan({ lock, discovered, retainedPaths });
            if (!subagentPlan.ok) {
                conflicts.push({
                    path: 'subagents',
                    reason: subagentPlan.error,
                    operation: 'overwrite',
                    scope: 'subagent',
                    source: null,
                    skill: null,
                });
            }
        }

        return { ok: true, conflicts };
    }

    public removePhase(plan: SyncPlan, { lock, manifest, discovered }: { lock: LockData; manifest: ManifestData; discovered: DiscoveredSources }): SyncRemovalSummary {
        return new RemovalPhase({ backend: this.backend }).removePhase(plan, { lock, manifest, discovered });
    }

    public addPhase(discovered: DiscoveredSources, agents: string[]): { installs: SyncInstallResult[]; addFailed: boolean } {
        return new SyncInstallPhase({ backend: this.backend }).addPhase(discovered, agents);
    }

    public syncSharedFilesPhase({ manifest, lock, discovered }: { manifest: ManifestData; lock: LockData; discovered: DiscoveredSources }): SharedSyncResult {
        return new SyncSharedFiles({
            backend: this.backend,
            manifestStore: this.manifestStore,
        }).syncSharedFilesPhase({
            manifest,
            lock,
            discovered,
            retainedPaths: new SyncDestinations({ backend: this.backend }).collect(manifest, discovered).retainedPaths(),
        });
    }

    public syncSubagentsPhase({ lock, manifest, discovered, force = false }: { lock: LockData; manifest: ManifestData; discovered: DiscoveredSources; force?: boolean }): SubagentSyncResult {
        const retainedPaths = new SyncDestinations({ backend: this.backend }).collect(manifest, discovered).retainedPaths();
        return new SubagentSyncPhase({ root: this.backend.root }).synchronize({ lock, discovered, force, retainedPaths });
    }
}
