package download

import (
	"context"
	"errors"
	"testing"
	"time"
)

func listRetries(e *env) []RetryJob {
	r, _ := e.dl.Retries()
	return r
}

// More failed posts than are listed: all counted by reason, and a reason's Retry all and Dismiss all reach every one
// of them - not just those listed (a batch done, the next took its place: it looked as if nothing had happened).
func TestFailedBeyondTheList(t *testing.T) {
	e := newEnv(t, 5)
	ctx := context.Background()
	e.dl.Add(ctx, "fake", "common", 0)
	e.dl.RunQueue(ctx, "fake")
	st := e.dl.Site("fake")
	fail := func(from, n int64, why string) {
		t.Helper()
		tx, err := e.dl.db.W.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		for id := from; id < from+n; id++ {
			if err := recordSeen(tx, st.ID, id, nil, Failed, errors.New(why), "common", id); err != nil {
				t.Fatal(err)
			}
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	const full = "store: open /files/tmp/put-404: no space left on device"
	fail(1000, 10, "HTTP 404 Not Found") // (older than the many: listed all the same)
	fail(2000, 350, full)
	posts, counts, err := e.dl.FailedPosts(ctx)
	if err != nil || counts["space"] != 350 || counts["notFound"] != 10 || len(posts) != failedListed+10 || posts[0].Post != 2349 || posts[0].Reason != "space" {
		t.Fatalf("%d listed, %v, %v", len(posts), counts, err)
	}
	// Dismiss all of a reason, as the page saw it: every one, but not one that failed since.
	fail(3000, 1, full)
	if n, err := e.dl.DismissReason(ctx, "space", 2349); n != 350 || err != nil {
		t.Fatalf("dismissed %d, %v", n, err)
	}
	if _, counts, _ = e.dl.FailedPosts(ctx); counts["space"] != 1 || counts["notFound"] != 10 {
		t.Fatalf("after dismissing: %v", counts)
	}
	// Retry all: every one goes in the line, and off the failed list meanwhile.
	fail(2000, 150, full)
	if n, err := e.dl.RetryReason(ctx, "space", 0); n != 151 || err != nil {
		t.Fatalf("retrying %d, %v", n, err)
	}
	if _, counts, _ = e.dl.FailedPosts(ctx); counts["space"] != 0 {
		t.Fatalf("being tried again, yet listed: %v", counts)
	}
	if _, more := e.dl.Retries(); more["fake"] > 151-retriesListed {
		t.Fatalf("%v more", more)
	}
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		done := 0
		for _, r := range listRetries(e) {
			if r.Finished != 0 {
				done++
			}
		}
		if done == 151 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d of 151 done", done)
		}
	}
	if _, counts, _ = e.dl.FailedPosts(ctx); counts["space"] != 0 || counts["notFound"] != 10 {
		t.Fatalf("after retrying: %v", counts)
	}
}
