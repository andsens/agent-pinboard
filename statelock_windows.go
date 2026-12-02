package main

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

// Windows error codes and LockFileEx flags the syscall package has no names for
const (
	sharingViolation    = syscall.Errno(32) // ERROR_SHARING_VIOLATION
	lockViolation       = syscall.Errno(33) // ERROR_LOCK_VIOLATION
	lockFailImmediately = 0x1               // LOCKFILE_FAIL_IMMEDIATELY
	lockExclusive       = 0x2               // LOCKFILE_EXCLUSIVE_LOCK
)

var procLockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

// stateLock keeps the lock file open, and with it the lock, until the process ends.
var stateLock syscall.Handle

// lockState takes the lock at path for the life of the process: an exclusive lock on the first byte of the file,
// which is opened with sharing, so a program that only has the file open (a scanner, a backup) holds no lock. held
// is false while another process has the lock, or has the file open without sharing. The system drops the lock when
// the process ends, however it ends.
func lockState(path string) (held bool, err error) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false, err
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if errors.Is(err, sharingViolation) {
		return false, nil
	}
	if err != nil {
		return false, &os.PathError{Op: "open", Path: path, Err: err}
	}
	var ol syscall.Overlapped
	if ok, _, err := procLockFileEx.Call(uintptr(h), lockExclusive|lockFailImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&ol))); ok == 0 {
		syscall.CloseHandle(h)
		if errors.Is(err, lockViolation) {
			return false, nil
		}
		return false, &os.PathError{Op: "LockFileEx", Path: path, Err: err}
	}
	stateLock = h
	return true, nil
}
