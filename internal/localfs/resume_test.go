package localfs

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"testing"

	"golang.org/x/sys/unix"
)

func uploadIdentity(bytes string) uploadRequest {
	return uploadRequest{Size: int64(len(bytes)), Digest: fmt.Sprintf("%x", sha256.Sum256([]byte(bytes)))}
}

func (r uploadRequest) call(t *testing.T, path, revision, op string, offset int64, payload string) UploadResult {
	t.Helper()
	r.Op = op
	r.Offset = offset
	header, _ := json.Marshal(r)
	body := string(header) + "\n" + payload
	reply, err := UploadRange(t.Context(), path, revision, strings.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	return reply
}

func TestUploadResumeAndReconcile(t *testing.T) {
	root := t.TempDir()
	path := root + "/report:name"
	r := uploadIdentity("new content")
	if reply := r.call(t, path, "", "append", 0, "new "); reply.Offset != 4 {
		t.Fatal(reply)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("published incomplete file")
	}
	if reply := r.call(t, path, "", "append", 0, "new "); reply.Failure != "offset" {
		t.Fatal(reply)
	}
	if reply := r.call(t, path, "", "commit", 0, ""); reply.Failure != "offset" {
		t.Fatal(reply)
	}
	for _, reply := range []UploadResult{
		uploadIdentity("bad content").call(t, path, "", "status", 0, ""),
		r.call(t, path+"2", "", "status", 0, ""),
	} {
		if reply.Offset != 0 || reply.Done {
			t.Fatal("crossed identities", reply)
		}
	}
	if reply := r.call(t, path, "", "status", 0, ""); reply.Offset != 4 {
		t.Fatal(reply)
	}
	if reply := r.call(t, path, "", "append", 4, "content"); reply.Offset != 11 {
		t.Fatal(reply)
	}
	content(t, root+"/"+r.folder(path, "")+"/content", "new content")
	for _, op := range []string{"commit", "status"} {
		if reply := r.call(t, path, "", op, 0, ""); !reply.Done || reply.Offset != 11 {
			t.Fatal(reply)
		}
	}
	content(t, path, "new content")
	if entries, _ := os.ReadDir(root); len(entries) != 1 {
		t.Fatal("stage leaked")
	}
}

func TestUploadResumeInterruptedAndCancelled(t *testing.T) {
	root := t.TempDir()
	path := root + "/file"
	r := uploadIdentity("abcdef")
	r.call(t, path, "", "append", 0, "ab")
	r.Op = "append"
	r.Offset = 2
	header, _ := json.Marshal(r)
	body := string(header) + "\ncd"
	if _, err := UploadRange(t.Context(), path, "", strings.NewReader(body), int64(len(body)+2)); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := UploadRange(cancelled, path, "", strings.NewReader(body), int64(len(body))); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if reply := r.call(t, path, "", "status", 0, ""); reply.Offset != 2 {
		t.Fatal(reply)
	}
	// A killed worker can leave just a prefix of its final write.
	stage := root + "/" + r.folder(path, "") + "/content"
	if err := os.WriteFile(stage, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := r.call(t, path, "", "status", 0, ""); reply.Offset != 3 {
		t.Fatal(reply)
	}
	r.call(t, path, "", "append", 3, "def")
	r.call(t, path, "", "cancel", 0, "")
	r.call(t, path, "", "cancel", 0, "")
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatal("cancel leaked staging data")
	}
}

func TestUploadResumeIntegrityAndReplacement(t *testing.T) {
	root := t.TempDir()
	path := root + "/file"
	r := uploadIdentity("after")
	put(t, path, "before")
	revision, _ := Revision(path)
	r.call(t, path, revision, "append", 0, "wrong")
	if reply := r.call(t, path, revision, "commit", 0, ""); reply.Failure != "checksum" {
		t.Fatal(reply)
	}
	content(t, path, "before")
	if reply := r.call(t, path, revision, "status", 0, ""); reply.Offset != 0 {
		t.Fatal(reply)
	}
	r.call(t, path, revision, "append", 0, "after")
	put(t, path, "changed")
	if reply := r.call(t, path, revision, "commit", 0, ""); reply.Failure != "conflict" {
		t.Fatal(reply)
	}
	content(t, path, "changed")
	r.call(t, path, revision, "cancel", 0, "")
	revision, _ = Revision(path)
	r.call(t, path, revision, "append", 0, "after")
	if reply := r.call(t, path, revision, "commit", 0, ""); !reply.Done {
		t.Fatal(reply)
	}
	content(t, path, "after")
	if entries, _ := os.ReadDir(root); len(entries) != 1 {
		t.Fatal("replacement leaked staging data")
	}
}

func TestUploadResumePrivateStage(t *testing.T) {
	for _, kind := range []string{"directory-link", "readable", "symlink", "hardlink", "revoked"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			path := root + "/file"
			r := uploadIdentity("hello")
			dir := root + "/" + r.folder(path, "")
			victim := root + "/keep"
			put(t, victim, "safe")
			var err error
			if kind == "directory-link" {
				err = os.Symlink(root, dir)
			} else {
				err = os.Mkdir(dir, 0700)
			}
			if err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "readable":
				err = os.Chmod(dir, 0755)
			case "symlink":
				err = os.Symlink(victim, dir+"/content")
			case "hardlink":
				err = os.Link(victim, dir+"/content")
			case "revoked":
				if os.Geteuid() == 0 {
					t.Skip("root bypasses Unix permissions")
				}
				r.call(t, path, "", "append", 0, "safe")
				err = os.Chmod(root, 0500)
				defer os.Chmod(root, 0700)
			}
			if err != nil {
				t.Fatal(err)
			}
			r.Op = "append"
			if kind == "hardlink" || kind == "revoked" {
				r.Offset = 4
			}
			header, _ := json.Marshal(r)
			body := string(header) + "\nx"
			reply, err := UploadRange(t.Context(), path, "", strings.NewReader(body), int64(len(body)))
			if err == nil {
				t.Fatalf("accepted unsafe partial %+v", reply)
			}
			content(t, victim, "safe")
		})
	}
}

