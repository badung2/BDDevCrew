package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"runtime"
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
	"unavailable":   "업데이트를 적용하지 못했습니다. 기존 버전으로 시작합니다.",
	"runtime-check": "Electron 실행 환경 확인", "runtime-download": "Electron 다운로드",
	"runtime-verify": "Electron 파일 검증", "runtime-install": "Electron 설치",
	"start": "BDDevCrew 시작", "done": "BDDevCrew 준비 완료", "error": "BDDevCrew를 시작하지 못했습니다.",
}

type historyEntry struct{ status, message string }

type startupProgress struct {
	mu     sync.Mutex
	event  progressEvent
	done   []historyEntry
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
	if previous := p.event.Stage; previous != "" && previous != e.Stage {
		entry := stageEntry(previous)
		if e.Stage == "unavailable" || e.Stage == "error" {
			// This step did not report completion. Keep the interruption
			// visible without incorrectly marking it as successful.
			if entry.status == "진행" {
				entry.status = "중단"
			}
		} else if entry.status == "진행" {
			entry.status = "완료"
		}
		p.done = append(p.done, entry)
	}
	p.event = e
}

func stageEntry(stage string) historyEntry {
	status := "진행"
	switch stage {
	case "unavailable":
		status = "주의"
	case "error":
		status = "오류"
	case "current", "updated", "done":
		status = "완료"
	}
	return historyEntry{status, stageNames[stage]}
}

func (p *startupProgress) close() { close(p.quit); <-p.closed }

func progressDetail(e progressEvent) (fraction float64, detail string, animate bool) {
	switch {
	case e.Total > 0:
		completed := min(max(e.Done, 0), e.Total)
		fraction = float64(completed) / float64(e.Total)
		return fraction, fmt.Sprintf("%d%%  ·  %.1f / %.1f MiB", int(math.Round(fraction*100)), float64(completed)/(1<<20), float64(e.Total)/(1<<20)), false
	case e.Stage == "done", e.Stage == "current", e.Stage == "updated":
		return 1, "완료", false
	case e.Stage == "error", e.Stage == "unavailable":
		return 0, "중단", false
	default:
		return 0, "진행 중…", true
	}
}

var user32 = syscall.NewLazyDLL("user32.dll")
var gdi32 = syscall.NewLazyDLL("gdi32.dll")

//go:uintptrescapes
func u(name string, args ...uintptr) uintptr { v, _, _ := user32.NewProc(name).Call(args...); return v }

//go:uintptrescapes
func g(name string, args ...uintptr) uintptr { v, _, _ := gdi32.NewProc(name).Call(args...); return v }

func enableUpdaterDPI() {
	if proc := user32.NewProc("SetProcessDpiAwarenessContext"); proc.Find() == nil {
		if result, _, _ := proc.Call(^uintptr(3)); result != 0 { // PER_MONITOR_AWARE_V2
			return
		}
	}
	u("SetProcessDPIAware")
}

type windowClass struct {
	Size, Style                                                uint32
	Callback                                                   uintptr
	ClsExtra, WinExtra                                         int32
	Instance, Icon, Cursor, Background, Menu, Class, IconSmall uintptr
}
type point struct{ x, y int32 }
type rect struct{ left, top, right, bottom int32 }
type monitorInfo struct {
	size          uint32
	monitor, work rect
	flags         uint32
}
type windowMessage struct {
	Wnd     uintptr
	Msg     uint32
	W, L    uintptr
	Time    uint32
	Pos     point
	Private uint32
}
type paintStruct struct {
	dc                 uintptr
	erase              int32
	bounds             rect
	restore, increment int32
	reserved           [32]byte
}
type minMaxInfo struct {
	reserved, maxSize, maxPosition, minTrack, maxTrack point
}

type updaterView struct {
	progress *startupProgress
	dpi      int
	fonts    [4]uintptr
	started  time.Time
}

func (v *updaterView) scale(n int) int32 { return int32((n*v.dpi + 48) / 96) }

func (v *updaterView) resetFonts() {
	for i, font := range v.fonts {
		if font != 0 {
			g("DeleteObject", font)
			v.fonts[i] = 0
		}
	}
}

func (v *updaterView) initFonts() {
	if v.fonts[0] != 0 {
		return
	}
	name, _ := syscall.UTF16PtrFromString("Malgun Gothic")
	for i, font := range [][2]int{{14, 400}, {14, 700}, {30, 700}, {21, 700}} {
		if v.fonts[i] == 0 {
			v.fonts[i] = g("CreateFontW", uintptr(-v.scale(font[0])), 0, 0, 0, uintptr(font[1]), 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(name)))
		}
	}
}

var updaterViews sync.Map // HWND -> *updaterView, registered before showing the window.

