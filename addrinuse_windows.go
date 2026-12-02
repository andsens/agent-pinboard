package main

import (
	"errors"
	"syscall"
)

// wsaeaddrinuse is the Winsock error for an address in use. The syscall package has no name for it: its EADDRINUSE on
// Windows is an invented value that a failed listen never returns.
const wsaeaddrinuse = syscall.Errno(10048)

// addrInUse says whether a listen failed because another socket holds the address.
func addrInUse(err error) bool { return errors.Is(err, wsaeaddrinuse) }
