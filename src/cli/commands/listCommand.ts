import { resolveLockPath, resolveManifestPath } from '../../core/manager/configPaths';
import ManifestStore from '../../core/manifest/ManifestStore';
import InstallationInventory from '../../core/sync/InstallationInventory';

export interface ListCommandOptions {
    manifest?: string;
    lock?: string;
    json?: boolean;
    paths?: boolean;
}

export function runListCommand(options: ListCommandOptions): number {
    if (options.paths && !options.json) {
        throw new Error('--paths requires --json.');
    }
    const root = process.cwd();
    const store = new ManifestStore({
        manifestPath: resolveManifestPath(root, options.manifest),
        lockPath: resolveLockPath(root, options.lock),
    });
    const { lock, rawLock } = store.loadInstallation();
    const names = store.lockManagedSkills(lock.sources);

    if (options.json) {
        const inventory = options.paths ? InstallationInventory.fromLock(root, rawLock) : null;
        const output = inventory ? names.map(name => ({ name, paths: inventory.skillPaths(name) })) : names;
        process.stdout.write(`${JSON.stringify(output)}\n`);
    }
    else if (names.length > 0) {
        const lines = names.map(name => name.replaceAll('\r', '\\r').replaceAll('\n', '\\n'));
        process.stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
}
