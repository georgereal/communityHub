#!/usr/bin/env node
/**
 * Verify that every module reachable from the Hetzner production server entry
 * is inside the runtime tree copied by scripts/deploy/deploy-hetzner.sh.
 *
 * This catches the failure mode where an API works locally only because the
 * full repository checkout contains files that are not present on the VPS.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { API_ROUTE_DEFINITIONS } from '../server/apiRouteDefs.js';

const ROOT = process.cwd();
const ENTRY = resolve(ROOT, 'server/index.js');
const RUNTIME_ROOTS = [
    'server',
    'packages',
    'apps/new/api',
].map((part) => resolve(ROOT, part));

const IMPORT_RE = /(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function isInsideRuntime(file) {
    return RUNTIME_ROOTS.some((root) => file === root || file.startsWith(`${root}/`));
}

function resolveImport(specifier, fromFile) {
    if (!specifier.startsWith('.')) return null;
    const base = resolve(dirname(fromFile), specifier);
    const candidates = [base, `${base}.js`, join(base, 'index.js')];
    for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return base;
}

const errors = [];
const visited = new Set();

function scan(file) {
    if (visited.has(file)) return;
    visited.add(file);

    if (!isInsideRuntime(file)) {
        errors.push(`${relative(ROOT, file)} is outside the Hetzner runtime roots`);
        return;
    }
    if (!existsSync(file)) {
        errors.push(`${relative(ROOT, file)} does not exist`);
        return;
    }

    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(IMPORT_RE)) {
        const specifier = match[1] || match[2];
        if (!specifier?.startsWith('.')) continue;
        const target = resolveImport(specifier, file);
        const targetRel = relative(ROOT, target);
        if (!isInsideRuntime(target)) {
            errors.push(`${relative(ROOT, file)} imports ${specifier} → ${targetRel}, outside the Hetzner runtime roots`);
            continue;
        }
        if (!existsSync(target)) {
            errors.push(`${relative(ROOT, file)} imports ${specifier} → ${targetRel}, but the file does not exist`);
            continue;
        }
        scan(target);
    }
}

scan(ENTRY);

const definitionKeys = new Set();
for (const definition of API_ROUTE_DEFINITIONS) {
    if (definitionKeys.has(definition.key)) {
        errors.push(`duplicate API route key: ${definition.key}`);
    }
    definitionKeys.add(definition.key);
    const modulePath = resolve(ROOT, definition.module);
    if (!existsSync(modulePath)) {
        errors.push(`route ${definition.key} module missing: ${definition.module}`);
    } else if (!isInsideRuntime(modulePath)) {
        errors.push(`route ${definition.key} module outside runtime roots: ${definition.module}`);
    }
}

if (errors.length) {
    console.error('Hetzner runtime verification failed:\n' + errors.map((err) => `  - ${err}`).join('\n'));
    process.exit(1);
}

console.log(`Hetzner runtime OK (${visited.size} reachable modules, ${API_ROUTE_DEFINITIONS.length} explicit API routes).`);
