package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/usevitrine/vitrine/internal/download"
	"github.com/usevitrine/vitrine/internal/library"
)

// Notices for the web client's bell: what the downloader wanted to tell the user (new files from a subscription,
// a download finished or failed, a file that got a blacklisted tag, a site that stopped or started answering), the
// last ones kept in meta.db (over restarts) and here. Open pages get each as it comes (the event stream: "notice");
// a page opened later catches up (GET /api/notices). The page words them in its own language and keeps what was
// read. Boot names the run of IDs (it stays the same over restarts: a page tells notices it has seen by it and ID).
// Read and cleared are the same on every device (kept in meta.db: how far, by ID); open pages hear when they change
// (the event stream: "notices-state").

type notices struct {
	lib  *library.Library
	log  *slog.Logger
	mu   sync.Mutex
	boot string
	list []library.Notice
	next int64 // (only when meta.db can't be written: numbered on from the last)
	// read and cleared: how far (notice IDs); marks goes up with each change (the event stream sends it then).
	read, cleared, marks int64
	forgets              int64 // goes up when some are dropped (a wiped site's): pages read the list again
}

func newNotices(lib *library.Library, log *slog.Logger) *notices {
	n := &notices{lib: lib, log: log, boot: "local", next: 1}
	if lib == nil {
		return n
	}
	ctx := context.Background()
	if boot, err := lib.NoticesBoot(ctx); err == nil {
		n.boot = boot
	}
	if read, cleared, err := lib.NoticeMarks(ctx); err == nil {
		n.read, n.cleared = read, cleared
	}
	if list, err := lib.Notices(ctx); err == nil {
		n.list = list
		if len(list) > 0 {
			n.next = list[len(list)-1].ID + 1
		}
	} else if log != nil {
		log.Warn("reading the notices", "err", err)
	}
	return n
}

func (n *notices) add(e download.Event) {
	n.put(library.Notice{At: time.Now().UnixMilli(), Kind: e.Kind, Site: e.Site, Query: e.Query,
		Subscription: e.Subscription, New: e.New, Error: e.Error, Tag: e.Tag, First: e.First, Pages: e.Pages, SearchID: e.SearchID, SubID: e.SubID})
}

func (n *notices) put(x library.Notice) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.replace(&x)
	x.ID = n.next
	if n.lib != nil {
		id, err := n.lib.AddNotice(context.Background(), x)
		if err == nil && id > 0 {
			x.ID = id
		} else if err != nil && n.log != nil {
			n.log.Warn("keeping a notice", "err", err)
		}
	}
	n.next = x.ID + 1
	n.list = append(n.list, x)
	if len(n.list) > library.NoticesKept {
		n.list = n.list[len(n.list)-library.NoticesKept:]
	}
}

// replace takes out the notices a new one stands for (2026-11-30: a night away left the bell full of repeats): a
// subscription's unread new files (added into the new one - one row per subscription, growing, until the bell is
// read), and a site's earlier going down or coming back (one row per site: its latest). Open pages read the list
// again (forgets).
func (n *notices) replace(x *library.Notice) {
	var gone []int64
	for _, o := range n.list {
		switch {
		case o.ID <= n.cleared:
		case x.Kind == download.EventNewFiles && x.SubID > 0 && o.Kind == x.Kind && o.SubID == x.SubID && o.ID > n.read:
			x.New += o.New
			x.Pages += o.Pages
		case (x.Kind == download.EventPaused || x.Kind == download.EventBack) && x.Site != "" && o.Site == x.Site &&
			(o.Kind == download.EventPaused || o.Kind == download.EventBack):
		case x.Kind == download.EventDisk && o.Kind == x.Kind: // (the disk: its latest, full or not)
		default:
			continue
		}
		if o.ID > n.cleared {
			gone = append(gone, o.ID)
		}
	}
	if len(gone) == 0 {
		return
	}
	n.list = slices.DeleteFunc(n.list, func(o library.Notice) bool { return slices.Contains(gone, o.ID) })
	if n.lib != nil {
		if err := n.lib.DeleteNotices(context.Background(), gone); err != nil && n.log != nil {
			n.log.Warn("replacing notices", "err", err)
		}
	}
	n.forgets++
	n.marks++
}

