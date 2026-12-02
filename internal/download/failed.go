package download

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/usevitrine/vitrine/internal/diskfree"
	"github.com/usevitrine/vitrine/internal/plugin"
)

// recordSeen writes a post's outcome (a failed one with why, and the search
// that met it).
func recordSeen(tx *sql.Tx, siteID uint32, postID int64, file any, outcome int, postErr error, query string, now int64) error {
	var errText any
	if outcome == Failed && postErr != nil {
		errText = postErr.Error()
	}
	var q any
	if query != "" {
		q = query
	}
	_, err := tx.Exec(`
		INSERT INTO seen_posts (site_id, post_id, file_id, outcome, seen_at, error, query) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (site_id, post_id) DO UPDATE SET file_id = coalesce(excluded.file_id, file_id),
			outcome = excluded.outcome, seen_at = excluded.seen_at, error = excluded.error,
			query = coalesce(excluded.query, query)`,
		siteID, postID, file, outcome, now, errText, q)
	return err
}

// FailedPost is a post whose file couldn't be brought in.
type FailedPost struct {
	Site  string `json:"site"`
	Post  int64  `json:"post,string"`     // as text: some sites' IDs (Mastodon's) are too big for a JavaScript number
	URL   string `json:"url,omitempty"`   // the post on its site
	Query string `json:"query,omitempty"` // the search that met it
	Error string `json:"error,omitempty"`
	At    int64  `json:"at"` // when (Unix ms)
	// Why, in kinds (FailedReason): the Downloads page groups by it.
	Reason string `json:"reason"`
}

// failedListed is how many failed posts of each reason are listed; the counts are of all of them.
const failedListed = 100

// The kinds of failure, from the error's words (the first that matches).
var failedReasons = []struct {
	reason string
	words  *regexp.Regexp
}{
	{"space", regexp.MustCompile(`(?i)no space left|disk quota exceeded|not enough space on the disk|disk is full`)},
	{"notFound", regexp.MustCompile(`(?i)\b(404|410)\b|not found|no longer|gone from|was deleted|removed`)},
	{"blocked", regexp.MustCompile(`(?i)cloudflare|\b(401|403|429)\b|forbidden|too many|captcha|rate.?limit|denied|login`)},
	{"connection", regexp.MustCompile(`(?i)timeout|timed out|deadline|connection|reset|refused|\beof\b|tls|no such host|dns|unreachable|\b5\d\d\b|i/o|network|broken pipe`)},
	{"file", regexp.MustCompile(`(?i)size|checksum|md5|hash|decode|corrupt|damaged|unsupported|probe|ffmpeg|vips|truncated|empty file`)},
}

// FailedReason sorts a failed post's error into a kind: space, notFound, blocked, connection, file or other.
func FailedReason(err string) string {
	for _, r := range failedReasons {
		if r.words.MatchString(err) {
			return r.reason
		}
	}
	return "other"
}

// FailedPosts lists the failed posts, newest first - the newest failedListed of each reason - and counts them all by
// reason (2026-12-02: the newest 500 were all the page knew of; after a full disk with thousands failed, Retry all and
// Dismiss all did 500, the next 500 took their place, and it looked as if nothing had happened). Those being tried
// again aren't among them.
func (d *Downloader) FailedPosts(ctx context.Context) ([]FailedPost, map[string]int, error) {
	counts := map[string]int{}
	var out []FailedPost
	all := d.all()
	err := d.eachFailed(ctx, 0, func(f FailedPost) {
		counts[f.Reason]++
		if counts[f.Reason] > failedListed {
			return
		}
		if st := all[f.Site]; st != nil {
			f.URL = st.Client.Manifest().Post(f.Post)
		}
		out = append(out, f)
	})
	return out, counts, err
}

// eachFailed goes through the failed posts not being tried again, newest first (until: only those that failed by
// then, Unix ms; 0: all).
func (d *Downloader) eachFailed(ctx context.Context, until int64, fn func(FailedPost)) error {
	retrying := map[string]bool{}
	d.mu.Lock()
	for k, j := range d.retryJobs {
		if j.Finished == 0 {
			retrying[k] = true
		}
	}
	d.mu.Unlock()
	// (outcome 4 is Failed, written out: its partial index)
	rows, err := d.db.R.QueryContext(ctx, `SELECT s.name, p.post_id, coalesce(p.query, ''), coalesce(p.error, ''), p.seen_at
		FROM seen_posts p JOIN sites s ON s.id = p.site_id WHERE p.outcome = 4 AND (? = 0 OR p.seen_at <= ?)
		ORDER BY p.seen_at DESC`, until, until)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var f FailedPost
		if err := rows.Scan(&f.Site, &f.Post, &f.Query, &f.Error, &f.At); err != nil {
			return err
		}
		if retrying[failedKey(f.Site, f.Post)] {
			continue
		}
		f.Reason = FailedReason(f.Error)
		fn(f)
	}
	return rows.Err()
}

