#!/usr/bin/env node
import fs from 'node:fs';
import { defaultDbxDataDir, paths, readJson } from '../lib/paths.mjs';
import { inspectDbxDb } from '../lib/dbx-store.mjs';

const jsonMode = process.argv.includes('--json');

async function main() {
  const problems = [];
  const p = paths();
  const defaultDir = defaultDbxDataDir();
  const linkInfo = { path: p.homeLink, target: null, isLink: false };
  try {
    const st = fs.lstatSync(p.homeLink);
    linkInfo.isLink = st.isSymbolicLink();
    if (!linkInfo.isLink) {
      problems.push(`${p.homeLink} exists but is not a symlink`);
    } else {
      try {
        linkInfo.target = fs.realpathSync(p.homeLink);
        const dataReal = p.dataDir ? fs.realpathSync(p.dataDir) : null;
        if (dataReal && linkInfo.target !== dataReal) {
          problems.push(`home link targets ${linkInfo.target}, expected ${dataReal}`);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') problems.push(`cannot resolve home link ${p.homeLink}: ${error.message}`);
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') problems.push(`cannot inspect ${p.homeLink}: ${error.message}`);
  }

  const sel = readJson(p.selection);
  if (!sel.ok && !sel.missing) problems.push(`selection file ${p.selection} is invalid/unreadable: ${sel.error}`);
  const state = readJson(p.state);
  if (!state.ok && !state.missing) problems.push(`state file ${p.state} is invalid/unreadable: ${state.error}`);

  const dbInfo = p.db ? await inspectDbxDb(p.db) : { ok: false, reason: 'dbx.db not found' };
  if (!dbInfo.ok) problems.unshift(`database: ${dbInfo.reason}`);

  const report = {
    ok: problems.length === 0,
    platform: process.platform,
    dataDir: p.dataDir || null,
    defaultDataDir: defaultDir,
    db: p.db || null,
    homeLink: linkInfo,
    selectionFile: { path: p.selection, exists: sel.ok, model: sel.ok ? sel.value?.model ?? null : null },
    stateFile: { path: p.state, active: Boolean(state.ok && state.value?.active) },
    dbSummary: dbInfo,
    problems,
  };

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  console.log('DBX Magpie plugin preflight');
  console.log('  data dir      :', report.dataDir ?? `(not found; expected ${defaultDir})`);
  console.log('  database      :', report.db ?? '(not found)');
  console.log('  home link     :', `${linkInfo.path} -> ${linkInfo.target ?? '(created when Magpie loads the plugin)'}`);
  console.log('  selection file:', `${p.selection} (${sel.ok ? `model=${sel.value?.model || '(none)'}` : 'not connected'})`);
  if (dbInfo.ok) {
    console.log(`  AI configs    : ${dbInfo.configCount} total, default=${dbInfo.defaultConfig ?? '(none)'}`);
    console.log(
      `  Magpie row    : ${
        dbInfo.magpieInstalledInDb
          ? `present (active=${dbInfo.magpieModel}, ${dbInfo.magpieModels} model(s))`
          : 'not written yet'
      }`
    );
    if (dbInfo.activeChat) {
      console.log(`  chat active   : configId=${dbInfo.activeChat.configId}, modelId=${dbInfo.activeChat.modelId}`);
    }
  }
  if (problems.length) {
    for (const problem of problems) console.log(`Problem: ${problem}`);
    if (!dbInfo.ok) {
      console.log('Open DBX once so dbx.db is initialized, or set DBX_DATA_DIR to its data directory.');
    }
    process.exit(1);
  }
  console.log('\nREADY — DBX database is readable and has the expected AI tables.');
  process.exit(0);
}

main().catch((err) => {
  console.error('doctor failed:', err?.message ?? err);
  process.exit(1);
});
