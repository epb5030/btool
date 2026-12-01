import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProfileManager } from '../engine/profile.js';
// Test utilities
const OWNER_FILE = '.btool-owner';
async function createTestDir(prefix = 'test-') {
    return fs.mkdtemp(path.join(os.tmpdir(), `btool-${prefix}`));
}
async function cleanupTestDir(dir) {
    try {
        await fs.rm(dir, { recursive: true, force: true });
    }
    catch {
        // ignore
    }
}
// Mock sweepTmpDir logic for testing (copied from cli/index.ts)
async function sweepTmpDir() {
    const tmpDirs = new Set([os.tmpdir(), '/tmp'].map((dir) => path.resolve(dir)));
    for (const dir of tmpDirs) {
        let entries;
        try {
            entries = await fs.readdir(dir);
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.startsWith('btool-'))
                continue;
            const fullPath = path.join(dir, entry);
            try {
                const stats = await fs.stat(fullPath);
                if (stats.isDirectory() && Date.now() - stats.mtimeMs > 86400000) {
                    if (await ProfileManager.hasLiveOwner(fullPath))
                        continue;
                    await fs.rm(fullPath, { recursive: true });
                }
            }
            catch {
                // One entry may disappear or be inaccessible; keep scanning.
            }
        }
    }
}
// Mock Date.now for testing
const realDateNow = Date.now;
let mockNow = null;
function setMockNow(ms) {
    mockNow = ms;
    Date.now = () => mockNow;
}
function restoreDateNow() {
    Date.now = realDateNow;
    mockNow = null;
}
describe('ProfileManager', () => {
    let testDir;
    let originalProfile;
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
    });
    describe('prepareProfile', () => {
        test('creates a cloned temp profile with all required files', async () => {
            const result = await ProfileManager.prepareProfile(originalProfile, 'zen');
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
            const result = await ProfileManager.prepareProfile(originalProfile, 'zen');
            const ownerFile = path.join(result.path, '.btool-owner');
            assert.ok(fsSync.existsSync(ownerFile));
            const ownerContent = await fs.readFile(ownerFile, 'utf-8');
            assert.strictEqual(ownerContent, String(process.pid));
        });
        test('handles missing source files gracefully', async () => {
            // Remove some files from source
            await fs.unlink(path.join(originalProfile, 'key4.db'));
            await fs.unlink(path.join(originalProfile, 'cert9.db'));
            const result = await ProfileManager.prepareProfile(originalProfile, 'zen');
            // Should still succeed, just not copy missing files
            assert.ok(fsSync.existsSync(path.join(result.path, 'cookies.sqlite')));
            assert.ok(!fsSync.existsSync(path.join(result.path, 'key4.db')));
        });
        test('returns different temp dir for each call', async () => {
            const result1 = await ProfileManager.prepareProfile(originalProfile, 'zen');
            const result2 = await ProfileManager.prepareProfile(originalProfile, 'zen');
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
            assert.strictEqual(result, false);
        });
        test('returns false for .btool-owner with out-of-range PID', async () => {
            const dir = await createTestDir('outofrange-pid-');
            await fs.writeFile(path.join(dir, '.btool-owner'), '99999999999');
            const result = await ProfileManager.hasLiveOwner(dir);
            await cleanupTestDir(dir);
            assert.strictEqual(result, false);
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
            await assert.rejects(ProfileManager.resolveProfile('zen', 'nonexistent-profile-xyz'), /Profile 'nonexistent-profile-xyz' not found for browser 'zen'/);
        });
    });
});
describe('sweepTmpDir', () => {
    let testSweepDir;
    beforeEach(async () => {
        testSweepDir = await createTestDir('sweep-test-');
    });
    afterEach(async () => {
        restoreDateNow();
        await cleanupTestDir(testSweepDir);
    });
    test('removes stale btool- directories older than 24 hours with no live owner', async () => {
        // Create a stale directory (older than 24 hours)
        const staleDir = path.join(testSweepDir, 'btool-zen-ephemeral-stale');
        await fs.mkdir(staleDir, { recursive: true });
        await fs.writeFile(path.join(staleDir, '.btool-owner'), '99999'); // dead PID
        // Mock Date.now to make it appear old
        setMockNow(realDateNow() - 86400001); // 24 hours + 1ms
        try {
            await sweepTmpDir();
            // Should not throw
            assert.ok(!fsSync.existsSync(staleDir), 'Stale directory should be removed');
        }
        finally {
            restoreDateNow();
        }
    });
    test('preserves directory with live owner', async () => {
        const liveDir = path.join(testSweepDir, 'btool-zen-cloned-live');
        await fs.mkdir(liveDir, { recursive: true });
        await fs.writeFile(path.join(liveDir, '.btool-owner'), String(process.pid));
        setMockNow(realDateNow() - 86400001);
        try {
            await sweepTmpDir();
            assert.ok(fsSync.existsSync(liveDir), 'Live directory should be preserved');
        }
        finally {
            restoreDateNow();
        }
    });
    test('preserves directory younger than 24 hours', async () => {
        const recentDir = path.join(testSweepDir, 'btool-zen-ephemeral-recent');
        await fs.mkdir(recentDir, { recursive: true });
        await fs.writeFile(path.join(recentDir, '.btool-owner'), '99999'); // dead PID but recent
        setMockNow(realDateNow() - 3600000); // 1 hour ago
        try {
            await sweepTmpDir();
            assert.ok(fsSync.existsSync(recentDir), 'Recent directory should be preserved');
        }
        finally {
            restoreDateNow();
        }
    });
    test('ignores non-btool- directories', async () => {
        const otherDir = path.join(testSweepDir, 'other-temp-dir');
        await fs.mkdir(otherDir, { recursive: true });
        await fs.writeFile(path.join(otherDir, 'some-file'), 'content');
        setMockNow(realDateNow() - 86400001);
        try {
            await sweepTmpDir();
            assert.ok(fsSync.existsSync(otherDir), 'Non-btool directory should be ignored');
        }
        finally {
            restoreDateNow();
        }
    });
});
describe('ProfileManager - edge cases', () => {
    let tempDirs = [];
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
