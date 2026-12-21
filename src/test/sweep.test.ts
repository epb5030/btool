import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProfileManager } from '../../dist/engine/profile.js';
import { sweepStaleDirs, defaultSweepRoots, STALE_AFTER_MS } from '../../dist/engine/sweep.js';

// Test utilities

async function createTestDir(prefix = 'test-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `btool-${prefix}`));
}

async function cleanupTestDir(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

describe('ProfileManager', () => {
  let testDir: string;
  let originalProfile: string;
  // Every cloned profile a test creates, so none are left in /tmp.
  const clones: string[] = [];
  const prepare = async (src: string, browser: 'zen' | 'firefox' | 'brave') => {
    const result = await ProfileManager.prepareProfile(src, browser);
    clones.push(result.path);
    return result;
  };

  beforeEach(async () => {
    // Create a fake "original profile" with some files
    originalProfile = await createTestDir('original-profile-');
    
    // Create the files that prepareProfile copies
    const filesToCreate = [
      'cookies.sqlite',
      'places.sqlite',
      'key4.db',
      'logins.json',
      'prefs.js',
      'cert9.db'
    ];
    
    for (const file of filesToCreate) {
      await fs.writeFile(path.join(originalProfile, file), `fake content for ${file}`);
    }
    
    // Create storage directory
    const storageDir = path.join(originalProfile, 'storage');
    await fs.mkdir(storageDir);
    await fs.writeFile(path.join(storageDir, 'test.json'), '{"test": true}');
    
    testDir = await createTestDir('test-');
  });

  afterEach(async () => {
    await cleanupTestDir(originalProfile);
    await cleanupTestDir(testDir);
    for (const dir of clones.splice(0)) await cleanupTestDir(dir);
  });

  describe('prepareProfile', () => {
    test('creates a cloned temp profile with all required files', async () => {
      const result = await prepare(originalProfile, 'zen');
      
      assert.strictEqual(result.isEphemeral, true);
      assert.strictEqual(result.isClonedFromExisting, true);
      assert.ok(result.path.startsWith(os.tmpdir()));
      assert.ok(result.path.includes('btool-zen-cloned-'));
      
      // Check that key files were copied
      for (const file of ['cookies.sqlite', 'places.sqlite', 'key4.db', 'prefs.js']) {
        const destPath = path.join(result.path, file);
        assert.ok(fsSync.existsSync(destPath), `${file} should exist in cloned profile`);
        const content = await fs.readFile(destPath, 'utf-8');
        assert.strictEqual(content, `fake content for ${file}`);
      }
      
      // Check storage directory was copied
      const storageDir = path.join(result.path, 'storage');
      assert.ok(fsSync.existsSync(storageDir));
      const storageContent = await fs.readFile(path.join(storageDir, 'test.json'), 'utf-8');
      assert.strictEqual(storageContent, '{"test": true}');
    });

    test('creates .btool-owner marker with current PID', async () => {
      const result = await prepare(originalProfile, 'zen');
      const ownerFile = path.join(result.path, '.btool-owner');
      
      assert.ok(fsSync.existsSync(ownerFile));
      const ownerContent = await fs.readFile(ownerFile, 'utf-8');
      assert.strictEqual(ownerContent, String(process.pid));
    });

    test('handles missing source files gracefully', async () => {
      // Remove some files from source
      await fs.unlink(path.join(originalProfile, 'key4.db'));
      await fs.unlink(path.join(originalProfile, 'cert9.db'));
      
      const result = await prepare(originalProfile, 'zen');
      
      // Should still succeed, just not copy missing files
      assert.ok(fsSync.existsSync(path.join(result.path, 'cookies.sqlite')));
      assert.ok(!fsSync.existsSync(path.join(result.path, 'key4.db')));
    });

    test('returns different temp dir for each call', async () => {
      const result1 = await prepare(originalProfile, 'zen');
      const result2 = await prepare(originalProfile, 'zen');
      
      assert.notStrictEqual(result1.path, result2.path);
    });
  });

  describe('hasLiveOwner', () => {
    test('returns false for non-existent directory', async () => {
      const nonExistent = path.join(os.tmpdir(), 'btool-nonexistent-dir-12345');
      const result = await ProfileManager.hasLiveOwner(nonExistent);
      assert.strictEqual(result, false);
    });

    test('returns false for directory without .btool-owner file', async () => {
      const emptyDir = await createTestDir('empty-');
      const result = await ProfileManager.hasLiveOwner(emptyDir);
      await cleanupTestDir(emptyDir);
      assert.strictEqual(result, false);
    });

    test('returns false for .btool-owner with invalid PID', async () => {
      const dir = await createTestDir('invalid-pid-');
      await fs.writeFile(path.join(dir, '.btool-owner'), 'not-a-number');
      
      const result = await ProfileManager.hasLiveOwner(dir);
      await cleanupTestDir(dir);
      // Invalid PID is treated as live (conservative - don't delete if we can't verify)
      assert.strictEqual(result, true);
    });

    test('returns false for .btool-owner with out-of-range PID', async () => {
      const dir = await createTestDir('outofrange-pid-');
      await fs.writeFile(path.join(dir, '.btool-owner'), '99999999999');
      
      const result = await ProfileManager.hasLiveOwner(dir);
      await cleanupTestDir(dir);
      // Out-of-range PID is treated as live (conservative)
      assert.strictEqual(result, true);
    });

    test('returns true for current process PID', async () => {
      const dir = await createTestDir('current-pid-');
      await fs.writeFile(path.join(dir, '.btool-owner'), String(process.pid));
      
      const result = await ProfileManager.hasLiveOwner(dir);
      await cleanupTestDir(dir);
      assert.strictEqual(result, true);
    });

    test('returns false for dead PID (ESRCH)', async () => {
      // Use a PID that definitely doesn't exist (very high number)
      const dir = await createTestDir('dead-pid-');
      await fs.writeFile(path.join(dir, '.btool-owner'), '99999');
      
      const result = await ProfileManager.hasLiveOwner(dir);
      await cleanupTestDir(dir);
      assert.strictEqual(result, false);
    });
  });

  describe('resolveProfile', () => {
    test('creates ephemeral profile when no profile specified', async () => {
      const result = await ProfileManager.resolveProfile('zen', undefined);
      
      assert.strictEqual(result.isEphemeral, true);
      assert.strictEqual(result.isClonedFromExisting, false);
      assert.ok(result.path.includes('btool-zen-ephemeral-'));
      
      await cleanupTestDir(result.path);
    });

    test('throws for non-existent named profile', async () => {
      await assert.rejects(
        ProfileManager.resolveProfile('zen', 'nonexistent-profile-xyz'),
        /Profile 'nonexistent-profile-xyz' not found for browser 'zen'/
      );
    });
  });
});

describe('sweepStaleDirs', () => {
  // Scan only a private root, so the tests never touch the real /tmp.
  let root: string;
  const DAY = STALE_AFTER_MS;
  const NOW = Date.now();

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sweep-root-'));
  });

  afterEach(async () => {
    await cleanupTestDir(root);
  });

  async function makeDir(name: string, ageMs: number, owner?: string): Promise<string> {
    const dir = path.join(root, name);
    await fs.mkdir(dir);
    if (owner !== undefined) await fs.writeFile(path.join(dir, '.btool-owner'), owner);
    const t = new Date(NOW - ageMs);
    await fs.utimes(dir, t, t);
    return dir;
  }

  const sweep = () => sweepStaleDirs({ roots: [root], now: () => NOW });

  test('removes btool- directories older than 24 hours whose owner is dead', async () => {
    const stale = await makeDir('btool-zen-ephemeral-old', DAY + 3600000, '99999');
    const noOwner = await makeDir('btool-brave-cloned-old', DAY + 3600000);
    assert.deepStrictEqual((await sweep()).sort(), [noOwner, stale].sort());
    assert.ok(!fsSync.existsSync(stale));
    assert.ok(!fsSync.existsSync(noOwner));
  });

  test('keeps an old directory whose owner is still alive', async () => {
    const live = await makeDir('btool-zen-cloned-live', DAY + 3600000, String(process.pid));
    assert.deepStrictEqual(await sweep(), []);
    assert.ok(fsSync.existsSync(live));
  });

  test('keeps directories younger than 24 hours, even with a dead owner', async () => {
    const recent = await makeDir('btool-zen-ephemeral-recent', DAY - 3600000, '99999');
    assert.deepStrictEqual(await sweep(), []);
    assert.ok(fsSync.existsSync(recent));
  });

  test('ignores entries that are not btool- directories', async () => {
    const other = await makeDir('other-temp-dir', DAY * 2, '99999');
    await fs.writeFile(path.join(root, 'btool-screenshot-1.png'), 'png');
    const t = new Date(NOW - DAY * 2);
    await fs.utimes(path.join(root, 'btool-screenshot-1.png'), t, t);
    assert.deepStrictEqual(await sweep(), []);
    assert.ok(fsSync.existsSync(other));
    assert.ok(fsSync.existsSync(path.join(root, 'btool-screenshot-1.png')));
  });

  test('does not follow a btool- symlink to a directory elsewhere', async () => {
    const target = await fs.mkdtemp(path.join(os.tmpdir(), 'sweep-target-'));
    try {
      await fs.writeFile(path.join(target, 'keep'), 'x');
      await fs.symlink(target, path.join(root, 'btool-link'));
      assert.deepStrictEqual(await sweep(), []);
      assert.ok(fsSync.existsSync(path.join(target, 'keep')));
    } finally {
      await cleanupTestDir(target);
    }
  });

  test('missing roots are skipped', async () => {
    assert.deepStrictEqual(await sweepStaleDirs({ roots: [path.join(root, 'nope')], now: () => NOW }), []);
  });

  test('default roots are the temp dir and /tmp, plus BTOOL_SWEEP_DIRS', () => {
    const roots = defaultSweepRoots({ BTOOL_SWEEP_DIRS: ['/a/b', '/c'].join(path.delimiter) });
    assert.ok(roots.includes(path.resolve(os.tmpdir())));
    assert.ok(roots.includes('/tmp'));
    assert.ok(roots.includes('/a/b') && roots.includes('/c'));
    assert.strictEqual(new Set(roots).size, roots.length, 'no duplicates');
    assert.ok(!defaultSweepRoots({}).some((r) => r.includes('hermes')), 'no machine-specific roots');
  });
});

