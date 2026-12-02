package main

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fixtureTransport func(*http.Request) (*http.Response, error)

func (f fixtureTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRelease(t *testing.T) {
	root := t.TempDir()
	app := filepath.Join(root, "app")
	for _, p := range []string{"versions", "seed/assets", "seed/bundled-plugins"} {
		if e := os.MkdirAll(filepath.Join(app, p), 0755); e != nil {
			t.Fatal(e)
		}
	}
	seedPkg := []byte(`{"version":"0.1.3","main":"dist-electron/bootstrap.cjs"}`)
	os.WriteFile(filepath.Join(app, "seed", "package.json"), seedPkg, 0600)
	baseline := strings.Repeat("a", 64)
	os.WriteFile(filepath.Join(app, "baseline.txt"), []byte(baseline), 0600)
	os.WriteFile(filepath.Join(app, "current.txt"), []byte("0.1.3"), 0600)
	var zipBytes bytes.Buffer
	w := zip.NewWriter(&zipBytes)
	for _, n := range required {
		x, e := w.Create(n)
		if e != nil {
			t.Fatal(e)
		}
		io.WriteString(x, n)
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	digest := sha256.Sum256(zipBytes.Bytes())
	raw, _ := json.Marshal(manifest{Schema: 1, Version: "0.1.4", Baseline: baseline, Asset: "BDDevCrew-app-0.1.4.zip", SHA256: hex.EncodeToString(digest[:]), Bytes: int64(zipBytes.Len())})
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	oldKey := publicKey
	publicKey = base64.StdEncoding.EncodeToString(pub)
	defer func() { publicKey = oldKey }()
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, raw))
	n := 0
	tag := "0.1.3"
	signature := sig
	asset := zipBytes.Bytes()
	old := http.DefaultTransport
	defer func() { http.DefaultTransport = old }()
	http.DefaultTransport = fixtureTransport(func(r *http.Request) (*http.Response, error) {
		n++
		res := []byte{}
		switch {
		case strings.HasSuffix(r.URL.Path, "/latest"):
			res = []byte(fmt.Sprintf(`{"tag_name":"v%s","assets":[{"id":1,"name":"bddevcrew-patch.json"},{"id":2,"name":"bddevcrew-patch.sig"},{"id":3,"name":"BDDevCrew-app-0.1.4.zip"}]}`, tag))
		case strings.HasSuffix(r.URL.Path, "/1"):
			res = raw
		case strings.HasSuffix(r.URL.Path, "/2"):
			res = []byte(signature)
		case strings.HasSuffix(r.URL.Path, "/3"):
			res = asset
		default:
			t.Fatalf("unexpected route %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(res)), Header: make(http.Header)}, nil
	})
	pointer := filepath.Join(app, "current.txt")
	base := appAt(root, "0.1.3")
	for _, file := range required {
		path := filepath.Join(base, file)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(file), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "package.json"), seedPkg, 0600); err != nil {
		t.Fatal(err)
	}
	if got, e := runUpdater(root); got || e != nil || n != 1 {
		t.Fatalf("current = %t %v requests=%d", got, e, n)
	}
	tag = "0.1.4"
	signature = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{'x'}, 64))
	if got, e := runUpdater(root); got || e == nil || readValue(pointer) != "0.1.3" {
		t.Fatalf("tampered signature = %t %v", got, e)
	}
	signature = sig
	asset = []byte("corrupted zip")
	if got, e := runUpdater(root); got || e == nil || readValue(pointer) != "0.1.3" {
		t.Fatalf("corrupted payload = %t %v", got, e)
	}
	asset = zipBytes.Bytes()
	before := activePatch(root)
	if got, e := runUpdater(root); !got || e != nil || readValue(pointer) != "0.1.4" {
		t.Fatalf("update = %t %v", got, e)
	}
	after := activePatch(root)
	for _, reply := range []string{"", "unexpected console output", "updated\r\n"} {
		if status := updateStatus(before, after, reply, io.ErrUnexpectedEOF); status != "updated" {
			t.Errorf("committed patch with disrupted reply %q: %s", reply, status)
		}
	}
	if status := updateStatus(before, before, "", io.ErrUnexpectedEOF); status != "unavailable" {
		t.Errorf("unchanged installation with missing reply: %s", status)
	}
	if status := updateStatus(after, after, "current\r\n", nil); status != "current" {
		t.Errorf("already current: %s", status)
	}
	for _, missing := range []string{required[0], "package.json", ".complete", ""} {
		t.Run("repair "+missing, func(t *testing.T) {
			path := filepath.Join(appAt(root, after.version), missing)
			if err := os.RemoveAll(path); err != nil {
				t.Fatal(err)
			}
			damaged := activePatch(root)
			for _, reply := range []string{"updated", "current"} {
				if status := updateStatus(damaged, damaged, reply, nil); status != "unavailable" {
					t.Errorf("incomplete patch with %q reply: %s", reply, status)
				}
			}
			if got, e := runUpdater(root); !got || e != nil {
				t.Fatalf("same-version repair = %t %v", got, e)
			}
			if status := updateStatus(damaged, activePatch(root), "", io.ErrUnexpectedEOF); status != "updated" {
				t.Errorf("committed same-version repair with disrupted reply: %s", status)
			}
		})
	}
	b, e := os.ReadFile(filepath.Join(appAt(root, "0.1.4"), "dist", "index.html"))
	if e != nil || string(b) != "dist/index.html" {
		t.Fatal("installed file mismatch")
	}
}
func TestArchiveRejectsTraversal(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "bad.zip")
	f, _ := os.Create(archive)
	w := zip.NewWriter(f)
	dst, _ := w.Create("dist/../escape.txt")
	io.WriteString(dst, "bad")
	w.Close()
	f.Close()
	if err := unpack(archive, filepath.Join(dir, "out"), 100, patchPath); err == nil {
		t.Fatal("unsafe path accepted")
	}
	if _, err := os.Stat(filepath.Join(dir, "out", "escape.txt")); !os.IsNotExist(err) {
		t.Fatal("escape file exists")
	}
}

