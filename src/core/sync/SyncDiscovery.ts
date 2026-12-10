import Helpers from '../shared/Helpers';
import type {
    BackendLike,
    DiscoveredSources,
    FileHashEntry,
    LockData,
    ManifestData,
    ResolvedSourceMeta,
    SkillEntry,
    ManagedFileHashEntry,
    SourceDiscoverySuccess,
    SubagentEntry,
} from '../types';

interface ListedSkillsResult {
    skills: string[];
    skillEntries: SkillEntry[];
    skillCandidates?: SkillEntry[];
    sharedFileHashes: FileHashEntry[];
    managedSharedFileHashes?: ManagedFileHashEntry[];
    aliasMap: Map<string, string>;
    listedAt: string;
    resolved: ResolvedSourceMeta;
    subagents: SourceDiscoverySuccess['subagents'];
    subagentSharedFiles: SourceDiscoverySuccess['subagentSharedFiles'];
    plugins: SourceDiscoverySuccess['plugins'];
}

export default class SyncDiscovery {
    private readonly backend: BackendLike;

    public constructor({ backend }: { backend: BackendLike }) {
        this.backend = backend;
    }

    public discover(manifest: ManifestData, { update = true, lock }: { update?: boolean; lock?: LockData } = {}): { discovered: DiscoveredSources; missingRequested: { source: string; skill: string }[] } {
        const discovered: DiscoveredSources = {};
        const missingRequested: { source: string; skill: string }[] = [];

        manifest.sources.forEach(({ source, skills, subagents }) => {
            const resolvedCommit = update ? null : lock?.sources[source]?.resolved.resolvedCommit ?? null;
            const activeSubagentSelection = (manifest.subagents ?? []).length > 0 ? (subagents ?? null) : [];
            const includePlugins = (manifest.subagents ?? []).includes('opencode');
            const subagentMode = activeSubagentSelection === null
                ? 'all'
                : activeSubagentSelection.length > 0 ? 'explicit' : 'none';
            const lockedSubagentEntries = lock?.sources[source]?.subagentEntries ?? [];
            const listed = this.listSourceOrDie({
                source,
                skills,
                subagents: activeSubagentSelection ?? null,
                includePlugins,
                mode: update ? 'update' : 'locked',
                resolvedCommit,
                lockedSubagentEntries,
            });
            const selected = this.selectSkills(listed, skills, manifest.agents.length > 0);
            selected.missingRequested.forEach(skill => missingRequested.push({ source, skill }));
            discovered[source] = {
                ...selected,
                subagentMode,
                listedAt: listed.listedAt,
                subagents: listed.subagents,
                subagentSharedFiles: listed.subagentSharedFiles,
                plugins: listed.plugins,
                resolved: listed.resolved,
            };
        });

        return { discovered, missingRequested };
    }

    private selectSkills(listed: ListedSkillsResult, selection: string[] | null, installSkills: boolean): Pick<
        DiscoveredSources[string], 'mode' | 'skills' | 'skillEntries' | 'skillCandidates' | 'sharedFileHashes' | 'managedSharedFileHashes' | 'missingRequested'
    > {
        const sharedFileHashes = installSkills ? listed.sharedFileHashes : [];
        const managedSharedFileHashes = installSkills ? listed.managedSharedFileHashes : [];
        if (selection === null) {
            return {
                mode: 'all',
                skills: listed.skills,
                skillEntries: listed.skillEntries,
                ...(listed.skillCandidates?.length ? { skillCandidates: listed.skillCandidates } : {}),
                sharedFileHashes,
                managedSharedFileHashes,
                missingRequested: [],
            };
        }

        const { desired, missing } = this.resolveDesiredSkills(selection, listed.aliasMap);
        const skills = Helpers.sortUniq(desired);
        const selectedNames = new Set(skills.map(name => name.toLowerCase()));
        const skillEntries = listed.skillEntries.filter(entry => selectedNames.has(entry.name.toLowerCase()));
        const candidates = listed.skillCandidates?.filter(entry => selectedNames.has(entry.name.toLowerCase()));
        const sharedFiles = new Set(skillEntries.flatMap(entry => entry.sharedFiles));
        return {
            mode: 'explicit',
            skills,
            skillEntries,
            ...(candidates?.length ? { skillCandidates: candidates } : {}),
            sharedFileHashes: sharedFileHashes.filter(entry => sharedFiles.has(entry.path)),
            managedSharedFileHashes: managedSharedFileHashes?.filter(entry => sharedFiles.has(entry.path)),
            missingRequested: missing,
        };
    }

    private listSkillsOrDie(source: string, skills: string[] | null, resolvedCommit: string | null): ListedSkillsResult {
        const options: { includeInternal: boolean; resolvedCommit?: string } = {
            includeInternal: !!(skills && skills.length > 0),
        };
        if (resolvedCommit) {
            options.resolvedCommit = resolvedCommit;
        }
        const listed = this.backend.listSkills(source, options);
        if (listed.ok) {
            return {
                skills: listed.skills,
                skillEntries: listed.skillEntries,
                sharedFileHashes: listed.sharedFileHashes,
                managedSharedFileHashes: listed.managedSharedFileHashes,
                aliasMap: listed.aliasMap,
                listedAt: new Date().toISOString(),
                resolved: listed.resolved,
                subagents: [],
                subagentSharedFiles: [],
                plugins: [],
            };
        }

        throw Helpers.error(listed.error, listed.details ? listed.details.slice(0, 2000) : null);
    }

    private listSourceOrDie({
        source,
        skills,
        subagents,
        includePlugins,
        mode,
        resolvedCommit,
        lockedSubagentEntries,
    }: {
        source: string;
        skills: string[] | null;
        subagents: string[] | null;
        includePlugins: boolean;
        mode: 'update' | 'locked';
        resolvedCommit: string | null;
        lockedSubagentEntries: SubagentEntry[];
    }): ListedSkillsResult {
        if (typeof this.backend.discoverSource !== 'function') {
            const listed = this.listSkillsOrDie(source, skills, resolvedCommit);
            return { ...listed, subagents: [], subagentSharedFiles: [], plugins: [] };
        }

        const listed = this.backend.discoverSource(source, {
            skills,
            subagents,
            includePlugins,
            mode,
            resolvedCommit,
            lockedSubagentEntries,
        });
        if (!listed.ok) {
            throw Helpers.error(listed.error, listed.details ? listed.details.slice(0, 2000) : null);
        }

        return listed;
    }

    private resolveDesiredSkills(skills: string[], aliasMap: Map<string, string>): { desired: string[]; missing: string[] } {
        const desired: string[] = [];
        const missing: string[] = [];

        skills.forEach((skillName) => {
            const resolved = aliasMap.get(skillName.toLowerCase());
            if (!resolved) {
                missing.push(skillName);
                return;
            }
            desired.push(resolved);
        });

        return { desired, missing };
    }
}
