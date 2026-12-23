import fs from 'node:fs';
import path from 'node:path';
import { DSH_ROOST, HARNESS_ROOT } from './paths.js';

const SCHEMA_OVERRIDE = path.join(HARNESS_ROOT, 'config', 'tool-schemas.json');

function readArrayBlock(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) return [];
  const bracket = src.indexOf('[', start + marker.length);
  if (bracket < 0) return [];
  let depth = 0;
  for (let i = bracket; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']') {
      depth--;
      if (depth === 0) return src.slice(bracket + 1, i);
    }
  }
  return [];
}

function quotedNames(block) {
  return [...block.matchAll(/['"]([a-zA-Z0-9_]+)['"]/g)].map(m => m[1]);
}

/** 从 ts-src/tool-loader.ts 权威来源动态发现当前开发版工具面。 */
export function discoverTools() {
  const root = process.env.DSH_ROOST_DIR || DSH_ROOST;
  const file = path.join(root, 'ts-src', 'tool-loader.ts');
  if (!fs.existsSync(file)) throw new Error(`tool-loader.ts not found: ${file}`);
  const src = fs.readFileSync(file, 'utf8');
  const always = quotedNames(readArrayBlock(src, 'TOOL_LOADER_ALWAYS'));
  const groupsBlock = readArrayBlock(src, 'TOOL_LOADER_GROUPS');
  const groups = [];
  for (const m of groupsBlock.matchAll(/id:\s*'([^']+)'[\s\S]*?tools:\s*\[([\s\S]*?)\]/g)) {
    groups.push({ id: m[1], tools: quotedNames(m[2]) });
  }
  const deferred = groups.flatMap(g => g.tools);
  const names = [...new Set([...always, ...deferred])];
  const reserved = quotedNames(readArrayBlock(src, 'TOOL_LOADER_RESERVED_ALWAYS'));
  return {
    source: path.relative(HARNESS_ROOT, file).replace(/\\/g, '/'),
    always,
    groups,
    deferred,
    reserved,
    names,
    count: names.length,
    dshPresets: ['read', 'read_image', 'write', 'edit', 'apply_patch', 'pwsh'],
  };
}

export function toolSchemas() {
  let overrides = {};
  if (fs.existsSync(SCHEMA_OVERRIDE)) {
    overrides = JSON.parse(fs.readFileSync(SCHEMA_OVERRIDE, 'utf8'));
  }
  const { names } = discoverTools();
  const schemas = {};
  for (const name of names) {
    schemas[name] = overrides[name] || {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
      _synthetic: true,
    };
  }
  return schemas;
}

function valueOfType(type, boundary = false) {
  switch (type) {
    case 'integer':
    case 'number': return boundary ? 2147483647 : 1;
    case 'boolean': return true;
    case 'array': return boundary ? ['x'.repeat(4096)] : [];
    case 'object': return {};
    default: return boundary ? 'x'.repeat(4096) : 'roost-test';
  }
}

/** 按 JSON Schema 生成四类参数：valid / missing-required / wrong-type / boundary。 */
export function argumentsFor(schema, kind = 'valid') {
  const s = schema || { type: 'object', properties: {}, required: [] };
  const props = s.properties || {};
  const required = s.required || [];
  const out = {};
  for (const [key, def] of Object.entries(props)) {
    if (required.includes(key) || kind === 'valid') {
      out[key] = valueOfType(def.type || 'string', kind === 'boundary');
    }
  }
  if (kind === 'missing-required') {
    const key = required[0] || Object.keys(props)[0];
    if (key) delete out[key];
  } else if (kind === 'wrong-type') {
    const key = required[0] || Object.keys(props)[0];
    if (key) {
      const t = props[key]?.type || 'string';
      out[key] = t === 'string' ? 12345 : 'not-a-' + t;
    }
  }
  return out;
}