func TestLauncherSignatureAndReuse(t *testing.T) {
	root := t.TempDir()
	current := appAt(root, "0.1.4")
	next := appAt(root, "0.1.5")
	invalid := appAt(root, "0.1.6")
	for _, dir := range []string{current, next, invalid} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "app", "current.txt"), []byte("0.1.4"), 0600); err != nil {
		t.Fatal(err)
	}
	key, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	exe := []byte("MZ fixture executable")
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, append([]byte(launcherContext), exe...)))
	for _, pair := range []struct {
		path string
		data []byte
	}{
		{filepath.Join(current, launcherName), exe}, {filepath.Join(current, launcherSignature), []byte(sig)},
		{filepath.Join(invalid, launcherName), []byte("MZ modified")}, {filepath.Join(invalid, launcherSignature), []byte(sig)},
	} {
		if err := os.WriteFile(pair.path, pair.data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := stageLauncher(root, next, key); err != nil {
		t.Fatal(err)
	}
	t.Run("damaged version does not delegate its launcher", func(t *testing.T) {
		oldKey := publicKey
		publicKey = base64.StdEncoding.EncodeToString(key)
		t.Cleanup(func() { publicKey = oldKey })
		if delegated, err := delegateLauncher(root, nil); delegated || err != nil {
			t.Fatalf("damaged installation delegated the signed launcher: %t, %v", delegated, err)
		}
	})
	if _, err := signedLauncher(next, key); err != nil {
		t.Fatal(err)
	}
	if err := stageLauncher(root, invalid, key); err == nil {
		t.Fatal("tampered launcher was accepted")
	}
	if readValue(filepath.Join(root, "app", "current.txt")) != "0.1.4" {
		t.Fatal("version pointer changed")
	}
	if err := os.Remove(filepath.Join(invalid, launcherName)); err != nil {
		t.Fatal(err)
	}
	if err := stageLauncher(root, invalid, key); err == nil {
		t.Fatal("orphan signature was accepted")
	}
}
