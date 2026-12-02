package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// detachWait is how long detach waits for the core's "listening" line: the time a taken lock is tried again, with a
// last probe of the holder, the time a taken port is, and a margin for the start of the process and the boards.
const detachWait = lockRetry + probeWait + portRetry + 3*time.Second

// detach starts serve again with args (the command line without --detach) as a process of its own, outliving the
// caller, with its output appended to core.log in the state directory. It returns the core's "listening" line and
// process ID once the core printed the line, or an error with the end of the log when the core exits or doesn't
// answer in time.
func detach(state string, args []string) (string, int, error) {
	if err := os.MkdirAll(state, 0o700); err != nil {
		return "", 0, err
	}
	logPath := filepath.Join(state, "core.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return "", 0, err
	}
	defer logFile.Close()
	start, err := logFile.Seek(0, io.SeekEnd)
	if err != nil {
		return "", 0, err
	}
	exe, err := os.Executable()
	if err != nil {
		return "", 0, err
	}
	cmd := exec.Command(exe, args...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = detachAttr()
	if err := cmd.Start(); err != nil {
		return "", 0, err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	deadline := time.After(detachWait)
	for {
		if line, ok := listeningLine(logPath, start); ok {
			// The core runs on; Wait goes with this process
			return line, cmd.Process.Pid, nil
		}
		select {
		case err := <-exited:
			return "", 0, fmt.Errorf("the core exited (%v):\n%s", err, logTail(logPath, start))
		case <-deadline:
			cmd.Process.Kill()
			return "", 0, fmt.Errorf("the core printed no listening line in %s:\n%s", detachWait, logTail(logPath, start))
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// listeningLine finds the core's "listening <url>" line in what the log got after offset start.
func listeningLine(path string, start int64) (string, bool) {
	for _, line := range bytes.Split(logSince(path, start), []byte("\n")) {
		if bytes.HasPrefix(line, []byte("listening ")) {
			return string(line), true
		}
	}
	return "", false
}

// logTail is the end of what the log got after offset start, for an error message.
func logTail(path string, start int64) string {
	b := bytes.TrimSpace(logSince(path, start))
	if len(b) > 2000 {
		b = b[len(b)-2000:]
	}
	return string(b)
}

func logSince(path string, start int64) []byte {
	b, err := os.ReadFile(path)
	if err != nil || int64(len(b)) < start {
		return nil
	}
	return b[start:]
}
