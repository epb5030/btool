import { BrowserType } from './browser.js';
export interface ResolvedProfile {
    /** Firefox/Zen: the profile directory. Brave: the user-data-dir. */
    path: string;
    isEphemeral: boolean;
    isClonedFromExisting: boolean;
    /** Brave only: the profile directory inside `path`, passed as --profile-directory. */
    profileDirectory?: string;
}
/** Name of the profile directory inside a cloned Brave user-data-dir. */
export declare const CLONED_CHROMIUM_PROFILE = "Default";
export declare class ProfileManager {
    static resolveProfile(browser: BrowserType, profileNameOrPath?: string): Promise<ResolvedProfile>;
    private static createTempProfile;
    /** A new temp dir marked with this process as its owner, so the sweep leaves it alone while we run. */
    static createOwnedTempDir(prefix: string): Promise<string>;
    static hasLiveOwner(dir: string): Promise<boolean>;
    /** Brave user-data-dirs, native and Flatpak. */
    static braveUserDataDirs(): string[];
    /**
     * Find a Brave profile directory by directory name ("Default", "Profile 1") or by the
     * display name shown in Brave's profile menu (from Local State's profile.info_cache).
     */
    static findBraveProfileDir(name: string, userDataDirs?: string[]): string | null;
    private static readLocalState;
    private static isChromiumProfileDir;
    private static findProfileDirByName;
    /** Parse an INI file into sections of key/value pairs (keys keep their case). */
    static parseIni(content: string): Array<{
        name: string;
        values: Record<string, string>;
    }>;
    /**
     * Resolve a Firefox/Zen profile from profiles.ini by name, in order of confidence:
     * "default" → the [Install…] section's Default= (what current Firefox and Zen actually open),
     * then a [Profile…] with Default=1; otherwise an exact Name= match, an exact directory
     * name match, and only then a substring of the directory name (e.g. "default-release").
     */
    static parseProfilesIni(content: string, baseDir: string, targetName: string): string | null;
    static prepareProfile(originalPath: string, browser: BrowserType): Promise<ResolvedProfile>;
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
    private static prepareChromiumProfile;
    private static copyIfExists;
    private static prepareFirefoxProfile;
}
