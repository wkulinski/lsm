import path from 'node:path';

import Hashing from '../shared/Hashing';
import LockNormalizer from './LockNormalizer';
import ManifestNormalizer from './ManifestNormalizer';
import SyncLockValidator from '../sync/SyncLockValidator';
import InstallationError, { installationPath } from '../sync/InstallationError';
import type { LockData, LockSourceMeta, ManifestData, SkillEntry, SubagentEntry } from '../types/manifest';

interface RecordValue { [key: string]: unknown }

/** Strict, inspection-only boundary. Legacy sync normalization remains backward compatible. */
export default class InstallationLockReader {
    public read(manifestJson: unknown, lockJson: unknown): { manifest: ManifestData; lock: LockData } {
        const manifest = this.readManifest(manifestJson);
        const lock = this.readLock(lockJson);
        const mismatch = new SyncLockValidator().validateManifest({ manifest, lock });
        if (mismatch) {
            this.fail(mismatch, 'selection-mismatch');
        }
        manifest.sources.forEach((source) => {
            const meta = lock.sources[source.source];
            const mode = source.skills === null ? 'all' : 'explicit';
            if (meta.mode !== mode) {
                this.fail(`Skill selection mode does not match the lock for ${source.source}.`, 'selection-mismatch');
            }
            this.selection(source.skills, meta.skillEntries, `skills in ${source.source}`, true);
            const subagents = (manifest.subagents ?? []).length > 0
                ? (source.subagents === null ? null : source.subagents ?? [])
                : [];
            this.subagentSelection(subagents, meta, source.source);
            if (!(manifest.subagents ?? []).includes('opencode') && (meta.pluginEntries ?? []).length > 0) {
                this.fail(`Plugins are locked but OpenCode is not enabled for ${source.source}.`, 'selection-mismatch');
            }
        });
        return { manifest, lock };
    }

