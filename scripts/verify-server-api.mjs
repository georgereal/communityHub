#!/usr/bin/env node
/**
 * Smoke-check that the explicit server-native API route table loads under Node.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { API_ROUTE_DEFINITIONS } from '../server/apiRouteDefs.js';

await import('../server/apiRouter.js');

const modules = [...new Set(API_ROUTE_DEFINITIONS.map((definition) => definition.module))].sort();
let failed = 0;

for (const file of modules) {
    try {
        const mod = await import(pathToFileURL(resolve(process.cwd(), file)).href);
        if (typeof mod.default !== 'function') {
            console.error(`FAIL ${file}: missing default export handler`);
            failed += 1;
            continue;
        }
        console.log(`OK   ${file}`);
    } catch (err) {
        console.error(`FAIL ${file}: ${err.message}`);
        failed += 1;
    }
}

if (failed) {
    console.error(`\n${failed} server API module(s) failed to load.`);
    process.exit(1);
}

console.log(`\nAll ${modules.length} server API modules loaded.`);
