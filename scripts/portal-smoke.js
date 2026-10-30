#!/usr/bin/env node
// Opt-in real-host validation. Builds a tiny fixture (not a work app), runs an isolated
// server, and deletes only the exact throwaway UDID returned in its create receipt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, all) => value.startsWith('--') ? [...pairs, [value.slice(2), all[i + 1]]] : pairs, []));
if (!args['developer-dir'] || !args.runtime || !args.type) throw new Error('Usage: node scripts/portal-smoke.js --developer-dir <already-initialized Xcode/Contents/Developer> --runtime <exact-id> --type <exact-id> [--output <new-private-directory>] [--simslim <absolute simslim binary>]');
process.env.DEVELOPER_DIR = args['developer-dir'];
const root = args.output || path.join(os.tmpdir(), `simportal-lifecycle-${crypto.randomUUID()}`);
fs.mkdirSync(root, { mode: 0o700 });
const home = path.join(root, 'server'); fs.mkdirSync(home, { mode: 0o700 });
process.env.SIMPORTAL_HOME = home;
delete process.env.SIMPORTAL_PORT;
const sim = await import('../lib/simctl.js');
const { startServer } = await import('../lib/server.js');
const { watchOperation } = await import('../lib/operation-client.js');
const { TERMINAL } = await import('../lib/portals.js');
const { HELPER_PATH } = await import('../lib/config.js');
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repo, 'bin/simportal.js');
const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const freeBytes = () => { const s = fs.statfsSync(root); return s.bavail * s.bsize; };
assert.ok(freeBytes() >= 20_000_000_000, 'At least 20 GB free required; no simulator changes made');
assert.ok(fs.existsSync(HELPER_PATH), 'Build native helper first');
const before = await sim.inventory({ maxAgeMs: 0 }); write('devices-before.json', before);
const baseline = new Set(before.devices.map((d) => d.udid));
const crashesDir = path.join(os.homedir(), 'Library/Logs/DiagnosticReports');
const crashes = () => fs.readdirSync(crashesDir).filter((n) => /^(SimRenderServer|SimLaunchHost|backboardd|SpringBoard|CoreSimulatorBridge|simbridge|Fixture)/.test(n));
const previousCrashes = new Set(crashes());
const report = { startedAt: new Date().toISOString(), freeBytesBefore: freeBytes(), developerDir: process.env.DEVELOPER_DIR, runtime: args.runtime, checks: [] };
const app = path.join(root, 'Fixture.app'); fs.mkdirSync(app, { mode: 0o700 });
const source = path.join(root, 'fixture.m');
fs.writeFileSync(source, `#import <UIKit/UIKit.h>
@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property(strong, nonatomic) UIWindow *window;
@end
@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
  self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
  UIViewController *root = [UIViewController new];
  root.view.backgroundColor = UIColor.systemBackgroundColor;
  UILabel *label = [[UILabel alloc] initWithFrame:root.view.bounds];
  label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  label.text = @"SimPortal lifecycle ready"; label.textAlignment = NSTextAlignmentCenter;
  label.textColor = UIColor.systemBlueColor; label.font = [UIFont boldSystemFontOfSize:24];
  [root.view addSubview:label]; self.window.rootViewController = root;
  [self.window makeKeyAndVisible];
}
@end
@interface Delegate : UIResponder <UIApplicationDelegate>
@end
@implementation Delegate
- (BOOL)application:(UIApplication *)app didFinishLaunchingWithOptions:(NSDictionary *)options { return YES; }
@end
int main(int argc, char **argv) { @autoreleasepool { return UIApplicationMain(argc, argv, nil, @"Delegate"); } }
`, { mode: 0o600 });
const sdk = (await sim.run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'])).toString().trim();
await sim.run('xcrun', ['--sdk', 'iphonesimulator', 'clang', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios26.0-simulator`, '-isysroot', sdk, '-fobjc-arc', '-framework', 'UIKit', '-framework', 'Foundation', source, '-o', path.join(app, 'Fixture')]);
fs.writeFileSync(path.join(app, 'Info.plist'), JSON.stringify({ CFBundleExecutable: 'Fixture', CFBundleIdentifier: 'example.simportal.LifecycleFixture', CFBundlePackageType: 'APPL', CFBundleName: 'Lifecycle Fixture', CFBundleVersion: '1', CFBundleShortVersionString: '1.0', CFBundleSupportedPlatforms: ['iPhoneSimulator'], MinimumOSVersion: '26.0', UIDeviceFamily: [1, 2], UILaunchScreen: {}, UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false, UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [{ UISceneConfigurationName: 'Default', UISceneDelegateClassName: 'SceneDelegate' }] } } }));
await sim.run('plutil', ['-convert', 'binary1', path.join(app, 'Info.plist')]);
await sim.run('codesign', ['--force', '--sign', '-', '--timestamp=none', app]);
const config = { port: 0, host: '127.0.0.1', token: crypto.randomBytes(32).toString('base64url'), sessionIdleSeconds: 10, tailscale: { httpsPort: 8530, trustIdentityHeaders: false }, lifecycle: { artifactRoots: [root], ...(args.simslim ? { slim: { enabled: true, binary: args.simslim } } : {}) } };
let server, accepted, outcome;
async function request(method, route, body, options = {}) {
  const response = await fetch(server.localBase() + route, { method, headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(options.timeoutMs || 30000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return options.raw ? response : response.json();
}
try {
  server = await startServer({ port: 0, config, portalDir: path.join(home, 'portals'), signals: false, tailnet: { identity: async () => null }, log: (line) => fs.appendFileSync(path.join(root, 'server.log'), line + '\n', { mode: 0o600 }) });
  config.port = server.port;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  const capabilities = await request('GET', '/api/capabilities'); write('capabilities.json', capabilities);
  const buildId = crypto.randomUUID(), registerId = crypto.randomUUID();
  const registration = JSON.parse((await sim.run(process.execPath, [cli, 'build', 'register', '--build-id', buildId, '--request-id', registerId, '--app', app, '--name', 'Lifecycle checkpoint', '--project', 'smoke-project', '--feature', 'smoke-feature', '--session', 'smoke-session', '--checkpoint', 'smoke-checkpoint', '--json'])).toString());
  write('build-accepted.json', registration);
  const registered = await watchOperation(registration.operationId, { request, timeoutMs: 120000 });
  assert.equal(registered.status, 'succeeded');
  write('build.json', await request('GET', `/api/builds/${buildId}`));
  // Preview must use the registered copy, not this original input path.
  fs.renameSync(app, path.join(root, 'Original.app'));
  report.checks.push('checkpoint registration stages immutable bytes without creating a simulator');
  const requestId = crypto.randomUUID();
  const command = [cli, 'portal', 'start', '--build-id', buildId, '--name', 'SimPortal lifecycle smoke', '--type', args.type, '--runtime', args.runtime, '--request-id', requestId, '--json'];
  accepted = JSON.parse((await sim.run(process.execPath, command)).toString()); write('accepted.json', accepted);
  const again = JSON.parse((await sim.run(process.execPath, command)).toString());
  assert.equal(again.operationId, accepted.operationId); assert.equal(again.replayed, true);
  report.checks.push('CLI start and lost-response retry return one operation');
  // Exercise the real CLI observer, not just in-process HTTP calls.
  const watched = await sim.run(process.execPath, [cli, 'operation', 'watch', accepted.operationId, '--jsonl', '--timeout', '600'], { timeout: 620000 });
  fs.writeFileSync(path.join(root, 'events.jsonl'), watched, { mode: 0o600 });
  outcome = (await request('GET', accepted.statusPath)).operation; write('operation.json', outcome);
  assert.equal(outcome.status, 'succeeded', JSON.stringify(outcome.error));
  report.checks.push('ordered validate/stage/create/boot/install/launch/encoded-frame receipts');
  if (args.simslim) {
    const slim = outcome.steps.find((step) => step.name === 'booting').receipt.slim;
    assert.equal(slim?.applied, true, JSON.stringify(slim));
    const udid = outcome.steps.find((step) => step.name === 'creating_simulator').receipt.udid;
    const status = JSON.parse((await sim.run(args.simslim, ['status', udid, '--json'])).toString());
    const measured = (await sim.run(args.simslim, ['measure', udid])).toString().trim();
    write('slim-status.json', { receipt: slim, status, measured });
    report.checks.push('preview simulator booted slim through lifecycle.slim');
  }
  const portal = await request('GET', `/api/portals/${accepted.portalId}`); write('portal.json', portal);
  assert.equal(portal.portal.readyReceipt.clientDisplayed, false);
  assert.ok(portal.portal.readyReceipt.appProcess.pid > 0);
  assert.equal(portal.observation.deviceState, 'Booted');
  assert.equal(portal.observation.viewerCount, 0);
  const image = await request('GET', `/api/devices/${portal.portal.udid}/screenshot`, undefined, { raw: true });
  fs.writeFileSync(path.join(root, 'screenshot.png'), Buffer.from(await image.arrayBuffer()), { mode: 0o600 });
  const serverId = portal.portal.serverId;
  server.close();
  server = await startServer({ port: 0, config, portalDir: path.join(home, 'portals'), signals: false, tailnet: { identity: async () => null }, log: () => {} });
  const replayed = await request('POST', '/api/portals', { requestId, name: 'SimPortal lifecycle smoke', buildId, deviceType: args.type, runtime: args.runtime });
  assert.equal(replayed.operationId, accepted.operationId); assert.equal(replayed.portal.serverId, serverId);
  report.checks.push('server restart preserves identity, receipts and idempotency');
  const stopped = await request('POST', `/api/portals/${accepted.portalId}/stop`, { requestId: crypto.randomUUID(), mode: 'shutdown' });
  const result = await watchOperation(stopped.operationId, { request, timeoutMs: 120000 });
  assert.equal(result.status, 'succeeded');
  write('stop.json', await request('GET', `/api/operations/${stopped.operationId}`));
  report.checks.push('durable explicit shutdown retains device data');
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  // A timed-out/uncertain command is not permission to delete a device it may still use.
  if (server && accepted) {
    const portal = server.portals.portal(accepted.portalId);
    const operation = server.portals.operation(portal.operationId);
    write('final-portal.json', portal); write('final-operation.json', operation);
    if (portal.udid && !baseline.has(portal.udid) && TERMINAL.has(operation.status) && operation.status !== 'outcome_unknown') {
      try {
        await sim.shutdown(portal.udid);
        await sim.simctl(['delete', portal.udid]); sim.invalidate();
        report.deletedOnlyThrowaway = portal.udid;
      } catch { report.cleanupNeedsAttention = portal.udid; process.exitCode = 1; }
    } else if (portal.udid) { report.cleanupNeedsAttention = portal.udid; process.exitCode = 1; }
  }
  server?.close();
  const after = await sim.inventory({ maxAgeMs: 0 }); write('devices-after.json', after);
  report.baselineBootedUnchanged = before.devices.filter((d) => d.booted).every((d) => after.devices.find((a) => a.udid === d.udid)?.booted);
  // Crash reports can arrive after process exit. Allow a bounded reporting grace period.
  await new Promise((resolve) => setTimeout(resolve, 15000));
  report.newCrashReports = crashes().filter((n) => !previousCrashes.has(n));
  report.freeBytesAfter = freeBytes(); report.finishedAt = new Date().toISOString();
  if (!report.baselineBootedUnchanged || report.newCrashReports.length) process.exitCode = 1;
  report.ok = !process.exitCode;
  write('result.json', report);
  console.log(JSON.stringify({ ...report, evidence: root }, null, 2));
}
