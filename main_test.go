package main

import (
	"net"
	"strings"
	"testing"
	"time"
)

func TestListenRetryWaitsForAFreedPort(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := held.Addr().String()
	go func() {
		time.Sleep(300 * time.Millisecond)
		held.Close()
	}()
	ln, err := listenRetry(addr, 3*time.Second)
	if err != nil {
		t.Fatalf("listenRetry: %v", err)
	}
	defer ln.Close()
	if ln.Addr().String() != addr {
		t.Fatalf("listening on %s, want %s", ln.Addr(), addr)
	}
}

func TestListenRetryNamesATakenPort(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	addr := held.Addr().String()
	_, err = listenRetry(addr, 200*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), addr+" is taken") || !strings.Contains(err.Error(), "address already in use") {
		t.Fatalf("err = %v, want one naming %s as taken", err, addr)
	}
}
