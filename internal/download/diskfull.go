package download

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/usevitrine/vitrine/internal/diskfree"
)

// A full disk pauses the downloads, not the posts (2026-12-02). Before, each post whose file hit a full disk failed
// (after its file retries) and went to Failed files - hundreds of them overnight, each to be retried by hand once
// there was space again. Now the first such post stops every site's downloads where they are: no post is recorded as
// failed for it, searches and checks stay running (they carry on from that post), retries wait their turn, and the
// Downloads page says why. The free space is looked at again each time a site's queue would start (about every
// minute); once the disk has diskSpare free, everything carries on by itself. The user hears of it once, and when
// it's over.

// diskSpare is how much free space the downloads need again before carrying on (a little room: one more big video
// would fill a disk at its last few megabytes again at once).
const diskSpare = 1 << 30

// DiskFull is the downloads waiting for space (GET /api/downloads disk_full).
type DiskFull struct {
	Since  int64  `json:"since"`          // when (Unix ms)
	Path   string `json:"path,omitempty"` // the folder whose disk is full
	Free   uint64 `json:"free"`           // free there when last looked at (bytes)
	Need   uint64 `json:"need"`           // free space wanted to carry on
	Reason string `json:"reason"`         // the write that failed
}

type diskState struct {
	full   *DiskFull
	looked time.Time // the free space last looked at
}

// noteDiskFull hears a write that failed for want of space: the downloads wait (told once). It says whether err was
// that.
func (d *Downloader) noteDiskFull(err error) bool {
	if err == nil || !diskfree.IsFull(err) {
		return false
	}
	dir := ""
	var pe *fs.PathError
	if errors.As(err, &pe) {
		dir = existingDir(pe.Path)
	}
	d.mu.Lock()
	if d.disk.full != nil {
		d.mu.Unlock()
		return true
	}
	free, _ := d.freeAt(dir)
	d.disk.full = &DiskFull{Since: d.now().UnixMilli(), Path: dir, Free: free, Need: diskSpare, Reason: err.Error()}
	d.disk.looked = d.now()
	d.mu.Unlock()
	d.log.Warn("the disk is full: downloads wait until there's space", "path", dir, "err", err)
	if d.OnEvent != nil {
		d.OnEvent(Event{Kind: EventDisk, First: true, Error: err.Error()})
	}
	d.Changed()
	return true
}

// diskWaiting says whether the downloads wait for space. While they do, the free space is looked at again (at most
// every few seconds); with enough of it they carry on - every site's queue woken, the user told.
func (d *Downloader) diskWaiting() bool {
	d.mu.Lock()
	full := d.disk.full
	if full == nil {
		d.mu.Unlock()
		return false
	}
	if d.now().Sub(d.disk.looked) < 5*time.Second {
		d.mu.Unlock()
		return true
	}
	d.disk.looked = d.now()
	path := full.Path
	d.mu.Unlock()
	free, err := d.freeAt(path)
	d.mu.Lock()
	if d.disk.full != full {
		d.mu.Unlock()
		return d.diskWaiting()
	}
	if err == nil {
		full.Free = free
	}
	// (no folder to look at: tried again after a while - a full disk fills again at once and pauses them again)
	unknown := err != nil && path == "" && d.now().Sub(time.UnixMilli(full.Since)) >= 10*time.Minute
	if (err != nil || free < diskSpare) && !unknown {
		d.mu.Unlock()
		return true
	}
	d.disk.full = nil
	d.mu.Unlock()
	d.log.Info("the disk has space again: downloads carry on", "path", path, "free", free)
	if d.OnEvent != nil {
		d.OnEvent(Event{Kind: EventDisk})
	}
	for id := range d.all() {
		d.wake(id)
	}
	d.Changed()
	return false
}

// DiskFull is the downloads' wait for space, if they wait (a copy).
func (d *Downloader) DiskFull() *DiskFull {
	d.diskWaiting() // (looked at again: the page shows what's free now)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.disk.full == nil {
		return nil
	}
	c := *d.disk.full
	return &c
}

// freeAt is the free space where a write failed (unknown with no folder: none - looked at again by the caller).
func (d *Downloader) freeAt(dir string) (uint64, error) {
	if d.freeSpace != nil {
		return d.freeSpace(dir)
	}
	if dir == "" {
		return 0, errors.New("no folder")
	}
	u, err := diskfree.Of(dir)
	return u.Free, err
}

// existingDir is the folder holding path, or the nearest one above it that exists (a temporary file's own folder may
// not be there).
func existingDir(path string) string {
	dir := filepath.Dir(path)
	for {
		if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
			return dir
		}
		up := filepath.Dir(dir)
		if up == dir {
			return ""
		}
		dir = up
	}
}
