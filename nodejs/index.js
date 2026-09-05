#!/usr/bin/env node

const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');

// Edit this single flat object to configure the whole server. No environment variables are required.
// The values below are the actual startup configuration.
const CONFIG = {
  // Set to "sunnyquic" to use a TLS certificate and private key.
  inboundType: 'shadowquic',
  bindAddr: '0.0.0.0:20028',
  users: [{ username: 'admin', password: 'admin' }],
  serverName: 'www.apple.com',
  certPath: '', // Required for sunnyquic; relative paths are resolved from nodejs/.
  keyPath: '', // Required for sunnyquic; relative paths are resolved from nodejs/.
  maxPathNum: 12, // SunnyQuic only; set to 0 to disable multipath.
  jlsUpstreamAddr: 'www.apple.com:443', // ShadowQUIC only.
  jlsRateLimit: null, // bps; null means unlimited
  alpn: ['h3'],
  congestionControl: 'bbr',
  initialMtu: 1300,
  minMtu: 1290,
  zeroRtt: true,
  gso: true,
  mtuDiscovery: true,
  dnsStrategy: 'prefer-ipv4',
  logLevel: 'info',

  binaryPath: '', // Empty means runtime/bin/shadowquic, or .exe on Windows.
  configPath: '', // Empty means runtime/server.yaml.
  keepConfig: true,
  releaseVersion: 'v0.3.3',
  binaryUrl: '', // Optional direct URL for a custom binary.
  downloadBaseUrl: 'https://github.com/spongebob888/shadowquic/releases/download',
  downloadIfMissing: true,
  forceDownload: false,
};

const EFFECTIVE_CONFIG = CONFIG;

const state = {
  startedAt: new Date().toISOString(),
  status: 'starting',
  binary: '',
  configFile: '',
  child: null,
  shuttingDown: false,
};

