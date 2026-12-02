//go:build !windows

package main

import (
	"errors"
	"os"
	"syscall"
)

// stateLock keeps the lock file open, and with it the lock, until the process ends.
var stateLock *os.File

// lockState takes the lock at path for the life of the process. held is false while another process has it. The
// system drops the lock when the process ends, however it ends.
func lockState(path string) (held bool, err error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return false, nil
		}
		return false, &os.PathError{Op: "flock", Path: path, Err: err}
	}
	stateLock = f
	return true, nil
}
