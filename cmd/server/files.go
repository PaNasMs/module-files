package main

import (
	"bufio"
	"context"
	"encoding/json"
	"github.com/PaNasMs/module-files/internal/cloudfs"
	"github.com/PaNasMs/module-files/internal/localfs"
	"github.com/PaNasMs/module-sdk/auth"
	"github.com/PaNasMs/module-sdk/external"
	"github.com/PaNasMs/module-sdk/transfer"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var thumbnailSlots = make(chan struct{}, 2)

func filesHandler(allowed map[string]bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/private-grant" {
			if r.Method != "POST" {
				w.WriteHeader(405)
				return
			}
			var request struct {
				Grant string `json:"grant"`
				Owner string `json:"owner"`
			}
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&request) != nil {
				w.WriteHeader(400)
				return
			}
			if _, err := auth.LookupPanel(request.Owner, allowed); err != nil {
				w.WriteHeader(403)
				return
			}
			access, err := external.New().Token(r.Context(), request.Grant, request.Owner)
			result := grantReply{Access: access}
			if err != nil {
				result.Error = "Cloud access is unavailable; reconnect this account"
			}
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(result)
			return
		}

		id, e := auth.LookupPanel(r.URL.Query().Get("user"), allowed)
		if e != nil {
			http.Error(w, "access denied", 403)
			return
		}
		mode := "download"
		if r.Method == "PUT" {
			mode = "upload"
		} else if r.Method != "GET" {
			w.WriteHeader(405)
			return
		}
		ctx := r.Context()
		if r.Method == "GET" && r.URL.Query().Get("thumbnail") == "1" {
			mode = "thumbnail"
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			select {
			case thumbnailSlots <- struct{}{}:
				defer func() { <-thumbnailSlots }()
			case <-ctx.Done():
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		target := r.URL.Query().Get("target")
		if strings.HasPrefix(target, "upload-v1:") {
			target = strings.TrimPrefix(target, "upload-v1:")
			if mode != "upload" || !strings.HasPrefix(target, "/") || r.ContentLength < 1 || r.ContentLength > localfs.MaxRangeBody {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mode = "range"
		} else if strings.HasPrefix(target, "archive-list:") {
			target = strings.TrimPrefix(target, "archive-list:")
			if mode != "download" || !cloudfs.IsArchive(target) || len(target) > 8192 {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mode = "archive-list"
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, cloudArchiveTimeout)
			defer cancel()
		} else if strings.HasPrefix(target, "viewer-image:") && mode == "upload" {
			target = strings.TrimPrefix(target, "viewer-image:")
			if r.ContentLength <= 0 || r.ContentLength > 48<<20 || r.URL.Query().Get("replace_revision") == "" {
				w.WriteHeader(400)
				return
			}
			mode = "edit-image"
		} else if strings.HasPrefix(target, "viewer:") {
			target = strings.TrimPrefix(target, "viewer:")
			if mode == "upload" {
				if r.ContentLength < 0 || r.ContentLength > 4<<20 || r.URL.Query().Get("replace_revision") == "" {
					w.WriteHeader(400)
					return
				}
				mode = "edit"
			}
		}
		if mode != "archive-list" && len(target) > 1024 {
			w.WriteHeader(400)
			return
		}
		// direct=1 asks only for a provider link the browser can download from; no content is sent.
		direct := r.Method == "GET" && mode == "download" && r.URL.Query().Get("direct") == "1"
		if direct {
			if !cloudfs.IsCloud(target) {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			mode = "link"
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
		}
		executable, err := os.Executable()
		if err != nil {
			w.WriteHeader(503)
			return
		}
		cmd := exec.CommandContext(ctx, "/usr/bin/nsenter", "--mount=/proc/1/ns/mnt", "--", executable, "content", mode, id.Username, target, strconv.FormatInt(r.ContentLength, 10), r.URL.Query().Get("replace_revision"))
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
		cmd.WaitDelay = 5 * time.Second
		if mode == "range" {
			cmd.Stdin = r.Body
			raw, runErr := cmd.Output()
			if runErr != nil || !json.Valid(raw) {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write(raw)
			return
		}
		if mode == "upload" || mode == "edit" || mode == "edit-image" {
			if r.ContentLength < 0 {
				w.WriteHeader(411)
				return
			}
			cmd.Stdin = r.Body
			cmd.Stderr = os.Stderr
			if e = cmd.Run(); e != nil {
				log.Printf("upload failed user=%s expected=%d: %v", id.Username, r.ContentLength, e)
				if mode == "upload" {
					http.Error(w, "upload failed or file already exists", http.StatusConflict)
				} else {
					http.Error(w, "Save not confirmed. Check the file before retrying.", http.StatusConflict)
				}
				return
			}
			w.WriteHeader(204)
			return
		}
		if direct {
			out, e := cmd.Output()
			link := strings.TrimSuffix(strings.TrimPrefix(string(out), "LINK "), "\n")
			w.Header().Set("Cache-Control", "no-store")
			if e != nil || !strings.HasPrefix(string(out), "LINK ") || !cloudfs.DirectLinkHost(link) {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"url": link})
			return
		}
		pipe, e := cmd.StdoutPipe()
		if e != nil {
			w.WriteHeader(503)
			return
		}
		if e = cmd.Start(); e != nil {
			w.WriteHeader(503)
			return
		}
		waited := false
		defer func() {
			if !waited {
				cmd.Wait()
			}
		}()
		defer pipe.Close()
		reader := bufio.NewReader(pipe)
		line, e := reader.ReadSlice('\n')
		size, sizeErr := strconv.ParseInt(strings.TrimSuffix(strings.TrimPrefix(string(line), "OK "), "\n"), 10, 64)
		if e != nil || !strings.HasPrefix(string(line), "OK ") || sizeErr != nil || size < 0 {
			w.WriteHeader(403)
			return
		}
		if mode == "thumbnail" {
			w.Header().Set("Content-Type", "image/jpeg")
		} else {
			w.Header().Set("Content-Type", "application/octet-stream")
		}
		transfer.Stream(w, reader, size, func() error { waited = true; return cmd.Wait() })
	}
}
