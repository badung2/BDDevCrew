package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func main() {
	// Windows mutex ownership is bound to the calling OS thread.
	runtime.LockOSThread()
	args := os.Args[1:]
	internal := len(args) == 1 && args[0] == "--internal-update"
	gui := true
	for _, a := range args {
		if a == "--serv" || a == "--internal-update" {
			gui = false
		}
	}
	if !gui && !internal {
		attachParentConsole()
	} else if gui {
		enableUpdaterDPI()
	}
	root, err := rootPath()
	if err == nil {
		if internal {
			// The normal entry point holds the install lock while this isolated updater runs.
			digest := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(root))))
			release, lockError := acquireLock("apply-" + hex.EncodeToString(digest[:16]))
			if lockError != nil {
				fmt.Fprintln(os.Stderr, lockError)
				os.Exit(1)
			}
			var updated bool
			updated, err = runUpdater(root)
			release()
			if err == nil {
				result := "current"
				if updated {
					result = "updated"
				}
				// This is a pipe protocol, not console output. Do not attach a
				// console or replace the inherited stdout/stderr handles.
				_, err = fmt.Fprintln(os.Stdout, result)
			}
		} else {
			var delegated bool
			delegated, err = delegateLauncher(root, args)
			if delegated {
				if err != nil {
					os.Exit(1)
				}
				return
			}
			if err == nil {
				if gui {
					p := newStartupProgress()
					err = runLaunch(root, args, p.push)
					if err != nil {
						p.push(progressEvent{Stage: "error"})
						startupError(err)
						gui = false // Already presented the error.
					}
					p.close()
				} else {
					err = runLaunch(root, args, nil)
				}
			}
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "BDDevCrew:", err)
		if gui {
			startupError(err)
		}
		os.Exit(1)
	}
}
