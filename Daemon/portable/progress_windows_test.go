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
			if u("GetWindow", hwnd, 5) != 0 {
				t.Fatal("updater should paint its client area without child controls")
			}
			var largeIndex, smallIndex int32 = -14, -34
			large := u("GetClassLongPtrW", hwnd, uintptr(largeIndex))
			small := u("GetClassLongPtrW", hwnd, uintptr(smallIndex))
			fallback := u("LoadIconW", 0, 32512)
			if large == 0 || small == 0 || large == fallback || small == fallback {
				t.Fatal("native updater did not use both embedded icons")
			}
			testProgressPaint(t, hwnd)
			var outer rect
			u("GetWindowRect", hwnd, uintptr(unsafe.Pointer(&outer)))
			dpi := u("GetDpiForWindow", hwnd)
			u("SetWindowPos", hwnd, 0, 0, 0, uintptr(outer.right-outer.left), (258*dpi+48)/96, 0x16)
			testProgressPaint(t, hwnd)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("native startup window did not appear")
}

func testProgressPaint(t *testing.T, hwnd uintptr) {
	t.Helper()
	var bounds rect
	u("GetClientRect", hwnd, uintptr(unsafe.Pointer(&bounds)))
	screen := u("GetDC", hwnd)
	defer u("ReleaseDC", hwnd, screen)
	dc := g("CreateCompatibleDC", screen)
	defer g("DeleteDC", dc)
	bmp := g("CreateCompatibleBitmap", screen, uintptr(bounds.right), uintptr(bounds.bottom))
	defer g("DeleteObject", bmp)
	old := g("SelectObject", dc, bmp)
	if old == 0 {
		t.Fatal("could not allocate capture surface")
	}
	defer g("SelectObject", dc, old)
	u("SendMessageW", hwnd, 0x0318, dc, 4) // WM_PRINTCLIENT
	dpi := u("GetDpiForWindow", hwnd)
	d := func(n uintptr) uintptr { return (n*dpi + 48) / 96 }
	view := updaterView{dpi: int(dpi)}
	layout := view.layout(bounds.bottom)
	if layout.capacity() < 2 {
		t.Fatalf("client height %d at %d DPI fits only %d history rows", bounds.bottom, dpi, layout.capacity())
	}
	_, completeColor := badgeColors("완료")
	_, activeColor := badgeColors("진행")
	rowCenter := uintptr(layout.cardTop + layout.padding + layout.rowHeight/2)
	for _, sample := range []struct{ x, y, color uintptr }{
		{d(4), d(2), rgb(57, 91, 227)},
		{d(4), d(40), rgb(243, 246, 252)},
		{d(40), uintptr(layout.y(120)), rgb(255, 255, 255)},
		{uintptr(bounds.right) / 2, uintptr(layout.y(155)), rgb(57, 91, 227)},
		{uintptr(bounds.right) - d(50), uintptr(layout.y(155)), rgb(224, 231, 247)},
		{d(44), rowCenter, completeColor},
		{d(44), rowCenter + uintptr(layout.rowHeight), activeColor},
	} {
		if got := g("GetPixel", dc, sample.x, sample.y); got != sample.color {
			t.Errorf("pixel at (%d,%d) = %#x, want %#x", sample.x, sample.y, got, sample.color)
		}
	}
}

func TestStartupProgressCompactLayout(t *testing.T) {
	v := updaterView{dpi: 240} // 250%, 1280×720 including taskbar and frame.
	for _, height := range []int32{600, 500} {
		layout := v.layout(height)
		if !layout.compact || layout.capacity() < 2 || layout.cardBottom >= height || layout.y(160) <= layout.y(150) {
			t.Errorf("height %d does not fit progress and two history rows: %+v", height, layout)
		}
	}
	if layout := v.layout(v.scale(105)); layout.capacity() != 1 {
		t.Errorf("very short viewport should preserve one row: %+v", layout)
	}
}

func TestEarlyExitError(t *testing.T) {
	if got := earlyExitError("ui", 42).Error(); got != "BDDevCrew 앱이 시작을 마치기 전에 종료되었습니다. 종료 코드: 42" {
		t.Errorf("unexpected startup error: %s", got)
	}
	if got := earlyExitError("ui", -1).Error(); strings.Contains(got, "종료 코드") {
		t.Errorf("reported an unknown exit code: %s", got)
	}
}

func TestStartupProgressState(t *testing.T) {
	p := &startupProgress{}
	p.push(progressEvent{Stage: "check"})
	p.push(progressEvent{Stage: "runtime-download", Done: 3 << 20, Total: 4 << 20})
	if fraction, detail, animate := progressDetail(p.event); fraction != .75 || !strings.Contains(detail, "75%") || animate {
		t.Fatalf("download progress: %v, %q, %v", fraction, detail, animate)
	}
	if len(p.done) != 1 || p.done[0] != (historyEntry{"완료", "GitHub 업데이트 확인"}) {
		t.Fatalf("check history = %v", p.done)
	}
	p.push(progressEvent{Stage: "unavailable"})
	p.push(progressEvent{Stage: "runtime-check"})
	if p.done[1].status != "중단" || p.done[2] != (historyEntry{"주의", "업데이트를 적용하지 못했습니다. 기존 버전으로 시작합니다."}) {
		t.Fatalf("warning history = %v", p.done)
	}
	if _, _, animate := progressDetail(p.event); !animate {
		t.Fatal("runtime check should animate indeterminate progress")
	}
	if stageEntry("error").status != "오류" {
		t.Fatal("startup failure should have an error badge")
	}
}
