//go:build !windows

package main

import "syscall"

// detachAttr puts the detached core in a session of its own, so it outlives the caller and the caller's process group.
func detachAttr() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setsid: true} }
