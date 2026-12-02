package download

import (
	"context"
	"fmt"
	"io/fs"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/usevitrine/vitrine/internal/diskfree"
)

// A full disk pauses the downloads, not the posts: nothing goes to Failed files, the search stays running and carries
// on from where it stopped once there's space again - by itself, told once each way. A retry pressed meanwhile waits
// for the space too, then goes through.
func TestDiskFullWaits(t *testing.T) {
	e := newEnv(t, 5)
	ctx := context.Background()
	advance := e.clock()
	e.dl.diskPoll = time.Millisecond
	e.dl.fileWaits = []time.Duration{time.Millisecond, time.Millisecond}
	e.dl.Site("fake").Client.SetTooManyWait(time.Millisecond)
	var full atomic.Bool
	var writes atomic.Int32
	dir := t.TempDir()
	e.dl.writeErr = func() error {
		if !full.Load() {
			return nil
		}
		writes.Add(1)
		return fmt.Errorf("store: %w", &fs.PathError{Op: "open", Path: dir + "/tmp/put-1", Err: diskfree.ErrFull})
	}
	e.dl.freeSpace = func(string) (uint64, error) {
		if full.Load() {
			return 10 << 20, nil
		}
		return 50 << 30, nil
	}
	var mu sync.Mutex
	var got []Event
	e.dl.OnEvent = func(ev Event) { mu.Lock(); got = append(got, ev); mu.Unlock() }
	take := func() []Event { mu.Lock(); defer mu.Unlock(); g := got; got = nil; return g }

	// Full from the start: the first post stops there - not failed, not tried file after file.
	full.Store(true)
	id, _ := e.dl.Add(ctx, "fake", "common", 0)
	e.dl.RunQueue(ctx, "fake")
	s, _ := e.dl.Get(ctx, id)
	if s.State != StateRunning || s.Handled != 0 {
		t.Fatalf("while full: %+v", s)
	}
	if failed, _, _ := e.dl.FailedPosts(ctx); len(failed) != 0 {
		t.Fatalf("failed posts while full: %+v", failed)
	}
	if n := writes.Load(); n > 1+int32(len(e.dl.fileWaits)) {
		t.Fatalf("%d writes: posts kept starting on a full disk", n)
	}
	if ev := take(); len(ev) != 1 || ev[0].Kind != EventDisk || !ev[0].First || ev[0].Error == "" {
		t.Fatalf("told: %+v", ev)
	}
	df := e.dl.DiskFull()
	if df == nil || df.Path != dir || df.Free != 10<<20 || df.Need != diskSpare {
		t.Fatalf("disk full: %+v", df)
	}
	// Still full: the queue starts nothing (and nobody is told again).
	advance(time.Minute)
	writes.Store(0)
	e.dl.RunQueue(ctx, "fake")
	if n := writes.Load(); n != 0 {
		t.Fatalf("%d writes while still full", n)
	}
	if ev := take(); len(ev) != 0 {
		t.Fatalf("told again: %+v", ev)
	}

	// Space again: it carries on from where it stopped and finishes; told it's over.
	full.Store(false)
	advance(time.Minute)
	e.dl.RunQueue(ctx, "fake")
	if s, _ = e.dl.Get(ctx, id); s.State != StateDone || s.Downloaded != 5 {
		t.Fatalf("after space came back: %+v", s)
	}
	if e.dl.DiskFull() != nil {
		t.Fatal("still waiting for space")
	}
	if ev := take(); len(ev) < 1 || ev[0].Kind != EventDisk || ev[0].First {
		t.Fatalf("told it's over: %+v", ev)
	}
}

// A retry meeting a full disk waits for space (listed as waiting), then goes through - not failed for it.
func TestDiskFullRetryWaits(t *testing.T) {
	e := newEnv(t, 5)
	ctx := context.Background()
	advance := e.clock()
	e.dl.diskPoll = time.Millisecond
	e.dl.fileWaits = []time.Duration{time.Millisecond, time.Millisecond}
	e.dl.Site("fake").Client.SetTooManyWait(time.Millisecond)
	e.fb.mu.Lock()
	e.fb.flaky[2] = 3
	e.fb.mu.Unlock()
	e.dl.Add(ctx, "fake", "common", 0)
	e.dl.RunQueue(ctx, "fake")
	var full atomic.Bool
	full.Store(true)
	dir := t.TempDir()
	e.dl.writeErr = func() error {
		if full.Load() {
			return &fs.PathError{Op: "open", Path: dir + "/put-1", Err: diskfree.ErrFull}
		}
		return nil
	}
	e.dl.freeSpace = func(string) (uint64, error) {
		if full.Load() {
			return 0, nil
		}
		return 50 << 30, nil
	}
	if err := e.dl.StartRetry(ctx, "fake", 2); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		if r := listRetries(e); len(r) == 1 && r[0].Waiting && e.dl.DiskFull() != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not waiting for space: %+v %+v %d", listRetries(e), e.dl.DiskFull(), e.fb.fileHits[2])
		}
		time.Sleep(5 * time.Millisecond)
	}
	full.Store(false)
	advance(time.Minute) // (the free space looked at again)
	for {
		if r := listRetries(e); len(r) == 1 && r[0].Finished != 0 {
			if r[0].Outcome != "downloaded" || r[0].Waiting {
				t.Fatalf("result: %+v", r[0])
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not finished: %+v", listRetries(e))
		}
		time.Sleep(5 * time.Millisecond)
	}
}
