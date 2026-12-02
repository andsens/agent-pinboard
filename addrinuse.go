//go:build !windows

package main

import (
	"errors"
	"syscall"
)

// addrInUse says whether a listen failed because another socket holds the address.
func addrInUse(err error) bool { return errors.Is(err, syscall.EADDRINUSE) }