func TestUploadResumeMalformedRequests(t *testing.T) {
	r := uploadIdentity("hello")
	path := t.TempDir() + "/file"
	for _, reply := range []UploadResult{
		r.call(t, path, "", "append", -1, "a"), r.call(t, path, "", "append", 5, "x"),
		r.call(t, path, "", "append", 0, ""), r.call(t, path, "", "status", 0, "x"), r.call(t, path, "", "delete", 0, ""),
		(uploadRequest{Digest: "../elsewhere", Size: 1}).call(t, path, "", "append", 0, "x"),
	} {
		if reply.Failure != "invalid" {
			t.Fatal(reply)
		}
	}
}

func TestUploadResumeSimultaneousWrites(t *testing.T) {
	root := t.TempDir()
	path := root + "/file"
	r := uploadIdentity("hello")
	r.call(t, path, "", "append", 0, "h")
	dir, err := os.Open(root + "/" + r.folder(path, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	if err = unix.Flock(int(dir.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	if reply := r.call(t, path, "", "cancel", 0, ""); reply.Failure != "busy" {
		t.Fatal(reply)
	}
	if err = unix.Flock(int(dir.Fd()), unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	replies := make(chan UploadResult, 2)
	for range 2 {
		group.Go(func() { replies <- r.call(t, path, "", "append", 1, "ello") })
	}
	group.Wait()
	close(replies)
	winners := 0
	for reply := range replies {
		if reply.Offset == 5 {
			winners++
		} else if reply.Failure != "offset" && reply.Failure != "busy" {
			t.Fatal(reply)
		}
	}
	if winners != 1 {
		t.Fatal("duplicate append")
	}
	if !r.call(t, path, "", "commit", 0, "").Done {
		t.Fatal("commit failed")
	}
	content(t, path, "hello")
}

func TestResumeReplacementHandoff(t *testing.T) {
	for _, step := range []string{"resume", "cancel", "displaced"} {
		t.Run(step, func(t *testing.T) {
			root := t.TempDir()
			path := root + "/report"
			put(t, path, "before")
			expected, _ := Revision(path)
			r := uploadIdentity("new data")
			r.call(t, path, expected, "append", 0, "new data")
			dir := root + "/" + r.folder(path, expected)
			verified, _ := Revision(dir + "/content")
			pending := dir + "/publishing-" + verified
			if err := os.Rename(dir+"/content", pending); err != nil {
				t.Fatal(err)
			}
			switch step {
			case "resume":
				if reply := r.call(t, path, expected, "status", 0, ""); reply.Offset != r.Size {
					t.Fatal(reply)
				}
				if reply := r.call(t, path, expected, "commit", 0, ""); !reply.Done {
					t.Fatal(reply)
				}
				current, _ := Revision(path)
				if reply := r.call(t, path, current, "status", 0, ""); !reply.Done {
					t.Fatal(reply)
				}
				content(t, path, "new data")
			case "cancel":
				r.call(t, path, expected, "cancel", 0, "")
				if _, err := os.Stat(dir); !os.IsNotExist(err) {
					t.Fatal("cancel leaked pending replacement")
				}
				content(t, path, "before")
			case "displaced":
				if err := unix.Renameat2(unix.AT_FDCWD, pending, unix.AT_FDCWD, path, unix.RENAME_EXCHANGE); err != nil {
					t.Fatal(err)
				}
				if reply := r.call(t, path, expected, "status", 0, ""); !reply.Done {
					t.Fatal(reply)
				}
				r.Op = "cancel"
				header, _ := json.Marshal(r)
				body := string(header) + "\n"
				if _, err := UploadRange(t.Context(), path, expected, strings.NewReader(body), int64(len(body))); !errors.Is(err, unix.ESTALE) {
					t.Fatal("displaced file exposed to cancel", err)
				}
				content(t, pending, "before")
			}
		})
	}
}
