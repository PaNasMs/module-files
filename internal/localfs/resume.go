package localfs

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

const UploadChunk = 8 << 20
const MaxRangeBody = UploadChunk + 512

type uploadRequest struct {
	Op     string `json:"op"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
	Offset int64  `json:"offset"`
}

type UploadResult struct {
	Offset  int64  `json:"offset"`
	Done    bool   `json:"done,omitempty"`
	Failure string `json:"failure,omitempty"`
}

func (r uploadRequest) folder(path, expected string) string {
	// The same bytes in another account, destination or replacement decision
	// must never claim a previous upload.
	key := sha256.Sum256(fmt.Appendf(nil, "%d\x00%s\x00%s\x00%d\x00%s", os.Geteuid(), path, expected, r.Size, r.Digest))
	return ".panasms-upload-" + hex.EncodeToString(key[:])
}

func (r uploadRequest) valid(length int64) bool {
	digest, err := hex.DecodeString(r.Digest)
	if err != nil || len(digest) != sha256.Size || r.Digest != strings.ToLower(r.Digest) || r.Size < 1 || r.Size > 1<<53-1 || r.Offset < 0 || r.Offset > r.Size {
		return false
	}
	switch r.Op {
	case "append":
		return length > 0 && length <= UploadChunk && length <= r.Size-r.Offset
	case "status", "cancel", "commit":
		return length == 0 && r.Offset == 0
	}
	return false
}

func (r uploadRequest) matches(ctx context.Context, file *os.File) (bool, error) {
	hash := sha256.New()
	buf := make([]byte, 1<<20)
	for n := int64(0); n < r.Size; {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		count, err := io.ReadFull(file, buf[:min(int64(len(buf)), r.Size-n)])
		if err != nil {
			return false, err
		}
		hash.Write(buf[:count])
		n += int64(count)
	}
	return hex.EncodeToString(hash.Sum(nil)) == r.Digest, nil
}

func (r uploadRequest) destination(ctx context.Context, dst target, expected string) (UploadResult, error) {
	if r.Op == "cancel" {
		return UploadResult{}, nil
	}
	current, err := dst.stat()
	if err != nil && !errors.Is(err, unix.ENOENT) {
		return UploadResult{}, err
	}
	// A reselected replacement may already have the new destination revision.
	if r.Op == "status" && err == nil && regular(current) && current.Size == r.Size && current.Uid == uint32(os.Geteuid()) {
		f, openErr := dst.open(unix.O_RDONLY, 0)
		if openErr != nil {
			return UploadResult{}, openErr
		}
		defer f.Close()
		ok, verifyErr := r.matches(ctx, f)
		if verifyErr != nil {
			return UploadResult{}, verifyErr
		}
		after, statErr := dst.stat()
		if statErr != nil || !same(current, after) {
			return UploadResult{Failure: "conflict"}, nil
		}
		if ok {
			if dst.parent.Sync() != nil {
				return UploadResult{Failure: "uncertain"}, nil
			}
			return UploadResult{Offset: r.Size, Done: true}, nil
		}
	}
	if err == nil && (!regular(current) || revision(current) != expected) || err != nil && expected != "" {
		return UploadResult{Failure: "conflict"}, nil
	}
	return UploadResult{}, nil
}

// A crash before exchange leaves the verified bytes under their own revision.
// A different revision belongs to a displaced file and must never be cancelled.
func recoverHandoff(stage target) error {
	names, err := stage.parent.Readdirnames(2)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if len(names) == 0 || len(names) == 1 && names[0] == stage.name {
		return nil
	}
	if len(names) != 1 || !strings.HasPrefix(names[0], "publishing-") {
		return unix.ESTALE
	}
	pending := target{stage.parent, names[0]}
	info, err := pending.stat()
	if err != nil || !regular(info) || names[0] != "publishing-"+revision(info) {
		return unix.ESTALE
	}
	return pending.rename(stage, unix.RENAME_NOREPLACE)
}

// UploadRange accepts one JSON line followed by exactly one optional range.
// Each invocation runs under the requesting user's current Linux credentials.
func UploadRange(ctx context.Context, path, expected string, in io.Reader, length int64) (UploadResult, error) {
	var r uploadRequest
	var result UploadResult
	if length < 1 || length > MaxRangeBody {
		return UploadResult{Failure: "invalid"}, nil
	}
	reader := bufio.NewReaderSize(in, 512)
	line, err := reader.ReadSlice('\n')
	length -= int64(len(line))
	if err != nil || json.Unmarshal(line, &r) != nil || !r.valid(length) {
		return UploadResult{Failure: "invalid"}, nil
	}
	data := make([]byte, length)
	if _, err = io.ReadFull(reader, data); err != nil {
		return result, err
	}
	if _, err = reader.ReadByte(); err != io.EOF {
		return UploadResult{Failure: "invalid"}, nil
	}
	if err = ctx.Err(); err != nil {
		return result, err
	}
	dst, err := resolve(path)
	if err != nil {
		return result, err
	}
	defer dst.close()
	parent := int(dst.parent.Fd())
	if err = unix.Faccessat(parent, ".", unix.W_OK|unix.X_OK, unix.AT_EACCESS); err != nil {
		return result, err
	}
	if r.Op == "append" && r.Offset == 0 {
		if check, e := r.destination(ctx, dst, expected); e != nil || check.Failure != "" {
			return check, e
		}
	}
	dir := target{dst.parent, r.folder(path, expected)}
	if r.Op == "append" && r.Offset == 0 {
		if err = unix.Mkdirat(parent, dir.name, 0700); err != nil && !errors.Is(err, unix.EEXIST) {
			return result, err
		}
	}
	holder, err := dir.open(unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if errors.Is(err, unix.ENOENT) && (r.Op == "status" || r.Op == "cancel") {
		return r.destination(ctx, dst, expected)
	}
	if err != nil {
		return result, err
	}
	defer holder.Close()
	fd := int(holder.Fd())
	var h unix.Stat_t
	if unix.Fstat(fd, &h) != nil || h.Uid != uint32(os.Geteuid()) || h.Mode&0077 != 0 {
		return result, unix.EACCES
	}
	if err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) {
			return UploadResult{Failure: "busy"}, nil
		}
		return result, err
	}
	if live, e := dir.stat(); e != nil || live.Dev != h.Dev || live.Ino != h.Ino {
		return UploadResult{Failure: "busy"}, nil
	}
	if check, e := r.destination(ctx, dst, expected); e != nil || check.Done || check.Failure != "" {
		return check, e
	}
	stage := target{holder, "content"}
	if err = recoverHandoff(stage); err != nil {
		return result, err
	}
	cleanup := func() error {
		if e := unix.Unlinkat(fd, stage.name, 0); e != nil && !errors.Is(e, unix.ENOENT) {
			return e
		}
		if live, e := dir.stat(); e != nil || live.Dev != h.Dev || live.Ino != h.Ino {
			return unix.ESTALE
		}
		if e := unix.Unlinkat(parent, dir.name, unix.AT_REMOVEDIR); e != nil {
			return e
		}
		return dst.parent.Sync()
	}
	flags := unix.O_RDONLY
	if r.Op == "append" {
		flags = unix.O_WRONLY | unix.O_APPEND
		if r.Offset == 0 {
			flags |= unix.O_CREAT
		}
	}
	file, err := stage.open(flags, 0666)
	if errors.Is(err, unix.ENOENT) {
		if r.Op == "status" {
			return result, nil
		}
		if r.Op == "cancel" {
			return result, cleanup()
		}
	}
	if err != nil {
		return result, err
	}
	defer file.Close()
	var s unix.Stat_t
	if unix.Fstat(int(file.Fd()), &s) != nil || !regular(s) || s.Uid != uint32(os.Geteuid()) || s.Nlink != 1 {
		return result, unix.EACCES
	}
	if r.Op == "cancel" {
		return result, cleanup()
	}
	if s.Size > r.Size {
		return result, unix.EINVAL
	}
	result.Offset = s.Size
	switch r.Op {
	case "status":
		return result, nil
	case "append":
		if r.Offset != s.Size {
			return UploadResult{Failure: "offset"}, nil
		}
		if err = ctx.Err(); err != nil {
			return result, err
		}
		if _, err = file.Write(data); err != nil {
			return result, err
		}
		if err = file.Sync(); err != nil {
			return result, err
		}
		if r.Offset == 0 {
			if err = holder.Sync(); err != nil {
				return result, err
			}
			if err = dst.parent.Sync(); err != nil {
				return result, err
			}
		}
		result.Offset += length
		return result, nil
	}
	if s.Size != r.Size {
		return UploadResult{Failure: "offset"}, nil
	}
	ok, err := r.matches(ctx, file)
	if err != nil {
		return result, err
	}
	now, e := stage.stat()
	if e != nil || !same(s, now) {
		return result, unix.ESTALE
	}
	if !ok {
		return UploadResult{Failure: "checksum"}, cleanup()
	}
	if err = file.Sync(); err != nil {
		return result, err
	}
	if err = ctx.Err(); err != nil {
		return result, err
	}
	if expected != "" {
		pending := target{holder, "publishing-" + revision(s)}
		if err = stage.rename(pending, unix.RENAME_NOREPLACE); err != nil {
			return result, err
		}
		stage = pending
		if err = holder.Sync(); err != nil {
			return result, err
		}
	}
	if err = ctx.Err(); err != nil {
		return result, err
	}
	preserve, err := publish(stage, dst, expected)
	if preserve {
		return UploadResult{Failure: "uncertain"}, nil
	}
	if err != nil {
		if errors.Is(err, unix.EEXIST) || errors.Is(err, errDestinationChanged) || errors.Is(err, errExchangeRolledBack) {
			return UploadResult{Failure: "conflict"}, nil
		}
		return result, err
	}
	if cleanup() != nil {
		return UploadResult{Failure: "uncertain"}, nil
	}
	result.Done = true
	return result, nil
}
