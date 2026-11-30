package main

import (
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

type progressEvent struct {
	Stage       string
	Done, Total int64
}

const progressPrefix = "CREW_UI "

type progressSink func(progressEvent)

func (p progressSink) stage(s string) {
	if p != nil {
		p(progressEvent{Stage: s})
	}
}
func childProgress(e progressEvent) {
	if os.Getenv("BDDEVCREW_PROGRESS") == "1" {
		b, _ := json.Marshal(e)
		fmt.Fprintln(os.Stderr, progressPrefix+string(b))
	}
}

var stageNames = map[string]string{
	"check": "GitHub 업데이트 확인", "manifest": "업데이트 서명 확인", "patch-download": "앱 업데이트 다운로드",
	"patch-verify": "패치 파일 검증", "patch-stage": "업데이트 파일 준비", "patch-apply": "업데이트 적용",
	"current": "최신 버전 확인 완료", "updated": "업데이트 적용 완료",
	"unavailable":   "업데이트를 적용하지 못했어. 기존 버전으로 시작할게.",
	"runtime-check": "Electron 실행 환경 확인", "runtime-download": "Electron 다운로드",
	"runtime-verify": "Electron 파일 검증", "runtime-install": "Electron 설치",
	"start": "BDDevCrew 시작", "done": "BDDevCrew 준비 완료",
}

type startupProgress struct {
	mu     sync.Mutex
	event  progressEvent
	done   []string
	quit   chan struct{}
	closed chan struct{}
}

func newStartupProgress() *startupProgress {
	p := &startupProgress{quit: make(chan struct{}), closed: make(chan struct{})}
	go p.window()
	return p
}
func (p *startupProgress) push(e progressEvent) {
	if _, ok := stageNames[e.Stage]; !ok {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if e.Stage != p.event.Stage && p.event.Stage != "" {
		if e.Stage == "unavailable" {
			p.done = append(p.done, "주의   "+stageNames[e.Stage])
		} else if p.event.Stage != "unavailable" {
			p.done = append(p.done, "완료   "+stageNames[p.event.Stage])
		}
	}
	p.event = e
}
func (p *startupProgress) close() { close(p.quit); <-p.closed }

var user32 = syscall.NewLazyDLL("user32.dll")
var gdi32 = syscall.NewLazyDLL("gdi32.dll")

func u(name string, args ...uintptr) uintptr { v, _, _ := user32.NewProc(name).Call(args...); return v }
func g(name string, args ...uintptr) uintptr { v, _, _ := gdi32.NewProc(name).Call(args...); return v }
func caption(hwnd uintptr, s string) {
	q, _ := syscall.UTF16PtrFromString(s)
	u("SetWindowTextW", hwnd, uintptr(unsafe.Pointer(q)))
	runtime.KeepAlive(q)
}

type windowClass struct {
	Size, Style                                                uint32
	Callback                                                   uintptr
	ClsExtra, WinExtra                                         int32
	Instance, Icon, Cursor, Background, Menu, Class, IconSmall uintptr
}
type windowMessage struct {
	Wnd     uintptr
	Msg     uint32
	W, L    uintptr
	Time    uint32
	X, Y    int32
	Private uint32
}

var updaterWndProc = syscall.NewCallback(func(hwnd, msg, w, l uintptr) uintptr {
	if msg == 0x10 {
		return 0
	} // Do not interrupt a verified update while it is applying.
	return u("DefWindowProcW", hwnd, msg, w, l)
})

func (p *startupProgress) window() {
	defer close(p.closed)
	select {
	case <-p.quit:
		return
	case <-time.After(350 * time.Millisecond):
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	dpi := u("GetDpiForSystem")
	if dpi == 0 {
		dpi = 96
	}
	dim := func(n int) uintptr { return uintptr(n) * dpi / 96 }
	comctl := syscall.NewLazyDLL("comctl32.dll")
	comctl.NewProc("InitCommonControls").Call()
	inst, _, _ := kernel32.NewProc("GetModuleHandleW").Call(0)
	cname, _ := syscall.UTF16PtrFromString("BDDevCrewUpdaterWindow")
	// The same icon group is embedded in the portable EXE and signed replacement launcher.
	const crewIconGroup, imageIcon = 1, 1
	loadIcon := func(widthMetric, heightMetric uintptr) uintptr {
		return u("LoadImageW", inst, crewIconGroup, imageIcon, u("GetSystemMetrics", widthMetric), u("GetSystemMetrics", heightMetric), 0)
	}
	largeIcon, smallIcon := loadIcon(11, 12), loadIcon(49, 50)
	for _, icon := range []uintptr{largeIcon, smallIcon} {
		if icon != 0 {
			defer u("DestroyIcon", icon)
		}
	}
	cls := windowClass{Callback: updaterWndProc, Instance: inst, Class: uintptr(unsafe.Pointer(cname)), Background: 6, Cursor: u("LoadCursorW", 0, 32512), Icon: largeIcon, IconSmall: smallIcon}
	cls.Size = uint32(unsafe.Sizeof(cls))
	if u("RegisterClassExW", uintptr(unsafe.Pointer(&cls))) == 0 {
		return
	}
	defer func() {
		u("UnregisterClassW", uintptr(unsafe.Pointer(cname)), inst)
		runtime.KeepAlive(cname)
	}()
	w, h := dim(544), dim(356)
	titleText, _ := syscall.UTF16PtrFromString("BDDevCrew | 시작 및 업데이트")
	hwnd := u("CreateWindowExW", 0, cls.Class, uintptr(unsafe.Pointer(titleText)), 0x00ca0000, (u("GetSystemMetrics", 0)-w)/2, (u("GetSystemMetrics", 1)-h)/2, w, h, 0, 0, inst, 0)
	runtime.KeepAlive(cname)
	runtime.KeepAlive(titleText)
	if hwnd == 0 {
		return
	}
	defer u("DestroyWindow", hwnd)
	menu := u("GetSystemMenu", hwnd, 0)
	if menu != 0 {
		u("EnableMenuItem", menu, 0xf060, 1)
	}
	font := func(points, weight int) uintptr {
		name, _ := syscall.UTF16PtrFromString("Segoe UI")
		f := g("CreateFontW", uintptr(-int(dim(points))), 0, 0, 0, uintptr(weight), 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(name)))
		runtime.KeepAlive(name)
		return f
	}
	big, regular, medium := font(28, 650), font(15, 400), font(18, 600)
	for _, f := range []uintptr{big, regular, medium} {
		if f != 0 {
			defer g("DeleteObject", f)
		}
	}
	child := func(kind string, style uintptr, x, y, cx, cy int, f uintptr) uintptr {
		k, _ := syscall.UTF16PtrFromString(kind)
		v := u("CreateWindowExW", 0, uintptr(unsafe.Pointer(k)), 0, style|0x50000000, dim(x), dim(y), dim(cx), dim(cy), hwnd, 0, inst, 0)
		runtime.KeepAlive(k)
		if f != 0 {
			u("SendMessageW", v, 0x30, f, 1)
		}
		return v
	}
	title := child("STATIC", 0, 24, 19, 480, 35, big)
	caption(title, "BDDevCrew")
	subtitle := child("STATIC", 0, 25, 62, 480, 23, regular)
	caption(subtitle, "시작 및 업데이트")
	label := child("STATIC", 0, 25, 97, 482, 27, medium)
	bar := child("msctls_progress32", 1, 25, 132, 476, 13, 0)
	amount := child("STATIC", 0, 25, 155, 475, 23, regular)
	historyLabel := child("STATIC", 0, 25, 194, 475, 25, medium)
	caption(historyLabel, "작업 내역")
	history := child("STATIC", 0, 25, 225, 478, 78, regular)
	u("ShowWindow", hwnd, 5)
	var msg windowMessage
	var previous progressEvent
	for {
		select {
		case <-p.quit:
			return
		default:
		}
		for u("PeekMessageW", uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) != 0 {
			u("TranslateMessage", uintptr(unsafe.Pointer(&msg)))
			u("DispatchMessageW", uintptr(unsafe.Pointer(&msg)))
		}
		p.mu.Lock()
		e := p.event
		n := len(p.done)
		start := n - 3
		if start < 0 {
			start = 0
		}
		past := strings.Join(p.done[start:], "\r\n")
		p.mu.Unlock()
		if e != previous {
			caption(label, stageNames[e.Stage])
			detail := "진행 중…"
			var percent int64
			if e.Total > 0 {
				percent = e.Done * 100 / e.Total
				if percent > 100 {
					percent = 100
				}
				detail = fmt.Sprintf("%d%%  ·  %.1f / %.1f MiB", percent, float64(e.Done)/(1<<20), float64(e.Total)/(1<<20))
			} else if e.Stage == "done" {
				percent = 100
				detail = "완료"
			}
			u("SendMessageW", bar, 0x402, uintptr(percent), 0)
			u("ShowWindow", bar, func() uintptr {
				if e.Total > 0 || e.Stage == "done" {
					return 5
				}
				return 0
			}())
			caption(amount, detail)
			caption(history, past)
			previous = e
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func startupError(err error) {
	title, _ := syscall.UTF16PtrFromString("BDDevCrew를 시작하지 못했어")
	msg, _ := syscall.UTF16PtrFromString("창을 닫고 다시 시도해.\r\n\r\n" + err.Error())
	u("MessageBoxW", 0, uintptr(unsafe.Pointer(msg)), uintptr(unsafe.Pointer(title)), 0x10)
	runtime.KeepAlive(msg)
	runtime.KeepAlive(title)
}
