'use strict';

const { execFile } = require('node:child_process');
const { readFile, statfs } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const read = path => readFile(path, 'utf8');
const percent = (used, total) => total > 0 && Number.isFinite(used)
  ? Math.round(Math.max(0, Math.min(100, 100 * used / total))) : null;

async function cpuCounters() {
  // Guest times are already included in user and nice.
  const ticks = (await read('/proc/stat')).split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: ticks[3] + ticks[4], total: ticks.reduce((sum, n) => sum + n, 0) };
}

async function memory() {
  const data = await read('/proc/meminfo');
  const total = Number(data.match(/^MemTotal:\s+(\d+)/m)?.[1]);
  const available = Number(data.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
  return percent(total - available, total);
}

async function disk() {
  const { blocks, bfree, bavail } = await statfs('/');
  return percent(blocks - bfree, blocks - bfree + bavail);
}

async function networkCounters() {
  const data = await read('/proc/net/dev');
  return new Map(data.trimEnd().split('\n').slice(2).map(line => {
    const [name, counters] = line.trim().split(':');
    const fields = counters.trim().split(/\s+/);
    return [name, [Number(fields[0]), Number(fields[8])]];
  }).filter(([name]) => name !== 'lo'));
}

async function gpu() {
  const { stdout } = await exec('/usr/bin/nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 700, maxBuffer: 4096 });
  const rows = stdout.trim().split('\n').map(line => line.split(',').map(field => /^\d+$/.test(field.trim()) ? Number(field) : null));
  const usage = rows.map(([util]) => util).filter(util => util !== null && util <= 100);
  const memoryRows = rows.filter(([, used, total]) => Number.isFinite(used) && total > 0 && used <= total);
  return {
    gpu: usage.length ? Math.max(...usage) : null,
    vramUsedMiB: memoryRows.length ? memoryRows.reduce((sum, row) => sum + row[1], 0) : null,
    vramTotalMiB: memoryRows.length ? memoryRows.reduce((sum, row) => sum + row[2], 0) : null,
  };
}

function createGpuSampler(readGpu, now) {
  let samples = [], latest, activeUntil = 0, timer, pending;
  function sample() {
    pending = readGpu().catch(() => null).then(value => {
      latest = value;
      const time = now();
      samples = samples.filter(entry => time - entry.time <= 2000);
      if (value?.gpu != null) samples.push({ time, gpu: value.gpu });
    }).finally(() => {
      pending = undefined;
      if (now() < activeUntil) {
        timer = setTimeout(() => { timer = undefined; sample(); }, 300);
        timer.unref();
      }
    });
  }
  return async () => {
    activeUntil = now() + 3500;
    if (!timer && !pending) sample();
    if (latest === undefined) await pending;
    const recent = samples.filter(entry => now() - entry.time <= 2000);
    const vramUsedMiB = latest?.vramUsedMiB ?? null;
    const vramTotalMiB = latest?.vramTotalMiB ?? null;
    return {
      gpu: latest?.gpu != null && recent.length ? Math.max(...recent.map(entry => entry.gpu)) : null,
      vram: percent(vramUsedMiB, vramTotalMiB),
      vramUsedMiB, vramTotalMiB,
    };
  };
}

function createHostMetrics() {
  const safe = promise => promise.catch(() => null);
  const gpuMetrics = createGpuSampler(gpu, () => performance.now());
  let previous, cached, sampledAt = -Infinity;
  async function sample(now) {
    const [cpu, net, mem, storage] = await Promise.all([
      safe(cpuCounters()), safe(networkCounters()), safe(memory()), safe(disk())
    ]);
    const result = { cpu: null, memory: mem, disk: storage, rx: null, tx: null };
    if (cpu && previous?.cpu) {
      const total = cpu.total - previous.cpu.total;
      result.cpu = percent(total - (cpu.idle - previous.cpu.idle), total);
    }
    if (net && previous?.net) {
      let rx = 0, tx = 0;
      for (const [name, [received, sent]] of net) {
        const earlier = previous.net.get(name);
        if (earlier) {
          rx += Math.max(0, received - earlier[0]);
          tx += Math.max(0, sent - earlier[1]);
        }
      }
      const seconds = (now - previous.now) / 1000;
      result.rx = Math.round(rx / seconds);
      result.tx = Math.round(tx / seconds);
    }
    previous = { now, cpu, net };
    return result;
  }
  return async () => {
    const now = performance.now();
    if (now - sampledAt >= 950) {
      if (now - sampledAt > 5000) previous = undefined;
      sampledAt = now;
      cached = sample(now);
    }
    const [host, graphics] = await Promise.all([cached, gpuMetrics()]);
    let plan = null;
    try {
      const raw = await readFile(path.join(os.homedir(), '.local/state/thecast-ai/router-state.json'), 'utf8');
      const st = JSON.parse(raw);
      if (st.plan && st.plan.total >= 1) { const cur = (st.plan.units || []).find(u => u.status === 'running'); plan = { total: st.plan.total, done: st.plan.done || 0, current: st.plan.current ?? null, lane: cur?.lane || st.lane || '' }; }
    } catch { /* plan display is optional */ }
    return { ...host, ...graphics, plan };
  };
}

module.exports = { createHostMetrics };
