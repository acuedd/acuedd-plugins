'use strict';
// Config loading for bug-hunt: a dependency-free YAML subset reader + layered merge
// (skill defaults < user config < repo config).
const fs = require('fs');
const path = require('path');
const os = require('os');

// ---- YAML subset: nested maps by indentation, "- scalar" lists, inline [a, b] lists, scalars, comments.
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q && line[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}
function scalar(raw) {
  const v = raw.trim();
  if (v === '' ) return '';
  if (/^".*"$/.test(v)) return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  if (/^\[.*\]$/.test(v)) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    const out = []; let cur = ''; let q = null;
    for (const c of inner) {
      if (q) { cur += c; if (c === q) q = null; continue; }
      if (c === '"' || c === "'") { q = c; cur += c; continue; }
      if (c === ',') { out.push(scalar(cur)); cur = ''; continue; }
      cur += c;
    }
    out.push(scalar(cur));
    return out;
  }
  if (/^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  if (/^(null|~)$/i.test(v)) return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}
function parseYaml(text) {
  const lines = text.split(/\r?\n/).map((l) => stripComment(l).replace(/\s+$/, '')).filter((l) => l.trim() !== '');
  let i = 0;
  function block(indent) {
    let result = null;
    while (i < lines.length) {
      const line = lines[i];
      const ind = line.match(/^ */)[0].length;
      if (ind < indent) break;
      if (ind > indent) throw new Error(`bad indentation at "${line.trim()}"`);
      const t = line.trim();
      if (t.startsWith('- ') || t === '-') {
        if (result === null) result = [];
        if (!Array.isArray(result)) throw new Error(`list item inside a map at "${t}"`);
        i++;
        result.push(scalar(t.slice(1)));
        continue;
      }
      const m = t.match(/^("[^"]+"|'[^']+'|[^:]+?):(\s+(.*))?$/);
      if (!m) throw new Error(`cannot parse "${t}"`);
      if (result === null) result = {};
      if (Array.isArray(result)) throw new Error(`map key inside a list at "${t}"`);
      const key = scalar(m[1]);
      i++;
      if (m[3] !== undefined && m[3] !== '') result[key] = scalar(m[3]);
      else {
        const next = lines[i];
        const nind = next ? next.match(/^ */)[0].length : -1;
        result[key] = next && nind > indent ? block(nind) : null;
      }
    }
    return result;
  }
  return block(0) || {};
}

function isObj(x) { return x && typeof x === 'object' && !Array.isArray(x); }
function merge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === null || v === undefined) continue;
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function readYamlFile(p) {
  if (!fs.existsSync(p)) return null;
  try { return parseYaml(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`${p}: ${e.message}`); }
}

function loadConfig({ skillDir, repoRoot, userConfigPath }) {
  const sources = [];
  const defaults = readYamlFile(path.join(skillDir, 'config', 'defaults.yaml')) || {};
  sources.push('defaults');
  const userPath = userConfigPath || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'bug-hunt', 'config.yaml');
  const user = readYamlFile(userPath);
  if (user) sources.push(userPath);
  const repoPath = ['.bug-hunt.yaml', '.bug-hunt.yml', '.claude/bug-hunt.yaml'].map((f) => path.join(repoRoot, f)).find((f) => fs.existsSync(f));
  const repo = repoPath ? readYamlFile(repoPath) : null;
  if (repo) sources.push(path.relative(repoRoot, repoPath));
  return { config: merge(merge(defaults, user || {}), repo || {}), sources, repoConfigPath: repoPath ? path.relative(repoRoot, repoPath) : null };
}

// Minimal .env reader (KEY=VALUE, optional quotes, # comments).
function readEnv(p) {
  const out = {};
  if (!fs.existsSync(p)) return out;
  for (const l of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

module.exports = { parseYaml, merge, loadConfig, readEnv };
