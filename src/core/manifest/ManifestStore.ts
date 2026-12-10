import fs from 'node:fs';
import path from 'node:path';

import Helpers from '../shared/Helpers';
import { hasSymlinkInPath } from '../filesystem/PathUtils';
import ManifestNormalizer, { MANIFEST_SCHEMA_VERSION } from './ManifestNormalizer';
import LockNormalizer, { LOCK_SCHEMA_VERSION } from './LockNormalizer';
import InstallationLockReader from './InstallationLockReader';
import InstallationError from '../sync/InstallationError';
import {
    lockManagedSharedFilesBySource,
    lockManagedSkills,
} from './lockMappers';
import type {
    LockData,
    LockSourceMeta,
    ManifestData,
} from '../types/manifest';

const DEFAULT_JSON_INDENT = 4;

export default class ManifestStore {
    public manifestPath: string;
    public lockPath: string;

    public constructor({ manifestPath, lockPath }: { manifestPath: string; lockPath: string }) {
        this.manifestPath = manifestPath;
        this.lockPath = lockPath;
    }

    public ensureFiles({ deferLock = false }: { deferLock?: boolean } = {}): string[] {
        const created: string[] = [];
        this.assertSafePath(this.manifestPath);
        this.assertSafePath(this.lockPath);

        if (!fs.existsSync(this.manifestPath)) {
            this.ensureDirForFile(this.manifestPath);
            this.writeJson(this.manifestPath, { schemaVersion: MANIFEST_SCHEMA_VERSION, agents: [], sources: [] });
            created.push(this.manifestPath);
        }

        if ((!deferLock || created.length > 0) && !fs.existsSync(this.lockPath)) {
            this.ensureDirForFile(this.lockPath);
            this.writeJson(this.lockPath, {
                schemaVersion: LOCK_SCHEMA_VERSION,
                generatedAt: new Date().toISOString(),
                agents: [],
                subagents: [],
                sources: {},
            });
            created.push(this.lockPath);
        }

        return created;
    }

    public loadManifest(): ManifestData {
        return new ManifestNormalizer({ manifestFileName: path.basename(this.manifestPath) }).normalize(this.loadJson(this.manifestPath));
    }

    public loadInstallation(): { manifest: ManifestData; lock: LockData; rawLock: unknown } {
        const manifestJson = this.loadInstallationJson(this.manifestPath);
        const rawLock = this.loadInstallationJson(this.lockPath);
        const inputs = new InstallationLockReader().read(manifestJson, rawLock);
        return { ...inputs, rawLock };
    }

    private loadInstallationJson(filePath: string): unknown {
        const filesystemRoot = path.parse(path.resolve(filePath)).root;
        if (hasSymlinkInPath(filePath, filesystemRoot)) {
            throw new InstallationError({ code: 'unsafe-path', path: filePath, message: 'Installation configuration contains a symbolic link or invalid parent.' });
        }
        if (!fs.lstatSync(filePath).isFile()) {
            throw new InstallationError({ code: 'invalid-input', path: filePath, message: 'Installation configuration must be a regular file.' });
        }
        return this.loadJson(filePath);
    }

    public loadLock(): LockData {
        if (!fs.existsSync(this.lockPath)) {
            return new LockNormalizer({ lockFileName: path.basename(this.lockPath) }).emptyLock();
        }

        return new LockNormalizer({ lockFileName: path.basename(this.lockPath) }).normalize(this.loadJson(this.lockPath));
    }

    public lockManagedSkills(lockSources: { [key: string]: LockSourceMeta } | undefined): string[] {
        return lockManagedSkills(lockSources);
    }

    public writeLock({ agents, subagents = [], sources, skillLayout }: Omit<LockData, 'schemaVersion'>): void {
        const normalizedSources = new LockNormalizer({ lockFileName: path.basename(this.lockPath) }).toV6Sources(sources);
        this.ensureDirForFile(this.lockPath);
        this.writeJson(this.lockPath, {
            schemaVersion: LOCK_SCHEMA_VERSION,
            generatedAt: new Date().toISOString(),
            ...(skillLayout ? { skillLayout } : {}),
            agents: Helpers.sortUniq(agents),
            subagents: Helpers.sortUniq(subagents),
            sources: normalizedSources,
        });
    }

    public lockManagedSharedFilesBySource(lockSources: { [key: string]: LockSourceMeta } | undefined): { [key: string]: string[] } {
        return lockManagedSharedFilesBySource(lockSources, { lockFileName: path.basename(this.lockPath) });
    }

    private loadJson(filePath: string): unknown {
        this.assertSafePath(filePath);
        if (!fs.existsSync(filePath)) {
            Helpers.die(`File not found: ${filePath}`);
            return null;
        }
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
        catch (e) {
            Helpers.die(`Invalid JSON: ${filePath}\n${String(e)}`);
            return null;
        }
    }

    private writeJson(filePath: string, obj: unknown, indent = DEFAULT_JSON_INDENT): void {
        this.assertSafePath(filePath);
        fs.writeFileSync(filePath, `${JSON.stringify(obj, null, indent)}\n`, 'utf8');
    }

    private ensureDirForFile(filePath: string): void {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    private assertSafePath(filePath: string): void {
        const filesystemRoot = path.parse(path.resolve(filePath)).root;
        if (hasSymlinkInPath(filePath, filesystemRoot)) {
            Helpers.die(`Manifest path contains a symbolic link: ${filePath}`);
        }
    }
}
