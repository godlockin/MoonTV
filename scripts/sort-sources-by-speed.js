#!/usr/bin/env node
/* eslint-disable */
/**
 * 合并 config.json、config_bak.json 与内置补充源，并发测速后按响应速度排序重写 config.json（保留全量）。
 * Usage: node scripts/sort-sources-by-speed.js [--timeout=5000] [--concurrency=10] [--dry-run]
 */

const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const configPath = path.join(projectRoot, 'config.json');
const bakPath = path.join(projectRoot, 'config_bak.json');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const timeoutArg = args.find((a) => a.startsWith('--timeout='));
const concurrencyArg = args.find((a) => a.startsWith('--concurrency='));
const TIMEOUT_MS = timeoutArg ? Number(timeoutArg.split('=')[1]) : 5000;
const CONCURRENCY = concurrencyArg ? Number(concurrencyArg.split('=')[1]) : 10;

// 补充的新增公开采集源
const EXTRA_SOURCES = {
  heimuer: {
    api: 'https://json.heimuer.tv/api.php/provide/vod',
    name: '黑木耳资源',
  },
  kuaikan: {
    api: 'https://kuaikan-api.com/api.php/provide/vod',
    name: '快看资源',
  },
  tiankong: {
    api: 'https://m3u8.tiankongapi.com/api.php/provide/vod',
    name: '天空资源',
  },
};

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function normalizeUrl(url) {
  return String(url || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

function mergeSources(baseConfig, bakConfig, extraSources) {
  const merged = {};
  const seenUrls = new Set();

  const addEntry = (key, val) => {
    if (!val || !val.api) return;
    const norm = normalizeUrl(val.api);
    if (seenUrls.has(norm)) return;
    seenUrls.add(norm);

    let targetKey = key;
    if (merged[targetKey]) {
      let idx = 2;
      while (merged[`${key}_${idx}`]) idx++;
      targetKey = `${key}_${idx}`;
    }
    merged[targetKey] = val;
  };

  for (const [k, v] of Object.entries(baseConfig?.api_site || {})) {
    addEntry(k, v);
  }
  for (const [k, v] of Object.entries(extraSources)) {
    addEntry(k, v);
  }
  for (const [k, v] of Object.entries(bakConfig?.api_site || {})) {
    addEntry(k, v);
  }

  return merged;
}

async function testSource(key, entry) {
  const baseUrl = entry.api.replace(/\/+$/, '');
  const testUrl = `${baseUrl}?ac=list`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const start = performance.now();

  try {
    const res = await fetch(testUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MoonTV-SpeedTest/1.0)',
        Accept: 'application/json, text/plain, */*',
      },
    });
    const elapsed = Math.round(performance.now() - start);
    if (!res.ok) {
      return {
        key,
        entry,
        ok: false,
        ms: Infinity,
        status: `HTTP ${res.status}`,
      };
    }
    const text = await res.text();
    const json = JSON.parse(text);
    const valid =
      json &&
      (Array.isArray(json.list) ||
        json.code === 1 ||
        Array.isArray(json.class));
    if (!valid) {
      return { key, entry, ok: false, ms: Infinity, status: 'Invalid JSON' };
    }
    return { key, entry, ok: true, ms: elapsed, status: 'OK' };
  } catch (err) {
    const status =
      err.name === 'AbortError' ? `Timeout(${TIMEOUT_MS}ms)` : err.message;
    return { key, entry, ok: false, ms: Infinity, status };
  } finally {
    clearTimeout(timer);
  }
}

async function runPool(items, worker, limit) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function next() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    next()
  );
  await Promise.all(workers);
  return results;
}

async function main() {
  const baseConfig = readJsonSafe(configPath) || {
    api_site: {},
    cache_time: 7200,
  };
  const bakConfig = readJsonSafe(bakPath) || { api_site: {} };

  const merged = mergeSources(baseConfig, bakConfig, EXTRA_SOURCES);
  const entries = Object.entries(merged);

  console.log(
    `共合并去重 ${entries.length} 个源，开始并发测速 (timeout=${TIMEOUT_MS}ms, concurrency=${CONCURRENCY})...\n`
  );

  const results = await runPool(
    entries,
    ([key, entry]) => testSource(key, entry),
    CONCURRENCY
  );

  results.sort((a, b) => {
    if (a.ok && !b.ok) return -1;
    if (!a.ok && b.ok) return 1;
    if (a.ok && b.ok) return a.ms - b.ms;
    return a.key.localeCompare(b.key);
  });

  const okList = results.filter((r) => r.ok);
  const failList = results.filter((r) => !r.ok);

  console.log(`✅ 可用源 (${okList.length} 个，按速度升序):`);
  for (const r of okList) {
    console.log(
      `  ${String(r.ms).padStart(5)} ms | ${r.entry.name} (${r.key}) -> ${
        r.entry.api
      }`
    );
  }

  console.log(`\n❌ 不可用/超时源 (${failList.length} 个，保留在末尾):`);
  for (const r of failList) {
    console.log(`  [${r.status}] ${r.entry.name} (${r.key}) -> ${r.entry.api}`);
  }

  if (dryRun) {
    console.log('\n[--dry-run] 未写入 config.json');
    return;
  }

  const sortedApiSite = {};
  for (const r of results) {
    sortedApiSite[r.key] = r.entry;
  }

  const nextConfig = {
    ...baseConfig,
    api_site: sortedApiSite,
  };

  fs.writeFileSync(
    configPath,
    JSON.stringify(nextConfig, null, 2) + '\n',
    'utf8'
  );
  console.log(`\n已按速度排序重写 ${configPath}（共 ${results.length} 个源）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
