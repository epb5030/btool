import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProfileManager } from '../../dist/engine/profile.js';

// Build a fake Brave user-data-dir:
//   <udd>/Local State
//   <udd>/Default/{Preferences,Cookies,Login Data,...}
//   <udd>/Profile 1/Preferences   (display name "Work")
async function makeUserDataDir(): Promise<string> {
  const udd = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-test-brave-udd-'));
  await fs.writeFile(
    path.join(udd, 'Local State'),
    JSON.stringify({
      os_crypt: { encrypted_key: 'fake' },
      profile: {
        last_used: 'Profile 1',
        info_cache: { Default: { name: 'Personal' }, 'Profile 1': { name: 'Work' } }
      }
    })
  );

  const def = path.join(udd, 'Default');
  await fs.mkdir(path.join(def, 'Network'), { recursive: true });
  await fs.mkdir(path.join(def, 'LocalStorage', 'leveldb'), { recursive: true });
  await fs.mkdir(path.join(def, 'Cache'), { recursive: true });
  for (const f of ['Preferences', 'Secure Preferences', 'Cookies', 'Login Data', 'Web Data', 'Bookmarks', 'SingletonLock']) {
    await fs.writeFile(path.join(def, f), `default:${f}`);
  }
  await fs.writeFile(path.join(def, 'Network', 'Cookies'), 'default:network-cookies');
  await fs.writeFile(path.join(def, 'LocalStorage', 'leveldb', '000003.log'), 'default:ls');
  await fs.writeFile(path.join(def, 'LocalStorage', 'leveldb', 'LOCK'), '');
  await fs.writeFile(path.join(def, 'Cache', 'big-blob'), 'should not be copied');

  const work = path.join(udd, 'Profile 1');
  await fs.mkdir(work);
  await fs.writeFile(path.join(work, 'Preferences'), 'work:Preferences');
  await fs.writeFile(path.join(work, 'Cookies'), 'work:Cookies');
  return udd;
}

describe('Brave profile cloning', () => {
  let udd: string;
  const clones: string[] = [];

  beforeEach(async () => {
    udd = await makeUserDataDir();
  });

  afterEach(async () => {
    await fs.rm(udd, { recursive: true, force: true });
    for (const c of clones.splice(0)) await fs.rm(c, { recursive: true, force: true });
  });

  test('clones a profile directory into <clone>/Default with Local State at the root', async () => {
    const res = await ProfileManager.prepareProfile(path.join(udd, 'Default'), 'brave');
    clones.push(res.path);

    assert.ok(res.path.includes('btool-brave-cloned-'));
    assert.strictEqual(res.isEphemeral, true);
    assert.strictEqual(res.isClonedFromExisting, true);
    assert.strictEqual(res.profileDirectory, 'Default');

    const read = (...p: string[]) => fs.readFile(path.join(res.path, ...p), 'utf-8');
    assert.match(await read('Local State'), /encrypted_key/);
    assert.strictEqual(await read('Default', 'Cookies'), 'default:Cookies');
    assert.strictEqual(await read('Default', 'Login Data'), 'default:Login Data');
    assert.strictEqual(await read('Default', 'Preferences'), 'default:Preferences');
    assert.strictEqual(await read('Default', 'Network', 'Cookies'), 'default:network-cookies');
    assert.strictEqual(await read('Default', 'LocalStorage', 'leveldb', '000003.log'), 'default:ls');
    assert.ok(fsSync.existsSync(path.join(res.path, '.btool-owner')));
  });

  test('skips lock files, caches and Firefox file names', async () => {
    const res = await ProfileManager.prepareProfile(path.join(udd, 'Default'), 'brave');
    clones.push(res.path);

    assert.ok(!fsSync.existsSync(path.join(res.path, 'Default', 'SingletonLock')));
    assert.ok(!fsSync.existsSync(path.join(res.path, 'Default', 'LocalStorage', 'leveldb', 'LOCK')));
    assert.ok(!fsSync.existsSync(path.join(res.path, 'Default', 'Cache')));
    assert.ok(!fsSync.existsSync(path.join(res.path, 'cookies.sqlite')));
    // Nothing from the profile lands at the user-data-dir root.
    assert.ok(!fsSync.existsSync(path.join(res.path, 'Cookies')));
  });

  test('a user-data-dir clones its last-used profile', async () => {
    const res = await ProfileManager.prepareProfile(udd, 'brave');
    clones.push(res.path);
    assert.strictEqual(await fs.readFile(path.join(res.path, 'Default', 'Cookies'), 'utf-8'), 'work:Cookies');
  });

  test('the source profile is left untouched', async () => {
    const before = await fs.readdir(path.join(udd, 'Default'));
    const res = await ProfileManager.prepareProfile(path.join(udd, 'Default'), 'brave');
    clones.push(res.path);
    assert.deepStrictEqual(await fs.readdir(path.join(udd, 'Default')), before);
  });

  test('rejects a directory that is not a Brave profile', async () => {
    const notProfile = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-test-notprofile-'));
    try {
      await assert.rejects(ProfileManager.prepareProfile(notProfile, 'brave'), /is not a Brave profile/);
    } finally {
      await fs.rm(notProfile, { recursive: true, force: true });
    }
  });

  test('findBraveProfileDir matches directory names and display names', () => {
    assert.strictEqual(ProfileManager.findBraveProfileDir('default', [udd]), path.join(udd, 'Default'));
    assert.strictEqual(ProfileManager.findBraveProfileDir('Profile 1', [udd]), path.join(udd, 'Profile 1'));
    assert.strictEqual(ProfileManager.findBraveProfileDir('work', [udd]), path.join(udd, 'Profile 1'));
    assert.strictEqual(ProfileManager.findBraveProfileDir('Personal', [udd]), path.join(udd, 'Default'));
    assert.strictEqual(ProfileManager.findBraveProfileDir('nope', [udd]), null);
  });
});
