package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type launchState struct {
	PID                             int
	Nonce, Version, Port, PublicURL string
}

func portableState(root, mode string) string { return filepath.Join(root, "app", ".run", mode+".json") }
func instance(root, mode string) (launchState, bool) {
	var s launchState
	b, e := os.ReadFile(portableState(root, mode))
	if e != nil || json.Unmarshal(b, &s) != nil || s.PID <= 0 || !safeNonce.MatchString(s.Nonce) {
		return s, false
	}
	return s, processRunning(s.PID)
}
func rootPath() (string, error) {
	exe, e := os.Executable()
	if e != nil {
		return "", e
	}
	dir := filepath.Dir(exe)
	if strings.EqualFold(filepath.Base(exe), launcherName) {
		versions := filepath.Dir(dir)
		app := filepath.Dir(versions)
		if !versionPattern.MatchString(filepath.Base(dir)) || !strings.EqualFold(filepath.Base(versions), "versions") || !strings.EqualFold(filepath.Base(app), "app") {
			return "", errors.New("서명된 런처가 올바른 폴더에 없습니다.")
		}
		return filepath.Dir(app), nil
	}
	return dir, nil
}

func ensureElectron(p progressSink) (string, error) {
	p.stage("runtime-check")
	if !versionPattern.MatchString(electronVersion) || !shaPattern.MatchString(electronSHA) {
		return "", errors.New("검증된 Electron 버전 정보가 없습니다.")
	}
	local, e := os.UserCacheDir()
	if e != nil {
		return "", e
	}
	dir := filepath.Join(local, "BDDevCrew", "Electron")
	dest := filepath.Join(dir, electronVersion)
	exe := filepath.Join(dest, "electron.exe")
	if readValue(filepath.Join(dest, ".sha256")) == electronSHA && readValue(filepath.Join(dest, "version")) == electronVersion {
		if fi, e := os.Stat(exe); e == nil && fi.Mode().IsRegular() {
			return exe, nil
		}
	}
	if e = os.MkdirAll(dir, 0755); e != nil {
		return "", e
	}
	unlock, e := acquireLock("runtime-" + electronVersion)
	if e != nil {
		return "", e
	}
	defer unlock()
	if readValue(filepath.Join(dest, ".sha256")) == electronSHA && readValue(filepath.Join(dest, "version")) == electronVersion {
		if fi, e := os.Stat(exe); e == nil && fi.Mode().IsRegular() {
			return exe, nil
		}
	}
	tmp, e := os.MkdirTemp(dir, ".electron-")
	if e != nil {
		return "", e
	}
	defer os.RemoveAll(tmp)
	leaf := "electron-v" + electronVersion + "-win32-x64.zip"
	found := ""
	filepath.WalkDir(filepath.Join(local, "electron", "Cache"), func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && d.Name() == leaf && hashFile(p, electronSHA) {
			found = p
			return filepath.SkipAll
		}
		return nil
	})
	packed := found
	if packed == "" {
		fmt.Println("첫 실행에 필요한 공식 Electron 실행 환경을 다운로드합니다.")
		packed = filepath.Join(tmp, "electron.zip")
		if e = download(packed, "https://github.com/electron/electron/releases/download/v"+electronVersion+"/"+leaf, "", maxRuntime, 0, electronSHA, p, "runtime-download", "runtime-verify"); e != nil {
			return "", e
		}
	}
	p.stage("runtime-install")
	staged := filepath.Join(tmp, "runtime")
	if e = unpack(packed, staged, 700<<20, func(string) bool { return true }); e != nil {
		return "", e
	}
	if fi, e := os.Stat(filepath.Join(staged, "electron.exe")); e != nil || !fi.Mode().IsRegular() || readValue(filepath.Join(staged, "version")) != electronVersion {
		return "", errors.New("Electron 실행 환경의 필수 파일이 누락되었습니다.")
	}
	if e = os.WriteFile(filepath.Join(staged, ".sha256"), []byte(electronSHA), 0600); e != nil {
		return "", e
	}
	if _, e = os.Stat(dest); !os.IsNotExist(e) {
		return "", errors.New("기존 Electron 캐시를 검증하지 못했습니다. 해당 버전 폴더를 다른 위치로 옮긴 뒤 다시 시도해 주십시오.")
	}
	if e = os.Rename(staged, dest); e != nil {
		return "", e
	}
	return exe, nil
}