var updaterWndProc = syscall.NewCallback(func(hwnd, msg, w, l uintptr) uintptr {
	switch msg {
	case 0x0010: // WM_CLOSE: do not interrupt an update mid-commit.
		return 0
	case 0x0014: // WM_ERASEBKGND: WM_PAINT paints the whole client surface.
		return 1
	}
	if value, ok := updaterViews.Load(hwnd); ok {
		v := value.(*updaterView)
		switch msg {
		case 0x000F: // WM_PAINT
			v.paint(hwnd)
			return 0
		case 0x0318: // WM_PRINTCLIENT: support native window capture.
			var bounds rect
			u("GetClientRect", hwnd, uintptr(unsafe.Pointer(&bounds)))
			v.render(w, bounds)
			return 0
		case 0x0005: // WM_SIZE
			u("InvalidateRect", hwnd, 0, 0)
		case 0x0024: // WM_GETMINMAXINFO
			info := (*minMaxInfo)(unsafe.Pointer(l))
			work := updaterMonitorWorkArea(u("MonitorFromWindow", hwnd, 2))
			info.minTrack = point{min(v.scale(500), work.right-work.left), min(v.scale(250), work.bottom-work.top)}
			return 0
		case 0x02E0: // WM_DPICHANGED
			v.dpi = int(w & 0xffff)
			v.resetFonts()
			r := (*rect)(unsafe.Pointer(l))
			u("SetWindowPos", hwnd, 0, uintptr(r.left), uintptr(r.top), uintptr(r.right-r.left), uintptr(r.bottom-r.top), 0x14)
			u("InvalidateRect", hwnd, 0, 0)
			return 0
		}
	}
	return u("DefWindowProcW", hwnd, msg, w, l)
})

func rgb(r, g, b uintptr) uintptr { return r | g<<8 | b<<16 }

func fill(dc uintptr, area rect, color uintptr, radius int32) {
	if area.right <= area.left || area.bottom <= area.top {
		return
	}
	brush := g("CreateSolidBrush", color)
	defer g("DeleteObject", brush)
	if radius == 0 {
		u("FillRect", dc, uintptr(unsafe.Pointer(&area)), brush)
		return
	}
	prevBrush := g("SelectObject", dc, brush)
	prevPen := g("SelectObject", dc, g("GetStockObject", 8)) // NULL_PEN
	g("RoundRect", dc, uintptr(area.left), uintptr(area.top), uintptr(area.right), uintptr(area.bottom), uintptr(radius), uintptr(radius))
	g("SelectObject", dc, prevPen)
	g("SelectObject", dc, prevBrush)
}

func drawText(dc, font uintptr, s string, area rect, color, align uintptr) {
	if s == "" || area.right <= area.left {
		return
	}
	str, _ := syscall.UTF16PtrFromString(s)
	old := g("SelectObject", dc, font)
	g("SetTextColor", dc, color)
	// DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX.
	u("DrawTextW", dc, uintptr(unsafe.Pointer(str)), ^uintptr(0), uintptr(unsafe.Pointer(&area)), 0x8824|align)
	if old != 0 {
		g("SelectObject", dc, old)
	}
}

func (v *updaterView) paint(hwnd uintptr) {
	var ps paintStruct
	dc := u("BeginPaint", hwnd, uintptr(unsafe.Pointer(&ps)))
	defer u("EndPaint", hwnd, uintptr(unsafe.Pointer(&ps)))
	var bounds rect
	u("GetClientRect", hwnd, uintptr(unsafe.Pointer(&bounds)))
	if dc == 0 || bounds.right <= 0 || bounds.bottom <= 0 {
		return
	}
	mem := g("CreateCompatibleDC", dc)
	if mem != 0 {
		defer g("DeleteDC", mem)
		bitmap := g("CreateCompatibleBitmap", dc, uintptr(bounds.right), uintptr(bounds.bottom))
		if bitmap != 0 {
			defer g("DeleteObject", bitmap)
			if old := g("SelectObject", mem, bitmap); old != 0 {
				defer g("SelectObject", mem, old)
				v.render(mem, bounds)
				g("BitBlt", dc, 0, 0, uintptr(bounds.right), uintptr(bounds.bottom), mem, 0, 0, 0x00cc0020)
				return
			}
		}
	}
	v.render(dc, bounds)
}

type updaterLayout struct {
	cardTop, cardBottom, rowHeight, padding int32
	compact                                 bool
}