    public readLock(value: unknown): LockData {
        const raw = this.record(value, 'lock');
        if (raw.schemaVersion !== 5 && raw.schemaVersion !== 6) {
            this.fail('Installation inspection requires lock schemaVersion 5 or 6.');
        }
        this.strings(raw.agents, 'lock.agents');
        if (typeof raw.subagents !== 'undefined') {
            this.strings(raw.subagents, 'lock.subagents');
            if (raw.schemaVersion === 5 && (raw.subagents as string[]).length > 0) {
                this.fail('Lock v5 cannot contain subagent targets.');
            }
        }
        const sources = this.record(raw.sources, 'lock.sources');
        Object.entries(sources).forEach(([source, sourceValue]) => {
            if (!source.trim()) {
                this.fail('Lock source name cannot be empty.');
            }
            const meta = this.record(sourceValue, source);
            if (meta.mode !== 'all' && meta.mode !== 'explicit') {
                this.fail(`Missing or invalid selection mode for ${source}.`);
            }
            if (Object.hasOwn(meta, 'subagentMode')) {
                this.validateSubagentMode(meta.subagentMode, raw.schemaVersion);
            }
            const resolved = this.record(meta.resolved, `${source}.resolved`);
            if (typeof resolved.resolvedCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resolved.resolvedCommit)) {
                this.fail(`Expected a full Git object identifier for ${source}.`);
            }
            if (resolved.subpath !== null && typeof resolved.subpath !== 'undefined') {
                installationPath(resolved.subpath);
            }
            const skills = this.entries(meta.skillEntries, `${source}.skillEntries`);
            const names = new Set<string>();
            skills.forEach((entry) => {
                this.name(entry.name, names, 'skill');
                installationPath(entry.sourcePath);
                this.paths(entry.sharedFiles, 'skill.sharedFiles');
                const hash = this.record(entry.hash, 'skill.hash');
                this.sha(hash.treeSha256);
                const files = this.entries(hash.files, 'skill.hash.files');
                const paths = new Set<string>();
                files.forEach((file) => {
                    const filePath = installationPath(file.path);
                    if (paths.has(filePath)) {
                        this.fail(`Duplicate skill file: ${filePath}`);
                    }
                    paths.add(filePath);
                    this.sha(file.sha256);
                });
                if (!paths.has('SKILL.md')) {
                    this.fail('Skill inventory must include SKILL.md.');
                }
                const payload = files.map(file => ({ path: file.path as string, sha256: file.sha256 as string }));
                if (Hashing.hashOrderedFileEntries(payload) !== hash.treeSha256) {
                    this.fail(`Skill tree digest does not match its file inventory: ${String(entry.name)}`);
                }
            });
            const subagents = raw.schemaVersion === 6 && meta.subagentMode === 'all'
                ? this.entries(meta.subagentEntries, 'subagentEntries')
                : this.optionalEntries(meta.subagentEntries, 'subagentEntries');
            const subagentNames = new Set<string>();
            subagents.forEach((entry) => {
                this.name(entry.name, subagentNames, 'subagent');
                this.managed(entry);
                this.paths(entry.sharedFiles, 'subagent.sharedFiles');
            });
            this.optionalEntries(meta.pluginEntries, 'pluginEntries').forEach((entry) => {
                this.managed(entry);
            });
            if (raw.schemaVersion === 5 && (subagents.length > 0 || typeof meta.pluginEntries !== 'undefined' || typeof meta.sharedEntries !== 'undefined')) {
                this.fail('Lock v5 cannot contain v6 managed entries.');
            }
            const shared = raw.schemaVersion === 5
                ? this.optionalEntries(meta.sharedFileHashes, 'sharedFileHashes')
                : this.optionalEntries(meta.sharedEntries, 'sharedEntries');
            if (raw.schemaVersion === 6 && Object.hasOwn(meta, 'sharedFileHashes')) {
                this.optionalEntries(meta.sharedFileHashes, 'sharedFileHashes').forEach((entry) => {
                    installationPath(entry.path);
                    this.sha(entry.sha256);
                });
            }
            const sharedPaths = new Set<string>();
            shared.forEach((entry) => {
                if (raw.schemaVersion === 5) {
                    installationPath(entry.path);
                    this.sha(entry.sha256);
                }
                else {
                    this.managed(entry);
                    this.strings(entry.owners, 'shared.owners');
                }
                const sharedPath = String(raw.schemaVersion === 5 ? entry.path : entry.sourcePath);
                if (sharedPaths.has(sharedPath)) {
                    this.fail(`Duplicate shared source path: ${sharedPath}`);
                }
                sharedPaths.add(sharedPath);
            });
            // A declaration cannot silently disappear because its hash is absent or malformed.
            [...((raw.agents as string[]).length > 0 ? skills : []), ...subagents].forEach((entry) => {
                (entry.sharedFiles as string[]).forEach((file) => {
                    if (!sharedPaths.has(file)) {
                        this.fail(`Missing hash for declared shared file: ${file}`);
                    }
                });
            });
        });
        return new LockNormalizer({ lockFileName: 'skills.lock.json' }).normalize(raw);
    }

    private validateManifest(value: unknown): void {
        const raw = this.record(value, 'manifest');
        if (typeof raw.sources !== 'undefined') {
            this.entries(raw.sources, 'manifest.sources').forEach((source) => {
                ['skills', 'subagents'].forEach((kind) => {
                    if (Array.isArray(source[kind])) {
                        this.strings(source[kind], `manifest.${kind}`);
                    }
                });
            });
        }
    }

    private readManifest(value: unknown): ManifestData {
        try {
            this.validateManifest(value);
            return new ManifestNormalizer({ manifestFileName: 'skills.json' }).normalize(value);
        }
        catch (error) {
            throw new InstallationError({ code: 'invalid-input', message: error instanceof Error ? error.message : String(error) });
        }
    }

    private selection(
        selected: string[] | null,
        entries: (SkillEntry | SubagentEntry)[],
        label: string,
        allowDirectoryAlias: boolean,
    ): void {
        if (selected === null) {
            return;
        }
        const aliases = new Map<string, Set<string>>();
        const canonicalNames = new Set(entries.map(entry => entry.name.toLowerCase()));
        entries.forEach((entry) => {
            const keys = [entry.name.toLowerCase()];
            if (allowDirectoryAlias && !canonicalNames.has(path.posix.basename(entry.sourcePath).toLowerCase())) {
                keys.push(path.posix.basename(entry.sourcePath).toLowerCase());
            }
            keys.forEach((key) => {
                const matches = aliases.get(key) ?? new Set<string>();
                matches.add(entry.name);
                aliases.set(key, matches);
            });
        });
        const desired = new Set<string>();
        selected.forEach((name) => {
            const matches = aliases.get(name.toLowerCase());
            if (matches?.size !== 1) {
                this.fail(`Cannot match selected ${label}: ${name}.`, matches ? 'selection-unverifiable' : 'selection-mismatch');
            }
            matches.forEach(match => desired.add(match));
        });
        if (desired.size !== entries.length) {
            this.fail(`Locked ${label} do not match the current selection.`, 'selection-mismatch');
        }
    }

    private validateSubagentMode(value: unknown, schemaVersion: unknown): void {
        if (schemaVersion !== 6 || (value !== 'all' && value !== 'explicit')) {
            this.fail('Subagent selection mode must be all or explicit in a v6 lock.');
        }
    }

    private subagentSelection(selected: string[] | null, meta: LockSourceMeta, source: string): void {
        const mode = selected === null ? 'all' : 'explicit';
        if (meta.subagentMode && meta.subagentMode !== mode) {
            this.fail(`Subagent selection mode does not match the lock for ${source}.`, 'selection-mismatch');
        }
        if (selected === null && !meta.subagentMode) {
            this.fail(`Cannot prove an all-subagents selection offline for ${source}; run lsm sync --update to record its mode.`, 'selection-unverifiable');
        }
        this.selection(selected, meta.subagentEntries ?? [], `subagents in ${source}`, false);
    }

    private managed(entry: RecordValue): void {
        installationPath(entry.sourcePath);
        installationPath(entry.targetPath);
        const hash = this.record(entry.hash, 'managed hash');
        this.sha(hash.sha256);
        if (typeof hash.executable !== 'boolean') {
            this.fail('Managed file executable expectation must be recorded as boolean.');
        }
    }

    private record(value: unknown, label: string): RecordValue {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            this.fail(`Expected an object for ${label}.`);
        }
        return value as RecordValue;
    }

    private entries(value: unknown, label: string): RecordValue[] {
        if (!Array.isArray(value)) {
            this.fail(`Missing or invalid inventory: ${label}.`);
        }
        return value.map(entry => this.record(entry, label));
    }

    private optionalEntries(value: unknown, label: string): RecordValue[] {
        return typeof value === 'undefined' ? [] : this.entries(value, label);
    }

    private strings(value: unknown, label: string): string[] {
        if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.trim() || entry !== entry.trim())) {
            this.fail(`Expected non-empty strings for ${label}.`);
        }
        return value as string[];
    }

    private paths(value: unknown, label: string): void {
        this.strings(value, label).forEach(entry => installationPath(entry));
    }

    private name(value: unknown, names: Set<string>, kind: string): void {
        if (typeof value !== 'string' || !value.trim() || value !== value.trim() || names.has(value.toLowerCase())) {
            this.fail(`Invalid or duplicate ${kind} name.`);
        }
        names.add(value.toLowerCase());
    }

    private sha(value: unknown): void {
        if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
            this.fail('Expected a lowercase SHA-256 digest.');
        }
    }

    private fail(message: string, code: 'invalid-lock' | 'selection-mismatch' | 'selection-unverifiable' = 'invalid-lock'): never {
        throw new InstallationError({ code, message });
    }
}
