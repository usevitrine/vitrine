# Tag refresh

Periodic tag refresh of posts the library has (sites keep editing tags). How it pauses with its site: downloader/reliability.md.

## As built (from step 1, 2026-10-14 on)
- **Tag refresh (built 2026-10-14)** (`internal/download/refresh.go`): every post the library has from a site is read
  again on a schedule and its file gets the site's current tags (with namespaces), links and rating. A post is due a
  quarter of its age after it was last read (`seen_posts.seen_at`, which downloads, searches meeting the post again and
  refreshes all set), clamped to 1 day .. ~6 months; age counts from the upload (or the import). Each site has a
  background loop for it **beside its queue** (2026-10-28: until then it ran only while the queue was empty, days behind
  a first check of 700k posts, with 99 refreshes due on one site), its requests `plugin.Idle`: they take the site's turn
  only when no search or check waits for one (the rate stays the same), after the tag-type lookups, most overdue first,
  6 s between posts (3 s while behind), 15 min pause after an error. One request per post: the engine's `Lookup` uses the JSON API (`id:N`,
  with `tag_info`; an empty reply = the site no longer has the post: its tags stay, `seen_at` moves on). Changed tags
  leave the file's modified time alone (2026-10-21; it used to change, as in Hydrus, and "modified in the last N days"
  filled up with retagged files - see docs/library/search.md). "Refresh tags" in the details panel reads a file's posts
  at once (`POST /api/files/{id}/refresh`); on a selection it makes their posts due now (`POST /api/refresh {ids}`,
  `seen_at = 0`). `GET /api/downloads` has `refresh: [{site, posts, due}]`, shown as a Tag refresh card. Steady state
  for a ~90k-file library: roughly 500-1000 lookups a day.
- **Due posts found 500 at a time (2026-12-02)**: finding the most overdue post reads all of the site's posts - 2 to 3 s
  in a library with 1.6 million from one site (more while busy) - and it was done again before every single refresh: about
  5,400 posts a day were read while 5,000 to 7,000 came due, so the number due only grew. Now `findDue` takes the next
  `refreshBatch` (500) at once; each is checked by its key before it's read (a search or a Refresh tags may have read it
  meanwhile), and posts asked for by hand drop the batch in hand (`refreshAsked`), so they still go first. A full batch
  means the refresh is behind: 3 s between posts instead of 6 (`behindPause`), still a third of a site's one request a
  second at most and only when nothing else waits. Up to ~28,000 a day; that library will need ~24,000 once every old post
  has had its first turn. Test: `TestRefreshBatch`.