// AllFailed stands for every reason (RetryReason, DismissReason).
const AllFailed = "all"

// failedOf is every failed post of a reason, listed or not.
func (d *Downloader) failedOf(ctx context.Context, reason string, until int64) ([]FailedPost, error) {
	var out []FailedPost
	err := d.eachFailed(ctx, until, func(f FailedPost) {
		if reason == AllFailed || f.Reason == reason {
			out = append(out, f)
		}
	})
	return out, err
}

// RetryReason tries every failed post of a reason again in the background (until: those that failed by then, what the
// page had seen; 0: all). It returns how many.
func (d *Downloader) RetryReason(ctx context.Context, reason string, until int64) (int, error) {
	list, err := d.failedOf(ctx, reason, until)
	if err != nil {
		return 0, err
	}
	n := 0
	all := d.all()
	for _, f := range list {
		if all[f.Site] != nil { // (a removed site's stay listed)
			d.queueRetry(f.Site, f.Post, f.Query)
			n++
		}
	}
	d.Changed()
	return n, nil
}

// DismissReason takes every failed post of a reason off the list (see DismissFailed).
func (d *Downloader) DismissReason(ctx context.Context, reason string, until int64) (int, error) {
	list, err := d.failedOf(ctx, reason, until)
	if err != nil {
		return 0, err
	}
	posts := make([]PostRef, len(list))
	for i, f := range list {
		posts[i] = PostRef{Site: f.Site, Post: f.Post}
	}
	return d.DismissFailed(ctx, posts)
}

// PostRef names a post on a site.
type PostRef struct {
	Site string `json:"site"`
	Post int64  `json:"post,string"`
}

// DismissFailed takes failed posts off the list: forgotten, as if never met (a later search that meets one tries it
// again). It returns how many went.
func (d *Downloader) DismissFailed(ctx context.Context, posts []PostRef) (int, error) {
	tx, err := d.db.W.BeginTx(ctx, nil) // (one for all: it can be thousands)
	if err != nil {
		return 0, fmt.Errorf("download: %w", err)
	}
	defer tx.Rollback()
	n := 0
	for _, p := range posts {
		res, err := tx.ExecContext(ctx, `DELETE FROM seen_posts WHERE outcome = ? AND post_id = ?
			AND site_id = (SELECT id FROM sites WHERE name = ?)`, Failed, p.Post, p.Site)
		if err != nil {
			return 0, fmt.Errorf("download: %w", err)
		}
		k, _ := res.RowsAffected()
		n += int(k)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("download: %w", err)
	}
	if n > 0 {
		d.Changed()
	}
	return n, nil
}

// ErrNotFailed means the post isn't a failed one (any more).
var ErrNotFailed = errors.New("that post didn't fail")

