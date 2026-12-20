// What's new (2026-10-26). The app's own changelog (CHANGELOG.md, built in) names the version installed; the shared
// setting whatsNewSeen the last one whose changes were shown. On the library (Comics with Media off), once the settings
// are read, a newer installed version opens WhatsNew.svelte with the changes since then (or, the first time, this
// version's). Shown once for every device; closing it marks it seen. Off (whatsNew false): marked seen quietly, so
// switching it on again doesn't bring a pile of old ones. A new server's first steps mark the version seen (no window
// right after setting up).
import { readChangelog, newerThan, type ChangelogVersion } from './changelog';
import { settings } from './settings.svelte';

/** A section title's version ("1.0.6 - 2026-10-27" -> "1.0.6"; "1.0.3-hotfix - ..." -> "1.0.3-hotfix"). */
const versionOf = (title: string) => title.match(/^v?(\d+\.\d+\.\d+(?:-hotfix)?)/)?.[1] ?? '';

/** The released versions in the built-in changelog, newest first. */
async function released(): Promise<ChangelogVersion[]> {
  const md = (await import('../../../CHANGELOG.md?raw')).default;
  return readChangelog(md).filter((v) => versionOf(v.title));
}

declare const __VITRINE_RELEASE__: string;

class WhatsNew {
  /** The versions shown in the window (null: closed). */
  shown = $state<ChangelogVersion[] | null>(null);
  private latest = '';
  private checked = false;

  /** Opens the window if the installed version's changes haven't been shown (once per page load). */
  async check() {
    if (this.checked) return;
    this.checked = true;
    await settings.whenSynced(5000);
    if (!settings.isSynced) return void (this.checked = false); // (offline: the next time)
    this.latest = __VITRINE_RELEASE__;
    if (!this.latest) return;
    const seen = settings.whatsNewSeen;
    if (seen === this.latest) return;
    if (!settings.whatsNew) return void (settings.whatsNewSeen = this.latest);
    const all = await released().catch(() => []);
    if (!all.length) return void (this.checked = false);
    const fresh = seen ? newerThan(all, seen) : all.slice(0, 1);
    if (!fresh.length) return void (settings.whatsNewSeen = this.latest); // (off, or gone back)
    this.shown = fresh.slice(0, 5);
  }

  /** Closed: seen (and, ticked, never again - Settings > Updates switches it back on). */
  close(dontShow: boolean) {
    this.shown = null;
    settings.whatsNewSeen = this.latest;
    if (dontShow) settings.whatsNew = false;
  }

  /** The installed version counts as seen (the first steps just finished: nothing new to tell). */
  async markSeen() {
    this.checked = true; // (no window this time)
    if (__VITRINE_RELEASE__) settings.whatsNewSeen = __VITRINE_RELEASE__;
  }
}

export const whatsNew = new WhatsNew();
