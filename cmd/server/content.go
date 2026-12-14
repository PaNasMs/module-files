package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/PaNasMs/module-files/internal/archiveview"
	"github.com/PaNasMs/module-files/internal/cloudfs"
	"github.com/PaNasMs/module-files/internal/localfs"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"strconv"
	"syscall"
)

func contentMain() bool {
	if len(os.Args) < 2 || os.Args[1] != "content" && os.Args[1] != "content-user" {
		return false
	}
	if len(os.Args) != 7 {
		fmt.Fprintln(os.Stderr, "invalid content request")
		os.Exit(1)
	}
	mode, owner, path := os.Args[2], os.Args[3], os.Args[4]
	a, err := user.Lookup(owner)
	if err != nil || a.Uid == "0" {
		os.Exit(1)
	}
	uid, _ := strconv.Atoi(a.Uid)
	gid, _ := strconv.Atoi(a.Gid)
	if os.Geteuid() == 0 {
		exe, e := os.Executable()
		if e != nil {
			os.Exit(1)
		}
		args := append([]string{"content-user"}, os.Args[2:]...)
		cmd := exec.Command(exe, args...)
		cmd.Stdin = os.Stdin
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8", "HOME=" + a.HomeDir, "GOMEMLIMIT=256MiB"}
		groups, e := a.GroupIds()
		if e != nil {
			os.Exit(1)
		}
		ids := []uint32{}
		for _, g := range groups {
			n, e := strconv.Atoi(g)
			if e != nil {
				os.Exit(1)
			}
			ids = append(ids, uint32(n))
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: ids}, Pdeathsig: syscall.SIGTERM}
		if cloudfs.IsRemote(path) {
			channel, e := grantChannel(owner)
			if e != nil {
				os.Exit(1)
			}
			defer channel.Close()
			cmd.ExtraFiles = []*os.File{channel}
			cmd.Env = append(cmd.Env, "PANASMS_GRANT_FD=3")
		}
		if e = cmd.Run(); e != nil {
			os.Exit(1)
		}
		return true
	}
	if os.Geteuid() != uid {
		os.Exit(1)
	}
	mask, err := defaultUmask()
	if err != nil {
		os.Exit(1)
	}
	syscall.Umask(mask)
	// A cancelled request terminates this process with SIGTERM (directly or through the parent's
	// death signal). Turning it into a context cancellation lets the transfer stop at the next
	// chunk and remove its staging directory instead of leaving it behind.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if cloudfs.IsRemote(path) {
		cloud := &archiveview.Store{Client: &cloudfs.Client{Broker: cloudBroker()}}
		defer cloud.Close()
		switch mode {
		case "archive-list":
			if !cloudfs.IsArchive(path) {
				os.Exit(1)
			}
			listing, listErr := cloud.FolderListing(ctx, path)
			if listErr != nil {
				listing = map[string]any{"error": listErr.Error()}
			}
			var raw []byte
			raw, err = json.Marshal(listing)
			if err == nil {
				fmt.Fprintf(os.Stdout, "OK %d\n", len(raw))
				_, err = os.Stdout.Write(raw)
			}
		case "link":
			var link string
			if link, err = cloud.DirectLink(ctx, path); err == nil {
				fmt.Fprintf(os.Stdout, "LINK %s\n", link)
			}
		case "download":
			var item localfs.Entry
			item, err = cloud.Stat(ctx, path)
			if err == nil && !item.Directory && item.Size >= 0 {
				fmt.Fprintf(os.Stdout, "OK %d\n", item.Size)
				err = cloud.Read(ctx, path, os.Stdout)
			} else if err == nil && !item.Directory {
				// Google documents are exported on the fly and have no size in advance.
				var spool *os.File
				var size int64
				spool, size, err = cloudfs.Spool(func(w io.Writer) error { return cloud.Read(ctx, path, w) }, cloudfs.SpoolLimit)
				if err == nil {
					fmt.Fprintf(os.Stdout, "OK %d\n", size)
					_, err = io.Copy(os.Stdout, spool)
					spool.Close()
				}
			} else {
				err = fmt.Errorf("cloud file cannot be downloaded")
			}
		case "edit", "edit-image":
			err = editContent(ctx, mode, path, os.Args[5], os.Args[6], cloud)
		case "upload":
			var size int64
			size, err = strconv.ParseInt(os.Args[5], 10, 64)
			if err == nil {
				err = cloud.Upload(ctx, path, os.Stdin, size, os.Args[6])
			}
		default:
			err = fmt.Errorf("cloud thumbnail is unavailable")
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return true
	}
	switch mode {
	case "range":
		var length int64
		length, err = strconv.ParseInt(os.Args[5], 10, 64)
		if err == nil {
			var result localfs.UploadResult
			result, err = localfs.UploadRange(ctx, path, os.Args[6], os.Stdin, length)
			if err == nil {
				err = json.NewEncoder(os.Stdout).Encode(result)
			}
		}
	case "thumbnail":
		var data []byte
		data, err = localfs.Thumbnail(path)
		if err == nil {
			fmt.Fprintf(os.Stdout, "OK %d\n", len(data))
			_, err = os.Stdout.Write(data)
		}
	case "download":
		var f *os.File
		f, err = localfs.Open(path)
		if err == nil {
			var s os.FileInfo
			s, err = f.Stat()
			defer f.Close()
			if err == nil {
				fmt.Fprintf(os.Stdout, "OK %d\n", s.Size())
				err = localfs.StreamFile(f, os.Stdout)
			}
		}
	case "edit", "edit-image":
		err = editContent(ctx, mode, path, os.Args[5], os.Args[6], nil)
	case "upload":
		var size int64
		size, err = strconv.ParseInt(os.Args[5], 10, 64)
		if err == nil {
			err = (&localfs.Engine{}).Upload(ctx, path, os.Stdin, size, os.Args[6])
		}
	default:
		err = fmt.Errorf("unknown content mode")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	return true
}

func editContent(ctx context.Context, mode, path, length, expected string, cloud *archiveview.Store) error {
	size, err := strconv.ParseInt(length, 10, 64)
	limit := int64(4 << 20)
	if mode == "edit-image" {
		limit = 48 << 20
	}
	if err != nil || size < 0 || size > limit || expected == "" {
		return fmt.Errorf("invalid edit")
	}
	f, n, err := cloudfs.Spool(func(w io.Writer) error { _, e := io.Copy(w, os.Stdin); return e }, size)
	if err != nil {
		return err
	}
	defer f.Close()
	if n != size {
		return io.ErrUnexpectedEOF
	}
	if cloud == nil {
		return localfs.ReplaceArchive(ctx, path, expected, f)
	}
	if cloudfs.IsArchive(path) {
		return cloud.Upload(ctx, path, f, n, expected)
	}
	item, err := cloud.Stat(ctx, path)
	if err != nil || item.Revision != expected {
		return fmt.Errorf("file changed")
	}
	version, err := cloud.Client.ArchiveRevision(ctx, path, item.ProviderID)
	if err != nil {
		return err
	}
	return cloud.Client.ReplaceArchive(ctx, path, expected, version, f, n)
}
