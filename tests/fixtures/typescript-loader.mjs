// Child-process fault fixtures execute the source under test using the existing TypeScript compiler.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

function resolveTypeScript(specifier, parentURL) {
    if (!specifier.startsWith('.') || !parentURL) {
        return null;
    }
    return ['.ts', '/index.ts'].map(suffix => new URL(`${specifier}${suffix}`, parentURL))
        .find(url => fs.existsSync(fileURLToPath(url)));
}

export async function resolve(specifier, context, nextResolve) {
    try {
        return await nextResolve(specifier, context);
    }
    catch (error) {
        const url = resolveTypeScript(specifier, context.parentURL);
        if (url) {
            return { url: url.href, shortCircuit: true };
        }
        throw error;
    }
}

export async function load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
        const source = ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true },
        }).outputText;
        return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
}
