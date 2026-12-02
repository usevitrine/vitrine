# When sites misbehave

Cloudflare and FlareSolverr, stalled and trickling downloads, files checked against the md5 the site gave, the automatic pause of a site that stops answering, and the downloads waiting on a full disk.

## Cloudflare and FlareSolverr (2026-10-16)
- Every site request goes through `plugin.Client.getWith`. A reply that is a Cloudflare challenge (403/503 with
  `cf-mitigated: challenge`, or `Server: cloudflare` and a challenge page - `cf-chl` markup or a "Just a moment" title;
  not Cloudflare's challenge-platform script alone, which it puts in a site's own error pages too: a site down behind
  Cloudflare is an error saying its page's title, e.g. "answered 503 Service Unavailable (its page says: Temporarily
  down)", 2026-10-21) is passed with **FlareSolverr** when its
  address is set (Settings > Sites > Cloudflare; stored as the setting `flaresolverrURL`, applied at once and at start):
  `plugin.Solver` asks FlareSolverr (`POST /v1 request.get`, one visit per host at a time, others wait for it) and keeps
  the clearance (cookies + the browser's User-Agent, which must go together) per cookie domain until `cf_clearance`
  expires (30 min without a date). The request is sent again with it; later requests carry it from the start.
- FlareSolverr visits the URL **without credentials** (the clearance is for the whole site). If the site still refuses
  cleared requests (it checks more than cookies), a page request uses the page FlareSolverr's browser got (only when
  that was the same URL); otherwise a clear error. Files never go through FlareSolverr.
- **A JSON API through the browser's page (2026-11-18)**: aibooru.online, through the VPN, challenges Vitrine's cleared
  requests while FlareSolverr's browser is let through, so its API replies come from the browser's page - which for a
  JSON address is Chrome's own viewer page (`<html><head><meta name="color-scheme" content="light dark">...<pre>`).
  `browserText` unwraps the `<pre>` (HTML-unescaped) so the engine reads the JSON; any other page is left as it is.
- Without FlareSolverr a challenge is `CloudflareError` ("blocked by Cloudflare - set up FlareSolverr in Settings >
  Sites"). FlareSolverr must reach sites from the same IP as Vitrine (behind a VPN: share its network namespace).
- While a clearance is in use, requests carry the browser's User-Agent instead of Vitrine's (Cloudflare ties the
  clearance to it).
- **Login forms (`Client.PostForm`, 2026-11-12)**: from that exit Cloudflare checked every page but not the login form,
  which answered with a redirect; the client followed it as a page request with its own User-Agent and no clearance, got
  the challenge, and a login that worked read as failed (the Settings test always: a new client, no clearance yet). Now
  a form's redirect is never followed - it is the reply (nil body, no error; the session cookie it set is in the jar,
  and the engine decides by it); a form Cloudflare challenges itself is sent again once with a clearance FlareSolverr
  got for the form's address (never its values); still refused: `CloudflareError` (e-hentai: its "Cloudflare" error).
  Forms are logged like page requests (debug: host and path, status, time). Test: `TestShimmieLoginBehindCloudflare`.
- **Every request meets the check the same way (2026-11-12)**: page requests in `getOnce`, posts in `Client.postPassing`
  - a login form (Shimmie2,
  Gelbooru 0.2 HTML, e-hentai) and e-hentai's API calls (`PostJSON`). The other logins are page requests already: API
  keys in the query (Gelbooru, Danbooru), a bearer token (Mastodon), e-hentai's pasted cookies. Test: `TestCloudflarePosts`.

## Stalls and logs (2026-10-20)
- A file download with no data for a minute (no answer, or a stall mid-file) is given up (`plugin.ErrStalled`; tried
  again like any connection trouble): a hung connection used to hold its download slot - and a manual Retry - for good.
