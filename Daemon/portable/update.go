package main

import (
	"archive/zip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const repo = "badung2/BDDevCrew"
const maxPatch = 64 << 20
const maxRuntime = 350 << 20

var versionPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})\.(0|[1-9][0-9]{0,7})$`)
var shaPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
var windowsDevice = regexp.MustCompile(`^(COM|LPT)[0-9]$`)
var safeName = regexp.MustCompile(`^[A-Za-z0-9_./-]+$`)
var publicKey string
var electronVersion string
var electronSHA string

type manifest struct {
	Schema                           int
	Version, Baseline, Asset, SHA256 string
	Bytes                            int64
}
type release struct {
	Tag    string `json:"tag_name"`
	Assets []struct {
		ID   uint64
		Name string
	}
}

func compareVersion(a, b string) int {
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		ai, _ := strconv.Atoi(as[i])
		bi, _ := strconv.Atoi(bs[i])
		if ai > bi {
			return 1
		}
		if ai < bi {
			return -1
		}
	}
	return 0
}

func validateManifest(raw, sig []byte, key ed25519.PublicKey, tag, baseline string) (manifest, error) {
	var m manifest
	signature, e := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig)))
	if e != nil || len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, raw, signature) {
		return m, errors.New("invalid patch signature")
	}
	if json.Unmarshal(raw, &m) != nil || m.Schema != 1 || !versionPattern.MatchString(m.Version) || m.Version != tag ||
		!shaPattern.MatchString(m.SHA256) || m.Bytes < 1 || m.Bytes > maxPatch || m.Asset != "BDDevCrew-app-"+m.Version+".zip" {
		return m, errors.New("invalid patch manifest")
	}
	if m.Baseline != baseline {
		return m, errors.New("this update requires a new portable base ZIP")
	}
	return m, nil
}

func fetcher(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if r.URL.Scheme != "https" || !approvedHost(r.URL) || len(via) >= 6 {
			return errors.New("unapproved download redirect")
		}
		if r.URL.Hostname() != "api.github.com" {
			r.Header.Del("Authorization")
		}
		return nil
	}}
}
func approvedHost(u *url.URL) bool {
	switch u.Hostname() {
	case "api.github.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com":
		return u.Port() == ""
	}
	return false
}
func request(client *http.Client, addr, accept, token string) (*http.Response, error) {
	req, e := http.NewRequest("GET", addr, nil)
	if e != nil {
		return nil, e
	}
	if req.URL.Scheme != "https" || !approvedHost(req.URL) {
		return nil, errors.New("unapproved download host")
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", "BDDevCrew-Portable")
	if token != "" && req.URL.Hostname() == "api.github.com" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, e := client.Do(req)
	if e != nil {
		return nil, errors.New("GitHub request failed")
	}
	if res.StatusCode != 200 {
		res.Body.Close()
		return nil, fmt.Errorf("GitHub HTTP %d", res.StatusCode)
	}
	return res, nil
}
func data(addr, accept, token string, limit int64) ([]byte, error) {
	r, e := request(fetcher(12*time.Second), addr, accept, token)
	if e != nil {
		return nil, e
	}
	defer r.Body.Close()
	b, e := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if e != nil {
		return nil, e
	}
	if int64(len(b)) > limit {
		return nil, errors.New("metadata too large")
	}
	return b, nil
}

type countWriter struct {
	done, total int64
	last        time.Time
	progress    progressSink
	stage       string
}

func (w *countWriter) Write(b []byte) (int, error) {
	w.done += int64(len(b))
	now := time.Now()
	if w.last.IsZero() || now.Sub(w.last) >= 100*time.Millisecond || w.done == w.total {
		w.progress(progressEvent{Stage: w.stage, Done: w.done, Total: w.total})
		w.last = now
	}
	return len(b), nil
}
func download(dst, addr, token string, max, expected int64, digest string, p progressSink, stage, verify string) error {
	p.stage(stage)
	r, e := request(fetcher(5*time.Minute), addr, "application/octet-stream", token)
	if e != nil {
		return e
	}
	defer r.Body.Close()
	f, e := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	h := sha256.New()
	var out io.Writer = io.MultiWriter(f, h)
	if p != nil {
		total := expected
		if total == 0 && r.ContentLength > 0 && r.ContentLength <= max {
			total = r.ContentLength
		}
		out = io.MultiWriter(out, &countWriter{total: total, progress: p, stage: stage})
	}
	n, e := io.Copy(out, io.LimitReader(r.Body, max+1))
	c := f.Close()
	if e != nil {
		return e
	}
	if c != nil {
		return c
	}
	p.stage(verify)
	if n > max || (expected > 0 && n != expected) || hex.EncodeToString(h.Sum(nil)) != digest {
		return errors.New("download hash or size mismatch")
	}
	return nil
}
func hashFile(name, digest string) bool {
	f, e := os.Open(name)
	if e != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(h, io.LimitReader(f, maxRuntime+1))
	return e == nil && n <= maxRuntime && hex.EncodeToString(h.Sum(nil)) == digest
}

func unpack(src, dst string, limit uint64, allow func(string) bool) error {
	z, e := zip.OpenReader(src)
	if e != nil {
		return e
	}
	defer z.Close()
	if len(z.File) > 10000 {
		return errors.New("too many ZIP entries")
	}
	seen := map[string]bool{}
	var total uint64
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		if !safeName.MatchString(name) || name != path.Clean(name) || strings.HasPrefix(name, "/") || name == "." ||
			name == ".." || strings.HasPrefix(name, "../") || !allow(name) {
			return errors.New("invalid ZIP path")
		}
		for _, segment := range strings.Split(name, "/") {
			upper := strings.ToUpper(strings.Split(segment, ".")[0])
			if strings.HasSuffix(segment, ".") || upper == "CON" || upper == "NUL" || upper == "AUX" || upper == "PRN" ||
				windowsDevice.MatchString(upper) {
				return errors.New("invalid Windows ZIP path")
			}
		}
		key := strings.ToLower(name)
		if seen[key] {
			return errors.New("duplicate ZIP entry")
		}
		seen[key] = true
		dest := filepath.Join(dst, filepath.FromSlash(name))
		if f.FileInfo().IsDir() {
			if e = os.MkdirAll(dest, 0755); e != nil {
				return e
			}
			continue
		}
		if !f.Mode().IsRegular() || f.UncompressedSize64 > limit-total {
			return errors.New("invalid ZIP entry or size")
		}
		total += f.UncompressedSize64
		if e = os.MkdirAll(filepath.Dir(dest), 0755); e != nil {
			return e
		}
		reader, e := f.Open()
		if e != nil {
			return e
		}
		out, e := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			reader.Close()
			return e
		}
		n, e := io.Copy(out, io.LimitReader(reader, int64(f.UncompressedSize64)+1))
		c := out.Close()
		reader.Close()
		if e != nil {
			return e
		}
		if c != nil {
			return c
		}
		if uint64(n) != f.UncompressedSize64 {
			return errors.New("ZIP entry size mismatch")
		}
	}
	return nil
}

var required = []string{"dist/index.html", "dist-electron/main.cjs", "dist-electron/preload.cjs", "dist-electron/daemon.cjs", "dist-electron/bootstrap.cjs"}

func patchPath(name string) bool {
	return name == launcherName || name == launcherSignature || name == "dist" || name == "dist-electron" || strings.HasPrefix(name, "dist/") || strings.HasPrefix(name, "dist-electron/")
}
func assetAPI(id uint64) string {
	return fmt.Sprintf("https://api.github.com/repos/%s/releases/assets/%d", repo, id)
}
func readValue(name string) string {
	b, e := os.ReadFile(name)
	if e != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}
func versionComplete(dir string) bool {
	if _, err := os.Stat(dir); os.IsNotExist(err) {
		return true
	}
	for _, rel := range required {
		fi, err := os.Stat(filepath.Join(dir, rel))
		if err != nil || !fi.Mode().IsRegular() {
			return false
		}
	}
	return true
}

func writeAtomic(name string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
		return err
	}
	f, e := os.CreateTemp(filepath.Dir(name), ".tmp-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(b)
	if e == nil {
		e = f.Sync()
	}
	c := f.Close()
	if e != nil {
		return e
	}
	if c != nil {
		return c
	}
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if lastErr = os.Rename(f.Name(), name); lastErr == nil {
			return nil
		}
		time.Sleep(80 * time.Millisecond)
	}
	return lastErr
}
func appAt(root, version string) string {
	return filepath.Join(root, "app", "versions", version)
}

func runUpdater(root string) (bool, error) {
	token := strings.TrimSpace(os.Getenv("BDDEVCREW_GITHUB_TOKEN"))
	api := "https://api.github.com/repos/" + repo + "/releases/latest"
	current := readValue(filepath.Join(root, "app", "current.txt"))
	baseline := readValue(filepath.Join(root, "app", "baseline.txt"))
	if !versionPattern.MatchString(current) || !shaPattern.MatchString(baseline) {
		return false, errors.New("portable base metadata missing")
	}
	raw, e := data(api, "application/vnd.github+json", token, 1<<20)
	if e != nil {
		return false, e
	}
	var r release
	if json.Unmarshal(raw, &r) != nil || !strings.HasPrefix(r.Tag, "v") {
		return false, errors.New("invalid release")
	}
	v := strings.TrimPrefix(r.Tag, "v")
	if !versionPattern.MatchString(v) {
		return false, errors.New("release tag is not a supported version")
	}
	cmp := compareVersion(v, current)
	if cmp < 0 || (cmp == 0 && versionComplete(appAt(root, current))) {
		return false, nil
	}
	assets := map[string]uint64{}
	for _, a := range r.Assets {
		if assets[a.Name] != 0 {
			return false, errors.New("duplicate release asset")
		}
		assets[a.Name] = a.ID
	}
	for _, n := range []string{"bddevcrew-patch.json", "bddevcrew-patch.sig", "BDDevCrew-app-" + v + ".zip"} {
		if assets[n] == 0 {
			return false, errors.New("release files incomplete")
		}
	}
	childProgress(progressEvent{Stage: "manifest"})
	raw, e = data(assetAPI(assets["bddevcrew-patch.json"]), "application/octet-stream", token, 8192)
	if e != nil {
		return false, e
	}
	sig, e := data(assetAPI(assets["bddevcrew-patch.sig"]), "application/octet-stream", token, 1024)
	if e != nil {
		return false, e
	}
	key, e := base64.StdEncoding.DecodeString(publicKey)
	if e != nil {
		return false, e
	}
	m, e := validateManifest(raw, sig, ed25519.PublicKey(key), v, baseline)
	if e != nil {
		return false, e
	}
	return installPatch(root, m, func(file string) error {
		return download(file, assetAPI(assets[m.Asset]), token, maxPatch, m.Bytes, m.SHA256, childProgress, "patch-download", "patch-verify")
	})
}

func installPatch(root string, m manifest, get func(string) error) (bool, error) {
	versions := filepath.Join(root, "app", "versions")
	stage, e := os.MkdirTemp(versions, ".incoming-")
	if e != nil {
		return false, e
	}
	defer os.RemoveAll(stage)
	zipFile := filepath.Join(stage, "patch.zip")
	if e = get(zipFile); e != nil {
		return false, e
	}
	fi, e := os.Stat(zipFile)
	if e != nil {
		return false, e
	}
	if fi.Size() != m.Bytes || !hashFile(zipFile, m.SHA256) {
		return false, errors.New("patch hash or size mismatch")
	}
	childProgress(progressEvent{Stage: "patch-stage"})
	payload := filepath.Join(stage, "app")
	if e = unpack(zipFile, payload, 220<<20, patchPath); e != nil {
		return false, e
	}
	for _, rel := range required {
		if fi, e := os.Stat(filepath.Join(payload, rel)); e != nil || !fi.Mode().IsRegular() {
			return false, errors.New("missing required patch file: " + rel)
		}
	}
	if e = installStatic(root, payload, m.Version); e != nil {
		return false, e
	}
	key, _ := base64.StdEncoding.DecodeString(publicKey)
	if e = stageLauncher(root, payload, ed25519.PublicKey(key)); e != nil {
		return false, e
	}
	childProgress(progressEvent{Stage: "patch-apply"})
	if e = os.WriteFile(filepath.Join(payload, ".complete"), []byte(m.SHA256+"\n"), 0600); e != nil {
		return false, e
	}
	target := appAt(root, m.Version)
	if _, e = os.Stat(target); e == nil {
		if readValue(filepath.Join(root, "app", "current.txt")) == m.Version && versionComplete(target) {
			return false, nil
		}
		if e = os.RemoveAll(target); e != nil {
			return false, e
		}
	} else if !os.IsNotExist(e) {
		return false, e
	}
	if e = os.Rename(payload, target); e != nil {
		return false, e
	}
	if e = writeAtomic(filepath.Join(root, "app", "current.txt"), []byte(m.Version+"\n")); e != nil {
		os.RemoveAll(target)
		return false, e
	}
	return true, nil
}

func installStatic(root, dst, version string) error {
	seed := filepath.Join(root, "app", "seed")
	raw, e := os.ReadFile(filepath.Join(seed, "package.json"))
	if e != nil {
		return e
	}
	var pkg map[string]any
	if json.Unmarshal(raw, &pkg) != nil || pkg["main"] != "dist-electron/bootstrap.cjs" {
		return errors.New("invalid portable config")
	}
	pkg["version"] = version
	raw, e = json.Marshal(pkg)
	if e != nil {
		return e
	}
	if e = os.WriteFile(filepath.Join(dst, "package.json"), raw, 0600); e != nil {
		return e
	}
	for _, dir := range []string{"assets", "bundled-plugins"} {
		from := filepath.Join(seed, dir)
		if e = filepath.WalkDir(from, func(src string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, e := filepath.Rel(from, src)
			if e != nil {
				return e
			}
			target := filepath.Join(dst, dir, rel)
			if d.IsDir() {
				return os.MkdirAll(target, 0755)
			}
			if !d.Type().IsRegular() {
				return errors.New("invalid static resource")
			}
			in, e := os.ReadFile(src)
			if e != nil {
				return e
			}
			return os.WriteFile(target, in, 0600)
		}); e != nil {
			return e
		}
	}
	return nil
}
