package download

import (
	"context"
	"testing"
	"time"
)

// A site that lists posts from further up once a search has nothing left: the search ends there. (It took the last of
// them as its place and went round and round - its last file, done meanwhile, never recorded.)
func TestPastTheEnd(t *testing.T) {
	// (24 of 25: the fake site never has post 13's file)
	for _, held := range []bool{true, false} {
		e := newEnv(t, 25)
		withConnections(e, 2)
		e.fb.past = []int64{9, 3, 24}
		free := make(chan struct{})
		if held { // (the last file is still coming as the next page is asked for)
			e.fb.hold = map[int64]chan struct{}{1: free}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		id, err := e.dl.Add(ctx, "fake", "common", 0)
		if err != nil {
			t.Fatal(err)
		}
		time.AfterFunc(300*time.Millisecond, func() { close(free) })
		if err := e.dl.RunQueue(ctx, "fake"); err != nil {
			t.Fatal(err)
		}
		s, err := e.dl.Get(context.Background(), id)
		if err != nil || s.State != StateDone || s.Handled != 25 || s.Downloaded != 24 || s.LowID != 1 {
			t.Fatalf("held %v: %+v, %v", held, s, err)
		}
		if e.fb.apiCalls > 6 {
			t.Fatalf("held %v: %d requests for 3 pages", held, e.fb.apiCalls)
		}
	}
}
