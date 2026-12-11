package main

import (
	"archive/zip"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPackageExcludesOldRuntime(t *testing.T) {
	t.Chdir(t.TempDir())
	files := map[string]string{"manifest.json": `{"id":"files","version":"0.0.1"}`, "LICENSE": "license", "NOTICE": "notice", "dist/ui/index.js": "ui", "dist/backend/old.py": "old", "dist/bin/old-worker": "old"}
	// Use the fixture's native executable to exercise the real ELF header check.
	binary, err := os.ReadFile("/bin/true")
	if err != nil {
		t.Fatal(err)
	}
	files["dist/bin/server"] = string(binary)
	for path, data := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("GITHUB_REF_TYPE", "branch")
	if err := pack(); err != nil {
		t.Fatal(err)
	}
	paths, err := filepath.Glob("dist/*.zip")
	if err != nil || len(paths) != 1 {
		t.Fatal(paths, err)
	}
	archive, err := zip.OpenReader(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	expected := map[string]bool{"manifest.json": true, "bin/server": true, "ui/index.js": true, "LICENSE": true, "NOTICE": true}
	if len(archive.File) != len(expected) {
		t.Fatal(archive.File)
	}
	for _, entry := range archive.File {
		if entry.Name == "bin/server" && entry.Mode().Perm() != 0755 {
			t.Fatal(entry.Mode())
		}
		if !expected[entry.Name] {
			t.Fatal(entry.Name)
		}
	}
	mf, err := archive.Open("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	defer mf.Close()
	var manifest struct{ Files map[string]string }
	if err := json.NewDecoder(mf).Decode(&manifest); err != nil {
		t.Fatal(err)
	}
	delete(expected, "manifest.json")
	if len(manifest.Files) != len(expected) {
		t.Fatal(manifest.Files)
	}
	for name := range expected {
		if manifest.Files[name] == "" {
			t.Fatal(name)
		}
	}
	if err := os.WriteFile("dist/ui/old-tool", []byte("#!/usr/bin/env python3\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := pack(); err == nil {
		t.Fatal("packaged legacy executable")
	}

	if err := os.Remove("dist/ui/old-tool"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename("dist", "other-build"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("other-build", "dist"); err != nil {
		t.Fatal(err)
	}
	if err := pack(); err == nil {
		t.Fatal("accepted linked output directory")
	}
	if err := os.Remove("dist"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename("other-build", "dist"); err != nil {
		t.Fatal(err)
	}
	// ET_REL is a linker's input and cannot be launched as a service.
	binary[16], binary[17] = 1, 0
	if err := os.WriteFile("dist/bin/server", binary, 0644); err != nil {
		t.Fatal(err)
	}
	if err := pack(); err == nil {
		t.Fatal("accepted relocatable object")
	}
}
