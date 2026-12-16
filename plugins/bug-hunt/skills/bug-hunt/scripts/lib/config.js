'use strict';
// Config loading for bug-hunt: a dependency-free YAML reader (the subset config files need), layered merge
// (skill defaults < user config < repo config), type validation, and a .env reader.
// Errors are thrown as ConfigError("<file>:<line>: <reason>") so the caller can exit cleanly.
const fs = require('fs');
const path = require('path');
const os = require('os');

class ConfigError extends Error {}

// ---------------------------------------------------------------- YAML reader
// Supports: nested maps; block lists (at the key's indent or deeper); lists of maps; flow lists [a, b] and flow
// maps {a: 1}; block scalars | and > (with -/+ chomping); single/double-quoted strings (with \n \t \" \\ escapes
// in double quotes); comments; a leading "---" document marker. Rejects: tabs in indentation, anchors/aliases,
// multiple documents. Scalars: true/false, null/~, numbers, strings.
function parseYaml(text, file = '<yaml>') {
  const fail = (line, msg) => { throw new ConfigError(`${file}:${line}: ${msg}`); };
  const raw = text.replace(/^﻿/, '').split(/\r?\n/);
  const lines = [];
  raw.forEach((l, i) => {
    const n = i + 1;
    if (/^\t| \t|\t /.test(l.match(/^[ \t]*/)[0]) || /^\t/.test(l)) fail(n, 'tab in indentation (use spaces)');
    const body = stripComment(l).replace(/\s+$/, '');
    if (i === 0 && body.trim() === '---') return;
    if (body.trim() === '---' || body.trim() === '...') fail(n, 'multiple YAML documents are not supported');
    lines.push({ n, rawText: l, text: body, indent: l.match(/^ */)[0].length });
  });
  let i = 0;
  const skipBlank = () => { while (i < lines.length && lines[i].text.trim() === '') i++; };

  function parseScalar(v, n) {
    const t = v.trim();
    if (t === '') return null;
    if (/^[&*]/.test(t)) fail(n, 'anchors/aliases are not supported');
    if (t.startsWith('"')) {
      if (!/"$/.test(t) || t.length < 2) fail(n, 'unterminated double-quoted string');
      return t.slice(1, -1).replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/', r: '\r', 0: '\0' }[c] ?? `\\${c}`));
    }
    if (t.startsWith("'")) {
      if (!/'$/.test(t) || t.length < 2) fail(n, 'unterminated single-quoted string');
      return t.slice(1, -1).replace(/''/g, "'");
    }
    if (t.startsWith('[')) return parseFlow(t, n);
    if (t.startsWith('{')) return parseFlow(t, n);
    if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
    if (/^(null|~)$/i.test(t)) return null;
    if (/^-?\d+$/.test(t)) return Number(t);
    if (/^-?\d+\.\d+$/.test(t)) return Number(t);
    return t;
  }
  function parseFlow(t, n) {
    let pos = 0;
    const ws = () => { while (pos < t.length && /\s/.test(t[pos])) pos++; };
    const value = () => {
      ws();
      if (t[pos] === '[') { pos++; const arr = []; ws(); if (t[pos] === ']') { pos++; return arr; }
        for (;;) { arr.push(value()); ws(); if (t[pos] === ',') { pos++; continue; } if (t[pos] === ']') { pos++; return arr; } fail(n, 'bad flow list'); } }
      if (t[pos] === '{') { pos++; const obj = {}; ws(); if (t[pos] === '}') { pos++; return obj; }
        for (;;) { ws(); const k = token(':'); if (t[pos] !== ':') fail(n, 'bad flow map (missing ":")'); if (['__proto__', 'constructor', 'prototype'].includes(String(k))) fail(n, `key "${k}" is not allowed`); pos++; obj[k] = value(); ws();
          if (t[pos] === ',') { pos++; continue; } if (t[pos] === '}') { pos++; return obj; } fail(n, 'bad flow map'); } }
      return parseScalar(token(), n);
    };
    const token = (stopColon) => {
      ws();
      if (t[pos] === '"' || t[pos] === "'") { const q = t[pos]; let j = pos + 1; while (j < t.length && !(t[j] === q && t[j - 1] !== '\\')) j++; const s = t.slice(pos, j + 1); pos = j + 1; return stopColon ? parseScalar(s, n) : s; }
      let j = pos; while (j < t.length && !',]}'.includes(t[j]) && !(stopColon && t[j] === ':')) j++;
      const s = t.slice(pos, j).trim(); pos = j; return s;
    };
    const v = value(); ws();
    if (pos !== t.length) fail(n, 'unexpected text after a flow collection');
    return v;
  }
  function blockScalar(indicator, parentIndent) {
    const fold = indicator[0] === '>'; const chomp = indicator.includes('-') ? 'strip' : indicator.includes('+') ? 'keep' : 'clip';
    const out = []; let ind = null;
    while (i < lines.length) {
      const L = lines[i]; const rawl = L.rawText;
      if (rawl.trim() === '') { out.push(''); i++; continue; }
      const li = rawl.match(/^ */)[0].length;
      if (li <= parentIndent) break;
      if (ind === null) ind = li;
      if (li < ind) break;
      out.push(rawl.slice(ind)); i++;
    }
    while (chomp !== 'keep' && out.length && out[out.length - 1] === '') out.pop();
    let s = fold ? out.reduce((acc, l) => (acc === '' ? l : (l === '' ? `${acc}\n` : (acc.endsWith('\n') ? acc + l : `${acc} ${l}`))), '') : out.join('\n');
    if ((chomp === 'clip' || chomp === 'keep') && s) s += '\n';
    return s;
  }
  function node(indent) {
    skipBlank();
    if (i >= lines.length) return null;
    const L = lines[i];
    if (L.indent < indent) return null;
    return L.text.trim().startsWith('- ') || L.text.trim() === '-' ? list(L.indent) : map(L.indent);
  }
  function list(indent) {
    const arr = [];
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const L = lines[i]; const t = L.text.trim();
      if (L.indent !== indent || !(t.startsWith('- ') || t === '-')) { if (L.indent > indent) fail(L.n, 'bad indentation in list'); break; }
      const rest = t === '-' ? '' : t.slice(2);
      const itemIndent = L.indent + 2;
      if (rest === '') { i++; arr.push(node(itemIndent)); continue; }
      if (/^[^"'{\[][^:]*:(\s|$)/.test(rest) || /^("[^"]*"|'[^']*'):(\s|$)/.test(rest)) {
        // list item that is a map: rewrite the current line as the first key at itemIndent
        lines[i] = { ...L, text: ' '.repeat(itemIndent) + rest, indent: itemIndent };
        arr.push(map(itemIndent));
        continue;
      }
      i++;
      if (/^[|>][-+]?$/.test(rest)) arr.push(blockScalar(rest, L.indent)); else arr.push(parseScalar(rest, L.n));
    }
    return arr;
  }
  function map(indent) {
    const obj = {};
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const L = lines[i]; const t = L.text.trim();
      if (L.indent < indent) break;
      if (L.indent > indent) fail(L.n, 'bad indentation');
      if (t.startsWith('- ')) break; // a list at the same indent belongs to the parent key
      const m = t.match(/^("[^"]+"|'[^']+'|[^:]+?):(\s+(.*))?$/);
      if (!m) fail(L.n, /^[^:\s]+:\S/.test(t) ? 'missing space after ":"' : `cannot parse "${t.slice(0, 60)}"`);
      const key = String(parseScalar(m[1], L.n));
      if (['__proto__', 'constructor', 'prototype'].includes(key)) fail(L.n, `key "${key}" is not allowed`);
      if (Object.prototype.hasOwnProperty.call(obj, key)) fail(L.n, `duplicate key "${key}"`);
      i++;
      const v = m[3];
      if (v !== undefined && v !== '') {
        obj[key] = /^[|>][-+]?$/.test(v.trim()) ? blockScalar(v.trim(), L.indent) : parseScalar(v, L.n);
      } else {
        skipBlank();
        const next = lines[i];
        if (next && next.indent > indent) obj[key] = node(next.indent);
        else if (next && next.indent === indent && next.text.trim().startsWith('- ')) obj[key] = list(indent);
        else obj[key] = null;
      }
    }
    return obj;
  }
  skipBlank();
  const result = node(0);
  skipBlank();
  if (i < lines.length) fail(lines[i].n, 'unexpected content (check indentation)');
  return result === null ? {} : result;
}
function stripComment(line) {
  let q = null;
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (q) { if (c === q && line[k - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") { if (k === 0 || /[\s:[{,-]/.test(line[k - 1])) q = c; }
    else if (c === '#' && (k === 0 || /\s/.test(line[k - 1]))) return line.slice(0, k);
  }
  return line;
}

// ---------------------------------------------------------------- merge + validation
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
function merge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    if (v === null) { if (!(k in out)) out[k] = null; continue; } // empty leaf keeps the inherited value
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

// Schema: [path, type, extra]. Types: str, num (≥ min), bool, strlist, numlist, enum, list (any), obj.
const SCHEMA = [
  ['budgets', 'obj'], ['models', 'obj'], ['responsive', 'obj'], ['mobile', 'obj'], ['design', 'obj'], ['db', 'obj'],
  ['app', 'obj'], ['app.auth', 'obj'], ['categories', 'obj'],
  ['language', 'str'], ['budgets.hunter_minutes', 'num', 1], ['budgets.hunter_tool_calls', 'num', 1],
  ['budgets.verifier_minutes', 'num', 1], ['budgets.verifier_tool_calls', 'num', 1], ['budgets.run_max_minutes', 'num', 1],
  ['budgets.deep_multiplier', 'num', 1], ['budgets.max_batches', 'num', 1], ['budgets.watchdog_grace_minutes', 'num', 0],
  ['models.hunter', 'str'], ['models.verifier', 'str'], ['rules_sources', 'strlist'],
  ['responsive.viewports', 'numlist'], ['responsive.min_touch_target_px', 'num', 1], ['responsive.rule_viewport_min_mentions', 'num', 1],
  ['mobile.small_ios_pt', 'str'], ['mobile.small_android_dp', 'str'],
  ['db.disposable_prefix', 'str'], ['db.name_pattern', 'regex'], ['db.bootstrap', 'str'], ['db.drop', 'str'], ['db.seed', 'str'], ['db.env_from', 'relpath'],
  ['app.healthcheck', 'str'], ['app.base_url', 'str'], ['app.isolated', 'bool'], ['app.services', 'list'],
  ['app.auth.storage_state', 'relpath'], ['app.auth.setup_command', 'str'], ['app.auth.credential_env', 'strlist'], ['app.auth.api_token_env', 'str'],
  ['design.sources', 'strlist'], ['design.tokens', 'strlist'], ['design.contrast_min', 'num', 1], ['design.contrast_large_min', 'num', 1],
  ['design.component_library', 'str'], ['design.spacing_scale', 'numlist'], ['design.typography_scale', 'numlist'], ['design.rules', 'strlist'],
  ['categories.disable', 'strlist'], ['categories.only', 'strlist'], ['handoff', 'enum', ['auto', 'nybo-fix', 'plain']],
  ['evidence_dir', 'relpath'], ['probe_dir_name', 'probedir'],
];
const get = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
function validate(cfg, sourceOf) {
  const errors = [];
  for (const [p, type, extra] of SCHEMA) {
    const v = get(cfg, p);
    if (v === undefined || v === null || v === '') continue;
    const bad = (why) => errors.push(`${sourceOf(p)}: "${p}" ${why}`);
    if (type === 'obj' && !isObj(v)) { bad('must be a map (key: value lines indented under it)'); continue; }
    if (type === 'str' && typeof v !== 'string') bad('must be a string');
    // Paths are confined to the repo: relative, no "..", no absolute paths, no ~.
    if (type === 'relpath' && (typeof v !== 'string' || /^[\/~]|^[A-Za-z]:|(^|[\/])\.\.([\/]|$)/.test(v) || /[\0\n]/.test(v))) bad('must be a path inside the repo (relative, without "..")');
    if (p === 'evidence_dir' && typeof v === 'string' && (/^\.?\/?$|^\.git([\/]|$)/.test(v) || /^(src|app|lib|libs|apps|packages|components|pages|public|test|tests|node_modules|dist|build)\/?$/.test(v))) bad('must be a dedicated folder (not ".", .git or a source folder), e.g. .bug-hunt');
    // The probe folder is git-excluded and deleted at cleanup: it must be a dedicated, clearly-named folder.
    if (type === 'probedir' && (typeof v !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(v) || !/bug[_-]?hunt/i.test(v))) bad('must be a single folder name containing "bughunt" (e.g. __bughunt__)');
    if (type === 'num' && (typeof v !== 'number' || !Number.isFinite(v) || v < (extra ?? -Infinity))) bad(`must be a number${extra !== undefined ? ` ≥ ${extra}` : ''}`);
    if (type === 'bool' && typeof v !== 'boolean') bad('must be true or false');
    if (type === 'strlist' && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) bad('must be a list of strings, e.g. [a, b]');
    if (type === 'numlist' && (!Array.isArray(v) || v.some((x) => typeof x !== 'number'))) bad('must be a list of numbers, e.g. [320, 375]');
    if (type === 'list' && !Array.isArray(v)) bad('must be a list');
    if (type === 'enum' && !extra.includes(v)) bad(`must be one of: ${extra.join(', ')}`);
    if (type === 'regex') { if (typeof v !== 'string') bad('must be a string'); else { try { new RegExp(v); } catch { bad('is not a valid regular expression'); } } }
  }
  const svc = get(cfg, 'app.services');
  for (const [k, s] of (Array.isArray(svc) ? svc : []).entries()) {
    if (!isObj(s) || typeof s.name !== 'string' || typeof s.healthcheck !== 'string') errors.push(`${sourceOf('app.services')}: "app.services[${k}]" needs name and healthcheck strings`);
  }
  return errors;
}

function readYamlFile(p, label) {
  if (!fs.existsSync(p)) return null;
  return parseYaml(fs.readFileSync(p, 'utf8'), label || p);
}

function loadConfig({ skillDir, repoRoot, userConfigPath }) {
  const sources = [];
  const defaults = readYamlFile(path.join(skillDir, 'config', 'defaults.yaml'), 'defaults.yaml') || {};
  sources.push('defaults');
  const userPath = userConfigPath || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'bug-hunt', 'config.yaml');
  const user = readYamlFile(userPath);
  if (user) sources.push(userPath);
  const repoPath = ['.bug-hunt.yaml', '.bug-hunt.yml', '.claude/bug-hunt.yaml'].map((f) => path.join(repoRoot, f)).find((f) => fs.existsSync(f));
  const repoRel = repoPath ? path.relative(repoRoot, repoPath) : null;
  const repo = repoPath ? readYamlFile(repoPath, repoRel) : null;
  if (repo) sources.push(repoRel);
  for (const [label, layer] of [['user config', user], ['repo config', repo]]) if (layer !== null && !isObj(layer)) throw new ConfigError(`${label}: the top level must be a map`);
  const config = merge(merge(defaults, user || {}), repo || {});
  const sourceOf = (p) => (repo && get(repo, p) !== undefined ? repoRel : user && get(user, p) !== undefined ? userPath : 'defaults.yaml');
  const errors = validate(config, sourceOf);
  if (errors.length) throw new ConfigError(errors.join('\n'));
  return { config, sources, repoConfigPath: repoRel, repoConfig: repo };
}

// ---------------------------------------------------------------- .env reader
function readEnv(p) {
  const out = {};
  if (!fs.existsSync(p)) return out;
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  for (let k = 0; k < lines.length; k++) {
    const m = lines[k].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if (q === '"' || q === "'") {
      const closeAt = (str) => { for (let j = 0; j < str.length; j++) { if (q === '"' && str[j] === '\\') { j++; continue; } if (str[j] === q) return j; } return -1; };
      let body = v.slice(1); let end = closeAt(body); const startLine = k;
      // Multi-line quoted value, but never past 50 lines: an unterminated quote must not swallow the file.
      while (end < 0 && k + 1 < lines.length && k - startLine < 50 && !/^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(lines[k + 1])) { body += `\n${lines[++k]}`; end = closeAt(body); }
      if (end < 0) { k = startLine; body = v.slice(1); end = body.length; }
      v = body.slice(0, end);
      if (q === '"') v = v.replace(/\\(["\\n])/g, (_, c) => (c === 'n' ? '\n' : c));
    } else v = v.replace(/\s+#.*$/, '').trim();
    out[m[1]] = v;
  }
  return out;
}

module.exports = { parseYaml, merge, validate, loadConfig, readEnv, ConfigError };
