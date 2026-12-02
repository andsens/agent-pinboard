package main

import "syscall"

// detachedProcess is DETACHED_PROCESS, which the syscall package has no name for: the core gets no console.
const detachedProcess = 0x00000008

// detachAttr starts the detached core without a console and in a process group of its own, so it outlives the caller.
func detachAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | detachedProcess, HideWindow: true}
}