function log(message, type = 'INFO') {
  console.log(`[${new Date().toISOString()}] [${type}] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function validateConfig() {
  const server = EFFECTIVE_CONFIG;
  if (!['shadowquic', 'sunnyquic'].includes(server.inboundType)) {
    fail('inboundType must be shadowquic or sunnyquic');
  }
  if (!server.bindAddr || !server.bindAddr.includes(':')) {
    fail('server.bindAddr must include a port, for example 0.0.0.0:1443');
  }
  if (!Array.isArray(server.users) || server.users.length === 0) {
    fail('server.users must contain at least one user');
  }
  for (const [index, user] of server.users.entries()) {
    if (!user.username || !user.password) {
      fail(`server.users[${index}] needs a username and password`);
    }
  }
  if (
    server.inboundType === 'shadowquic' &&
    (!server.jlsUpstreamAddr || !server.jlsUpstreamAddr.includes(':'))
  ) {
    fail('jlsUpstreamAddr must include a port, for example cloudflare.com:443');
  }
  if (server.inboundType === 'sunnyquic') {
    if (!server.certPath) {
      fail('certPath is required when inboundType is sunnyquic');
    }
    if (!server.keyPath) {
      fail('keyPath is required when inboundType is sunnyquic');
    }
    if (!server.serverName) {
      fail('serverName is required when inboundType is sunnyquic');
    }
    if (!Number.isInteger(server.maxPathNum) || server.maxPathNum < 0) {
      fail('maxPathNum must be a non-negative integer');
    }
    const certPath = path.resolve(__dirname, server.certPath);
    const keyPath = path.resolve(__dirname, server.keyPath);
    const certificateFilesExist = [certPath, keyPath].every((filePath) => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    });
    if (!certificateFilesExist) {
      fail(`SunnyQuic certificate or private key not found: ${certPath}, ${keyPath}`);
    }
  }
  if (server.initialMtu < 1200 || server.minMtu < 1200 || server.initialMtu <= server.minMtu) {
    fail('server.initialMtu must be greater than server.minMtu, and both must be at least 1200');
  }
  if (!['bbr', 'cubic', 'new-reno'].includes(server.congestionControl)) {
    fail('server.congestionControl must be bbr, cubic, or new-reno');
  }
  if (!['prefer-ipv4', 'prefer-ipv6', 'ipv4-only', 'ipv6-only'].includes(server.dnsStrategy)) {
    fail('outbound.dnsStrategy is not a supported ShadowQUIC DNS strategy');
  }
  if (!['trace', 'debug', 'info', 'warn', 'error'].includes(server.logLevel)) {
    fail('logLevel must be trace, debug, info, warn, or error');
  }
}

function getReleaseAsset() {
  const arch = os.arch();
  const platform = os.platform();
  const assets = {
    linux: {
      x64: 'x86_64-linux',
      arm64: 'aarch64-linux',
      arm: 'armv7-linux',
      ia32: 'i686-linux',
      riscv64: 'riscv64gc-linux',
    },
    darwin: {
      x64: 'x86_64-darwin',
      arm64: 'aarch64-darwin',
    },
    win32: {
      x64: 'x86_64-windows.exe',
      arm64: 'aarch64-windows.exe',
      ia32: 'i686-windows.exe',
    },
  };
  const asset = assets[platform] && assets[platform][arch];
  if (!asset) {
    fail(`Unsupported platform/architecture: ${platform}/${arch}`);
  }
  log(`Platform: ${platform}, architecture: ${arch}, release asset: ${asset}`);
  return asset;
}

function defaultBinaryPath(asset) {
  const filename = asset.endsWith('.exe') ? 'shadowquic.exe' : 'shadowquic';
  return path.join(__dirname, 'runtime', 'bin', filename);
}

function resolvePaths(asset) {
  const binaryPath = path.resolve(EFFECTIVE_CONFIG.binaryPath || defaultBinaryPath(asset));
  const configPath = path.resolve(
    EFFECTIVE_CONFIG.configPath || path.join(__dirname, 'runtime', 'server.yaml'),
  );
  return { binaryPath, configPath };
}

function yamlScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(String(value));
}

// This covers the object/array shapes used by ShadowQUIC without adding an npm dependency.
function toYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (value === null || typeof value !== 'object') return [`${pad}${yamlScalar(value)}`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    if (value.every((item) => item === null || typeof item !== 'object')) {
      return [`${pad}[${value.map(yamlScalar).join(', ')}]`];
    }
    return value.flatMap((item) => {
      if (item === null || typeof item !== 'object') return [`${pad}- ${yamlScalar(item)}`];
      const entries = Object.entries(item);
      if (entries.length === 0) return [`${pad}- {}`];
      const lines = [];
      entries.forEach(([key, child], index) => {
        const childPad = ' '.repeat(indent + 2);
        if (child !== null && typeof child === 'object') {
          const rendered = toYaml(child, indent + 4);
          lines.push(`${index === 0 ? pad + '- ' : childPad}${key}:`);
          lines.push(...rendered);
        } else {
          lines.push(`${index === 0 ? pad + '- ' : childPad}${key}: ${yamlScalar(child)}`);
        }
      });
      return lines;
    });
  }
  return Object.entries(value).flatMap(([key, child]) => {
    if (child !== null && typeof child === 'object') {
      return [`${pad}${key}:`, ...toYaml(child, indent + 4)];
    }
    return [`${pad}${key}: ${yamlScalar(child)}`];
  });
}

function buildShadowQuicConfig() {
  const server = EFFECTIVE_CONFIG;
  const inbound = {
    type: server.inboundType,
    'bind-addr': server.bindAddr,
    users: server.users.map((user) => ({
      username: user.username,
      password: user.password,
    })),
    'server-name': server.serverName || null,
    alpn: server.alpn,
    'congestion-control': server.congestionControl,
    'initial-mtu': server.initialMtu,
    'min-mtu': server.minMtu,
    'zero-rtt': server.zeroRtt,
    gso: server.gso,
    'mtu-discovery': server.mtuDiscovery,
  };

  if (server.inboundType === 'sunnyquic') {
    inbound['cert-path'] = path.resolve(__dirname, server.certPath);
    inbound['key-path'] = path.resolve(__dirname, server.keyPath);
    inbound['max-path-num'] = server.maxPathNum;
  } else {
    const jlsUpstream = { addr: server.jlsUpstreamAddr };
    if (server.jlsRateLimit !== null && server.jlsRateLimit !== undefined) {
      jlsUpstream['rate-limit'] = server.jlsRateLimit;
    }
    inbound['jls-upstream'] = jlsUpstream;
  }

  return {
    inbound,
    outbound: {
      type: 'direct',
      'dns-strategy': server.dnsStrategy,
    },
    'log-level': server.logLevel,
  };
}

async function writeConfig(configPath) {
  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  const content = `# Generated by shadowquic_run/index.js\n${toYaml(buildShadowQuicConfig()).join('\n')}\n`;
  await fsp.writeFile(configPath, content, 'utf8');
  log(`Generated ShadowQUIC config: ${configPath}`);
}

function makeDownloadUrl(asset) {
  if (EFFECTIVE_CONFIG.binaryUrl) return EFFECTIVE_CONFIG.binaryUrl;
  return `${EFFECTIVE_CONFIG.downloadBaseUrl}/${EFFECTIVE_CONFIG.releaseVersion}/shadowquic-${asset}`;
}

async function download(url, destination, redirects = 0) {
  if (redirects > 5) fail('Too many redirects while downloading ShadowQUIC');
  const transport = url.startsWith('https:') ? https : http;
  await new Promise((resolve, reject) => {
    const request = transport.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(new URL(response.headers.location, url).toString(), destination, redirects + 1)
          .then(resolve)
          .catch(reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Download failed with HTTP ${response.statusCode}: ${url}`));
        return;
      }
      pipeline(response, fs.createWriteStream(destination)).then(resolve).catch(reject);
    });
    request.setTimeout(30_000, () => request.destroy(new Error(`Download timed out: ${url}`)));
    request.on('error', reject);
  });
}

async function ensureBinary(asset, binaryPath) {
  const exists = fs.existsSync(binaryPath);
  if (exists && !EFFECTIVE_CONFIG.forceDownload) {
    log(`Using existing ShadowQUIC binary: ${binaryPath}`);
    return;
  }
  if (!EFFECTIVE_CONFIG.downloadIfMissing && !EFFECTIVE_CONFIG.forceDownload) {
    fail(`ShadowQUIC binary not found: ${binaryPath}`);
  }
  await fsp.mkdir(path.dirname(binaryPath), { recursive: true });
  const temporaryPath = `${binaryPath}.download-${process.pid}`;
  const url = makeDownloadUrl(asset);
  try {
    log(`Downloading ShadowQUIC from ${url}`);
    await download(url, temporaryPath);
    await fsp.chmod(temporaryPath, 0o755);
    await fsp.rename(temporaryPath, binaryPath);
    log(`ShadowQUIC binary ready: ${binaryPath}`);
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true });
    throw error;
  }
}

async function shutdown(signal, exitCode = 0) {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  state.status = 'stopping';
  log(`${signal}: shutting down`);
  if (state.child && state.child.exitCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      state.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      if (!state.child.kill('SIGTERM')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  if (EFFECTIVE_CONFIG && !EFFECTIVE_CONFIG.keepConfig && state.configFile) {
    await fsp.rm(state.configFile, { force: true });
  }
  process.exitCode = exitCode;
}

async function main() {
  validateConfig();
  const asset = getReleaseAsset();
  const paths = resolvePaths(asset);
  state.binary = paths.binaryPath;
  state.configFile = paths.configPath;
  await ensureBinary(asset, paths.binaryPath);
  if (state.shuttingDown) return;
  await writeConfig(paths.configPath);
  if (state.shuttingDown) return;

  log(`Starting ShadowQUIC server on ${EFFECTIVE_CONFIG.bindAddr}`);
  const child = spawn(paths.binaryPath, ['-c', paths.configPath], {
    cwd: __dirname,
    stdio: 'inherit',
    windowsHide: false,
  });
  state.child = child;
  state.status = 'running';

  child.once('error', async (error) => {
    log(`ShadowQUIC process error: ${error.message}`, 'ERROR');
    state.status = 'error';
    await shutdown('process error', 1);
  });
  child.once('exit', async (code, signal) => {
    if (state.shuttingDown) return;
    state.status = 'stopped';
    log(`ShadowQUIC exited with code=${code}, signal=${signal || 'none'}`, code === 0 ? 'INFO' : 'ERROR');
    await shutdown('ShadowQUIC exit', code || 1);
  });
}

if (require.main === module) {
  process.once('SIGINT', () => { shutdown('SIGINT'); });
  process.once('SIGTERM', () => { shutdown('SIGTERM'); });

  main().catch(async (error) => {
    log(error.stack || error.message, 'ERROR');
    state.status = 'error';
    await shutdown('startup failure', 1);
  });
}

module.exports = { CONFIG, buildShadowQuicConfig, toYaml, validateConfig };
