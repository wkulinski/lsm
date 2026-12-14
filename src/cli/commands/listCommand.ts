import { resolveLockPath, resolveManifestPath } from '../../core/manager/configPaths';
import ManifestStore from '../../core/manifest/ManifestStore';

export interface ListCommandOptions {
    manifest?: string;
    lock?: string;
    json?: boolean;
}

export function runListCommand(options: ListCommandOptions): number {
    const root = process.cwd();
    const store = new ManifestStore({
        manifestPath: resolveManifestPath(root, options.manifest),
        lockPath: resolveLockPath(root, options.lock),
    });
    const { lock } = store.loadInstallation();
    const names = store.lockManagedSkills(lock.sources);

    if (options.json) {
        process.stdout.write(`${JSON.stringify(names)}\n`);
    }
    else if (names.length > 0) {
        const lines = names.map(name => name.replaceAll('\r', '\\r').replaceAll('\n', '\\n'));
        process.stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
}