// hasFor is has for one site: a plugin's update, once per plugin and version.
func (n *notices) hasFor(kind, site, query string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, x := range n.list {
		if x.Kind == kind && x.Site == site && x.Query == query {
			return true
		}
	}
	return false
}

// has tells whether a notice of a kind about a query is kept already (cleared or not) - an update's, once per version.
func (n *notices) has(kind, query string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, x := range n.list {
		if x.Kind == kind && x.Query == query {
			return true
		}
	}
	return false
}

// after returns the notices after an ID (0: all of them) - not the cleared ones.
func (n *notices) after(id int64) []library.Notice {
	n.mu.Lock()
	defer n.mu.Unlock()
	out := []library.Notice{}
	for _, x := range n.list {
		if x.ID > max(id, n.cleared) {
			out = append(out, x)
		}
	}
	return out
}

// state is how far they're read and cleared, and the change count.
func (n *notices) state() (read, cleared, marks int64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.read, n.cleared, n.marks
}

// forgot counts the times some were dropped (forgetSite).
func (n *notices) forgot() int64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.forgets
}

// mark reads them (and clears them, with clear) up to an ID - never back.
func (n *notices) mark(upTo int64, clear bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	upTo = min(upTo, n.next-1)
	read, cleared := max(n.read, upTo), n.cleared
	if clear {
		cleared = max(cleared, upTo)
	}
	if read == n.read && cleared == n.cleared {
		return
	}
	n.read, n.cleared = read, cleared
	n.marks++
	if n.lib != nil {
		if err := n.lib.SetNoticeMarks(context.Background(), read, cleared); err != nil && n.log != nil {
			n.log.Warn("keeping the notices' read and cleared", "err", err)
		}
	}
}

func (n *notices) last() int64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.next - 1
}

// Notice records one of the downloader's events for the bell.
func (s *Server) Notice(e download.Event) { s.notices.add(e) }

// AppNotice adds a notice of the server's own (text in the server's language; tone: done, error...; category: the
// notice settings' group).
func (s *Server) AppNotice(text, tone, category string) {
	s.notices.put(library.Notice{At: time.Now().UnixMilli(), Kind: "app", Text: text, Tone: tone, Category: category})
}

// addNotice: POST /api/notices {text, tone, category} - something done in the app that's set to go to the bell
// (Settings > Notifications): in every device's bell -> {id}.
func (s *Server) addNotice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text     string `json:"text"`
		Tone     string `json:"tone"`
		Category string `json:"category"`
	}
	if !decode(w, r, &req) {
		return
	}
	req.Text = strings.TrimSpace(req.Text)
	if req.Text == "" || len(req.Text) > 500 || len(req.Category) > 40 || !slices.Contains([]string{"done", "info", "removed", "error"}, req.Tone) {
		writeError(w, http.StatusBadRequest, errors.New("a notice needs its words (at most 500 characters), a tone and a kind"))
		return
	}
	s.notices.put(library.Notice{At: time.Now().UnixMilli(), Kind: "app", Text: req.Text, Tone: req.Tone, Category: req.Category})
	writeJSON(w, http.StatusOK, map[string]int64{"id": s.notices.last()})
}

// listNotices: GET /api/notices -> {boot, notices, read} (not the cleared ones; read: how far, by ID).
func (s *Server) listNotices(w http.ResponseWriter, r *http.Request) {
	read, _, _ := s.notices.state()
	writeJSON(w, http.StatusOK, map[string]any{"boot": s.notices.boot, "notices": s.notices.after(0), "read": read, "forgets": s.notices.forgot()})
}

// markNotices: POST /api/notices/read and /api/notices/clear {up_to} - for every device -> {read, cleared}.
func (s *Server) markNotices(clear bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			UpTo int64 `json:"up_to"`
		}
		if !decode(w, r, &req) {
			return
		}
		s.notices.mark(req.UpTo, clear)
		read, cleared, _ := s.notices.state()
		writeJSON(w, http.StatusOK, map[string]int64{"read": read, "cleared": cleared})
	}
}

// forgetSite drops a wiped site's notices (meta.db's went with it: library.WipeSite); open pages hear of it
// (notices-state's forgets) and read the list again.
func (n *notices) forgetSite(site string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.list = slices.DeleteFunc(n.list, func(x library.Notice) bool { return x.Site == site })
	n.forgets++
	n.marks++
}