func (v *updaterView) layout(height int32) updaterLayout {
	d := v.scale
	l := updaterLayout{d(229), height - d(22), d(34), d(10), false}
	if l.capacity() < 2 {
		l = updaterLayout{d(229), height - d(8), d(26), d(6), true}
		// Reserve two rows before allocating space to the header and progress.
		// On an unusually short surface, reserve one row rather than none.
		rows := int32(2)
		if height < d(125) {
			rows = 1
		}
		l.cardTop = max(0, min(d(204), l.cardBottom-2*l.padding-rows*l.rowHeight))
	}
	return l
}

func (l updaterLayout) capacity() int {
	return max(0, int((l.cardBottom-l.cardTop-2*l.padding)/l.rowHeight))
}

func (l updaterLayout) y(n int32) int32 { return (n*l.cardTop + 114) / 229 }

func (v *updaterView) render(dc uintptr, bounds rect) {
	v.initFonts()
	d := v.scale
	layout := v.layout(bounds.bottom)
	ypos := layout.y
	left, right := d(24), bounds.right-d(24)
	background, white := rgb(243, 246, 252), rgb(255, 255, 255)
	ink, muted := rgb(21, 32, 54), rgb(73, 88, 112)
	accent, track := rgb(57, 91, 227), rgb(224, 231, 247)
	fill(dc, bounds, background, 0)
	fill(dc, rect{0, 0, bounds.right, d(5)}, accent, 0)
	g("SetBkMode", dc, 1) // TRANSPARENT: all surfaces and labels share one paint pass.
	brandFont, labelFont := v.fonts[2], v.fonts[3]
	if layout.compact {
		brandFont, labelFont = v.fonts[3], v.fonts[1]
	}
	drawText(dc, brandFont, "BDDevCrew", rect{left, ypos(21), right, ypos(61)}, ink, 0)
	drawText(dc, v.fonts[0], "시작 및 업데이트", rect{left, ypos(62), right, ypos(85)}, muted, 0)

	p := v.progress
	p.mu.Lock()
	e := p.event
	count := min(max(0, layout.capacity()-1), len(p.done))
	rows := append([]historyEntry(nil), p.done[len(p.done)-count:]...)
	p.mu.Unlock()
	if e.Stage == "" {
		e.Stage = "check"
	}
	rows = append(rows, stageEntry(e.Stage))

	fill(dc, rect{left, ypos(102), right, ypos(194)}, white, d(18))
	if e.Stage == "unavailable" {
		labelFont = v.fonts[1] // The longer sentence fits even at minimum width.
	}
	drawText(dc, labelFont, stageNames[e.Stage], rect{left + d(16), ypos(112), right - d(16), ypos(144)}, ink, 0)
	bar := rect{left + d(16), ypos(150), right - d(16), ypos(160)}
	fill(dc, bar, track, d(10))
	fraction, detail, animate := progressDetail(e)
	filled := bar
	if animate {
		width := bar.right - bar.left
		segment := width / 4
		phase := float64(time.Since(v.started).Milliseconds()%1500) / 1500
		offset := int32(float64(width+segment)*phase) - segment
		filled.left += max(0, offset)
		filled.right = bar.left + min(width, offset+segment)
	} else {
		filled.right = bar.left + int32(float64(bar.right-bar.left)*fraction)
	}
	fill(dc, filled, accent, d(10))
	drawText(dc, v.fonts[0], detail, rect{bar.left, ypos(164), bar.right, ypos(188)}, muted, 2)

	drawText(dc, v.fonts[1], "작업 내역", rect{left, ypos(200), right, ypos(226)}, ink, 0)
	fill(dc, rect{left, layout.cardTop, right, layout.cardBottom}, white, d(18))
	for i, entry := range rows {
		y := layout.cardTop + layout.padding + int32(i)*layout.rowHeight
		if i >= layout.capacity() {
			break
		}
		if i > 0 {
			fill(dc, rect{left + d(14), y, right - d(14), y + 1}, background, 0)
		}
		inset := (layout.rowHeight - d(22)) / 2
		badge := rect{left + d(14), y + inset, left + d(65), y + layout.rowHeight - inset}
		fg, bg := badgeColors(entry.status)
		fill(dc, badge, bg, d(12))
		drawText(dc, v.fonts[1], entry.status, badge, fg, 1)
		drawText(dc, v.fonts[0], entry.message, rect{left + d(77), y, right - d(14), y + layout.rowHeight}, ink, 0)
	}
}

func badgeColors(status string) (fg, bg uintptr) {
	switch status {
	case "완료":
		return rgb(19, 109, 71), rgb(222, 247, 234)
	case "주의":
		return rgb(141, 73, 9), rgb(255, 237, 206)
	case "오류":
		return rgb(166, 38, 58), rgb(254, 227, 232)
	case "중단":
		return rgb(75, 86, 108), rgb(233, 237, 244)
	default:
		return rgb(44, 73, 174), rgb(229, 236, 255)
	}
}

