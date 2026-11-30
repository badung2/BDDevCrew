package main

import (
	"errors"
	"os"
	"os/exec"
	"regexp"
	"syscall"
	"time"
	"unsafe"
)

var safeNonce = regexp.MustCompile(`^[a-f0-9]{32}$`)
var kernel32 = syscall.NewLazyDLL("kernel32.dll")
var createMutex = kernel32.NewProc("CreateMutexW")
var releaseMutex = kernel32.NewProc("ReleaseMutex")

func acquireLock(id string) (func(), error) {
	name, _ := syscall.UTF16PtrFromString("Local\\BDDevCrew-" + id)
	h, _, _ := createMutex.Call(0, 0, uintptr(unsafe.Pointer(name)))
	if h == 0 {
		return nil, errors.New("could not create Crew update lock")
	}
	result, e := syscall.WaitForSingleObject(syscall.Handle(h), uint32((45*time.Second)/time.Millisecond))
	if e != nil || result != 0 && result != 0x80 {
		syscall.CloseHandle(syscall.Handle(h))
		return nil, errors.New("Crew launch or update is already in progress")
	}
	return func() { releaseMutex.Call(h); syscall.CloseHandle(syscall.Handle(h)) }, nil
}
func processRunning(pid int) bool {
	h, e := syscall.OpenProcess(0x00100000, false, uint32(pid))
	if e != nil {
		return e == syscall.Errno(5)
	}
	defer syscall.CloseHandle(h)
	ret, e := syscall.WaitForSingleObject(h, 0)
	return e != nil || ret == 0x102
}
func attachParentConsole() {
	get := kernel32.NewProc("GetStdHandle")
	kind := kernel32.NewProc("GetFileType")
	// Preserve redirected handles even if AttachConsole replaces the defaults.
	before := map[uint32]uintptr{}
	for _, which := range []uint32{0xfffffff6, 0xfffffff5, 0xfffffff4} {
		h, _, _ := get.Call(uintptr(which))
		if t, _, _ := kind.Call(h); t == 1 || t == 3 {
			before[which] = h
		}
	}
	_, _, _ = kernel32.NewProc("AttachConsole").Call(0xffffffff)
	for _, v := range []struct {
		which uint32
		file  **os.File
		name  string
	}{{0xfffffff6, &os.Stdin, "stdin"}, {0xfffffff5, &os.Stdout, "stdout"}, {0xfffffff4, &os.Stderr, "stderr"}} {
		h := before[v.which]
		if h == 0 {
			h, _, _ = get.Call(uintptr(v.which))
		}
		if h != 0 && h != ^uintptr(0) {
			*v.file = os.NewFile(h, v.name)
		}
	}
}

type consoleOutput struct{ primary, fallback *os.File }

func (out consoleOutput) Write(data []byte) (int, error) {
	n, _ := out.primary.Write(data)
	if n < len(data) && out.fallback != nil {
		_, _ = out.fallback.Write(data[n:])
	}
	// A disconnected log stream must not break the daemon's pipe.
	return len(data), nil
}

func serveConsole(cmd *exec.Cmd, foreground bool) {
	if foreground && os.Stdout != nil && os.Stderr != nil {
		cmd.Stdout, cmd.Stderr = consoleOutput{os.Stdout, os.Stderr}, consoleOutput{os.Stderr, os.Stdout}
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x10}
}
