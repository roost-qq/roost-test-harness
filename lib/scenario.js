import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SCENARIOS_DIR, HARNESS_ROOT } from './paths.js';
import { argumentsFor, toolSchemas } from './tools.js';

const require = createRequire(import.meta.url);
const YAML = require(path.join(HARNESS_ROOT, 'vendor', 'node_modules', 'yaml'));

export function loadScenario(fileOrId) {
  const candidates = path.isAbsolute(fileOrId) || fileOrId.endsWith('.yaml') || fileOrId.endsWith('.yml')
    ? [path.isAbsolute(fileOrId) ? fileOrId : path.resolve(fileOrId)]
    : [path.join(SCENARIOS_DIR, `${fileOrId}.yaml`), path.join(SCENARIOS_DIR, `${fileOrId}.yml`)];
  const file = candidates.find(p => fs.existsSync(p));
  if (!file) throw new Error(`scenario not found: ${fileOrId}`);
  const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
  return validateScenario(doc, file);
}

export function validateScenario(doc, file = '<inline>') {
  if (!doc || typeof doc !== 'object') throw new Error(`${file}: empty scenario`);
  if (doc.schemaVersion !== 1) throw new Error(`${file}: unsupported schemaVersion (expected 1)`);
  if (!doc.id || !/^[a-z0-9-]+$/.test(doc.id)) throw new Error(`${file}: id must be lowercase letters/digits/dashes`);
  if (!['roost-host/1', '/v1/message', 'panel-self-test', 'direct-http'].includes(doc.via)) {
    throw new Error(`${file}: unsupported via ${doc.via}`);
  }
  if (doc.mock && !Array.isArray(doc.mock.steps)) throw new Error(`${file}: mock.steps must be an array`);
  if (!Array.isArray(doc.expect)) throw new Error(`${file}: expect must be an array`);
  for (const [i, e] of doc.expect.entries()) {
    if (!['P0', 'P1', 'P2'].includes(e.level)) throw new Error(`${file}: expect[${i}].level must be P0/P1/P2`);
    if (!['tool_call', 'no_error', 'status', 'not_contains', 'text_contains', 'max_turns'].includes(e.type)) {
      throw new Error(`${file}: expect[${i}].type unsupported: ${e.type}`);
    }
  }
  return { ...doc, _file: file };
}

/** harness gen --tool <name>：生成合法 / 缺必填 / 类型错 / 边界值四类场景。 */
export function generateScenarios(toolName) {
  const schemas = toolSchemas();
  const schema = schemas[toolName];
  if (!schema) throw new Error(`unknown tool: ${toolName}`);
  return [
    ['valid', '合法参数'],
    ['missing-required', '缺必填'],
    ['wrong-type', '类型错'],
    ['boundary', '边界值'],
  ].map(([kind, label]) => {
    const args = argumentsFor(schema, kind);
    return {
      schemaVersion: 1,
      id: `gen-${toolName}-${kind}`.replace(/_/g, '-'),
      via: 'roost-host/1',
      chat: { kind: 'group', id: 'roost-test-group' },
      sender: { bucket: 'owner', name: '主人', userId: '10001' },
      text: `测试工具 ${toolName}（${label}）`,
      mock: { steps: [{ tool: toolName, arguments: args }] },
      expect: [
        { level: 'P0', type: 'tool_call', tool: toolName, arguments: args },
        { level: 'P1', type: 'no_error' },
      ],
    };
  });
}