// RetryPost tries a failed post again now (looked up on its site, then like
// any post of a search) and returns how it went: "downloaded", "already",
// "failed" (with the error), "skipped" (gone from the site), ...
func (d *Downloader) RetryPost(ctx context.Context, site string, post int64) (string, error) {
	// One at a time per post: pressed again while it runs, it waits for that one (four presses fetched the
	// file four times at once).
	key := failedKey(site, post)
	d.mu.Lock()
	if d.retrying == nil {
		d.retrying = map[string]*retryCall{}
	}
	if c, ok := d.retrying[key]; ok {
		d.mu.Unlock()
		select {
		case <-c.done:
			return c.result, c.err
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	c := &retryCall{done: make(chan struct{})}
	d.retrying[key] = c
	d.mu.Unlock()
	c.result, c.err = d.retryPost(ctx, site, post)
	d.mu.Lock()
	delete(d.retrying, key)
	d.mu.Unlock()
	close(c.done)
	return c.result, c.err
}

type retryCall struct {
	done   chan struct{}
	result string
	err    error
}

func (d *Downloader) retryPost(ctx context.Context, site string, post int64) (result string, err error) {
	began := d.now()
	d.log.Debug("retry post", "site", site, "post", post)
	defer func() {
		d.log.Info("retried post", "site", site, "post", post, "outcome", result, "took", d.now().Sub(began).Round(time.Millisecond), "err", err)
	}()
	st, ok := d.all()[site]
	if !ok {
		return "", fmt.Errorf("%w: %q", ErrUnknownSite, site)
	}
	var prev int
	var query sql.NullString // (the search that met it: the file is "found by" it, as from the search)
	if err := d.db.R.QueryRowContext(ctx, "SELECT outcome, query FROM seen_posts WHERE site_id = ? AND post_id = ?", st.ID, post).Scan(&prev, &query); err != nil || prev != Failed {
		return "", ErrNotFailed
	}
	var outcome int
	bl, err := d.lib.Blacklist(ctx)
	if err != nil {
		return "", err
	}
	rules, err := d.lib.DownloadRules(ctx)
	if err != nil {
		return "", err
	}
	p, err := st.Engine.Lookup(ctx, post)
	if err == nil {
		d.dated(ctx, st, p)
	}
	var fileID uint32
	switch {
	case err != nil:
		outcome = Failed
	case p == nil:
		outcome = Skipped // gone from the site
	default:
		// (someone waits for it: not behind a running search's files)
		// (its bytes show like a search's file, under its site; nothing waits behind a running search)
		f := &fileProgress{post: post, site: site}
		f.total.Store(-1)
		tctx := context.WithValue(plugin.Urgent(ctx), progressKey{}, f)
		outcome, fileID, err = d.handle(tctx, st, *p, bl, rules, true)
		d.noteDiskFull(err) // (the downloads wait for space: diskfull.go)
		d.live.mu.Lock()
		delete(d.live.files, f)
		d.live.mu.Unlock()
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	tx, terr := d.db.W.Begin()
	if terr != nil {
		return "", terr
	}
	defer tx.Rollback()
	var file any
	if fileID != 0 {
		file = fileID
	}
	if terr := recordSeen(tx, st.ID, post, file, outcome, err, "", d.now().UnixMilli()); terr != nil {
		return "", terr
	}
	var foundBy int64 // (the subscription that downloaded it: system:found_by=, once committed)
	now := d.now().UnixMilli()
	if q := strings.TrimSpace(query.String); fileID != 0 && q != "" && (outcome == Downloaded || outcome == Already) {
		var sub any
		var id int64
		if tx.QueryRow("SELECT id FROM subscriptions WHERE site_id = ? AND query = ?", st.ID, q).Scan(&id) == nil {
			sub = id
			if outcome == Downloaded {
				foundBy = id
			}
		}
		if _, terr := tx.Exec(`INSERT INTO file_sources (file_id, site_id, query, subscription_id, downloaded, first_at)
			VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, fileID, st.ID, q, sub, outcome == Downloaded, now); terr != nil {
			return "", terr
		}
	}
	if terr := tx.Commit(); terr != nil {
		return "", terr
	}
	if foundBy != 0 {
		d.lib.Index().AddFoundBy(fileID, uint32(foundBy))
		d.foundChanged(foundBy, now)
	}
	d.Changed()
	name := outcomeNames[outcome]
	if outcome == Failed && err != nil {
		return name, err
	}
	return name, nil
}

var outcomeNames = map[int]string{
	Downloaded: "downloaded", Already: "already", Deleted: "deleted", Failed: "failed", Skipped: "skipped",
	Blacklisted: "blacklisted", TooBig: "too big", TooOld: "too old",
}

// dated fills in a looked-up post's upload time when the lookup didn't bring one (rule34's answer for one post has
// none; its search's does): the site's search for that post. Only gelbooru-style sites (their search takes id:N);
// on an error it stays unknown.
func (d *Downloader) dated(ctx context.Context, st *Site, p *plugin.Post) {
	if p == nil || !p.Posted.IsZero() || st.Client.Manifest().Engine != "gelbooru-v02" {
		return
	}
	page, err := st.Engine.Search(ctx, "id:"+strconv.FormatInt(p.ID, 10), 0)
	if err != nil {
		return
	}
	for _, q := range page.Posts {
		if q.ID == p.ID && !q.Posted.IsZero() {
			p.Posted = q.Posted
			return
		}
	}
}

// RetryJob is a failed post being tried again in the background - or just tried (kept a few minutes, for its
// result).
type RetryJob struct {
	Site     string `json:"site"`
	Post     int64  `json:"post,string"`
	Query    string `json:"query,omitempty"`
	Started  int64  `json:"started"`
	Finished int64  `json:"finished,omitempty"`
	Outcome  string `json:"outcome,omitempty"` // once finished: as RetryPost's
	Error    string `json:"error,omitempty"`
	Waiting  bool   `json:"waiting,omitempty"` // behind its site's other retries (see retryAtOnce)
	seq      int64  // the order pressed
}

func failedKey(site string, post int64) string { return site + "/" + strconv.FormatInt(post, 10) }

// retryKept is how long a finished retry stays listed.
const retryKept = 5 * time.Minute

// retryAtOnce is how many retries of one site run at once; the others wait their turn, in the order they were pressed
// (2026-12-02). A Retry all of 500 posts had started them all together: each needs a request or two to the site,
// which allows about one a second, so they all took turns at those and nearly none finished for half an hour - the
// retries looked stuck.
const retryAtOnce = 3

// retriesListed is how many of a site's waiting retries are listed (a Retry all can be thousands); the rest are a count.
const retriesListed = 20

// StartRetry tries a failed post again in the background (once: already being tried, nothing more starts).
// The queue's watchers hear when it starts and ends; Retries lists it.
func (d *Downloader) StartRetry(ctx context.Context, site string, post int64) error {
	st, ok := d.all()[site]
	if !ok {
		return fmt.Errorf("%w: %q", ErrUnknownSite, site)
	}
	var prev int
	var query sql.NullString
	if err := d.db.R.QueryRowContext(ctx, "SELECT outcome, query FROM seen_posts WHERE site_id = ? AND post_id = ?", st.ID, post).Scan(&prev, &query); err != nil || prev != Failed {
		return ErrNotFailed
	}
	d.queueRetry(site, post, query.String)
	d.Changed()
	return nil
}

// queueRetry puts a failed post in its site's line of retries (once), worked by up to retryAtOnce at a time.
func (d *Downloader) queueRetry(site string, post int64, query string) {
	key := failedKey(site, post)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.retryJobs == nil {
		d.retryJobs, d.retryLine, d.retryWorkers = map[string]*RetryJob{}, map[string][]*RetryJob{}, map[string]int{}
	}
	if j := d.retryJobs[key]; j != nil && j.Finished == 0 {
		return
	}
	d.retrySeq++
	job := &RetryJob{Site: site, Post: post, Query: query, Started: d.now().UnixMilli(), Waiting: true, seq: d.retrySeq}
	d.retryJobs[key] = job
	d.retryLine[site] = append(d.retryLine[site], job)
	if d.retryWorkers[site] < retryAtOnce {
		d.retryWorkers[site]++
		run := d.runCtx
		if run == nil {
			run = context.Background()
		}
		go d.retryWorker(run, site)
	}
}

// retryWorker works a site's line of retries until it's empty or ctx ends (Vitrine stopping: those left stay failed).
func (d *Downloader) retryWorker(ctx context.Context, site string) {
	for {
		d.mu.Lock()
		line := d.retryLine[site]
		if len(line) == 0 || ctx.Err() != nil {
			d.retryWorkers[site]--
			d.mu.Unlock()
			return
		}
		job := line[0]
		d.retryLine[site] = line[1:]
		d.mu.Unlock()
		// The disk is full (diskfull.go): it waits for space - pressed then, or meeting it on the way.
		var outcome string
		var err error
		for {
			if err = d.waitDisk(ctx, job); err != nil {
				break
			}
			outcome, err = d.RetryPost(ctx, site, job.Post)
			if !diskfree.IsFull(err) {
				break
			}
		}
		d.mu.Lock()
		job.Waiting = false
		job.Finished, job.Outcome = d.now().UnixMilli(), outcome
		if err != nil {
			job.Error = err.Error()
			if job.Outcome == "" {
				job.Outcome = "failed"
			}
		}
		d.mu.Unlock()
		d.Changed()
	}
}

// waitDisk holds a retry while the disk is full (listed as waiting), then marks it running.
func (d *Downloader) waitDisk(ctx context.Context, job *RetryJob) error {
	for d.diskWaiting() {
		d.mu.Lock()
		job.Waiting = true
		d.mu.Unlock()
		select {
		case <-time.After(d.diskPoll):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	d.mu.Lock()
	was := job.Waiting
	job.Waiting = false
	d.mu.Unlock()
	if was {
		d.Changed()
	}
	return nil
}

// Retries lists the failed posts being tried again, and those tried in the last few minutes, in the order pressed - of
// each site's waiting ones the first retriesListed; more: how many wait besides, by site.
func (d *Downloader) Retries() (out []RetryJob, more map[string]int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	cut := d.now().Add(-retryKept).UnixMilli()
	out, more = []RetryJob{}, map[string]int{}
	left := map[*RetryJob]bool{} // not listed
	for site, line := range d.retryLine {
		if len(line) > retriesListed {
			more[site] = len(line) - retriesListed
			for _, j := range line[retriesListed:] {
				left[j] = true
			}
		}
	}
	for k, j := range d.retryJobs {
		if j.Finished != 0 && j.Finished < cut {
			delete(d.retryJobs, k)
			continue
		}
		if !left[j] {
			out = append(out, *j)
		}
	}
	slices.SortFunc(out, func(a, b RetryJob) int { return cmp.Compare(a.seq, b.seq) })
	return out, more
}
