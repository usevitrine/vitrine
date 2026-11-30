package server

import (
	"fmt"
	"io"
	"log/slog"
	"slices"
	"testing"

	"github.com/usevitrine/vitrine/internal/download"
	"github.com/usevitrine/vitrine/internal/library"
)

// The bell's notices are kept over a restart: a new server (the same library) lists them, under the same boot and
// IDs (a page doesn't take them for new ones), and numbers on from the last; only the last NoticesKept stay.
func TestNoticesKeptOverRestart(t *testing.T) {
	e := newEnv(t)
	e.loginAs("me", "a long password")
	e.h.Notice(download.Event{Kind: download.EventPaused, Site: "safebooru.org", Error: "503"})
	e.h.Notice(download.Event{Kind: download.EventNewFiles, Site: "safebooru.org", Query: "blue_sky", New: 3, Subscription: true})
	var before struct {
		Boot    string           `json:"boot"`
		Notices []library.Notice `json:"notices"`
	}
	e.call("GET", "/api/notices", nil, &before)
	if len(before.Notices) != 2 || before.Boot == "" {
		t.Fatalf("before: %+v", before)
	}

	again := newNotices(e.lib, slog.New(slog.NewTextHandler(io.Discard, nil))) // (what a restarted server starts with)
	if again.boot != before.Boot {
		t.Fatalf("boot changed over a restart: %q -> %q", before.Boot, again.boot)
	}
	got := again.after(0)
	if len(got) != 2 || got[0] != before.Notices[0] || got[1] != before.Notices[1] || got[1].Query != "blue_sky" || got[1].New != 3 {
		t.Fatalf("after a restart: %+v, want %+v", got, before.Notices)
	}
	again.add(download.Event{Kind: download.EventDone, Site: "safebooru.org"})
	if l := again.after(0); l[2].ID != got[1].ID+1 {
		t.Fatalf("numbering: %+v", l)
	}
	for range library.NoticesKept + 5 {
		again.add(download.Event{Kind: download.EventDone, Site: "safebooru.org"})
	}
	if kept, _ := e.lib.Notices(t.Context()); len(kept) != library.NoticesKept || len(again.after(0)) != library.NoticesKept {
		t.Fatalf("kept %d / %d, want %d", len(kept), len(again.after(0)), library.NoticesKept)
	}
}

// One row per thing (2026-11-30): a subscription's new files grow one unread notice (the newest, its count the sum),
// a site's going down and coming back is one notice (its latest); read ones and other subscriptions stay.
func TestNoticesReplaceRepeats(t *testing.T) {
	n := newNotices(nil, nil)
	newFiles := func(sub int64, k int) download.Event {
		return download.Event{Kind: download.EventNewFiles, Site: "safebooru.org", Query: "q", New: k, Subscription: true, SubID: sub}
	}
	n.add(newFiles(1, 3))
	n.mark(n.last(), false) // (read)
	n.add(newFiles(1, 2))
	n.add(newFiles(2, 5))
	n.add(newFiles(1, 4))
	n.add(download.Event{Kind: download.EventPaused, Site: "safebooru.org"})
	n.add(download.Event{Kind: download.EventBack, Site: "safebooru.org"})
	n.add(download.Event{Kind: download.EventPaused, Site: "example.org"})
	var got []string
	for _, x := range n.after(0) {
		got = append(got, fmt.Sprintf("%s:%d:%s:%d", x.Kind, x.SubID, x.Site, x.New))
	}
	want := []string{"new:1:safebooru.org:3", "new:2:safebooru.org:5", "new:1:safebooru.org:6", "back:0:safebooru.org:0", "paused:0:example.org:0"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
	if n.forgot() == 0 {
		t.Fatal("open pages weren't told to read the list again")
	}
}
