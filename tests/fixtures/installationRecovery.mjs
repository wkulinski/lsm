import fs from 'node:fs';
import path from 'node:path';

import { createManager } from '../../src/index.ts';
import SourceResolver from '../../src/core/source/SourceResolver.ts';

const [workspace, source, phase, candidatePath] = process.argv.slice(2);
SourceResolver.prototype.resolve = () => ({ ok: true, handler: 'github', provider: 'github', url: source, ref: null, subpath: null, webUrl: source });
const rename = fs.renameSync.bind(fs);
fs.renameSync = (from, to) => {
    const promotion = String(from).endsWith('.tmp') && String(to).endsWith('.json') && !String(to).endsWith('.pending.json');
    if (promotion && phase === 'before') {
        process.kill(process.pid, 'SIGKILL');
    }
    rename(from, to);
    if ((promotion && phase === 'after') || (String(from).endsWith('.stage') && phase === 'mixed')) {
        process.kill(process.pid, 'SIGKILL');
    }
};
const previousLock = candidatePath === 'candidate' ? JSON.parse(fs.readFileSync(path.join(workspace, 'candidate.json'), 'utf8')) : null;
const result = await createManager({ cwd: workspace }).runRestoreInstallation(previousLock ? { previousLock } : {});
process.stdout.write(JSON.stringify(result));
process.exitCode = result.exitCode;
