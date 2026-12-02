package diskfree

import (
	"errors"
	"fmt"
	"io/fs"
	"testing"
)

func TestOf(t *testing.T) {
	u, err := Of(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if u.Total == 0 || u.Free > u.Total {
		t.Fatalf("odd usage: %+v", u)
	}
}

func TestIsFull(t *testing.T) {
	if IsFull(errors.New("no space left on device")) || IsFull(nil) {
		t.Fatal("not a disk error, yet full")
	}
	if !IsFull(fmt.Errorf("store: %w", &fs.PathError{Op: "open", Path: "x", Err: ErrFull})) {
		t.Fatal("a full disk not seen through wrapping")
	}
}
