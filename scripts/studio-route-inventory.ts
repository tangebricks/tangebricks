/**
 * Writes apps/studio-api/route-inventory.txt: every Studio API route with its guards (scripts/lib/studio-route-inventory.ts
 * says what that covers). apps/studio-api/test/route-inventory.node.test.ts fails when the file is out of date.
 *
 * Usage: node scripts/studio-route-inventory.ts
 */
import { writeFileSync } from "node:fs";
import { createStudioApiApp } from "../apps/studio-api/src/index.ts";
import { ROUTE_INVENTORY_FILE, readStudioSources, studioRouteInventory } from "./lib/studio-route-inventory.ts";

writeFileSync(ROUTE_INVENTORY_FILE, await studioRouteInventory(createStudioApiApp(), readStudioSources()));
console.log(`wrote ${ROUTE_INVENTORY_FILE}`);