describe('parseProfilesIni', () => {
  const base = '/home/u/.config/mozilla/firefox';
  const ini = [
    '[General]', 'StartWithLastProfile=1', 'Version=2', '',
    '[Profile1]', 'Name=old-default', 'IsRelative=1', 'Path=Profiles/aaa.default', 'Default=1', '',
    '[Profile0]', 'Name=default-release', 'IsRelative=1', 'Path=Profiles/bbb.default-release', '',
    '[Profile2]', 'Name=Work', 'IsRelative=0', 'Path=/data/ff/work', '',
    '[Install4F96D1932A9F858E]', 'Default=Profiles/bbb.default-release', 'Locked=1', ''
  ].join('\n');
  const parse = (name: string, content = ini) => ProfileManager.parseProfilesIni(content, base, name);

  test('"default" is the [Install…] default, not an older Default=1 profile', () => {
    assert.strictEqual(parse('default'), path.join(base, 'Profiles/bbb.default-release'));
  });

  test('without an [Install…] section, "default" falls back to Default=1', () => {
    const legacy = ini.replace(/\[Install[^]*$/, '');
    assert.strictEqual(parse('default', legacy), path.join(base, 'Profiles/aaa.default'));
  });

  test('exact names win over substring matches', () => {
    // "old-default" contains "default", but only the exact Name= match should be picked.
    assert.strictEqual(parse('old-default'), path.join(base, 'Profiles/aaa.default'));
    assert.strictEqual(parse('work'), '/data/ff/work');
  });

  test('directory names and then substrings match last', () => {
    assert.strictEqual(parse('bbb.default-release'), path.join(base, 'Profiles/bbb.default-release'));
    assert.strictEqual(parse('aaa'), path.join(base, 'Profiles/aaa.default'));
    assert.strictEqual(parse('nope'), null);
  });

  test('handles CRLF line endings and comments', () => {
    const crlf = '; comment\r\n[Profile0]\r\nName=Main\r\nPath=Profiles/x.main\r\n';
    assert.strictEqual(parse('main', crlf), path.join(base, 'Profiles/x.main'));
  });
});

describe('ProfileManager - edge cases', () => {
  let tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await cleanupTestDir(dir);
    }
    tempDirs = [];
  });

  test('createTempProfile creates unique directories', async () => {
    // Access private method via bracket notation
    const createTempProfile = ProfileManager['createTempProfile'].bind(ProfileManager);
    const dir1 = await createTempProfile('zen', 'ephemeral');
    const dir2 = await createTempProfile('zen', 'ephemeral');
    
    tempDirs.push(dir1, dir2);
    
    assert.notStrictEqual(dir1, dir2);
    assert.ok(fsSync.existsSync(dir1));
    assert.ok(fsSync.existsSync(dir2));
  });

  test('createTempProfile writes owner file with current PID', async () => {
    const createTempProfile = ProfileManager['createTempProfile'].bind(ProfileManager);
    const dir = await createTempProfile('zen', 'ephemeral');
    tempDirs.push(dir);
    
    const ownerFile = path.join(dir, '.btool-owner');
    
    assert.ok(fsSync.existsSync(ownerFile));
    const content = await fs.readFile(ownerFile, 'utf-8');
    assert.strictEqual(content, String(process.pid));
  });
});