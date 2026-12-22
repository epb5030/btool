import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
const OWNER_FILE = '.btool-owner';
/** Chromium profile files worth cloning: session, logins, settings and site storage. */
const CHROMIUM_PROFILE_FILES = [
    'Cookies',
    'Cookies-journal',
    'Login Data',
    'Login Data-journal',
    'Login Data For Account',
    'Login Data For Account-journal',
    'Web Data',
    'Web Data-journal',
    'Preferences',
    'Secure Preferences',
    'Bookmarks',
    'History',
    'History-journal',
    'Favicons',
    'Favicons-journal'
];
const CHROMIUM_PROFILE_DIRS = [
    'Network', // Cookies live in Network/Cookies on some builds
    'Local Storage', // older builds
    'LocalStorage', // newer builds dropped the space
    'Session Storage',
    'SessionStorage',
    'IndexedDB',
    'WebStorage'
];
/** Chromium lock files that must never be copied, or the clone looks "in use". */
const CHROMIUM_LOCK_FILES = new Set(['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'LOCK', 'lockfile']);
/** Name of the profile directory inside a cloned Brave user-data-dir. */
export const CLONED_CHROMIUM_PROFILE = 'Default';
export class ProfileManager {
    static async resolveProfile(browser, profileNameOrPath) {
        if (!profileNameOrPath) {
            const ephemeralPath = await this.createTempProfile(browser, 'ephemeral');
            return { path: ephemeralPath, isEphemeral: true, isClonedFromExisting: false };
        }
        // 1. Check if directly a directory path
        if (fsSync.existsSync(profileNameOrPath) && fsSync.statSync(profileNameOrPath).isDirectory()) {
            return this.prepareProfile(path.resolve(profileNameOrPath), browser);
        }
        // 2. Resolve named profile from browser profiles.ini
        const resolvedPath = await this.findProfileDirByName(browser, profileNameOrPath);
        if (resolvedPath && fsSync.existsSync(resolvedPath)) {
            return this.prepareProfile(resolvedPath, browser);
        }
        throw new Error(`Profile '${profileNameOrPath}' not found for browser '${browser}'.`);
    }
    static async createTempProfile(browser, kind) {
        return this.createOwnedTempDir(`btool-${browser}-${kind}-`);
    }
    /** A new temp dir marked with this process as its owner, so the sweep leaves it alone while we run. */
    static async createOwnedTempDir(prefix) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
        await fs.writeFile(path.join(dir, OWNER_FILE), String(process.pid), { flag: 'wx', mode: 0o600 });
        return dir;
    }
    static async hasLiveOwner(dir) {
        let owner;
        try {
            owner = await fs.readFile(path.join(dir, OWNER_FILE), 'utf8');
        }
        catch (err) {
            if (err.code === 'ENOENT')
                return false;
            throw err;
        }
        // An invalid marker or a process we cannot signal is not proof of abandonment.
        const pid = Number(owner);
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
            return true;
        try {
            process.kill(pid, 0);
            return true;
        }
        catch (err) {
            return err.code !== 'ESRCH';
        }
    }
    /** Brave user-data-dirs, native and Flatpak. */
    static braveUserDataDirs() {
        const home = os.homedir();
        return [
            path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
            path.join(home, '.var', 'app', 'com.brave.Browser', 'config', 'BraveSoftware', 'Brave-Browser')
        ];
    }
    /**
     * Find a Brave profile directory by directory name ("Default", "Profile 1") or by the
     * display name shown in Brave's profile menu (from Local State's profile.info_cache).
     */
    static findBraveProfileDir(name, userDataDirs = this.braveUserDataDirs()) {
        const wanted = name.toLowerCase();
        for (const base of userDataDirs) {
            if (!fsSync.existsSync(base))
                continue;
            const infoCache = this.readLocalState(base)?.profile?.info_cache || {};
            const candidates = new Set(Object.keys(infoCache));
            try {
                for (const entry of fsSync.readdirSync(base))
                    candidates.add(entry);
            }
            catch {
                // unreadable base dir; fall back to info_cache only
            }
            for (const dir of candidates) {
                const full = path.join(base, dir);
                if (!this.isChromiumProfileDir(full))
                    continue;
                if (dir.toLowerCase() === wanted || infoCache[dir]?.name?.toLowerCase() === wanted)
                    return full;
            }
        }
        return null;
    }
    static readLocalState(userDataDir) {
        try {
            return JSON.parse(fsSync.readFileSync(path.join(userDataDir, 'Local State'), 'utf-8'));
        }
        catch {
            return null;
        }
    }
    static isChromiumProfileDir(dir) {
        return fsSync.existsSync(path.join(dir, 'Preferences'));
    }
    static async findProfileDirByName(browser, name) {
        const home = os.homedir();
        const iniCandidates = {
            zen: [
                path.join(home, '.config', 'zen', 'profiles.ini'),
                path.join(home, '.zen', 'profiles.ini')
            ],
            firefox: [
                path.join(home, '.config', 'mozilla', 'firefox', 'profiles.ini'),
                path.join(home, '.mozilla', 'firefox', 'profiles.ini')
            ],
            brave: []
        };
        if (browser === 'brave') {
            return this.findBraveProfileDir(name);
        }
        for (const iniPath of iniCandidates[browser]) {
            if (fsSync.existsSync(iniPath)) {
                const content = await fs.readFile(iniPath, 'utf-8');
                const dir = path.dirname(iniPath);
                const resolved = this.parseProfilesIni(content, dir, name);
                if (resolved)
                    return resolved;
            }
        }
        return null;
    }
    /** Parse an INI file into sections of key/value pairs (keys keep their case). */
    static parseIni(content) {
        const sections = [];
        let current = null;
        for (const raw of content.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith(';') || line.startsWith('#'))
                continue;
            const header = line.match(/^\[(.+)\]$/);
            if (header) {
                current = { name: header[1], values: {} };
                sections.push(current);
            }
            else if (current) {
                const eq = line.indexOf('=');
                if (eq > 0)
                    current.values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
            }
        }
        return sections;
    }
    /**
     * Resolve a Firefox/Zen profile from profiles.ini by name, in order of confidence:
     * "default" → the [Install…] section's Default= (what current Firefox and Zen actually open),
     * then a [Profile…] with Default=1; otherwise an exact Name= match, an exact directory
     * name match, and only then a substring of the directory name (e.g. "default-release").
     */
    static parseProfilesIni(content, baseDir, targetName) {
        const sections = this.parseIni(content);
        const wanted = targetName.trim().toLowerCase();
        const resolveDir = (relPath, isRelative) => isRelative === '0' ? path.resolve(relPath) : path.resolve(baseDir, relPath);
        const profiles = sections
            .filter((sec) => /^Profile\d+$/i.test(sec.name) && sec.values.Path)
            .map((sec) => ({
            name: (sec.values.Name || '').toLowerCase(),
            dirName: path.basename(sec.values.Path).toLowerCase(),
            isDefault: sec.values.Default === '1',
            full: resolveDir(sec.values.Path, sec.values.IsRelative)
        }));
        if (wanted === 'default') {
            const install = sections.find((sec) => /^Install/i.test(sec.name) && sec.values.Default);
            // Install sections store the path relative to profiles.ini, or absolute; resolve() handles both.
            if (install)
                return path.resolve(baseDir, install.values.Default);
            const flagged = profiles.find((p) => p.isDefault);
            if (flagged)
                return flagged.full;
        }
        return (profiles.find((p) => p.name === wanted)?.full ??
            profiles.find((p) => p.dirName === wanted)?.full ??
            profiles.find((p) => p.dirName.includes(wanted))?.full ??
            null);
    }
    static async prepareProfile(originalPath, browser) {
        if (browser === 'brave')
            return this.prepareChromiumProfile(originalPath);
        return this.prepareFirefoxProfile(originalPath, browser);
    }
    /**
     * Clone a Brave (Chromium) profile into a fresh temp user-data-dir:
     *
     *   <clone>/Local State          copied from the source user-data-dir
     *   <clone>/Default/...          the profile's cookies, logins, prefs and storage
     *
     * `source` may be a profile directory (contains Preferences, e.g. .../Brave-Browser/Default)
     * or a whole user-data-dir (contains Local State), in which case its last-used profile is cloned.
     * Like the Firefox path, this never points Brave at the live directory, so the user's
     * running Brave keeps its lock.
     */
    static async prepareChromiumProfile(source) {
        let profileDir;
        let userDataDir;
        if (this.isChromiumProfileDir(source)) {
            profileDir = source;
            const parent = path.dirname(source);
            userDataDir = fsSync.existsSync(path.join(parent, 'Local State')) ? parent : null;
        }
        else if (fsSync.existsSync(path.join(source, 'Local State'))) {
            userDataDir = source;
            const lastUsed = this.readLocalState(source)?.profile?.last_used || 'Default';
            profileDir = path.join(source, lastUsed);
            if (!this.isChromiumProfileDir(profileDir)) {
                throw new Error(`Brave user-data-dir '${source}' has no profile '${lastUsed}'. Pass the profile directory itself, e.g. '${path.join(source, 'Default')}'.`);
            }
        }
        else {
            throw new Error(`'${source}' is not a Brave profile: expected a profile directory containing 'Preferences' or a user-data-dir containing 'Local State'.`);
        }
        const clonedPath = await this.createTempProfile('brave', 'cloned');
        const clonedProfile = path.join(clonedPath, CLONED_CHROMIUM_PROFILE);
        await fs.mkdir(clonedProfile, { recursive: true });
        // Local State carries os_crypt settings Chromium needs to decrypt cookies and logins.
        if (userDataDir) {
            await this.copyIfExists(path.join(userDataDir, 'Local State'), path.join(clonedPath, 'Local State'));
        }
        for (const file of CHROMIUM_PROFILE_FILES) {
            await this.copyIfExists(path.join(profileDir, file), path.join(clonedProfile, file));
        }
        for (const dir of CHROMIUM_PROFILE_DIRS) {
            const src = path.join(profileDir, dir);
            if (!fsSync.existsSync(src))
                continue;
            try {
                await fs.cp(src, path.join(clonedProfile, dir), {
                    recursive: true,
                    filter: (p) => !CHROMIUM_LOCK_FILES.has(path.basename(p))
                });
            }
            catch {
                // ignore non-critical copy error
            }
        }
        return { path: clonedPath, isEphemeral: true, isClonedFromExisting: true, profileDirectory: CLONED_CHROMIUM_PROFILE };
    }
    static async copyIfExists(src, dest) {
        if (!fsSync.existsSync(src))
            return;
        try {
            await fs.copyFile(src, dest);
        }
        catch {
            // ignore non-critical copy error
        }
    }
    static async prepareFirefoxProfile(originalPath, browser) {
        // ALWAYS clone cookies, storage, logins, and preferences into a dedicated temporary sandbox.
        // This guarantees btool NEVER locks the user's live profile directory, allowing
        // you to open and use your desktop Firefox or Zen anytime without collision or lock contention.
        const clonedPath = await this.createTempProfile(browser, 'cloned');
        // Copy key database and cookie files
        const filesToCopy = [
            'cookies.sqlite',
            'cookies.sqlite-wal',
            'places.sqlite',
            'favicons.sqlite',
            'key4.db',
            'logins.json',
            'cert9.db',
            'prefs.js'
        ];
        for (const file of filesToCopy) {
            const src = path.join(originalPath, file);
            const dest = path.join(clonedPath, file);
            if (fsSync.existsSync(src)) {
                try {
                    await fs.copyFile(src, dest);
                }
                catch {
                    // ignore non-critical copy error
                }
            }
        }
        // Copy storage directory if present
        const storageSrc = path.join(originalPath, 'storage');
        if (fsSync.existsSync(storageSrc)) {
            try {
                await fs.cp(storageSrc, path.join(clonedPath, 'storage'), { recursive: true });
            }
            catch {
                // ignore
            }
        }
        return { path: clonedPath, isEphemeral: true, isClonedFromExisting: true };
    }
}
