package main

import (
	"errors"
	"os"
	"syscall"
)

// sharingViolation is ERROR_SHARING_VIOLATION, which the syscall package has no name for.
const sharingViolation = syscall.Errno(32)

// stateLock keeps the lock file open, and with it the lock, until the process ends.
var stateLock syscall.Handle

// lockState takes the lock at path for the life of the process: the file opened with share mode 0, which no other
// process can open until the handle closes. held is false while another process has it. The system closes the handle
// when the process ends, however it ends.
func lockState(path string) (held bool, err error) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false, err
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if errors.Is(err, sharingViolation) {
		return false, nil
	}
	if err != nil {
		return false, &os.PathError{Op: "open", Path: path, Err: err}
	}
	stateLock = h
	return true, nil
}