- The log file (DataDir/logs, two files of 16 MB) takes debug detail whatever the terminal's level: each search's
  start (resumed or not) and end, each page (posts, total, time), each post (outcome, file, time, error), each file
  attempt (bytes, time, error), each site request (host and path - never the query - status, time), manual retries,
  thumbnail batches. Every web request is logged only with VITRINE_LOG_LEVEL=debug (it's every thumbnail too).

## A connection far below the site's usual speed (2026-10-25)
A subscription's first check went at 112 KB/s, where rule34.xxx usually gives several dozen megabytes per second.
Measured: rule34's videos come from one server (api-cdn-mp4, not behind its CDN; its pictures are), ~11 ms from a home
line but ~280 ms through the VPN (exit in another continent); through it, fresh connections to the same video were a
lottery - 31 MB/s, 270 KB/s, 130 KB/s - while direct ones gave ~95 MB/s every time (a long path: a lost packet early
leaves a TCP connection crawling). One crawled at ~130 KB/s for 3.5 min until the server cut it, then the rest came in 3
s on a fresh connection. The trickle rule (256 KB in 20 s) never caught it.
- Each site's usual speed (`Client.rate`: a running average of files over 4 MB that came in one go); a file connection
  that brings less than a tenth of it (at most 2 MB/s) in a fileIdle (20 s) is given up and carried on from where it
  stopped on a fresh connection (`slowMin`, `relativeKey`) - a re-roll of the lottery. Held to that 3 times per file at
  most (`slowResumes`): slow on fresh connections too, it's the line (or a busy one), and only fileMin holds. Such a
  file counts towards the usual speed too (the line itself got slower: the usual speed follows it down, so a slow line
  isn't held to its old speed file after file; otherwise a slow line would keep dropping connections). On a slow line
  the usual speed is its own: only a connection far below what that line gets is re-rolled. Test:
  `TestFileTrickleRelative`.

## Files checked against the site's md5 (2026-10-25)
The md5 Vitrine calculates is compared with the one the site gave. The store hashes every file as it writes it (SHA-256
and md5); a download with the md5 its site listed (`Post.MD5`: the boorus' APIs, the HTML engines' thumbnail names) goes
in with `library.ImportChecked` -> `store.PutChecked`, which keeps it only if the md5 matches - before the file is moved
into the store or a row is written; a mismatch leaves nothing and returns `*store.MD5MismatchError`. `fetchFile` then
downloads it again (the usual file retries, `fileWaits`); still wrong after those: the post fails (listed in Failed,
retried later; the error names the md5). If a retry brings the very same bytes as the first wrong one, they're kept with
a warning in the log: the site's md5 is wrong for its file (another version's), and failing would lose the post for good
- corruption doesn't repeat byte for byte. Only the post's main file is checked (an alternative - a webm for a missing
mp4 - has its own md5). Test: `TestFileMD5Checked`. **Checked by two pieces, not a second download (2026-10-28)**:
rule34's older videos often aren't the file their listed md5 names (replaced on the site since: checked by hand - the
file itself, with or without `?<id>`, has another md5), and a big first check met 68 in a few minutes - each downloaded
twice through a slow VPN route. Now a file that came **in one piece over HTTPS, as long as the site said**
(`plugin.slotBody.InOnePiece`: no carrying on from a later request, which could mix two copies; HTTPS lets no byte
change on the way) has two 64 KB pieces asked for again - from its middle and its end (`Client.FileSample`, Range
requests, inside the file's own connection slot: waiting for another deadlocked) - and compared with what came
(`library.ImportVerified` / `store.PutVerified` hand the decision the temp file before it's kept). The same: kept. Any
doubt (different pieces - a broken copy -, no Range support, a file under 128 KB, an error): downloaded again as before.
The warning is logged once per site while Vitrine runs (each file: debug). Test: `TestWrongMD5CheckedByPieces`. **Both
pieces at once (2026-10-28)**: asked for one after the other, they cost two round trips more per such file (~0.2-0.8 s
each through the VPN) while the file held its connection, and most of a rule34 video first check's files were such files
- now the two requests go out together (one round trip).

## A site that stops answering pauses by itself (2026-10-21)
- `plugin.Client` counts each site's **connection failures in a row** (no answer, a 5xx, a Cloudflare block it can't
  pass; any other answer - a 404 too - resets the count; canceled requests don't count - an API request out of its minute
  does (2026-11-03: its own deadline read as "canceled here", so a stalling API neither counted nor got its page asked
  again: the check failed on the first stall)). After `pauseAfter` of them
  (setting, Settings > Sites "When a site stops answering": 3 / 5 (default) / 10 / 20 / never = 0; also
  `vitrine setting pauseAfter <n>`) the site is **paused** (`breaker.go`): its requests fail at once with
  `plugin.ErrPaused` for 2 min, then one request tries again (the others still wait); a failed try pauses it longer
  (5, 10, 20, 30 min, then hourly), an answer ends the pause. Try now (Downloads) ends the wait.
- The downloader treats a paused site as **waiting, not failing**: a search page that got no answer is asked again a
  few times first (3 s, 6 s, ...: a briefly unwell site carries on, a down one pauses on the way; a page out of time is
  asked again even if a file meanwhile reset the count); a search or a
  subscription check on a paused site stays running where it was (resumed once it answers), a post whose file failed
  because of it isn't recorded as failed, the site's worker sleeps until the next try, background work (tag types,
  tag refresh) waits until its next try is due (then the next lookup or refresh is that try). **Tag refreshes still
  queue up** while it's paused: a selection's Refresh tags marks its posts due as always, and one file's Refresh tags
  (details) queues a paused site's post instead of asking (`{found, queued}`); the Tag refresh card shows the site
  Paused; the queue is worked through once it answers. Only connection failures count: a site answering nonsense still fails the search as before.
- **A site's own ban** (2026-11-09, ExHentai: "banned ... for an excessive request rate", with how long): the engine
  pauses the site for that long (`Client.Hold`, `Pause.Kind = "ban"`, kept over restarts: `site_pauses.kind`, migration
  0052), then one request tries as after any pause. The Downloads page says it banned the address and when it carries
  on, with no Try now (asking early can make a ban longer); the bell and push say so too (the paused event's `first`).
  During any pause, browsing's pictures, logins and API posts aren't sent either (`breaker.waiting`), and a post that
  failed because the site paused waits like the rest - before, a gallery's ban failed its search (retried on the
  failed-search waits).
- Told **once each way**: the events `paused` (with the last failure) and `back` - a bell notice and a push
  notification (under the "failed" push setting), not one per try or per subscription. **Only after 30 minutes down
  (2026-11-30)** (`outageQuiet`, `Downloader.outageEvent`): `paused` at the first try after that, `back` only when
  `paused` was told (after a restart, with nothing remembered: when it was down that long); a ban is told at once.
  Sites often stop answering for a few minutes, and each blip had been two notifications - dozens a night. The
  Downloads page shows a
  Paused chip by the site and a line under its queue (why, when it tries again, Try now); its running search shows as
  Waiting. `GET /api/downloads` has `sites_paused` (site -> {since, until, reason, tries}), `GET /api/sites` each
  site's `paused`; `POST /api/sites/{id}/try`.
- The e2e test library sets `pauseAfter` to 0 (its test sites never answer); the pause test turns it on for itself.
- **Kept over restarts** (2026-10-21): each change of a site's pause is saved (`site_pauses`, migration 0032;
  `library.SetSitePause`), and a site's client starts with it (`Client.RestorePause`, also after a plugin update):
  still paused, its next try and its tries as they were - a restart doesn't start the waits over or tell the user
  again. Answering again deletes it.
- **A file removed for good mid-check (2026-10-28)** (the main instance: both first checks failed with "FOREIGN KEY
  constraint failed" while the trash was emptied): a post handled with a file that the trash then removed for good
  is recorded without it (`record` checks the file in its own transaction; no "found by" row) - the check goes on.
  Test: `TestRecordFileRemovedMeanwhile`.

## A full disk pauses the downloads, not the posts (2026-12-02)
The originals' disk filled up overnight: every post whose file hit it failed ("store: open .../tmp/put-N: no space left
on device", each after its file retries) and went to Failed files - over a thousand, to be retried by hand once there
was space. Now (`download/diskfull.go`):
- A write that fails for want of space (`diskfree.IsFull`: ENOSPC or EDQUOT; on Windows ERROR_DISK_FULL /
  ERROR_HANDLE_DISK_FULL) isn't tried again file after file (`mayPass`, nor the post's alternative files), and the post
  isn't recorded: the downloader notes the disk full (`noteDiskFull`: the folder from the error's path, the free space
  there) and every site's downloads wait - a running search stops starting posts and stays running (it carries on from
  that post, like a paused site), `RunQueue` starts nothing, and a retry waits (listed as waiting) and is tried again
  after.
- The free space is looked at again whenever a queue would start (each site's worker, about every minute; the
  Downloads page's poll too; at most every 5 s): with `diskSpare` (1 GB) free they all carry on by themselves - every
  site's queue woken. (No folder in the error: tried again after 10 minutes.)
- Told once each way: the event `disk` (`First`: full, with the write's error; without: space again) - a bell notice
  (kind `disk`, its latest replacing the one before) and a push notification under the "Problems" setting (tag `disk`,
  no path or error in it). `GET /api/downloads` has `disk_full` ({since, path, free, need, reason}) while it waits; the
  Downloads page shows it as a line at the top.
- Posts that failed this way before stay in Failed files (Retry all - a few at a time per site, see
  docs/downloader/downloads-and-subscriptions.md). Tests: `TestDiskFullWaits`, `TestDiskFullRetryWaits`,
  `TestComposeDisk`, e2e "a full disk says so at the top".
