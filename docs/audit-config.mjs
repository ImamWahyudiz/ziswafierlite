/**
 * Lists settings in an exported configuration that cannot work as intended.
 * Usage: node docs/audit-config.mjs path/to/ziswaf-config.json
 * Reads the file only; settings such as the AI key are never printed.
 */
import { readFileSync } from "node:fs";
import { auditMaster } from "../js/engine/config_audit.js";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node docs/audit-config.mjs <config.json>");
  process.exit(1);
}
const issues = auditMaster(JSON.parse(readFileSync(file, "utf8")));
for (const type of [...new Set(issues.map(issue => issue.type))]) {
  const group = issues.filter(issue => issue.type === type);
  console.log(`\n${type} (${group.length})`);
  for (const issue of group) console.log(`  ${issue.item}: ${issue.value} -> ${issue.detail}`);
}
console.log(`\n${issues.length} temuan`);
