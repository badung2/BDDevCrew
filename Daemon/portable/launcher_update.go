package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const launcherName = "crew-launcher.exe"
const launcherSignature = "crew-launcher.sig"
const launcherMaxBytes = 24 << 20
const launcherContext = "BDDevCrew Windows x64 launcher v1\n"

func signedLauncher(dir string, key ed25519.PublicKey) (string, error) {
	file := filepath.Join(dir, launcherName)
	body, e := readBounded(file, launcherMaxBytes)
	if e != nil {
		return "", e
	}
	if len(body) < 2 || string(body[:2]) != "MZ" {
		return "", errors.New("런처 실행 파일의 형식이 올바르지 않습니다.")
	}
	sig, e := readBounded(filepath.Join(dir, launcherSignature), 256)
	if e != nil {
		return "", e
	}
	decoded, e := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig)))
	if e != nil || len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, append([]byte(launcherContext), body...), decoded) {
		return "", errors.New("런처 서명을 검증하지 못했습니다.")
	}
	return file, nil
}
func readBounded(path string, max int64) ([]byte, error) {
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	if fi, e := f.Stat(); e != nil || !fi.Mode().IsRegular() || fi.Size() > max {
		return nil, errors.New("런처 파일의 크기 또는 형식이 올바르지 않습니다.")
	}
	b, e := io.ReadAll(io.LimitReader(f, max+1))
	if int64(len(b)) > max {
		return nil, errors.New("런처 파일 크기가 제한을 초과했습니다.")
	}
	return b, e
}
func stageLauncher(root, dst string, key ed25519.PublicKey) error {
	// An app-only patch retains the last verified launcher.
	if _, e := os.Lstat(filepath.Join(dst, launcherName)); !os.IsNotExist(e) {
		_, e = signedLauncher(dst, key)
		return e
	}
	if _, e := os.Lstat(filepath.Join(dst, launcherSignature)); !os.IsNotExist(e) {
		return errors.New("런처 실행 파일이 없습니다.")
	}
	current := readValue(filepath.Join(root, "app", "current.txt"))
	if !versionPattern.MatchString(current) {
		return errors.New("현재 버전 정보가 올바르지 않습니다.")
	}
	from := appAt(root, current)
	if _, e := signedLauncher(from, key); e != nil {
		return nil
	}
	for _, name := range []string{launcherName, launcherSignature} {
		b, e := readBounded(filepath.Join(from, name), launcherMaxBytes)
		if e != nil {
			return e
		}
		if e = os.WriteFile(filepath.Join(dst, name), b, 0600); e != nil {
			return e
		}
	}
	_, e := signedLauncher(dst, key)
	return e
}
func delegateLauncher(root string, args []string) (bool, error) {
	self, e := os.Executable()
	if e != nil {
		return false, e
	}
	if strings.EqualFold(filepath.Base(self), launcherName) {
		return false, nil
	}
	v := readValue(filepath.Join(root, "app", "current.txt"))
	// Start repairs from the base executable rather than locking the signed
	// launcher inside the damaged directory that the updater must replace.
	if !versionComplete(root, v) {
		return false, nil
	}
	k, e := base64.StdEncoding.DecodeString(publicKey)
	if e != nil {
		return false, nil
	}
	exe, e := signedLauncher(appAt(root, v), ed25519.PublicKey(k))
	if e != nil {
		return false, nil
	} // An invalid replacement cannot disable the bundled launcher.
	cmd := exec.Command(exe, args...)
	cmd.Dir = root
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	return true, cmd.Run()
}
