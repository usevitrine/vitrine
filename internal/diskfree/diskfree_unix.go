//go:build unix

package diskfree

import (
	"errors"

	"golang.org/x/sys/unix"
)

// Of returns the usage of the disk holding path.
func Of(path string) (Usage, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return Usage{}, err
	}
	bs := uint64(st.Bsize)
	return Usage{Total: uint64(st.Blocks) * bs, Free: uint64(st.Bavail) * bs}, nil
}

// IsFull says whether err is a write that failed for want of space: the disk is full (or the dataset's quota is used
// up, which looks the same to a program).
func IsFull(err error) bool {
	return errors.Is(err, unix.ENOSPC) || errors.Is(err, unix.EDQUOT)
}

// ErrFull is the error a write gets on a full disk (tests).
var ErrFull error = unix.ENOSPC
