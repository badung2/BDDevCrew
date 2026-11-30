package main

import (
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestStartupProgressWindow(t *testing.T) {
	p := newStartupProgress()
	defer p.close()
	p.push(progressEvent{Stage: "check"})
	p.push(progressEvent{Stage: "runtime-download", Done: 3 << 20, Total: 4 << 20})
	title, _ := syscall.UTF16PtrFromString("BDDevCrew | 시작 및 업데이트")
	end := time.Now().Add(5 * time.Second)
	for time.Now().Before(end) {
		hwnd := u("FindWindowW", 0, uintptr(unsafe.Pointer(title)))
		if hwnd != 0 && u("IsWindowVisible", hwnd) != 0 {
			var got []string
			for child := u("GetWindow", hwnd, 5); child != 0; child = u("GetWindow", child, 2) {
				var buf [256]uint16
				u("GetWindowTextW", child, uintptr(unsafe.Pointer(&buf[0])), 256)
				got = append(got, syscall.UTF16ToString(buf[:]))
			}
			fields := strings.Join(got, " ")
			if strings.Contains(fields, "Electron 다운로드") && strings.Contains(fields, "75%") && strings.Contains(fields, "완료   GitHub 업데이트 확인") {
				// GCLP_HICON (-14), GCLP_HICONSM (-34): inspect both icons on the live Win32 window.
				var largeIndex, smallIndex int32 = -14, -34
				large := u("GetClassLongPtrW", hwnd, uintptr(largeIndex))
				small := u("GetClassLongPtrW", hwnd, uintptr(smallIndex))
				fallback := u("LoadIconW", 0, 32512)
				if large == 0 || small == 0 || large == fallback || small == fallback {
					t.Fatalf("native updater window did not use the embedded icon group: large=%t, small=%t", large != 0 && large != fallback, small != 0 && small != fallback)
				}
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("native startup window did not display download state and completed step")
}
