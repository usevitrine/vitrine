package diskfree

import (
	"errors"

	"golang.org/x/sys/windows"
)

// Of returns the usage of the disk holding path.
func Of(path string) (Usage, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return Usage{}, err
	}
	var free, total, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(p, &free, &total, &totalFree); err != nil {
		return Usage{}, err
	}
	return Usage{Total: total, Free: free}, nil
}

// IsFull says whether err is a write that failed for want of space (ERROR_DISK_FULL, ERROR_HANDLE_DISK_FULL).
func IsFull(err error) bool {
	return errors.Is(err, windows.ERROR_DISK_FULL) || errors.Is(err, windows.ERROR_HANDLE_DISK_FULL)
}

// ErrFull is the error a write gets on a full disk (tests).
var ErrFull error = windows.ERROR_DISK_FULL