func logStatus(root, status string) {
	_ = writeAtomic(filepath.Join(root, "app", ".run", "update-result.txt"), []byte(status+"\n"))
}
func stopInstances(root string, old map[string]launchState) error {
	for _, mode := range []string{"ui", "serv"} {
		s, ok := old[mode]
		if !ok {
			continue
		}
		if e := writeAtomic(portableState(root, mode)+".stop", []byte(s.Nonce)); e != nil {
			return e
		}
	}
	until := time.Now().Add(15 * time.Second)
	for time.Now().Before(until) {
		running := false
		for mode := range old {
			if _, ok := instance(root, mode); ok {
				running = true
				break
			}
		}
		if !running {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("실행 중인 BDDevCrew가 종료되지 않았습니다. 앱을 닫은 뒤 다시 시작해 주십시오.")
}
func processEnv(vars map[string]string) []string {
	out := []string{}
	for _, item := range os.Environ() {
		pair := strings.SplitN(item, "=", 2)
		k := strings.ToUpper(pair[0])
		if _, ok := vars[k]; ok {
			continue
		}
		if k == "BDDEVCREW_GITHUB_TOKEN" || k == "GH_TOKEN" || k == "GITHUB_TOKEN" || k == "ELECTRON_RUN_AS_NODE" || k == "VITE_DEV_SERVER_URL" || k == "NODE_OPTIONS" {
			continue
		}
		out = append(out, item)
	}
	for k, v := range vars {
		out = append(out, k+"="+v)
	}
	return out
}
func startApp(root, exe, version, mode string, restore launchState, status string, args []string, foreground bool) (*exec.Cmd, error) {
	app := appAt(root, version)
	if _, e := os.Stat(filepath.Join(app, "package.json")); e != nil {
		return nil, errors.New("BDDevCrew 실행에 필요한 파일이 없습니다.")
	}
	if _, ok := instance(root, mode); ok {
		return nil, nil
	}
	state := filepath.Dir(portableState(root, mode))
	if e := os.MkdirAll(state, 0755); e != nil {
		return nil, e
	}
	_ = os.Remove(portableState(root, mode) + ".stop")
	argv := []string{app}
	if mode == "serv" {
		if foreground {
			argv[0] = filepath.Join(app, "dist-electron", "bootstrap.cjs")
		}
		argv = append(argv, "--serv")
	} else {
		argv = append(argv, args...)
	}
	cmd := exec.Command(exe, argv...)
	cmd.Dir = root
	vars := map[string]string{"BDDEVCREW_PORTABLE_ROOT": root, "BDDEVCREW_PORTABLE_MODE": mode, "BDDEVCREW_PORTABLE_VERSION": version, "BDDEVCREW_UPDATE_RESULT": status}
	if mode == "serv" && restore.PID != 0 {
		vars["BDDEVCREW_PORT"] = restore.Port
		vars["BDDEVCREW_PUBLIC_URL"] = restore.PublicURL
	}
	if foreground {
		vars["ELECTRON_RUN_AS_NODE"] = "1"
	}
	cmd.Env = processEnv(vars)
	if mode == "serv" {
		serveConsole(cmd, foreground)
	}
	if e := cmd.Start(); e != nil {
		return nil, e
	}
	until := time.Now().Add(30 * time.Second)
	for time.Now().Before(until) {
		if s, ok := instance(root, mode); ok && s.PID == cmd.Process.Pid && s.Version == version {
			if foreground {
				return cmd, nil
			}
			return nil, cmd.Process.Release()
		}
		if !processRunning(cmd.Process.Pid) {
			_ = cmd.Wait()
			return nil, earlyExitError(mode, cmd.ProcessState.ExitCode())
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = cmd.Process.Release()
	return nil, fmt.Errorf("BDDevCrew(%s)의 시작을 확인하지 못했습니다.", mode)
}

func earlyExitError(mode string, code int) error {
	subject := "BDDevCrew 앱이"
	if mode == "serv" {
		subject = "BDDevCrew 서버가"
	}
	if code < 0 {
		return fmt.Errorf("%s 시작을 마치기 전에 종료되었습니다.", subject)
	}
	return fmt.Errorf("%s 시작을 마치기 전에 종료되었습니다. 종료 코드: %d", subject, code)
}

func runLaunch(root string, args []string, p progressSink) error {
	p.stage("check")
	h := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(root))))
	unlock, e := acquireLock(hex.EncodeToString(h[:16]))
	if e != nil {
		return e
	}
	defer func() {
		if unlock != nil {
			unlock()
		}
	}()
	var requested = "ui"
	clean := []string{}
	for _, arg := range args {
		if arg == "--serv" {
			requested = "serv"
		} else {
			clean = append(clean, arg)
		}
	}
	old := map[string]launchState{}
	for _, mode := range []string{"ui", "serv"} {
		if s, ok := instance(root, mode); ok {
			old[mode] = s
		}
	}
	before := activePatch(root)
	if !versionPattern.MatchString(before.version) {
		return errors.New("포터블 설치 정보를 찾을 수 없습니다.")
	}
	self, e := os.Executable()
	if e != nil {
		return e
	}
	u := exec.Command(self, "--internal-update")
	u.Dir = root
	var result []byte
	if p == nil {
		u.Stderr = os.Stderr
		result, e = u.Output()
	} else {
		u.Env = append(os.Environ(), "BDDEVCREW_PROGRESS=1")
		var stdout strings.Builder
		u.Stdout = &stdout
		stderr, pipeErr := u.StderrPipe()
		if pipeErr != nil {
			return pipeErr
		}
		if e = u.Start(); e == nil {
			scanner := bufio.NewScanner(stderr)
			for scanner.Scan() {
				line := scanner.Text()
				var event progressEvent
				if encoded, ok := strings.CutPrefix(line, progressPrefix); ok && json.Unmarshal([]byte(encoded), &event) == nil {
					p(event)
				}
			}
			if scanner.Err() != nil {
				// A non-protocol diagnostic may exceed Scanner's buffer.
				// Drain the pipe so the updater can still finish and exit.
				_, _ = io.Copy(io.Discard, stderr)
			}
			e = u.Wait()
		}
		result = []byte(stdout.String())
	}
	after := activePatch(root)
	version := after.version
	if !versionPattern.MatchString(version) {
		return errors.New("현재 버전 정보가 올바르지 않습니다.")
	}
	status := updateStatus(before, after, string(result), e)
	logStatus(root, status)
	if !after.complete {
		return errors.New("현재 버전의 파일이 손상되었으며 자동 복구를 완료하지 못했습니다. 포터블 설치 파일을 다시 받아 주십시오.")
	}
	p.stage(status)
	exe, e := ensureElectron(p)
	if e != nil {
		return e
	}
	p.stage("start")
	stale := map[string]launchState{}
	for m, s := range old {
		if s.Version != version {
			stale[m] = s
		}
	}
	if len(stale) != 0 {
		if e = stopInstances(root, stale); e != nil {
			return e
		}
	}
	var foreground *exec.Cmd
	var startErr error
	// Bring back an existing server before a UI that shares its local endpoint.
	for _, mode := range []string{"serv", "ui"} {
		s, previous := old[mode]
		if !previous && mode != requested {
			continue
		}
		launchArgs := []string{}
		if mode == requested {
			launchArgs = clean
		}
		cmd, e := startApp(root, exe, version, mode, s, status, launchArgs, requested == "serv" && mode == "serv")
		if e != nil {
			startErr = e
			break
		}
		if cmd != nil {
			foreground = cmd
		}
	}
	if foreground == nil {
		if startErr == nil {
			p.stage("done")
		}
		return startErr
	}
	// Keep the server terminal open, but let a separate launcher check for updates.
	unlock()
	unlock = nil
	if startErr != nil {
		fmt.Fprintln(os.Stderr, "BDDevCrew:", startErr)
	}
	return foreground.Wait()
}