func updaterWorkArea() rect {
	var pos point
	u("GetCursorPos", uintptr(unsafe.Pointer(&pos)))
	anchor := rect{pos.x, pos.y, pos.x + 1, pos.y + 1}
	return updaterMonitorWorkArea(u("MonitorFromRect", uintptr(unsafe.Pointer(&anchor)), 2))
}

func updaterMonitorWorkArea(monitor uintptr) rect {
	info := monitorInfo{size: uint32(unsafe.Sizeof(monitorInfo{}))}
	if u("GetMonitorInfoW", monitor, uintptr(unsafe.Pointer(&info))) != 0 {
		return info.work
	}
	return rect{right: int32(u("GetSystemMetrics", 0)), bottom: int32(u("GetSystemMetrics", 1))}
}

func (p *startupProgress) window() {
	defer close(p.closed)
	select {
	case <-p.quit:
		return
	case <-time.After(350 * time.Millisecond):
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	inst, _, _ := kernel32.NewProc("GetModuleHandleW").Call(0)
	cname, _ := syscall.UTF16PtrFromString("BDDevCrewUpdaterWindow")
	loadIcon := func(widthMetric, heightMetric uintptr) uintptr {
		return u("LoadImageW", inst, 1, 1, u("GetSystemMetrics", widthMetric), u("GetSystemMetrics", heightMetric), 0)
	}
	largeIcon, smallIcon := loadIcon(11, 12), loadIcon(49, 50)
	for _, icon := range []uintptr{largeIcon, smallIcon} {
		if icon != 0 {
			defer u("DestroyIcon", icon)
		}
	}
	cls := windowClass{Size: uint32(unsafe.Sizeof(windowClass{})), Callback: updaterWndProc, Instance: inst, Class: uintptr(unsafe.Pointer(cname)), Cursor: u("LoadCursorW", 0, 32512), Icon: largeIcon, IconSmall: smallIcon}
	if u("RegisterClassExW", uintptr(unsafe.Pointer(&cls))) == 0 {
		return
	}
	defer u("UnregisterClassW", uintptr(unsafe.Pointer(cname)), inst)

	work := updaterWorkArea()
	title, _ := syscall.UTF16PtrFromString("BDDevCrew | 시작 및 업데이트")
	// Create hidden on the chosen monitor so GetDpiForWindow returns its actual DPI.
	hwnd := u("CreateWindowExW", 0, cls.Class, uintptr(unsafe.Pointer(title)), 0x00cf0000,
		uintptr(work.left), uintptr(work.top), 100, 100, 0, 0, inst, 0)
	runtime.KeepAlive(cname)
	if hwnd == 0 {
		return
	}
	defer u("DestroyWindow", hwnd)
	v := &updaterView{progress: p, dpi: 96, started: time.Now()}
	defer v.resetFonts()
	if proc := user32.NewProc("GetDpiForWindow"); proc.Find() == nil {
		if dpi, _, _ := proc.Call(hwnd); dpi != 0 {
			v.dpi = int(dpi)
		}
	}
	updaterViews.Store(hwnd, v)
	defer updaterViews.Delete(hwnd)
	width, height := min(v.scale(576), work.right-work.left), min(v.scale(472), work.bottom-work.top)
	x, y := work.left+(work.right-work.left-width)/2, work.top+(work.bottom-work.top-height)/2
	u("SetWindowPos", hwnd, 0, uintptr(x), uintptr(y), uintptr(width), uintptr(height), 0x14)
	if menu := u("GetSystemMenu", hwnd, 0); menu != 0 {
		u("EnableMenuItem", menu, 0xf060, 1)
	}
	u("ShowWindow", hwnd, 5)
	var msg windowMessage
	var previous progressEvent
	ticker := time.NewTicker(32 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.quit:
			return
		case <-ticker.C:
		}
		p.mu.Lock()
		e := p.event
		p.mu.Unlock()
		_, _, animate := progressDetail(e)
		if e != previous || animate {
			u("InvalidateRect", hwnd, 0, 0)
			previous = e
		}
		for u("PeekMessageW", uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) != 0 {
			u("TranslateMessage", uintptr(unsafe.Pointer(&msg)))
			u("DispatchMessageW", uintptr(unsafe.Pointer(&msg)))
		}
	}
}

func startupError(err error) {
	title, _ := syscall.UTF16PtrFromString("BDDevCrew를 시작하지 못했습니다.")
	msg, _ := syscall.UTF16PtrFromString("창을 닫고 다시 시도해 주십시오.\r\n\r\n상세 정보: " + err.Error())
	u("MessageBoxW", 0, uintptr(unsafe.Pointer(msg)), uintptr(unsafe.Pointer(title)), 0x10)
}
